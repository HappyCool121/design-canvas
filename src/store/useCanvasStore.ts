import { create } from "zustand";
import type {
  AgentActivityEvent,
  BoardSummary,
  CanvasDocument,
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
  HistoryEntityKind,
  NoteColor,
  OrcaBridgeContext,
  ServerWsMessage,
  ViewportPreset,
  WebPreviewSource,
} from "../../shared/types";
import type {
  CreateFocusSessionInput,
  ToggleFocusSessionInput,
  UpdateFocusSessionInput,
  UpdateGroupInput,
  UpdateNodeInput,
} from "../../shared/schemas";
import * as api from "../api/client";
import {
  getActiveBoardId,
  getOrcaBridgeToken,
  getOrcaFrame,
  getRuntimeMode,
  isOrcaIsolatedFrame,
  isOrcaSidebarMode,
  setActiveBoardId,
  type CanvasRuntimeMode,
} from "../runtime/env";
import {
  mergeDocuments3Way,
  notifyOrcaEditorDetach,
  startOrcaEditorDocumentSync,
  subscribeOrcaSnapshotUpdated,
  type EditorSyncHandle,
} from "../runtime/editorDocumentSync";
import { applyCanvasTheme } from "../runtime/theme";
import {
  centerOnWorldPoint,
  computeFitViewport,
  type ViewportState,
} from "../canvas/viewport";
import { computeGroupLayout } from "../canvas/groupLayout";

export type CanvasTool = "select" | "hand" | "comment" | "note";
export type CanvasPerfMode = "auto" | "eco" | "live";
export type RightPanelTab = "inspector" | "comments" | "focus" | "history";
export type FocusDimMode = "active-session" | "all-sessions";

export interface DraftPin {
  anchor: CommentAnchor;
}

export interface ContextEditorTarget {
  kind: "node" | "group";
  id: string;
}

function loadSavedPerfMode(): CanvasPerfMode {
  try {
    const val = window.localStorage.getItem("design-canvas:perfMode");
    if (val === "auto" || val === "eco" || val === "live") return val;
  } catch {
    // Ignore storage error
  }
  return "auto";
}

function getActiveSessionFromDoc(doc: CanvasDocument | null): FocusSession | null {
  if (!doc || !doc.focusSessions?.length) return null;
  return (
    doc.focusSessions.find((s) => s.id === doc.activeFocusSessionId) ??
    doc.focusSessions[0] ??
    null
  );
}

export interface AgentPresenceEntry {
  agentName: string;
  action: string;
  detail: string;
  expiresAt: number;
}

interface RedoStackItem {
  sourceVersion: number;
  revertVersion: number;
}

interface CanvasStoreState {
  document: CanvasDocument | null;
  connectionStatus: "connecting" | "connected" | "disconnected";
  viewport: ViewportState;
  tool: CanvasTool;
  perfMode: CanvasPerfMode;
  livePreviewCount: number;
  selectedNodeId: string | null;
  selectedNodeIds: string[];
  selectedGroupId: string | null;
  activeThreadId: string | null;
  draftPin: DraftPin | null;
  showPins: boolean;
  inspectorOpen: boolean;
  activePanelTab: RightPanelTab;
  agentModalOpen: boolean;
  webPreviewModalOpen: boolean;
  contextEditorTarget: ContextEditorTarget | null;
  croppingNodeId: string | null;
  videoSeekRequest: { nodeId: string; timestamp: number; nonce: number } | null;
  focusSpotlightDim: boolean;
  focusDimMode: FocusDimMode;
  autoFollowFocus: boolean;
  recentActivity: AgentActivityEvent | null;
  activeAgentPresence: Record<string, AgentPresenceEntry>;
  errorMessage: string | null;

  // Orca & multi-board state
  runtimeMode: CanvasRuntimeMode;
  isReadOnlyEditor: boolean;
  activeBoardId: string | null;
  boards: BoardSummary[];
  orcaContext: OrcaBridgeContext | null;
  pendingNavigation: CanvasNavigateTarget | null;
  snapshotRefreshNonces: Record<string, number>;

  // Version History state
  historyEntries: CanvasVersionSummary[];
  undoHistoryEntries: CanvasVersionSummary[];
  historyConflicts: EntityConflictSummary[];
  historyTotal: number;
  historyLoading: boolean;
  historyEntityFilterId: string | null;
  versionDetailsByNumber: Record<number, CanvasVersionDetail>;
  undoneSourceVersions: number[];
  redoStack: RedoStackItem[];
  undoRedoInFlight: boolean;

  // Lifecycle & sync
  connect: () => () => void;
  setViewport: (viewport: ViewportState | ((prev: ViewportState) => ViewportState)) => void;
  setPerfMode: (mode: CanvasPerfMode) => void;
  setLivePreviewCount: (count: number) => void;
  fitToContent: (containerWidth: number, containerHeight: number) => void;
  focusThread: (threadId: string, containerWidth: number, containerHeight: number) => void;
  panToNode: (nodeId: string, containerWidth: number, containerHeight: number) => void;
  panToGroup: (groupId: string, containerWidth: number, containerHeight: number) => void;

  // UI state
  setTool: (tool: CanvasTool) => void;
  selectNode: (nodeId: string | null, additive?: boolean) => void;
  setSelectedNodeIds: (nodeIds: string[]) => void;
  selectGroup: (groupId: string | null) => void;
  clearSelection: () => void;
  setActiveThread: (threadId: string | null) => void;
  setDraftPin: (draft: DraftPin | null) => void;
  toggleShowPins: () => void;
  toggleInspector: () => void;
  setActivePanelTab: (tab: RightPanelTab) => void;
  openPanelTab: (tab: RightPanelTab) => void;
  openEntityHistory: (entityId: string | null) => void;
  setHistoryEntityFilterId: (entityId: string | null) => void;
  toggleFocusSpotlightDim: () => void;
  setFocusDimMode: (mode: FocusDimMode) => void;
  toggleAutoFollowFocus: () => void;
  setAgentModalOpen: (open: boolean) => void;
  setWebPreviewModalOpen: (open: boolean) => void;
  setContextEditorNodeId: (nodeId: string | null) => void;
  setContextEditorTarget: (target: ContextEditorTarget | null) => void;
  setCroppingNodeId: (nodeId: string | null) => void;
  requestVideoSeek: (nodeId: string, timestamp: number) => void;
  clearError: () => void;

  // Mutations — Nodes
  renameBoard: (name: string, expectedVersion?: number) => Promise<boolean>;
  uploadMedia: (file: File, worldPos?: { x: number; y: number }) => Promise<CanvasNode | null>;
  uploadImage: (file: File, worldPos?: { x: number; y: number }) => Promise<CanvasNode | null>;
  addNote: (worldPos: { x: number; y: number }, color?: NoteColor) => Promise<CanvasNode | null>;
  addWebPreview: (params: {
    source: WebPreviewSource;
    title?: string;
    description?: string;
    viewportPreset?: ViewportPreset;
    viewportWidth?: number;
    viewportHeight?: number;
    x?: number;
    y?: number;
  }) => Promise<CanvasNode | null>;
  updateNodeLocal: (nodeId: string, patch: Partial<CanvasNode>) => void;
  moveNodesLocal: (moves: Array<{ id: string; x: number; y: number }>) => void;
  persistBatchMoveNodes: (moves: Array<{ id: string; x: number; y: number }>) => Promise<void>;
  persistNodePatch: (nodeId: string, patch: UpdateNodeInput) => Promise<boolean>;
  deleteNode: (nodeId: string) => Promise<void>;
  deleteSelectedNodes: () => Promise<void>;

  // Mutations — Groups
  createGroupFromSelection: (title?: string, color?: GroupColor) => Promise<CanvasGroup | null>;
  createEmptyGroup: (worldPos: { x: number; y: number }, title?: string) => Promise<CanvasGroup | null>;
  updateGroupLocal: (groupId: string, patch: Partial<CanvasGroup>) => void;
  moveGroupAndMembersLocal: (groupId: string, nextX: number, nextY: number, dx: number, dy: number) => void;
  persistGroupPatch: (groupId: string, patch: UpdateGroupInput) => Promise<boolean>;
  toggleGroupCollapse: (groupId: string) => Promise<void>;
  deleteGroup: (groupId: string, deleteMembers?: boolean) => Promise<void>;

  // Mutations — Named Focus Sessions & Active Focus
  selectActiveFocusSession: (sessionId: string) => Promise<void>;
  createFocusSession: (input: CreateFocusSessionInput) => Promise<FocusSession | null>;
  updateFocusSession: (ref: string, patch: UpdateFocusSessionInput) => Promise<FocusSession | null>;
  toggleFocusSessionItems: (ref: string, input: ToggleFocusSessionInput) => Promise<FocusSession | null>;
  deleteFocusSession: (ref: string) => Promise<void>;
  setFocusItems: (input: { nodeIds?: string[]; groupIds?: string[]; note?: string }) => Promise<void>;
  toggleFocusItems: (input: {
    nodeIds?: string[];
    groupIds?: string[];
    mode?: "toggle" | "add" | "remove";
  }) => Promise<void>;
  focusCurrentSelection: (additive?: boolean) => Promise<void>;
  updateFocusNote: (note: string) => Promise<void>;
  clearFocus: () => Promise<void>;

  // Mutations — Comments
  submitDraftPin: (body: string) => Promise<CommentThread | null>;
  replyThread: (threadId: string, body: string) => Promise<boolean>;
  setThreadStatus: (threadId: string, status: CommentThreadStatus) => Promise<void>;
  deleteThread: (threadId: string) => Promise<void>;

  // Actions — Version History & Revert
  loadHistory: (filters?: {
    limit?: number;
    actor?: string;
    role?: "human" | "agent";
    focusSessionId?: string;
    entityId?: string;
    checkpointsOnly?: boolean;
  }) => Promise<void>;
  loadVersionDetail: (version: number) => Promise<CanvasVersionDetail | null>;
  createCheckpoint: (label: string, note?: string) => Promise<CanvasVersionSummary | null>;
  revertToVersion: (version: number, includeFocus?: boolean) => Promise<boolean>;
  revertChange: (
    version: number,
    options?: {
      entityKind?: HistoryEntityKind;
      entityId?: string;
      restoreMode?: "undo-change" | "restore-snapshot";
    },
  ) => Promise<boolean>;
  undoLastVersion: () => Promise<boolean>;
  redoLastVersion: () => Promise<boolean>;

  // Orca & Multi-Board Actions
  clearPendingNavigation: () => void;
  bumpSnapshotRefreshNonces: (nodeIds: string[]) => void;
  refreshOrcaContext: () => Promise<void>;
  switchBoard: (boardId: string) => Promise<void>;
  createNewBoard: (name?: string) => Promise<void>;
  deleteBoard: (boardId: string) => Promise<void>;
  launchOrcaAgent: (input: {
    agent?: string;
    focusSessionRef?: string;
    prompt?: string;
  }) => Promise<{ terminalId: string } | null>;
  sendToOrcaAgent: (input: {
    terminalId: string;
    threadId?: string;
    focusSessionRef?: string;
    text?: string;
    allOpenPins?: boolean;
    rawText?: boolean;
  }) => Promise<boolean>;
  focusOrcaTerminal: (terminalId: string) => Promise<void>;
  openInOrcaBrowser: () => Promise<{ opened: boolean; url: string; reason?: string } | null>;
  openInOrcaEditor: () => Promise<void>;
}

let activityTimer: ReturnType<typeof setTimeout> | null = null;
let presencePruneTimer: ReturnType<typeof setTimeout> | null = null;
let conflictRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let selectionSyncTimer: ReturnType<typeof setTimeout> | null = null;
let activeReconnectTrigger: (() => void) | null = null;
let activeEditorSync: EditorSyncHandle | null = null;
let activeEditorFileBacked = false;
let lastEditorBaseline: CanvasDocument | null = null;
let lastFileWriteError: string | null = null;
let boardTransitionGen = 0;
let historyRequestSeq = 0;
let localMutationSeq = 0;
let authoritativeSyncSeq = 0;
const entityWriteSeq = new Map<string, number>();
let activeHistoryFilters: {
  actor?: string;
  role?: "human" | "agent";
  focusSessionId?: string;
  entityId?: string;
  checkpointsOnly?: boolean;
} | null = null;
const CLIENT_SOURCE_ID = `surface-${Math.random().toString(36).slice(2, 9)}`;
const PRESENCE_TTL_MS = 18_000;
const DETACHED_CONFLICT_NOTICE =
  "Opened in detached editor mode (duplicate board ID detected) — saves stay scoped to this file.";
const STALE_REJECTED_WARNING =
  "External file change was older than the live board; showing latest live board.";

interface ProjectedNodeBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

function getProjectedNodeBounds(
  doc: CanvasDocument,
  expandGroupIds?: ReadonlySet<string>,
): Map<string, ProjectedNodeBounds> {
  const result = new Map<string, ProjectedNodeBounds>();
  const membersByGroup = new Map<string, CanvasNode[]>();
  for (const node of doc.nodes) {
    if (node.groupId) {
      let list = membersByGroup.get(node.groupId);
      if (!list) {
        list = [];
        membersByGroup.set(node.groupId, list);
      }
      list.push(node);
    }
  }
  const layoutPositions = new Map<string, { x: number; y: number }>();
  for (const group of doc.groups ?? []) {
    if (group.collapsed && !expandGroupIds?.has(group.id)) continue;
    const members = membersByGroup.get(group.id);
    if (!members || members.length === 0) continue;
    const layout = computeGroupLayout(group, members);
    for (const [nodeId, slot] of layout.positions.entries()) {
      layoutPositions.set(nodeId, { x: slot.x, y: slot.y });
    }
  }
  for (const node of doc.nodes) {
    const projected = layoutPositions.get(node.id);
    result.set(node.id, {
      x: projected ? projected.x : node.x,
      y: projected ? projected.y : node.y,
      width: node.width,
      height: node.height,
    });
  }
  return result;
}

