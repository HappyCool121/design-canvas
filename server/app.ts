import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import express, { type Express } from "express";
import cors from "cors";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { WebSocketServer } from "ws";
import type {
  CanvasNavigateTarget,
  CanvasSelectionState,
  CanvasUiAction,
  OrcaBridgeContext,
} from "../shared/types.js";
import { CanvasStore } from "./store.js";
import { BoardManager, type ManagedBoard } from "./board-manager.js";
import { createApiRouter } from "./routes.js";
import { attachWebSocketHub, type CanvasWebSocketHub } from "./ws.js";
import { createCanvasMcpServer } from "./mcp.js";
import {
  SandboxError,
  actorFromCapabilityClaims,
  createCapabilitySecret,
  issueCapabilityToken,
  verifyCapabilityToken,
  type ActorContext,
  type CapabilityClaims,
} from "./sandbox.js";

export interface OrcaServerBridge {
  getContext: () => Promise<OrcaBridgeContext>;
  getTheme: () => { colorScheme: "light" | "dark"; themeMode?: "orca" | "light" | "dark" };
  launchAgent: (input: {
    agent: string;
    boardId?: string;
    focusSessionRef?: string;
    prompt?: string;
  }) => Promise<{ terminalId: string }>;
  sendToAgent: (input: {
    terminalId: string;
    boardId?: string;
    threadId?: string;
    focusSessionRef?: string;
    text?: string;
    allOpenPins?: boolean;
    rawText?: boolean;
    enter?: boolean;
  }) => Promise<{ accepted: boolean }>;
  focusTerminal: (terminalId: string) => Promise<{ focused: boolean }>;
  openBoardInEditor: (boardId?: string) => Promise<{ opened: boolean; path?: string; error?: string }>;
  openBoardInBrowser: (boardId?: string) => Promise<{ opened: boolean; url: string; reason?: string }>;
  getSelection?: (boardId?: string) => CanvasSelectionState;
  setSelection?: (selection: CanvasSelectionState) => void;
  dispatchUiAction?: (boardId: string | undefined, action: CanvasUiAction) => void;
}

export interface CanvasAppInstance {
  app: Express;
  httpServer: http.Server;
  wss: WebSocketServer;
  wsHub: CanvasWebSocketHub;
  store: CanvasStore;
  boardManager: BoardManager;
  bridgeToken: string | null;
  capabilitySecret: string;
  issueScopedCapability: (claims: Omit<CapabilityClaims, "iat"> & { iat?: number }) => string;
  broadcastTheme: (colorScheme: "light" | "dark", themeMode?: "orca" | "light" | "dark") => void;
  broadcastContext: (context: OrcaBridgeContext) => void;
  broadcastNavigate: (boardId: string, target: CanvasNavigateTarget) => void;
  broadcastSelection: (boardId: string, selection: CanvasSelectionState) => void;
  broadcastUiAction: (boardId: string, action: CanvasUiAction) => void;
  close: () => Promise<void>;
}

export function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true;
  const trimmed = hostHeader.trim().toLowerCase();
  // Strip IPv6 brackets and optional port
  const host = trimmed.startsWith("[")
    ? trimmed.slice(0, trimmed.indexOf("]") + 1)
    : trimmed.split(":")[0];
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
}

