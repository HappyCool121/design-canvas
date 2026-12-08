import type {
  BoardSummary,
  CanvasDocument,
  CanvasFocus,
  CanvasGroup,
  CanvasNavigateTarget,
  CanvasNode,
  CanvasSelectionState,
  CanvasUiAction,
  CanvasVersionDetail,
  CanvasVersionSummary,
  CommentAnchor,
  CommentThread,
  CommentThreadStatus,
  EntityConflictSummary,
  FocusSession,
  GroupColor,
  ImageNode,
  NoteColor,
  NoteNode,
  OrcaBridgeContext,
  VersionCompareResult,
  VideoNode,
  ViewportPreset,
  WebPreviewNode,
  WebPreviewSource,
} from "../../shared/types";
import type {
  CreateCheckpointInput,
  CreateFocusSessionInput,
  RevertVersionInput,
  SetFocusInput,
  ToggleFocusInput,
  ToggleFocusSessionInput,
  UpdateFocusSessionInput,
  UpdateGroupInput,
  UpdateNodeInput,
} from "../../shared/schemas";
import {
  getActiveBoardId,
  getOrcaBridgeToken,
  getOrcaFrame,
  isOrcaIsolatedFrame,
} from "../runtime/env";
import { withBoardQuery } from "./assetCache";

const SERVER_UNREACHABLE_MSG =
  "Cannot reach the local canvas server. Make sure it's running (`pnpm dev` or `pnpm start`).";

const UPLOAD_CHUNK_BYTES = 384 * 1024; // ~512 KiB base64 JSON per chunk (well below 1 MiB limit)

async function safeFetch(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(withBoardQuery(url), init);
  } catch {
    throw new Error(SERVER_UNREACHABLE_MSG);
  }
}

async function parseErrorMessage(res: Response, fallback: string): Promise<string> {
  const text = await res.text();
  if (!text) return fallback;
  try {
    const parsed = JSON.parse(text) as { error?: unknown };
    if (typeof parsed.error === "string" && parsed.error.trim()) {
      return parsed.error;
    }
  } catch {
    // Plain text response
  }
  return text;
}

function orcaAuthHeaders(): Record<string, string> {
  const token = getOrcaBridgeToken();
  const headers: Record<string, string> = {};
  if (token) headers["X-Orca-Bridge-Token"] = token;
  const boardId = getActiveBoardId();
  if (boardId) headers["X-Canvas-Board"] = boardId;
  return headers;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await safeFetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...orcaAuthHeaders(),
      ...(init?.headers || {}),
    },
  });
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, `HTTP ${res.status}`));
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

function stripUndefinedDeep<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => stripUndefinedDeep(item)) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== undefined) out[k] = stripUndefinedDeep(v);
  }
  return out as T;
}

async function pluginRpc<T>(action: string, payload?: Record<string, unknown>): Promise<T> {
  const orca = getOrcaFrame();
  if (!orca?.plugin) {
    throw new Error("Orca plugin bridge is unavailable");
  }
  return (await orca.plugin.request(
    "canvas.rpc",
    stripUndefinedDeep({
      boardId: getActiveBoardId() ?? undefined,
      action,
      payload: payload ?? {},
    }),
  )) as T;
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + chunkSize));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

// ==================== Canvas Document ====================

export function fetchCanvas(): Promise<CanvasDocument> {
  if (isOrcaIsolatedFrame()) return pluginRpc<CanvasDocument>("getCanvas");
  return requestJson<CanvasDocument>("/api/canvas");
}

export function renameCanvas(name: string): Promise<CanvasDocument> {
  if (isOrcaIsolatedFrame()) return pluginRpc<CanvasDocument>("renameCanvas", { name });
  return requestJson<CanvasDocument>("/api/canvas", {
    method: "PATCH",
    body: JSON.stringify({ name }),
  });
}

