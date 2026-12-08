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
  ORCA_SESSION_COOKIE_NAME,
  SandboxError,
  actorFromCapabilityClaims,
  constantTimeEquals,
  createCapabilitySecret,
  issueCapabilityToken,
  issueOrcaSessionCookie,
  parseCookieHeader,
  verifyCapabilityToken,
  verifyOrcaSessionCookie,
  type ActorContext,
  type CapabilityClaims,
} from "./sandbox.js";
import { cancelAllScreenshots } from "./screenshot.js";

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
  issueBootstrapTicket: () => string;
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
  const trimmed = origin.trim();
  if (!trimmed) return false;
  const portStr = String(options.actualPort);
  const allowed = new Set<string>([
    `http://127.0.0.1:${portStr}`,
    `http://localhost:${portStr}`,
    `http://[::1]:${portStr}`,
  ]);
  if (portStr === "80") {
    allowed.add("http://127.0.0.1");
    allowed.add("http://localhost");
    allowed.add("http://[::1]");
  }
  if (options.allowViteDev) {
    allowed.add("http://localhost:5173");
    allowed.add("http://127.0.0.1:5173");
  }
  return allowed.has(trimmed.toLowerCase());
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

  const pendingBootstrapTickets = new Map<string, number>();
  const BOOTSTRAP_TICKET_TTL_MS = 60_000;
  const pruneExpiredBootstrapTickets = (now = Date.now()) => {
    for (const [nonce, exp] of pendingBootstrapTickets) {
      if (exp <= now) pendingBootstrapTickets.delete(nonce);
    }
  };
  const issueBootstrapTicket = (): string => {
    const now = Date.now();
    pruneExpiredBootstrapTickets(now);
    const nonce = crypto.randomBytes(18).toString("base64url");
    const exp = now + BOOTSTRAP_TICKET_TTL_MS;
    pendingBootstrapTickets.set(nonce, exp);
    const payload = `${nonce}.${exp}`;
    const sig = crypto.createHmac("sha256", capabilitySecret).update(`bootstrap:${payload}`).digest("base64url");
    return `bt1.${payload}.${sig}`;
  };
  const consumeBootstrapTicket = (rawTicket: string | undefined): boolean => {
    if (!rawTicket || typeof rawTicket !== "string") return false;
    const parts = rawTicket.trim().split(".");
    if (parts.length !== 4 || parts[0] !== "bt1") return false;
    const [, nonce, expStr, sig] = parts;
    if (!nonce || !expStr || !sig) return false;
    const exp = Number(expStr);
    const now = Date.now();
    if (!Number.isFinite(exp) || exp < now) {
      pendingBootstrapTickets.delete(nonce);
      return false;
    }
    const expectedSig = crypto
      .createHmac("sha256", capabilitySecret)
      .update(`bootstrap:${nonce}.${expStr}`)
      .digest("base64url");
    if (!constantTimeEquals(sig, expectedSig)) return false;
    const storedExp = pendingBootstrapTickets.get(nonce);
    if (storedExp === undefined || storedExp < now) {
      pendingBootstrapTickets.delete(nonce);
      return false;
    }
    pendingBootstrapTickets.delete(nonce);
    return true;
  };

  const getActualPort = (): number => {
    const addr = httpServer.address();
    if (addr && typeof addr === "object") {
      return addr.port;
    }
    return Number(process.env.CANVAS_PORT || 4310);
  };

  const hasValidHumanSession = (req: express.Request): boolean => {
    if (!bridgeToken) return false;
    const headerTok = req.header("x-orca-bridge-token")?.trim();
    if (headerTok && constantTimeEquals(headerTok, bridgeToken)) return true;
    const queryTok = typeof req.query.token === "string" ? req.query.token.trim() : "";
    if (queryTok && constantTimeEquals(queryTok, bridgeToken)) return true;
    const cookieTok = parseCookieHeader(req.header("cookie"), ORCA_SESSION_COOKIE_NAME);
    if (cookieTok && verifyOrcaSessionCookie(capabilitySecret, cookieTok, getActualPort())) return true;
    return false;
  };

  const signInternalPreviewUrl = (targetUrl: string, boardId: string, nodeId: string): string => {
    try {
      const parsed = new URL(targetUrl);
      const h = parsed.hostname.toLowerCase();
      const isLoopback = h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
      if (!isLoopback || !parsed.pathname.startsWith("/previews/")) return targetUrl;
      if (parsed.searchParams.has("cap")) return targetUrl;
      const previewCap = issueCapabilityToken(capabilitySecret, {
        role: "agent",
        boardId,
        nodeId,
        agentName: "snapshot-baker",
        exp: Math.floor(Date.now() / 1000) + 60,
      });
      parsed.searchParams.set("cap", previewCap);
      return parsed.toString();
    } catch {
      return targetUrl;
    }
  };

  const managedBoards = new Set<ManagedBoard>();
  const trackBoard = (managed: ManagedBoard | null | undefined) => {
    if (!managed) return;
    if (!managedBoards.has(managed)) {
      managed.snapshotCache.setPreviewUrlSigner((url, node) =>
        signInternalPreviewUrl(url, managed.id, node.id),
      );
      managedBoards.add(managed);
    }
  };
  trackBoard(defaultBoard);

  const allowViteDev = options?.serveStaticDist === false;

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
  ): { actor?: ActorContext; claims?: CapabilityClaims; invalidCapability?: boolean } => {
    const rawCap = extractRawCap(req);
    if (rawCap) {
      const claims = verifyCapabilityToken(capabilitySecret, rawCap);
      if (!claims || claims.sessionCookie) {
        return { invalidCapability: true };
      }
      return { actor: actorFromCapabilityClaims(claims), claims };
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
      return { board: null, errorStatus: 404, errorMessage: `Board not found: ${envBoard}` };
    }
    const resolved = boardManager.resolveBoard();
    trackBoard(resolved);
    return { board: resolved };
  };

  // R2: Blanket anti-framing defaults on all canvas-origin responses so cross-origin URL previews
  // cannot frame or access the canvas origin even across arbitrary in-frame redirects.
  app.use((_req, res, next) => {
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
    next();
  });

  // P2-10: Close request admission immediately once shutdown begins
  let closing = false;
  app.use((req, res, next) => {
    if (
      closing &&
      (req.path.startsWith("/api") ||
        req.path.startsWith("/mcp") ||
        req.path.startsWith("/previews") ||
        req.path.startsWith("/assets"))
    ) {
      res.status(503).json({ error: "Server is shutting down" });
      return;
    }
    next();
  });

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

  const ASSET_EXT_MIME_TYPES: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".avif": "image/avif",
    ".svg": "image/svg+xml",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".m4v": "video/mp4",
    ".ogv": "video/ogg",
    ".avi": "video/x-msvideo",
  };

  const staticDistDirResolved =
    options?.serveStaticDist !== false
      ? path.resolve(options?.staticDistDir ?? path.join(process.cwd(), "dist"))
      : null;

  const isExistingStaticDistAsset = (safeFile: string): boolean => {
    if (!staticDistDirResolved) return false;
    const distAssetsDir = path.join(staticDistDirResolved, "assets");
    const candidate = path.join(distAssetsDir, safeFile);
    try {
      if (!fs.existsSync(candidate)) return false;
      const realDistAssets = fs.realpathSync(distAssetsDir);
      const realCandidate = fs.realpathSync(candidate);
      const rel = path.relative(realDistAssets, realCandidate);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
      return fs.statSync(realCandidate).isFile();
    } catch {
      return false;
    }
  };

  const isAssetReadableByActor = (
    targetStore: CanvasStore,
    safeFile: string,
    actor?: ActorContext,
  ): "allowed" | "forbidden" => {
    if (!actor || actor.role === "human") return "allowed";
    if (actor.boundNodeId) {
      const boundNode = targetStore.getNode(actor.boundNodeId);
      if (!boundNode) return "forbidden";
      if (boundNode.type === "web-preview" && boundNode.source.kind === "html") {
        const needle = `/assets/${safeFile}`;
        const encodedNeedle = `/assets/${encodeURIComponent(safeFile)}`;
        return boundNode.source.html.includes(needle) ||
          Boolean(boundNode.source.css?.includes(needle)) ||
          boundNode.source.html.includes(encodedNeedle) ||
          Boolean(boundNode.source.css?.includes(encodedNeedle))
          ? "allowed"
          : "forbidden";
      }
      return "forbidden";
    }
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
    const { actor, claims, invalidCapability } = extractOptionalScopedActor(req);
    if (invalidCapability) {
      res.status(401).send("Invalid or expired capability token");
      return;
    }

    const hasHumanSession = hasValidHumanSession(req);
    if (bridgeToken && !claims && !hasHumanSession) {
      if (isExistingStaticDistAsset(safeFile)) {
        next();
        return;
      }
      res.status(401).send("Authentication required");
      return;
    }

    const streamVerifiedFd = (opened: { fd: number; diskPath: string; stat: fs.Stats; fileKey: string }) => {
      let fdOwnedByStream = false;
      const closeFdSafely = () => {
        if (fdOwnedByStream) return;
        try {
          fs.closeSync(opened.fd);
        } catch {
          // Ignore close failure
        }
      };

      try {
        const ext = path.extname(opened.diskPath).toLowerCase();
        const contentType = ASSET_EXT_MIME_TYPES[ext] || "application/octet-stream";
        const totalSize = opened.stat.size;
        const etag = `W/"${totalSize.toString(16)}-${Math.floor(opened.stat.mtimeMs).toString(16)}"`;

        res.setHeader("Content-Type", contentType);
        res.setHeader("Accept-Ranges", "bytes");
        res.setHeader("ETag", etag);
        res.setHeader("X-Content-Type-Options", "nosniff");
        if (ext === ".svg") {
          res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; sandbox");
        } else if (!SAFE_MEDIA_ASSET_EXTS.has(ext)) {
          res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; sandbox");
          const safeDispositionName = path.basename(opened.diskPath).replace(/["\r\n\\]/g, "_");
          res.setHeader("Content-Disposition", `attachment; filename="${safeDispositionName}"`);
        }

        const rangeHeader = req.header("range")?.trim();
        let start = 0;
        let end = totalSize > 0 ? totalSize - 1 : -1;
        let statusCode = 200;

        if (rangeHeader) {
          if (totalSize === 0) {
            closeFdSafely();
            res.setHeader("Content-Range", "bytes */0");
            res.status(416).end();
            return;
          }
          const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader);
          if (!match || (!match[1] && !match[2])) {
            closeFdSafely();
            res.setHeader("Content-Range", `bytes */${totalSize}`);
            res.status(416).end();
            return;
          }
          if (!match[1] && match[2]) {
            const suffixLength = Number(match[2]);
            if (!Number.isInteger(suffixLength) || suffixLength <= 0) {
              closeFdSafely();
              res.setHeader("Content-Range", `bytes */${totalSize}`);
              res.status(416).end();
              return;
            }
            start = Math.max(0, totalSize - suffixLength);
            end = totalSize - 1;
          } else {
            start = Number(match[1]);
            end = match[2] ? Math.min(totalSize - 1, Number(match[2])) : totalSize - 1;
            if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= totalSize || end < start) {
              closeFdSafely();
              res.setHeader("Content-Range", `bytes */${totalSize}`);
              res.status(416).end();
              return;
            }
          }
          statusCode = 206;
          res.setHeader("Content-Range", `bytes ${start}-${end}/${totalSize}`);
          res.setHeader("Content-Length", String(end - start + 1));
        } else {
          res.setHeader("Content-Length", String(totalSize));
        }

        if (req.method === "HEAD" || totalSize === 0) {
          closeFdSafely();
          res.status(statusCode).end();
          return;
        }

        res.status(statusCode);
        const stream = fs.createReadStream("", {
          fd: opened.fd,
          start,
          end,
          autoClose: true,
        });
        fdOwnedByStream = true;
        stream.on("error", () => {
          stream.destroy();
          if (!res.headersSent) {
            res.status(500).end();
          } else {
            res.end();
          }
        });
        res.on("close", () => {
          if (!stream.destroyed) {
            stream.destroy();
          }
        });
        stream.pipe(res);
      } catch (err) {
        closeFdSafely();
        throw err;
      }
    };

    const tryServeFromStore = (targetStore: CanvasStore): "served" | "missing" | "forbidden" => {
      if (actor && isAssetReadableByActor(targetStore, safeFile, actor) === "forbidden") {
        return "forbidden";
      }
      try {
        const opened = targetStore.openContainedAssetFd(safeFile);
        streamVerifiedFd(opened);
        return "served";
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
    const isScopedRequest = Boolean(actor?.boundBoardId || actor?.isHardBound || actor?.boundNodeId);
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
    const { actor, claims, invalidCapability } = extractOptionalScopedActor(req);
    if (invalidCapability) {
      res.status(401).send("Invalid or expired capability token");
      return;
    }
    const hasHumanSession = hasValidHumanSession(req);
    if (bridgeToken && !claims && !hasHumanSession) {
      res.status(401).send("Authentication required");
      return;
    }
    if (actor?.boundNodeId && actor.boundNodeId !== req.params.id) {
      res.status(403).send("Access denied: capability is restricted to another preview node.");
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
    if (req.query.rev !== undefined && String(req.query.rev).trim() !== "") {
      const requestedRev = Number(req.query.rev);
      if (!Number.isFinite(requestedRev) || requestedRev !== node.revision) {
        res.setHeader("Cache-Control", "no-store");
        res
          .status(409)
          .send(`Preview revision mismatch: requested rev ${String(req.query.rev)}, current rev ${node.revision}`);
        return;
      }
    }
    let html = resolved.board.store.renderPreviewHtmlDocument(node);
    if (bridgeToken || claims) {
      const assetCap = issueCapabilityToken(capabilitySecret, {
        role: "agent",
        boardId: resolved.board.id,
        nodeId: node.id,
        agentName: "snapshot-baker",
        exp: Math.floor(Date.now() / 1000) + 60,
      });
      html = html.replace(
        /(["'(])\/assets\/([a-zA-Z0-9._%-]+)(\?[^"')]*)?(["')])/g,
        (_full, open: string, fileName: string, existingQuery: string | undefined, close: string) => {
          const qs = new URLSearchParams(existingQuery ? existingQuery.slice(1) : "");
          qs.set("board", resolved.board!.id);
          qs.set("cap", assetCap);
          return `${open}/assets/${fileName}?${qs.toString()}${close}`;
        },
      );
    }
    res.removeHeader("X-Frame-Options");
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
      if (!hasValidHumanSession(req)) {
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
      getActualPort,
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
      if (!verifiedClaims || verifiedClaims.nodeId || verifiedClaims.sessionCookie) {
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
      ? verifiedClaims.agentName || (verifiedClaims.role === "human" ? "You" : "Design Agent")
      : (queryAgent || headerAgent)?.trim() || undefined;

    const explicitBoardRef = extractExplicitBoardRef(req);
    const envBoard = process.env.DESIGN_CANVAS_BOARD?.trim() || "";
    const isOrcaLegacyUnsigned = Boolean(bridgeToken && !verifiedClaims);
    const boundBoardId = verifiedClaims?.boardId;
    const isBoardHardBound = Boolean(
      boundBoardId || explicitBoardRef || envBoard || isOrcaLegacyUnsigned,
    );

    let resolved:
      | { board: ManagedBoard; errorStatus?: undefined; errorMessage?: undefined }
      | { board: null; errorStatus: 403 | 404; errorMessage: string };

    if (isOrcaLegacyUnsigned) {
      // Legacy unsigned loopback MCP in Orca mode: bind strictly to active board (or configured DESIGN_CANVAS_BOARD)
      if (envBoard) {
        const envMatch = boardManager.findBoard(envBoard);
        if (!envMatch) {
          resolved = { board: null, errorStatus: 404, errorMessage: `Board not found: ${envBoard}` };
        } else {
          trackBoard(envMatch);
          resolved = { board: envMatch };
        }
      } else {
        const active = boardManager.resolveBoard();
        trackBoard(active);
        resolved = { board: active };
      }
    } else {
      resolved = resolveRequestBoardDetailed(req, boundBoardId);
    }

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
      ? actorFromCapabilityClaims(verifiedClaims)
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
      issuePreviewCapability: (targetBoardId: string, nodeId: string) =>
        issueScopedCapability({
          role: "agent",
          boardId: targetBoardId,
          nodeId,
          agentName: "snapshot-baker",
          exp: Math.floor(Date.now() / 1000) + 60,
        }),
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
      const renderIndexHtml = (injectOrcaBridgeMeta: boolean) => {
        const raw = fs.readFileSync(indexPath, "utf-8");
        if (!bridgeToken || !injectOrcaBridgeMeta) return raw;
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

      const serveAppShell = (req: express.Request, res: express.Response) => {
        setAppShellSecurityHeaders(res);
        let authorizedForBridge = false;
        if (bridgeToken) {
          const rawTicket = typeof req.query.bootstrap === "string" ? req.query.bootstrap : undefined;
          if (rawTicket && consumeBootstrapTicket(rawTicket)) {
            const sessionCookieToken = issueOrcaSessionCookie(capabilitySecret, getActualPort());
            res.setHeader(
              "Set-Cookie",
              `${ORCA_SESSION_COOKIE_NAME}=${encodeURIComponent(sessionCookieToken)}; HttpOnly; SameSite=Strict; Path=/`,
            );
            authorizedForBridge = true;
          } else {
            const cookieTok = parseCookieHeader(req.header("cookie"), ORCA_SESSION_COOKIE_NAME);
            if (cookieTok && verifyOrcaSessionCookie(capabilitySecret, cookieTok, getActualPort())) {
              authorizedForBridge = true;
            }
          }
        }
        res.send(renderIndexHtml(authorizedForBridge));
      };

      app.get("/", serveAppShell);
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
        serveAppShell(req, res);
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

  let closePromise: Promise<void> | null = null;
  const close = async () => {
    if (closePromise) return closePromise;
    closing = true;
    closePromise = (async () => {
      cancelAllScreenshots();
      await boardManager.drainAllCaches(2000);
      const extraDrains: Array<Promise<unknown>> = [];
      for (const managed of managedBoards) {
        try {
          managed.snapshotCache.dispose();
        } catch {
          // Best-effort disposal
        }
        try {
          managed.store.dispose();
        } catch {
          // Best-effort disposal
        }
        try {
          extraDrains.push(managed.snapshotCache.drain(2000));
        } catch {
          // Best-effort drain
        }
      }
      if (extraDrains.length > 0) {
        await Promise.allSettled(extraDrains);
      }
      await wsHub.close();
      await new Promise<void>((resolve) => {
        if (!httpServer.listening) {
          resolve();
          return;
        }
        httpServer.closeIdleConnections?.();
        const closeTimer = setTimeout(() => {
          httpServer.closeAllConnections?.();
          resolve();
        }, 2000);
        closeTimer.unref?.();
        httpServer.close(() => {
          clearTimeout(closeTimer);
          resolve();
        });
      });
    })();
    return closePromise;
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
    issueBootstrapTicket,
    issueScopedCapability,
    broadcastTheme: wsHub.broadcastTheme,
    broadcastContext: wsHub.broadcastContext,
    broadcastNavigate: wsHub.broadcastNavigate,
    broadcastSelection: wsHub.broadcastSelection,
    broadcastUiAction: wsHub.broadcastUiAction,
    close,
  };
}
