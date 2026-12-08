import { create } from "zustand";
import type {
  AgentActivityEvent,
  CanvasDocument,
  CanvasGroup,
  CanvasNode,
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
  errorMessage: string | null;

  // Version History state
  historyEntries: CanvasVersionSummary[];
  historyConflicts: EntityConflictSummary[];
  historyTotal: number;
  historyLoading: boolean;
  historyEntityFilterId: string | null;
  versionDetailsByNumber: Record<number, CanvasVersionDetail>;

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
  replyThread: (threadId: string, body: string) => Promise<void>;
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
}

let activityTimer: ReturnType<typeof setTimeout> | null = null;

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
  errorMessage: null,

  historyEntries: [],
  historyConflicts: [],
  historyTotal: 0,
  historyLoading: false,
  historyEntityFilterId: null,
  versionDetailsByNumber: {},

  connect: () => {
    let closed = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    api
      .fetchCanvas()
      .then((doc) => {
        if (!closed) set({ document: doc });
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
      .catch(() => {
        // Non-fatal on boot
      });

    const openSocket = () => {
      if (closed) return;
      set({ connectionStatus: "connecting" });
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const wsUrl = `${proto}//${window.location.host}/ws`;
      socket = new WebSocket(wsUrl);

      socket.onopen = () => {
        if (!closed) set({ connectionStatus: "connected", errorMessage: null });
      };

      socket.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as ServerWsMessage;
          if (msg.type === "canvas:sync") {
            set((state) => {
              const nodeIds = new Set(msg.document.nodes.map((n) => n.id));
              const groupIds = new Set((msg.document.groups ?? []).map((g) => g.id));
              const remainingSelected = state.selectedNodeIds.filter((id) => nodeIds.has(id));
              const selectedGroupStillExists =
                state.selectedGroupId && groupIds.has(state.selectedGroupId);
              const activeThreadStillExists =
                state.activeThreadId && msg.document.threads.some((t) => t.id === state.activeThreadId);
              return {
                document: msg.document,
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
          } else if (msg.type === "agent:activity") {
            set({ recentActivity: msg.activity });
            if (activityTimer) clearTimeout(activityTimer);
            activityTimer = setTimeout(() => {
              set({ recentActivity: null });
            }, 6000);
          } else if (msg.type === "history:updated") {
            set((state) => {
              const withoutDup = state.historyEntries.filter(
                (e) => e.version !== msg.latestVersion.version,
              );
              return {
                historyEntries: [msg.latestVersion, ...withoutDup].slice(0, 120),
                historyTotal: msg.totalVersions,
              };
            });
            // Keep conflict summary fresh when History panel is open
            if (get().activePanelTab === "history" && get().inspectorOpen) {
              void get().loadHistory({
                limit: 80,
                entityId: get().historyEntityFilterId ?? undefined,
              });
            }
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

    openSocket();

    return () => {
      closed = true;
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
  },

  panToGroup: (groupId, containerWidth, containerHeight) => {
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
  },

  setTool: (tool) =>
    set((state) => ({
      tool,
      draftPin: null,
      croppingNodeId: tool === "select" ? state.croppingNodeId : null,
    })),

  selectNode: (nodeId, additive = false) => {
    if (!nodeId) {
      set({
        selectedNodeId: null,
        selectedNodeIds: [],
        selectedGroupId: null,
        croppingNodeId: null,
      });
      syncAutoFollow(get, [], null);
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
  },

  selectGroup: (groupId) => {
    set({
      selectedGroupId: groupId,
      selectedNodeId: null,
      selectedNodeIds: [],
      croppingNodeId: null,
    });
    syncAutoFollow(get, [], groupId);
  },

  clearSelection: () => {
    set({
      selectedNodeId: null,
      selectedNodeIds: [],
      selectedGroupId: null,
      croppingNodeId: null,
    });
  },

  setActiveThread: (threadId) => set({ activeThreadId: threadId, draftPin: null }),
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
  },
  openEntityHistory: (entityId) => {
    set({ inspectorOpen: true, activePanelTab: "history", historyEntityFilterId: entityId });
    void get().loadHistory({ limit: 80, entityId: entityId ?? undefined });
  },
  setHistoryEntityFilterId: (entityId) => {
    set({ historyEntityFilterId: entityId });
  },
  toggleFocusSpotlightDim: () => set((s) => ({ focusSpotlightDim: !s.focusSpotlightDim })),
  setFocusDimMode: (mode) => set({ focusDimMode: mode }),
  toggleAutoFollowFocus: () => {
    const next = !get().autoFollowFocus;
    set({ autoFollowFocus: next });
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
  setContextEditorNodeId: (nodeId) =>
    set({ contextEditorTarget: nodeId ? { kind: "node", id: nodeId } : null }),
  setContextEditorTarget: (target) => set({ contextEditorTarget: target }),
  setCroppingNodeId: (nodeId) =>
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
    })),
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
    if (!body.trim()) return;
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
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to post reply" });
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
      await get().loadHistory({ limit: 40 });
      entries = get().historyEntries;
    }
    const target = entries.find(
      (e) => e.action !== "canvas:init" && e.action !== "checkpoint:created" && e.changeCount > 0,
    );
    if (!target) return false;
    return get().revertChange(target.version, { restoreMode: "undo-change" });
  },
}));
