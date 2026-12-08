/**
 * Shared RPC & event contract between the Design Canvas Orca worker,
 * the native TSX Sidebar Companion Panel, and the isolated Custom Editor frame.
 *
 * Intentionally zero external imports so Orca can load it directly beside `panel/index.tsx`.
 */

export type PluginThemeScheme = "light" | "dark";
export type PluginThemeMode = "orca" | "light" | "dark";
export type PluginOpenMode = "embedded-browser" | "custom-editor";

export interface PluginBoardSummary {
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

export interface PluginFocusSessionSummary {
  id: string;
  name: string;
  color: string;
  restrictionMode: "unrestricted" | "write-scoped" | "isolated";
  exclusiveWriteLock: boolean;
  assignedAgent?: string | null;
  note: string;
  targetCount: number;
  isActive: boolean;
}

export interface PluginPinSummary {
  id: string;
  pinNumber: number;
  status: "open" | "resolved";
  nodeId: string | null;
  nodeTitle: string;
  authorName: string;
  preview: string;
  messageCount: number;
  updatedAt: string;
}

export interface PluginAgentSummary {
  terminalId: string | null;
  title: string | null;
  agent: string | null;
  state: "working" | "blocked" | "waiting" | "done";
  stateStartedAt: number;
  sessionId?: string | null;
  taskTitle?: string | null;
}

export interface PluginWorkspaceSummary {
  workspaceId: string;
  branch: string;
  displayName: string;
  path?: string | null;
  terminals: Array<{ id: string; title?: string }>;
}

export type PluginNavigateTarget =
  | { kind: "thread"; threadId: string }
  | { kind: "node"; nodeId: string }
  | { kind: "group"; groupId: string };

export interface PluginSelectionState {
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

export type PluginUiAction =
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

export interface PluginSummaryPayload {
  workspace: PluginWorkspaceSummary | null;
  activeBoardId: string;
  activeBoardName: string;
  boards: PluginBoardSummary[];
  focusSessions: PluginFocusSessionSummary[];
  pins: PluginPinSummary[];
  agents: PluginAgentSummary[];
  serverPort: number;
  configuredPort: number;
  portConflict: boolean;
  manifestMcpPort?: number;
  serverUrl: string;
  mcpUrl: string;
  defaultOpenMode: PluginOpenMode;
  defaultAgent: string;
  themeScheme: PluginThemeScheme;
  themeMode: PluginThemeMode;
  browserUseAvailable: boolean;
  browserUseReason?: string | null;
}

export interface OpenBoardResult {
  ok: boolean;
  surface: "embedded-browser" | "custom-editor" | "fallback";
  boardId: string;
  url: string;
  filePath?: string | null;
  reason?: string | null;
  fallbackUsed?: boolean;
}

export interface AssetChunkResponse {
  mimeType: string;
  totalBytes: number;
  chunkIndex: number;
  totalChunks: number;
  base64: string;
  transferId?: string;
  docVersion?: number;
  fileKey?: string;
  expired?: boolean;
}

export interface UploadStartInput {
  boardId: string;
  filename: string;
  mimeType?: string;
  totalBytes: number;
  totalChunks: number;
  x?: number;
  y?: number;
  title?: string;
  description?: string;
}

export type CanvasRpcAction =
  | "getCanvas"
  | "renameCanvas"
  | "createNote"
  | "createWebPreview"
  | "patchNode"
  | "removeNode"
  | "batchMoveNodes"
  | "createGroup"
  | "patchGroup"
  | "removeGroup"
  | "fetchFocusSessions"
  | "createFocusSession"
  | "updateFocusSession"
  | "toggleFocusSessionItems"
  | "deleteFocusSession"
  | "setFocus"
  | "toggleFocus"
  | "clearFocus"
  | "createThread"
  | "replyToThread"
  | "patchThread"
  | "removeThread"
  | "fetchHistory"
  | "fetchVersionDetail"
  | "compareVersions"
  | "createCheckpoint"
  | "revertVersion"
  | "fetchExportContext"
  | "listBoards"
  | "createBoard"
  | "activateBoard"
  | "deleteBoard";

// Declaration merging with Orca's plugin RPC contract (`import 'orca'`)
declare module "orca" {
  interface PluginRequests {
    "orca.getSummary": {
      input?: Record<string, never>;
      output: PluginSummaryPayload;
    };
    "orca.openBoard": {
      input?: {
        boardId?: string;
        mode?: "auto" | PluginOpenMode;
      };
      output: OpenBoardResult;
    };
    "orca.createBoard": {
      input: {
        name?: string;
        openMode?: "auto" | PluginOpenMode;
      };
      output: {
        board: PluginBoardSummary;
        opened: OpenBoardResult;
      };
    };
    "orca.activateBoard": {
      input: { boardId: string };
      output: PluginSummaryPayload;
    };
    "orca.navigateCanvas": {
      input: { boardId?: string; target: PluginNavigateTarget };
      output: { ok: true };
    };
    "orca.launchAgent": {
      input: {
        agent?: string;
        boardId?: string;
        focusSessionRef?: string;
        prompt?: string;
      };
      output: { terminalId: string };
    };
    "orca.sendToAgent": {
      input: {
        terminalId: string;
        boardId?: string;
        threadId?: string;
        focusSessionRef?: string;
        text?: string;
        allOpenPins?: boolean;
        rawText?: boolean;
        enter?: boolean;
      };
      output: { accepted: boolean };
    };
    "orca.focusTerminal": {
      input: { terminalId: string };
      output: { focused: boolean };
    };
    "orca.reportTheme": {
      input: { colorScheme: PluginThemeScheme };
      output: { ok: true };
    };
    "canvas.selection.get": {
      input?: { boardId?: string };
      output: PluginSelectionState;
    };
    "canvas.selection.set": {
      input: PluginSelectionState;
      output: { ok: true };
    };
    "canvas.uiAction": {
      input: { boardId?: string; action: PluginUiAction };
      output: { ok: true };
    };
    "canvas.attach": {
      input: {
        boardId?: string;
        document: Record<string, unknown>;
        readOnly?: boolean;
        clientId?: string;
        baseVersion?: number;
        filePath?: string;
      };
      output: {
        boardId: string;
        document: Record<string, unknown>;
        fileBacked: boolean;
        attachStatus?: "attached" | "hydrated" | "stale_rejected" | "detached_conflict";
        readOnly?: boolean;
        fileWriteError?: string | null;
        serverPort: number;
        serverUrl: string;
        mcpUrl: string;
      };
    };
    "canvas.detach": {
      input: {
        boardId?: string;
        clientId?: string;
      };
      output: { ok: true };
    };
    "canvas.rpc": {
      input: {
        boardId?: string;
        clientId?: string;
        action: CanvasRpcAction;
        payload?: Record<string, unknown>;
      };
      output: unknown;
    };
    "canvas.asset.read": {
      input: {
        boardId?: string;
        kind: "asset" | "snapshot" | "annotated";
        ref: string;
        refresh?: boolean;
        pins?: boolean;
        timestamp?: number;
        chunkIndex?: number;
        chunkSize?: number;
        transferId?: string;
      };
      output: AssetChunkResponse;
    };
    "canvas.preview.srcdoc": {
      input: { boardId?: string; nodeId: string; expectedRevision?: number };
      output: { html: string; revision: number; totalBytes?: number; omittedAssets?: number };
    };
    "canvas.upload.start": {
      input: UploadStartInput;
      output: { uploadId: string };
    };
    "canvas.upload.chunk": {
      input: { uploadId: string; index: number; base64: string };
      output: { ok: true };
    };
    "canvas.upload.finish": {
      input: { uploadId: string };
      output: Record<string, unknown>;
    };
    "canvas.upload.cancel": {
      input: { uploadId: string };
      output: { ok: true };
    };
  }

  interface PluginPanelEvents {
    "orca:summary": PluginSummaryPayload;
    "canvas:sync": {
      boardId: string;
      version: number;
      document?: Record<string, unknown>;
      truncated?: boolean;
      fileWriteError?: string | null;
    };
    "canvas:activity": {
      boardId: string;
      activity: Record<string, unknown>;
    };
    "canvas:history": {
      boardId: string;
      latestVersion: Record<string, unknown>;
      totalVersions: number;
    };
    "canvas:navigate": {
      boardId: string;
      target: PluginNavigateTarget;
    };
    "canvas:selection": {
      boardId: string;
      selection: PluginSelectionState;
    };
    "canvas:ui-action": {
      boardId: string;
      action: PluginUiAction;
    };
    "canvas:snapshot-updated": {
      boardId: string;
      nodeIds: string[];
      origin?: string;
      reason?: string;
      updatedAt: number;
    };
  }
}
