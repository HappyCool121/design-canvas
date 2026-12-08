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
  getOrcaFrame,
  getRuntimeMode,
  isOrcaIsolatedFrame,
  isOrcaSidebarMode,
  setActiveBoardId,
  type CanvasRuntimeMode,
} from "../runtime/env";
import { startOrcaEditorDocumentSync, type EditorSyncHandle } from "../runtime/editorDocumentSync";
import { applyCanvasTheme } from "../runtime/theme";
import {
  centerOnWorldPoint,
  computeFitViewport,
  type ViewportState,
} from "../canvas/viewport";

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
  renameBoard: (name: string) => Promise<void>;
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
  persistNodePatch: (nodeId: string, patch: UpdateNodeInput) => Promise<void>;
  deleteNode: (nodeId: string) => Promise<void>;
  deleteSelectedNodes: () => Promise<void>;

  // Mutations — Groups
  createGroupFromSelection: (title?: string, color?: GroupColor) => Promise<CanvasGroup | null>;
  createEmptyGroup: (worldPos: { x: number; y: number }, title?: string) => Promise<CanvasGroup | null>;
  updateGroupLocal: (groupId: string, patch: Partial<CanvasGroup>) => void;
  moveGroupAndMembersLocal: (groupId: string, nextX: number, nextY: number, dx: number, dy: number) => void;
  persistGroupPatch: (groupId: string, patch: UpdateGroupInput) => Promise<void>;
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
const CLIENT_SOURCE_ID = `surface-${Math.random().toString(36).slice(2, 9)}`;
const PRESENCE_TTL_MS = 18_000;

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

