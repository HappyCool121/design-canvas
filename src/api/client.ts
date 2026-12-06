import type {
  CanvasDocument,
  CanvasNode,
  CommentAnchor,
  CommentThread,
  CommentThreadStatus,
  ImageNode,
  NoteColor,
  NoteNode,
  ViewportPreset,
  WebPreviewNode,
  WebPreviewSource,
} from "../../shared/types";
import type { UpdateNodeInput } from "../../shared/schemas";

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

export async function uploadImageFile(params: {
  file: File;
  x?: number;
  y?: number;
  title?: string;
  description?: string;
}): Promise<ImageNode> {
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
  return (await res.json()) as ImageNode;
}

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
