import type { Server as HttpServer } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import type {
  AgentActivityEvent,
  CanvasDocument,
  CanvasNavigateTarget,
  CanvasSelectionState,
  CanvasUiAction,
  CanvasVersionSummary,
  OrcaBridgeContext,
  ServerWsMessage,
} from "../shared/types.js";
import type { CanvasStore } from "./store.js";
import type { BoardManager, ManagedBoard } from "./board-manager.js";
import {
  filterDocumentForActor,
  filterHistorySummariesForActor,
  getSessionScope,
  resolveEffectiveFocusSession,
  type ActorContext,
} from "./sandbox.js";

export interface CanvasWebSocketHub {
  wss: WebSocketServer;
  broadcastTheme: (colorScheme: "light" | "dark", themeMode?: "orca" | "light" | "dark") => void;
  broadcastContext: (context: OrcaBridgeContext) => void;
  broadcastNavigate: (boardId: string, target: CanvasNavigateTarget) => void;
  broadcastSelection: (boardId: string, selection: CanvasSelectionState) => void;
  broadcastUiAction: (boardId: string, action: CanvasUiAction) => void;
  close: () => Promise<void>;
}

interface TaggedWebSocket extends WebSocket {
  __canvasBoardId?: string;
  __canvasFollowActive?: boolean;
  __canvasActor?: ActorContext;
}

function isBoardManager(source: CanvasStore | BoardManager): source is BoardManager {
  return typeof (source as BoardManager).resolveBoard === "function";
}

function isLoopbackWsHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true;
  const trimmed = hostHeader.trim().toLowerCase();
  const host = trimmed.startsWith("[")
    ? trimmed.slice(0, trimmed.indexOf("]") + 1)
    : trimmed.split(":")[0];
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
}

function isLoopbackWsOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const h = parsed.hostname.toLowerCase();
    return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
  } catch {
    return false;
  }
}

function firstHeaderString(value: string | string[] | undefined): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0].trim() || undefined;
  return undefined;
}

