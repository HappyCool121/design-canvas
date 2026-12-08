import type { IncomingMessage, Server as HttpServer } from "node:http";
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
  ORCA_SESSION_COOKIE_NAME,
  actorFromCapabilityClaims,
  constantTimeEquals,
  filterDocumentForActor,
  filterHistorySummariesForActor,
  getSessionScope,
  parseCookieHeader,
  resolveEffectiveFocusSession,
  verifyCapabilityToken,
  type ActorContext,
  type CapabilityClaims,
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

function extractWsCapability(req: IncomingMessage, url: URL | null): string | undefined {
  const headerCap = firstHeaderString(req.headers["x-canvas-capability"]);
  if (headerCap) return headerCap;
  const authHeader = firstHeaderString(req.headers.authorization);
  if (authHeader && /^bearer\s+/i.test(authHeader)) {
    const bearer = authHeader.replace(/^bearer\s+/i, "").trim();
    if (bearer) return bearer;
  }
  const queryCap = url?.searchParams.get("cap")?.trim();
  return queryCap || undefined;
}

function extractWsBridgeToken(req: IncomingMessage, url: URL | null): string | undefined {
  const headerTok = firstHeaderString(req.headers["x-orca-bridge-token"]);
  if (headerTok) return headerTok;
  const queryTok = url?.searchParams.get("token")?.trim();
  if (queryTok) return queryTok;
  const cookieTok = parseCookieHeader(firstHeaderString(req.headers.cookie), ORCA_SESSION_COOKIE_NAME);
  return cookieTok || undefined;
}

