import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { nanoid } from "nanoid";
import WebSocket from "ws";
import type { OrcaWorkerApi } from "orca/worker";
import type {
  CanvasDocument,
  CanvasNavigateTarget,
  CanvasNode,
  CanvasSelectionState,
  CanvasUiAction,
  CommentThread,
  OrcaAgentSummary,
  OrcaBridgeContext,
  OrcaWorkspaceSummary,
} from "../shared/types.js";
import type {
  CreateCheckpointInput,
  CreateFocusSessionInput,
  CreateGroupInput,
  RevertVersionInput,
  SetFocusInput,
  ToggleFocusInput,
  ToggleFocusSessionInput,
  UpdateFocusSessionInput,
  UpdateGroupInput,
  UpdateNodeInput,
} from "../shared/schemas.js";
import { BoardManager, type ManagedBoard } from "../server/board-manager.js";
import { createCanvasApp, type CanvasAppInstance, type OrcaServerBridge } from "../server/app.js";
import { renderAnnotatedBuffer } from "../server/annotator.js";
import { isVideoMimeOrExt } from "../server/video-meta.js";
import {
  openOrFocusOrcaBrowserTab,
  probeBrowserUseAvailability,
} from "./orca-browser.js";
import type {
  AssetChunkResponse,
  CanvasRpcAction,
  OpenBoardResult,
  PluginAgentSummary,
  PluginOpenMode,
  PluginPinSummary,
  PluginSummaryPayload,
  PluginThemeMode,
  PluginThemeScheme,
  UploadStartInput,
} from "./protocol.js";

interface PluginSettings {
  port: number;
  defaultOpenMode: PluginOpenMode;
  defaultAgent: string;
  workspaceBoardPath: string;
  autoExcludeWorkspaceBoard: boolean;
  notifyOnAgentActivity: boolean;
  injectAgentEnv: boolean;
  themeMode: PluginThemeMode;
}

const DEFAULT_SETTINGS: PluginSettings = {
  port: 4310,
  defaultOpenMode: "embedded-browser",
  defaultAgent: "claude",
  workspaceBoardPath: ".orca/design.canvas.json",
  autoExcludeWorkspaceBoard: true,
  notifyOnAgentActivity: true,
  injectAgentEnv: true,
  themeMode: "orca",
};

interface PendingUpload {
  id: string;
  boardId: string;
  clientKey: string;
  storeRef: ManagedBoard["store"];
  input: UploadStartInput;
  tempDir: string;
  maxAllowedBytes: number;
  chunkSizes: Array<number | null>;
  receivedBytes: number;
  receivedCount: number;
  createdAt: number;
  finalizing: boolean;
  cancelled: boolean;
}

interface CachedTransfer {
  id: string;
  boardId: string;
  kind: "snapshot" | "annotated";
  ref: string;
  mimeType: string;
  docVersion: number;
  buffer: Buffer;
  expiresAt: number;
}

interface PendingLaunchOverride {
  launchNonce: string;
  workspaceId: string;
  agentKind: string;
  boardId: string;
  focusSessionId: string | null;
  focusSessionName: string | null;
  agentName: string | null;
  expiresAt: number;
}

const MANIFEST_MCP_PORT = 4310;
const MAX_POST_SYNC_BYTES = 180_000; // safely below Orca's 256 KiB panels.post limit
const MAX_SRCDOC_RESPONSE_BYTES = 700 * 1024; // 700 KiB raw HTML ceiling
const MAX_SRCDOC_IPC_BYTES = 750_000; // 750 KB JSON-serialized IPC ceiling, safely below Orca's 1 MiB frame RPC limit
const DEFAULT_ASSET_CHUNK_BYTES = 450_000; // ~600 KiB base64, safely below 1 MiB plugin.request limit
const UPLOAD_TTL_MS = 5 * 60 * 1000;
const MAX_CONCURRENT_UPLOADS = 8;
const MAX_IMAGE_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MiB
const MAX_VIDEO_UPLOAD_BYTES = 250 * 1024 * 1024; // 250 MiB
const MAX_UPLOAD_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MiB decoded
const MAX_UPLOAD_CHUNKS = 1024;
const TRANSFER_CACHE_TTL_MS = 30_000;
const MAX_TRANSFER_CACHE_ENTRIES = 8;
const PENDING_LAUNCH_TTL_MS = 15_000;
const MAX_NOTIFICATION_KEYS = 200;
const SHUTDOWN_DRAIN_TIMEOUT_MS = 2_000;
const MUR_REBAKE_DEBOUNCE_MS = 250;
const MUR_WS_RECONNECT_BASE_MS = 1_000;
const MUR_WS_RECONNECT_MAX_MS = 15_000;

interface MurOriginTarget {
  origin: string;
  wsUrl: string;
}

interface MurOriginWatcher {
  origin: string;
  wsUrl: string;
  boardIds: Set<string>;
  ws: WebSocket | null;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  reconnectAttempt: number;
  rebakeInFlight: boolean;
  rebakeQueued: boolean;
  pendingReason: string;
  disposed: boolean;
}

function parseLoopbackMurOrigin(
  rawUrl: string,
  excludedPorts: ReadonlySet<string>,
): MurOriginTarget | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const hostLower = parsed.hostname.toLowerCase();
  if (
    hostLower !== "127.0.0.1" &&
    hostLower !== "localhost" &&
    hostLower !== "::1" &&
    hostLower !== "[::1]"
  ) {
    return null;
  }
  const effectivePort = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  if (excludedPorts.has(effectivePort)) return null;
  if (parsed.pathname !== "/embed") return null;
  const sp = parsed.searchParams;
  if (sp.get("source") !== "ws" && !sp.has("device") && !sp.has("screen")) {
    return null;
  }

  const normalizedHost =
    hostLower === "localhost" ? "127.0.0.1" : hostLower === "::1" ? "[::1]" : hostLower;
  const portSuffix = parsed.port ? `:${parsed.port}` : "";
  const origin = `${parsed.protocol}//${normalizedHost}${portSuffix}`;
  const wsProto = parsed.protocol === "https:" ? "wss:" : "ws:";
  const wsUrl = `${wsProto}//${normalizedHost}${portSuffix}/__mur/ws`;
  return { origin, wsUrl };
}

const READ_ONLY_CANVAS_RPC_ACTIONS = new Set<CanvasRpcAction>([
  "getCanvas",
  "fetchFocusSessions",
  "fetchHistory",
  "fetchVersionDetail",
  "compareVersions",
  "fetchExportContext",
  "listBoards",
]);

const NON_BOARD_MUTATION_RPC_ACTIONS = new Set<CanvasRpcAction>([
  ...READ_ONLY_CANVAS_RPC_ACTIONS,
  "createBoard",
  "activateBoard",
  "deleteBoard",
]);

let activeShutdown: (() => Promise<void>) | null = null;

function resolveStaticWebDir(): string {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
      path.resolve(dir, "../web"),
      path.resolve(dir, "../../dist"),
      path.resolve(process.cwd(), "dist"),
    ];
    for (const c of candidates) {
      if (fs.existsSync(path.join(c, "index.html"))) return c;
    }
    return candidates[0];
  } catch {
    return path.resolve(process.cwd(), "dist");
  }
}

async function listenWithFallback(
  httpServer: CanvasAppInstance["httpServer"],
  preferredPort: number,
  maxAttempts = 6,
): Promise<{ port: number; portConflict: boolean }> {
  for (let offset = 0; offset < maxAttempts; offset++) {
    const candidatePort = preferredPort + offset;
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: NodeJS.ErrnoException) => {
          httpServer.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          httpServer.off("error", onError);
          resolve();
        };
        httpServer.once("error", onError);
        httpServer.once("listening", onListening);
        httpServer.listen(candidatePort, "127.0.0.1");
      });
      return { port: candidatePort, portConflict: offset > 0 };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EADDRINUSE" || offset === maxAttempts - 1) {
        throw err;
      }
    }
  }
  throw new Error(`Unable to bind local Design Canvas port starting at ${preferredPort}`);
}

const READ_ONLY_ACTIVITY_ACTIONS = new Set([
  "canvas:read",
  "focus:read",
  "node:inspected",
  "group:inspected",
]);
const NOTIFICATION_COOLDOWN_MS = 2500;

function slugifyAgentTag(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
}

function buildAgentLaunchPrompt(params: {
  boardName: string;
  boardId: string;
  agentName?: string | null;
  focusSessionName?: string | null;
  focusNote?: string | null;
  restrictionMode?: "unrestricted" | "write-scoped" | "isolated";
  exclusiveWriteLock?: boolean;
  openPinCount: number;
  extraPrompt?: string;
}): string {
  const parts: string[] = [
    `Use the \`design-canvas\` MCP server for board "${params.boardName}" (boardId: \`${params.boardId}\`).`,
  ];

  const requiredArgs: string[] = [`boardId: "${params.boardId}"`];
  if (params.focusSessionName) {
    requiredArgs.push(`focusSession: "${params.focusSessionName}"`);
  }
  if (params.agentName?.trim()) {
    requiredArgs.push(`agentName: "${params.agentName.trim()}"`);
  }

  parts.push(
    `IMPORTANT: Pass \`{ ${requiredArgs.join(", ")} }\` on EVERY \`design-canvas\` MCP tool call so your reads, edits, comments, and Version History attribution stay scoped to the right board and agent.`,
  );

  if (params.focusSessionName) {
    const policyBits: string[] = [];
    if (params.restrictionMode && params.restrictionMode !== "unrestricted") {
      policyBits.push(`sandbox: ${params.restrictionMode}`);
    }
    if (params.exclusiveWriteLock) {
      policyBits.push("exclusive write-lock active");
    }
    const policyNote = policyBits.length > 0 ? ` (${policyBits.join(", ")})` : "";
    parts.push(
      `Start by calling \`get_focus\` for focus session "${params.focusSessionName}"${policyNote}, and \`inspect_node\` on any visual nodes with comment pins. When updating existing HTML previews or notes, prefer \`patch_web_preview\` or pass \`expectedVersion\` to avoid overwriting peer agents.`,
    );
    if (params.focusNote?.trim()) {
      parts.push(`Focus instruction: ${params.focusNote.trim()}`);
    }
  } else {
    parts.push(
      `Start by calling \`get_canvas\` and \`inspect_node\` on relevant visual nodes (${params.openPinCount} open comment pin${params.openPinCount === 1 ? "" : "s"}). When editing existing HTML previews or notes alongside other agents, prefer \`patch_web_preview\` or pass \`expectedVersion\`.`,
    );
  }
  if (params.extraPrompt?.trim()) {
    parts.push(`User instruction: ${params.extraPrompt.trim()}`);
  }
  return parts.join("\n\n");
}

function formatThreadPromptText(params: {
  boardName: string;
  boardId: string;
  thread: CommentThread;
  node: CanvasNode | null;
  focusSessionName?: string | null;
  agentName?: string | null;
  extraText?: string;
}): string {
  const { boardName, boardId, thread, node, focusSessionName, agentName, extraText } = params;
  const header = node
    ? `Design Canvas ("${boardName}", boardId: \`${boardId}\`) — Pin #${thread.pinNumber} on "${node.title}" (${node.type}, nodeId: ${node.id}):`
    : `Design Canvas ("${boardName}", boardId: \`${boardId}\`) — Canvas Pin #${thread.pinNumber} (threadId: ${thread.id}):`;
  const lines = [header];
  for (const msg of thread.messages) {
    lines.push(`- ${msg.authorName} (${msg.author}): ${msg.body}`);
  }
  const args: string[] = [`boardId: "${boardId}"`];
  if (focusSessionName) args.push(`focusSession: "${focusSessionName}"`);
  if (agentName) args.push(`agentName: "${agentName}"`);
  lines.push(
    `Use the \`design-canvas\` MCP with \`{ ${args.join(", ")} }\` — call \`inspect_node\`${node ? ` for nodeId "${node.id}"` : ""} and reply to threadId "${thread.id}" once addressed.`,
  );
  if (extraText?.trim()) {
    lines.push(`Additional user note: ${extraText.trim()}`);
  }
  return lines.join("\n");
}

function formatBatchPinsPromptText(params: {
  boardName: string;
  boardId: string;
  threads: CommentThread[];
  nodesById: Map<string, CanvasNode>;
  focusSessionName?: string | null;
  agentName?: string | null;
  extraText?: string;
}): string {
  const { boardName, boardId, threads, nodesById, focusSessionName, agentName, extraText } = params;
  const scopeLabel = focusSessionName ? `Focus Session "${focusSessionName}"` : "Active Board";
  const lines: string[] = [
    `Design Canvas ("${boardName}", boardId: \`${boardId}\`) — ${threads.length} Open Comment Pin${threads.length === 1 ? "" : "s"} in ${scopeLabel}:`,
  ];
  for (const t of threads) {
    const node = t.anchor.kind === "node-point" ? nodesById.get(t.anchor.nodeId) : null;
    const latest = t.messages[t.messages.length - 1];
    const target = node ? `"${node.title}" (nodeId: ${node.id})` : "Canvas";
    lines.push(`- Pin #${t.pinNumber} on ${target} (threadId: ${t.id}): ${latest?.body ?? ""}`);
  }
  const args: string[] = [`boardId: "${boardId}"`];
  if (focusSessionName) args.push(`focusSession: "${focusSessionName}"`);
  if (agentName) args.push(`agentName: "${agentName}"`);
  lines.push(
    `Pass \`{ ${args.join(", ")} }\` on every \`design-canvas\` MCP tool call. Call \`inspect_node\` on visual items, apply changes, and reply to each threadId once resolved.`,
  );
  if (extraText?.trim()) {
    lines.push(`Additional user instruction: ${extraText.trim()}`);
  }
  return lines.join("\n");
}