export function attachWebSocketHub(
  httpServer: HttpServer,
  source: CanvasStore | BoardManager,
  options?: {
    getInitialTheme?: () => { colorScheme: "light" | "dark"; themeMode?: "orca" | "light" | "dark" } | null;
    getInitialContext?: () => Promise<OrcaBridgeContext | null> | OrcaBridgeContext | null;
  },
): CanvasWebSocketHub {
  const wss = new WebSocketServer({
    server: httpServer,
    path: "/ws",
    verifyClient: (info, done) => {
      if (!isLoopbackWsHost(firstHeaderString(info.req.headers.host))) {
        done(false, 403, "Forbidden host");
        return;
      }
      if (!isLoopbackWsOrigin(info.origin)) {
        done(false, 403, "Forbidden cross-origin WebSocket");
        return;
      }
      done(true);
    },
  });

  const getStoreForBoard = (boardId: string): CanvasStore | null => {
    if (isBoardManager(source)) {
      return source.findBoard(boardId)?.store ?? null;
    }
    return source;
  };

  const scopeMessageForClient = (
    client: TaggedWebSocket,
    boardId: string,
    message: ServerWsMessage,
  ): ServerWsMessage | null => {
    const actor = client.__canvasActor;
    if (!actor || actor.role === "human") return message;

    if (message.type === "canvas:sync") {
      try {
        const scopedDoc = filterDocumentForActor(message.document, actor);
        return { ...message, document: scopedDoc };
      } catch {
        // Bound session no longer exists or access denied -> fail closed
        return null;
      }
    }

    const liveStore = getStoreForBoard(boardId);
    if (!liveStore) return null;
    const liveDoc = liveStore.getCanvas();
    let session;
    try {
      session = resolveEffectiveFocusSession(liveDoc, actor);
    } catch {
      return null;
    }
    if (!session || session.restrictionMode !== "isolated") {
      return message;
    }

    const scope = getSessionScope(liveDoc, session);
    if (message.type === "agent:activity") {
      const act = message.activity;
      if (act.focusSessionId && act.focusSessionId === session.id) return message;
      if (act.nodeId && scope.nodeIds.has(act.nodeId)) return message;
      if (act.groupId && scope.groupIds.has(act.groupId)) return message;
      if (act.threadId && scope.threadIds.has(act.threadId)) return message;
      return null;
    }

    if (message.type === "history:updated") {
      const visible = filterHistorySummariesForActor(liveDoc, [message.latestVersion], actor);
      return visible.length > 0 ? message : null;
    }

    if (message.type === "canvas:navigate") {
      const t = message.target;
      if (t.kind === "node" && !scope.nodeIds.has(t.nodeId)) return null;
      if (t.kind === "group" && !scope.groupIds.has(t.groupId)) return null;
      if (t.kind === "thread" && !scope.threadIds.has(t.threadId)) return null;
      return message;
    }

    if (message.type === "canvas:selection") {
      const sel = message.selection;
      return {
        ...message,
        selection: {
          ...sel,
          selectedNodeIds: sel.selectedNodeIds.filter((id) => scope.nodeIds.has(id)),
          selectedGroupId: sel.selectedGroupId && scope.groupIds.has(sel.selectedGroupId) ? sel.selectedGroupId : null,
          activeThreadId: sel.activeThreadId && scope.threadIds.has(sel.activeThreadId) ? sel.activeThreadId : null,
          croppingNodeId: sel.croppingNodeId && scope.nodeIds.has(sel.croppingNodeId) ? sel.croppingNodeId : null,
        },
      };
    }

    return message;
  };

  const broadcastAll = (message: ServerWsMessage) => {
    const payload = JSON.stringify(message);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
  };

  const broadcastForBoard = (boardId: string, message: ServerWsMessage) => {
    let unscopedPayload: string | null = null;
    for (const rawClient of wss.clients) {
      const client = rawClient as TaggedWebSocket;
      if (client.readyState !== WebSocket.OPEN) continue;
      if (isBoardManager(source) && client.__canvasBoardId !== boardId) continue;

      if (!client.__canvasActor || client.__canvasActor.role === "human") {
        if (unscopedPayload === null) unscopedPayload = JSON.stringify(message);
        client.send(unscopedPayload);
      } else {
        const scoped = scopeMessageForClient(client, boardId, message);
        if (scoped) {
          client.send(JSON.stringify(scoped));
        }
      }
    }
  };

  const unsubs: Array<() => void> = [];

  if (isBoardManager(source)) {
    unsubs.push(
      source.onChange(({ boardId, document }) => {
        broadcastForBoard(boardId, { type: "canvas:sync", boardId, document });
      }),
    );
    unsubs.push(
      source.onActivity(({ boardId, activity }) => {
        broadcastForBoard(boardId, { type: "agent:activity", boardId, activity });
      }),
    );
    unsubs.push(
      source.onHistory(({ boardId, latestVersion, totalVersions }) => {
        broadcastForBoard(boardId, { type: "history:updated", boardId, latestVersion, totalVersions });
      }),
    );
    unsubs.push(
      source.onRegistryChanged(() => {
        const nextActiveId = source.getActiveBoardId();
        for (const rawClient of wss.clients) {
          const client = rawClient as TaggedWebSocket;
          if (client.readyState !== WebSocket.OPEN) continue;
          if (!client.__canvasFollowActive) continue;
          if (client.__canvasBoardId === nextActiveId) continue;

          const nextBoard = source.findBoard(nextActiveId) ?? source.resolveBoard();
          client.__canvasBoardId = nextBoard.id;

          if (client.__canvasActor && client.__canvasActor.role !== "human") {
            try {
              const scopedDoc = nextBoard.store.getScopedCanvas(client.__canvasActor);
              client.send(
                JSON.stringify({
                  type: "canvas:sync",
                  boardId: nextBoard.id,
                  document: scopedDoc,
                } satisfies ServerWsMessage),
              );
            } catch {
              // Bound session not present on newly active board -> fail closed
            }
          } else {
            client.send(
              JSON.stringify({
                type: "canvas:sync",
                boardId: nextBoard.id,
                document: nextBoard.store.getCanvas(),
              } satisfies ServerWsMessage),
            );
          }
        }
      }),
    );
  } else {
    const singleBoardId = source.boardId;
    unsubs.push(
      source.onChange((document: CanvasDocument) => {
        broadcastForBoard(singleBoardId, { type: "canvas:sync", boardId: document.id, document });
      }),
    );
    unsubs.push(
      source.onActivity((activity: AgentActivityEvent) => {
        broadcastForBoard(singleBoardId, { type: "agent:activity", activity });
      }),
    );
    unsubs.push(
      source.onHistory(({ latestVersion, totalVersions }: { latestVersion: CanvasVersionSummary; totalVersions: number }) => {
        broadcastForBoard(singleBoardId, { type: "history:updated", latestVersion, totalVersions });
      }),
    );
  }

  wss.on("connection", (rawSocket, req) => {
    const socket = rawSocket as TaggedWebSocket;
    let boardParam: string | null = null;
    let focusParam: string | null = null;
    let agentParam: string | null = null;
    try {
      const url = new URL(req.url || "/ws", "http://127.0.0.1");
      boardParam = url.searchParams.get("board")?.trim() || null;
      focusParam = url.searchParams.get("focus")?.trim() || null;
      agentParam = url.searchParams.get("agent")?.trim() || null;
    } catch {
      boardParam = null;
      focusParam = null;
      agentParam = null;
    }
    const headerBoard = firstHeaderString(req.headers["x-canvas-board"]) ?? null;
    const headerFocus = firstHeaderString(req.headers["x-canvas-focus"]) ?? null;
    const headerAgent = firstHeaderString(req.headers["x-canvas-agent"]) ?? null;

    const explicitBoardRef = boardParam || headerBoard;
    const boundFocusSession = focusParam || headerFocus || undefined;
    const agentName = agentParam || headerAgent || undefined;

    let managed: ManagedBoard | null = null;
    if (isBoardManager(source)) {
      if (explicitBoardRef) {
        managed = source.findBoard(explicitBoardRef);
        if (!managed) {
          socket.close(4004, "Board not found");
          return;
        }
      } else {
        managed = source.resolveBoard();
      }
    }

    const targetStore = managed ? managed.store : (source as CanvasStore);
    const canonicalBoardId = managed ? managed.id : targetStore.boardId;

    // Tag with canonical board ID (never raw alias/query) and whether client follows active switches
    socket.__canvasBoardId = canonicalBoardId;
    socket.__canvasFollowActive = !explicitBoardRef;

    if (boundFocusSession || agentName) {
      socket.__canvasActor = {
        role: "agent",
        agentName: agentName || "Design Agent",
        boundFocusSession,
        isHardBound: Boolean(boundFocusSession),
      };
    }

    let initialDocument: CanvasDocument;
    try {
      initialDocument = socket.__canvasActor
        ? targetStore.getScopedCanvas(socket.__canvasActor)
        : targetStore.getCanvas();
    } catch (err) {
      socket.close(4003, err instanceof Error ? err.message : "Access denied");
      return;
    }

    const initial: ServerWsMessage = {
      type: "canvas:sync",
      boardId: canonicalBoardId,
      document: initialDocument,
    };
    socket.send(JSON.stringify(initial));

    const theme = options?.getInitialTheme?.();
    if (theme) {
      socket.send(JSON.stringify({ type: "orca:theme", ...theme } satisfies ServerWsMessage));
    }

    if (options?.getInitialContext && !socket.__canvasActor) {
      Promise.resolve(options.getInitialContext())
        .then((ctx) => {
          if (ctx && socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: "orca:context", context: ctx } satisfies ServerWsMessage));
          }
        })
        .catch(() => {});
    }
  });

  return {
    wss,
    broadcastTheme: (colorScheme, themeMode) => {
      broadcastAll({ type: "orca:theme", colorScheme, themeMode });
    },
    broadcastContext: (context) => {
      broadcastAll({ type: "orca:context", context });
    },
    broadcastNavigate: (boardId, target) => {
      broadcastForBoard(boardId, { type: "canvas:navigate", boardId, target });
    },
    broadcastSelection: (boardId, selection) => {
      broadcastForBoard(boardId, { type: "canvas:selection", boardId, selection });
    },
    broadcastUiAction: (boardId, action) => {
      broadcastForBoard(boardId, { type: "canvas:ui-action", boardId, action });
    },
    close: async () => {
      for (const unsub of unsubs) unsub();
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {
          // Ignore
        }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}