export function attachWebSocketHub(
  httpServer: HttpServer,
  source: CanvasStore | BoardManager,
  options?: {
    getInitialTheme?: () => { colorScheme: "light" | "dark"; themeMode?: "orca" | "light" | "dark" } | null;
    getInitialContext?: () => Promise<OrcaBridgeContext | null> | OrcaBridgeContext | null;
    bridgeToken?: string | null;
    capabilitySecret?: string | null;
    isAllowedOrigin?: (origin: string | undefined) => boolean;
    onBoardAccessed?: (board: ManagedBoard) => void;
  },
): CanvasWebSocketHub {
  const reqAuthMap = new WeakMap<IncomingMessage, { claims?: CapabilityClaims; hasBridgeToken?: boolean }>();

  const wss = new WebSocketServer({
    server: httpServer,
    path: "/ws",
    verifyClient: (info, done) => {
      if (!isLoopbackWsHost(firstHeaderString(info.req.headers.host))) {
        done(false, 403, "Forbidden host");
        return;
      }
      const originOk = options?.isAllowedOrigin
        ? options.isAllowedOrigin(info.origin)
        : isLoopbackWsOrigin(info.origin);
      if (!originOk) {
        done(false, 403, "Forbidden cross-origin WebSocket");
        return;
      }

      let parsedUrl: URL | null = null;
      try {
        parsedUrl = new URL(info.req.url || "/ws", "http://127.0.0.1");
      } catch {
        parsedUrl = null;
      }

      const rawCap = extractWsCapability(info.req, parsedUrl);
      if (rawCap) {
        const claims = verifyCapabilityToken(options?.capabilitySecret, rawCap);
        if (!claims || claims.nodeId) {
          done(false, 401, "Invalid or expired capability token");
          return;
        }
        reqAuthMap.set(info.req, { claims });
        done(true);
        return;
      }

      if (options?.bridgeToken) {
        const providedToken = extractWsBridgeToken(info.req, parsedUrl);
        if (!providedToken || !constantTimeEquals(providedToken, options.bridgeToken)) {
          done(false, 401, "Authentication required");
          return;
        }
        reqAuthMap.set(info.req, { hasBridgeToken: true });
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

  const broadcastAll = (message: ServerWsMessage, options?: { humanOnly?: boolean }) => {
    const payload = JSON.stringify(message);
    for (const rawClient of wss.clients) {
      const client = rawClient as TaggedWebSocket;
      if (client.readyState !== WebSocket.OPEN) continue;
      if (options?.humanOnly && client.__canvasActor && client.__canvasActor.role !== "human") continue;
      client.send(payload);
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
        broadcastForBoard(boardId, {
          type: "canvas:sync",
          boardId,
          document,
          fileWriteError: source.getFileWriteError(boardId),
        });
      }),
    );
    unsubs.push(
      source.onFileWriteError(({ boardId, error }) => {
        const managed = source.findBoard(boardId);
        if (!managed) return;
        broadcastForBoard(managed.id, {
          type: "canvas:sync",
          boardId: managed.id,
          document: managed.store.getCanvas(),
          fileWriteError: error,
        });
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
          options?.onBoardAccessed?.(nextBoard);
          client.__canvasBoardId = nextBoard.id;
          const fileWriteError = source.getFileWriteError(nextBoard.id);

          if (client.__canvasActor && client.__canvasActor.role !== "human") {
            try {
              const scopedDoc = nextBoard.store.getScopedCanvas(client.__canvasActor);
              client.send(
                JSON.stringify({
                  type: "canvas:sync",
                  boardId: nextBoard.id,
                  document: scopedDoc,
                  fileWriteError,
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
                fileWriteError,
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
    const authInfo = reqAuthMap.get(req);
    const claims = authInfo?.claims;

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
    const boundFocusSession = claims
      ? claims.focusSessionId
      : focusParam || headerFocus || undefined;
    const agentName = claims
      ? claims.agentName
      : agentParam || headerAgent || undefined;

    const envBoard = process.env.DESIGN_CANVAS_BOARD?.trim() || "";
    let managed: ManagedBoard | null = null;
    let followActive = !explicitBoardRef;

    if (isBoardManager(source)) {
      if (claims?.boardId) {
        const capBoard = source.findBoard(claims.boardId);
        if (!capBoard) {
          socket.close(4004, `Board not found: ${claims.boardId}`);
          return;
        }
        if (explicitBoardRef) {
          const expBoard = source.findBoard(explicitBoardRef);
          if (!expBoard || expBoard.id !== capBoard.id) {
            socket.close(4003, "Access denied: capability bound to another board");
            return;
          }
        }
        managed = capBoard;
        followActive = false;
      } else if (explicitBoardRef) {
        managed = source.findBoard(explicitBoardRef);
        if (!managed) {
          socket.close(4004, "Board not found");
          return;
        }
        followActive = false;
      } else if (envBoard) {
        const envMatch = source.findBoard(envBoard);
        if (!envMatch) {
          socket.close(4004, `Board not found: ${envBoard}`);
          return;
        }
        managed = envMatch;
        followActive = false;
      } else {
        managed = source.resolveBoard();
      }
      options?.onBoardAccessed?.(managed);
    } else {
      const configuredRef = explicitBoardRef || envBoard;
      if (configuredRef) {
        const singleDoc = source.getCanvas();
        const matchesSingle =
          configuredRef === source.boardId ||
          configuredRef === singleDoc.id ||
          configuredRef.toLowerCase() === singleDoc.name.trim().toLowerCase();
        if (!matchesSingle) {
          socket.close(4004, `Board not found: ${configuredRef}`);
          return;
        }
      }
    }

    const targetStore = managed ? managed.store : (source as CanvasStore);
    const canonicalBoardId = managed ? managed.id : targetStore.boardId;

    // Tag with canonical board ID (never raw alias/query) and whether client follows active switches
    socket.__canvasBoardId = canonicalBoardId;
    socket.__canvasFollowActive = followActive;

    if (claims) {
      if (claims.role === "agent") {
        socket.__canvasActor = actorFromCapabilityClaims(claims);
      }
    } else if (boundFocusSession || agentName) {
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
      ...(isBoardManager(source) ? { fileWriteError: source.getFileWriteError(canonicalBoardId) } : {}),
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
      broadcastAll({ type: "orca:context", context }, { humanOnly: true });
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
