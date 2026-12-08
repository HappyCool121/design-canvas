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

export const FRAME_CLIENT_ID =
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? `frame_${crypto.randomUUID()}`
    : `frame_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;

function normalizeHeaders(headers?: HeadersInit): Record<string, string> {
  if (!headers) return {};
  if (headers instanceof Headers) {
    const out: Record<string, string> = {};
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    const out: Record<string, string> = {};
    for (const [key, value] of headers) {
      out[key] = value;
    }
    return out;
  }
  return { ...headers };
}

async function safeFetch(url: string, init?: RequestInit, boardId?: string): Promise<Response> {
  try {
    const headers = normalizeHeaders(init?.headers);
    if (url.startsWith("/api/")) {
      const token = getOrcaBridgeToken();
      if (token && !headers["X-Orca-Bridge-Token"]) {
        headers["X-Orca-Bridge-Token"] = token;
      }
      const resolvedBoardId = boardId ?? getActiveBoardId();
      if (resolvedBoardId && !headers["X-Canvas-Board"]) {
        headers["X-Canvas-Board"] = resolvedBoardId;
      }
    }
    return await fetch(withBoardQuery(url, boardId), {
      ...init,
      headers,
    });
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

function orcaAuthHeaders(boardId?: string): Record<string, string> {
  const token = getOrcaBridgeToken();
  const headers: Record<string, string> = {};
  if (token) headers["X-Orca-Bridge-Token"] = token;
  const resolvedBoardId = boardId ?? getActiveBoardId();
  if (resolvedBoardId) headers["X-Canvas-Board"] = resolvedBoardId;
  return headers;
}

async function requestJson<T>(url: string, init?: RequestInit, boardId?: string): Promise<T> {
  const res = await safeFetch(
    url,
    {
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...normalizeHeaders(init?.headers),
        ...orcaAuthHeaders(boardId),
      },
    },
    boardId,
  );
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

async function pluginRpc<T>(
  action: string,
  payload?: Record<string, unknown>,
  boardId?: string,
): Promise<T> {
  const orca = getOrcaFrame();
  if (!orca?.plugin) {
    throw new Error("Orca plugin bridge is unavailable");
  }
  return (await orca.plugin.request(
    "canvas.rpc",
    stripUndefinedDeep({
      boardId: boardId ?? getActiveBoardId() ?? undefined,
      clientId: FRAME_CLIENT_ID,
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

export function fetchCanvas(boardId?: string): Promise<CanvasDocument> {
  if (isOrcaIsolatedFrame()) return pluginRpc<CanvasDocument>("getCanvas", undefined, boardId);
  return requestJson<CanvasDocument>("/api/canvas", undefined, boardId);
}

export function renameCanvas(
  name: string,
  boardId?: string,
  expectedVersion?: number,
): Promise<CanvasDocument> {
  const body = stripUndefinedDeep({
    name,
    expectedVersion,
  });
  if (isOrcaIsolatedFrame()) return pluginRpc<CanvasDocument>("renameCanvas", body, boardId);
  return requestJson<CanvasDocument>(
    "/api/canvas",
    {
      method: "PATCH",
      body: JSON.stringify(body),
    },
    boardId,
  );
}

export async function uploadMediaFile(params: {
  file: File;
  x?: number;
  y?: number;
  title?: string;
  description?: string;
  boardId?: string;
}): Promise<ImageNode | VideoNode> {
  const targetBoardId = params.boardId ?? getActiveBoardId() ?? undefined;
  if (isOrcaIsolatedFrame()) {
    const orca = getOrcaFrame();
    if (!orca?.plugin) throw new Error("Orca plugin bridge is unavailable");
    const buffer = new Uint8Array(await params.file.arrayBuffer());
    const totalChunks = Math.max(1, Math.ceil(buffer.byteLength / UPLOAD_CHUNK_BYTES));
    let uploadId: string | null = null;
    try {
      const started = (await orca.plugin.request(
        "canvas.upload.start",
        stripUndefinedDeep({
          boardId: targetBoardId || "default",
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
      uploadId = started.uploadId;

      for (let i = 0; i < totalChunks; i++) {
        const start = i * UPLOAD_CHUNK_BYTES;
        const slice = buffer.subarray(start, Math.min(buffer.byteLength, start + UPLOAD_CHUNK_BYTES));
        await orca.plugin.request("canvas.upload.chunk", {
          uploadId,
          index: i,
          base64: uint8ArrayToBase64(slice),
        });
      }

      const uploaded = (await orca.plugin.request(
        "canvas.upload.finish",
        { uploadId },
        { timeoutMs: 60_000 },
      )) as ImageNode | VideoNode;
      uploadId = null;
      return uploaded;
    } catch (err) {
      if (uploadId) {
        void orca.plugin.request("canvas.upload.cancel", { uploadId }).catch(() => {});
      }
      throw err;
    }
  }

  const formData = new FormData();
  formData.append("file", params.file);
  if (params.x !== undefined) formData.append("x", String(Math.round(params.x)));
  if (params.y !== undefined) formData.append("y", String(Math.round(params.y)));
  if (params.title) formData.append("title", params.title);
  if (params.description) formData.append("description", params.description);

  const res = await safeFetch(
    "/api/assets/upload",
    {
      method: "POST",
      headers: orcaAuthHeaders(targetBoardId),
      body: formData,
    },
    targetBoardId,
  );
  if (!res.ok) {
    throw new Error(await parseErrorMessage(res, `Upload failed (${res.status})`));
  }
  return (await res.json()) as ImageNode | VideoNode;
}

export const uploadImageFile = uploadMediaFile;

export function createNoteNode(
  params: {
    title?: string;
    content?: string;
    description?: string;
    color?: NoteColor;
    x: number;
    y: number;
    width?: number;
    height?: number;
  },
  boardId?: string,
): Promise<NoteNode> {
  if (isOrcaIsolatedFrame()) {
    return pluginRpc<NoteNode>("createNote", params as Record<string, unknown>, boardId);
  }
  return requestJson<NoteNode>(
    "/api/nodes",
    {
      method: "POST",
      body: JSON.stringify({
        type: "note",
        createdBy: "human",
        ...params,
      }),
    },
    boardId,
  );
}

export function createWebPreviewNode(
  params: {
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
  },
  boardId?: string,
): Promise<WebPreviewNode> {
  if (isOrcaIsolatedFrame()) {
    return pluginRpc<WebPreviewNode>("createWebPreview", params as Record<string, unknown>, boardId);
  }
  return requestJson<WebPreviewNode>(
    "/api/nodes",
    {
      method: "POST",
      body: JSON.stringify({
        type: "web-preview",
        createdBy: "human",
        ...params,
      }),
    },
    boardId,
  );
}

export function patchNode(
  nodeId: string,
  patch: UpdateNodeInput,
  boardId?: string,
): Promise<CanvasNode> {
  if (isOrcaIsolatedFrame()) {
    return pluginRpc<CanvasNode>("patchNode", { nodeId, patch }, boardId);
  }
  return requestJson<CanvasNode>(
    `/api/nodes/${encodeURIComponent(nodeId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    },
    boardId,
  );
}

