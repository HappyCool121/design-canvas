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
import type { BoardManager } from "./board-manager.js";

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
  __canvasBoardId?: string | null;
}

function isBoardManager(source: CanvasStore | BoardManager): source is BoardManager {
  return typeof (source as BoardManager).resolveBoard === "function";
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
      if (isLoopbackWsOrigin(info.origin)) {
        done(true);
      } else {
        done(false, 403, "Forbidden cross-origin WebSocket");
      }
    },
  });

  const broadcastAll = (message: ServerWsMessage) => {
    const payload = JSON.stringify(message);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
  };

  const broadcastForBoard = (boardId: string, message: ServerWsMessage) => {
    const payload = JSON.stringify(message);
    const activeId = isBoardManager(source) ? source.getActiveBoardId() : "default";
    for (const rawClient of wss.clients) {
      const client = rawClient as TaggedWebSocket;
      if (client.readyState !== WebSocket.OPEN) continue;
      const clientBoard = client.__canvasBoardId || activeId;
      if (!isBoardManager(source) || clientBoard === boardId) {
        client.send(payload);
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
  } else {
    unsubs.push(
      source.onChange((document: CanvasDocument) => {
        broadcastAll({ type: "canvas:sync", boardId: document.id, document });
      }),
    );
    unsubs.push(
      source.onActivity((activity: AgentActivityEvent) => {
        broadcastAll({ type: "agent:activity", activity });
      }),
    );
    unsubs.push(
      source.onHistory(({ latestVersion, totalVersions }: { latestVersion: CanvasVersionSummary; totalVersions: number }) => {
        broadcastAll({ type: "history:updated", latestVersion, totalVersions });
      }),
    );
  }

  wss.on("connection", (rawSocket, req) => {
    const socket = rawSocket as TaggedWebSocket;
    let boardParam: string | null = null;
    try {
      const url = new URL(req.url || "/ws", "http://127.0.0.1");
      boardParam = url.searchParams.get("board")?.trim() || null;
    } catch {
      boardParam = null;
    }
    socket.__canvasBoardId = boardParam;

    const managed = isBoardManager(source) ? source.resolveBoard(boardParam) : null;
    const targetStore = managed ? managed.store : (source as CanvasStore);
    const boardId = managed ? managed.id : targetStore.getCanvas().id;

    const initial: ServerWsMessage = {
      type: "canvas:sync",
      boardId,
      document: targetStore.getCanvas(),
    };
    socket.send(JSON.stringify(initial));

    const theme = options?.getInitialTheme?.();
    if (theme) {
      socket.send(JSON.stringify({ type: "orca:theme", ...theme } satisfies ServerWsMessage));
    }

    if (options?.getInitialContext) {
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