export const useCanvasStore = create<CanvasStoreState>((set, get) => ({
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

    const applySyncedDocument = (doc: CanvasDocument, mirrorToEditor = true) => {
      set((state) => {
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
      if (mirrorToEditor && activeEditorSync) {
        activeEditorSync.pushDocument(doc);
      }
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
        const withoutDup = state.historyEntries.filter((e) => e.version !== latestVersion.version);
        return {
          historyEntries: [latestVersion, ...withoutDup].slice(0, 120),
          historyTotal: totalVersions,
          ...(isNewHumanEdit ? { redoStack: [] } : {}),
        };
      });

      // Refresh conflict summaries even when History tab is closed (e.g. Canvas tab in Orca mode)
      if (conflictRefreshTimer) clearTimeout(conflictRefreshTimer);
      conflictRefreshTimer = setTimeout(() => {
        if (closed) return;
        const st = get();
        if (st.activePanelTab === "history" && st.inspectorOpen) {
          void st.loadHistory({
            limit: 80,
            entityId: st.historyEntityFilterId ?? undefined,
          });
        } else {
          void api
            .fetchHistory({ limit: 40 })
            .then((res) => {
              if (!closed) {
                set({ historyConflicts: res.conflicts, historyTotal: res.total });
              }
            })
            .catch(() => {});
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
        if (targetBoardId) setActiveBoardId(targetBoardId);
        const doc = await api.fetchCanvas();
        if (closed) return;
        setActiveBoardId(doc.id);
        applySyncedDocument(doc, false);
        const sel = await api.fetchCanvasSelection(doc.id);
        if (!closed && sel) applyRemoteSelection(sel);
        if (!closed) {
          set({ connectionStatus: "connected", errorMessage: null });
          void get().loadHistory({ limit: 80, entityId: get().historyEntityFilterId ?? undefined });
        }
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
              const attached = (await orca.plugin.request("canvas.attach", {
                boardId: editorSync.initialDocument.id,
                document: editorSync.initialDocument,
              })) as { boardId: string; document: CanvasDocument; fileBacked?: boolean };

              if (closed) return;
              activeEditorFileBacked = Boolean(attached.fileBacked);
              setActiveBoardId(attached.boardId);
              // Only push back to Orca's document session on initial attach when initializing a
              // brand-new __new__ template file; opening an existing .canvas.json stays clean!
              if (editorSync.isFromNewTemplate) {
                applySyncedDocument(attached.document, true);
              } else {
                editorSync.syncBaseline(attached.document);
                applySyncedDocument(attached.document, false);
              }
              set({ connectionStatus: "connected", errorMessage: null });

              unsubExternal = editorSync.onExternalReplace((replacedDoc) => {
                if (closed) return;
                void orca.plugin
                  ?.request("canvas.attach", {
                    boardId: replacedDoc.id,
                    document: replacedDoc,
                  })
                  .then((res) => {
                    const next = res as { document: CanvasDocument; fileBacked?: boolean };
                    if (next.fileBacked !== undefined) activeEditorFileBacked = Boolean(next.fileBacked);
                    if (!closed) {
                      editorSync.syncBaseline(next.document);
                      applySyncedDocument(next.document, false);
                    }
                  })
                  .catch(() => {});
              });
            } else {
              const doc = await api.fetchCanvas();
              if (!closed) {
                setActiveBoardId(doc.id);
                applySyncedDocument(doc, false);
                set({ connectionStatus: "connected", errorMessage: null });
              }
            }

            if (!closed) {
              void get().loadHistory({ limit: 80 });
              void get().refreshOrcaContext();
            }
          }

          if (orca?.plugin && !closed) {
            subs.push(
              orca.plugin.on("canvas:sync", (raw) => {
                const msg = raw as { boardId?: string; document?: CanvasDocument; truncated?: boolean };
                const currentBoard = getActiveBoardId();
                if (msg.boardId && currentBoard && msg.boardId !== currentBoard) return;
                // When BoardManager backs this .canvas.json file on disk directly, keep the editor
                // baseline aligned without marking Orca's buffer dirty on every autosaved edit.
                const shouldMirrorToEditor = !isSidebar && !activeEditorFileBacked;
                if (msg.document) {
                  if (!isSidebar && activeEditorFileBacked) {
                    activeEditorSync?.syncBaseline(msg.document);
                  }
                  applySyncedDocument(msg.document, shouldMirrorToEditor);
                } else if (msg.truncated) {
                  void api.fetchCanvas().then((doc) => {
                    if (!closed) {
                      if (!isSidebar && activeEditorFileBacked) {
                        activeEditorSync?.syncBaseline(doc);
                      }
                      applySyncedDocument(doc, shouldMirrorToEditor);
                    }
                  });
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
                  void loadSidebarBoard(msg.boardId).then(() => {
                    if (!closed && msg.selection) applyRemoteSelection(msg.selection);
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
                  void loadSidebarBoard(msg.boardId).then(() => {
                    if (!closed && msg.action) applyRemoteUiAction(msg.action);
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
      };
    }

    // ===== Mode 2: Orca Embedded Browser & Standalone Web (HTTP + WebSocket) =====
    const loadInitial = () => {
      api
        .fetchCanvas()
        .then((doc) => {
          if (!closed) {
            setActiveBoardId(doc.id);
            applySyncedDocument(doc, false);
          }
        })
        .catch((err) => {
          if (!closed) set({ errorMessage: err instanceof Error ? err.message : "Failed to load canvas" });
        });

      api
        .fetchHistory({ limit: 80 })
        .then((hist) => {
          if (!closed) {
            set({
              historyEntries: hist.entries,
              historyConflicts: hist.conflicts,
              historyTotal: hist.total,
            });
          }
        })
        .catch(() => {});

      void get().refreshOrcaContext();
    };

    const openSocket = () => {
      if (closed) return;
      if (socket) {
        try {
          socket.onclose = null;
          socket.close();
        } catch {
          // Ignore
        }
      }
      set({ connectionStatus: "connecting" });
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const boardId = getActiveBoardId();
      const qs = boardId ? `?board=${encodeURIComponent(boardId)}` : "";
      const wsUrl = `${proto}//${window.location.host}/ws${qs}`;
      socket = new WebSocket(wsUrl);

      socket.onopen = () => {
        if (!closed) set({ connectionStatus: "connected", errorMessage: null });
      };

      socket.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as ServerWsMessage;
          if (msg.type === "canvas:sync") {
            applySyncedDocument(msg.document, false);
          } else if (msg.type === "agent:activity") {
            handleActivity(msg.activity);
          } else if (msg.type === "history:updated") {
            handleHistoryUpdate(msg.latestVersion, msg.totalVersions);
          } else if (msg.type === "orca:theme") {
            applyCanvasTheme(msg.colorScheme, msg.themeMode ?? "orca");
          } else if (msg.type === "orca:context") {
            set({
              orcaContext: msg.context,
              boards: msg.context.boards,
            });
            applyCanvasTheme(msg.context.themeScheme, msg.context.themeMode);
          } else if (msg.type === "canvas:navigate") {
            set({ pendingNavigation: msg.target });
          } else if (msg.type === "canvas:selection") {
            applyRemoteSelection(msg.selection);
          } else if (msg.type === "canvas:ui-action") {
            applyRemoteUiAction(msg.action);
          }
        } catch {
          // Ignore malformed frame
        }
      };

      socket.onclose = () => {
        if (closed) return;
        set({ connectionStatus: "disconnected" });
        reconnectTimer = setTimeout(openSocket, 1500);
      };

      socket.onerror = () => {
        socket?.close();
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
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (activityTimer) clearTimeout(activityTimer);
      socket?.close();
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
    const visibleNodes = doc.nodes.filter((n) => !n.groupId || !collapsedGroupIds.has(n.groupId));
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
      if (node.groupId) {
        const parentGroup = doc.groups.find((g) => g.id === node.groupId);
        if (parentGroup?.collapsed) {
          void get().persistGroupPatch(parentGroup.id, { collapsed: false });
        }
      }
      nodeId = node.id;
      worldX = node.x + thread.anchor.nx * node.width;
      worldY = node.y + thread.anchor.ny * node.height;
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
    if (!node) return;
    if (node.groupId) {
      const parentGroup = doc?.groups.find((g) => g.id === node.groupId);
      if (parentGroup?.collapsed) {
        void get().persistGroupPatch(parentGroup.id, { collapsed: false });
      }
    }
    const targetZoom = Math.max(0.75, Math.min(1.1, get().viewport.zoom));
    set({
      viewport: centerOnWorldPoint(
        node.x + node.width / 2,
        node.y + node.height / 2,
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

  renameBoard: async (name) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    try {
      const doc = await api.renameCanvas(trimmed);
      set({ document: doc });
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to rename board" });
    }
  },

  uploadMedia: async (file, worldPos) => {
    try {
      const node = await api.uploadMediaFile({
        file,
        x: worldPos?.x,
        y: worldPos?.y,
      });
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
      set({ errorMessage: err instanceof Error ? err.message : "Failed to upload media" });
      return null;
    }
  },

  uploadImage: async (file, worldPos) => get().uploadMedia(file, worldPos),

  addNote: async (worldPos, color = "amber") => {
    try {
      const node = await api.createNoteNode({
        title: "Design Note",
        content: "",
        color,
        x: Math.round(worldPos.x),
        y: Math.round(worldPos.y),
      });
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
      set({ errorMessage: err instanceof Error ? err.message : "Failed to add note" });
      return null;
    }
  },

  addWebPreview: async (params) => {
    try {
      const node = await api.createWebPreviewNode(params);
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
      set({ errorMessage: err instanceof Error ? err.message : "Failed to add website preview" });
      return null;
    }
  },

  updateNodeLocal: (nodeId, patch) => {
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
    if (moves.length === 0) return;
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
    if (moves.length === 0) return;
    try {
      await api.batchMoveNodes(moves);
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to move items" });
    }
  },

  persistNodePatch: async (nodeId, patch) => {
    try {
      const updated = await api.patchNode(nodeId, patch);
      set((state) => {
        if (!state.document) return state;
        return {
          document: {
            ...state.document,
            nodes: state.document.nodes.map((n) => (n.id === nodeId ? updated : n)),
          },
        };
      });
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to update item" });
    }
  },

  deleteNode: async (nodeId) => {
    try {
      await api.removeNode(nodeId);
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
      set({ errorMessage: err instanceof Error ? err.message : "Failed to delete item" });
    }
  },

  deleteSelectedNodes: async () => {
    const ids = [...get().selectedNodeIds];
    for (const id of ids) {
      await get().deleteNode(id);
    }
  },

  createGroupFromSelection: async (title, color = "indigo") => {
    const ids = get().selectedNodeIds;
    if (ids.length === 0) return null;
    try {
      const count = (get().document?.groups.length ?? 0) + 1;
      const group = await api.createGroup({
        title: title?.trim() || `Group ${count}`,
        color,
        nodeIds: ids,
      });
      set({
        selectedGroupId: group.id,
        selectedNodeId: null,
        selectedNodeIds: [],
      });
      return group;
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to create group" });
      return null;
    }
  },

  createEmptyGroup: async (worldPos, title) => {
    try {
      const count = (get().document?.groups.length ?? 0) + 1;
      const group = await api.createGroup({
        title: title?.trim() || `Group ${count}`,
        x: Math.round(worldPos.x - 280),
        y: Math.round(worldPos.y - 210),
        width: 560,
        height: 420,
      });
      set({
        selectedGroupId: group.id,
        selectedNodeId: null,
        selectedNodeIds: [],
      });
      return group;
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to create group" });
      return null;
    }
  },

  updateGroupLocal: (groupId, patch) => {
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
    try {
      const updated = await api.patchGroup(groupId, patch);
      set((state) => {
        if (!state.document) return state;
        return {
          document: {
            ...state.document,
            groups: state.document.groups.map((g) => (g.id === groupId ? updated : g)),
          },
        };
      });
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to update group" });
    }
  },

  toggleGroupCollapse: async (groupId) => {
    const group = get().document?.groups.find((g) => g.id === groupId);
    if (!group) return;
    const nextCollapsed = !group.collapsed;
    get().updateGroupLocal(groupId, { collapsed: nextCollapsed });
    await get().persistGroupPatch(groupId, { collapsed: nextCollapsed });
  },

  deleteGroup: async (groupId, deleteMembers = false) => {
    try {
      await api.removeGroup(groupId, deleteMembers);
      set((state) => ({
        selectedGroupId: state.selectedGroupId === groupId ? null : state.selectedGroupId,
      }));
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to ungroup" });
    }
  },

  // ==================== Named Focus Sessions ====================

  selectActiveFocusSession: async (sessionId) => {
    try {
      await api.updateFocusSession(sessionId, { setActive: true });
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to switch focus session" });
    }
  },

  createFocusSession: async (input) => {
    try {
      const created = await api.createFocusSession(input);
      return created;
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to create focus session" });
      return null;
    }
  },

  updateFocusSession: async (ref, patch) => {
    try {
      const updated = await api.updateFocusSession(ref, patch);
      return updated;
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to update focus session" });
      return null;
    }
  },

  toggleFocusSessionItems: async (ref, input) => {
    try {
      const updated = await api.toggleFocusSessionItems(ref, input);
      return updated;
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to update focus items" });
      return null;
    }
  },

  deleteFocusSession: async (ref) => {
    try {
      await api.deleteFocusSession(ref);
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to delete focus session" });
    }
  },

  setFocusItems: async (input) => {
    try {
      const active = getActiveSessionFromDoc(get().document);
      if (active) {
        await api.updateFocusSession(active.id, input);
      } else {
        const focus = await api.setFocus(input);
        set((state) => (state.document ? { document: { ...state.document, focus } } : state));
      }
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to update focus" });
    }
  },

  toggleFocusItems: async (input) => {
    try {
      const active = getActiveSessionFromDoc(get().document);
      if (active) {
        await api.toggleFocusSessionItems(active.id, input);
      } else {
        const focus = await api.toggleFocus(input);
        set((state) => (state.document ? { document: { ...state.document, focus } } : state));
      }
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to toggle focus" });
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
    try {
      const active = getActiveSessionFromDoc(get().document);
      if (active) {
        await api.updateFocusSession(active.id, { note });
      } else {
        const focus = await api.setFocus({ note });
        set((state) => (state.document ? { document: { ...state.document, focus } } : state));
      }
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to save focus cue" });
    }
  },

  clearFocus: async () => {
    try {
      const active = getActiveSessionFromDoc(get().document);
      if (active) {
        await api.updateFocusSession(active.id, { nodeIds: [], groupIds: [], note: "" });
        set({ focusSpotlightDim: false });
      } else {
        const focus = await api.clearFocus();
        set((state) =>
          state.document
            ? { document: { ...state.document, focus }, focusSpotlightDim: false }
            : { focusSpotlightDim: false },
        );
      }
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to clear focus" });
    }
  },

  // ==================== Comments ====================

  submitDraftPin: async (body) => {
    const draft = get().draftPin;
    if (!draft || !body.trim()) return null;
    try {
      const thread = await api.createThread({
        anchor: draft.anchor,
        body: body.trim(),
      });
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
      set({ errorMessage: err instanceof Error ? err.message : "Failed to add comment" });
      return null;
    }
  },

  replyThread: async (threadId, body) => {
    if (!body.trim()) return false;
    try {
      const updated = await api.replyToThread(threadId, body.trim());
      set((state) => {
        if (!state.document) return state;
        return {
          document: {
            ...state.document,
            threads: state.document.threads.map((t) => (t.id === threadId ? updated : t)),
          },
        };
      });
      return true;
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to post reply" });
      return false;
    }
  },

  setThreadStatus: async (threadId, status) => {
    try {
      const updated = await api.patchThread(threadId, { status });
      set((state) => {
        if (!state.document) return state;
        return {
          document: {
            ...state.document,
            threads: state.document.threads.map((t) => (t.id === threadId ? updated : t)),
          },
        };
      });
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to update comment" });
    }
  },

  deleteThread: async (threadId) => {
    try {
      await api.removeThread(threadId);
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
      set({ errorMessage: err instanceof Error ? err.message : "Failed to delete comment" });
    }
  },

  // ==================== Version History & Revert ====================

  loadHistory: async (filters) => {
    set({ historyLoading: true });
    try {
      const res = await api.fetchHistory({ limit: 80, ...filters });
      set({
        historyEntries: res.entries,
        historyConflicts: res.conflicts,
        historyTotal: res.total,
        historyLoading: false,
      });
    } catch (err) {
      set({
        historyLoading: false,
        errorMessage: err instanceof Error ? err.message : "Failed to load version history",
      });
    }
  },

  loadVersionDetail: async (version) => {
    const cached = get().versionDetailsByNumber[version];
    if (cached) return cached;
    try {
      const detail = await api.fetchVersionDetail(version, false);
      set((state) => ({
        versionDetailsByNumber: {
          ...state.versionDetailsByNumber,
          [version]: detail,
        },
      }));
      return detail;
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : `Failed to load v${version} details` });
      return null;
    }
  },

  createCheckpoint: async (label, note) => {
    const trimmed = label.trim();
    if (!trimmed) return null;
    try {
      const cp = await api.createCheckpoint({ label: trimmed, note });
      return cp;
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to create checkpoint" });
      return null;
    }
  },

  revertToVersion: async (version, includeFocus = false) => {
    try {
      const res = await api.revertVersion(version, {
        mode: "full",
        includeFocus,
      });
      set({ document: res.document });
      void get().loadHistory({ limit: 80, entityId: get().historyEntityFilterId ?? undefined });
      return true;
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : `Failed to restore v${version}` });
      return false;
    }
  },

  revertChange: async (version, options) => {
    try {
      const res = await api.revertVersion(version, {
        mode: "surgical",
        entityKind: options?.entityKind,
        entityId: options?.entityId,
        restoreMode: options?.restoreMode ?? "undo-change",
      });
      set({ document: res.document });
      void get().loadHistory({ limit: 80, entityId: get().historyEntityFilterId ?? undefined });
      return true;
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : `Failed to revert v${version}` });
      return false;
    }
  },

  undoLastVersion: async () => {
    let entries = get().historyEntries;
    if (entries.length === 0) {
      await get().loadHistory({ limit: 80 });
      entries = get().historyEntries;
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
    try {
      const res = await api.revertVersion(target.version, {
        mode: "surgical",
        restoreMode: "undo-change",
      });
      set((state) => ({
        document: res.document,
        undoneSourceVersions: [...state.undoneSourceVersions, target.version],
        redoStack: [
          ...state.redoStack,
          { sourceVersion: target.version, revertVersion: res.version.version },
        ],
      }));
      void get().loadHistory({ limit: 80, entityId: get().historyEntityFilterId ?? undefined });
      return true;
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : `Failed to undo v${target.version}` });
      return false;
    }
  },

  redoLastVersion: async () => {
    const stack = get().redoStack;
    if (stack.length === 0) return false;
    const item = stack[stack.length - 1];
    try {
      const res = await api.revertVersion(item.revertVersion, {
        mode: "surgical",
        restoreMode: "undo-change",
      });
      set((state) => ({
        document: res.document,
        redoStack: state.redoStack.slice(0, -1),
        undoneSourceVersions: state.undoneSourceVersions.filter((v) => v !== item.sourceVersion),
      }));
      void get().loadHistory({ limit: 80, entityId: get().historyEntityFilterId ?? undefined });
      return true;
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to redo change" });
      return false;
    }
  },

  clearPendingNavigation: () => set({ pendingNavigation: null }),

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
    try {
      const res = await api.activateBoard(boardId);
      setActiveBoardId(res.activeBoardId);
      set({
        activeBoardId: res.activeBoardId,
        document: res.document,
        selectedNodeId: null,
        selectedNodeIds: [],
        selectedGroupId: null,
        activeThreadId: null,
        draftPin: null,
        croppingNodeId: null,
        historyEntries: [],
        historyConflicts: [],
        undoneSourceVersions: [],
        redoStack: [],
        activeAgentPresence: {},
      });
      if (activeReconnectTrigger) {
        activeReconnectTrigger();
      } else {
        void get().loadHistory({ limit: 80 });
        void get().refreshOrcaContext();
        if (isOrcaSidebarMode()) {
          void api.fetchCanvasSelection(res.activeBoardId).then((sel) => {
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
      set({ errorMessage: err instanceof Error ? err.message : "Failed to switch board" });
    }
  },

  createNewBoard: async (name) => {
    try {
      const created = await api.createBoard(name);
      await get().switchBoard(created.id);
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to create board" });
    }
  },

  deleteBoard: async (boardId) => {
    try {
      const res = await api.deleteBoard(boardId);
      setActiveBoardId(res.activeBoardId);
      set({
        activeBoardId: res.activeBoardId,
        document: res.document,
        selectedNodeId: null,
        selectedNodeIds: [],
        selectedGroupId: null,
        activeThreadId: null,
        draftPin: null,
        croppingNodeId: null,
        historyEntries: [],
        historyConflicts: [],
        undoneSourceVersions: [],
        redoStack: [],
        activeAgentPresence: {},
      });
      if (activeReconnectTrigger) {
        activeReconnectTrigger();
      } else {
        void get().loadHistory({ limit: 80 });
        void get().refreshOrcaContext();
      }
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to delete board" });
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
}));