export function removeNode(nodeId: string, boardId?: string): Promise<void> {
  if (isOrcaIsolatedFrame()) return pluginRpc<void>("removeNode", { nodeId }, boardId);
  return requestJson<void>(
    `/api/nodes/${encodeURIComponent(nodeId)}`,
    {
      method: "DELETE",
    },
    boardId,
  );
}

export function batchMoveNodes(
  moves: Array<{ id: string; x: number; y: number }>,
  boardId?: string,
): Promise<{ nodes: CanvasNode[] }> {
  if (isOrcaIsolatedFrame()) {
    return pluginRpc<{ nodes: CanvasNode[] }>("batchMoveNodes", { moves }, boardId);
  }
  return requestJson<{ nodes: CanvasNode[] }>(
    "/api/nodes/batch-move",
    {
      method: "POST",
      body: JSON.stringify({ moves }),
    },
    boardId,
  );
}

export function getNodeSnapshotUrl(
  node: Pick<WebPreviewNode, "id" | "revision" | "viewportWidth" | "viewportHeight">,
  refreshNonce?: number,
  cacheBustNonce?: number,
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
  if (cacheBustNonce) {
    params.set("v", String(cacheBustNonce));
  }
  return `/api/nodes/${encodeURIComponent(node.id)}/snapshot?${params.toString()}`;
}

