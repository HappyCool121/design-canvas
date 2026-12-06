import { create } from "zustand";
import type {
  AgentActivityEvent,
  CanvasDocument,
  CanvasNode,
  CommentAnchor,
  CommentThread,
  CommentThreadStatus,
  NoteColor,
  ServerWsMessage,
  ViewportPreset,
  WebPreviewSource,
} from "../../shared/types";
import type { UpdateNodeInput } from "../../shared/schemas";
import * as api from "../api/client";
import {
  centerOnWorldPoint,
  computeFitViewport,
  type ViewportState,
} from "../canvas/viewport";

export type CanvasTool = "select" | "hand" | "comment" | "note";

export interface DraftPin {
  anchor: CommentAnchor;
}

interface CanvasStoreState {
  document: CanvasDocument | null;
  connectionStatus: "connecting" | "connected" | "disconnected";
  viewport: ViewportState;
  tool: CanvasTool;
  selectedNodeId: string | null;
  activeThreadId: string | null;
  draftPin: DraftPin | null;
  showPins: boolean;
  inspectorOpen: boolean;
  agentModalOpen: boolean;
  webPreviewModalOpen: boolean;
  contextEditorNodeId: string | null;
  recentActivity: AgentActivityEvent | null;
  errorMessage: string | null;

  // Lifecycle & sync
  connect: () => () => void;
  setViewport: (viewport: ViewportState | ((prev: ViewportState) => ViewportState)) => void;
  fitToContent: (containerWidth: number, containerHeight: number) => void;
  focusThread: (threadId: string, containerWidth: number, containerHeight: number) => void;

  // UI state
  setTool: (tool: CanvasTool) => void;
  selectNode: (nodeId: string | null) => void;
  setActiveThread: (threadId: string | null) => void;
  setDraftPin: (draft: DraftPin | null) => void;
  toggleShowPins: () => void;
  toggleInspector: () => void;
  setAgentModalOpen: (open: boolean) => void;
  setWebPreviewModalOpen: (open: boolean) => void;
  setContextEditorNodeId: (nodeId: string | null) => void;
  clearError: () => void;

  // Mutations
  renameBoard: (name: string) => Promise<void>;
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
  persistNodePatch: (nodeId: string, patch: UpdateNodeInput) => Promise<void>;
  deleteNode: (nodeId: string) => Promise<void>;
  submitDraftPin: (body: string) => Promise<CommentThread | null>;
  replyThread: (threadId: string, body: string) => Promise<void>;
  setThreadStatus: (threadId: string, status: CommentThreadStatus) => Promise<void>;
  deleteThread: (threadId: string) => Promise<void>;
}

let activityTimer: ReturnType<typeof setTimeout> | null = null;

export const useCanvasStore = create<CanvasStoreState>((set, get) => ({
  document: null,
  connectionStatus: "connecting",
  viewport: { panX: 0, panY: 0, zoom: 1 },
  tool: "select",
  selectedNodeId: null,
  activeThreadId: null,
  draftPin: null,
  showPins: true,
  inspectorOpen: true,
  agentModalOpen: false,
  webPreviewModalOpen: false,
  contextEditorNodeId: null,
  recentActivity: null,
  errorMessage: null,

  connect: () => {
    let closed = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    // Initial HTTP load so UI renders immediately
    api
      .fetchCanvas()
      .then((doc) => {
        if (!closed) set({ document: doc });
      })
      .catch((err) => {
        if (!closed) set({ errorMessage: err instanceof Error ? err.message : "Failed to load canvas" });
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
              const selectedStillExists =
                state.selectedNodeId && msg.document.nodes.some((n) => n.id === state.selectedNodeId);
              const activeThreadStillExists =
                state.activeThreadId && msg.document.threads.some((t) => t.id === state.activeThreadId);
              return {
                document: msg.document,
                selectedNodeId: selectedStillExists ? state.selectedNodeId : null,
                activeThreadId: activeThreadStillExists ? state.activeThreadId : null,
              };
            });
          } else if (msg.type === "agent:activity") {
            set({ recentActivity: msg.activity });
            if (activityTimer) clearTimeout(activityTimer);
            activityTimer = setTimeout(() => {
              set({ recentActivity: null });
            }, 6000);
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

  fitToContent: (containerWidth, containerHeight) => {
    const nodes = get().document?.nodes ?? [];
    set({ viewport: computeFitViewport(nodes, containerWidth, containerHeight) });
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
      nodeId = node.id;
      worldX = node.x + thread.anchor.nx * node.width;
      worldY = node.y + thread.anchor.ny * node.height;
    }

    const targetZoom = Math.max(get().viewport.zoom, 0.9);
    set({
      viewport: centerOnWorldPoint(worldX, worldY, containerWidth, containerHeight, targetZoom),
      activeThreadId: threadId,
      selectedNodeId: nodeId,
      draftPin: null,
      showPins: true,
    });
  },

  setTool: (tool) => set({ tool, draftPin: null }),
  selectNode: (nodeId) => set({ selectedNodeId: nodeId }),
  setActiveThread: (threadId) => set({ activeThreadId: threadId, draftPin: null }),
  setDraftPin: (draft) => set({ draftPin: draft, activeThreadId: null }),
  toggleShowPins: () => set((s) => ({ showPins: !s.showPins })),
  toggleInspector: () => set((s) => ({ inspectorOpen: !s.inspectorOpen })),
  setAgentModalOpen: (open) => set({ agentModalOpen: open }),
  setWebPreviewModalOpen: (open) => set({ webPreviewModalOpen: open }),
  setContextEditorNodeId: (nodeId) => set({ contextEditorNodeId: nodeId }),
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

  uploadImage: async (file, worldPos) => {
    try {
      const node = await api.uploadImageFile({
        file,
        x: worldPos?.x,
        y: worldPos?.y,
      });
      set((state) => {
        if (!state.document) return { selectedNodeId: node.id, tool: "select" };
        const exists = state.document.nodes.some((n) => n.id === node.id);
        return {
          document: exists
            ? state.document
            : { ...state.document, nodes: [...state.document.nodes, node] },
          selectedNodeId: node.id,
          tool: "select",
        };
      });
      return node;
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to upload image" });
      return null;
    }
  },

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
        if (!state.document) return { selectedNodeId: node.id, tool: "select" };
        const exists = state.document.nodes.some((n) => n.id === node.id);
        return {
          document: exists
            ? state.document
            : { ...state.document, nodes: [...state.document.nodes, node] },
          selectedNodeId: node.id,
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
        if (!state.document) return { selectedNodeId: node.id, tool: "select", webPreviewModalOpen: false };
        const exists = state.document.nodes.some((n) => n.id === node.id);
        return {
          document: exists
            ? state.document
            : { ...state.document, nodes: [...state.document.nodes, node] },
          selectedNodeId: node.id,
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
        return {
          document: {
            ...state.document,
            nodes: state.document.nodes.filter((n) => n.id !== nodeId),
            threads: state.document.threads.filter(
              (t) => !(t.anchor.kind === "node-point" && t.anchor.nodeId === nodeId),
            ),
          },
          selectedNodeId: state.selectedNodeId === nodeId ? null : state.selectedNodeId,
        };
      });
    } catch (err) {
      set({ errorMessage: err instanceof Error ? err.message : "Failed to delete item" });
    }
  },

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
}));