function isUnfilteredHistory(
  filters?: {
    actor?: string;
    role?: "human" | "agent";
    focusSessionId?: string;
    entityId?: string;
    checkpointsOnly?: boolean;
  } | null,
): boolean {
  if (!filters) return true;
  return (
    !filters.actor &&
    !filters.role &&
    !filters.focusSessionId &&
    !filters.entityId &&
    !filters.checkpointsOnly
  );
}

function captureRequestContext(get: () => CanvasStoreState): {
  reqGen: number;
  reqBoardId: string | null;
} {
  const state = get();
  return {
    reqGen: boardTransitionGen,
    reqBoardId: state.activeBoardId ?? state.document?.id ?? getActiveBoardId(),
  };
}

function isStaleBoardRequest(
  get: () => CanvasStoreState,
  reqBoardId: string | null,
  reqGen: number,
): boolean {
  if (boardTransitionGen !== reqGen) return true;
  const currentBoardId = get().activeBoardId ?? get().document?.id ?? getActiveBoardId();
  if (reqBoardId && currentBoardId && currentBoardId !== reqBoardId) return true;
  return false;
}

export type DocOrderTuple = readonly [stateRevision: number, currentVersion: number];

export function getDocOrderTuple(doc: CanvasDocument | null | undefined): DocOrderTuple {
  if (!doc) return [0, 0];
  const currentVersion =
    typeof doc.currentVersion === "number" && Number.isFinite(doc.currentVersion)
      ? doc.currentVersion
      : 0;
  const stateRevision =
    typeof doc.stateRevision === "number" && Number.isFinite(doc.stateRevision)
      ? doc.stateRevision
      : currentVersion;
  return [stateRevision, currentVersion];
}

export function compareDocOrderTuple(a: DocOrderTuple, b: DocOrderTuple): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  return a[1] - b[1];
}

function isStaleSameBoardDocument(
  currentDoc: CanvasDocument | null,
  nextDoc: CanvasDocument,
  forceAuthoritative = false,
): boolean {
  if (forceAuthoritative || !currentDoc) return false;
  if (currentDoc.id !== nextDoc.id) return false;
  return compareDocOrderTuple(getDocOrderTuple(nextDoc), getDocOrderTuple(currentDoc)) < 0;
}

function makeRevertIdempotencyKey(
  kind: "undo" | "redo" | "revert",
  targetVersion: number,
): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `${kind}_v${targetVersion}_${rand}`.slice(0, 128);
}

function createBoardResetPatch() {
  activeHistoryFilters = null;
  historyRequestSeq += 1;
  entityWriteSeq.clear();
  lastFileWriteError = null;
  return {
    selectedNodeId: null as string | null,
    selectedNodeIds: [] as string[],
    selectedGroupId: null as string | null,
    activeThreadId: null as string | null,
    draftPin: null as DraftPin | null,
    croppingNodeId: null as string | null,
    historyEntries: [] as CanvasVersionSummary[],
    undoHistoryEntries: [] as CanvasVersionSummary[],
    historyConflicts: [] as EntityConflictSummary[],
    historyTotal: 0,
    historyLoading: false,
    historyEntityFilterId: null as string | null,
    versionDetailsByNumber: {} as Record<number, CanvasVersionDetail>,
    undoneSourceVersions: [] as number[],
    redoStack: [] as RedoStackItem[],
    undoRedoInFlight: false,
    activeAgentPresence: {} as Record<string, AgentPresenceEntry>,
    snapshotRefreshNonces: {} as Record<string, number>,
  };
}

function formatRevertConflictWarning(res: {
  skippedConflicts?: api.RevertConflictInfo[];
  conflicts?: api.RevertConflictInfo[];
  skippedFields?: string[];
  warning?: string;
}): string | null {
  if (typeof res.warning === "string" && res.warning.trim()) {
    return res.warning.trim();
  }
  const conflicts = res.skippedConflicts ?? res.conflicts ?? [];
  if (conflicts.length > 0) {
    const preview = conflicts
      .slice(0, 3)
      .map((c) => {
        const label = c.entityTitle || c.entityId || c.entityKind || "item";
        return c.field ? `${label}.${c.field}` : label;
      })
      .join(", ");
    const extra = conflicts.length > 3 ? ` (+${conflicts.length - 3} more)` : "";
    return `Preserved later collaborator edit${conflicts.length === 1 ? "" : "s"} on ${preview}${extra}.`;
  }
  if (Array.isArray(res.skippedFields) && res.skippedFields.length > 0) {
    const preview = res.skippedFields.slice(0, 3).join(", ");
    const extra = res.skippedFields.length > 3 ? ` (+${res.skippedFields.length - 3} more)` : "";
    return `Preserved later collaborator edit${res.skippedFields.length === 1 ? "" : "s"} on ${preview}${extra}.`;
  }
  return null;
}

function scheduleSelectionBroadcast(get: () => CanvasStoreState): void {
  const mode = get().runtimeMode;
  if (mode === "standalone") return;
  if (selectionSyncTimer) clearTimeout(selectionSyncTimer);
  selectionSyncTimer = setTimeout(() => {
    const state = get();
    const boardId = state.document?.id ?? getActiveBoardId();
    if (!boardId) return;
    const payload: CanvasSelectionState = {
      boardId,
      selectedNodeIds: state.selectedNodeIds,
      selectedGroupId: state.selectedGroupId,
      activeThreadId: state.activeThreadId,
      croppingNodeId: state.croppingNodeId,
      focusSpotlightDim: state.focusSpotlightDim,
      focusDimMode: state.focusDimMode,
      autoFollowFocus: state.autoFollowFocus,
      source: CLIENT_SOURCE_ID,
    };
    void api.pushCanvasSelection(payload).catch(() => {});
  }, 20);
}

function syncAutoFollow(
  get: () => CanvasStoreState,
  nextNodeIds: string[],
  nextGroupId: string | null,
): void {
  if (!get().autoFollowFocus) return;
  const groupIds = nextGroupId ? [nextGroupId] : [];
  void get().setFocusItems({ nodeIds: nextNodeIds, groupIds });
}