export function isLoopbackOrigin(origin: string | undefined): boolean {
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

export function isAllowedBrowserOrigin(
  origin: string | undefined,
  options: { actualPort: number | string; allowViteDev?: boolean },
): boolean {
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const h = parsed.hostname.toLowerCase();
    const isLoopback = h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
    if (!isLoopback) return false;
    const originPort = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
    if (originPort === String(options.actualPort)) {
      return true;
    }
    if (options.allowViteDev && parsed.protocol === "http:" && originPort === "5173") {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function createCanvasApp(options?: {
  store?: CanvasStore;
  boardManager?: BoardManager;
  dataDir?: string;
  serveStaticDist?: boolean;
  staticDistDir?: string;
  orcaBridge?: OrcaServerBridge;
  capabilitySecret?: string;
}): CanvasAppInstance {
  const boardManager =
    options?.boardManager ??
    new BoardManager({
      singleStore: options?.store ?? new CanvasStore(options?.dataDir),
    });
  const defaultBoard = boardManager.resolveBoard();
  const store = defaultBoard.store;
  const app = express();
  const httpServer = http.createServer(app);
  const bridgeToken = options?.orcaBridge ? crypto.randomBytes(24).toString("hex") : null;
  const capabilitySecret = options?.capabilitySecret?.trim() || createCapabilitySecret();
  const issueScopedCapability = (claims: Omit<CapabilityClaims, "iat"> & { iat?: number }) =>
    issueCapabilityToken(capabilitySecret, claims);

  const managedBoards = new Set<ManagedBoard>([defaultBoard]);
  const trackBoard = (managed: ManagedBoard | null | undefined) => {
    if (managed) managedBoards.add(managed);
  };

  const allowViteDev = options?.serveStaticDist === false;

  const getActualPort = (): number => {
    const addr = httpServer.address();
    if (addr && typeof addr === "object") {
      return addr.port;
    }
    return Number(process.env.CANVAS_PORT || 4310);
  };

  const checkAllowedOrigin = (origin: string | undefined): boolean =>
    isAllowedBrowserOrigin(origin, { actualPort: getActualPort(), allowViteDev });

  const getBaseUrl = () => {
    const addr = httpServer.address();
    if (addr && typeof addr === "object") {
      return `http://127.0.0.1:${addr.port}`;
    }
    return `http://127.0.0.1:${process.env.CANVAS_PORT || 4310}`;
  };

  const extractExplicitBoardRef = (req: express.Request): string | undefined => {
    const qBoard = typeof req.query.board === "string" ? req.query.board.trim() : "";
    const hBoard = req.header("x-canvas-board")?.trim() || "";
    return qBoard || hBoard || undefined;
  };

  const extractRawCap = (req: express.Request): string | undefined => {
    const headerCap = req.header("x-canvas-capability")?.trim();
    if (headerCap) return headerCap;
    const authHeader = req.header("authorization")?.trim();
    if (authHeader && /^bearer\s+/i.test(authHeader)) {
      const bearer = authHeader.replace(/^bearer\s+/i, "").trim();
      if (bearer) return bearer;
    }
    const queryCap = typeof req.query.cap === "string" ? req.query.cap.trim() : "";
    return queryCap || undefined;
  };

  const extractOptionalScopedActor = (
    req: express.Request,
  ): { actor?: ActorContext; invalidCapability?: boolean } => {
    const rawCap = extractRawCap(req);
    if (rawCap) {
      const claims = verifyCapabilityToken(capabilitySecret, rawCap);
      if (!claims) {
        return { invalidCapability: true };
      }
      return { actor: actorFromCapabilityClaims(claims) };
    }
    const focusHeader = req.header("x-canvas-focus")?.trim() || undefined;
    const focusQuery = typeof req.query.focus === "string" ? req.query.focus.trim() || undefined : undefined;
    const boundFocusSession = focusHeader || focusQuery;
    if (boundFocusSession) {
      const agentHeader = req.header("x-canvas-agent")?.trim() || undefined;
      const agentQuery = typeof req.query.agent === "string" ? req.query.agent.trim() || undefined : undefined;
      return {
        actor: {
          role: "agent",
          agentName: agentHeader || agentQuery || "Design Agent",
          boundFocusSession,
          isHardBound: true,
        },
      };
    }
    return {};
  };

  const resolveRequestBoardDetailed = (
    req: express.Request,
    boundBoardId?: string,
  ):
    | { board: ManagedBoard; errorStatus?: undefined; errorMessage?: undefined }
    | { board: null; errorStatus: 403 | 404; errorMessage: string } => {
    const explicitRef = extractExplicitBoardRef(req);
    if (boundBoardId) {
      const capBoard = boardManager.findBoard(boundBoardId);
      if (!capBoard) {
        return { board: null, errorStatus: 404, errorMessage: `Board not found: ${boundBoardId}` };
      }
      if (explicitRef) {
        const expBoard = boardManager.findBoard(explicitRef);
        if (!expBoard || expBoard.id !== capBoard.id) {
          return {
            board: null,
            errorStatus: 403,
            errorMessage: `Access denied: capability is bound to board "${capBoard.id}" and cannot access "${explicitRef}".`,
          };
        }
      }
      trackBoard(capBoard);
      return { board: capBoard };
    }
    if (explicitRef) {
      const found = boardManager.findBoard(explicitRef);
      if (!found) {
        return { board: null, errorStatus: 404, errorMessage: `Board not found: ${explicitRef}` };
      }
      trackBoard(found);
      return { board: found };
    }
    const envBoard = process.env.DESIGN_CANVAS_BOARD?.trim() || "";
    if (envBoard) {
      const envMatch = boardManager.findBoard(envBoard);
      if (envMatch) {
        trackBoard(envMatch);
        return { board: envMatch };
      }
      if (!boardManager.isSingleStoreMode()) {
        return { board: null, errorStatus: 404, errorMessage: `Board not found: ${envBoard}` };
      }
    }
    const resolved = boardManager.resolveBoard();
    trackBoard(resolved);
    return { board: resolved };
  };

  // Defense-in-depth: block DNS rebinding & cross-origin browser attacks from other origins/ports
  app.use((req, res, next) => {
    if (!isLoopbackHost(req.header("host"))) {
      res.status(403).json({ error: "Forbidden host" });
      return;
    }
    const origin = req.header("origin");
    if (origin && !checkAllowedOrigin(origin)) {
      res.status(403).json({ error: "Forbidden cross-origin request" });
      return;
    }
    next();
  });

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || checkAllowedOrigin(origin)) {
          callback(null, true);
        } else {
          callback(null, false);
        }
      },
    }),
  );
  app.use(express.json({ limit: "10mb" }));

  const SAFE_MEDIA_ASSET_EXTS = new Set([
    ".png",
    ".jpg",
    ".jpeg",
    ".webp",
    ".gif",
    ".avif",
    ".mp4",
    ".webm",
    ".mov",
    ".m4v",
    ".ogv",
    ".avi",
  ]);

  const isAssetReadableByActor = (
    targetStore: CanvasStore,
    safeFile: string,
    actor?: ActorContext,
  ): "allowed" | "forbidden" => {
    if (!actor || actor.role === "human") return "allowed";
    let scopedDoc;
    try {
      scopedDoc = targetStore.getScopedCanvas(actor);
    } catch {
      return "forbidden";
    }
    const isIsolated =
      scopedDoc.focusSessions.length === 1 && scopedDoc.focusSessions[0]?.restrictionMode === "isolated";
    if (!isIsolated) return "allowed";

    const nodeOwnsFile = (n: (typeof scopedDoc.nodes)[number]): boolean => {
      if (n.type === "image") {
        return path.basename(n.assetUrl) === safeFile;
      }
      if (n.type === "video") {
        return (
          path.basename(n.assetUrl) === safeFile ||
          Boolean(n.posterUrl && path.basename(n.posterUrl) === safeFile)
        );
      }
      if (n.type === "web-preview" && n.source.kind === "html") {
        const needle = `/assets/${safeFile}`;
        return n.source.html.includes(needle) || Boolean(n.source.css?.includes(needle));
      }
      return false;
    };

    if (scopedDoc.nodes.some(nodeOwnsFile)) {
      return "allowed";
    }
    return "forbidden";
  };

  // Serve uploaded assets for the requested or active board (with fallback across registered boards
  // ONLY when no explicit board selector or scoped actor was provided).
  // Falls through via next() when not an uploaded board asset so express.static can serve Vite's
  // built frontend bundles under /assets/*.js and /assets/*.css.
  app.get("/assets/:filename", (req, res, next) => {
    const safeFile = path.basename(req.params.filename);
    const { actor, invalidCapability } = extractOptionalScopedActor(req);
    if (invalidCapability) {
      res.status(401).send("Invalid or expired capability token");
      return;
    }

    const sendSafeAsset = (diskPath: string) => {
      const ext = path.extname(diskPath).toLowerCase();
      res.setHeader("X-Content-Type-Options", "nosniff");
      if (ext === ".svg") {
        res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
      } else if (!SAFE_MEDIA_ASSET_EXTS.has(ext)) {
        res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
        const safeDispositionName = path.basename(diskPath).replace(/["\r\n\\]/g, "_");
        res.setHeader("Content-Disposition", `attachment; filename="${safeDispositionName}"`);
      }
      res.sendFile(diskPath);
    };

    const tryServeFromStore = (targetStore: CanvasStore): "served" | "missing" | "forbidden" => {
      if (actor && isAssetReadableByActor(targetStore, safeFile, actor) === "forbidden") {
        return "forbidden";
      }
      try {
        const opened = targetStore.openContainedAssetFd(safeFile);
        try {
          // Descriptor verified containment + isFile + dev/ino; close before Range-capable sendFile
          const diskPath = opened.diskPath;
          fs.closeSync(opened.fd);
          sendSafeAsset(diskPath);
          return "served";
        } catch (err) {
          try {
            fs.closeSync(opened.fd);
          } catch {
            // Ignore close failure
          }
          throw err;
        }
      } catch (err) {
        const statusCode =
          err && typeof err === "object" && "statusCode" in err
            ? Number((err as { statusCode?: unknown }).statusCode)
            : 0;
        if (statusCode === 404) return "missing";
        return "forbidden";
      }
    };

    const explicitBoardRef = extractExplicitBoardRef(req);
    const isScopedRequest = Boolean(actor?.boundBoardId || actor?.isHardBound);
    const resolved = resolveRequestBoardDetailed(req, actor?.boundBoardId);

    if (explicitBoardRef || isScopedRequest) {
      if (!resolved.board) {
        res.status(resolved.errorStatus).send(resolved.errorMessage);
        return;
      }
      const outcome = tryServeFromStore(resolved.board.store);
      if (outcome === "served") return;
      if (outcome === "forbidden") {
        res.status(403).send("Forbidden asset access");
        return;
      }
      // Explicit board or scoped actor was provided: do NOT fall back to searching other boards
      res.status(404).send("Asset not found");
      return;
    }

    if (resolved.board) {
      const outcome = tryServeFromStore(resolved.board.store);
      if (outcome === "served") return;
      if (outcome === "forbidden") {
        res.status(403).send("Forbidden asset path");
        return;
      }
    } else if (process.env.DESIGN_CANVAS_BOARD?.trim()) {
      // Allow static Vite assets (/assets/index-*.js) to still fall through if dist is served,
      // otherwise return 404 when no static file matches below.
      next();
      return;
    }

    // Check other boards only when the URL omitted ?board= / X-Canvas-Board / focus / capability
    for (const summary of boardManager.listBoards()) {
      if (resolved.board && summary.id === resolved.board.id) continue;
      const candidate = boardManager.findBoard(summary.id);
      if (!candidate) continue;
      trackBoard(candidate);
      const outcome = tryServeFromStore(candidate.store);
      if (outcome === "served") return;
      if (outcome === "forbidden") {
        res.status(403).send("Forbidden asset path");
        return;
      }
    }
    next();
  });

  // Serve inline HTML website prototypes inside an opaque sandboxed origin (no allow-same-origin)
  // so neither embedded iframes nor top-level navigation can read `/` bridge tokens or call same-origin APIs.
  app.get("/previews/:id", (req, res) => {
    res.setHeader("Referrer-Policy", "no-referrer");
    const { actor, invalidCapability } = extractOptionalScopedActor(req);
    if (invalidCapability) {
      res.status(401).send("Invalid or expired capability token");
      return;
    }
    const resolved = resolveRequestBoardDetailed(req, actor?.boundBoardId);
    if (!resolved.board) {
      res.status(resolved.errorStatus).send(resolved.errorMessage);
      return;
    }
    let node;
    try {
      node = resolved.board.store.getNode(req.params.id, actor);
    } catch (err) {
      if (err instanceof SandboxError) {
        res.status(err.statusCode).send(err.message);
        return;
      }
      res.status(403).send("Access denied");
      return;
    }
    if (!node || node.type !== "web-preview" || node.source.kind !== "html") {
      res.status(404).send("Preview not found");
      return;
    }
    const html = resolved.board.store.renderPreviewHtmlDocument(node);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Content-Security-Policy",
      "sandbox allow-scripts; frame-ancestors 'self' http://127.0.0.1:* http://localhost:*",
    );
    res.send(html);
  });

  // Authenticated loopback Orca Bridge routes (mounted only when running inside the Orca plugin worker)
  if (options?.orcaBridge && bridgeToken) {
    const bridge = options.orcaBridge;
    const requireOrcaAuth: express.RequestHandler = (req, res, next) => {
      res.setHeader("Referrer-Policy", "no-referrer");
      if (!isLoopbackHost(req.header("host"))) {
        res.status(403).json({ error: "Forbidden host" });
        return;
      }
      const token = req.header("x-orca-bridge-token") || (typeof req.query.token === "string" ? req.query.token : "");
      if (token !== bridgeToken) {
        res.status(401).json({ error: "Invalid Orca bridge token" });
        return;
      }
      next();
    };

    app.get("/api/orca/context", requireOrcaAuth, async (_req, res) => {
      try {
        res.json(await bridge.getContext());
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : "Failed to read Orca context" });
      }
    });

    app.post("/api/orca/launch-agent", requireOrcaAuth, async (req, res) => {
      try {
        const agent = typeof req.body?.agent === "string" && req.body.agent.trim() ? req.body.agent.trim() : "claude";
        const result = await bridge.launchAgent({
          agent,
          boardId: typeof req.body?.boardId === "string" ? req.body.boardId : undefined,
          focusSessionRef: typeof req.body?.focusSessionRef === "string" ? req.body.focusSessionRef : undefined,
          prompt: typeof req.body?.prompt === "string" ? req.body.prompt : undefined,
        });
        res.status(201).json(result);
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : "Failed to launch agent" });
      }
    });

    app.post("/api/orca/send-to-agent", requireOrcaAuth, async (req, res) => {
      try {
        const terminalId = typeof req.body?.terminalId === "string" ? req.body.terminalId.trim() : "";
        if (!terminalId) {
          res.status(400).json({ error: "terminalId is required" });
          return;
        }
        const result = await bridge.sendToAgent({
          terminalId,
          boardId: typeof req.body?.boardId === "string" ? req.body.boardId : undefined,
          threadId: typeof req.body?.threadId === "string" ? req.body.threadId : undefined,
          focusSessionRef: typeof req.body?.focusSessionRef === "string" ? req.body.focusSessionRef : undefined,
          text: typeof req.body?.text === "string" ? req.body.text : undefined,
          allOpenPins: typeof req.body?.allOpenPins === "boolean" ? req.body.allOpenPins : undefined,
          rawText: typeof req.body?.rawText === "boolean" ? req.body.rawText : undefined,
          enter: typeof req.body?.enter === "boolean" ? req.body.enter : true,
        });
        res.json(result);
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : "Failed to send text to agent" });
      }
    });

    app.post("/api/orca/focus-terminal", requireOrcaAuth, async (req, res) => {
      try {
        const terminalId = typeof req.body?.terminalId === "string" ? req.body.terminalId.trim() : "";
        if (!terminalId) {
          res.status(400).json({ error: "terminalId is required" });
          return;
        }
        res.json(await bridge.focusTerminal(terminalId));
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : "Failed to focus terminal" });
      }
    });

    app.post("/api/orca/open-editor", requireOrcaAuth, async (req, res) => {
      try {
        const boardId = typeof req.body?.boardId === "string" ? req.body.boardId : undefined;
        res.json(await bridge.openBoardInEditor(boardId));
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : "Failed to open custom editor" });
      }
    });

    app.post("/api/orca/open-browser", requireOrcaAuth, async (req, res) => {
      try {
        const boardId = typeof req.body?.boardId === "string" ? req.body.boardId : undefined;
        res.json(await bridge.openBoardInBrowser(boardId));
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : "Failed to open Orca browser tab" });
      }
    });

    app.get("/api/orca/selection", requireOrcaAuth, (req, res) => {
      const boardId = typeof req.query.board === "string" ? req.query.board : undefined;
      if (!bridge.getSelection) {
        res.json({
          boardId: boardId || boardManager.getActiveBoardId(),
          selectedNodeIds: [],
          selectedGroupId: null,
          activeThreadId: null,
          croppingNodeId: null,
        });
        return;
      }
      res.json(bridge.getSelection(boardId));
    });

    app.post("/api/orca/selection", requireOrcaAuth, (req, res) => {
      try {
        const resolved = resolveRequestBoardDetailed(req);
        if (!resolved.board) {
          res.status(resolved.errorStatus).json({ error: resolved.errorMessage });
          return;
        }
        const managed = resolved.board;
        const body = (req.body ?? {}) as Partial<CanvasSelectionState>;
        const selection: CanvasSelectionState = {
          boardId: typeof body.boardId === "string" && body.boardId.trim() ? body.boardId : managed.id,
          selectedNodeIds: Array.isArray(body.selectedNodeIds)
            ? body.selectedNodeIds.filter((x): x is string => typeof x === "string")
            : [],
          selectedGroupId: typeof body.selectedGroupId === "string" ? body.selectedGroupId : null,
          activeThreadId: typeof body.activeThreadId === "string" ? body.activeThreadId : null,
          croppingNodeId: typeof body.croppingNodeId === "string" ? body.croppingNodeId : null,
          focusSpotlightDim: typeof body.focusSpotlightDim === "boolean" ? body.focusSpotlightDim : undefined,
          focusDimMode:
            body.focusDimMode === "active-session" || body.focusDimMode === "all-sessions"
              ? body.focusDimMode
              : undefined,
          autoFollowFocus: typeof body.autoFollowFocus === "boolean" ? body.autoFollowFocus : undefined,
          source: typeof body.source === "string" ? body.source : "orca-browser",
        };
        bridge.setSelection?.(selection);
        res.json({ ok: true });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : "Failed to sync selection" });
      }
    });

    app.post("/api/orca/ui-action", requireOrcaAuth, (req, res) => {
      try {
        const boardId = typeof req.body?.boardId === "string" ? req.body.boardId : undefined;
        const action = req.body?.action as CanvasUiAction | undefined;
        if (!action || typeof action !== "object" || typeof action.kind !== "string") {
          res.status(400).json({ error: "action is required" });
          return;
        }
        bridge.dispatchUiAction?.(boardId, action);
        res.json({ ok: true });
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : "Failed to dispatch UI action" });
      }
    });
  }

  // REST API
  app.use(
    "/api",
    createApiRouter(boardManager, {
      getBaseUrl,
      bridgeToken,
      capabilitySecret,
      onBoardAccessed: trackBoard,
    }),
  );

  // MCP Streamable HTTP endpoint (stateless per request; supports optional scoped focus/agent/board binding)
  const handleMcpPost: express.RequestHandler = async (req, res) => {
    const rawCap = extractRawCap(req);
    let verifiedClaims: CapabilityClaims | null = null;
    if (rawCap) {
      verifiedClaims = verifyCapabilityToken(capabilitySecret, rawCap);
      if (!verifiedClaims) {
        res.status(401).json({
          jsonrpc: "2.0",
          error: {
            code: -32001,
            message: "Invalid or expired capability token",
          },
          id: req.body?.id ?? null,
        });
        return;
      }
    }

    const paramFocus = typeof req.params?.sessionRef === "string" ? req.params.sessionRef : undefined;
    const queryFocus = typeof req.query.focus === "string" ? req.query.focus : undefined;
    const headerFocus = req.header("x-canvas-focus") ?? undefined;
    const boundFocusSession = verifiedClaims
      ? verifiedClaims.focusSessionId
      : (paramFocus || queryFocus || headerFocus)?.trim() || undefined;

    const queryAgent = typeof req.query.agent === "string" ? req.query.agent : undefined;
    const headerAgent = req.header("x-canvas-agent") ?? undefined;
    const agentName = verifiedClaims
      ? verifiedClaims.agentName || (queryAgent || headerAgent)?.trim() || undefined
      : (queryAgent || headerAgent)?.trim() || undefined;

    const explicitBoardRef = extractExplicitBoardRef(req);
    const envBoard = process.env.DESIGN_CANVAS_BOARD?.trim() || "";
    const boundBoardId = verifiedClaims?.boardId;
    const isBoardHardBound = Boolean(
      boundBoardId || explicitBoardRef || (envBoard && !boardManager.isSingleStoreMode()),
    );

    const resolved = resolveRequestBoardDetailed(req, boundBoardId);
    if (!resolved.board) {
      res.status(resolved.errorStatus).json({
        jsonrpc: "2.0",
        error: {
          code: resolved.errorStatus === 403 ? -32003 : -32004,
          message: resolved.errorMessage,
        },
        id: req.body?.id ?? null,
      });
      return;
    }
    const managed = resolved.board;
    const actor: ActorContext = verifiedClaims
      ? {
          ...actorFromCapabilityClaims(verifiedClaims),
          role: "agent",
          agentName,
          isHardBound: Boolean(boundFocusSession),
        }
      : {
          role: "agent",
          agentName,
          boundFocusSession,
          isHardBound: Boolean(boundFocusSession),
        };

    const mcpServer = createCanvasMcpServer(managed.store, {
      getBaseUrl,
      snapshotCache: managed.snapshotCache,
      actor,
      boardManager,
      isBoardHardBound,
    });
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

  // Optionally serve built Vite frontend in production / Orca Embedded Browser mode
  if (options?.serveStaticDist !== false) {
    const distDir = path.resolve(options?.staticDistDir ?? path.join(process.cwd(), "dist"));
    const indexPath = path.join(distDir, "index.html");
    if (fs.existsSync(indexPath)) {
      const renderIndexHtml = () => {
        const raw = fs.readFileSync(indexPath, "utf-8");
        if (!bridgeToken) return raw;
        const metaTags = [
          `<meta name="orca-bridge-token" content="${bridgeToken}" />`,
          `<meta name="orca-canvas-mode" content="orca-browser" />`,
        ].join("\n    ");
        return raw.replace("</head>", `    ${metaTags}\n  </head>`);
      };

      const setAppShellSecurityHeaders = (res: express.Response) => {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Frame-Options", "DENY");
        res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
        res.setHeader("Referrer-Policy", "no-referrer");
      };

      app.get("/", (_req, res) => {
        setAppShellSecurityHeaders(res);
        res.send(renderIndexHtml());
      });
      app.use(express.static(distDir, { index: false }));
      app.use("/assets", (_req, res) => {
        res.status(404).send("Asset not found");
      });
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
        setAppShellSecurityHeaders(res);
        res.send(renderIndexHtml());
      });
    }
  } else {
    app.use("/assets", (_req, res) => {
      res.status(404).send("Asset not found");
    });
  }

  const wsHub = attachWebSocketHub(httpServer, boardManager, {
    getInitialTheme: options?.orcaBridge ? () => options.orcaBridge!.getTheme() : undefined,
    getInitialContext: options?.orcaBridge ? () => options.orcaBridge!.getContext() : undefined,
    bridgeToken,
    capabilitySecret,
    isAllowedOrigin: checkAllowedOrigin,
    onBoardAccessed: trackBoard,
  });

  const close = async () => {
    for (const managed of managedBoards) {
      managed.snapshotCache.dispose();
      managed.store.dispose();
    }
    await Promise.allSettled(Array.from(managedBoards).map((managed) => managed.snapshotCache.drain()));
    await wsHub.close();
    await new Promise<void>((resolve) => {
      if (!httpServer.listening) {
        resolve();
        return;
      }
      httpServer.close(() => resolve());
    });
  };

  return {
    app,
    httpServer,
    wss: wsHub.wss,
    wsHub,
    store,
    boardManager,
    bridgeToken,
    capabilitySecret,
    issueScopedCapability,
    broadcastTheme: wsHub.broadcastTheme,
    broadcastContext: wsHub.broadcastContext,
    broadcastNavigate: wsHub.broadcastNavigate,
    broadcastSelection: wsHub.broadcastSelection,
    broadcastUiAction: wsHub.broadcastUiAction,
    close,
  };
}
