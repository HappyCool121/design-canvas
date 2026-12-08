export type AuthorRole = "human" | "agent";

export type NoteColor = "neutral" | "amber" | "indigo" | "emerald";

export type GroupColor = "slate" | "indigo" | "emerald" | "amber" | "rose" | "violet";

export type FocusColor = "amber" | "indigo" | "emerald" | "rose" | "violet" | "sky";

export type FocusRestrictionMode = "unrestricted" | "write-scoped" | "isolated";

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
  createdByName?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ImageCrop {
  /** Normalized left offset in [0, 1) relative to the full original image */
  x: number;
  /** Normalized top offset in [0, 1) relative to the full original image */
  y: number;
  /** Normalized width in (0, 1] relative to the full original image */
  width: number;
  /** Normalized height in (0, 1] relative to the full original image */
  height: number;
}

export interface ImageNode extends BaseNode {
  type: "image";
  assetId: string;
  assetUrl: string;
  filename: string;
  mimeType: string;
  naturalWidth: number;
  naturalHeight: number;
  /** Optional non-destructive crop rectangle in normalized [0, 1] coordinates */
  crop?: ImageCrop | null;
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
  /** Optional focus session that owns a freeform canvas-point thread */
  focusSessionId?: string | null;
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
  createdByName?: string;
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

export interface FocusSession {
  id: string;
  name: string;
  color: FocusColor;
  nodeIds: string[];
  groupIds: string[];
  /** Optional short focus instruction for agents working in this session */
  note: string;
  /** Sandbox enforcement mode for agents bound to this focus session */
  restrictionMode: FocusRestrictionMode;
  /** Whether sandboxed agents in this session may create new items (auto-added to this session) */
  allowCreate: boolean;
  /** When true, nodes/groups in this session are write-locked exclusively to this session */
  exclusiveWriteLock: boolean;
  /** Optional assigned/claimed agent name for display & orchestration */
  assignedAgent?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CanvasDocument {
  id: string;
  name: string;
  nextPinNumber: number;
  nodes: CanvasNode[];
  groups: CanvasGroup[];
  threads: CommentThread[];
  /** Legacy projection of the currently active focus session (kept in sync for compatibility) */
  focus: CanvasFocus;
  /** Named focus collections for multi-agent workflows */
  focusSessions: FocusSession[];
  /** Currently selected / default focus session ID */
  activeFocusSessionId: string | null;
  /** Latest persisted version number in Version History */
  currentVersion: number;
  /** Monotonic state revision incremented on every store mutation including z-order */
  stateRevision?: number;
  updatedAt: string;
}

export type HistoryActionType =
  | "canvas:init"
  | "canvas:renamed"
  | "node:created"
  | "node:updated"
  | "node:moved"
  | "node:deleted"
  | "group:created"
  | "group:updated"
  | "group:deleted"
  | "thread:created"
  | "thread:replied"
  | "thread:updated"
  | "thread:deleted"
  | "focus:created"
  | "focus:updated"
  | "focus:deleted"
  | "checkpoint:created"
  | "version:reverted"
  | "change:reverted";

export type HistoryEntityKind = "canvas" | "node" | "group" | "thread" | "focus";

export interface FieldChange {
  field: string;
  before: unknown;
  after: unknown;
  /** Human-readable description of this field change */
  summary: string;
  /** Optional compact line diff for multiline fields (HTML/CSS, notes, context) */
  diffText?: string;
}

export interface EntityChange {
  entityKind: HistoryEntityKind;
  entityId: string;
  entityTitle: string;
  operation: "created" | "updated" | "deleted";
  fields: FieldChange[];
  /** Full entity state prior to this version (null when created) */
  before?: unknown | null;
  /** Full entity state after this version (null when deleted) */
  after?: unknown | null;
}

export interface VersionActor {
  role: AuthorRole;
  name: string;
  focusSessionId?: string | null;
  focusSessionName?: string | null;
}

export interface AffectedEntityRef {
  kind: HistoryEntityKind;
  id: string;
  title: string;
  operation: "created" | "updated" | "deleted";
}

export interface CanvasVersionSummary {
  version: number;
  id: string;
  timestamp: string;
  actor: VersionActor;
  action: HistoryActionType;
  /** Concise one-line documentation of what changed */
  summary: string;
  /** Detailed bulleted markdown breakdown of changes */
  details: string;
  checkpointLabel?: string;
  isCheckpoint: boolean;
  revertedFromVersion?: number;
  revertScope?: "full" | "surgical";
  affectedEntities: AffectedEntityRef[];
  changeCount: number;
}

export interface CanvasVersionDetail extends CanvasVersionSummary {
  changes: EntityChange[];
  snapshot?: CanvasDocument;
}

export interface EntityConflictSummary {
  entityKind: HistoryEntityKind;
  entityId: string;
  entityTitle: string;
  actors: string[];
  focusSessions: string[];
  versions: number[];
  lastUpdatedAt: string;
}

export interface VersionCompareResult {
  fromVersion: number;
  toVersion: number;
  fromTimestamp: string;
  toTimestamp: string;
  interveningVersions: CanvasVersionSummary[];
  actors: string[];
  changes: EntityChange[];
  summary: string;
  details: string;
}

export interface AgentActivityEvent {
  id: string;
  action: string;
  detail: string;
  nodeId?: string;
  groupId?: string;
  threadId?: string;
  agentName?: string;
  actorId?: string;
  focusSessionId?: string;
  focusSessionName?: string;
  version?: number;
  timestamp: string;
}

export interface BoardSummary {
  id: string;
  name: string;
  workspaceId?: string | null;
  workspacePath?: string | null;
  filePath?: string | null;
  nodeCount: number;
  openThreadCount: number;
  focusSessionCount: number;
  currentVersion: number;
  updatedAt: string;
  isActive?: boolean;
}

export interface OrcaWorkspaceSummary {
  workspaceId: string;
  branch: string;
  displayName: string;
  path?: string | null;
  terminals: { id: string; title?: string }[];
}

export interface OrcaAgentSummary {
  terminalId: string | null;
  title: string | null;
  agent: string | null;
  state: "working" | "blocked" | "waiting" | "done";
  stateStartedAt: number;
  sessionId?: string | null;
  task?: { title: string } | null;
}

export type CanvasNavigateTarget =
  | { kind: "thread"; threadId: string }
  | { kind: "node"; nodeId: string }
  | { kind: "group"; groupId: string };

export interface CanvasSelectionState {
  boardId: string;
  selectedNodeIds: string[];
  selectedGroupId: string | null;
  activeThreadId: string | null;
  croppingNodeId: string | null;
  focusSpotlightDim?: boolean;
  focusDimMode?: "active-session" | "all-sessions";
  autoFollowFocus?: boolean;
  source?: string;
}

export type CanvasUiAction =
  | { kind: "setTool"; tool: "select" | "hand" | "comment" | "note" }
  | { kind: "setCroppingNodeId"; nodeId: string | null }
  | { kind: "openContextEditor"; target: { kind: "node" | "group"; id: string } }
  | {
      kind: "setFocusView";
      focusSpotlightDim?: boolean;
      focusDimMode?: "active-session" | "all-sessions";
      autoFollowFocus?: boolean;
    }
  | {
      kind: "openPanelTab";
      tab: "inspector" | "comments" | "focus" | "history";
      entityFilterId?: string | null;
    }
  | { kind: "openAgentModal" };

export const ORCA_AGENT_CHOICES: ReadonlyArray<{ id: string; label: string; shortLabel: string }> = [
  { id: "claude", label: "Claude Code", shortLabel: "Claude" },
  { id: "codex", label: "Codex", shortLabel: "Codex" },
  { id: "gemini", label: "Gemini", shortLabel: "Gemini" },
  { id: "opencode", label: "OpenCode", shortLabel: "OpenCode" },
  { id: "antigravity", label: "Antigravity", shortLabel: "Antigravity" },
];

export interface OrcaBridgeContext {
  inOrca: boolean;
  workspace: OrcaWorkspaceSummary | null;
  activeBoardId: string;
  boards: BoardSummary[];
  agents: OrcaAgentSummary[];
  themeScheme: "light" | "dark";
  themeMode: "orca" | "light" | "dark";
  defaultOpenMode: "embedded-browser" | "custom-editor";
  defaultAgent: string;
  serverPort: number;
  configuredPort?: number;
  portConflict?: boolean;
  manifestMcpPort?: number;
  mcpUrl: string;
  browserUseAvailable: boolean;
  browserUseReason?: string | null;
}

export type ServerWsMessage =
  | { type: "canvas:sync"; boardId?: string; document: CanvasDocument; fileWriteError?: string | null }
  | { type: "agent:activity"; boardId?: string; activity: AgentActivityEvent }
  | { type: "history:updated"; boardId?: string; latestVersion: CanvasVersionSummary; totalVersions: number }
  | { type: "orca:theme"; colorScheme: "light" | "dark"; themeMode?: "orca" | "light" | "dark" }
  | { type: "orca:context"; context: OrcaBridgeContext }
  | { type: "canvas:navigate"; boardId?: string; target: CanvasNavigateTarget }
  | { type: "canvas:selection"; boardId?: string; selection: CanvasSelectionState }
  | { type: "canvas:ui-action"; boardId?: string; action: CanvasUiAction };