export const useCanvasStore = create<CanvasStoreState>((set, get) => {
  const guardWritable = (): boolean => {
    if (get().isReadOnlyEditor) {
      set({ errorMessage: "This canvas is read-only." });
      return false;
    }
    return true;
  };

  return {
  document: null,
  connectionStatus: "connecting",
  viewport: { panX: 0, panY: 0, zoom: 1 },
  tool: "select",
  perfMode: loadSavedPerfMode(),
  livePreviewCount: 0,
  selectedNodeId: null,
  selectedNodeIds: [],
  selectedGroupId: null,
  activeThreadId: null,
  draftPin: null,
  showPins: true,
  inspectorOpen: true,
  activePanelTab: "inspector",
  agentModalOpen: false,
  webPreviewModalOpen: false,
  contextEditorTarget: null,
  croppingNodeId: null,
  videoSeekRequest: null,
  focusSpotlightDim: false,
  focusDimMode: "active-session",
  autoFollowFocus: false,
  recentActivity: null,
  activeAgentPresence: {},
  errorMessage: null,

  runtimeMode: getRuntimeMode(),
  isReadOnlyEditor: false,
  activeBoardId: getActiveBoardId(),
  boards: [],
  orcaContext: null,
  pendingNavigation: null,
  snapshotRefreshNonces: {},

  historyEntries: [],
  undoHistoryEntries: [],
  historyConflicts: [],
  historyTotal: 0,
  historyLoading: false,
  historyEntityFilterId: null,
  versionDetailsByNumber: {},
  undoneSourceVersions: [],
  redoStack: [],
  undoRedoInFlight: false,

  connect: () => {
    let closed = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    const runtimeMode = getRuntimeMode();
    set({ runtimeMode });

    const syncFileWriteErrorState = (fileWriteError: string | null | undefined) => {
      if (fileWriteError) {
        lastFileWriteError = fileWriteError;
        set({ errorMessage: fileWriteError });
      } else if (fileWriteError === null && lastFileWriteError !== null) {
        const prevErr = lastFileWriteError;
        lastFileWriteError = null;
        set((state) => (state.errorMessage === prevErr ? { errorMessage: null } : state));
      }
    };

    const refreshUndoTimeline = (boardId: string | null, reqGen: number) => {
      const capturedHistorySeq = historyRequestSeq;
      void api
        .fetchHistory({ limit: 80 }, boardId ?? undefined)
        .then((res) => {
          if (closed || isStaleBoardRequest(get, boardId, reqGen)) return;
          set((state) => ({
            undoHistoryEntries: res.entries,
            historyConflicts: res.conflicts,
            historyTotal: res.total,
            ...(capturedHistorySeq === historyRequestSeq &&
            isUnfilteredHistory(activeHistoryFilters) &&
            !state.historyEntityFilterId
              ? { historyEntries: res.entries }
              : {}),
          }));
        })
        .catch(() => {});
    };

    const applySyncedDocument = (
      doc: CanvasDocument,
      options?: {
        mirrorToEditor?: boolean;
        expectedBoardId?: string | null;
        fileWriteError?: string | null;
        forceAuthoritative?: boolean;
        syncEditorBaseline?: boolean;
      },
    ): boolean => {
      const mirrorToEditor = options?.mirrorToEditor ?? true;
      const forceAuthoritative = options?.forceAuthoritative ?? false;
      if (options?.expectedBoardId && doc.id !== options.expectedBoardId) {
        return false;
      }
      if (isStaleSameBoardDocument(get().document, doc, forceAuthoritative)) {
        return false;
      }

      const hasWriteError = Boolean(options?.fileWriteError);
      if (options?.fileWriteError !== undefined) {
        syncFileWriteErrorState(options.fileWriteError);
      }

      let applied = false;
      set((state) => {
        if (isStaleSameBoardDocument(state.document, doc, forceAuthoritative)) {
          return state;
        }
        applied = true;
        authoritativeSyncSeq += 1;
        const nodeIds = new Set(doc.nodes.map((n) => n.id));
        const groupIds = new Set((doc.groups ?? []).map((g) => g.id));
        const remainingSelected = state.selectedNodeIds.filter((id) => nodeIds.has(id));
        const selectedGroupStillExists =
          state.selectedGroupId && groupIds.has(state.selectedGroupId);
        const activeThreadStillExists =
          state.activeThreadId && doc.threads.some((t) => t.id === state.activeThreadId);
        return {
          document: doc,
          activeBoardId: doc.id,
          selectedNodeIds: remainingSelected,
          selectedNodeId: remainingSelected.length === 1 ? remainingSelected[0] : null,
          selectedGroupId: selectedGroupStillExists ? state.selectedGroupId : null,
          activeThreadId: activeThreadStillExists ? state.activeThreadId : null,
          croppingNodeId:
            state.croppingNodeId && nodeIds.has(state.croppingNodeId)
              ? state.croppingNodeId
              : null,
        };
      });

      if (!applied) return false;

      if (!hasWriteError) {
        if (options?.syncEditorBaseline && activeEditorSync) {
          activeEditorSync.syncBaseline(doc);
          lastEditorBaseline = doc;
        } else if (mirrorToEditor && activeEditorSync && !get().isReadOnlyEditor) {
          activeEditorSync.pushDocument(doc);
          lastEditorBaseline = doc;
        }
      }
      return true;
    };

    const handleActivity = (activity: AgentActivityEvent) => {
      const now = Date.now();
      const targetIds: string[] = [];
      if (activity.nodeId) targetIds.push(activity.nodeId);
      if (activity.groupId) targetIds.push(activity.groupId);

      set((state) => {
        const nextPresence: Record<string, AgentPresenceEntry> = {};
        for (const [k, v] of Object.entries(state.activeAgentPresence)) {
          if (v.expiresAt > now) nextPresence[k] = v;
        }
        for (const id of targetIds) {
          nextPresence[id] = {
            agentName: activity.agentName || "Agent",
            action: activity.action,
            detail: activity.detail,
            expiresAt: now + PRESENCE_TTL_MS,
          };
        }
        return {
          recentActivity: activity,
          activeAgentPresence: nextPresence,
        };
      });

      if (activityTimer) clearTimeout(activityTimer);
      activityTimer = setTimeout(() => {
        set({ recentActivity: null });
      }, 6000);

      if (targetIds.length > 0) {
        if (presencePruneTimer) clearTimeout(presencePruneTimer);
        presencePruneTimer = setTimeout(() => {
          const cutoff = Date.now();
          set((state) => {
            const pruned: Record<string, AgentPresenceEntry> = {};
            for (const [k, v] of Object.entries(state.activeAgentPresence)) {
              if (v.expiresAt > cutoff) pruned[k] = v;
            }
            return { activeAgentPresence: pruned };
          });
        }, PRESENCE_TTL_MS + 250);
      }
    };

    const handleHistoryUpdate = (latestVersion: CanvasVersionSummary, totalVersions: number) => {
      const isNewHumanEdit =
        latestVersion.actor.role === "human" &&
        latestVersion.action !== "canvas:init" &&
        latestVersion.action !== "checkpoint:created" &&
        latestVersion.action !== "change:reverted" &&
        latestVersion.action !== "version:reverted";

      set((state) => {
        const nextUndo = [
          latestVersion,
          ...state.undoHistoryEntries.filter((e) => e.version !== latestVersion.version),
        ].slice(0, 120);

        const matchesCurrentFilter =
          (isUnfilteredHistory(activeHistoryFilters) && !state.historyEntityFilterId) ||
          Boolean(
            state.historyEntityFilterId &&
              isUnfilteredHistory({ ...activeHistoryFilters, entityId: undefined }) &&
              latestVersion.affectedEntities.some((ent) => ent.id === state.historyEntityFilterId),
          );

        const nextHistoryEntries = matchesCurrentFilter
          ? [
              latestVersion,
              ...state.historyEntries.filter((e) => e.version !== latestVersion.version),
            ].slice(0, 120)
          : state.historyEntries;

        return {
          historyEntries: nextHistoryEntries,
          undoHistoryEntries: nextUndo,
          historyTotal: totalVersions,
          ...(isNewHumanEdit ? { redoStack: [] } : {}),
        };
      });

      // Refresh conflict summaries & canonical undo timeline even when History tab is closed
      if (conflictRefreshTimer) clearTimeout(conflictRefreshTimer);
      const { reqBoardId, reqGen } = captureRequestContext(get);
      conflictRefreshTimer = setTimeout(() => {
        if (closed || isStaleBoardRequest(get, reqBoardId, reqGen)) return;
        const st = get();
        if (st.activePanelTab === "history" && st.inspectorOpen) {
          const effectiveFilters = {
            ...(activeHistoryFilters ?? {}),
            entityId: st.historyEntityFilterId ?? activeHistoryFilters?.entityId,
          };
          void st.loadHistory({
            limit: 80,
            ...effectiveFilters,
          });
          if (!isUnfilteredHistory(effectiveFilters)) {
            refreshUndoTimeline(reqBoardId, reqGen);
          }
        } else {
          refreshUndoTimeline(reqBoardId, reqGen);
        }
      }, 300);
    };

    const applyRemoteSelection = (selection: CanvasSelectionState) => {
      if (selection.source === CLIENT_SOURCE_ID) return;
      const currentBoard = get().document?.id ?? getActiveBoardId();
      if (selection.boardId && currentBoard && selection.boardId !== currentBoard) return;
      const doc = get().document;
      const nodeIds = doc ? new Set(doc.nodes.map((n) => n.id)) : null;
      const validSelected = nodeIds
        ? selection.selectedNodeIds.filter((id) => nodeIds.has(id))
        : selection.selectedNodeIds;
      set((state) => ({
        selectedNodeIds: validSelected,
        selectedNodeId: validSelected.length === 1 ? validSelected[0] : null,
        selectedGroupId: selection.selectedGroupId,
        activeThreadId: selection.activeThreadId,
        croppingNodeId: selection.croppingNodeId,
        focusSpotlightDim: selection.focusSpotlightDim ?? state.focusSpotlightDim,
        focusDimMode: selection.focusDimMode ?? state.focusDimMode,
        autoFollowFocus: selection.autoFollowFocus ?? state.autoFollowFocus,
      }));
    };

    const applyRemoteUiAction = (action: CanvasUiAction) => {
      const mode = get().runtimeMode;
      if (action.kind === "openPanelTab") {
        if (mode === "orca-sidebar") {
          set({
            activePanelTab: action.tab,
            ...(action.entityFilterId !== undefined ? { historyEntityFilterId: action.entityFilterId } : {}),
          });
          if (action.tab === "history") {
            void get().loadHistory({
              limit: 80,
              entityId: action.entityFilterId ?? get().historyEntityFilterId ?? undefined,
            });
          }
        }
        return;
      }
      // Canvas-side UI actions triggered from Orca's native right sidebar
      if (mode === "orca-sidebar") return;
      if (action.kind === "setTool") {
        set((state) => ({
          tool: action.tool,
          draftPin: null,
          croppingNodeId: action.tool === "select" ? state.croppingNodeId : null,
        }));
      } else if (action.kind === "setCroppingNodeId") {
        set((state) => ({
          croppingNodeId: action.nodeId,
          ...(action.nodeId
            ? {
                tool: "select" as const,
                selectedNodeId: action.nodeId,
                selectedNodeIds: [action.nodeId],
                selectedGroupId: null,
                activeThreadId: null,
                draftPin: null,
              }
            : { tool: state.tool }),
        }));
      } else if (action.kind === "openContextEditor") {
        set({ contextEditorTarget: action.target });
      } else if (action.kind === "setFocusView") {
        set((state) => ({
          focusSpotlightDim: action.focusSpotlightDim ?? state.focusSpotlightDim,
          focusDimMode: action.focusDimMode ?? state.focusDimMode,
          autoFollowFocus: action.autoFollowFocus ?? state.autoFollowFocus,
        }));
      } else if (action.kind === "openAgentModal") {
        set({ agentModalOpen: true });
      }
    };

    // ===== Mode 1: Orca Isolated Frames (Custom Editor OR Native Right Sidebar) =====
    if (isOrcaIsolatedFrame()) {
      const orca = getOrcaFrame();
      const subs: Array<{ dispose(): void }> = [];
      let unsubExternal: (() => void) | null = null;
      const isSidebar = runtimeMode === "orca-sidebar";

      set({ connectionStatus: "connecting" });

      const loadSidebarBoard = async (targetBoardId?: string | null) => {
        boardTransitionGen += 1;
        const reqGen = boardTransitionGen;
        const doc = await api.fetchCanvas(targetBoardId ?? undefined);
        if (closed || boardTransitionGen !== reqGen) return;
        const prevBoardId = get().activeBoardId ?? get().document?.id;
        const boardChanged = Boolean(prevBoardId && prevBoardId !== doc.id);
        setActiveBoardId(doc.id);
        if (boardChanged) {
          set({ ...createBoardResetPatch(), activeBoardId: doc.id });
        }
        applySyncedDocument(doc, {
          mirrorToEditor: false,
          forceAuthoritative: boardChanged,
        });
        const sel = await api.fetchCanvasSelection(doc.id);
        if (closed || boardTransitionGen !== reqGen) return;
        if (sel) applyRemoteSelection(sel);
        set({ connectionStatus: "connected", errorMessage: null });
        refreshUndoTimeline(doc.id, reqGen);
        void get().loadHistory({ limit: 80, entityId: get().historyEntityFilterId ?? undefined });
      };

      void (async () => {
        try {
          if (isSidebar) {
            const ctx = await api.fetchOrcaContext();
            if (closed) return;
            if (ctx) {
              set({ orcaContext: ctx, boards: ctx.boards });
            }
            await loadSidebarBoard(ctx?.activeBoardId ?? null);
          } else {
            const editorSync = await startOrcaEditorDocumentSync();
            if (closed) {
              editorSync?.dispose();
              return;
            }
            activeEditorSync = editorSync;

            if (editorSync && orca?.plugin) {
              lastEditorBaseline = editorSync.isFromNewTemplate ? null : editorSync.initialDocument;

              type AttachStatus = "attached" | "hydrated" | "stale_rejected" | "detached_conflict";
              interface AttachEditorOutcome {
                attachStatus?: AttachStatus;
                document: CanvasDocument;
                boardId: string;
                fileWriteError?: string | null;
                cancelled?: boolean;
              }

              const attachEditorDoc = async (
                docToAttach: CanvasDocument,
                isInitial: boolean,
                explicitBaseVersion?: number,
                options?: { suppressStaleSideEffects?: boolean; externalMerge?: boolean },
              ): Promise<AttachEditorOutcome | null> => {
                if (editorSync.decodeError) {
                  set({
                    isReadOnlyEditor: true,
                    connectionStatus: "connected",
                    errorMessage: editorSync.decodeError,
                  });
                  return null;
                }

                const reqGen = boardTransitionGen;
                const handleReadOnly = Boolean(editorSync.readOnly);
                set({ isReadOnlyEditor: handleReadOnly });

                const baseVersion =
                  explicitBaseVersion !== undefined
                    ? explicitBaseVersion
                    : !editorSync.isFromNewTemplate &&
                        typeof docToAttach.currentVersion === "number" &&
                        Number.isFinite(docToAttach.currentVersion)
                      ? docToAttach.currentVersion
                      : undefined;

                const attached = (await orca.plugin!.request("canvas.attach", {
                  boardId: docToAttach.id,
                  document: docToAttach,
                  readOnly: handleReadOnly,
                  clientId: api.FRAME_CLIENT_ID,
                  ...(baseVersion !== undefined ? { baseVersion } : {}),
                  ...(options?.externalMerge ? { externalMerge: true } : {}),
                })) as {
                  boardId: string;
                  document: CanvasDocument;
                  fileBacked?: boolean;
                  attachStatus?: AttachStatus;
                  readOnly?: boolean;
                  fileWriteError?: string | null;
                };

                if (closed || boardTransitionGen !== reqGen) {
                  return {
                    attachStatus: attached.attachStatus,
                    document: attached.document,
                    boardId: attached.boardId,
                    fileWriteError: attached.fileWriteError,
                    cancelled: true,
                  };
                }

                const attachStatus = attached.attachStatus;
                if (attachStatus === "detached_conflict") {
                  // Keep saves scoped to Orca's native document session so duplicate IDs never overwrite another file.
                  activeEditorFileBacked = false;
                } else if (attached.fileBacked !== undefined) {
                  activeEditorFileBacked = Boolean(attached.fileBacked);
                }

                const effectiveReadOnly = Boolean(handleReadOnly || attached.readOnly);
                const hasWriteError = Boolean(attached.fileWriteError);
                const prevBoardId = get().activeBoardId ?? get().document?.id;
                const boardChanged = Boolean(prevBoardId && prevBoardId !== attached.boardId);

                if (attachStatus === "stale_rejected" && options?.suppressStaleSideEffects) {
                  setActiveBoardId(attached.boardId);
                  if (boardChanged) {
                    set({ ...createBoardResetPatch(), activeBoardId: attached.boardId });
                  }
                  applySyncedDocument(attached.document, {
                    mirrorToEditor: false,
                    syncEditorBaseline: false,
                    forceAuthoritative: true,
                  });
                  set({
                    isReadOnlyEditor: effectiveReadOnly,
                    connectionStatus: "connected",
                  });
                  return {
                    attachStatus,
                    document: attached.document,
                    boardId: attached.boardId,
                    fileWriteError: attached.fileWriteError,
                  };
                }

                setActiveBoardId(attached.boardId);
                if (boardChanged) {
                  set({ ...createBoardResetPatch(), activeBoardId: attached.boardId });
                }

                if (hasWriteError) {
                  // Do NOT advance baseline or push to session while fileWriteError is present
                  applySyncedDocument(attached.document, {
                    mirrorToEditor: false,
                    fileWriteError: attached.fileWriteError ?? "Failed to write canvas file.",
                    forceAuthoritative: isInitial || boardChanged || attachStatus === "stale_rejected",
                  });
                  set({
                    isReadOnlyEditor: effectiveReadOnly,
                    connectionStatus: "connected",
                  });
                  return {
                    attachStatus,
                    document: attached.document,
                    boardId: attached.boardId,
                    fileWriteError: attached.fileWriteError,
                  };
                }

                syncFileWriteErrorState(null);

                if (attachStatus === "stale_rejected") {
                  applySyncedDocument(attached.document, {
                    mirrorToEditor: false,
                    syncEditorBaseline: true,
                    forceAuthoritative: true,
                  });
                  set({
                    isReadOnlyEditor: effectiveReadOnly,
                    connectionStatus: "connected",
                    errorMessage: STALE_REJECTED_WARNING,
                  });
                  return {
                    attachStatus,
                    document: attached.document,
                    boardId: attached.boardId,
                    fileWriteError: attached.fileWriteError,
                  };
                }

                // Only push back to Orca's document session on initial attach when initializing a
                // brand-new __new__ template file (and not read-only); opening an existing .canvas.json stays clean!
                if (isInitial && editorSync.isFromNewTemplate && !effectiveReadOnly) {
                  applySyncedDocument(attached.document, {
                    mirrorToEditor: true,
                    forceAuthoritative: true,
                  });
                } else {
                  applySyncedDocument(attached.document, {
                    mirrorToEditor: false,
                    syncEditorBaseline: true,
                    forceAuthoritative: isInitial || boardChanged || Boolean(options?.externalMerge),
                  });
                }
                set({
                  isReadOnlyEditor: effectiveReadOnly,
                  connectionStatus: "connected",
                  errorMessage:
                    attachStatus === "detached_conflict" ? DETACHED_CONFLICT_NOTICE : null,
                });
                return {
                  attachStatus,
                  document: attached.document,
                  boardId: attached.boardId,
                  fileWriteError: attached.fileWriteError,
                };
              };

              let externalReplaceInFlight = false;
              let queuedExternalDoc: CanvasDocument | null = null;
              let queuedBaseOverride: CanvasDocument | null = null;

              const processExternalReplace = async (
                incomingDoc: CanvasDocument,
                baseOverride: CanvasDocument | null,
              ): Promise<boolean> => {
                if (closed) return false;
                if (editorSync.decodeError) {
                  await attachEditorDoc(incomingDoc, false);
                  return false;
                }

                const capturedBase = baseOverride ?? lastEditorBaseline;
                const currentLiveDoc = get().document;
                const isDetachedActive = Boolean(
                  currentLiveDoc && !activeEditorFileBacked && currentLiveDoc.id.startsWith("detached_"),
                );
                const sameBoard = Boolean(
                  currentLiveDoc && (currentLiveDoc.id === incomingDoc.id || isDetachedActive),
                );
                const alignedIncoming =
                  sameBoard && incomingDoc.id !== currentLiveDoc!.id
                    ? { ...incomingDoc, id: currentLiveDoc!.id }
                    : incomingDoc;
                const firstBaseDoc =
                  sameBoard && capturedBase && capturedBase.id === currentLiveDoc!.id
                    ? capturedBase
                    : currentLiveDoc;
                const firstPayload =
                  sameBoard && firstBaseDoc
                    ? mergeDocuments3Way(firstBaseDoc, alignedIncoming, currentLiveDoc!)
                    : alignedIncoming;
                const firstBaseVersion = sameBoard
                  ? currentLiveDoc!.currentVersion
                  : alignedIncoming.currentVersion;

                const firstRes = await attachEditorDoc(firstPayload, false, firstBaseVersion, {
                  suppressStaleSideEffects: true,
                  externalMerge: true,
                });
                if (!firstRes || firstRes.cancelled || closed) return false;

                if (firstRes.attachStatus !== "stale_rejected") {
                  return !firstRes.fileWriteError;
                }

                // If the board head did not move and the backing file reported a hard write error
                // (e.g., deleted file or invalid JSON on disk), surface it cleanly instead of retrying.
                if (firstRes.fileWriteError && firstRes.document.currentVersion === firstBaseVersion) {
                  applySyncedDocument(firstRes.document, {
                    mirrorToEditor: false,
                    fileWriteError: firstRes.fileWriteError,
                    forceAuthoritative: true,
                  });
                  return false;
                }

                // Rebase once against the newly returned live document (bounded to 1 retry)
                const freshLiveDoc = firstRes.document;
                const rebaseBase =
                  capturedBase && capturedBase.id === freshLiveDoc.id
                    ? capturedBase
                    : freshLiveDoc;
                const rebasedExternal =
                  incomingDoc.id === freshLiveDoc.id
                    ? incomingDoc
                    : { ...incomingDoc, id: freshLiveDoc.id };
                const rebasedDoc = mergeDocuments3Way(rebaseBase, rebasedExternal, freshLiveDoc);
                const retryRes = await attachEditorDoc(
                  rebasedDoc,
                  false,
                  freshLiveDoc.currentVersion,
                  { suppressStaleSideEffects: false, externalMerge: true },
                );
                if (!retryRes || retryRes.cancelled || closed) return false;
                return retryRes.attachStatus !== "stale_rejected" && !retryRes.fileWriteError;
              };

              const drainExternalReplaceQueue = async () => {
                if (externalReplaceInFlight) return;
                externalReplaceInFlight = true;
                try {
                  while (!closed && queuedExternalDoc) {
                    const nextDoc = queuedExternalDoc;
                    queuedExternalDoc = null;
                    const baseForThisDoc = queuedBaseOverride;
                    try {
                      const accepted = await processExternalReplace(nextDoc, baseForThisDoc);
                      if (queuedExternalDoc && accepted) {
                        // A newer external disk snapshot arrived while this one was in flight:
                        // use the just-accepted external snapshot as its 3-way merge ancestor.
                        queuedBaseOverride = nextDoc;
                      }
                    } catch {
                      // Keep draining any newer queued external replacement
                    }
                  }
                } finally {
                  queuedBaseOverride = null;
                  externalReplaceInFlight = false;
                }
              };

              unsubExternal = editorSync.onExternalReplace((replacedDoc) => {
                if (closed) return;
                queuedExternalDoc = replacedDoc;
                void drainExternalReplaceQueue();
              });

              externalReplaceInFlight = true;
              try {
                await attachEditorDoc(editorSync.initialDocument, true);
              } finally {
                externalReplaceInFlight = false;
              }
              if (!closed && queuedExternalDoc) {
                void drainExternalReplaceQueue();
              }
            } else {
              const reqGen = boardTransitionGen;
              const reqBoardId = getActiveBoardId();
              const doc = await api.fetchCanvas(reqBoardId ?? undefined);
              if (!closed && boardTransitionGen === reqGen) {
                setActiveBoardId(doc.id);
                applySyncedDocument(doc, {
                  mirrorToEditor: false,
                });
                set({ connectionStatus: "connected", errorMessage: null });
              }
            }

            if (!closed && !editorSync?.decodeError) {
              void get().loadHistory({ limit: 80 });
              void get().refreshOrcaContext();
            }
          }

          if (orca?.plugin && !closed) {
            subs.push(
              orca.plugin.on("canvas:sync", (raw) => {
                const msg = raw as {
                  boardId?: string;
                  document?: CanvasDocument;
                  truncated?: boolean;
                  fileWriteError?: string | null;
                };
                const currentBoard = get().document?.id ?? getActiveBoardId();
                if (msg.boardId && currentBoard && msg.boardId !== currentBoard) return;
                const hasWriteError = Boolean(msg.fileWriteError);
                // When BoardManager backs this .canvas.json file on disk directly, keep the editor
                // baseline aligned without marking Orca's buffer dirty on every autosaved edit —
                // EXCEPT while fileWriteError is present!
                const shouldMirrorToEditor =
                  !isSidebar && !activeEditorFileBacked && !hasWriteError && !get().isReadOnlyEditor;
                const shouldSyncBaseline = !isSidebar && activeEditorFileBacked && !hasWriteError;
                if (msg.document) {
                  applySyncedDocument(msg.document, {
                    expectedBoardId: get().document?.id ?? msg.boardId ?? null,
                    fileWriteError: msg.fileWriteError,
                    mirrorToEditor: shouldMirrorToEditor,
                    syncEditorBaseline: shouldSyncBaseline,
                  });
                } else if (msg.truncated) {
                  if (msg.fileWriteError !== undefined) {
                    syncFileWriteErrorState(msg.fileWriteError);
                  }
                  const { reqBoardId, reqGen } = captureRequestContext(get);
                  void api.fetchCanvas(reqBoardId ?? undefined).then((doc) => {
                    if (!closed && !isStaleBoardRequest(get, reqBoardId, reqGen)) {
                      applySyncedDocument(doc, {
                        expectedBoardId: get().document?.id ?? null,
                        fileWriteError: msg.fileWriteError,
                        mirrorToEditor: shouldMirrorToEditor,
                        syncEditorBaseline: shouldSyncBaseline,
                      });
                    }
                  });
                } else if (msg.fileWriteError !== undefined) {
                  syncFileWriteErrorState(msg.fileWriteError);
                }
              }),
            );
            subs.push(
              orca.plugin.on("canvas:activity", (raw) => {
                const msg = raw as { boardId?: string; activity?: AgentActivityEvent };
                const currentBoard = getActiveBoardId();
                if (msg.boardId && currentBoard && msg.boardId !== currentBoard) return;
                if (msg.activity) handleActivity(msg.activity);
              }),
            );
            subs.push(
              orca.plugin.on("canvas:history", (raw) => {
                const msg = raw as {
                  boardId?: string;
                  latestVersion?: CanvasVersionSummary;
                  totalVersions?: number;
                };
                const currentBoard = getActiveBoardId();
                if (msg.boardId && currentBoard && msg.boardId !== currentBoard) return;
                if (msg.latestVersion && typeof msg.totalVersions === "number") {
                  handleHistoryUpdate(msg.latestVersion, msg.totalVersions);
                }
              }),
            );
            subs.push(
              orca.plugin.on("canvas:navigate", (raw) => {
                if (isSidebar) return;
                const msg = raw as { boardId?: string; target?: CanvasNavigateTarget };
                const currentBoard = getActiveBoardId();
                if (msg.boardId && currentBoard && msg.boardId !== currentBoard) return;
                if (msg.target) set({ pendingNavigation: msg.target });
              }),
            );
            subs.push(
              orca.plugin.on("canvas:selection", (raw) => {
                const msg = raw as { boardId?: string; selection?: CanvasSelectionState };
                if (!msg.selection || msg.selection.source === CLIENT_SOURCE_ID) return;
                const currentBoard = getActiveBoardId();
                if (isSidebar && msg.boardId && currentBoard && msg.boardId !== currentBoard) {
                  const targetBoardId = msg.boardId;
                  const nextSelection = msg.selection;
                  void loadSidebarBoard(targetBoardId).then(() => {
                    if (!closed && getActiveBoardId() === targetBoardId) {
                      applyRemoteSelection(nextSelection);
                    }
                  });
                  return;
                }
                applyRemoteSelection(msg.selection);
              }),
            );
            subs.push(
              orca.plugin.on("canvas:ui-action", (raw) => {
                const msg = raw as { boardId?: string; action?: CanvasUiAction };
                if (!msg.action) return;
                const currentBoard = getActiveBoardId();
                if (isSidebar && msg.boardId && currentBoard && msg.boardId !== currentBoard) {
                  const targetBoardId = msg.boardId;
                  const nextAction = msg.action;
                  void loadSidebarBoard(targetBoardId).then(() => {
                    if (!closed && getActiveBoardId() === targetBoardId) {
                      applyRemoteUiAction(nextAction);
                    }
                  });
                  return;
                }
                if (msg.boardId && currentBoard && msg.boardId !== currentBoard) return;
                applyRemoteUiAction(msg.action);
              }),
            );
            subs.push(
              orca.plugin.on("orca:summary", (raw) => {
                const nextSummary = raw as { activeBoardId?: string } | undefined;
                if (isSidebar && nextSummary?.activeBoardId && nextSummary.activeBoardId !== getActiveBoardId()) {
                  void loadSidebarBoard(nextSummary.activeBoardId);
                }
                void get().refreshOrcaContext();
              }),
            );
            const snapshotSub = subscribeOrcaSnapshotUpdated(({ boardId, nodeIds }) => {
              const currentBoard = get().document?.id ?? getActiveBoardId();
              if (boardId && currentBoard && boardId !== currentBoard) return;
              get().bumpSnapshotRefreshNonces(nodeIds);
            });
            if (snapshotSub) {
              subs.push(snapshotSub);
            }
          }
        } catch (err) {
          if (!closed) {
            set({
              connectionStatus: "disconnected",
              errorMessage: err instanceof Error ? err.message : "Failed to initialize Design Canvas",
            });
          }
        }
      })();

      return () => {
        closed = true;
        if (!isSidebar) {
          notifyOrcaEditorDetach(get().document?.id ?? getActiveBoardId(), api.FRAME_CLIENT_ID);
        }
        if (activityTimer) clearTimeout(activityTimer);
        if (presencePruneTimer) clearTimeout(presencePruneTimer);
        if (conflictRefreshTimer) clearTimeout(conflictRefreshTimer);
        if (selectionSyncTimer) clearTimeout(selectionSyncTimer);
        unsubExternal?.();
        for (const s of subs) {
          try {
            s.dispose();
          } catch {
            // Ignore
          }
        }
        activeEditorSync?.dispose();
        activeEditorSync = null;
        activeEditorFileBacked = false;
        lastEditorBaseline = null;
        lastFileWriteError = null;
      };
    }

    // ===== Mode 2: Orca Embedded Browser & Standalone Web (HTTP + WebSocket) =====
    let hadDisconnect = false;

    const loadInitial = () => {
      const reqGen = boardTransitionGen;
      const reqBoardId = getActiveBoardId();
      const capturedHistorySeq = historyRequestSeq;

      api
        .fetchCanvas(reqBoardId ?? undefined)
        .then((doc) => {
          if (closed || boardTransitionGen !== reqGen) return;
          const currentBoardId = get().activeBoardId ?? get().document?.id ?? getActiveBoardId();
          if (reqBoardId && currentBoardId && currentBoardId !== reqBoardId) return;
          if (!reqBoardId && currentBoardId && currentBoardId !== doc.id) return;
          setActiveBoardId(doc.id);
          applySyncedDocument(doc, {
            mirrorToEditor: false,
          });
        })
        .catch((err) => {
          if (!closed && boardTransitionGen === reqGen) {
            set({ errorMessage: err instanceof Error ? err.message : "Failed to load canvas" });
          }
        });

      api
        .fetchHistory({ limit: 80 }, reqBoardId ?? undefined)
        .then((hist) => {
          if (closed || isStaleBoardRequest(get, reqBoardId, reqGen)) return;
          set((state) => ({
            undoHistoryEntries: hist.entries,
            historyConflicts: hist.conflicts,
            historyTotal: hist.total,
            ...(capturedHistorySeq === historyRequestSeq &&
            isUnfilteredHistory(activeHistoryFilters) &&
            !state.historyEntityFilterId
              ? { historyEntries: hist.entries }
              : {}),
          }));
        })
        .catch(() => {});

      void get().refreshOrcaContext();
    };

    const openSocket = () => {
      if (closed) return;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (socket) {
        const prev = socket;
        socket = null;
        try {
          prev.onopen = null;
          prev.onmessage = null;
          prev.onclose = null;
          prev.onerror = null;
          prev.close();
        } catch {
          // Ignore
        }
      }
      set({ connectionStatus: "connecting" });
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const boardId = getActiveBoardId();
      const bridgeToken = getOrcaBridgeToken();
      const wsParams = new URLSearchParams();
      if (boardId) wsParams.set("board", boardId);
      if (bridgeToken) wsParams.set("token", bridgeToken);
      const qs = wsParams.toString();
      const wsUrl = `${proto}//${window.location.host}/ws${qs ? `?${qs}` : ""}`;
      const ws = new WebSocket(wsUrl);
      socket = ws;
      let reconnectAuthoritativePending = hadDisconnect;
      hadDisconnect = false;

      ws.onopen = () => {
        if (closed || socket !== ws) return;
        lastFileWriteError = null;
        set({ connectionStatus: "connected", errorMessage: null });
      };

      ws.onmessage = (event) => {
        if (closed || socket !== ws) return;
        try {
          const msg = JSON.parse(String(event.data)) as ServerWsMessage;
          if (msg.type === "canvas:sync") {
            const prevBoardId = get().activeBoardId ?? get().document?.id;
            const nextBoardId = msg.boardId ?? msg.document.id;
            const firstAuthoritativeBoard = Boolean(!prevBoardId && nextBoardId);
            const boardChanged = Boolean(prevBoardId && nextBoardId && prevBoardId !== nextBoardId);
            const forceAuthoritative = boardChanged || reconnectAuthoritativePending;
            reconnectAuthoritativePending = false;
            const hasWriteError = Boolean(msg.fileWriteError);
            if (boardChanged) {
              boardTransitionGen += 1;
              const nextGen = boardTransitionGen;
              setActiveBoardId(nextBoardId);
              set({ ...createBoardResetPatch(), activeBoardId: nextBoardId });
              applySyncedDocument(msg.document, {
                mirrorToEditor: false,
                fileWriteError: msg.fileWriteError,
                forceAuthoritative: true,
              });
              refreshUndoTimeline(nextBoardId, nextGen);
            } else if (firstAuthoritativeBoard && nextBoardId) {
              // Fence any slower in-flight initial unbound REST fetchCanvas() reply once WS assigns the first board.
              boardTransitionGen += 1;
              const nextGen = boardTransitionGen;
              setActiveBoardId(nextBoardId);
              applySyncedDocument(msg.document, {
                mirrorToEditor: false,
                syncEditorBaseline: activeEditorFileBacked && !hasWriteError,
                fileWriteError: msg.fileWriteError,
                forceAuthoritative,
              });
              refreshUndoTimeline(nextBoardId, nextGen);
            } else {
              if (!getActiveBoardId() && nextBoardId) {
                setActiveBoardId(nextBoardId);
              }
              applySyncedDocument(msg.document, {
                mirrorToEditor: false,
                syncEditorBaseline: activeEditorFileBacked && !hasWriteError,
                fileWriteError: msg.fileWriteError,
                forceAuthoritative,
              });
            }
          } else if (msg.type === "agent:activity") {
            const currentBoard = get().activeBoardId ?? getActiveBoardId();
            if (msg.boardId && currentBoard && msg.boardId !== currentBoard) return;
            handleActivity(msg.activity);
          } else if (msg.type === "history:updated") {
            const currentBoard = get().activeBoardId ?? getActiveBoardId();
            if (msg.boardId && currentBoard && msg.boardId !== currentBoard) return;
            handleHistoryUpdate(msg.latestVersion, msg.totalVersions);
          } else if (msg.type === "orca:theme") {
            applyCanvasTheme(msg.colorScheme, msg.themeMode);
          } else if (msg.type === "orca:context") {
            set({
              orcaContext: msg.context,
              boards: msg.context.boards,
            });
            applyCanvasTheme(msg.context.themeScheme, msg.context.themeMode);
          } else if (msg.type === "canvas:navigate") {
            const currentBoard = get().activeBoardId ?? getActiveBoardId();
            if (msg.boardId && currentBoard && msg.boardId !== currentBoard) return;
            set({ pendingNavigation: msg.target });
          } else if (msg.type === "canvas:selection") {
            const currentBoard = get().activeBoardId ?? getActiveBoardId();
            if (msg.boardId && currentBoard && msg.boardId !== currentBoard) return;
            applyRemoteSelection(msg.selection);
          } else if (msg.type === "canvas:ui-action") {
            const currentBoard = get().activeBoardId ?? getActiveBoardId();
            if (msg.boardId && currentBoard && msg.boardId !== currentBoard) return;
            applyRemoteUiAction(msg.action);
          }
        } catch {
          // Ignore malformed frame
        }
      };

      ws.onclose = () => {
        if (closed || socket !== ws) return;
        hadDisconnect = true;
        set({ connectionStatus: "disconnected" });
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(openSocket, 1500);
      };

      ws.onerror = () => {
        if (closed || socket !== ws) return;
        ws.close();
      };
    };

    activeReconnectTrigger = () => {
      if (closed) return;
      loadInitial();
      openSocket();
    };

    loadInitial();
    openSocket();

    return () => {
      closed = true;
      activeReconnectTrigger = null;
      lastFileWriteError = null;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (activityTimer) clearTimeout(activityTimer);
      if (presencePruneTimer) clearTimeout(presencePruneTimer);
      if (conflictRefreshTimer) clearTimeout(conflictRefreshTimer);
      if (selectionSyncTimer) clearTimeout(selectionSyncTimer);
      if (socket) {
        const closing = socket;
        socket = null;
        closing.onopen = null;
        closing.onmessage = null;
        closing.onclose = null;
        closing.onerror = null;
        closing.close();
      }
    };
  },

  setViewport: (next) =>
    set((state) => ({
      viewport: typeof next === "function" ? next(state.viewport) : next,
    })),

  setPerfMode: (mode) => {
    try {
      window.localStorage.setItem("design-canvas:perfMode", mode);
    } catch {
      // Ignore storage error
    }
    set({ perfMode: mode });
  },

  setLivePreviewCount: (count) => {
    if (get().livePreviewCount !== count) {
      set({ livePreviewCount: count });
    }
  },

  fitToContent: (containerWidth, containerHeight) => {
    const doc = get().document;
    if (!doc) return;
    const collapsedGroupIds = new Set(doc.groups.filter((g) => g.collapsed).map((g) => g.id));
    const projectedBounds = getProjectedNodeBounds(doc);
    const visibleNodes = doc.nodes
      .filter((n) => !n.groupId || !collapsedGroupIds.has(n.groupId))
      .map((n) => projectedBounds.get(n.id) ?? { x: n.x, y: n.y, width: n.width, height: n.height });
    const groupBoxes = doc.groups.map((g) => ({
      x: g.x,
      y: g.y,
      width: g.collapsed ? 320 : g.width,
      height: g.collapsed ? 140 : g.height,
    }));
    const targets = [...visibleNodes, ...groupBoxes];
    set({ viewport: computeFitViewport(targets, containerWidth, containerHeight) });
  },

  focusThread: (threadId, containerWidth, containerHeight) => {
    if (isOrcaSidebarMode()) {
      set({ activeThreadId: threadId });
      void api.navigateCanvasTarget({ kind: "thread", threadId });
      return;
    }
    const doc = get().document;
    if (!doc) return;
    const thread = doc.threads.find((t) => t.id === threadId);
    if (!thread) return;

    let worldX = 0;
    let worldY = 0;
    let nodeId: string | null = null;

    if (thread.anchor.kind === "canvas-point") {
      worldX = thread.anchor.x;
      worldY = thread.anchor.y;
    } else {
      const targetNodeId = thread.anchor.nodeId;
      const node = doc.nodes.find((n) => n.id === targetNodeId);
      if (!node) return;
      const expandGroupIds = new Set<string>();
      if (node.groupId) {
        const parentGroup = doc.groups.find((g) => g.id === node.groupId);
        if (parentGroup?.collapsed) {
          expandGroupIds.add(parentGroup.id);
          void get().persistGroupPatch(parentGroup.id, { collapsed: false });
        }
      }
      const projected = getProjectedNodeBounds(doc, expandGroupIds).get(node.id) ?? {
        x: node.x,
        y: node.y,
        width: node.width,
        height: node.height,
      };
      nodeId = node.id;
      worldX = projected.x + thread.anchor.nx * projected.width;
      worldY = projected.y + thread.anchor.ny * projected.height;
    }

    const targetZoom = Math.max(get().viewport.zoom, 0.9);
    const seekTimestamp =
      thread.anchor.kind === "node-point" && thread.anchor.timestamp !== undefined
        ? thread.anchor.timestamp
        : undefined;
    set((state) => ({
      viewport: centerOnWorldPoint(worldX, worldY, containerWidth, containerHeight, targetZoom),
      activeThreadId: threadId,
      selectedNodeId: nodeId,
      selectedNodeIds: nodeId ? [nodeId] : [],
      selectedGroupId: null,
      draftPin: null,
      showPins: true,
      ...(nodeId && seekTimestamp !== undefined
        ? {
            videoSeekRequest: {
              nodeId,
              timestamp: seekTimestamp,
              nonce: (state.videoSeekRequest?.nonce ?? 0) + 1,
            },
          }
        : {}),
    }));
  },

  panToNode: (nodeId, containerWidth, containerHeight) => {
    if (isOrcaSidebarMode()) {
      set({ selectedNodeId: nodeId, selectedNodeIds: [nodeId], selectedGroupId: null });
      void api.navigateCanvasTarget({ kind: "node", nodeId });
      return;
    }
    const doc = get().document;
    const node = doc?.nodes.find((n) => n.id === nodeId);
    if (!doc || !node) return;
    const expandGroupIds = new Set<string>();
    if (node.groupId) {
      const parentGroup = doc.groups.find((g) => g.id === node.groupId);
      if (parentGroup?.collapsed) {
        expandGroupIds.add(parentGroup.id);
        void get().persistGroupPatch(parentGroup.id, { collapsed: false });
      }
    }
    const projected = getProjectedNodeBounds(doc, expandGroupIds).get(node.id) ?? {
      x: node.x,
      y: node.y,
      width: node.width,
      height: node.height,
    };
    const targetZoom = Math.max(0.75, Math.min(1.1, get().viewport.zoom));
    set({
      viewport: centerOnWorldPoint(
        projected.x + projected.width / 2,
        projected.y + projected.height / 2,
        containerWidth,
        containerHeight,
        targetZoom,
      ),
      selectedNodeId: node.id,
      selectedNodeIds: [node.id],
      selectedGroupId: null,
    });
    scheduleSelectionBroadcast(get);
  },

  panToGroup: (groupId, containerWidth, containerHeight) => {
    if (isOrcaSidebarMode()) {
      set({ selectedGroupId: groupId, selectedNodeId: null, selectedNodeIds: [] });
      void api.navigateCanvasTarget({ kind: "group", groupId });
      return;
    }
    const group = get().document?.groups.find((g) => g.id === groupId);
    if (!group) return;
    const w = group.collapsed ? 320 : group.width;
    const h = group.collapsed ? 140 : group.height;
    set({
      viewport: computeFitViewport(
        [{ x: group.x, y: group.y, width: w, height: h }],
        containerWidth,
        containerHeight,
        120,
      ),
      selectedGroupId: group.id,
      selectedNodeId: null,
      selectedNodeIds: [],
    });
    scheduleSelectionBroadcast(get);
  },

  setTool: (tool) => {
    set((state) => ({
      tool,
      draftPin: null,
      croppingNodeId: tool === "select" ? state.croppingNodeId : null,
    }));
    if (isOrcaSidebarMode()) {
      void api.sendCanvasUiAction({ kind: "setTool", tool }).catch(() => {});
    }
  },

  selectNode: (nodeId, additive = false) => {
    if (!nodeId) {
      set({
        selectedNodeId: null,
        selectedNodeIds: [],
        selectedGroupId: null,
        croppingNodeId: null,
      });
      syncAutoFollow(get, [], null);
      scheduleSelectionBroadcast(get);
      return;
    }
    if (additive) {
      const prev = get().selectedNodeIds;
      const exists = prev.includes(nodeId);
      const next = exists ? prev.filter((id) => id !== nodeId) : [...prev, nodeId];
      set({
        selectedNodeIds: next,
        selectedNodeId: next.length === 1 ? next[0] : null,
        selectedGroupId: null,
        croppingNodeId: null,
      });
      syncAutoFollow(get, next, null);
    } else {
      set((state) => ({
        selectedNodeIds: [nodeId],
        selectedNodeId: nodeId,
        selectedGroupId: null,
        croppingNodeId: state.croppingNodeId === nodeId ? state.croppingNodeId : null,
      }));
      syncAutoFollow(get, [nodeId], null);
    }
    scheduleSelectionBroadcast(get);
  },

  setSelectedNodeIds: (nodeIds) => {
    const unique = Array.from(new Set(nodeIds));
    set({
      selectedNodeIds: unique,
      selectedNodeId: unique.length === 1 ? unique[0] : null,
      selectedGroupId: null,
      croppingNodeId: null,
    });
    syncAutoFollow(get, unique, null);
    scheduleSelectionBroadcast(get);
  },

  selectGroup: (groupId) => {
    set({
      selectedGroupId: groupId,
      selectedNodeId: null,
      selectedNodeIds: [],
      croppingNodeId: null,
    });
    syncAutoFollow(get, [], groupId);
    scheduleSelectionBroadcast(get);
  },

  clearSelection: () => {
    set({
      selectedNodeId: null,
      selectedNodeIds: [],
      selectedGroupId: null,
      croppingNodeId: null,
    });
    scheduleSelectionBroadcast(get);
  },

  setActiveThread: (threadId) => {
    set({ activeThreadId: threadId, draftPin: null });
    scheduleSelectionBroadcast(get);
  },
  setDraftPin: (draft) => set({ draftPin: draft, activeThreadId: null }),
  toggleShowPins: () => set((s) => ({ showPins: !s.showPins })),
  toggleInspector: () => set((s) => ({ inspectorOpen: !s.inspectorOpen })),
  setActivePanelTab: (tab) => {
    set({ activePanelTab: tab });
    if (tab === "history") {
      void get().loadHistory({ limit: 80, entityId: get().historyEntityFilterId ?? undefined });
    }
  },
  openPanelTab: (tab) => {
    set({ inspectorOpen: true, activePanelTab: tab });
    if (tab === "history") {
      void get().loadHistory({ limit: 80, entityId: get().historyEntityFilterId ?? undefined });
    }
    const mode = get().runtimeMode;
    if (mode === "orca-editor" || mode === "orca-browser") {
      void api.sendCanvasUiAction({ kind: "openPanelTab", tab }).catch(() => {});
    }
  },
  openEntityHistory: (entityId) => {
    set({ inspectorOpen: true, activePanelTab: "history", historyEntityFilterId: entityId });
    void get().loadHistory({ limit: 80, entityId: entityId ?? undefined });
    const mode = get().runtimeMode;
    if (mode === "orca-editor" || mode === "orca-browser") {
      void api
        .sendCanvasUiAction({ kind: "openPanelTab", tab: "history", entityFilterId: entityId })
        .catch(() => {});
    }
  },
  setHistoryEntityFilterId: (entityId) => {
    set({ historyEntityFilterId: entityId });
  },
  toggleFocusSpotlightDim: () => {
    const next = !get().focusSpotlightDim;
    set({ focusSpotlightDim: next });
    if (isOrcaSidebarMode()) {
      void api.sendCanvasUiAction({ kind: "setFocusView", focusSpotlightDim: next }).catch(() => {});
    } else {
      scheduleSelectionBroadcast(get);
    }
  },
  setFocusDimMode: (mode) => {
    set({ focusDimMode: mode });
    if (isOrcaSidebarMode()) {
      void api.sendCanvasUiAction({ kind: "setFocusView", focusDimMode: mode }).catch(() => {});
    } else {
      scheduleSelectionBroadcast(get);
    }
  },
  toggleAutoFollowFocus: () => {
    const next = !get().autoFollowFocus;
    set({ autoFollowFocus: next });
    if (isOrcaSidebarMode()) {
      void api.sendCanvasUiAction({ kind: "setFocusView", autoFollowFocus: next }).catch(() => {});
    } else {
      scheduleSelectionBroadcast(get);
    }
    if (next) {
      const { selectedNodeIds, selectedGroupId } = get();
      if (selectedNodeIds.length > 0 || selectedGroupId) {
        void get().setFocusItems({
          nodeIds: selectedNodeIds,
          groupIds: selectedGroupId ? [selectedGroupId] : [],
        });
      }
    }
  },
  setAgentModalOpen: (open) => set({ agentModalOpen: open }),
  setWebPreviewModalOpen: (open) => set({ webPreviewModalOpen: open }),
  setContextEditorNodeId: (nodeId) => {
    const target = nodeId ? ({ kind: "node", id: nodeId } as const) : null;
    set({ contextEditorTarget: target });
    if (target && isOrcaSidebarMode()) {
      void api.sendCanvasUiAction({ kind: "openContextEditor", target }).catch(() => {});
    }
  },
  setContextEditorTarget: (target) => {
    set({ contextEditorTarget: target });
    if (target && isOrcaSidebarMode()) {
      void api.sendCanvasUiAction({ kind: "openContextEditor", target }).catch(() => {});
    }
  },
  setCroppingNodeId: (nodeId) => {
    set((state) => ({
      croppingNodeId: nodeId,
      ...(nodeId
        ? {
            tool: "select" as const,
            selectedNodeId: nodeId,
            selectedNodeIds: [nodeId],
            selectedGroupId: null,
            activeThreadId: null,
            draftPin: null,
          }
        : { tool: state.tool }),
    }));
    if (isOrcaSidebarMode()) {
      void api.sendCanvasUiAction({ kind: "setCroppingNodeId", nodeId }).catch(() => {});
    } else {
      scheduleSelectionBroadcast(get);
    }
  },
  requestVideoSeek: (nodeId, timestamp) =>
    set((state) => ({
      videoSeekRequest: {
        nodeId,
        timestamp,
        nonce: (state.videoSeekRequest?.nonce ?? 0) + 1,
      },
    })),
  clearError: () => set({ errorMessage: null }),

  renameBoard: async (name, expectedVersion) => {
    if (!guardWritable()) return false;
    const trimmed = name.trim();
    if (!trimmed) return false;
    const { reqBoardId, reqGen } = captureRequestContext(get);
    try {
      const doc = await api.renameCanvas(trimmed, reqBoardId ?? undefined, expectedVersion);
      if (isStaleBoardRequest(get, reqBoardId, reqGen)) return false;
      set((state) =>
        isStaleSameBoardDocument(state.document, doc) ? state : { document: doc },
      );
      return true;
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to rename board" });
      }
      return false;
    }
  },

  uploadMedia: async (file, worldPos) => {
    if (!guardWritable()) return null;
    const { reqBoardId, reqGen } = captureRequestContext(get);
    try {
      const node = await api.uploadMediaFile({
        file,
        x: worldPos?.x,
        y: worldPos?.y,
        boardId: reqBoardId ?? undefined,
      });
      if (isStaleBoardRequest(get, reqBoardId, reqGen)) return null;
      set((state) => {
        if (!state.document) {
          return { selectedNodeId: node.id, selectedNodeIds: [node.id], selectedGroupId: null, tool: "select" };
        }
        const exists = state.document.nodes.some((n) => n.id === node.id);
        return {
          document: exists
            ? state.document
            : { ...state.document, nodes: [...state.document.nodes, node] },
          selectedNodeId: node.id,
          selectedNodeIds: [node.id],
          selectedGroupId: null,
          tool: "select",
        };
      });
      return node;
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to upload media" });
      }
      return null;
    }
  },

  uploadImage: async (file, worldPos) => get().uploadMedia(file, worldPos),

  addNote: async (worldPos, color = "amber") => {
    if (!guardWritable()) return null;
    const { reqBoardId, reqGen } = captureRequestContext(get);
    try {
      const node = await api.createNoteNode(
        {
          title: "Design Note",
          content: "",
          color,
          x: Math.round(worldPos.x),
          y: Math.round(worldPos.y),
        },
        reqBoardId ?? undefined,
      );
      if (isStaleBoardRequest(get, reqBoardId, reqGen)) return null;
      set((state) => {
        if (!state.document) {
          return { selectedNodeId: node.id, selectedNodeIds: [node.id], selectedGroupId: null, tool: "select" };
        }
        const exists = state.document.nodes.some((n) => n.id === node.id);
        return {
          document: exists
            ? state.document
            : { ...state.document, nodes: [...state.document.nodes, node] },
          selectedNodeId: node.id,
          selectedNodeIds: [node.id],
          selectedGroupId: null,
          tool: "select",
        };
      });
      return node;
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to add note" });
      }
      return null;
    }
  },

  addWebPreview: async (params) => {
    if (!guardWritable()) return null;
    const { reqBoardId, reqGen } = captureRequestContext(get);
    try {
      const node = await api.createWebPreviewNode(params, reqBoardId ?? undefined);
      if (isStaleBoardRequest(get, reqBoardId, reqGen)) return null;
      set((state) => {
        if (!state.document) {
          return {
            selectedNodeId: node.id,
            selectedNodeIds: [node.id],
            selectedGroupId: null,
            tool: "select",
            webPreviewModalOpen: false,
          };
        }
        const exists = state.document.nodes.some((n) => n.id === node.id);
        return {
          document: exists
            ? state.document
            : { ...state.document, nodes: [...state.document.nodes, node] },
          selectedNodeId: node.id,
          selectedNodeIds: [node.id],
          selectedGroupId: null,
          tool: "select",
          webPreviewModalOpen: false,
        };
      });
      return node;
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to add website preview" });
      }
      return null;
    }
  },

  updateNodeLocal: (nodeId, patch) => {
    if (get().isReadOnlyEditor) return;
    set((state) => {
      if (!state.document) return state;
      return {
        document: {
          ...state.document,
          nodes: state.document.nodes.map((node) =>
            node.id === nodeId ? ({ ...node, ...patch } as CanvasNode) : node,
          ),
        },
      };
    });
  },

  moveNodesLocal: (moves) => {
    if (get().isReadOnlyEditor || moves.length === 0) return;
    const byId = new Map(moves.map((m) => [m.id, m]));
    set((state) => {
      if (!state.document) return state;
      return {
        document: {
          ...state.document,
          nodes: state.document.nodes.map((node) => {
            const m = byId.get(node.id);
            return m ? ({ ...node, x: m.x, y: m.y } as CanvasNode) : node;
          }),
        },
      };
    });
  },

  persistBatchMoveNodes: async (moves) => {
    if (!guardWritable()) return;
    if (moves.length === 0) return;
    const { reqBoardId, reqGen } = captureRequestContext(get);
    try {
      await api.batchMoveNodes(moves, reqBoardId ?? undefined);
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to move items" });
      }
    }
  },

  persistNodePatch: async (nodeId, patch) => {
    if (!guardWritable()) return false;
    const { reqBoardId, reqGen } = captureRequestContext(get);
    const entityKey = `node:${nodeId}`;
    const reqSeq = ++localMutationSeq;
    entityWriteSeq.set(entityKey, reqSeq);
    const beforeTuple = getDocOrderTuple(get().document);
    const startSyncSeq = authoritativeSyncSeq;
    try {
      const updated = await api.patchNode(nodeId, patch, reqBoardId ?? undefined);
      if (isStaleBoardRequest(get, reqBoardId, reqGen)) return false;
      set((state) => {
        if (!state.document) return state;
        if (entityWriteSeq.get(entityKey) !== reqSeq) return state;
        if (
          authoritativeSyncSeq > startSyncSeq &&
          compareDocOrderTuple(getDocOrderTuple(state.document), beforeTuple) > 0
        ) {
          return state;
        }
        return {
          document: {
            ...state.document,
            nodes: state.document.nodes.map((n) => (n.id === nodeId ? updated : n)),
          },
        };
      });
      return true;
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to update item" });
      }
      return false;
    }
  },

  deleteNode: async (nodeId) => {
    if (!guardWritable()) return;
    const { reqBoardId, reqGen } = captureRequestContext(get);
    try {
      await api.removeNode(nodeId, reqBoardId ?? undefined);
      if (isStaleBoardRequest(get, reqBoardId, reqGen)) return;
      set((state) => {
        if (!state.document) return state;
        const nextSelected = state.selectedNodeIds.filter((id) => id !== nodeId);
        return {
          document: {
            ...state.document,
            nodes: state.document.nodes.filter((n) => n.id !== nodeId),
            threads: state.document.threads.filter(
              (t) => !(t.anchor.kind === "node-point" && t.anchor.nodeId === nodeId),
            ),
            focus: {
              ...state.document.focus,
              nodeIds: state.document.focus.nodeIds.filter((id) => id !== nodeId),
            },
            focusSessions: (state.document.focusSessions ?? []).map((s) => ({
              ...s,
              nodeIds: s.nodeIds.filter((id) => id !== nodeId),
            })),
          },
          selectedNodeIds: nextSelected,
          selectedNodeId: nextSelected.length === 1 ? nextSelected[0] : null,
        };
      });
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to delete item" });
      }
    }
  },

  deleteSelectedNodes: async () => {
    if (!guardWritable()) return;
    const { reqBoardId, reqGen } = captureRequestContext(get);
    const ids = [...get().selectedNodeIds];
    for (const id of ids) {
      if (isStaleBoardRequest(get, reqBoardId, reqGen)) return;
      await get().deleteNode(id);
    }
  },

  createGroupFromSelection: async (title, color = "indigo") => {
    if (!guardWritable()) return null;
    const ids = get().selectedNodeIds;
    if (ids.length === 0) return null;
    const { reqBoardId, reqGen } = captureRequestContext(get);
    try {
      const count = (get().document?.groups.length ?? 0) + 1;
      const group = await api.createGroup(
        {
          title: title?.trim() || `Group ${count}`,
          color,
          nodeIds: ids,
        },
        reqBoardId ?? undefined,
      );
      if (isStaleBoardRequest(get, reqBoardId, reqGen)) return null;
      set({
        selectedGroupId: group.id,
        selectedNodeId: null,
        selectedNodeIds: [],
      });
      return group;
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to create group" });
      }
      return null;
    }
  },

  createEmptyGroup: async (worldPos, title) => {
    if (!guardWritable()) return null;
    const { reqBoardId, reqGen } = captureRequestContext(get);
    try {
      const count = (get().document?.groups.length ?? 0) + 1;
      const group = await api.createGroup(
        {
          title: title?.trim() || `Group ${count}`,
          x: Math.round(worldPos.x - 280),
          y: Math.round(worldPos.y - 210),
          width: 560,
          height: 420,
        },
        reqBoardId ?? undefined,
      );
      if (isStaleBoardRequest(get, reqBoardId, reqGen)) return null;
      set({
        selectedGroupId: group.id,
        selectedNodeId: null,
        selectedNodeIds: [],
      });
      return group;
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to create group" });
      }
      return null;
    }
  },

  updateGroupLocal: (groupId, patch) => {
    if (get().isReadOnlyEditor) return;
    set((state) => {
      if (!state.document) return state;
      return {
        document: {
          ...state.document,
          groups: state.document.groups.map((g) => (g.id === groupId ? { ...g, ...patch } : g)),
        },
      };
    });
  },

  moveGroupAndMembersLocal: (groupId, nextX, nextY, dx, dy) => {
    if (get().isReadOnlyEditor) return;
    set((state) => {
      if (!state.document) return state;
      return {
        document: {
          ...state.document,
          groups: state.document.groups.map((g) =>
            g.id === groupId ? { ...g, x: Math.round(nextX), y: Math.round(nextY) } : g,
          ),
          nodes: state.document.nodes.map((n) =>
            n.groupId === groupId
              ? ({ ...n, x: Math.round(n.x + dx), y: Math.round(n.y + dy) } as CanvasNode)
              : n,
          ),
        },
      };
    });
  },

  persistGroupPatch: async (groupId, patch) => {
    if (!guardWritable()) return false;
    const { reqBoardId, reqGen } = captureRequestContext(get);
    const entityKey = `group:${groupId}`;
    const reqSeq = ++localMutationSeq;
    entityWriteSeq.set(entityKey, reqSeq);
    const beforeTuple = getDocOrderTuple(get().document);
    const startSyncSeq = authoritativeSyncSeq;
    try {
      const updated = await api.patchGroup(groupId, patch, reqBoardId ?? undefined);
      if (isStaleBoardRequest(get, reqBoardId, reqGen)) return false;
      set((state) => {
        if (!state.document) return state;
        if (entityWriteSeq.get(entityKey) !== reqSeq) return state;
        if (
          authoritativeSyncSeq > startSyncSeq &&
          compareDocOrderTuple(getDocOrderTuple(state.document), beforeTuple) > 0
        ) {
          return state;
        }
        return {
          document: {
            ...state.document,
            groups: state.document.groups.map((g) => (g.id === groupId ? updated : g)),
          },
        };
      });
      return true;
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to update group" });
      }
      return false;
    }
  },

  toggleGroupCollapse: async (groupId) => {
    if (!guardWritable()) return;
    const group = get().document?.groups.find((g) => g.id === groupId);
    if (!group) return;
    const nextCollapsed = !group.collapsed;
    get().updateGroupLocal(groupId, { collapsed: nextCollapsed });
    await get().persistGroupPatch(groupId, { collapsed: nextCollapsed });
  },

  deleteGroup: async (groupId, deleteMembers = false) => {
    if (!guardWritable()) return;
    const { reqBoardId, reqGen } = captureRequestContext(get);
    try {
      await api.removeGroup(groupId, deleteMembers, reqBoardId ?? undefined);
      if (isStaleBoardRequest(get, reqBoardId, reqGen)) return;
      set((state) => ({
        selectedGroupId: state.selectedGroupId === groupId ? null : state.selectedGroupId,
      }));
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to ungroup" });
      }
    }
  },

  // ==================== Named Focus Sessions ====================

  selectActiveFocusSession: async (sessionId) => {
    if (!guardWritable()) return;
    const { reqBoardId, reqGen } = captureRequestContext(get);
    try {
      await api.updateFocusSession(sessionId, { setActive: true }, reqBoardId ?? undefined);
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to switch focus session" });
      }
    }
  },

  createFocusSession: async (input) => {
    if (!guardWritable()) return null;
    const { reqBoardId, reqGen } = captureRequestContext(get);
    try {
      const created = await api.createFocusSession(input, reqBoardId ?? undefined);
      if (isStaleBoardRequest(get, reqBoardId, reqGen)) return null;
      return created;
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to create focus session" });
      }
      return null;
    }
  },

  updateFocusSession: async (ref, patch) => {
    if (!guardWritable()) return null;
    const { reqBoardId, reqGen } = captureRequestContext(get);
    try {
      const updated = await api.updateFocusSession(ref, patch, reqBoardId ?? undefined);
      if (isStaleBoardRequest(get, reqBoardId, reqGen)) return null;
      return updated;
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to update focus session" });
      }
      return null;
    }
  },

  toggleFocusSessionItems: async (ref, input) => {
    if (!guardWritable()) return null;
    const { reqBoardId, reqGen } = captureRequestContext(get);
    try {
      const updated = await api.toggleFocusSessionItems(ref, input, reqBoardId ?? undefined);
      if (isStaleBoardRequest(get, reqBoardId, reqGen)) return null;
      return updated;
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to update focus items" });
      }
      return null;
    }
  },

  deleteFocusSession: async (ref) => {
    if (!guardWritable()) return;
    const { reqBoardId, reqGen } = captureRequestContext(get);
    try {
      await api.deleteFocusSession(ref, reqBoardId ?? undefined);
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to delete focus session" });
      }
    }
  },

  setFocusItems: async (input) => {
    if (!guardWritable()) return;
    const { reqBoardId, reqGen } = captureRequestContext(get);
    try {
      const active = getActiveSessionFromDoc(get().document);
      if (active) {
        await api.updateFocusSession(active.id, input, reqBoardId ?? undefined);
      } else {
        const focus = await api.setFocus(input, reqBoardId ?? undefined);
        if (isStaleBoardRequest(get, reqBoardId, reqGen)) return;
        set((state) => (state.document ? { document: { ...state.document, focus } } : state));
      }
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to update focus" });
      }
    }
  },

  toggleFocusItems: async (input) => {
    if (!guardWritable()) return;
    const { reqBoardId, reqGen } = captureRequestContext(get);
    try {
      const active = getActiveSessionFromDoc(get().document);
      if (active) {
        await api.toggleFocusSessionItems(active.id, input, reqBoardId ?? undefined);
      } else {
        const focus = await api.toggleFocus(input, reqBoardId ?? undefined);
        if (isStaleBoardRequest(get, reqBoardId, reqGen)) return;
        set((state) => (state.document ? { document: { ...state.document, focus } } : state));
      }
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to toggle focus" });
      }
    }
  },

  focusCurrentSelection: async (additive = false) => {
    const { selectedNodeIds, selectedGroupId } = get();
    if (selectedNodeIds.length === 0 && !selectedGroupId) return;
    const groupIds = selectedGroupId ? [selectedGroupId] : [];
    if (additive) {
      await get().toggleFocusItems({ nodeIds: selectedNodeIds, groupIds, mode: "toggle" });
    } else {
      const active = getActiveSessionFromDoc(get().document);
      const currentFocus = active ?? get().document?.focus;
      const sameNodes =
        currentFocus &&
        currentFocus.nodeIds.length === selectedNodeIds.length &&
        selectedNodeIds.every((id) => currentFocus.nodeIds.includes(id));
      const sameGroups =
        currentFocus &&
        currentFocus.groupIds.length === groupIds.length &&
        groupIds.every((id) => currentFocus.groupIds.includes(id));
      if (sameNodes && sameGroups) {
        await get().clearFocus();
      } else {
        await get().setFocusItems({ nodeIds: selectedNodeIds, groupIds });
      }
    }
  },

  updateFocusNote: async (note) => {
    if (!guardWritable()) return;
    const { reqBoardId, reqGen } = captureRequestContext(get);
    try {
      const active = getActiveSessionFromDoc(get().document);
      if (active) {
        await api.updateFocusSession(active.id, { note }, reqBoardId ?? undefined);
      } else {
        const focus = await api.setFocus({ note }, reqBoardId ?? undefined);
        if (isStaleBoardRequest(get, reqBoardId, reqGen)) return;
        set((state) => (state.document ? { document: { ...state.document, focus } } : state));
      }
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to save focus cue" });
      }
    }
  },

  clearFocus: async () => {
    if (!guardWritable()) return;
    const { reqBoardId, reqGen } = captureRequestContext(get);
    try {
      const active = getActiveSessionFromDoc(get().document);
      if (active) {
        await api.updateFocusSession(
          active.id,
          { nodeIds: [], groupIds: [], note: "" },
          reqBoardId ?? undefined,
        );
        if (isStaleBoardRequest(get, reqBoardId, reqGen)) return;
        set({ focusSpotlightDim: false });
      } else {
        const focus = await api.clearFocus(undefined, reqBoardId ?? undefined);
        if (isStaleBoardRequest(get, reqBoardId, reqGen)) return;
        set((state) =>
          state.document
            ? { document: { ...state.document, focus }, focusSpotlightDim: false }
            : { focusSpotlightDim: false },
        );
      }
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to clear focus" });
      }
    }
  },

  // ==================== Comments ====================

  submitDraftPin: async (body) => {
    if (!guardWritable()) return null;
    const draft = get().draftPin;
    if (!draft || !body.trim()) return null;
    const { reqBoardId, reqGen } = captureRequestContext(get);
    try {
      const thread = await api.createThread(
        {
          anchor: draft.anchor,
          body: body.trim(),
        },
        reqBoardId ?? undefined,
      );
      if (isStaleBoardRequest(get, reqBoardId, reqGen)) return null;
      set((state) => {
        if (!state.document) return { draftPin: null, activeThreadId: thread.id };
        const exists = state.document.threads.some((t) => t.id === thread.id);
        return {
          document: exists
            ? state.document
            : { ...state.document, threads: [...state.document.threads, thread] },
          draftPin: null,
          activeThreadId: thread.id,
        };
      });
      return thread;
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to add comment" });
      }
      return null;
    }
  },

  replyThread: async (threadId, body) => {
    if (!guardWritable()) return false;
    if (!body.trim()) return false;
    const { reqBoardId, reqGen } = captureRequestContext(get);
    const entityKey = `thread:${threadId}`;
    const reqSeq = ++localMutationSeq;
    entityWriteSeq.set(entityKey, reqSeq);
    const beforeTuple = getDocOrderTuple(get().document);
    const startSyncSeq = authoritativeSyncSeq;
    try {
      const updated = await api.replyToThread(threadId, body.trim(), reqBoardId ?? undefined);
      if (isStaleBoardRequest(get, reqBoardId, reqGen)) return false;
      set((state) => {
        if (!state.document) return state;
        if (entityWriteSeq.get(entityKey) !== reqSeq) return state;
        if (
          authoritativeSyncSeq > startSyncSeq &&
          compareDocOrderTuple(getDocOrderTuple(state.document), beforeTuple) > 0
        ) {
          return state;
        }
        return {
          document: {
            ...state.document,
            threads: state.document.threads.map((t) => (t.id === threadId ? updated : t)),
          },
        };
      });
      return true;
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to post reply" });
      }
      return false;
    }
  },

  setThreadStatus: async (threadId, status) => {
    if (!guardWritable()) return;
    const { reqBoardId, reqGen } = captureRequestContext(get);
    const entityKey = `thread:${threadId}`;
    const reqSeq = ++localMutationSeq;
    entityWriteSeq.set(entityKey, reqSeq);
    const beforeTuple = getDocOrderTuple(get().document);
    const startSyncSeq = authoritativeSyncSeq;
    try {
      const updated = await api.patchThread(threadId, { status }, reqBoardId ?? undefined);
      if (isStaleBoardRequest(get, reqBoardId, reqGen)) return;
      set((state) => {
        if (!state.document) return state;
        if (entityWriteSeq.get(entityKey) !== reqSeq) return state;
        if (
          authoritativeSyncSeq > startSyncSeq &&
          compareDocOrderTuple(getDocOrderTuple(state.document), beforeTuple) > 0
        ) {
          return state;
        }
        return {
          document: {
            ...state.document,
            threads: state.document.threads.map((t) => (t.id === threadId ? updated : t)),
          },
        };
      });
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to update comment" });
      }
    }
  },

  deleteThread: async (threadId) => {
    if (!guardWritable()) return;
    const { reqBoardId, reqGen } = captureRequestContext(get);
    try {
      await api.removeThread(threadId, reqBoardId ?? undefined);
      if (isStaleBoardRequest(get, reqBoardId, reqGen)) return;
      set((state) => {
        if (!state.document) return state;
        return {
          document: {
            ...state.document,
            threads: state.document.threads.filter((t) => t.id !== threadId),
          },
          activeThreadId: state.activeThreadId === threadId ? null : state.activeThreadId,
        };
      });
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to delete comment" });
      }
    }
  },

  // ==================== Version History & Revert ====================

  loadHistory: async (filters) => {
    const { reqBoardId, reqGen } = captureRequestContext(get);
    const reqSeq = ++historyRequestSeq;
    activeHistoryFilters = filters
      ? {
          actor: filters.actor,
          role: filters.role,
          focusSessionId: filters.focusSessionId,
          entityId: filters.entityId,
          checkpointsOnly: filters.checkpointsOnly,
        }
      : null;
    set({ historyLoading: true });
    try {
      const res = await api.fetchHistory({ limit: 80, ...filters }, reqBoardId ?? undefined);
      if (reqSeq !== historyRequestSeq || isStaleBoardRequest(get, reqBoardId, reqGen)) return;
      const unfiltered = isUnfilteredHistory(filters);
      set({
        historyEntries: res.entries,
        ...(unfiltered ? { undoHistoryEntries: res.entries } : {}),
        historyConflicts: res.conflicts,
        historyTotal: res.total,
        historyLoading: false,
      });
    } catch (err) {
      if (reqSeq === historyRequestSeq && !isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({
          historyLoading: false,
          errorMessage: err instanceof Error ? err.message : "Failed to load version history",
        });
      }
    }
  },

  loadVersionDetail: async (version) => {
    const { reqBoardId, reqGen } = captureRequestContext(get);
    const cached = get().versionDetailsByNumber[version];
    if (cached) return cached;
    try {
      const detail = await api.fetchVersionDetail(version, false, reqBoardId ?? undefined);
      if (isStaleBoardRequest(get, reqBoardId, reqGen)) return null;
      set((state) => ({
        versionDetailsByNumber: {
          ...state.versionDetailsByNumber,
          [version]: detail,
        },
      }));
      return detail;
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : `Failed to load v${version} details` });
      }
      return null;
    }
  },

  createCheckpoint: async (label, note) => {
    if (!guardWritable()) return null;
    const trimmed = label.trim();
    if (!trimmed) return null;
    const { reqBoardId, reqGen } = captureRequestContext(get);
    try {
      const cp = await api.createCheckpoint({ label: trimmed, note }, reqBoardId ?? undefined);
      if (isStaleBoardRequest(get, reqBoardId, reqGen)) return null;
      return cp;
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to create checkpoint" });
      }
      return null;
    }
  },

  revertToVersion: async (version, includeFocus = false) => {
    if (!guardWritable()) return false;
    const { reqBoardId, reqGen } = captureRequestContext(get);
    try {
      const res = await api.revertVersion(
        version,
        {
          mode: "full",
          includeFocus,
          idempotencyKey: makeRevertIdempotencyKey("revert", version),
        },
        reqBoardId ?? undefined,
      );
      if (isStaleBoardRequest(get, reqBoardId, reqGen)) return false;
      set((state) =>
        isStaleSameBoardDocument(state.document, res.document)
          ? state
          : { document: res.document },
      );
      void get().loadHistory({
        limit: 80,
        ...(activeHistoryFilters ?? {}),
        entityId: get().historyEntityFilterId ?? activeHistoryFilters?.entityId,
      });
      if (!isUnfilteredHistory(activeHistoryFilters) || get().historyEntityFilterId) {
        void api
          .fetchHistory({ limit: 80 }, reqBoardId ?? undefined)
          .then((hist) => {
            if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
              set({
                undoHistoryEntries: hist.entries,
                historyConflicts: hist.conflicts,
                historyTotal: hist.total,
              });
            }
          })
          .catch(() => {});
      }
      return true;
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : `Failed to restore v${version}` });
      }
      return false;
    }
  },

  revertChange: async (version, options) => {
    if (!guardWritable()) return false;
    const { reqBoardId, reqGen } = captureRequestContext(get);
    try {
      const res = await api.revertVersion(
        version,
        {
          mode: "surgical",
          entityKind: options?.entityKind,
          entityId: options?.entityId,
          restoreMode: options?.restoreMode ?? "undo-change",
          idempotencyKey: makeRevertIdempotencyKey("revert", version),
        },
        reqBoardId ?? undefined,
      );
      if (isStaleBoardRequest(get, reqBoardId, reqGen)) return false;
      const conflictWarning = formatRevertConflictWarning(res);
      set((state) => ({
        ...(isStaleSameBoardDocument(state.document, res.document)
          ? {}
          : { document: res.document }),
        ...(conflictWarning ? { errorMessage: conflictWarning } : {}),
      }));
      void get().loadHistory({
        limit: 80,
        ...(activeHistoryFilters ?? {}),
        entityId: get().historyEntityFilterId ?? activeHistoryFilters?.entityId,
      });
      if (!isUnfilteredHistory(activeHistoryFilters) || get().historyEntityFilterId) {
        void api
          .fetchHistory({ limit: 80 }, reqBoardId ?? undefined)
          .then((hist) => {
            if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
              set({
                undoHistoryEntries: hist.entries,
                historyConflicts: hist.conflicts,
                historyTotal: hist.total,
              });
            }
          })
          .catch(() => {});
      }
      return true;
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : `Failed to revert v${version}` });
      }
      return false;
    }
  },

  undoLastVersion: async () => {
    if (!guardWritable()) return false;
    if (get().undoRedoInFlight) return false;
    const { reqBoardId, reqGen } = captureRequestContext(get);
    set({ undoRedoInFlight: true });
    try {
      // Strictly select from canonical unfiltered undoHistoryEntries (never filtered historyEntries)
      let entries = get().undoHistoryEntries;
      if (entries.length === 0) {
        const hist = await api.fetchHistory({ limit: 80 }, reqBoardId ?? undefined);
        if (isStaleBoardRequest(get, reqBoardId, reqGen)) return false;
        set({
          undoHistoryEntries: hist.entries,
          historyConflicts: hist.conflicts,
          historyTotal: hist.total,
        });
        entries = hist.entries;
      }
      const undoneSet = new Set(get().undoneSourceVersions);
      // Walk backward through YOUR (human) non-revert edits so repeated Cmd+Z steps backward
      // cleanly without ping-ponging or silently undoing an AI agent's concurrent edit.
      const target = entries.find(
        (e) =>
          e.actor.role === "human" &&
          e.action !== "canvas:init" &&
          e.action !== "checkpoint:created" &&
          e.action !== "change:reverted" &&
          e.action !== "version:reverted" &&
          e.changeCount > 0 &&
          !undoneSet.has(e.version),
      );
      if (!target) return false;

      const currentDoc = get().document;
      const expectedHeadVersion =
        currentDoc && Number.isInteger(currentDoc.currentVersion) && currentDoc.currentVersion >= 1
          ? currentDoc.currentVersion
          : undefined;

      const res = await api.revertVersion(
        target.version,
        {
          mode: "surgical",
          restoreMode: "undo-change",
          ...(expectedHeadVersion !== undefined ? { expectedHeadVersion } : {}),
          idempotencyKey: makeRevertIdempotencyKey("undo", target.version),
        },
        reqBoardId ?? undefined,
      );
      if (isStaleBoardRequest(get, reqBoardId, reqGen)) return false;

      const conflictWarning = formatRevertConflictWarning(res);
      set((state) => ({
        ...(isStaleSameBoardDocument(state.document, res.document)
          ? {}
          : { document: res.document }),
        undoneSourceVersions: [...state.undoneSourceVersions, target.version],
        redoStack: [
          ...state.redoStack,
          { sourceVersion: target.version, revertVersion: res.version.version },
        ],
        ...(conflictWarning ? { errorMessage: conflictWarning } : {}),
      }));

      void get().loadHistory({
        limit: 80,
        ...(activeHistoryFilters ?? {}),
        entityId: get().historyEntityFilterId ?? activeHistoryFilters?.entityId,
      });
      if (!isUnfilteredHistory(activeHistoryFilters) || get().historyEntityFilterId) {
        void api
          .fetchHistory({ limit: 80 }, reqBoardId ?? undefined)
          .then((hist) => {
            if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
              set({
                undoHistoryEntries: hist.entries,
                historyConflicts: hist.conflicts,
                historyTotal: hist.total,
              });
            }
          })
          .catch(() => {});
      }
      return true;
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to undo change" });
      }
      return false;
    } finally {
      set({ undoRedoInFlight: false });
    }
  },

  redoLastVersion: async () => {
    if (!guardWritable()) return false;
    if (get().undoRedoInFlight) return false;
    const stack = get().redoStack;
    if (stack.length === 0) return false;
    const item = stack[stack.length - 1];
    const { reqBoardId, reqGen } = captureRequestContext(get);
    set({ undoRedoInFlight: true });
    try {
      const currentDoc = get().document;
      const expectedHeadVersion =
        currentDoc && Number.isInteger(currentDoc.currentVersion) && currentDoc.currentVersion >= 1
          ? currentDoc.currentVersion
          : undefined;

      const res = await api.revertVersion(
        item.revertVersion,
        {
          mode: "surgical",
          restoreMode: "undo-change",
          ...(expectedHeadVersion !== undefined ? { expectedHeadVersion } : {}),
          idempotencyKey: makeRevertIdempotencyKey("redo", item.revertVersion),
        },
        reqBoardId ?? undefined,
      );
      if (isStaleBoardRequest(get, reqBoardId, reqGen)) return false;

      const conflictWarning = formatRevertConflictWarning(res);
      set((state) => ({
        ...(isStaleSameBoardDocument(state.document, res.document)
          ? {}
          : { document: res.document }),
        redoStack: state.redoStack.slice(0, -1),
        undoneSourceVersions: state.undoneSourceVersions.filter((v) => v !== item.sourceVersion),
        ...(conflictWarning ? { errorMessage: conflictWarning } : {}),
      }));

      void get().loadHistory({
        limit: 80,
        ...(activeHistoryFilters ?? {}),
        entityId: get().historyEntityFilterId ?? activeHistoryFilters?.entityId,
      });
      if (!isUnfilteredHistory(activeHistoryFilters) || get().historyEntityFilterId) {
        void api
          .fetchHistory({ limit: 80 }, reqBoardId ?? undefined)
          .then((hist) => {
            if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
              set({
                undoHistoryEntries: hist.entries,
                historyConflicts: hist.conflicts,
                historyTotal: hist.total,
              });
            }
          })
          .catch(() => {});
      }
      return true;
    } catch (err) {
      if (!isStaleBoardRequest(get, reqBoardId, reqGen)) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to redo change" });
      }
      return false;
    } finally {
      set({ undoRedoInFlight: false });
    }
  },

  clearPendingNavigation: () => set({ pendingNavigation: null }),
  bumpSnapshotRefreshNonces: (nodeIds) => {
    if (!Array.isArray(nodeIds) || nodeIds.length === 0) return;
    set((state) => {
      const next = { ...state.snapshotRefreshNonces };
      let changed = false;
      for (const rawId of nodeIds) {
        const id = typeof rawId === "string" ? rawId.trim() : "";
        if (!id) continue;
        next[id] = (next[id] ?? 0) + 1;
        changed = true;
      }
      return changed ? { snapshotRefreshNonces: next } : state;
    });
  },

  refreshOrcaContext: async () => {
    try {
      const ctx = await api.fetchOrcaContext();
      if (ctx) {
        set({ orcaContext: ctx, boards: ctx.boards });
        applyCanvasTheme(ctx.themeScheme, ctx.themeMode);
        return;
      }
      const list = await api.fetchBoards();
      set({ boards: list.boards });
    } catch {
      // Standalone mode without Orca bridge
    }
  },

  switchBoard: async (boardId) => {
    boardTransitionGen += 1;
    const reqGen = boardTransitionGen;
    try {
      const res = await api.activateBoard(boardId);
      if (boardTransitionGen !== reqGen) return;
      setActiveBoardId(res.activeBoardId);
      set({
        ...createBoardResetPatch(),
        activeBoardId: res.activeBoardId,
        document: res.document,
      });
      if (activeReconnectTrigger) {
        activeReconnectTrigger();
      } else {
        void get().loadHistory({ limit: 80 });
        void get().refreshOrcaContext();
        if (isOrcaSidebarMode()) {
          void api.fetchCanvasSelection(res.activeBoardId).then((sel) => {
            if (boardTransitionGen !== reqGen) return;
            if (!sel || sel.boardId !== getActiveBoardId()) return;
            const currentDoc = get().document;
            const validSelected = currentDoc
              ? sel.selectedNodeIds.filter((id) => currentDoc.nodes.some((n) => n.id === id))
              : sel.selectedNodeIds;
            set({
              selectedNodeIds: validSelected,
              selectedNodeId: validSelected.length === 1 ? validSelected[0] : null,
              selectedGroupId: sel.selectedGroupId,
              activeThreadId: sel.activeThreadId,
              croppingNodeId: sel.croppingNodeId,
            });
          });
        }
      }
    } catch (err) {
      if (boardTransitionGen === reqGen) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to switch board" });
      }
    }
  },

  createNewBoard: async (name) => {
    boardTransitionGen += 1;
    const reqGen = boardTransitionGen;
    try {
      const created = await api.createBoard(name);
      if (boardTransitionGen !== reqGen) return;
      await get().switchBoard(created.id);
    } catch (err) {
      if (boardTransitionGen === reqGen) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to create board" });
      }
    }
  },

  deleteBoard: async (boardId) => {
    boardTransitionGen += 1;
    const reqGen = boardTransitionGen;
    try {
      const res = await api.deleteBoard(boardId);
      if (boardTransitionGen !== reqGen) return;
      setActiveBoardId(res.activeBoardId);
      set({
        ...createBoardResetPatch(),
        activeBoardId: res.activeBoardId,
        document: res.document,
      });
      if (activeReconnectTrigger) {
        activeReconnectTrigger();
      } else {
        void get().loadHistory({ limit: 80 });
        void get().refreshOrcaContext();
      }
    } catch (err) {
      if (boardTransitionGen === reqGen) {
        set({ errorMessage: err instanceof Error ? err.message : "Failed to delete board" });
      }
    }
  },

  launchOrcaAgent: async (input) => {
    try {
      const res = await api.launchOrcaAgent({
        ...input,
        boardId: get().document?.id ?? getActiveBoardId() ?? undefined,
      });
      void get().refreshOrcaContext();
      return res;
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to launch Orca agent" });
      return null;
    }
  },

  sendToOrcaAgent: async (input) => {
    try {
      const res = await api.sendToOrcaAgent({
        ...input,
        boardId: get().document?.id ?? getActiveBoardId() ?? undefined,
        enter: true,
      });
      return res.accepted;
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to send to Orca terminal" });
      return false;
    }
  },

  focusOrcaTerminal: async (terminalId) => {
    try {
      await api.focusOrcaTerminal(terminalId);
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to focus terminal" });
    }
  },

  openInOrcaBrowser: async () => {
    try {
      const res = await api.openInOrcaBrowser(get().document?.id ?? getActiveBoardId() ?? undefined);
      if (!res.opened && res.reason === "browser_use_disabled") {
        set({
          errorMessage:
            "Enable Settings → Browser → Agent Browser Use in Orca for 1-click Live Browser tabs (or open " +
            res.url +
            ").",
        });
      }
      return res;
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to open Orca Browser tab" });
      return null;
    }
  },

  openInOrcaEditor: async () => {
    try {
      const res = await api.openInOrcaEditor(get().document?.id ?? getActiveBoardId() ?? undefined);
      if (!res.opened && res.error) {
        set({ errorMessage: res.error });
      }
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to open Custom Editor tab" });
    }
  },
  };
});
