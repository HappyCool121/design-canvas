import type {
  CanvasDocument,
  CanvasFocus,
  CanvasGroup,
  CanvasNode,
  CommentAnchor,
  CommentThread,
  CommentThreadStatus,
  GroupColor,
  ImageNode,
  NoteColor,
  NoteNode,
  VideoNode,
  ViewportPreset,
  WebPreviewNode,
  WebPreviewSource,
} from "../../shared/types";
import type {
  SetFocusInput,
  ToggleFocusInput,
  UpdateGroupInput,
  UpdateNodeInput,
} from "../../shared/schemas";

const SERVER_UNREACHABLE_MSG =
  "Cannot reach the local canvas server. Make sure it's running (`pnpm dev` or `pnpm start`).";

async function safeFetch(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch {
    throw new Error(SERVER_UNREACHABLE_MSG);
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await safeFetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers || {}),
    },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(text || `HTTP ${res.status}`);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export function fetchCanvas(): Promise<CanvasDocument> {
  return requestJson<CanvasDocument>("/api/canvas");
}

export function renameCanvas(name: string): Promise<CanvasDocument> {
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
  const formData = new FormData();
  formData.append("file", params.file);
  if (params.x !== undefined) formData.append("x", String(Math.round(params.x)));
  if (params.y !== undefined) formData.append("y", String(Math.round(params.y)));
  if (params.title) formData.append("title", params.title);
  if (params.description) formData.append("description", params.description);

  const res = await safeFetch("/api/assets/upload", {
    method: "POST",
    body: formData,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(text || `Upload failed (${res.status})`);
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
  return requestJson<CanvasNode>(`/api/nodes/${encodeURIComponent(nodeId)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function removeNode(nodeId: string): Promise<void> {
  return requestJson<void>(`/api/nodes/${encodeURIComponent(nodeId)}`, {
    method: "DELETE",
  });
}

export function batchMoveNodes(
  moves: Array<{ id: string; x: number; y: number }>,
): Promise<{ nodes: CanvasNode[] }> {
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
  return requestJson<CanvasGroup>("/api/groups", {
    method: "POST",
    body: JSON.stringify({
      createdBy: "human",
      ...params,
    }),
  });
}

export function patchGroup(groupId: string, patch: UpdateGroupInput): Promise<CanvasGroup> {
  return requestJson<CanvasGroup>(`/api/groups/${encodeURIComponent(groupId)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function removeGroup(groupId: string, deleteMembers = false): Promise<void> {
  return requestJson<void>(
    `/api/groups/${encodeURIComponent(groupId)}?deleteMembers=${deleteMembers ? "true" : "false"}`,
    {
      method: "DELETE",
    },
  );
}

export function setFocus(input: SetFocusInput): Promise<CanvasFocus> {
  return requestJson<CanvasFocus>("/api/focus", {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export function toggleFocus(input: ToggleFocusInput): Promise<CanvasFocus> {
  return requestJson<CanvasFocus>("/api/focus/toggle", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function clearFocus(): Promise<CanvasFocus> {
  return requestJson<CanvasFocus>("/api/focus", {
    method: "DELETE",
  });
}

export function createThread(params: {
  anchor: CommentAnchor;
  body: string;
  authorName?: string;
}): Promise<CommentThread> {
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
  return requestJson<CommentThread>(`/api/threads/${encodeURIComponent(threadId)}/messages`, {
    method: "POST",
    body: JSON.stringify({ body, author: "human", authorName: "You" }),
  });
}

export function patchThread(
  threadId: string,
  patch: { status?: CommentThreadStatus; anchor?: CommentAnchor },
): Promise<CommentThread> {
  return requestJson<CommentThread>(`/api/threads/${encodeURIComponent(threadId)}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function removeThread(threadId: string): Promise<void> {
  return requestJson<void>(`/api/threads/${encodeURIComponent(threadId)}`, {
    method: "DELETE",
  });
}

export function fetchExportContext(): Promise<{
  markdown: string;
  document: CanvasDocument;
  dataDir: string;
}> {
  return requestJson("/api/export/context");
}
