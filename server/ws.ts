import type { Server as HttpServer } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import type { AgentActivityEvent, CanvasDocument, ServerWsMessage } from "../shared/types.js";
import type { CanvasStore } from "./store.js";

export function attachWebSocketHub(httpServer: HttpServer, store: CanvasStore): WebSocketServer {
  const wss = new WebSocketServer({ server: httpServer, path: "/ws" });

  const broadcast = (message: ServerWsMessage) => {
    const payload = JSON.stringify(message);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
  };

  store.onChange((document: CanvasDocument) => {
    broadcast({ type: "canvas:sync", document });
  });

  store.onActivity((activity: AgentActivityEvent) => {
    broadcast({ type: "agent:activity", activity });
  });

  store.onHistory(({ latestVersion, totalVersions }) => {
    broadcast({ type: "history:updated", latestVersion, totalVersions });
  });

  wss.on("connection", (socket) => {
    const initial: ServerWsMessage = {
      type: "canvas:sync",
      document: store.getCanvas(),
    };
    socket.send(JSON.stringify(initial));
  });

  return wss;
}