function isThreadInFocusSession(
  doc: CanvasDocument,
  session: CanvasDocument["focusSessions"][number],
  thread: CommentThread,
): boolean {
  if (thread.anchor.kind === "node-point") {
    if (session.nodeIds.includes(thread.anchor.nodeId)) return true;
    const node = doc.nodes.find((n) => n.id === thread.anchor.nodeId);
    return Boolean(node?.groupId && session.groupIds.includes(node.groupId));
  }
  return thread.focusSessionId === session.id;
}

function readContainedAssetBuffer(store: ManagedBoard["store"], assetUrlOrName: string): Buffer {
  const safeName = path.basename(assetUrlOrName.split("?")[0]);
  return store.readContainedAssetBuffer(safeName).buffer;
}

function guessMimeFromExt(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const map: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".avif": "image/avif",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".m4v": "video/mp4",
    ".ogv": "video/ogg",
    ".mkv": "video/x-matroska",
  };
  return map[ext] || "application/octet-stream";
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  // Ensure any previous instance shuts down cleanly
  if (activeShutdown) {
    await activeShutdown().catch(() => {});
    activeShutdown = null;
  }

  let settings: PluginSettings = { ...DEFAULT_SETTINGS };
  let themeScheme: PluginThemeScheme = "dark";
  let currentWorkspace: OrcaWorkspaceSummary | null = null;
  let currentAgents: OrcaAgentSummary[] = [];
  let browserUseAvailable = true;
  let browserUseReason: string | null = null;
  let serverPort = DEFAULT_SETTINGS.port;
  let portConflict = false;
  let shuttingDown = false;
  let workspaceEventGen = 0;
  let agentRefreshGen = 0;
  let statusFlashTimer: ReturnType<typeof setTimeout> | null = null;
  let cleanupTimer: ReturnType<typeof setInterval> | null = null;

  const pendingUploads = new Map<string, PendingUpload>();
  const activeFinalizations = new Set<Promise<unknown>>();
  const transferCache = new Map<string, CachedTransfer>();
  const pendingLaunchOverrides: PendingLaunchOverride[] = [];
  const terminalScopeBindings = new Map<string, { boardId: string; focusSessionId?: string }>();
  const readOnlyClients = new Set<string>();
  const attachedEditorClients = new Map<string, string>();
  const murWatchers = new Map<string, MurOriginWatcher>();
  const activeMurRebakes = new Set<Promise<unknown>>();
  const selectionByBoard = new Map<string, CanvasSelectionState>();
  const lastNotificationAt = new Map<string, number>();
  const seenActivityEventIds = new Set<string>();
  const inFlightNotifications = new Set<string>();
  const disposables: Array<{ dispose(): void }> = [];

  const resolveClientKey = (clientId: string | undefined, boardId: string): string => {
    const trimmed = clientId?.trim();
    return trimmed ? trimmed : `__default_client__::${boardId}`;
  };

  const getBoardSelection = (boardId?: string): CanvasSelectionState => {
    const resolvedId = boardManager.resolveBoard(boardId).id;
    return (
      selectionByBoard.get(resolvedId) ?? {
        boardId: resolvedId,
        selectedNodeIds: [],
        selectedGroupId: null,
        activeThreadId: null,
        croppingNodeId: null,
      }
    );
  };

  const setBoardSelection = (next: CanvasSelectionState): void => {
    const resolvedId = boardManager.resolveBoard(next.boardId).id;
    const normalized: CanvasSelectionState = {
      ...next,
      boardId: resolvedId,
    };
    selectionByBoard.set(resolvedId, normalized);
    appInstance?.broadcastSelection(resolvedId, normalized);
    try {
      orca.panels.post("canvas:selection", { boardId: resolvedId, selection: normalized });
    } catch {
      // Ignore if no panels/editors open
    }
  };

  const dispatchBoardUiAction = (boardId: string | undefined, action: CanvasUiAction): void => {
    const resolvedId = boardManager.resolveBoard(boardId).id;
    appInstance?.broadcastUiAction(resolvedId, action);
    try {
      orca.panels.post("canvas:ui-action", { boardId: resolvedId, action });
    } catch {
      // Ignore if no panels/editors open
    }
  };

  const readSettings = async (): Promise<PluginSettings> => {
    try {
      const raw = await orca.settings.get();
      return {
        port:
          typeof raw.port === "number" && Number.isInteger(raw.port) && raw.port >= 1024 && raw.port <= 65535
            ? raw.port
            : DEFAULT_SETTINGS.port,
        defaultOpenMode:
          raw.defaultOpenMode === "custom-editor" || raw.defaultOpenMode === "embedded-browser"
            ? raw.defaultOpenMode
            : DEFAULT_SETTINGS.defaultOpenMode,
        defaultAgent:
          typeof raw.defaultAgent === "string" && raw.defaultAgent.trim()
            ? raw.defaultAgent.trim()
            : DEFAULT_SETTINGS.defaultAgent,
        workspaceBoardPath:
          typeof raw.workspaceBoardPath === "string" && raw.workspaceBoardPath.trim()
            ? raw.workspaceBoardPath.trim()
            : DEFAULT_SETTINGS.workspaceBoardPath,
        autoExcludeWorkspaceBoard:
          typeof raw.autoExcludeWorkspaceBoard === "boolean"
            ? raw.autoExcludeWorkspaceBoard
            : DEFAULT_SETTINGS.autoExcludeWorkspaceBoard,
        notifyOnAgentActivity:
          typeof raw.notifyOnAgentActivity === "boolean"
            ? raw.notifyOnAgentActivity
            : DEFAULT_SETTINGS.notifyOnAgentActivity,
        injectAgentEnv:
          typeof raw.injectAgentEnv === "boolean" ? raw.injectAgentEnv : DEFAULT_SETTINGS.injectAgentEnv,
        themeMode:
          raw.themeMode === "light" || raw.themeMode === "dark" || raw.themeMode === "orca"
            ? raw.themeMode
            : DEFAULT_SETTINGS.themeMode,
      };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  };

  settings = await readSettings();
  const dataRoot = process.env.CANVAS_DATA_DIR || path.join(os.homedir(), ".orca-design-canvas");
  const boardManager = new BoardManager({ rootDir: dataRoot });

  // Lookup workspace filesystem path from workspace.list when workspace.readContext only returns id/name/branch
  const resolveWorkspacePath = async (workspaceId?: string): Promise<string | null> => {
    if (!workspaceId) return null;
    try {
      const list = await orca.host.call("workspace.list");
      const found = list.workspaces.find((w) => w.id === workspaceId);
      return found?.path ?? null;
    } catch {
      return null;
    }
  };

  const refreshWorkspaceAndAgents = async () => {
    const myWsGen = ++workspaceEventGen;
    try {
      const ctx = await orca.host.call("workspace.readContext");
      if (shuttingDown || myWsGen !== workspaceEventGen) return;
      if (ctx && ctx.workspaceId) {
        const wsPath = await resolveWorkspacePath(ctx.workspaceId);
        if (shuttingDown || myWsGen !== workspaceEventGen) return;
        currentWorkspace = {
          workspaceId: ctx.workspaceId,
          branch: ctx.branch,
          displayName: ctx.displayName,
          path: wsPath,
          terminals: ctx.terminals,
        };
        boardManager.setActiveWorkspace(ctx.workspaceId, wsPath);
      } else {
        currentWorkspace = null;
        boardManager.setActiveWorkspace(null, null);
      }
    } catch (err) {
      if (shuttingDown || myWsGen !== workspaceEventGen) return;
      orca.log(`[design-canvas] workspace.readContext skipped: ${err instanceof Error ? err.message : String(err)}`);
    }

    const myAgentGen = ++agentRefreshGen;
    try {
      const agentRes = await orca.host.call(
        "agents.list",
        currentWorkspace?.workspaceId ? { workspaceId: currentWorkspace.workspaceId } : undefined,
      );
      if (shuttingDown || myAgentGen !== agentRefreshGen || myWsGen !== workspaceEventGen) return;
      currentAgents = agentRes.agents;
    } catch {
      if (shuttingDown || myAgentGen !== agentRefreshGen || myWsGen !== workspaceEventGen) return;
      currentAgents = [];
    }
  };

  const getServerUrl = (boardId?: string) => {
    const base = `http://127.0.0.1:${serverPort}`;
    if (!boardId) return base;
    return `${base}/?board=${encodeURIComponent(boardId)}`;
  };

  const getAuthenticatedServerUrl = (boardId?: string) => {
    const baseUrl = getServerUrl(boardId);
    const ticket = appInstance?.issueBootstrapTicket();
    return ticket
      ? `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}bootstrap=${encodeURIComponent(ticket)}`
      : baseUrl;
  };

  const getMcpUrl = () => `http://127.0.0.1:${serverPort}/mcp`;

  const buildSummary = (): PluginSummaryPayload => {
    const activeBoard = boardManager.resolveBoard();
    const doc = activeBoard.store.getCanvas();
    const boards = boardManager.listBoards(currentWorkspace?.workspaceId ?? null);
    const nodeById = new Map(doc.nodes.map((n) => [n.id, n]));

    const focusSessions = doc.focusSessions.map((s) => ({
      id: s.id,
      name: s.name,
      color: s.color,
      restrictionMode: s.restrictionMode,
      exclusiveWriteLock: s.exclusiveWriteLock,
      assignedAgent: s.assignedAgent ?? null,
      note: s.note,
      targetCount: s.nodeIds.length + s.groupIds.length,
      isActive: s.id === doc.activeFocusSessionId,
    }));

    const pins: PluginPinSummary[] = [...doc.threads]
      .sort((a, b) => {
        if (a.status !== b.status) return a.status === "open" ? -1 : 1;
        return b.pinNumber - a.pinNumber;
      })
      .slice(0, 60)
      .map((t) => {
        const node = t.anchor.kind === "node-point" ? nodeById.get(t.anchor.nodeId) ?? null : null;
        const lastMsg = t.messages[t.messages.length - 1];
        return {
          id: t.id,
          pinNumber: t.pinNumber,
          status: t.status,
          nodeId: node?.id ?? null,
          nodeTitle: node?.title ?? "Canvas",
          authorName: lastMsg?.authorName ?? "You",
          preview: (lastMsg?.body ?? "").slice(0, 140),
          messageCount: t.messages.length,
          updatedAt: t.updatedAt,
        };
      });

    const agents: PluginAgentSummary[] = currentAgents.map((a) => ({
      terminalId: a.terminalId,
      title: a.title,
      agent: a.agent,
      state: a.state,
      stateStartedAt: a.stateStartedAt,
      sessionId: a.sessionId ?? null,
      taskTitle: a.task?.title ?? null,
    }));

    return {
      workspace: currentWorkspace,
      activeBoardId: activeBoard.id,
      activeBoardName: doc.name,
      boards,
      focusSessions,
      pins,
      agents,
      serverPort,
      configuredPort: settings.port,
      portConflict,
      manifestMcpPort: MANIFEST_MCP_PORT,
      serverUrl: getServerUrl(activeBoard.id),
      mcpUrl: getMcpUrl(),
      defaultOpenMode: settings.defaultOpenMode,
      defaultAgent: settings.defaultAgent,
      themeScheme,
      themeMode: settings.themeMode,
      browserUseAvailable,
      browserUseReason,
    };
  };

  const buildBridgeContext = async (): Promise<OrcaBridgeContext> => {
    const summary = buildSummary();
    return {
      inOrca: true,
      workspace: summary.workspace,
      activeBoardId: summary.activeBoardId,
      boards: summary.boards,
      agents: currentAgents,
      themeScheme: summary.themeScheme,
      themeMode: summary.themeMode,
      defaultOpenMode: summary.defaultOpenMode,
      defaultAgent: summary.defaultAgent,
      serverPort: summary.serverPort,
      configuredPort: summary.configuredPort,
      portConflict: summary.portConflict,
      manifestMcpPort: MANIFEST_MCP_PORT,
      mcpUrl: summary.mcpUrl,
      browserUseAvailable: summary.browserUseAvailable,
      browserUseReason: summary.browserUseReason,
    };
  };

  let appInstance: CanvasAppInstance | null = null;

  const updateStatusBar = async (flashAccent = false) => {
    if (shuttingDown) return;
    try {
      const board = boardManager.resolveBoard();
      const doc = board.store.getCanvas();
      const openPins = doc.threads.filter((t) => t.status === "open").length;
      const shortName = doc.name.length > 22 ? `${doc.name.slice(0, 21)}…` : doc.name;
      const pinSuffix = openPins > 0 ? ` · ${openPins} pin${openPins === 1 ? "" : "s"}` : "";
      const hasManifestPortDrift = serverPort !== MANIFEST_MCP_PORT;
      const text =
        portConflict || hasManifestPortDrift
          ? `Canvas (:${serverPort}!)`
          : `${shortName}${pinSuffix}`;
      const tooltip = portConflict
        ? `Port ${settings.port} was occupied, so Design Canvas bound :${serverPort} (MCP: ${getMcpUrl()}). Manifest MCP expects :${MANIFEST_MCP_PORT}. Click to open.`
        : hasManifestPortDrift
          ? `Design Canvas is bound to custom port :${serverPort} (MCP: ${getMcpUrl()}), which differs from manifest MCP port :${MANIFEST_MCP_PORT}. Click to open.`
          : `Design Canvas — "${doc.name}" (${doc.nodes.length} nodes, ${openPins} open pins) · MCP: ${getMcpUrl()}`;

      if (shuttingDown) return;
      await orca.host.call("statusBar.update", {
        id: "design-canvas-status",
        text,
        icon: "layers",
        tone: portConflict || hasManifestPortDrift ? "warning" : flashAccent ? "accent" : "neutral",
        tooltip,
        visible: true,
      });

      if (flashAccent && !shuttingDown) {
        if (statusFlashTimer) clearTimeout(statusFlashTimer);
        statusFlashTimer = setTimeout(() => {
          statusFlashTimer = null;
          if (!shuttingDown) {
            void updateStatusBar(false);
          }
        }, 4000);
      }
    } catch {
      // Status bar may be unavailable in headless tests
    }
  };

  const pushSummaryEverywhere = () => {
    if (shuttingDown) return;
    const summary = buildSummary();
    try {
      orca.panels.post("orca:summary", summary);
    } catch {
      // Ignore if no panel is open
    }
    if (appInstance) {
      void buildBridgeContext().then((ctx) => {
        if (!shuttingDown) appInstance?.broadcastContext(ctx);
      });
    }
  };

  const openBoardInEditor = async (boardId?: string): Promise<{ opened: boolean; path?: string; error?: string }> => {
    try {
      let targetWorkspaceId = currentWorkspace?.workspaceId ?? null;
      let finalRel: string;
      if (boardId) {
        const existingBoard = boardManager.resolveBoard(boardId);
        // H3: If already file-backed (including in a foreign workspace), open its owning filePath directly without cloning or rebinding!
        if (existingBoard.record.filePath) {
          const canonicalExisting = path.resolve(existingBoard.record.filePath);
          const ownerWsId = existingBoard.record.workspaceId || currentWorkspace?.workspaceId;
          const ownerWsPath = existingBoard.record.workspacePath || currentWorkspace?.path || null;
          if (!ownerWsId) {
            return { opened: false, error: "No local workspace is currently focused in Orca." };
          }
          const rel = ownerWsPath ? path.relative(ownerWsPath, canonicalExisting) : "";
          targetWorkspaceId = ownerWsId;
          finalRel = rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : canonicalExisting;
        } else {
          if (!currentWorkspace?.workspaceId || !currentWorkspace.path) {
            return { opened: false, error: "No local workspace is currently focused in Orca." };
          }
          const materialized = boardManager.materializeBoardToFile(boardId, {
            workspaceId: currentWorkspace.workspaceId,
            workspacePath: currentWorkspace.path,
            autoExclude: settings.autoExcludeWorkspaceBoard,
          });
          targetWorkspaceId = materialized.workspaceId || currentWorkspace.workspaceId;
          finalRel = materialized.relativePath;
        }
      } else {
        if (!currentWorkspace?.workspaceId || !currentWorkspace.path) {
          return { opened: false, error: "No local workspace is currently focused in Orca." };
        }
        const ensured = boardManager.ensureWorkspaceBoard({
          workspaceId: currentWorkspace.workspaceId,
          workspacePath: currentWorkspace.path,
          workspaceName: currentWorkspace.displayName,
          relativePath: settings.workspaceBoardPath,
          autoExclude: settings.autoExcludeWorkspaceBoard,
        });
        targetWorkspaceId = currentWorkspace.workspaceId;
        finalRel = ensured.relativePath;
      }

      if (!targetWorkspaceId) {
        return { opened: false, error: "No local workspace is currently focused in Orca." };
      }

      await orca.host.call("editor.open", {
        workspaceId: targetWorkspaceId,
        path: finalRel,
      });
      return { opened: true, path: finalRel };
    } catch (err) {
      return { opened: false, error: err instanceof Error ? err.message : "Failed to open editor tab" };
    }
  };

  const buildInternalPreviewUrl = (nodeId: string, revision: number, boardId: string): string => {
    const base = `http://127.0.0.1:${serverPort}/previews/${encodeURIComponent(nodeId)}?rev=${revision}&board=${encodeURIComponent(boardId)}`;
    const cap = appInstance?.issueScopedCapability({
      role: "agent",
      boardId,
      nodeId,
      agentName: "snapshot-baker",
      exp: Math.floor(Date.now() / 1000) + 60,
    });
    return cap ? `${base}&cap=${encodeURIComponent(cap)}` : base;
  };

  const openBoardInBrowser = async (
    boardId?: string,
  ): Promise<{ opened: boolean; url: string; reason?: string }> => {
    const managed = boardId ? boardManager.setActiveBoard(boardId) : boardManager.resolveBoard();
    const url = getAuthenticatedServerUrl(managed.id);
    const res = await openOrFocusOrcaBrowserTab({
      url,
      originPrefix: `http://127.0.0.1:${serverPort}`,
      boardId: managed.id,
      workspacePath: currentWorkspace?.path ?? null,
    });
    if (res.ok) {
      browserUseAvailable = true;
      browserUseReason = null;
      pushSummaryEverywhere();
      return { opened: true, url };
    }
    if (res.reason === "browser_use_disabled") {
      browserUseAvailable = false;
      browserUseReason = res.message || "Agent Browser Use is turned off in Settings → Browser.";
      pushSummaryEverywhere();
    }
    return { opened: false, url, reason: res.reason || res.message || "failed" };
  };

  const openBoardSmart = async (input?: {
    boardId?: string;
    mode?: "auto" | PluginOpenMode;
  }): Promise<OpenBoardResult> => {
    const managed = input?.boardId ? boardManager.setActiveBoard(input.boardId) : boardManager.resolveBoard();
    const mode = input?.mode && input.mode !== "auto" ? input.mode : settings.defaultOpenMode;

    if (mode === "custom-editor") {
      const ed = await openBoardInEditor(managed.id);
      return {
        ok: ed.opened,
        surface: "custom-editor",
        boardId: managed.id,
        url: getAuthenticatedServerUrl(managed.id),
        filePath: ed.path ?? null,
        reason: ed.error ?? null,
      };
    }

    const browser = await openBoardInBrowser(managed.id);
    if (browser.opened) {
      return {
        ok: true,
        surface: "embedded-browser",
        boardId: managed.id,
        url: browser.url,
      };
    }

    // Graceful fallback to Native Custom Editor tab when Agent Browser Use is disabled;
    // preserve browser.url (carrying fresh &bootstrap=<ticket>) so fallback "Web" opens authenticated.
    const ed = await openBoardInEditor(managed.id);
    if (ed.opened) {
      void orca.host
        .call("notifications.show", {
          title: "Design Canvas opened in Native Editor",
          body: "Enable Settings → Browser → Agent Browser Use for 1-click Orca Embedded Browser tabs with live localhost previews.",
        })
        .catch(() => {});
      return {
        ok: true,
        surface: "custom-editor",
        boardId: managed.id,
        url: browser.url,
        filePath: ed.path ?? null,
        reason: browser.reason ?? "browser_use_disabled",
        fallbackUsed: true,
      };
    }

    return {
      ok: false,
      surface: "fallback",
      boardId: managed.id,
      url: browser.url,
      reason: browser.reason ?? ed.error ?? "Unable to open Design Canvas tab",
    };
  };

  const prunePendingLaunchOverrides = () => {
    const now = Date.now();
    for (let i = pendingLaunchOverrides.length - 1; i >= 0; i--) {
      if (pendingLaunchOverrides[i].expiresAt <= now) {
        pendingLaunchOverrides.splice(i, 1);
      }
    }
  };

  const launchOrcaAgent = async (input: {
    agent?: string;
    boardId?: string;
    focusSessionRef?: string;
    prompt?: string;
  }): Promise<{ terminalId: string }> => {
    if (!currentWorkspace?.workspaceId) {
      throw new Error("Focus an Orca workspace before launching an agent.");
    }
    const managed = boardManager.resolveBoard(input.boardId);
    const doc = managed.store.getCanvas();
    const explicitSessionRef = input.focusSessionRef?.trim() || "";
    const session = explicitSessionRef
      ? doc.focusSessions.find(
          (s) =>
            s.id === explicitSessionRef ||
            s.name.trim().toLowerCase() === explicitSessionRef.toLowerCase(),
        ) ?? null
      : doc.focusSessions.find((s) => s.id === doc.activeFocusSessionId) ?? null;

    if (explicitSessionRef && !session) {
      throw new Error(`Focus session not found: ${explicitSessionRef}`);
    }

    // Honor any explicitly chosen or restricted/non-empty Focus Session (even if 0 targets so allowCreate works)
    const useSession = Boolean(
      session &&
        (explicitSessionRef ||
          session.nodeIds.length > 0 ||
          session.groupIds.length > 0 ||
          session.restrictionMode !== "unrestricted" ||
          session.exclusiveWriteLock ||
          session.note.trim().length > 0),
    );

    const agentKind = input.agent?.trim() || settings.defaultAgent || "claude";
    const resolvedAgentName =
      (useSession && session?.assignedAgent?.trim()) ||
      (useSession && session ? `${agentKind}-${slugifyAgentTag(session.name) || "focus"}` : `${agentKind}-canvas`);

    const openPinCount = doc.threads.filter((t) => t.status === "open").length;
    const prompt = buildAgentLaunchPrompt({
      boardName: doc.name,
      boardId: managed.id,
      agentName: resolvedAgentName,
      focusSessionName: useSession && session ? session.name : null,
      focusNote: useSession ? (session?.note ?? null) : null,
      restrictionMode: useSession ? session?.restrictionMode : undefined,
      exclusiveWriteLock: useSession ? session?.exclusiveWriteLock : undefined,
      openPinCount,
      extraPrompt: input.prompt,
    });

    // M6: Queue a short-lived correlated launch override carrying a unique launchNonce & stable focusSessionId
    prunePendingLaunchOverrides();
    const launchNonce = nanoid(12);
    const overrideEntry: PendingLaunchOverride = {
      launchNonce,
      workspaceId: currentWorkspace.workspaceId,
      agentKind: agentKind.toLowerCase(),
      boardId: managed.id,
      focusSessionId: useSession && session ? session.id : null,
      focusSessionName: useSession && session ? session.name : null,
      agentName: resolvedAgentName,
      expiresAt: Date.now() + PENDING_LAUNCH_TTL_MS,
    };
    pendingLaunchOverrides.push(overrideEntry);

    let result: { terminalId: string };
    try {
      result = await orca.host.call("agent.launch", {
        workspaceId: currentWorkspace.workspaceId,
        agent: agentKind,
        prompt,
      });
    } catch (err) {
      // Remove unconsumed override and DO NOT mutate Focus Session state on a failed launch
      const idx = pendingLaunchOverrides.indexOf(overrideEntry);
      if (idx !== -1) pendingLaunchOverrides.splice(idx, 1);
      throw err;
    }

    // P2-06: Bind launched terminal to its owning board & Focus Session for strict pin-delivery enforcement
    const targetSession = useSession && session ? session : null;
    if (result.terminalId) {
      terminalScopeBindings.set(result.terminalId, {
        boardId: managed.id,
        focusSessionId: targetSession?.id,
      });
    }

    // Only assign the Focus Session AFTER agent.launch succeeds
    if (targetSession && !targetSession.assignedAgent?.trim()) {
      try {
        managed.store.updateFocusSession(targetSession.id, { assignedAgent: resolvedAgentName });
      } catch {
        // Non-fatal if session cannot be updated
      }
    }

    return { terminalId: result.terminalId };
  };

  const sendToOrcaAgent = async (input: {
    terminalId: string;
    boardId?: string;
    threadId?: string;
    focusSessionRef?: string;
    text?: string;
    allOpenPins?: boolean;
    rawText?: boolean;
    enter?: boolean;
  }): Promise<{ accepted: boolean }> => {
    const managed = boardManager.resolveBoard(input.boardId);
    const doc = managed.store.getCanvas();
    const extraText = input.text?.trim() || "";

    const targetAgent = currentAgents.find((a) => a.terminalId === input.terminalId);
    const explicitSessionRef = input.focusSessionRef?.trim() || "";
    const boundTerminalScope = terminalScopeBindings.get(input.terminalId);
    const session = explicitSessionRef
      ? doc.focusSessions.find(
          (s) =>
            s.id === explicitSessionRef ||
            s.name.trim().toLowerCase() === explicitSessionRef.toLowerCase(),
        ) ?? null
      : doc.focusSessions.find((s) => s.id === doc.activeFocusSessionId) ?? null;

    // Never silently broaden to the whole board when an explicit Focus Session ref does not match
    if (explicitSessionRef && !session) {
      return { accepted: false };
    }

    // P2-06: Enforce terminal-bound board & Focus Session scope even for board-only bindings or when focusSessionRef is omitted
    let boundSession: CanvasDocument["focusSessions"][number] | null = null;
    if (boundTerminalScope) {
      if (boundTerminalScope.boardId !== managed.id) {
        return { accepted: false };
      }
      if (boundTerminalScope.focusSessionId) {
        boundSession = doc.focusSessions.find((s) => s.id === boundTerminalScope.focusSessionId) ?? null;
        if (!boundSession) {
          return { accepted: false };
        }
        if (explicitSessionRef && session && session.id !== boundSession.id) {
          return { accepted: false };
        }
      }
    }

    const enforcedSession = explicitSessionRef ? session : boundSession;
    const effectiveSession = enforcedSession ?? session;

    const agentLabel =
      effectiveSession?.assignedAgent?.trim() ||
      targetAgent?.title?.trim() ||
      targetAgent?.agent?.trim() ||
      undefined;

    let payloadText = "";

    if (input.rawText && extraText) {
      payloadText = extraText;
    } else if (input.threadId) {
      const thread = doc.threads.find((t) => t.id === input.threadId);
      if (!thread) {
        return { accepted: false };
      }
      // P2-06 / M6: Enforce Focus Session membership whenever explicit focusSessionRef OR terminal-bound Focus Session applies
      if (enforcedSession && !isThreadInFocusSession(doc, enforcedSession, thread)) {
        return { accepted: false };
      }
      const node =
        thread.anchor.kind === "node-point"
          ? doc.nodes.find((n) => n.id === thread.anchor.nodeId) ?? null
          : null;
      // Prefer the enforced focus session or the focus session owning this node when available
      const owningSession =
        enforcedSession ??
        (node
          ? doc.focusSessions.find(
              (s) =>
                s.nodeIds.includes(node.id) ||
                Boolean(node.groupId && s.groupIds.includes(node.groupId)),
            ) ?? null
          : null);
      payloadText = formatThreadPromptText({
        boardName: doc.name,
        boardId: managed.id,
        thread,
        node,
        focusSessionName: owningSession?.name ?? null,
        agentName: owningSession?.assignedAgent?.trim() || agentLabel,
        extraText: extraText || undefined,
      });
    } else if (input.allOpenPins) {
      const nodesById = new Map(doc.nodes.map((n) => [n.id, n]));
      let openThreads = doc.threads.filter((t) => t.status === "open");
      const enforceSessionScope = Boolean(
        enforcedSession ||
          (effectiveSession &&
            (effectiveSession.nodeIds.length > 0 ||
              effectiveSession.groupIds.length > 0 ||
              effectiveSession.restrictionMode !== "unrestricted" ||
              effectiveSession.exclusiveWriteLock)),
      );
      if (enforceSessionScope && effectiveSession) {
        // Strictly scope to this Focus Session's pins — NEVER fall back to all board pins on 0 matches
        openThreads = openThreads.filter((t) => isThreadInFocusSession(doc, effectiveSession, t));
      }
      openThreads.sort((a, b) => a.pinNumber - b.pinNumber);
      if (openThreads.length === 0) {
        return { accepted: false };
      }
      payloadText = formatBatchPinsPromptText({
        boardName: doc.name,
        boardId: managed.id,
        threads: openThreads,
        nodesById,
        focusSessionName: enforceSessionScope && effectiveSession ? effectiveSession.name : null,
        agentName: agentLabel,
        extraText: extraText || undefined,
      });
    }

    if (!payloadText) {
      const useSession = Boolean(
        effectiveSession &&
          (enforcedSession ||
            effectiveSession.nodeIds.length > 0 ||
            effectiveSession.groupIds.length > 0 ||
            effectiveSession.restrictionMode !== "unrestricted" ||
            effectiveSession.exclusiveWriteLock ||
            effectiveSession.note.trim().length > 0),
      );
      payloadText = buildAgentLaunchPrompt({
        boardName: doc.name,
        boardId: managed.id,
        agentName: agentLabel,
        focusSessionName: useSession && effectiveSession ? effectiveSession.name : null,
        focusNote: useSession ? (effectiveSession?.note ?? null) : null,
        restrictionMode: useSession ? effectiveSession?.restrictionMode : undefined,
        exclusiveWriteLock: useSession ? effectiveSession?.exclusiveWriteLock : undefined,
        openPinCount: doc.threads.filter((t) => t.status === "open").length,
        extraPrompt: extraText || undefined,
      });
    }

    const res = await orca.host.call("terminal.sendText", {
      terminalId: input.terminalId,
      text: payloadText,
      enter: input.enter !== false,
    });
    return { accepted: res.accepted };
  };

  const orcaBridge: OrcaServerBridge = {
    getContext: buildBridgeContext,
    getTheme: () => ({ colorScheme: themeScheme, themeMode: settings.themeMode }),
    launchAgent: launchOrcaAgent,
    sendToAgent: sendToOrcaAgent,
    focusTerminal: async (terminalId) => orca.host.call("terminal.focus", { terminalId }),
    openBoardInEditor,
    openBoardInBrowser,
    getSelection: getBoardSelection,
    setSelection: setBoardSelection,
    dispatchUiAction: dispatchBoardUiAction,
  };

  // Start embedded loopback HTTP + WebSocket + MCP server
  const staticDistDir = resolveStaticWebDir();
  appInstance = createCanvasApp({
    boardManager,
    serveStaticDist: true,
    staticDistDir,
    orcaBridge,
  });

  const listenResult = await listenWithFallback(appInstance.httpServer, settings.port);
  serverPort = listenResult.port;
  portConflict = listenResult.portConflict;
  orca.log(
    `[design-canvas] Worker server ready at http://127.0.0.1:${serverPort} (MCP: ${getMcpUrl()}${portConflict ? `, fallback from ${settings.port}` : ""})`,
  );
  if (serverPort !== MANIFEST_MCP_PORT) {
    const reason = portConflict
      ? `configured port :${settings.port} was occupied and the server fell back to :${serverPort}`
      : `configured port :${serverPort} differs from static manifest MCP port :${MANIFEST_MCP_PORT}`;
    orca.log(
      `[design-canvas] WARNING: ${reason}. Static manifest MCP integration still targets http://127.0.0.1:${MANIFEST_MCP_PORT}/mcp, which will not reach this worker. Connect MCP clients to ${getMcpUrl()} or free/configure port ${MANIFEST_MCP_PORT} and reload.`,
    );
  }

  // Sync workspace and agents on boot; only probe CLI when a real local workspace path exists
  await refreshWorkspaceAndAgents();
  if (
    !shuttingDown &&
    process.env.ORCA_PLUGIN_SKIP_CLI_PROBE !== "1" &&
    currentWorkspace?.path &&
    fs.existsSync(currentWorkspace.path)
  ) {
    void probeBrowserUseAvailability(currentWorkspace.path).then((probe) => {
      if (shuttingDown) return;
      browserUseAvailable = probe.available;
      browserUseReason = probe.reason ?? null;
      pushSummaryEverywhere();
    });
  }
  await updateStatusBar(false);

  const getExcludedCanvasPorts = (): Set<string> =>
    new Set<string>([String(serverPort), String(settings.port), String(MANIFEST_MCP_PORT)]);

  const disposeMurWatcher = (origin: string): void => {
    const watcher = murWatchers.get(origin);
    if (!watcher) return;
    watcher.disposed = true;
    murWatchers.delete(origin);
    if (watcher.debounceTimer) {
      clearTimeout(watcher.debounceTimer);
      watcher.debounceTimer = null;
    }
    if (watcher.reconnectTimer) {
      clearTimeout(watcher.reconnectTimer);
      watcher.reconnectTimer = null;
    }
    const ws = watcher.ws;
    watcher.ws = null;
    if (ws) {
      try {
        ws.removeAllListeners();
        ws.on("error", () => {});
        if (ws.readyState === WebSocket.OPEN) {
          ws.close(1000, "detached");
          const forceTerminate = setTimeout(() => {
            try {
              if (ws.readyState !== WebSocket.CLOSED) {
                ws.terminate();
              }
            } catch {
              // Ignore
            }
          }, 250);
          forceTerminate.unref?.();
        } else if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.CLOSING) {
          ws.terminate();
        }
      } catch {
        // Best-effort close
      }
    }
  };

  const disposeAllMurWatchers = (): void => {
    for (const origin of Array.from(murWatchers.keys())) {
      disposeMurWatcher(origin);
    }
  };

  const startMurWatcher = (origin: string, wsUrl: string, initialBoardIds: Set<string>): void => {
    const watcher: MurOriginWatcher = {
      origin,
      wsUrl,
      boardIds: new Set(initialBoardIds),
      ws: null,
      debounceTimer: null,
      reconnectTimer: null,
      reconnectAttempt: 0,
      rebakeInFlight: false,
      rebakeQueued: false,
      pendingReason: "manifest",
      disposed: false,
    };
    murWatchers.set(origin, watcher);

    const triggerRebake = (): void => {
      if (watcher.disposed || shuttingDown) return;
      if (watcher.rebakeInFlight) {
        watcher.rebakeQueued = true;
        return;
      }
      watcher.rebakeInFlight = true;

      const job = (async () => {
        try {
          while (!watcher.disposed && !shuttingDown) {
            watcher.rebakeQueued = false;
            const reason = watcher.pendingReason || "manifest";
            const excludedPorts = getExcludedCanvasPorts();

            for (const boardId of Array.from(watcher.boardIds)) {
              if (watcher.disposed || shuttingDown) break;
              const managed = boardManager.findBoard(boardId);
              if (!managed || managed.store.isDisposed()) continue;

              const doc = managed.store.getCanvas();
              const murNodes = doc.nodes.filter((n) => {
                if (n.type !== "web-preview" || n.source.kind !== "url") return false;
                const parsed = parseLoopbackMurOrigin(n.source.url, excludedPorts);
                return parsed?.origin === watcher.origin;
              });

              const updatedNodeIds: string[] = [];
              for (const node of murNodes) {
                if (watcher.disposed || shuttingDown || managed.store.isDisposed()) break;
                if (node.type !== "web-preview" || node.source.kind !== "url") continue;
                try {
                  await managed.snapshotCache.getOrBakeSnapshot({
                    node,
                    targetUrl: node.source.url,
                    forceRefresh: true,
                  });
                  updatedNodeIds.push(node.id);
                } catch {
                  // Best-effort re-bake; ignore transient screenshot errors
                }
              }

              if (updatedNodeIds.length > 0 && !watcher.disposed && !shuttingDown) {
                const updatedSet = new Set(updatedNodeIds);
                for (const [transferId, entry] of transferCache.entries()) {
                  if (
                    entry.boardId === managed.id &&
                    entry.kind === "snapshot" &&
                    updatedSet.has(entry.ref)
                  ) {
                    transferCache.delete(transferId);
                  }
                }
                try {
                  orca.panels.post("canvas:snapshot-updated", {
                    boardId: managed.id,
                    nodeIds: updatedNodeIds,
                    origin: watcher.origin,
                    reason,
                    updatedAt: Date.now(),
                  });
                } catch {
                  // Ignore if no Custom Editor panel is open
                }
              }
            }

            if (!watcher.rebakeQueued) break;
          }
        } finally {
          watcher.rebakeInFlight = false;
        }
      })();

      activeMurRebakes.add(job);
      void job.finally(() => {
        activeMurRebakes.delete(job);
      });
    };

    const scheduleRebake = (reason: string): void => {
      if (watcher.disposed || shuttingDown) return;
      watcher.pendingReason = reason;
      if (watcher.debounceTimer) {
        clearTimeout(watcher.debounceTimer);
      }
      watcher.debounceTimer = setTimeout(() => {
        watcher.debounceTimer = null;
        triggerRebake();
      }, MUR_REBAKE_DEBOUNCE_MS);
      watcher.debounceTimer.unref?.();
    };

    const scheduleReconnect = (): void => {
      if (watcher.disposed || shuttingDown || watcher.reconnectTimer) return;
      const delay = Math.min(
        MUR_WS_RECONNECT_MAX_MS,
        MUR_WS_RECONNECT_BASE_MS * Math.pow(2, watcher.reconnectAttempt),
      );
      watcher.reconnectAttempt = Math.min(watcher.reconnectAttempt + 1, 6);
      watcher.reconnectTimer = setTimeout(() => {
        watcher.reconnectTimer = null;
        connectSocket();
      }, delay);
      watcher.reconnectTimer.unref?.();
    };

    const connectSocket = (): void => {
      if (watcher.disposed || shuttingDown) return;
      let ws: WebSocket;
      try {
        ws = new WebSocket(watcher.wsUrl, {
          headers: { Origin: watcher.origin },
        });
      } catch {
        scheduleReconnect();
        return;
      }
      watcher.ws = ws;

      ws.on("open", () => {
        if (watcher.disposed || shuttingDown) {
          try {
            ws.close(1000, "detached");
          } catch {
            // Ignore
          }
          return;
        }
        watcher.reconnectAttempt = 0;
      });

      ws.on("message", (raw) => {
        if (watcher.disposed || shuttingDown) return;
        try {
          const parsed = JSON.parse(String(raw)) as { type?: unknown };
          if (parsed && (parsed.type === "manifest" || parsed.type === "assets-changed")) {
            scheduleRebake(parsed.type);
          }
        } catch {
          // Ignore non-JSON MUR frames
        }
      });

      ws.on("close", () => {
        if (watcher.ws === ws) {
          watcher.ws = null;
        }
        scheduleReconnect();
      });

      ws.on("error", () => {
        // Error is followed by close; swallow to prevent unhandled error events
      });
    };

    connectSocket();
  };

  const reconcileMurWatchers = (): void => {
    if (shuttingDown) {
      disposeAllMurWatchers();
      return;
    }

    const excludedPorts = getExcludedCanvasPorts();
    const desired = new Map<string, { wsUrl: string; boardIds: Set<string> }>();

    for (const [clientKey, boardId] of Array.from(attachedEditorClients.entries())) {
      const managed = boardManager.findBoard(boardId);
      if (!managed || managed.store.isDisposed()) {
        attachedEditorClients.delete(clientKey);
        continue;
      }
      const doc = managed.store.getCanvas();
      for (const node of doc.nodes) {
        if (node.type !== "web-preview" || node.source.kind !== "url") continue;
        const target = parseLoopbackMurOrigin(node.source.url, excludedPorts);
        if (!target) continue;
        let entry = desired.get(target.origin);
        if (!entry) {
          entry = { wsUrl: target.wsUrl, boardIds: new Set() };
          desired.set(target.origin, entry);
        }
        entry.boardIds.add(managed.id);
      }
    }

    for (const origin of Array.from(murWatchers.keys())) {
      if (!desired.has(origin)) {
        disposeMurWatcher(origin);
      }
    }

    for (const [origin, info] of desired.entries()) {
      const existing = murWatchers.get(origin);
      if (existing && !existing.disposed) {
        existing.boardIds = info.boardIds;
      } else {
        startMurWatcher(origin, info.wsUrl, info.boardIds);
      }
    }
  };

  // Subscribe to BoardManager events -> sync Custom Editors, Sidebar Panel, Status Bar, Notifications
  const unsubBoardChange = boardManager.onChange(({ boardId, document }) => {
    if (shuttingDown) return;
    const fileWriteError = boardManager.getFileWriteError(boardId);
    const serialized = JSON.stringify(document);
    try {
      if (Buffer.byteLength(serialized, "utf-8") <= MAX_POST_SYNC_BYTES) {
        orca.panels.post("canvas:sync", {
          boardId,
          version: document.currentVersion,
          document: document as unknown as Record<string, unknown>,
          fileWriteError,
        });
      } else {
        orca.panels.post("canvas:sync", {
          boardId,
          version: document.currentVersion,
          truncated: true,
          fileWriteError,
        });
      }
    } catch {
      // Ignore when no panels/editors are open
    }
    reconcileMurWatchers();
    void updateStatusBar(false);
    pushSummaryEverywhere();
  });

  const unsubFileWriteError = boardManager.onFileWriteError(({ boardId, error }) => {
    if (shuttingDown) return;
    try {
      const managed = boardManager.findBoard(boardId);
      if (managed) {
        orca.panels.post("canvas:sync", {
          boardId: managed.id,
          version: managed.store.getCanvas().currentVersion,
          fileWriteError: error,
        });
      }
    } catch {
      // Ignore when no panels/editors are open
    }
  });

  const unsubBoardActivity = boardManager.onActivity(({ boardId, activity }) => {
    if (shuttingDown) return;
    try {
      orca.panels.post("canvas:activity", {
        boardId,
        activity: activity as unknown as Record<string, unknown>,
      });
    } catch {
      // Ignore
    }
    void updateStatusBar(true);
    if (settings.notifyOnAgentActivity && !READ_ONLY_ACTIVITY_ACTIONS.has(activity.action)) {
      const eventId = activity.id?.trim() || "";
      if (eventId && (seenActivityEventIds.has(eventId) || inFlightNotifications.has(`evt::${eventId}`))) {
        return;
      }

      // P3-01: Prefer stable authenticated actorId over display-name inference for cooldown
      const actorName = activity.agentName || "Agent";
      const explicitActorId = activity.actorId?.trim() || "";
      const matchedAgent = !explicitActorId
        ? currentAgents.find(
            (a) =>
              (a.title && a.title.trim().toLowerCase() === actorName.trim().toLowerCase()) ||
              (a.agent && a.agent.trim().toLowerCase() === actorName.trim().toLowerCase()),
          )
        : undefined;
      const matchedTerminalId = matchedAgent?.terminalId || matchedAgent?.sessionId || undefined;
      const stablePrincipal = explicitActorId || matchedTerminalId || activity.agentName?.trim() || "agent";
      const cooldownKey = activity.focusSessionId
        ? `${boardId}::${stablePrincipal}::session:${activity.focusSessionId}`
        : `${boardId}::${stablePrincipal}`;
      const nowMs = Date.now();

      // Prune expired / excess notification cooldown entries
      if (lastNotificationAt.size >= MAX_NOTIFICATION_KEYS) {
        for (const [k, ts] of lastNotificationAt.entries()) {
          if (nowMs - ts >= NOTIFICATION_COOLDOWN_MS) {
            lastNotificationAt.delete(k);
          }
        }
        while (lastNotificationAt.size >= MAX_NOTIFICATION_KEYS) {
          const oldestKey = lastNotificationAt.keys().next().value;
          if (oldestKey === undefined) break;
          lastNotificationAt.delete(oldestKey);
        }
      }
      while (seenActivityEventIds.size >= MAX_NOTIFICATION_KEYS) {
        const oldestEvent = seenActivityEventIds.values().next().value;
        if (oldestEvent === undefined) break;
        seenActivityEventIds.delete(oldestEvent);
      }

      const prevMs = lastNotificationAt.get(cooldownKey) ?? 0;
      if (!inFlightNotifications.has(cooldownKey) && nowMs - prevMs >= NOTIFICATION_COOLDOWN_MS) {
        inFlightNotifications.add(cooldownKey);
        if (eventId) inFlightNotifications.add(`evt::${eventId}`);
        void orca.host
          .call("notifications.show", {
            title: `Design Canvas · ${actorName}`,
            body: activity.detail,
          })
          .then((res) => {
            if (!shuttingDown && res?.delivered !== false) {
              lastNotificationAt.set(cooldownKey, Date.now());
              if (eventId) seenActivityEventIds.add(eventId);
            }
          })
          .catch(() => {
            // Do not consume cooldown or event dedup when notification delivery fails
          })
          .finally(() => {
            inFlightNotifications.delete(cooldownKey);
            if (eventId) inFlightNotifications.delete(`evt::${eventId}`);
          });
      }
    }
  });

  const unsubBoardHistory = boardManager.onHistory(({ boardId, latestVersion, totalVersions }) => {
    if (shuttingDown) return;
    try {
      orca.panels.post("canvas:history", {
        boardId,
        latestVersion: latestVersion as unknown as Record<string, unknown>,
        totalVersions,
      });
    } catch {
      // Ignore
    }
  });

  const unsubRegistry = boardManager.onRegistryChanged(() => {
    if (shuttingDown) return;
    reconcileMurWatchers();
    void updateStatusBar(false);
    pushSummaryEverywhere();
  });

  // Subscribe to Orca workspace, agent, and settings events (with generation guards against stale out-of-order responses)
  disposables.push(
    orca.events.on("workspace.changed", async ({ context }) => {
      if (shuttingDown) return;
      const myWsGen = ++workspaceEventGen;
      if (context?.workspaceId) {
        const wsPath = await resolveWorkspacePath(context.workspaceId);
        if (shuttingDown || myWsGen !== workspaceEventGen) return;
        currentWorkspace = {
          workspaceId: context.workspaceId,
          branch: context.branch,
          displayName: context.displayName,
          path: wsPath,
          terminals: context.terminals,
        };
        boardManager.setActiveWorkspace(context.workspaceId, wsPath);
      } else {
        if (shuttingDown || myWsGen !== workspaceEventGen) return;
        currentWorkspace = null;
        boardManager.setActiveWorkspace(null, null);
      }

      const myAgentGen = ++agentRefreshGen;
      try {
        const agentRes = await orca.host.call(
          "agents.list",
          currentWorkspace?.workspaceId ? { workspaceId: currentWorkspace.workspaceId } : undefined,
        );
        if (shuttingDown || myAgentGen !== agentRefreshGen || myWsGen !== workspaceEventGen) return;
        currentAgents = agentRes.agents;
      } catch {
        if (shuttingDown || myAgentGen !== agentRefreshGen || myWsGen !== workspaceEventGen) return;
        currentAgents = [];
      }
      if (shuttingDown || myWsGen !== workspaceEventGen) return;
      await updateStatusBar(false);
      pushSummaryEverywhere();
    }),
  );

  disposables.push(
    orca.events.on("agent.status.changed", async () => {
      if (shuttingDown) return;
      const myWsGen = workspaceEventGen;
      const myAgentGen = ++agentRefreshGen;
      try {
        const agentRes = await orca.host.call(
          "agents.list",
          currentWorkspace?.workspaceId ? { workspaceId: currentWorkspace.workspaceId } : undefined,
        );
        if (shuttingDown || myAgentGen !== agentRefreshGen || myWsGen !== workspaceEventGen) return;
        currentAgents = agentRes.agents;
      } catch {
        if (shuttingDown || myAgentGen !== agentRefreshGen || myWsGen !== workspaceEventGen) return;
        // Keep last known list
      }
      pushSummaryEverywhere();
    }),
  );

  disposables.push(
    orca.settings.onDidChange(async () => {
      if (shuttingDown) return;
      settings = await readSettings();
      if (shuttingDown) return;
      appInstance?.broadcastTheme(themeScheme, settings.themeMode);
      pushSummaryEverywhere();
    }),
  );

  // Hook: auto-bind workspace or correlated explicit launch Design Canvas board & stable focusSessionId on agent launch (M6)
  disposables.push(
    orca.hooks.on("agent.launch.before", (event, next) => {
      if (!settings.injectAgentEnv) return next(event);
      prunePendingLaunchOverrides();
      const wsKey = event.workspaceId ?? "";
      const agentKey = (event.agent ?? "").toLowerCase();
      const requestedNonce = event.env?.DESIGN_CANVAS_LAUNCH_NONCE?.trim() || "";
      let override: PendingLaunchOverride | undefined;

      if (requestedNonce) {
        const idx = pendingLaunchOverrides.findIndex((entry) => entry.launchNonce === requestedNonce);
        if (idx !== -1) {
          [override] = pendingLaunchOverrides.splice(idx, 1);
        }
      } else {
        const idx = pendingLaunchOverrides.findIndex(
          (entry) => entry.workspaceId === wsKey && entry.agentKind === agentKey,
        );
        if (idx !== -1) {
          [override] = pendingLaunchOverrides.splice(idx, 1);
        }
      }

      const boardId = override?.boardId || boardManager.getActiveBoardId(event.workspaceId ?? null);
      const urlParams = new URLSearchParams({ board: boardId });
      if (override?.focusSessionId) {
        urlParams.set("focus", override.focusSessionId);
      }
      if (override?.agentName) {
        urlParams.set("agent", override.agentName);
      }
      const signedCap = appInstance?.issueScopedCapability({
        role: "agent",
        boardId,
        focusSessionId: override?.focusSessionId,
        agentName: override?.agentName || agentKey || undefined,
        principalId: `launch_${crypto.randomUUID()}`,
      });
      if (signedCap) {
        urlParams.set("cap", signedCap);
      }

      return next({
        ...event,
        env: {
          ...event.env,
          DESIGN_CANVAS_BOARD: boardId,
          DESIGN_CANVAS_URL: `http://127.0.0.1:${serverPort}/mcp?${urlParams.toString()}`,
          ...(signedCap ? { CANVAS_CAPABILITY: signedCap } : {}),
          ...(override?.focusSessionId ? { CANVAS_FOCUS: override.focusSessionId } : {}),
          ...(override?.focusSessionName ? { CANVAS_FOCUS_NAME: override.focusSessionName } : {}),
          ...(override?.agentName ? { CANVAS_AGENT: override.agentName } : {}),
          ...(override?.launchNonce ? { DESIGN_CANVAS_LAUNCH_NONCE: override.launchNonce } : {}),
        },
      });
    }),
  );

  // Register Command Palette commands
  disposables.push(
    orca.commands.register("canvas.openBoard", async () => {
      const res = await openBoardSmart({ mode: "auto" });
      return res.ok
        ? `Opened Design Canvas (${res.surface})`
        : `Design Canvas ready at ${res.url} (${res.reason || "open in browser"})`;
    }),
  );

  disposables.push(
    orca.commands.register("canvas.openInBrowser", async () => {
      const res = await openBoardSmart({ mode: "embedded-browser" });
      return res.ok ? `Opened Design Canvas at ${res.url}` : `Design Canvas ready at ${res.url}`;
    }),
  );

  disposables.push(
    orca.commands.register("canvas.openInEditor", async () => {
      const res = await openBoardSmart({ mode: "custom-editor" });
      return res.ok ? `Opened ${res.filePath || "Design Canvas"} in Editor` : res.reason || "Unable to open editor";
    }),
  );

  disposables.push(
    orca.commands.register("canvas.newBoard", async () => {
      const boardName = currentWorkspace?.displayName
        ? `${currentWorkspace.displayName} Board ${boardManager.listBoards(currentWorkspace.workspaceId).length + 1}`
        : `Design Board ${boardManager.listBoards().length + 1}`;
      const managed = boardManager.createBoard({
        name: boardName,
        workspaceId: currentWorkspace?.workspaceId ?? null,
        workspacePath: currentWorkspace?.path ?? null,
        setActive: true,
      });
      const res = await openBoardSmart({ boardId: managed.id, mode: "auto" });
      return `Created "${boardName}" (${res.surface})`;
    }),
  );

  disposables.push(
    orca.commands.register("canvas.launchAgentOnFocus", async () => {
      const launched = await launchOrcaAgent({});
      return `Launched ${settings.defaultAgent} on active Focus Session (terminal ${launched.terminalId})`;
    }),
  );

  // ==================== Panel & Custom Editor RPC Handlers ====================

  disposables.push(
    orca.panels.handle("orca.getSummary", async () => {
      return buildSummary();
    }),
  );

  disposables.push(
    orca.panels.handle("orca.openBoard", async (input) => {
      return openBoardSmart(input);
    }),
  );

  disposables.push(
    orca.panels.handle("orca.createBoard", async (input) => {
      const name = input.name?.trim() || `Design Board ${boardManager.listBoards().length + 1}`;
      const managed = boardManager.createBoard({
        name,
        workspaceId: currentWorkspace?.workspaceId ?? null,
        workspacePath: currentWorkspace?.path ?? null,
        setActive: true,
      });
      const opened = await openBoardSmart({ boardId: managed.id, mode: input.openMode ?? "auto" });
      const summary = boardManager.listBoards(currentWorkspace?.workspaceId ?? null).find((b) => b.id === managed.id)!;
      return { board: summary, opened };
    }),
  );

  disposables.push(
    orca.panels.handle("orca.activateBoard", async ({ boardId }) => {
      boardManager.setActiveBoard(boardId, currentWorkspace?.workspaceId ?? null);
      return buildSummary();
    }),
  );

  disposables.push(
    orca.panels.handle("orca.navigateCanvas", async ({ boardId, target }) => {
      const resolved = boardManager.resolveBoard(boardId);
      appInstance?.broadcastNavigate(resolved.id, target as CanvasNavigateTarget);
      try {
        orca.panels.post("canvas:navigate", { boardId: resolved.id, target });
      } catch {
        // Ignore
      }
      return { ok: true as const };
    }),
  );

  disposables.push(
    orca.panels.handle("orca.launchAgent", async (input) => {
      return launchOrcaAgent(input);
    }),
  );

  disposables.push(
    orca.panels.handle("orca.sendToAgent", async (input) => {
      return sendToOrcaAgent(input);
    }),
  );

  disposables.push(
    orca.panels.handle("orca.focusTerminal", async ({ terminalId }) => {
      return orca.host.call("terminal.focus", { terminalId });
    }),
  );

  disposables.push(
    orca.panels.handle("orca.reportTheme", async ({ colorScheme }) => {
      if (colorScheme === "light" || colorScheme === "dark") {
        themeScheme = colorScheme;
        appInstance?.broadcastTheme(themeScheme, settings.themeMode);
      }
      return { ok: true as const };
    }),
  );

  disposables.push(
    orca.panels.handle("canvas.selection.get", async (input) => {
      return getBoardSelection(input?.boardId);
    }),
  );

  disposables.push(
    orca.panels.handle("canvas.selection.set", async (input) => {
      setBoardSelection(input as CanvasSelectionState);
      return { ok: true as const };
    }),
  );

  disposables.push(
    orca.panels.handle("canvas.uiAction", async ({ boardId, action }) => {
      dispatchBoardUiAction(boardId, action as CanvasUiAction);
      return { ok: true as const };
    }),
  );

  disposables.push(
    orca.panels.handle("canvas.attach", async (input) => {
      if (shuttingDown) {
        throw new Error("Design Canvas worker is shutting down");
      }
      // H5: Check readOnly BEFORE calling attachEditorDocument so read-only tabs never hydrate or mutate state/disk
      const isReadOnly = Boolean(input.readOnly);
      const explicitClientId = input.clientId?.trim();
      if (isReadOnly && explicitClientId) {
        readOnlyClients.add(explicitClientId);
      }

      // H3: If filePath is provided, only associate with currentWorkspace if filePath actually lives inside it
      let attachWorkspaceId: string | null | undefined = currentWorkspace?.workspaceId ?? null;
      let attachWorkspacePath: string | null | undefined = currentWorkspace?.path ?? null;
      const incomingFilePath = input.filePath?.trim() || null;
      if (incomingFilePath) {
        if (currentWorkspace?.path) {
          const rel = path.relative(path.resolve(currentWorkspace.path), path.resolve(incomingFilePath));
          if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
            attachWorkspaceId = undefined;
            attachWorkspacePath = undefined;
          }
        } else {
          attachWorkspaceId = undefined;
          attachWorkspacePath = undefined;
        }
      }

      const externalMerge = Boolean((input as typeof input & { externalMerge?: boolean }).externalMerge);
      const attached = boardManager.attachEditorDocument({
        boardId: input.boardId,
        document: input.document as Partial<CanvasDocument>,
        workspaceId: attachWorkspaceId,
        workspacePath: attachWorkspacePath,
        filePath: incomingFilePath,
        baseVersion: input.baseVersion,
        readOnly: isReadOnly,
        clientId: input.clientId,
        externalMerge,
      });
      const managed = attached.board;

      const clientKey = resolveClientKey(input.clientId, managed.id);
      if (isReadOnly) {
        readOnlyClients.add(clientKey);
      } else {
        readOnlyClients.delete(clientKey);
      }
      attachedEditorClients.set(clientKey, managed.id);
      reconcileMurWatchers();

      return {
        boardId: managed.id,
        document: managed.store.getCanvas() as unknown as Record<string, unknown>,
        fileBacked: attached.fileBacked,
        attachStatus: attached.status,
        readOnly: readOnlyClients.has(clientKey),
        fileWriteError: boardManager.getFileWriteError(managed.id),
        serverPort,
        serverUrl: getServerUrl(managed.id),
        mcpUrl: getMcpUrl(),
      };
    }),
  );

  disposables.push(
    orca.panels.handle("canvas.detach", async (input) => {
      if (shuttingDown) {
        return { ok: true as const };
      }
      const explicitClientId = input?.clientId?.trim();
      if (explicitClientId) {
        attachedEditorClients.delete(explicitClientId);
        readOnlyClients.delete(explicitClientId);
      } else if (input?.boardId?.trim()) {
        const key = resolveClientKey(undefined, input.boardId.trim());
        attachedEditorClients.delete(key);
        readOnlyClients.delete(key);
      }
      reconcileMurWatchers();
      return { ok: true as const };
    }),
  );

  disposables.push(
    orca.panels.handle("canvas.rpc", async ({ boardId, clientId, action, payload }) => {
      if (shuttingDown) {
        throw new Error("Design Canvas worker is shutting down");
      }
      const explicitClientId = clientId?.trim();
      if (explicitClientId && readOnlyClients.has(explicitClientId) && !READ_ONLY_CANVAS_RPC_ACTIONS.has(action)) {
        throw new Error("This canvas attachment is read-only");
      }
      const managed = boardManager.resolveBoard(boardId);
      const clientKey = resolveClientKey(clientId, managed.id);
      if (!READ_ONLY_CANVAS_RPC_ACTIONS.has(action) && readOnlyClients.has(clientKey)) {
        throw new Error("This canvas attachment is read-only");
      }
      const { store, snapshotCache } = managed;
      const p = (payload ?? {}) as Record<string, unknown>;

      const dispatch = async (act: CanvasRpcAction): Promise<unknown> => {
        switch (act) {
          case "getCanvas":
            return store.getCanvas();
          case "renameCanvas": {
            const expectedVersion =
              typeof p.expectedVersion === "number" && Number.isInteger(p.expectedVersion)
                ? p.expectedVersion
                : undefined;
            return store.renameCanvas(String(p.name || ""), undefined, expectedVersion);
          }
          case "createNote":
            return store.addNoteNode({
              title: typeof p.title === "string" ? p.title : undefined,
              content: typeof p.content === "string" ? p.content : undefined,
              description: typeof p.description === "string" ? p.description : undefined,
              color: p.color as "neutral" | "amber" | "indigo" | "emerald" | undefined,
              x: typeof p.x === "number" ? p.x : 120,
              y: typeof p.y === "number" ? p.y : 120,
              width: typeof p.width === "number" ? p.width : undefined,
              height: typeof p.height === "number" ? p.height : undefined,
              createdBy: "human",
            });
          case "createWebPreview":
            return store.addWebPreviewNode({
              source: p.source as { kind: "url"; url: string } | { kind: "html"; html: string; css?: string },
              title: typeof p.title === "string" ? p.title : undefined,
              description: typeof p.description === "string" ? p.description : undefined,
              viewportPreset: p.viewportPreset as "desktop" | "laptop" | "tablet" | "mobile" | "custom" | "responsive" | undefined,
              viewportWidth: typeof p.viewportWidth === "number" ? p.viewportWidth : undefined,
              viewportHeight: typeof p.viewportHeight === "number" ? p.viewportHeight : undefined,
              x: typeof p.x === "number" ? p.x : undefined,
              y: typeof p.y === "number" ? p.y : undefined,
              width: typeof p.width === "number" ? p.width : undefined,
              height: typeof p.height === "number" ? p.height : undefined,
              createdBy: "human",
            });
          case "patchNode": {
            const nodeId = String(p.nodeId || "");
            const patch = (p.patch ?? {}) as UpdateNodeInput;
            const updated = store.updateNode(nodeId, patch);
            if (!updated) throw new Error("Node not found");
            if (
              updated.type === "web-preview" &&
              (patch.source !== undefined ||
                patch.viewportPreset !== undefined ||
                patch.viewportWidth !== undefined ||
                patch.viewportHeight !== undefined ||
                patch.bumpRevision)
            ) {
              snapshotCache.invalidateNode(updated.id);
            }
            return updated;
          }
          case "removeNode": {
            const nodeId = String(p.nodeId || "");
            const ok = store.deleteNode(nodeId);
            if (!ok) throw new Error("Node not found");
            snapshotCache.invalidateNode(nodeId);
            return { ok: true };
          }
          case "batchMoveNodes":
            return { nodes: store.batchMoveNodes((p.moves ?? []) as Array<{ id: string; x: number; y: number }>) };
          case "createGroup":
            return store.addGroup({ ...(p as CreateGroupInput), createdBy: "human" });
          case "patchGroup": {
            const updated = store.updateGroup(String(p.groupId || ""), (p.patch ?? {}) as UpdateGroupInput);
            if (!updated) throw new Error("Group not found");
            return updated;
          }
          case "removeGroup": {
            const groupId = String(p.groupId || "");
            const deleteMembers = Boolean(p.deleteMembers);
            const memberIds = deleteMembers ? store.getNodesInGroup(groupId).map((n) => n.id) : [];
            const ok = store.deleteGroup(groupId, { deleteMembers });
            if (!ok) throw new Error("Group not found");
            for (const id of memberIds) snapshotCache.invalidateNode(id);
            return { ok: true };
          }
          case "fetchFocusSessions":
            return store.listFocusSessions();
          case "createFocusSession":
            return store.createFocusSession(p as unknown as CreateFocusSessionInput);
          case "updateFocusSession": {
            const patch = { ...((p.patch ?? {}) as UpdateFocusSessionInput) };
            if (
              patch.expectedVersion === undefined &&
              typeof p.expectedVersion === "number" &&
              Number.isInteger(p.expectedVersion)
            ) {
              patch.expectedVersion = p.expectedVersion;
            }
            if (patch.expectedVersion !== undefined) {
              const liveVersion = store.getCanvas().currentVersion;
              if (liveVersion !== patch.expectedVersion) {
                throw new Error(
                  `VERSION_CONFLICT: Canvas moved to version ${liveVersion} (expected ${patch.expectedVersion}). Reload or reconcile before updating focus session.`,
                );
              }
            }
            const updated = store.updateFocusSession(String(p.ref || ""), patch);
            if (!updated) throw new Error("Focus session not found");
            return updated;
          }
          case "toggleFocusSessionItems": {
            const updated = store.toggleFocusSessionItems(
              String(p.ref || ""),
              (p.input ?? {}) as ToggleFocusSessionInput,
            );
            if (!updated) throw new Error("Focus session not found");
            return updated;
          }
          case "deleteFocusSession": {
            const ok = store.deleteFocusSession(String(p.ref || ""));
            if (!ok) throw new Error("Focus session not found");
            return { ok: true };
          }
          case "setFocus":
            return store.setFocus(p as unknown as SetFocusInput);
          case "toggleFocus":
            return store.toggleFocus(p as unknown as ToggleFocusInput);
          case "clearFocus":
            return store.clearFocus(typeof p.sessionRef === "string" ? p.sessionRef : undefined);
          case "createThread":
            return store.createThread({
              anchor: p.anchor as CommentThread["anchor"],
              body: String(p.body || ""),
              author: "human",
              authorName: typeof p.authorName === "string" ? p.authorName : "You",
            });
          case "replyToThread": {
            const updated = store.replyToThread(String(p.threadId || ""), {
              body: String(p.body || ""),
              author: "human",
              authorName: "You",
            });
            if (!updated) throw new Error("Thread not found");
            return updated;
          }
          case "patchThread": {
            const updated = store.updateThread(
              String(p.threadId || ""),
              (p.patch ?? {}) as { status?: "open" | "resolved"; anchor?: CommentThread["anchor"] },
            );
            if (!updated) throw new Error("Thread not found");
            return updated;
          }
          case "removeThread": {
            const ok = store.deleteThread(String(p.threadId || ""));
            if (!ok) throw new Error("Thread not found");
            return { ok: true };
          }
          case "fetchHistory":
            return store.listHistory({
              limit: typeof p.limit === "number" ? p.limit : undefined,
              offset: typeof p.offset === "number" ? p.offset : undefined,
              actorName: typeof p.actor === "string" ? p.actor : undefined,
              role: p.role === "human" || p.role === "agent" ? p.role : undefined,
              focusSessionId: typeof p.focusSessionId === "string" ? p.focusSessionId : undefined,
              entityId: typeof p.entityId === "string" ? p.entityId : undefined,
              checkpointsOnly: Boolean(p.checkpointsOnly),
            });
          case "fetchVersionDetail": {
            const detail = store.getVersion(Number(p.version), { includeSnapshot: Boolean(p.includeSnapshot) });
            if (!detail) throw new Error("Version not found");
            return detail;
          }
          case "compareVersions":
            return store.compareVersions(Number(p.fromVersion), Number(p.toVersion));
          case "createCheckpoint":
            return store.createCheckpoint(p as unknown as CreateCheckpointInput);
          case "revertVersion": {
            const result = store.revertVersion(Number(p.version), (p.input ?? {}) as RevertVersionInput);
            for (const id of result.affectedWebPreviewIds) snapshotCache.invalidateNode(id);
            return result;
          }
          case "fetchExportContext": {
            const focusSession = typeof p.focusSession === "string" ? p.focusSession : undefined;
            return {
              markdown: store.buildAgentMarkdownContext(undefined, focusSession),
              document: store.getCanvas(),
              dataDir: store.dataDir,
            };
          }
          case "listBoards":
            return {
              activeBoardId: boardManager.getActiveBoardId(currentWorkspace?.workspaceId ?? null),
              boards: boardManager.listBoards(currentWorkspace?.workspaceId ?? null),
            };
          case "createBoard": {
            const created = boardManager.createBoard({
              name: typeof p.name === "string" ? p.name : undefined,
              workspaceId: currentWorkspace?.workspaceId ?? null,
              workspacePath: currentWorkspace?.path ?? null,
              setActive: p.setActive !== false,
            });
            return { id: created.id, name: created.store.getCanvas().name, document: created.store.getCanvas() };
          }
          case "activateBoard": {
            const next = boardManager.setActiveBoard(String(p.boardId || ""), currentWorkspace?.workspaceId ?? null);
            if (explicitClientId && attachedEditorClients.has(explicitClientId)) {
              attachedEditorClients.set(explicitClientId, next.id);
              reconcileMurWatchers();
            }
            return { activeBoardId: next.id, document: next.store.getCanvas() };
          }
          case "deleteBoard": {
            const res = boardManager.deleteBoard(String(p.boardId || ""), {
              purgeData: Boolean(p.purgeData),
            });
            if (!res.deleted) throw new Error("Board not found");
            const next = boardManager.resolveBoard(res.nextActiveBoardId);
            return { deleted: true, activeBoardId: next.id, document: next.store.getCanvas() };
          }
        }
      };

      // P1-03: Pre-flight backing file integrity check BEFORE committing mutating RPC actions on file-backed boards
      const mutatesManagedBoard = !NON_BOARD_MUTATION_RPC_ACTIONS.has(action);
      if (mutatesManagedBoard && managed.record.filePath) {
        boardManager.assertBackingFileClean(managed.id);
      }
      let result: unknown;
      try {
        result = await dispatch(action);
      } catch (err) {
        if (
          err instanceof Error &&
          "code" in err &&
          typeof (err as { code?: unknown }).code === "string" &&
          !err.message.includes(String((err as { code: string }).code))
        ) {
          throw new Error(`[${(err as { code: string }).code}] ${err.message}`);
        }
        throw err;
      }
      if (mutatesManagedBoard && managed.record.filePath) {
        const writeErr = boardManager.getFileWriteError(managed.id);
        if (writeErr) {
          throw new Error(writeErr);
        }
      }
      return result;
    }),
  );

  disposables.push(
    orca.panels.handle("canvas.preview.srcdoc", async ({ boardId, nodeId, expectedRevision }) => {
      if (shuttingDown) {
        throw new Error("Design Canvas worker is shutting down");
      }
      const managed = boardManager.resolveBoard(boardId);
      const node = managed.store.getNode(nodeId);
      if (!node || node.type !== "web-preview" || node.source.kind !== "html") {
        throw new Error("Inline HTML web preview node not found");
      }
      // P2-02: Validate expectedRevision so UI never stores a mismatched revision under an older render key
      if (expectedRevision !== undefined && node.revision !== expectedRevision) {
        throw new Error(`PREVIEW_REVISION_MISMATCH: expected rev ${expectedRevision}, got ${node.revision}`);
      }

      // P2-02 / M2: Bound both raw HTML size (<= 700 KiB) and JSON-serialized IPC payload size (<= 750 KB)
      const baseRendered = managed.store.renderPreviewHtmlWithStats(node, {
        maxTotalInlinedBytes: 0,
      });
      const baseResult = {
        html: baseRendered.html,
        revision: node.revision,
        totalBytes: baseRendered.totalBytes,
        omittedAssets: baseRendered.omittedAssets,
      };
      const baseIpcBytes = Buffer.byteLength(JSON.stringify(baseResult), "utf-8");
      if (baseRendered.totalBytes > MAX_SRCDOC_RESPONSE_BYTES || baseIpcBytes > MAX_SRCDOC_IPC_BYTES) {
        throw new Error(
          `Inline HTML preview exceeds maximum RPC payload size (${MAX_SRCDOC_IPC_BYTES} bytes).`,
        );
      }

      let inlinedBudget = Math.max(
        0,
        Math.min(MAX_SRCDOC_RESPONSE_BYTES - baseRendered.totalBytes, MAX_SRCDOC_IPC_BYTES - baseIpcBytes),
      );
      let rendered = managed.store.renderPreviewHtmlWithStats(node, {
        maxTotalInlinedBytes: inlinedBudget,
      });
      let result = {
        html: rendered.html,
        revision: node.revision,
        totalBytes: rendered.totalBytes,
        omittedAssets: rendered.omittedAssets,
      };
      let ipcBytes = Buffer.byteLength(JSON.stringify(result), "utf-8");
      while (ipcBytes > MAX_SRCDOC_IPC_BYTES && inlinedBudget > 0) {
        const overflow = ipcBytes - MAX_SRCDOC_IPC_BYTES;
        inlinedBudget = Math.max(
          0,
          Math.min(Math.floor(inlinedBudget * 0.75), inlinedBudget - overflow - 4096),
        );
        rendered = managed.store.renderPreviewHtmlWithStats(node, {
          maxTotalInlinedBytes: inlinedBudget,
        });
        result = {
          html: rendered.html,
          revision: node.revision,
          totalBytes: rendered.totalBytes,
          omittedAssets: rendered.omittedAssets,
        };
        ipcBytes = Buffer.byteLength(JSON.stringify(result), "utf-8");
      }
      if (ipcBytes > MAX_SRCDOC_IPC_BYTES) {
        return baseResult;
      }
      return result;
    }),
  );

  const pruneTransferCache = () => {
    const now = Date.now();
    for (const [id, entry] of transferCache.entries()) {
      if (entry.expiresAt <= now) {
        transferCache.delete(id);
      }
    }
    while (transferCache.size > MAX_TRANSFER_CACHE_ENTRIES) {
      const oldestKey = transferCache.keys().next().value;
      if (oldestKey === undefined) break;
      transferCache.delete(oldestKey);
    }
  };

  disposables.push(
    orca.panels.handle("canvas.asset.read", async (input): Promise<AssetChunkResponse> => {
      if (shuttingDown) {
        throw new Error("Design Canvas worker is shutting down");
      }
      const managed = boardManager.resolveBoard(input.boardId);
      const { store, snapshotCache } = managed;
      const chunkSize = Math.max(64_000, Math.min(500_000, input.chunkSize ?? DEFAULT_ASSET_CHUNK_BYTES));

      if (input.kind === "asset") {
        // H9 & M7: Shared contained asset FD primitive + stable fileKey identity
        const safeName = path.basename(input.ref.split("?")[0]);
        let opened: ReturnType<typeof store.openContainedAssetFd>;
        try {
          opened = store.openContainedAssetFd(safeName);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === "ENOENT") {
            throw new Error(`Asset not found: ${safeName}`);
          }
          throw err;
        }
        const { fd, diskPath, stat, fileKey } = opened;
        try {
          const totalBytes = stat.size;
          const totalChunks = Math.max(1, Math.ceil(totalBytes / chunkSize));
          const chunkIndex = Math.max(0, Math.min(totalChunks - 1, input.chunkIndex ?? 0));
          const offset = chunkIndex * chunkSize;
          const readLen = Math.max(0, Math.min(chunkSize, totalBytes - offset));
          const sliceBuf = Buffer.allocUnsafe(readLen);
          let bytesRead = 0;
          if (readLen > 0) {
            bytesRead = fs.readSync(fd, sliceBuf, 0, readLen, offset);
          }
          return {
            mimeType: guessMimeFromExt(diskPath),
            totalBytes,
            chunkIndex,
            totalChunks,
            base64: sliceBuf.subarray(0, bytesRead).toString("base64"),
            docVersion: store.getCanvas().currentVersion,
            fileKey,
          };
        } finally {
          fs.closeSync(fd);
        }
      }

      // Immutable transfer handle cache for generated `snapshot` and `annotated` renders
      pruneTransferCache();
      let cached: CachedTransfer | undefined;
      if (input.transferId) {
        const existing = transferCache.get(input.transferId);
        if (
          existing &&
          existing.expiresAt > Date.now() &&
          existing.boardId === managed.id &&
          existing.kind === input.kind &&
          existing.ref === input.ref
        ) {
          cached = existing;
        } else if ((input.chunkIndex ?? 0) > 0) {
          // M7: Explicitly report expired transfer handle instead of silently re-rendering mid-stream
          return {
            expired: true,
            mimeType: "",
            totalBytes: 0,
            chunkIndex: input.chunkIndex ?? 0,
            totalChunks: 0,
            base64: "",
          };
        }
      }

      if (!cached) {
        let buffer: Buffer;
        let mimeType = "image/png";
        const docVersion = store.getCanvas().currentVersion;

        if (input.kind === "snapshot") {
          const node = store.getNode(input.ref);
          if (!node || node.type !== "web-preview") {
            throw new Error("Web preview node not found");
          }
          const targetUrl =
            node.source.kind === "url"
              ? node.source.url
              : buildInternalPreviewUrl(node.id, node.revision, managed.id);
          const shot = await snapshotCache.getOrBakeSnapshot({
            node,
            targetUrl,
            forceRefresh: Boolean(input.refresh),
          });
          buffer = shot.buffer;
          mimeType = "image/png";
        } else {
          // kind === "annotated"
          const node = store.getNode(input.ref);
          if (!node || (node.type !== "image" && node.type !== "video" && node.type !== "web-preview")) {
            throw new Error("Visual node not found");
          }
          const includePins = input.pins !== false;
          if (node.type === "image") {
            // P1-06: Read image bytes through the store's contained asset FD reader instead of raw disk path
            const rawBuffer = readContainedAssetBuffer(store, node.assetUrl);
            const res = await renderAnnotatedBuffer({
              rawBuffer,
              nodeId: node.id,
              fallbackWidth: node.naturalWidth,
              fallbackHeight: node.naturalHeight,
              fallbackMimeType: node.mimeType,
              threads: store.getThreadsForNode(node.id),
              includePins,
              crop: node.crop ?? null,
            });
            buffer = res.buffer;
            mimeType = res.mimeType;
          } else if (node.type === "video") {
            let frameBuf: Buffer | null = null;
            if (typeof input.timestamp === "number" && input.timestamp >= 0) {
              frameBuf = await store.extractContainedVideoFrame(node, input.timestamp);
            }
            if (!frameBuf) {
              if (node.posterUrl) {
                try {
                  frameBuf = readContainedAssetBuffer(store, node.posterUrl);
                } catch {
                  frameBuf = null;
                }
              }
              if (!frameBuf) {
                frameBuf = await store.extractContainedVideoFrame(node, 0);
              }
            }
            if (!frameBuf) throw new Error("Video frame preview unavailable");
            const res = await renderAnnotatedBuffer({
              rawBuffer: frameBuf,
              nodeId: node.id,
              fallbackWidth: node.naturalWidth,
              fallbackHeight: node.naturalHeight,
              fallbackMimeType: "image/png",
              threads: store.getThreadsForNode(node.id),
              includePins,
            });
            buffer = res.buffer;
            mimeType = res.mimeType;
          } else {
            const targetUrl =
              node.source.kind === "url"
                ? node.source.url
                : buildInternalPreviewUrl(node.id, node.revision, managed.id);
            const shot = await snapshotCache.getOrBakeSnapshot({
              node,
              targetUrl,
              forceRefresh: Boolean(input.refresh),
            });
            const res = await renderAnnotatedBuffer({
              rawBuffer: shot.buffer,
              nodeId: node.id,
              fallbackWidth: shot.width,
              fallbackHeight: shot.height,
              fallbackMimeType: "image/png",
              threads: store.getThreadsForNode(node.id),
              includePins,
            });
            buffer = res.buffer;
            mimeType = res.mimeType;
          }
        }

        const transferId = nanoid(12);
        cached = {
          id: transferId,
          boardId: managed.id,
          kind: input.kind,
          ref: input.ref,
          mimeType,
          docVersion,
          buffer,
          expiresAt: Date.now() + TRANSFER_CACHE_TTL_MS,
        };
        transferCache.set(transferId, cached);
        pruneTransferCache();
      }

      const totalBytes = cached.buffer.length;
      const totalChunks = Math.max(1, Math.ceil(totalBytes / chunkSize));
      const chunkIndex = Math.max(0, Math.min(totalChunks - 1, input.chunkIndex ?? 0));
      const start = chunkIndex * chunkSize;
      const slice = cached.buffer.subarray(start, Math.min(totalBytes, start + chunkSize));

      return {
        mimeType: cached.mimeType,
        totalBytes,
        chunkIndex,
        totalChunks,
        base64: slice.toString("base64"),
        transferId: cached.id,
        docVersion: cached.docVersion,
      };
    }),
  );

  disposables.push(
    orca.panels.handle("canvas.upload.start", async (input) => {
      if (shuttingDown) {
        throw new Error("Design Canvas worker is shutting down");
      }
      if (pendingUploads.size >= MAX_CONCURRENT_UPLOADS) {
        throw new Error(`Too many concurrent uploads (max ${MAX_CONCURRENT_UPLOADS}).`);
      }
      const managed = boardManager.resolveBoard(input.boardId);
      const clientKey = resolveClientKey((input as UploadStartInput & { clientId?: string }).clientId, managed.id);
      if (readOnlyClients.has(clientKey)) {
        throw new Error("This canvas attachment is read-only");
      }
      const isVideo = isVideoMimeOrExt(input.mimeType, input.filename);
      const maxAllowedBytes = isVideo ? MAX_VIDEO_UPLOAD_BYTES : MAX_IMAGE_UPLOAD_BYTES;
      if (
        !Number.isFinite(input.totalBytes) ||
        !Number.isInteger(input.totalBytes) ||
        input.totalBytes <= 0 ||
        input.totalBytes > maxAllowedBytes
      ) {
        throw new Error(
          `Upload size (${input.totalBytes} bytes) exceeds the ${Math.round(maxAllowedBytes / (1024 * 1024))} MiB limit for ${
            isVideo ? "videos" : "images"
          }.`,
        );
      }
      if (
        !Number.isFinite(input.totalChunks) ||
        !Number.isInteger(input.totalChunks) ||
        input.totalChunks < 1 ||
        input.totalChunks > MAX_UPLOAD_CHUNKS
      ) {
        throw new Error(`Invalid upload chunk count (must be 1..${MAX_UPLOAD_CHUNKS}).`);
      }

      const uploadId = nanoid(12);
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-upload-"));
      pendingUploads.set(uploadId, {
        id: uploadId,
        boardId: managed.id,
        clientKey,
        storeRef: managed.store,
        input,
        tempDir,
        maxAllowedBytes,
        chunkSizes: new Array(input.totalChunks).fill(null),
        receivedBytes: 0,
        receivedCount: 0,
        createdAt: Date.now(),
        finalizing: false,
        cancelled: false,
      });
      return { uploadId };
    }),
  );

  disposables.push(
    orca.panels.handle("canvas.upload.chunk", async ({ uploadId, index, base64 }) => {
      if (shuttingDown) {
        throw new Error("Design Canvas worker is shutting down");
      }
      const up = pendingUploads.get(uploadId);
      if (!up || up.cancelled) throw new Error("Upload session expired or not found");
      if (up.finalizing) throw new Error("Upload is already finalizing");
      if (!Number.isInteger(index) || index < 0 || index >= up.chunkSizes.length) {
        throw new Error("Invalid chunk index");
      }
      const maxEncodedLen = Math.ceil((MAX_UPLOAD_CHUNK_BYTES * 4) / 3) + 8;
      if (typeof base64 !== "string" || base64.length > maxEncodedLen) {
        throw new Error(`Upload chunk exceeds maximum chunk size (${Math.round(MAX_UPLOAD_CHUNK_BYTES / (1024 * 1024))} MiB).`);
      }
      const decoded = Buffer.from(base64, "base64");
      if (decoded.length > MAX_UPLOAD_CHUNK_BYTES) {
        throw new Error(`Upload chunk exceeds maximum chunk size (${Math.round(MAX_UPLOAD_CHUNK_BYTES / (1024 * 1024))} MiB).`);
      }
      const prevSize = up.chunkSizes[index] ?? 0;
      const nextReceivedBytes = up.receivedBytes - prevSize + decoded.length;
      if (nextReceivedBytes > up.input.totalBytes || nextReceivedBytes > up.maxAllowedBytes) {
        throw new Error("Upload exceeds declared or maximum byte limit.");
      }
      const chunkPath = path.join(up.tempDir, `chunk-${String(index).padStart(5, "0")}.bin`);
      fs.writeFileSync(chunkPath, decoded);
      if (up.chunkSizes[index] === null) up.receivedCount++;
      up.chunkSizes[index] = decoded.length;
      up.receivedBytes = nextReceivedBytes;
      return { ok: true as const };
    }),
  );

  disposables.push(
    orca.panels.handle("canvas.upload.cancel", async ({ uploadId }) => {
      if (shuttingDown) {
        throw new Error("Design Canvas worker is shutting down");
      }
      const up = pendingUploads.get(uploadId);
      if (up) {
        up.cancelled = true;
        if (!up.finalizing) {
          pendingUploads.delete(uploadId);
          try {
            fs.rmSync(up.tempDir, { recursive: true, force: true });
          } catch {
            // Best-effort cleanup
          }
        }
      }
      return { ok: true as const };
    }),
  );

  disposables.push(
    orca.panels.handle("canvas.upload.finish", async ({ uploadId }) => {
      if (shuttingDown) {
        throw new Error("Design Canvas worker is shutting down");
      }
      const up = pendingUploads.get(uploadId);
      if (!up || up.cancelled) throw new Error("Upload session expired or not found");
      if (up.finalizing) throw new Error("Upload is already finalizing");

      // M7 & M11: Keep slot occupied in pendingUploads and track promise in activeFinalizations until completion
      up.finalizing = true;
      const finalizationJob = (async (): Promise<Record<string, unknown>> => {
        try {
          for (let idx = 0; idx < up.chunkSizes.length; idx++) {
            if (up.chunkSizes[idx] === null) {
              throw new Error(`Missing upload chunk ${idx}`);
            }
          }
          if (up.receivedBytes !== up.input.totalBytes) {
            throw new Error(
              `Upload byte count mismatch: expected ${up.input.totalBytes} bytes, received ${up.receivedBytes} bytes.`,
            );
          }
          if (shuttingDown || up.cancelled) {
            throw new Error("Upload cancelled or worker shutting down");
          }
          const managed = boardManager.findBoard(up.boardId);
          if (!managed || managed.store !== up.storeRef || managed.store.isDisposed()) {
            throw new Error("Target board was deleted or replaced during upload");
          }
          if (readOnlyClients.has(up.clientKey)) {
            throw new Error("This canvas attachment is read-only");
          }

          const isVideo = isVideoMimeOrExt(up.input.mimeType, up.input.filename);
          const safeFilename = path.basename(up.input.filename || (isVideo ? "upload.mp4" : "pasted-image.png"));
          const assembledPath = path.join(up.tempDir, `assembled-${safeFilename}`);

          // Assemble disk chunks sequentially so large uploads do not hold multiple full copies in RAM
          let writtenBytes = 0;
          const outFd = fs.openSync(assembledPath, "w");
          try {
            for (let idx = 0; idx < up.chunkSizes.length; idx++) {
              const chunkPath = path.join(up.tempDir, `chunk-${String(idx).padStart(5, "0")}.bin`);
              const chunkBuf = fs.readFileSync(chunkPath);
              fs.writeSync(outFd, chunkBuf);
              writtenBytes += chunkBuf.length;
              try {
                fs.rmSync(chunkPath, { force: true });
              } catch {
                // Ignore per-chunk unlink errors
              }
            }
          } finally {
            fs.closeSync(outFd);
          }

          if (writtenBytes !== up.input.totalBytes) {
            throw new Error(
              `Assembled upload size mismatch: expected ${up.input.totalBytes} bytes, wrote ${writtenBytes} bytes.`,
            );
          }
          if (shuttingDown || up.cancelled || managed.store.isDisposed()) {
            throw new Error("Upload aborted before commit");
          }
          if (managed.record.filePath) {
            boardManager.assertBackingFileClean(managed.id);
          }

          if (isVideo) {
            // P2-07: Pass cancellation predicate and also guard post-await so cancelling mid-ffmpeg never publishes
            const videoInput: Parameters<typeof managed.store.addVideoNodeFromFile>[0] & {
              isCancelled?: () => boolean;
            } = {
              sourceFilePath: assembledPath,
              filename: up.input.filename || "uploaded-video.mp4",
              mimeType: up.input.mimeType,
              title: up.input.title,
              description: up.input.description ?? "",
              x: up.input.x,
              y: up.input.y,
              createdBy: "human",
              isCancelled: () => Boolean(shuttingDown || up.cancelled),
            };
            const node = await managed.store.addVideoNodeFromFile(videoInput);
            if (shuttingDown || up.cancelled) {
              try {
                if (!managed.store.isDisposed()) {
                  managed.store.deleteNode(node.id);
                }
              } catch {
                // Best-effort rollback if cancelled while ffmpeg ran
              }
              throw new Error("Upload cancelled during video finalization");
            }
            if (managed.record.filePath) {
              const writeErr = boardManager.getFileWriteError(managed.id);
              if (writeErr) throw new Error(writeErr);
            }
            return node as unknown as Record<string, unknown>;
          }

          const fullBuffer = fs.readFileSync(assembledPath);
          if (shuttingDown || up.cancelled || managed.store.isDisposed()) {
            throw new Error("Upload aborted before commit");
          }
          // P2-07: Pass cancellation predicate directly to addImageNodeFromBuffer so cancellation
          // during async decode aborts BEFORE commit instead of publishing a create/delete pair.
          const imageInput: Parameters<typeof managed.store.addImageNodeFromBuffer>[0] & {
            isCancelled?: () => boolean;
          } = {
            buffer: fullBuffer,
            filename: up.input.filename || "pasted-image.png",
            mimeType: up.input.mimeType,
            title: up.input.title,
            description: up.input.description ?? "",
            x: up.input.x,
            y: up.input.y,
            createdBy: "human",
            isCancelled: () => Boolean(shuttingDown || up.cancelled),
          };
          const node = await managed.store.addImageNodeFromBuffer(imageInput);
          if (managed.record.filePath) {
            const writeErr = boardManager.getFileWriteError(managed.id);
            if (writeErr) throw new Error(writeErr);
          }
          return node as unknown as Record<string, unknown>;
        } finally {
          pendingUploads.delete(uploadId);
          try {
            fs.rmSync(up.tempDir, { recursive: true, force: true });
          } catch {
            // Best-effort cleanup
          }
        }
      })();

      activeFinalizations.add(finalizationJob);
      try {
        return await finalizationJob;
      } finally {
        activeFinalizations.delete(finalizationJob);
      }
    }),
  );

  cleanupTimer = setInterval(() => {
    if (shuttingDown) return;
    const cutoff = Date.now() - UPLOAD_TTL_MS;
    for (const [id, up] of pendingUploads.entries()) {
      if (!up.finalizing && up.createdAt < cutoff) {
        pendingUploads.delete(id);
        try {
          fs.rmSync(up.tempDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup
        }
      }
    }
    pruneTransferCache();
    prunePendingLaunchOverrides();
  }, 60_000);
  cleanupTimer.unref();

  activeShutdown = async () => {
    // P2-10: Close admission FIRST before taking the drain set so no new RPCs or boards can start during shutdown
    shuttingDown = true;
    disposeAllMurWatchers();
    attachedEditorClients.clear();
    for (const up of pendingUploads.values()) {
      up.cancelled = true;
    }

    try {
      try {
        if (statusFlashTimer) {
          clearTimeout(statusFlashTimer);
          statusFlashTimer = null;
        }
      } catch {
        // Ignore
      }
      try {
        if (cleanupTimer) {
          clearInterval(cleanupTimer);
          cleanupTimer = null;
        }
      } catch {
        // Ignore
      }

      for (const unsub of [
        unsubBoardChange,
        unsubFileWriteError,
        unsubBoardActivity,
        unsubBoardHistory,
        unsubRegistry,
      ]) {
        try {
          unsub();
        } catch {
          // Ignore
        }
      }

      for (const d of disposables) {
        try {
          d.dispose();
        } catch {
          // Ignore
        }
      }

      // P2-10 / M11: Dispose and drain ALL loaded boards' stores & snapshotCaches under shutdown budget
      try {
        await boardManager.drainAllCaches(SHUTDOWN_DRAIN_TIMEOUT_MS);
      } catch {
        // Best-effort disposal & drain
      }

      // Drain active finalizations and MUR auto-rebakes cleanly (bounded 2s timeout)
      const activeJobs = [...Array.from(activeFinalizations), ...Array.from(activeMurRebakes)];
      if (activeJobs.length > 0) {
        await Promise.race([
          Promise.allSettled(activeJobs),
          new Promise<void>((resolve) => setTimeout(resolve, SHUTDOWN_DRAIN_TIMEOUT_MS)),
        ]);
      }

      for (const up of pendingUploads.values()) {
        try {
          fs.rmSync(up.tempDir, { recursive: true, force: true });
        } catch {
          // Never allow temp upload cleanup error to block server close
        }
      }
      pendingUploads.clear();
      activeFinalizations.clear();
      activeMurRebakes.clear();
      transferCache.clear();
      pendingLaunchOverrides.length = 0;
      terminalScopeBindings.clear();
      readOnlyClients.clear();
      lastNotificationAt.clear();
      seenActivityEventIds.clear();
      inFlightNotifications.clear();
    } finally {
      if (appInstance) {
        const closing = appInstance;
        appInstance = null;
        try {
          await closing.close();
        } catch {
          // Best-effort close
        }
      }
    }
  };
}

export async function deactivate(): Promise<void> {
  if (activeShutdown) {
    const fn = activeShutdown;
    activeShutdown = null;
    await fn();
  }
}