export async function uploadMediaFile(params: {
  file: File;
  x?: number;
  y?: number;
  title?: string;
  description?: string;
}): Promise<ImageNode | VideoNode> {
  if (isOrcaIsolatedFrame()) {
    const orca = getOrcaFrame();
    if (!orca?.plugin) throw new Error("Orca plugin bridge is unavailable");
    const buffer = new Uint8Array(await params.file.arrayBuffer());
    const totalChunks = Math.max(1, Math.ceil(buffer.byteLength / UPLOAD_CHUNK_BYTES));
    const { uploadId } = (await orca.plugin.request(
      "canvas.upload.start",
      stripUndefinedDeep({
        boardId: getActiveBoardId() || "default",
        filename: params.file.name || "uploaded-media",
        mimeType: params.file.type || undefined,
        totalBytes: buffer.byteLength,
        totalChunks,
        x: params.x !== undefined ? Math.round(params.x) : undefined,
        y: params.y !== undefined ? Math.round(params.y) : undefined,
        title: params.title,
        description: params.description,
      }),
    )) as { uploadId: string };

    for (let i = 0; i < totalChunks; i++) {
      const start = i * UPLOAD_CHUNK_BYTES;
      const slice = buffer.subarray(start, Math.min(buffer.byteLength, start + UPLOAD_CHUNK_BYTES));
      await orca.plugin.request("canvas.upload.chunk", {
        uploadId,
        index: i,
        base64: uint8ArrayToBase64(slice),
      });
    }

    return (await orca.plugin.request(
      "canvas.upload.finish",
      { uploadId },
      { timeoutMs: 60_000 },
    )) as ImageNode | VideoNode;
  }

  const formData = new FormData();
  formData.append("file", params.file);
  if (params.x !== undefined) formData.append("x", String(Math.round(params.x)));
  if (params.y !== undefined) formData.append("y", String(Math.round(params.y)));
  if (params.title) formData.append("title", params.title);
  if (params.description) formData.append("description", params.description);

  const res = await safeFetch("/api/assets/upload", {
    method: "POST",
    headers: orcaAuthHeaders(),
    body: formData,
  });
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, `Upload failed (${res.status})`));
  }
  return (await res.json()) as ImageNode | VideoNode;
}

export const uploadImageFile = uploadMediaFile;

export function createNoteNode(params: {
  title?: string;
  content?: string;
  description?: string;
  color?: NoteColor;
  x: number;
  y: number;
  width?: number;
  height?: number;
}): Promise<NoteNode> {
  if (isOrcaIsolatedFrame()) return pluginRpc<NoteNode>("createNote", params as Record<string, unknown>);
  return requestJson<NoteNode>("/api/nodes", {
    method: "POST",
    body: JSON.stringify({
      type: "note",
      createdBy: "human",
      ...params,
    }),
  });
}

export function createWebPreviewNode(params: {
  source: WebPreviewSource;
  title?: string;
  description?: string;
  viewportPreset?: ViewportPreset;
  viewportWidth?: number;
  viewportHeight?: number;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}): Promise<WebPreviewNode> {
  if (isOrcaIsolatedFrame()) return pluginRpc<WebPreviewNode>("createWebPreview", params as Record<string, unknown>);
  return requestJson<WebPreviewNode>("/api/nodes", {
    method: "POST",
    body: JSON.stringify({
      type: "web-preview",
      createdBy: "human",
      ...params,
    }),
  });
}

