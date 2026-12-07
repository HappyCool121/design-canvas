export type AuthorRole = "human" | "agent";

export type NoteColor = "neutral" | "amber" | "indigo" | "emerald";

export type GroupColor = "slate" | "indigo" | "emerald" | "amber" | "rose" | "violet";

export type CanvasNodeType = "image" | "video" | "note" | "web-preview";

export type WebPreviewRenderMode = "auto" | "live" | "baked";

export type ViewportPreset =
  | "desktop"
  | "laptop"
  | "tablet"
  | "mobile"
  | "custom"
  | "responsive";

export const VIEWPORT_PRESET_SIZES: Record<
  Exclude<ViewportPreset, "custom" | "responsive">,
  { width: number; height: number; label: string }
> = {
  desktop: { width: 1440, height: 900, label: "Desktop" },
  laptop: { width: 1280, height: 800, label: "Laptop" },
  tablet: { width: 768, height: 1024, label: "Tablet" },
  mobile: { width: 390, height: 844, label: "Mobile" },
};

export type WebPreviewSource =
  | { kind: "url"; url: string }
  | { kind: "html"; html: string; css?: string };

export interface BaseNode {
  id: string;
  type: CanvasNodeType;
  title: string;
  description: string;
  x: number;
  y: number;
  width: number;
  height: number;
  zIndex: number;
  /** Optional parent group ID if this node belongs to a CanvasGroup */
  groupId?: string | null;
  createdBy: AuthorRole;
  createdAt: string;
  updatedAt: string;
}

export interface ImageNode extends BaseNode {
  type: "image";
  assetId: string;
  assetUrl: string;
  filename: string;
  mimeType: string;
  naturalWidth: number;
  naturalHeight: number;
}

export interface VideoNode extends BaseNode {
  type: "video";
  assetId: string;
  assetUrl: string;
  filename: string;
  mimeType: string;
  naturalWidth: number;
  naturalHeight: number;
  /** Duration in seconds (0 if unknown) */
  duration: number;
  /** Optional server-extracted poster frame URL (e.g. /assets/<assetId>-poster.png) */
  posterUrl?: string | null;
  /** Whether the video loops on the canvas (default: true) */
  loop?: boolean;
  /** Whether the video is muted by default (default: true) */
  muted?: boolean;
}

export interface NoteNode extends BaseNode {
  type: "note";
  content: string;
  color: NoteColor;
}

export interface WebPreviewNode extends BaseNode {
  type: "web-preview";
  source: WebPreviewSource;
  viewportPreset: ViewportPreset;
  viewportWidth: number;
  viewportHeight: number;
  /** When false (default), dragging corners/edges reflows the viewport freely; when true, preserves aspect ratio and scales proportionally */
  aspectLocked?: boolean;
  /** Per-node rendering preference: auto (dynamic culling/baking), live (prefer live when visible), baked (frozen PNG snapshot) */
  renderMode?: WebPreviewRenderMode;
  /** Incremented whenever source updates or user clicks reload */
  revision: number;
}

export type CanvasNode = ImageNode | VideoNode | NoteNode | WebPreviewNode;

export type CommentAnchor =
  | {
      kind: "node-point";
      nodeId: string;
      /** Normalized X coordinate in [0, 1] relative to the node content box */
      nx: number;
      /** Normalized Y coordinate in [0, 1] relative to the node content box */
      ny: number;
      /** Optional video playback timestamp in seconds when pinned on a video node */
      timestamp?: number;
    }
  | {
      kind: "canvas-point";
      x: number;
      y: number;
    };

export interface CommentMessage {
  id: string;
  author: AuthorRole;
  authorName: string;
  body: string;
  createdAt: string;
}

export type CommentThreadStatus = "open" | "resolved";

export interface CommentThread {
  id: string;
  pinNumber: number;
  anchor: CommentAnchor;
  status: CommentThreadStatus;
  messages: CommentMessage[];
  createdAt: string;
  updatedAt: string;
}

export interface CanvasGroup {
  id: string;
  title: string;
  /** Shared design context sent to AI agents together with all member nodes */
  description: string;
  color: GroupColor;
  x: number;
  y: number;
  width: number;
  height: number;
  collapsed: boolean;
  zIndex: number;
  createdBy: AuthorRole;
  createdAt: string;
  updatedAt: string;
}

export interface CanvasFocus {
  nodeIds: string[];
  groupIds: string[];
  /** Optional short focus instruction for the agent */
  note: string;
  updatedAt: string;
}

export interface CanvasDocument {
  id: string;
  name: string;
  nextPinNumber: number;
  nodes: CanvasNode[];
  groups: CanvasGroup[];
  threads: CommentThread[];
  focus: CanvasFocus;
  updatedAt: string;
}

export interface AgentActivityEvent {
  id: string;
  action: string;
  detail: string;
  nodeId?: string;
  groupId?: string;
  threadId?: string;
  timestamp: string;
}

export type ServerWsMessage =
  | { type: "canvas:sync"; document: CanvasDocument }
  | { type: "agent:activity"; activity: AgentActivityEvent };