export async function fetchPreviewSrcDoc(
  nodeId: string,
  boardId?: string,
  expectedRevision?: number,
): Promise<{ html: string; revision: number; totalBytes?: number; omittedAssets?: number }> {
  const orca = getOrcaFrame();
  if (!orca?.plugin) {
    throw new Error("Orca plugin bridge is unavailable");
  }
  return (await orca.plugin.request(
    "canvas.preview.srcdoc",
    stripUndefinedDeep({
      boardId: boardId ?? getActiveBoardId() ?? undefined,
      nodeId,
      expectedRevision,
    }),
  )) as { html: string; revision: number; totalBytes?: number; omittedAssets?: number };
}

export function createGroup(
  params: {
    title?: string;
    description?: string;
    color?: GroupColor;
    nodeIds?: string[];
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    collapsed?: boolean;
  },
  boardId?: string,
): Promise<CanvasGroup> {
  if (isOrcaIsolatedFrame()) {
    return pluginRpc<CanvasGroup>("createGroup", params as Record<string, unknown>, boardId);
  }
  return requestJson<CanvasGroup>(
    "/api/groups",
    {
      method: "POST",
      body: JSON.stringify({
        createdBy: "human",
        ...params,
      }),
    },
    boardId,
  );
}

export function patchGroup(
  groupId: string,
  patch: UpdateGroupInput,
  boardId?: string,
): Promise<CanvasGroup> {
  if (isOrcaIsolatedFrame()) {
    return pluginRpc<CanvasGroup>("patchGroup", { groupId, patch }, boardId);
  }
  return requestJson<CanvasGroup>(
    `/api/groups/${encodeURIComponent(groupId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    },
    boardId,
  );
}

export function removeGroup(
  groupId: string,
  deleteMembers = false,
  boardId?: string,
): Promise<void> {
  if (isOrcaIsolatedFrame()) {
    return pluginRpc<void>("removeGroup", { groupId, deleteMembers }, boardId);
  }
  return requestJson<void>(
    `/api/groups/${encodeURIComponent(groupId)}?deleteMembers=${deleteMembers ? "true" : "false"}`,
    {
      method: "DELETE",
    },
    boardId,
  );
}

// ==================== Named Focus Sessions ====================

export function fetchFocusSessions(boardId?: string): Promise<{
  focusSessions: FocusSession[];
  activeFocusSessionId: string | null;
}> {
  if (isOrcaIsolatedFrame()) return pluginRpc("fetchFocusSessions", undefined, boardId);
  return requestJson("/api/focus-sessions", undefined, boardId);
}

export function createFocusSession(
  input: CreateFocusSessionInput,
  boardId?: string,
): Promise<FocusSession> {
  if (isOrcaIsolatedFrame()) {
    return pluginRpc<FocusSession>(
      "createFocusSession",
      input as unknown as Record<string, unknown>,
      boardId,
    );
  }
  return requestJson<FocusSession>(
    "/api/focus-sessions",
    {
      method: "POST",
      body: JSON.stringify(input),
    },
    boardId,
  );
}

export function updateFocusSession(
  ref: string,
  patch: UpdateFocusSessionInput,
  boardId?: string,
): Promise<FocusSession> {
  if (isOrcaIsolatedFrame()) {
    return pluginRpc<FocusSession>("updateFocusSession", { ref, patch }, boardId);
  }
  return requestJson<FocusSession>(
    `/api/focus-sessions/${encodeURIComponent(ref)}`,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    },
    boardId,
  );
}

export function toggleFocusSessionItems(
  ref: string,
  input: ToggleFocusSessionInput,
  boardId?: string,
): Promise<FocusSession> {
  if (isOrcaIsolatedFrame()) {
    return pluginRpc<FocusSession>("toggleFocusSessionItems", { ref, input }, boardId);
  }
  return requestJson<FocusSession>(
    `/api/focus-sessions/${encodeURIComponent(ref)}/toggle`,
    {
      method: "POST",
      body: JSON.stringify(input),
    },
    boardId,
  );
}

export function deleteFocusSession(ref: string, boardId?: string): Promise<void> {
  if (isOrcaIsolatedFrame()) return pluginRpc<void>("deleteFocusSession", { ref }, boardId);
  return requestJson<void>(
    `/api/focus-sessions/${encodeURIComponent(ref)}`,
    {
      method: "DELETE",
    },
    boardId,
  );
}

export function setFocus(input: SetFocusInput, boardId?: string): Promise<CanvasFocus> {
  if (isOrcaIsolatedFrame()) {
    return pluginRpc<CanvasFocus>("setFocus", input as unknown as Record<string, unknown>, boardId);
  }
  return requestJson<CanvasFocus>(
    "/api/focus",
    {
      method: "PUT",
      body: JSON.stringify(input),
    },
    boardId,
  );
}

export function toggleFocus(input: ToggleFocusInput, boardId?: string): Promise<CanvasFocus> {
  if (isOrcaIsolatedFrame()) {
    return pluginRpc<CanvasFocus>("toggleFocus", input as unknown as Record<string, unknown>, boardId);
  }
  return requestJson<CanvasFocus>(
    "/api/focus/toggle",
    {
      method: "POST",
      body: JSON.stringify(input),
    },
    boardId,
  );
}

export function clearFocus(sessionRef?: string, boardId?: string): Promise<CanvasFocus> {
  if (isOrcaIsolatedFrame()) return pluginRpc<CanvasFocus>("clearFocus", { sessionRef }, boardId);
  const qs = sessionRef ? `?session=${encodeURIComponent(sessionRef)}` : "";
  return requestJson<CanvasFocus>(
    `/api/focus${qs}`,
    {
      method: "DELETE",
    },
    boardId,
  );
}

// ==================== Comment Threads ====================

export function createThread(
  params: {
    anchor: CommentAnchor;
    body: string;
    authorName?: string;
  },
  boardId?: string,
): Promise<CommentThread> {
  if (isOrcaIsolatedFrame()) {
    return pluginRpc<CommentThread>("createThread", params as Record<string, unknown>, boardId);
  }
  return requestJson<CommentThread>(
    "/api/threads",
    {
      method: "POST",
      body: JSON.stringify({
        anchor: params.anchor,
        body: params.body,
        author: "human",
        authorName: params.authorName || "You",
      }),
    },
    boardId,
  );
}

export function replyToThread(
  threadId: string,
  body: string,
  boardId?: string,
): Promise<CommentThread> {
  if (isOrcaIsolatedFrame()) {
    return pluginRpc<CommentThread>("replyToThread", { threadId, body }, boardId);
  }
  return requestJson<CommentThread>(
    `/api/threads/${encodeURIComponent(threadId)}/messages`,
    {
      method: "POST",
      body: JSON.stringify({ body, author: "human", authorName: "You" }),
    },
    boardId,
  );
}

export function patchThread(
  threadId: string,
  patch: { status?: CommentThreadStatus; anchor?: CommentAnchor },
  boardId?: string,
): Promise<CommentThread> {
  if (isOrcaIsolatedFrame()) {
    return pluginRpc<CommentThread>("patchThread", { threadId, patch }, boardId);
  }
  return requestJson<CommentThread>(
    `/api/threads/${encodeURIComponent(threadId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    },
    boardId,
  );
}

export function removeThread(threadId: string, boardId?: string): Promise<void> {
  if (isOrcaIsolatedFrame()) return pluginRpc<void>("removeThread", { threadId }, boardId);
  return requestJson<void>(
    `/api/threads/${encodeURIComponent(threadId)}`,
    {
      method: "DELETE",
    },
    boardId,
  );
}

// ==================== Version History ====================

export function fetchHistory(
  params?: {
    limit?: number;
    offset?: number;
    actor?: string;
    role?: "human" | "agent";
    focusSessionId?: string;
    entityId?: string;
    checkpointsOnly?: boolean;
  },
  boardId?: string,
): Promise<{
  entries: CanvasVersionSummary[];
  total: number;
  conflicts: EntityConflictSummary[];
  currentVersion: number;
}> {
  if (isOrcaIsolatedFrame()) {
    return pluginRpc("fetchHistory", (params ?? {}) as Record<string, unknown>, boardId);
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
  return requestJson(`/api/history${query ? `?${query}` : ""}`, undefined, boardId);
}

export function fetchVersionDetail(
  version: number,
  includeSnapshot = false,
  boardId?: string,
): Promise<CanvasVersionDetail> {
  if (isOrcaIsolatedFrame()) {
    return pluginRpc<CanvasVersionDetail>(
      "fetchVersionDetail",
      { version, includeSnapshot },
      boardId,
    );
  }
  const qs = includeSnapshot ? "?includeSnapshot=true" : "";
  return requestJson<CanvasVersionDetail>(`/api/history/${version}${qs}`, undefined, boardId);
}

export function compareVersions(
  fromVersion: number,
  toVersion: number,
  boardId?: string,
): Promise<VersionCompareResult> {
  if (isOrcaIsolatedFrame()) {
    return pluginRpc<VersionCompareResult>("compareVersions", { fromVersion, toVersion }, boardId);
  }
  return requestJson<VersionCompareResult>(
    `/api/history/compare?from=${encodeURIComponent(String(fromVersion))}&to=${encodeURIComponent(String(toVersion))}`,
    undefined,
    boardId,
  );
}

export function createCheckpoint(
  input: CreateCheckpointInput,
  boardId?: string,
): Promise<CanvasVersionSummary> {
  if (isOrcaIsolatedFrame()) {
    return pluginRpc<CanvasVersionSummary>(
      "createCheckpoint",
      input as unknown as Record<string, unknown>,
      boardId,
    );
  }
  return requestJson<CanvasVersionSummary>(
    "/api/history/checkpoints",
    {
      method: "POST",
      body: JSON.stringify(input),
    },
    boardId,
  );
}

export interface RevertConflictInfo {
  entityKind?: string;
  entityId?: string;
  entityTitle?: string;
  field?: string;
  reason?: string;
}

export function revertVersion(
  version: number,
  input: RevertVersionInput,
  boardId?: string,
): Promise<{
  version: CanvasVersionSummary;
  document: CanvasDocument;
  affectedWebPreviewIds: string[];
  skippedConflicts?: RevertConflictInfo[];
  conflicts?: RevertConflictInfo[];
  skippedFields?: string[];
  warning?: string;
}> {
  const payload: RevertVersionInput = stripUndefinedDeep({
    mode: input.mode,
    entityKind: input.entityKind,
    entityId: input.entityId,
    restoreMode: input.restoreMode,
    includeFocus: input.includeFocus,
    expectedHeadVersion: input.expectedHeadVersion,
    idempotencyKey: input.idempotencyKey,
  });
  if (isOrcaIsolatedFrame()) {
    return pluginRpc("revertVersion", { version, input: payload }, boardId);
  }
  return requestJson(
    `/api/history/${version}/revert`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
    boardId,
  );
}

export function fetchExportContext(
  focusSession?: string,
  boardId?: string,
): Promise<{
  markdown: string;
  document: CanvasDocument;
  dataDir: string;
}> {
  if (isOrcaIsolatedFrame()) return pluginRpc("fetchExportContext", { focusSession }, boardId);
  const qs = focusSession ? `?focus=${encodeURIComponent(focusSession)}` : "";
  return requestJson(`/api/export/context${qs}`, undefined, boardId);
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
        manifestMcpPort?: number;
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
    return await requestJson<CanvasSelectionState>("/api/orca/selection", undefined, boardId);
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