export function patchNode(nodeId: string, patch: UpdateNodeInput): Promise<CanvasNode> {
  if (isOrcaIsolatedFrame()) return pluginRpc<CanvasNode>("patchNode", { nodeId, patch });
  return requestJson<CanvasNode>(`/api/nodes/${encodeURIComponent(nodeId)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function removeNode(nodeId: string): Promise<void> {
  if (isOrcaIsolatedFrame()) return pluginRpc<void>("removeNode", { nodeId });
  return requestJson<void>(`/api/nodes/${encodeURIComponent(nodeId)}`, {
    method: "DELETE",
  });
}

export function batchMoveNodes(
  moves: Array<{ id: string; x: number; y: number }>,
): Promise<{ nodes: CanvasNode[] }> {
  if (isOrcaIsolatedFrame()) return pluginRpc<{ nodes: CanvasNode[] }>("batchMoveNodes", { moves });
  return requestJson<{ nodes: CanvasNode[] }>("/api/nodes/batch-move", {
    method: "POST",
    body: JSON.stringify({ moves }),
  });
}

export function getNodeSnapshotUrl(
  node: Pick<WebPreviewNode, "id" | "revision" | "viewportWidth" | "viewportHeight">,
  refreshNonce?: number,
): string {
  const params = new URLSearchParams({
    rev: String(node.revision || 1),
    w: String(Math.round(node.viewportWidth)),
    h: String(Math.round(node.viewportHeight)),
  });
  if (refreshNonce) {
    params.set("refresh", "1");
    params.set("t", String(refreshNonce));
  }
  return `/api/nodes/${encodeURIComponent(node.id)}/snapshot?${params.toString()}`;
}

export async function fetchPreviewSrcDoc(nodeId: string): Promise<{ html: string; revision: number }> {
  const orca = getOrcaFrame();
  if (!orca?.plugin) {
    throw new Error("Orca plugin bridge is unavailable");
  }
  return (await orca.plugin.request(
    "canvas.preview.srcdoc",
    stripUndefinedDeep({
      boardId: getActiveBoardId() ?? undefined,
      nodeId,
    }),
  )) as { html: string; revision: number };
}

export function createGroup(params: {
  title?: string;
  description?: string;
  color?: GroupColor;
  nodeIds?: string[];
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  collapsed?: boolean;
}): Promise<CanvasGroup> {
  if (isOrcaIsolatedFrame()) return pluginRpc<CanvasGroup>("createGroup", params as Record<string, unknown>);
  return requestJson<CanvasGroup>("/api/groups", {
    method: "POST",
    body: JSON.stringify({
      createdBy: "human",
      ...params,
    }),
  });
}

export function patchGroup(groupId: string, patch: UpdateGroupInput): Promise<CanvasGroup> {
  if (isOrcaIsolatedFrame()) return pluginRpc<CanvasGroup>("patchGroup", { groupId, patch });
  return requestJson<CanvasGroup>(`/api/groups/${encodeURIComponent(groupId)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function removeGroup(groupId: string, deleteMembers = false): Promise<void> {
  if (isOrcaIsolatedFrame()) return pluginRpc<void>("removeGroup", { groupId, deleteMembers });
  return requestJson<void>(
    `/api/groups/${encodeURIComponent(groupId)}?deleteMembers=${deleteMembers ? "true" : "false"}`,
    {
      method: "DELETE",
    },
  );
}

// ==================== Named Focus Sessions ====================

export function fetchFocusSessions(): Promise<{
  focusSessions: FocusSession[];
  activeFocusSessionId: string | null;
}> {
  if (isOrcaIsolatedFrame()) return pluginRpc("fetchFocusSessions");
  return requestJson("/api/focus-sessions");
}

export function createFocusSession(input: CreateFocusSessionInput): Promise<FocusSession> {
  if (isOrcaIsolatedFrame()) {
    return pluginRpc<FocusSession>("createFocusSession", input as unknown as Record<string, unknown>);
  }
  return requestJson<FocusSession>("/api/focus-sessions", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function updateFocusSession(ref: string, patch: UpdateFocusSessionInput): Promise<FocusSession> {
  if (isOrcaIsolatedFrame()) return pluginRpc<FocusSession>("updateFocusSession", { ref, patch });
  return requestJson<FocusSession>(`/api/focus-sessions/${encodeURIComponent(ref)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function toggleFocusSessionItems(
  ref: string,
  input: ToggleFocusSessionInput,
): Promise<FocusSession> {
  if (isOrcaIsolatedFrame()) return pluginRpc<FocusSession>("toggleFocusSessionItems", { ref, input });
  return requestJson<FocusSession>(`/api/focus-sessions/${encodeURIComponent(ref)}/toggle`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function deleteFocusSession(ref: string): Promise<void> {
  if (isOrcaIsolatedFrame()) return pluginRpc<void>("deleteFocusSession", { ref });
  return requestJson<void>(`/api/focus-sessions/${encodeURIComponent(ref)}`, {
    method: "DELETE",
  });
}

export function setFocus(input: SetFocusInput): Promise<CanvasFocus> {
  if (isOrcaIsolatedFrame()) return pluginRpc<CanvasFocus>("setFocus", input as unknown as Record<string, unknown>);
  return requestJson<CanvasFocus>("/api/focus", {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export function toggleFocus(input: ToggleFocusInput): Promise<CanvasFocus> {
  if (isOrcaIsolatedFrame()) return pluginRpc<CanvasFocus>("toggleFocus", input as unknown as Record<string, unknown>);
  return requestJson<CanvasFocus>("/api/focus/toggle", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function clearFocus(sessionRef?: string): Promise<CanvasFocus> {
  if (isOrcaIsolatedFrame()) return pluginRpc<CanvasFocus>("clearFocus", { sessionRef });
  const qs = sessionRef ? `?session=${encodeURIComponent(sessionRef)}` : "";
  return requestJson<CanvasFocus>(`/api/focus${qs}`, {
    method: "DELETE",
  });
}

// ==================== Comment Threads ====================

export function createThread(params: {
  anchor: CommentAnchor;
  body: string;
  authorName?: string;
}): Promise<CommentThread> {
  if (isOrcaIsolatedFrame()) return pluginRpc<CommentThread>("createThread", params as Record<string, unknown>);
  return requestJson<CommentThread>("/api/threads", {
    method: "POST",
    body: JSON.stringify({
      anchor: params.anchor,
      body: params.body,
      author: "human",
      authorName: params.authorName || "You",
    }),
  });
}

export function replyToThread(threadId: string, body: string): Promise<CommentThread> {
  if (isOrcaIsolatedFrame()) return pluginRpc<CommentThread>("replyToThread", { threadId, body });
  return requestJson<CommentThread>(`/api/threads/${encodeURIComponent(threadId)}/messages`, {
    method: "POST",
    body: JSON.stringify({ body, author: "human", authorName: "You" }),
  });
}

export function patchThread(
  threadId: string,
  patch: { status?: CommentThreadStatus; anchor?: CommentAnchor },
): Promise<CommentThread> {
  if (isOrcaIsolatedFrame()) return pluginRpc<CommentThread>("patchThread", { threadId, patch });
  return requestJson<CommentThread>(`/api/threads/${encodeURIComponent(threadId)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function removeThread(threadId: string): Promise<void> {
  if (isOrcaIsolatedFrame()) return pluginRpc<void>("removeThread", { threadId });
  return requestJson<void>(`/api/threads/${encodeURIComponent(threadId)}`, {
    method: "DELETE",
  });
}

// ==================== Version History ====================

export function fetchHistory(params?: {
  limit?: number;
  offset?: number;
  actor?: string;
  role?: "human" | "agent";
  focusSessionId?: string;
  entityId?: string;
  checkpointsOnly?: boolean;
}): Promise<{
  entries: CanvasVersionSummary[];
  total: number;
  conflicts: EntityConflictSummary[];
  currentVersion: number;
}> {
  if (isOrcaIsolatedFrame()) {
    return pluginRpc("fetchHistory", (params ?? {}) as Record<string, unknown>);
  }
  const qs = new URLSearchParams();
  if (params?.limit !== undefined) qs.set("limit", String(params.limit));
  if (params?.offset !== undefined) qs.set("offset", String(params.offset));
  if (params?.actor) qs.set("actor", params.actor);
  if (params?.role) qs.set("role", params.role);
  if (params?.focusSessionId) qs.set("focusSessionId", params.focusSessionId);
  if (params?.entityId) qs.set("entityId", params.entityId);
  if (params?.checkpointsOnly) qs.set("checkpointsOnly", "true");
  const query = qs.toString();
  return requestJson(`/api/history${query ? `?${query}` : ""}`);
}

export function fetchVersionDetail(
  version: number,
  includeSnapshot = false,
): Promise<CanvasVersionDetail> {
  if (isOrcaIsolatedFrame()) {
    return pluginRpc<CanvasVersionDetail>("fetchVersionDetail", { version, includeSnapshot });
  }
  const qs = includeSnapshot ? "?includeSnapshot=true" : "";
  return requestJson<CanvasVersionDetail>(`/api/history/${version}${qs}`);
}

export function compareVersions(fromVersion: number, toVersion: number): Promise<VersionCompareResult> {
  if (isOrcaIsolatedFrame()) {
    return pluginRpc<VersionCompareResult>("compareVersions", { fromVersion, toVersion });
  }
  return requestJson<VersionCompareResult>(
    `/api/history/compare?from=${encodeURIComponent(String(fromVersion))}&to=${encodeURIComponent(String(toVersion))}`,
  );
}

export function createCheckpoint(input: CreateCheckpointInput): Promise<CanvasVersionSummary> {
  if (isOrcaIsolatedFrame()) {
    return pluginRpc<CanvasVersionSummary>("createCheckpoint", input as unknown as Record<string, unknown>);
  }
  return requestJson<CanvasVersionSummary>("/api/history/checkpoints", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function revertVersion(
  version: number,
  input: RevertVersionInput,
): Promise<{
  version: CanvasVersionSummary;
  document: CanvasDocument;
  affectedWebPreviewIds: string[];
}> {
  if (isOrcaIsolatedFrame()) {
    return pluginRpc("revertVersion", { version, input });
  }
  return requestJson(`/api/history/${version}/revert`, {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function fetchExportContext(focusSession?: string): Promise<{
  markdown: string;
  document: CanvasDocument;
  dataDir: string;
}> {
  if (isOrcaIsolatedFrame()) return pluginRpc("fetchExportContext", { focusSession });
  const qs = focusSession ? `?focus=${encodeURIComponent(focusSession)}` : "";
  return requestJson(`/api/export/context${qs}`);
}

// ==================== Multi-Board & Orca Integration ====================

export function fetchBoards(): Promise<{ activeBoardId: string; boards: BoardSummary[] }> {
  if (isOrcaIsolatedFrame()) return pluginRpc("listBoards");
  return requestJson("/api/boards");
}

export function createBoard(name?: string): Promise<{ id: string; name: string; document: CanvasDocument }> {
  if (isOrcaIsolatedFrame()) return pluginRpc("createBoard", { name, setActive: true });
  return requestJson("/api/boards", {
    method: "POST",
    body: JSON.stringify({ name, setActive: true }),
  });
}

export function activateBoard(boardId: string): Promise<{ activeBoardId: string; document: CanvasDocument }> {
  if (isOrcaIsolatedFrame()) return pluginRpc("activateBoard", { boardId });
  return requestJson(`/api/boards/${encodeURIComponent(boardId)}/activate`, {
    method: "POST",
  });
}

export function deleteBoard(
  boardId: string,
): Promise<{ deleted: boolean; activeBoardId: string; document: CanvasDocument }> {
  if (isOrcaIsolatedFrame()) return pluginRpc("deleteBoard", { boardId });
  return requestJson(`/api/boards/${encodeURIComponent(boardId)}`, {
    method: "DELETE",
  });
}

export async function fetchOrcaContext(): Promise<OrcaBridgeContext | null> {
  if (isOrcaIsolatedFrame()) {
    const orca = getOrcaFrame();
    if (!orca?.plugin) return null;
    try {
      const summary = (await orca.plugin.request("orca.getSummary")) as {
        workspace: OrcaBridgeContext["workspace"];
        activeBoardId: string;
        boards: BoardSummary[];
        agents: OrcaBridgeContext["agents"];
        themeScheme: "light" | "dark";
        themeMode: "orca" | "light" | "dark";
        defaultOpenMode: "embedded-browser" | "custom-editor";
        defaultAgent: string;
        serverPort: number;
        configuredPort: number;
        portConflict: boolean;
        mcpUrl: string;
        browserUseAvailable: boolean;
        browserUseReason?: string | null;
      };
      return {
        inOrca: true,
        ...summary,
      };
    } catch {
      return null;
    }
  }
  if (!getOrcaBridgeToken()) return null;
  try {
    return await requestJson<OrcaBridgeContext>("/api/orca/context");
  } catch {
    return null;
  }
}

export async function launchOrcaAgent(input: {
  agent?: string;
  boardId?: string;
  focusSessionRef?: string;
  prompt?: string;
}): Promise<{ terminalId: string }> {
  if (isOrcaIsolatedFrame()) {
    const orca = getOrcaFrame();
    if (!orca?.plugin) throw new Error("Orca plugin bridge unavailable");
    return (await orca.plugin.request(
      "orca.launchAgent",
      stripUndefinedDeep({
        ...input,
        boardId: input.boardId ?? getActiveBoardId() ?? undefined,
      }),
    )) as { terminalId: string };
  }
  return requestJson<{ terminalId: string }>("/api/orca/launch-agent", {
    method: "POST",
    body: JSON.stringify({ ...input, boardId: input.boardId ?? getActiveBoardId() ?? undefined }),
  });
}

export async function sendToOrcaAgent(input: {
  terminalId: string;
  boardId?: string;
  threadId?: string;
  focusSessionRef?: string;
  text?: string;
  allOpenPins?: boolean;
  rawText?: boolean;
  enter?: boolean;
}): Promise<{ accepted: boolean }> {
  if (isOrcaIsolatedFrame()) {
    const orca = getOrcaFrame();
    if (!orca?.plugin) throw new Error("Orca plugin bridge unavailable");
    return (await orca.plugin.request(
      "orca.sendToAgent",
      stripUndefinedDeep({
        ...input,
        boardId: input.boardId ?? getActiveBoardId() ?? undefined,
      }),
    )) as { accepted: boolean };
  }
  return requestJson<{ accepted: boolean }>("/api/orca/send-to-agent", {
    method: "POST",
    body: JSON.stringify({ ...input, boardId: input.boardId ?? getActiveBoardId() ?? undefined }),
  });
}

export async function focusOrcaTerminal(terminalId: string): Promise<{ focused: boolean }> {
  if (isOrcaIsolatedFrame()) {
    const orca = getOrcaFrame();
    if (!orca?.plugin) throw new Error("Orca plugin bridge unavailable");
    return (await orca.plugin.request("orca.focusTerminal", { terminalId })) as { focused: boolean };
  }
  return requestJson<{ focused: boolean }>("/api/orca/focus-terminal", {
    method: "POST",
    body: JSON.stringify({ terminalId }),
  });
}

export async function openInOrcaBrowser(
  boardId?: string,
): Promise<{ opened: boolean; url: string; reason?: string }> {
  if (isOrcaIsolatedFrame()) {
    const orca = getOrcaFrame();
    if (!orca?.plugin) throw new Error("Orca plugin bridge unavailable");
    const res = (await orca.plugin.request(
      "orca.openBoard",
      stripUndefinedDeep({
        boardId: boardId ?? getActiveBoardId() ?? undefined,
        mode: "embedded-browser",
      }),
    )) as { ok: boolean; url: string; reason?: string; fallbackUsed?: boolean };
    return {
      opened: res.ok && !res.fallbackUsed,
      url: res.url,
      reason: res.reason ?? undefined,
    };
  }
  return requestJson<{ opened: boolean; url: string; reason?: string }>("/api/orca/open-browser", {
    method: "POST",
    body: JSON.stringify({ boardId: boardId ?? getActiveBoardId() ?? undefined }),
  });
}

export async function openInOrcaEditor(
  boardId?: string,
): Promise<{ opened: boolean; path?: string; error?: string }> {
  if (isOrcaIsolatedFrame()) {
    const orca = getOrcaFrame();
    if (!orca?.plugin) return { opened: false, error: "Orca plugin bridge unavailable" };
    const res = (await orca.plugin.request(
      "orca.openBoard",
      stripUndefinedDeep({
        boardId: boardId ?? getActiveBoardId() ?? undefined,
        mode: "custom-editor",
      }),
    )) as { ok: boolean; filePath?: string | null; reason?: string | null };
    return {
      opened: res.ok,
      path: res.filePath ?? undefined,
      error: res.reason ?? undefined,
    };
  }
  return requestJson<{ opened: boolean; path?: string; error?: string }>("/api/orca/open-editor", {
    method: "POST",
    body: JSON.stringify({ boardId: boardId ?? getActiveBoardId() ?? undefined }),
  });
}

export async function fetchCanvasSelection(boardId?: string): Promise<CanvasSelectionState | null> {
  if (isOrcaIsolatedFrame()) {
    const orca = getOrcaFrame();
    if (!orca?.plugin) return null;
    return (await orca.plugin.request(
      "canvas.selection.get",
      stripUndefinedDeep({ boardId: boardId ?? getActiveBoardId() ?? undefined }),
    )) as CanvasSelectionState;
  }
  if (!getOrcaBridgeToken()) return null;
  try {
    return await requestJson<CanvasSelectionState>("/api/orca/selection");
  } catch {
    return null;
  }
}

export async function pushCanvasSelection(selection: CanvasSelectionState): Promise<void> {
  if (isOrcaIsolatedFrame()) {
    const orca = getOrcaFrame();
    if (!orca?.plugin) return;
    await orca.plugin.request("canvas.selection.set", stripUndefinedDeep(selection));
    return;
  }
  if (!getOrcaBridgeToken()) return;
  await requestJson<{ ok: true }>("/api/orca/selection", {
    method: "POST",
    body: JSON.stringify(selection),
  });
}

export async function sendCanvasUiAction(action: CanvasUiAction, boardId?: string): Promise<void> {
  if (isOrcaIsolatedFrame()) {
    const orca = getOrcaFrame();
    if (!orca?.plugin) return;
    await orca.plugin.request(
      "canvas.uiAction",
      stripUndefinedDeep({
        boardId: boardId ?? getActiveBoardId() ?? undefined,
        action,
      }),
    );
    return;
  }
  if (!getOrcaBridgeToken()) return;
  await requestJson<{ ok: true }>("/api/orca/ui-action", {
    method: "POST",
    body: JSON.stringify({ boardId: boardId ?? getActiveBoardId() ?? undefined, action }),
  });
}

export async function navigateCanvasTarget(
  target: CanvasNavigateTarget,
  boardId?: string,
): Promise<void> {
  if (isOrcaIsolatedFrame()) {
    const orca = getOrcaFrame();
    if (!orca?.plugin) return;
    await orca.plugin.request(
      "orca.navigateCanvas",
      stripUndefinedDeep({
        boardId: boardId ?? getActiveBoardId() ?? undefined,
        target,
      }),
    );
  }
}
