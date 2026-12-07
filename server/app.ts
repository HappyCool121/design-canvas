import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import express, { type Express } from "express";
import cors from "cors";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { WebSocketServer } from "ws";
import { CanvasStore } from "./store.js";
import { createApiRouter } from "./routes.js";
import { attachWebSocketHub } from "./ws.js";
import { createCanvasMcpServer } from "./mcp.js";
import { SnapshotCache } from "./snapshot-cache.js";
import type { ActorContext } from "./sandbox.js";

export interface CanvasAppInstance {
  app: Express;
  httpServer: http.Server;
  wss: WebSocketServer;
  store: CanvasStore;
}

export function createCanvasApp(options?: {
  store?: CanvasStore;
  dataDir?: string;
  serveStaticDist?: boolean;
}): CanvasAppInstance {
  const store = options?.store ?? new CanvasStore(options?.dataDir);
  const snapshotCache = new SnapshotCache(store.dataDir);
  const app = express();
  const httpServer = http.createServer(app);
  const getBaseUrl = () => {
    const addr = httpServer.address();
    if (addr && typeof addr === "object") {
      return `http://127.0.0.1:${addr.port}`;
    }
    return `http://127.0.0.1:${process.env.CANVAS_PORT || 4310}`;
  };

  app.use(cors());
  app.use(express.json({ limit: "10mb" }));

  // Serve uploaded assets directly
  app.use("/assets", express.static(store.assetsDir));

  // Serve inline HTML website prototypes on same origin so they can also reference /assets/*
  app.get("/previews/:id", (req, res) => {
    const node = store.getNode(req.params.id);
    if (!node || node.type !== "web-preview" || node.source.kind !== "html") {
      res.status(404).send("Preview not found");
      return;
    }
    const html = store.renderPreviewHtmlDocument(node);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.send(html);
  });

  // REST API
  app.use("/api", createApiRouter(store, { getBaseUrl, snapshotCache }));

  // MCP Streamable HTTP endpoint (stateless per request; supports optional scoped focus/agent binding)
  const handleMcpPost: express.RequestHandler = async (req, res) => {
    const paramFocus = typeof req.params?.sessionRef === "string" ? req.params.sessionRef : undefined;
    const queryFocus = typeof req.query.focus === "string" ? req.query.focus : undefined;
    const headerFocus = req.header("x-canvas-focus") ?? undefined;
    const boundFocusSession = (paramFocus || queryFocus || headerFocus)?.trim() || undefined;

    const queryAgent = typeof req.query.agent === "string" ? req.query.agent : undefined;
    const headerAgent = req.header("x-canvas-agent") ?? undefined;
    const agentName = (queryAgent || headerAgent)?.trim() || undefined;

    const actor: ActorContext = {
      role: "agent",
      agentName,
      boundFocusSession,
      isHardBound: Boolean(boundFocusSession),
    };

    const mcpServer = createCanvasMcpServer(store, { getBaseUrl, snapshotCache, actor });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    res.on("close", () => {
      transport.close().catch(() => {});
      mcpServer.close().catch(() => {});
    });
    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : "Internal MCP server error",
          },
          id: null,
        });
      }
    }
  };

  app.post("/mcp", handleMcpPost);
  app.post("/mcp/:sessionRef", handleMcpPost);

  app.get("/mcp", (_req, res) => {
    res.status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Use POST /mcp for stateless Streamable HTTP MCP requests." },
      id: null,
    });
  });

  app.delete("/mcp", (_req, res) => {
    res.status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Stateless MCP endpoint does not use sessions." },
      id: null,
    });
  });

  // Optionally serve built Vite frontend in production mode
  if (options?.serveStaticDist !== false) {
    const distDir = path.resolve(process.cwd(), "dist");
    if (fs.existsSync(path.join(distDir, "index.html"))) {
      app.use(express.static(distDir));
      app.get("/{*splat}", (req, res, next) => {
        if (
          req.path.startsWith("/api") ||
          req.path.startsWith("/assets") ||
          req.path.startsWith("/previews") ||
          req.path.startsWith("/mcp")
        ) {
          next();
          return;
        }
        res.sendFile(path.join(distDir, "index.html"));
      });
    }
  }

  const wss = attachWebSocketHub(httpServer, store);

  return { app, httpServer, wss, store };
}
