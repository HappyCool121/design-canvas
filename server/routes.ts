import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express, { type Request, type Response, type Router } from "express";
import multer from "multer";
import {
  batchMoveNodesSchema,
  createCheckpointSchema,
  createFocusSessionSchema,
  createGroupSchema,
  createImageFromPathSchema,
  createMessageSchema,
  createNoteNodeSchema,
  createThreadSchema,
  createVideoFromPathSchema,
  createWebPreviewNodeSchema,
  renameCanvasSchema,
  revertVersionSchema,
  setFocusSchema,
  toggleFocusSchema,
  toggleFocusSessionSchema,
  updateFocusSessionSchema,
  updateGroupSchema,
  updateNodeSchema,
  updateThreadSchema,
} from "../shared/schemas.js";
import type { CanvasStore } from "./store.js";
import type { BoardManager, ManagedBoard } from "./board-manager.js";
import { renderAnnotatedBuffer, renderAnnotatedImage } from "./annotator.js";
import { SnapshotCache } from "./snapshot-cache.js";
import { isVideoMimeOrExt } from "./video-meta.js";
import {
  ORCA_SESSION_COOKIE_NAME,
  SandboxError,
  actorFromCapabilityClaims,
  constantTimeEquals,
  issueCapabilityToken,
  parseCookieHeader,
  verifyCapabilityToken,
  verifyOrcaSessionCookie,
  type ActorContext,
} from "./sandbox.js";

const upload = multer({
  dest: os.tmpdir(),
  limits: { fileSize: 250 * 1024 * 1024 },
});

function parseOptionalNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const num = Number(value);
  return Number.isFinite(num) ? num : undefined;
}

function createRouteError(message: string, statusCode: number): Error & { statusCode: number } {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = statusCode;
  return err;
}

function extractRawCapabilityToken(req: Request): string | undefined {
  const capHeader = req.header("x-canvas-capability")?.trim();
  if (capHeader) return capHeader;
  const authHeader = req.header("authorization")?.trim();
  if (authHeader && /^bearer\s+/i.test(authHeader)) {
    const bearer = authHeader.replace(/^bearer\s+/i, "").trim();
    if (bearer) return bearer;
  }
  const capQuery = typeof req.query.cap === "string" ? req.query.cap.trim() : "";
  return capQuery || undefined;
}

function hasValidHumanSession(
  req: Request,
  bridgeToken?: string | null,
  capabilitySecret?: string | null,
  expectedPort?: number,
): boolean {
  if (!bridgeToken) return false;
  const headerTok = req.header("x-orca-bridge-token")?.trim();
  if (headerTok && constantTimeEquals(headerTok, bridgeToken)) return true;
  const queryTok = typeof req.query.token === "string" ? req.query.token.trim() : "";
  if (queryTok && constantTimeEquals(queryTok, bridgeToken)) return true;
  const cookieTok = parseCookieHeader(req.header("cookie"), ORCA_SESSION_COOKIE_NAME);
  if (
    cookieTok &&
    capabilitySecret &&
    expectedPort !== undefined &&
    verifyOrcaSessionCookie(capabilitySecret, cookieTok, expectedPort)
  ) {
    return true;
  }
  return false;
}

function hasExplicitAgentMetadata(req: Request): boolean {
  const actorHeader = req.header("x-canvas-actor")?.trim().toLowerCase();
  const focusHeader = req.header("x-canvas-focus")?.trim();
  const focusQuery = typeof req.query.focus === "string" ? req.query.focus.trim() : "";
  const agentHeader = req.header("x-canvas-agent")?.trim();
  const agentQuery = typeof req.query.agent === "string" ? req.query.agent.trim() : "";
  return Boolean(focusHeader || focusQuery || agentHeader || agentQuery || actorHeader === "agent");
}

function extractActor(
  req: Request,
  bodyHint?: { role?: "human" | "agent"; agentName?: string },
  bridgeToken?: string | null,
  capabilitySecret?: string | null,
  options?: { allowUnauthenticatedInOrca?: boolean; expectedPort?: number },
): ActorContext {
  // 1. Signed capability token takes highest authority (ignores spoofed headers/query/body!)
  const rawCap = extractRawCapabilityToken(req);
  if (rawCap) {
    const claims = verifyCapabilityToken(capabilitySecret, rawCap);
    if (!claims || claims.nodeId || claims.sessionCookie) {
      throw createRouteError("Invalid or expired capability token", 401);
    }
    return actorFromCapabilityClaims(claims);
  }

  const actorHeader = req.header("x-canvas-actor")?.trim().toLowerCase();
  const focusHeader = req.header("x-canvas-focus")?.trim() || undefined;
  const focusQuery = typeof req.query.focus === "string" ? req.query.focus.trim() || undefined : undefined;
  const boundFocusSession = focusHeader || focusQuery;
  const softFocusHeader = req.header("x-canvas-focus-requested")?.trim() || undefined;
  const agentHeader = req.header("x-canvas-agent")?.trim() || undefined;
  const agentQuery = typeof req.query.agent === "string" ? req.query.agent.trim() || undefined : undefined;
  const agentNameHint = agentHeader || agentQuery;

  const hasValidBridgeSession = hasValidHumanSession(req, bridgeToken, capabilitySecret, options?.expectedPort);

  if (bridgeToken && !hasValidBridgeSession && !options?.allowUnauthenticatedInOrca) {
    throw createRouteError("Authentication required", 401);
  }

  // Whenever focus or agent headers/query params are supplied, ALWAYS force role="agent"
  // so callers cannot combine focus/agent metadata with role="human" to bypass write locks.
  const forcedAgent =
    Boolean(boundFocusSession) ||
    Boolean(agentNameHint) ||
    actorHeader === "agent" ||
    bodyHint?.role === "agent";

  // When an Orca bridge token is active, requests without a valid bridge session cannot claim
  // privileged human-override status over bare REST; standalone mode (no bridge token) preserves
  // unauthenticated human web UI access.
  const isAgent = forcedAgent || (Boolean(bridgeToken) && !hasValidBridgeSession);

  return {
    role: isAgent ? "agent" : "human",
    agentName: agentNameHint || bodyHint?.agentName || (isAgent ? "Design Agent" : "You"),
    ...(!isAgent && hasValidBridgeSession ? { principalId: "human:orca" } : {}),
    boundFocusSession,
    requestedFocusSession: softFocusHeader,
    isHardBound: Boolean(boundFocusSession),
  };
}

function handleRouteError(res: Response, err: unknown, fallbackStatus = 400): void {
  if (err instanceof SandboxError) {
    res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
      ...(err.conflictSession ? { conflictSession: err.conflictSession } : {}),
    });
    return;
  }
  if (
    err &&
    typeof err === "object" &&
    "statusCode" in err &&
    typeof (err as { statusCode: unknown }).statusCode === "number"
  ) {
    res.status((err as { statusCode: number }).statusCode).json({
      error: err instanceof Error ? err.message : "Request failed",
    });
    return;
  }
  res.status(fallbackStatus).json({
    error: err instanceof Error ? err.message : "Request failed",
  });
}

function isBoardManager(source: CanvasStore | BoardManager): source is BoardManager {
  return typeof (source as BoardManager).resolveBoard === "function";
}

function extractBoardRef(req: Request): string | undefined {
  const q = typeof req.query.board === "string" ? req.query.board.trim() : "";
  const h = req.header("x-canvas-board")?.trim() || "";
  return q || h || undefined;
}

export function createApiRouter(
  source: CanvasStore | BoardManager,
  options?: {
    getBaseUrl?: () => string;
    getActualPort?: () => number;
    snapshotCache?: SnapshotCache;
    bridgeToken?: string | null;
    capabilitySecret?: string | null;
    onBoardAccessed?: (board: ManagedBoard) => void;
  },
): Router {
  const router = express.Router();
  const getBaseUrl = options?.getBaseUrl ?? (() => `http://127.0.0.1:${process.env.CANVAS_PORT || 4310}`);
  const getActualPort =
    options?.getActualPort ??
    (() => {
      try {
        const parsed = new URL(getBaseUrl());
        const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
        return Number.isInteger(port) && port > 0 ? port : Number(process.env.CANVAS_PORT || 4310);
      } catch {
        return Number(process.env.CANVAS_PORT || 4310);
      }
    });
  const bridgeToken = options?.bridgeToken ?? null;
  const capabilitySecret = options?.capabilitySecret ?? null;
  const resolveActor = (
    req: Request,
    bodyHint?: { role?: "human" | "agent"; agentName?: string },
    opts?: { allowUnauthenticatedInOrca?: boolean },
  ): ActorContext =>
    extractActor(req, bodyHint, bridgeToken, capabilitySecret, {
      ...opts,
      expectedPort: getActualPort(),
    });
  const assertBackingFileCleanForBoard = (boardId: string): void => {
    if (!isBoardManager(source)) return;
    try {
      source.assertBackingFileClean(boardId);
    } catch (err) {
      throw createRouteError(err instanceof Error ? err.message : "Backing file conflict", 409);
    }
  };
  const buildInternalPreviewUrl = (nodeId: string, revision: number, boardId: string): string => {
    const base = `${getBaseUrl()}/previews/${encodeURIComponent(nodeId)}?rev=${revision}&board=${encodeURIComponent(boardId)}`;
    if (!capabilitySecret) return base;
    const previewCap = issueCapabilityToken(capabilitySecret, {
      role: "agent",
      boardId,
      nodeId,
      agentName: "snapshot-baker",
      exp: Math.floor(Date.now() / 1000) + 60,
    });
    return `${base}&cap=${encodeURIComponent(previewCap)}`;
  };
  const fallbackStore = isBoardManager(source) ? null : source;
  const fallbackSnapshotCache = fallbackStore
    ? options?.snapshotCache ?? new SnapshotCache(fallbackStore.dataDir)
    : null;

  const assertBoardAdminAuthorized = (req: Request): void => {
    const actor = resolveActor(req);
    const explicitAgent =
      (actor.authenticatedByCapability && actor.role === "agent") || hasExplicitAgentMetadata(req);
    if (explicitAgent) {
      throw createRouteError("Agents are not permitted to create, activate, or delete boards.", 403);
    }
    if (bridgeToken) {
      const hasHumanCapability = Boolean(actor.authenticatedByCapability && actor.role === "human");
      if (!hasHumanCapability && !hasValidHumanSession(req, bridgeToken, capabilitySecret, getActualPort())) {
        throw createRouteError(
          "Valid X-Orca-Bridge-Token, session cookie, or signed human capability is required for board management.",
          401,
        );
      }
    }
    if (actor.role === "agent") {
      throw createRouteError("Agents are not permitted to create, activate, or delete boards.", 403);
    }
  };

  const resolveBoard = (
    req: Request,
    actor?: ActorContext,
  ): { store: CanvasStore; snapshotCache: SnapshotCache; boardId: string } => {
    const resolvedActor = actor ?? resolveActor(req);
    if (isBoardManager(source)) {
      const explicitRef = extractBoardRef(req);
      if (resolvedActor.boundBoardId) {
        const capBoard = source.findBoard(resolvedActor.boundBoardId);
        if (!capBoard) {
          throw createRouteError(`Board not found: ${resolvedActor.boundBoardId}`, 404);
        }
        if (explicitRef) {
          const expBoard = source.findBoard(explicitRef);
          if (!expBoard || expBoard.id !== capBoard.id) {
            throw createRouteError(
              `Access denied: capability is bound to board "${capBoard.id}" and cannot access "${explicitRef}".`,
              403,
            );
          }
        }
        options?.onBoardAccessed?.(capBoard);
        return { store: capBoard.store, snapshotCache: capBoard.snapshotCache, boardId: capBoard.id };
      }
      if (explicitRef) {
        const found = source.findBoard(explicitRef);
        if (!found) {
          throw createRouteError(`Board not found: ${explicitRef}`, 404);
        }
        options?.onBoardAccessed?.(found);
        return { store: found.store, snapshotCache: found.snapshotCache, boardId: found.id };
      }
      const envBoard = process.env.DESIGN_CANVAS_BOARD?.trim() || "";
      if (envBoard) {
        const envMatch = source.findBoard(envBoard);
        if (envMatch) {
          options?.onBoardAccessed?.(envMatch);
          return { store: envMatch.store, snapshotCache: envMatch.snapshotCache, boardId: envMatch.id };
        }
        throw createRouteError(`Board not found: ${envBoard}`, 404);
      }
      const managed = source.resolveBoard();
      options?.onBoardAccessed?.(managed);
      return { store: managed.store, snapshotCache: managed.snapshotCache, boardId: managed.id };
    }
    const explicitRef = extractBoardRef(req);
    const envBoard = process.env.DESIGN_CANVAS_BOARD?.trim() || "";
    const configuredRef = explicitRef || envBoard;
    if (configuredRef) {
      const singleDoc = fallbackStore!.getCanvas();
      const matchesSingle =
        configuredRef === fallbackStore!.boardId ||
        configuredRef === singleDoc.id ||
        configuredRef.toLowerCase() === singleDoc.name.trim().toLowerCase();
      if (!matchesSingle) {
        throw createRouteError(`Board not found: ${configuredRef}`, 404);
      }
    }
    return {
      store: fallbackStore!,
      snapshotCache: fallbackSnapshotCache!,
      boardId: fallbackStore!.boardId,
    };
  };

  router.get("/health", (req, res) => {
    try {
      const actor = resolveActor(req, undefined, { allowUnauthenticatedInOrca: true });
      resolveBoard(req, actor);
      res.json({ ok: true, status: "healthy" });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  // ==================== Multi-Board Management ====================

  router.get("/boards", (req, res) => {
    try {
      const actor = resolveActor(req);
      if (actor.role === "agent" && (actor.boundBoardId || actor.isHardBound)) {
        const { store, boardId } = resolveBoard(req, actor);
        const scopedDoc = store.getScopedCanvas(actor);
        const isIsolated =
          scopedDoc.focusSessions.length === 1 && scopedDoc.focusSessions[0]?.restrictionMode === "isolated";
        if (actor.boundBoardId || isIsolated) {
          res.json({
            activeBoardId: boardId,
            boards: [
              {
                id: boardId,
                name: scopedDoc.name,
                nodeCount: scopedDoc.nodes.length,
                openThreadCount: scopedDoc.threads.filter((t) => t.status === "open").length,
                focusSessionCount: scopedDoc.focusSessions.length,
                currentVersion: scopedDoc.currentVersion,
                updatedAt: scopedDoc.updatedAt,
                isActive: true,
              },
            ],
          });
          return;
        }
      }
      if (isBoardManager(source)) {
        res.json({
          activeBoardId: source.getActiveBoardId(),
          boards: source.listBoards(),
        });
        return;
      }
      const doc = fallbackStore!.getCanvas();
      res.json({
        activeBoardId: doc.id,
        boards: [
          {
            id: doc.id,
            name: doc.name,
            nodeCount: doc.nodes.length,
            openThreadCount: doc.threads.filter((t) => t.status === "open").length,
            focusSessionCount: doc.focusSessions.length,
            currentVersion: doc.currentVersion,
            updatedAt: doc.updatedAt,
            isActive: true,
          },
        ],
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post("/boards", (req, res) => {
    try {
      assertBoardAdminAuthorized(req);
      if (!isBoardManager(source) || source.isSingleStoreMode()) {
        res.status(400).json({ error: "Multi-board operations are unavailable in standalone single-board mode." });
        return;
      }
      const name = typeof req.body?.name === "string" && req.body.name.trim() ? req.body.name.trim() : undefined;
      const managed = source.createBoard({ name, setActive: req.body?.setActive !== false });
      options?.onBoardAccessed?.(managed);
      const doc = managed.store.getCanvas();
      res.status(201).json({
        id: managed.id,
        name: doc.name,
        document: doc,
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post("/boards/:id/activate", (req, res) => {
    try {
      assertBoardAdminAuthorized(req);
      if (!isBoardManager(source) || source.isSingleStoreMode()) {
        res.status(400).json({ error: "Multi-board operations are unavailable in standalone single-board mode." });
        return;
      }
      const existing = source.findBoard(req.params.id);
      if (!existing) {
        res.status(404).json({ error: `Board not found: ${req.params.id}` });
        return;
      }
      const managed = source.setActiveBoard(existing.id);
      options?.onBoardAccessed?.(managed);
      res.json({ activeBoardId: managed.id, document: managed.store.getCanvas() });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.delete("/boards/:id", (req, res) => {
    try {
      assertBoardAdminAuthorized(req);
      if (!isBoardManager(source) || source.isSingleStoreMode()) {
        res.status(400).json({ error: "Multi-board operations are unavailable in standalone single-board mode." });
        return;
      }
      const result = source.deleteBoard(req.params.id);
      if (!result.deleted) {
        res.status(404).json({ error: "Board not found" });
        return;
      }
      const next = source.resolveBoard(result.nextActiveBoardId);
      options?.onBoardAccessed?.(next);
      res.json({ deleted: true, activeBoardId: next.id, document: next.store.getCanvas() });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get("/canvas", (req, res) => {
    try {
      const { store } = resolveBoard(req);
      const actor = resolveActor(req);
      res.json(store.getCanvas(actor));
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.patch("/canvas", (req, res) => {
    const parsed = renameCanvasSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    let expectedVersion: number | undefined;
    if (req.body?.expectedVersion !== undefined) {
      const rawExpected = req.body.expectedVersion;
      if (typeof rawExpected !== "number" || !Number.isInteger(rawExpected) || rawExpected < 1) {
        res.status(400).json({ error: "expectedVersion must be a positive integer" });
        return;
      }
      expectedVersion = rawExpected;
    }
    try {
      const { store, boardId } = resolveBoard(req);
      const actor = resolveActor(req);
      assertBackingFileCleanForBoard(boardId);
      const updated = store.renameCanvas(parsed.data.name, actor, expectedVersion);
      res.json(updated);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post("/assets/upload", upload.single("file"), async (req, res) => {
    const tempPath = req.file?.path;
    try {
      if (!req.file || !tempPath) {
        res.status(400).json({ error: "Missing uploaded file under field 'file'" });
        return;
      }

      const { store, boardId } = resolveBoard(req);

      const isVideo = isVideoMimeOrExt(req.file.mimetype, req.file.originalname);
      const createdBy = (req.body?.createdBy === "agent" ? "agent" : "human") as "agent" | "human";
      const actor = resolveActor(req, { role: createdBy });
      assertBackingFileCleanForBoard(boardId);
      const commonParams = {
        filename: req.file.originalname || (isVideo ? "uploaded-video.mp4" : "pasted-image.png"),
        mimeType: req.file.mimetype,
        title: typeof req.body?.title === "string" && req.body.title.trim() ? req.body.title : undefined,
        description: typeof req.body?.description === "string" ? req.body.description : "",
        x: parseOptionalNumber(req.body?.x),
        y: parseOptionalNumber(req.body?.y),
        width: parseOptionalNumber(req.body?.width),
        height: parseOptionalNumber(req.body?.height),
        createdBy: actor.role,
        createdByName: actor.agentName,
      };

      if (isVideo) {
        const node = await store.addVideoNodeFromFile(
          {
            sourceFilePath: tempPath,
            ...commonParams,
            naturalWidth: parseOptionalNumber(req.body?.naturalWidth),
            naturalHeight: parseOptionalNumber(req.body?.naturalHeight),
            duration: parseOptionalNumber(req.body?.duration),
          },
          actor,
        );
        res.status(201).json(node);
        return;
      }

      const buffer = fs.readFileSync(tempPath);
      const node = await store.addImageNodeFromBuffer(
        {
          buffer,
          ...commonParams,
        },
        actor,
      );
      res.status(201).json(node);
    } catch (err) {
      handleRouteError(res, err, 500);
    } finally {
      if (tempPath && fs.existsSync(tempPath)) {
        try {
          fs.unlinkSync(tempPath);
        } catch {
          // Ignore temp cleanup error
        }
      }
    }
  });

  router.post("/nodes", async (req, res) => {
    try {
      const { store, boardId } = resolveBoard(req);
      if (req.body?.type === "image-from-path") {
        const parsed = createImageFromPathSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: parsed.error.flatten() });
          return;
        }
        const actor = resolveActor(req, { role: parsed.data.createdBy, agentName: parsed.data.createdByName });
        assertBackingFileCleanForBoard(boardId);
        const node = await store.addImageNodeFromPath(parsed.data, actor);
        if (actor.role === "agent") {
          store.emitAgentActivity("node:added", `${actor.agentName || "Agent"} added image "${node.title}"`, {
            nodeId: node.id,
            agentName: actor.agentName,
            actorId: actor.principalId,
          });
        }
        res.status(201).json(node);
        return;
      }

      if (req.body?.type === "video-from-path") {
        const parsed = createVideoFromPathSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: parsed.error.flatten() });
          return;
        }
        const actor = resolveActor(req, { role: parsed.data.createdBy, agentName: parsed.data.createdByName });
        assertBackingFileCleanForBoard(boardId);
        const node = await store.addVideoNodeFromPath(parsed.data, actor);
        if (actor.role === "agent") {
          store.emitAgentActivity("node:added", `${actor.agentName || "Agent"} added video "${node.title}"`, {
            nodeId: node.id,
            agentName: actor.agentName,
            actorId: actor.principalId,
          });
        }
        res.status(201).json(node);
        return;
      }

      if (req.body?.type === "web-preview") {
        const parsed = createWebPreviewNodeSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: parsed.error.flatten() });
          return;
        }
        const actor = resolveActor(req, { role: parsed.data.createdBy, agentName: parsed.data.createdByName });
        assertBackingFileCleanForBoard(boardId);
        const node = store.addWebPreviewNode(parsed.data, actor);
        if (actor.role === "agent") {
          store.emitAgentActivity(
            "node:added",
            `${actor.agentName || "Agent"} added website preview "${node.title}"`,
            { nodeId: node.id, agentName: actor.agentName, actorId: actor.principalId },
          );
        }
        res.status(201).json(node);
        return;
      }

      const parsed = createNoteNodeSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.flatten() });
        return;
      }
      const actor = resolveActor(req, { role: parsed.data.createdBy, agentName: parsed.data.createdByName });
      assertBackingFileCleanForBoard(boardId);
      const node = store.addNoteNode(parsed.data, actor);
      if (actor.role === "agent") {
        store.emitAgentActivity("node:added", `${actor.agentName || "Agent"} added note "${node.title}"`, {
          nodeId: node.id,
          agentName: actor.agentName,
          actorId: actor.principalId,
        });
      }
      res.status(201).json(node);
    } catch (err) {
      handleRouteError(res, err, 400);
    }
  });

  router.post("/nodes/batch-move", (req, res) => {
    const parsed = batchMoveNodesSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const { store, boardId } = resolveBoard(req);
      const actor = resolveActor(req);
      assertBackingFileCleanForBoard(boardId);
      const updated = store.batchMoveNodes(parsed.data.moves, actor);
      res.json({ nodes: updated });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.patch("/nodes/:id", (req, res) => {
    const parsed = updateNodeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const { store, snapshotCache, boardId } = resolveBoard(req);
      const actor = resolveActor(req);
      assertBackingFileCleanForBoard(boardId);
      const updated = store.updateNode(req.params.id, parsed.data, actor);
      if (!updated) {
        res.status(404).json({ error: "Node not found" });
        return;
      }
      if (
        updated.type === "web-preview" &&
        (parsed.data.source !== undefined ||
          parsed.data.sourcePatch !== undefined ||
          parsed.data.viewportPreset !== undefined ||
          parsed.data.viewportWidth !== undefined ||
          parsed.data.viewportHeight !== undefined ||
          parsed.data.bumpRevision)
      ) {
        snapshotCache.invalidateNode(updated.id);
      }
      res.json(updated);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.delete("/nodes/:id", (req, res) => {
    try {
      const { store, snapshotCache, boardId } = resolveBoard(req);
      const actor = resolveActor(req);
      assertBackingFileCleanForBoard(boardId);
      const ok = store.deleteNode(req.params.id, actor);
      if (!ok) {
        res.status(404).json({ error: "Node not found" });
        return;
      }
      snapshotCache.invalidateNode(req.params.id);
      res.status(204).end();
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get("/nodes/:id/snapshot", async (req, res) => {
    try {
      const { store, snapshotCache, boardId } = resolveBoard(req);
      const actor = resolveActor(req);
      const node = store.getNode(req.params.id, actor);
      if (!node || node.type !== "web-preview") {
        res.status(404).json({ error: "Web-preview node not found" });
        return;
      }
      const bakedRev = node.revision;
      res.setHeader("X-Canvas-Node-Revision", String(bakedRev));
      const hasRequestedRev = req.query.rev !== undefined && String(req.query.rev).trim() !== "";
      const requestedRev = hasRequestedRev ? Number(req.query.rev) : undefined;
      const revMatches =
        hasRequestedRev && requestedRev !== undefined && Number.isFinite(requestedRev) && requestedRev === bakedRev;
      const strictRev = req.query.strictRev === "1" || req.query.strictRev === "true";
      if (hasRequestedRev && !revMatches && strictRev) {
        res.setHeader("Cache-Control", "no-store");
        res.status(409).json({
          error: `Snapshot revision mismatch: requested rev ${String(req.query.rev)}, current node is rev ${bakedRev}`,
          requestedRevision: requestedRev,
          currentRevision: bakedRev,
        });
        return;
      }

      const targetUrl =
        node.source.kind === "url"
          ? node.source.url
          : buildInternalPreviewUrl(node.id, bakedRev, boardId);
      const forceRefresh = req.query.refresh === "1" || req.query.refresh === "true";
      const result = await snapshotCache.getOrBakeSnapshot({
        node,
        targetUrl,
        forceRefresh,
      });
      const latestNode = store.getNode(req.params.id, actor);
      const latestRev = latestNode?.type === "web-preview" ? latestNode.revision : bakedRev;
      if (strictRev && ((hasRequestedRev && requestedRev !== latestRev) || latestRev !== bakedRev)) {
        res.setHeader("X-Canvas-Node-Revision", String(latestRev));
        res.setHeader("Cache-Control", "no-store");
        res.status(409).json({
          error: `Snapshot revision changed during bake: baked rev ${bakedRev}, current node is rev ${latestRev}`,
          requestedRevision: requestedRev,
          bakedRevision: bakedRev,
          currentRevision: latestRev,
        });
        return;
      }
      const revStillMatches =
        hasRequestedRev && requestedRev !== undefined && Number.isFinite(requestedRev) && requestedRev === bakedRev && latestRev === bakedRev;
      // NEVER tag old baked bytes with a newer revision header
      res.setHeader("X-Canvas-Node-Revision", String(bakedRev));
      res.setHeader("Content-Type", "image/png");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("X-Snapshot-Cache", result.fromCache ? "HIT" : "MISS");
      if (!forceRefresh && revStillMatches) {
        res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
      } else {
        res.setHeader("Cache-Control", "no-store");
      }
      res.send(result.buffer);
    } catch (err) {
      handleRouteError(res, err, 500);
    }
  });

  router.get("/nodes/:id/annotated", async (req, res) => {
    try {
      const { store, snapshotCache, boardId } = resolveBoard(req);
      const actor = resolveActor(req);
      const node = store.getNode(req.params.id, actor);
      if (!node || (node.type !== "image" && node.type !== "video" && node.type !== "web-preview")) {
        res.status(404).json({ error: "Image, video, or web-preview node not found" });
        return;
      }
      const sendAnnotatedResponse = (result: { buffer: Buffer; mimeType: string }) => {
        res.setHeader("Content-Type", result.mimeType);
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Content-Type-Options", "nosniff");
        if (result.mimeType !== "image/png") {
          res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; sandbox");
        }
        res.send(result.buffer);
      };

      const includePins = req.query.pins !== "false";
      if (node.type === "image") {
        const { buffer: rawBuffer } = store.readContainedAssetBuffer(path.basename(node.assetUrl));
        const result = await renderAnnotatedImage({
          rawBuffer,
          node,
          threads: store.getThreadsForNode(node.id, actor),
          includePins,
        });
        sendAnnotatedResponse(result);
        return;
      }

      if (node.type === "video") {
        const requestedTs = parseOptionalNumber(req.query.t);
        let frameBuffer: Buffer | null = null;
        if (requestedTs !== undefined && requestedTs >= 0) {
          frameBuffer = await store.extractContainedVideoFrame(node, requestedTs);
        }
        if (!frameBuffer) {
          if (node.posterUrl) {
            try {
              frameBuffer = store.readContainedAssetBuffer(path.basename(node.posterUrl)).buffer;
            } catch {
              frameBuffer = null;
            }
          }
          if (!frameBuffer) {
            frameBuffer = await store.extractContainedVideoFrame(node, 0);
          }
        }
        if (!frameBuffer) {
          res.status(404).json({ error: "Video frame preview unavailable (ffmpeg not found or unreadable video)" });
          return;
        }
        const result = await renderAnnotatedBuffer({
          rawBuffer: frameBuffer,
          nodeId: node.id,
          fallbackWidth: node.naturalWidth,
          fallbackHeight: node.naturalHeight,
          fallbackMimeType: "image/png",
          threads: store.getThreadsForNode(node.id, actor),
          includePins,
        });
        sendAnnotatedResponse(result);
        return;
      }

      const targetUrl =
        node.source.kind === "url"
          ? node.source.url
          : buildInternalPreviewUrl(node.id, node.revision, boardId);
      const forceRefresh = req.query.fresh === "true" || req.query.fresh === "1";
      const shot = await snapshotCache.getOrBakeSnapshot({
        node,
        targetUrl,
        forceRefresh,
      });
      const result = await renderAnnotatedBuffer({
        rawBuffer: shot.buffer,
        nodeId: node.id,
        fallbackWidth: shot.width,
        fallbackHeight: shot.height,
        fallbackMimeType: "image/png",
        threads: store.getThreadsForNode(node.id, actor),
        includePins,
      });
      sendAnnotatedResponse(result);
    } catch (err) {
      handleRouteError(res, err, 500);
    }
  });

  router.post("/groups", (req, res) => {
    const parsed = createGroupSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const { store, boardId } = resolveBoard(req);
      const actor = resolveActor(req, { role: parsed.data.createdBy, agentName: parsed.data.createdByName });
      assertBackingFileCleanForBoard(boardId);
      const group = store.addGroup(parsed.data, actor);
      if (actor.role === "agent") {
        store.emitAgentActivity("group:added", `${actor.agentName || "Agent"} added group "${group.title}"`, {
          groupId: group.id,
          agentName: actor.agentName,
          actorId: actor.principalId,
        });
      }
      res.status(201).json(group);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.patch("/groups/:id", (req, res) => {
    const parsed = updateGroupSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const { store, boardId } = resolveBoard(req);
      const actor = resolveActor(req);
      assertBackingFileCleanForBoard(boardId);
      const updated = store.updateGroup(req.params.id, parsed.data, actor);
      if (!updated) {
        res.status(404).json({ error: "Group not found" });
        return;
      }
      res.json(updated);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.delete("/groups/:id", (req, res) => {
    try {
      const { store, snapshotCache, boardId } = resolveBoard(req);
      const actor = resolveActor(req);
      assertBackingFileCleanForBoard(boardId);
      const deleteMembers = req.query.deleteMembers === "true" || req.query.deleteMembers === "1";
      const memberIds = deleteMembers ? store.getNodesInGroup(req.params.id, actor).map((n) => n.id) : [];
      const ok = store.deleteGroup(req.params.id, { deleteMembers }, actor);
      if (!ok) {
        res.status(404).json({ error: "Group not found" });
        return;
      }
      for (const id of memberIds) {
        snapshotCache.invalidateNode(id);
      }
      res.status(204).end();
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  // ==================== Named Focus Sessions ====================

  router.get("/focus-sessions", (req, res) => {
    try {
      const { store } = resolveBoard(req);
      const actor = resolveActor(req);
      res.json(store.listFocusSessions(actor));
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post("/focus-sessions", (req, res) => {
    const parsed = createFocusSessionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const { store, boardId } = resolveBoard(req);
      const actor = resolveActor(req);
      assertBackingFileCleanForBoard(boardId);
      const created = store.createFocusSession(parsed.data, actor);
      res.status(201).json(created);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get("/focus-sessions/:ref", (req, res) => {
    try {
      const { store } = resolveBoard(req);
      const actor = resolveActor(req);
      const session = store.getFocusSession(req.params.ref, actor);
      if (!session) {
        res.status(404).json({ error: `Focus session not found: ${req.params.ref}` });
        return;
      }
      res.json(session);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.patch("/focus-sessions/:ref", (req, res) => {
    const parsed = updateFocusSessionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const { store, boardId } = resolveBoard(req);
      const actor = resolveActor(req);
      assertBackingFileCleanForBoard(boardId);
      const updated = store.updateFocusSession(req.params.ref, parsed.data, actor);
      if (!updated) {
        res.status(404).json({ error: `Focus session not found: ${req.params.ref}` });
        return;
      }
      res.json(updated);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post("/focus-sessions/:ref/toggle", (req, res) => {
    const parsed = toggleFocusSessionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const { store, boardId } = resolveBoard(req);
      const actor = resolveActor(req);
      assertBackingFileCleanForBoard(boardId);
      const updated = store.toggleFocusSessionItems(req.params.ref, parsed.data, actor);
      if (!updated) {
        res.status(404).json({ error: `Focus session not found: ${req.params.ref}` });
        return;
      }
      res.json(updated);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.delete("/focus-sessions/:ref", (req, res) => {
    try {
      const { store, boardId } = resolveBoard(req);
      const actor = resolveActor(req);
      assertBackingFileCleanForBoard(boardId);
      const ok = store.deleteFocusSession(req.params.ref, actor);
      if (!ok) {
        res.status(404).json({ error: `Focus session not found: ${req.params.ref}` });
        return;
      }
      res.status(204).end();
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  // Legacy single-focus endpoints (operate on ?session=<ref> or active focus session)
  router.get("/focus", (req, res) => {
    try {
      const { store } = resolveBoard(req);
      const actor = resolveActor(req);
      const sessionRef = typeof req.query.session === "string" ? req.query.session : undefined;
      if (sessionRef) {
        const s = store.getFocusSession(sessionRef, actor);
        if (!s) {
          res.status(404).json({ error: `Focus session not found: ${sessionRef}` });
          return;
        }
        res.json({ nodeIds: s.nodeIds, groupIds: s.groupIds, note: s.note, updatedAt: s.updatedAt });
        return;
      }
      res.json(store.getFocus(actor));
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.put("/focus", (req, res) => {
    const parsed = setFocusSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const { store, boardId } = resolveBoard(req);
      const actor = resolveActor(req);
      assertBackingFileCleanForBoard(boardId);
      const focus = store.setFocus(parsed.data, actor);
      res.json(focus);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post("/focus/toggle", (req, res) => {
    const parsed = toggleFocusSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const { store, boardId } = resolveBoard(req);
      const actor = resolveActor(req);
      assertBackingFileCleanForBoard(boardId);
      const focus = store.toggleFocus(parsed.data, actor);
      res.json(focus);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.delete("/focus", (req, res) => {
    try {
      const { store, boardId } = resolveBoard(req);
      const actor = resolveActor(req);
      assertBackingFileCleanForBoard(boardId);
      const sessionRef = typeof req.query.session === "string" ? req.query.session : undefined;
      const focus = store.clearFocus(sessionRef, actor);
      res.json(focus);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  // ==================== Comment Threads ====================

  router.post("/threads", (req, res) => {
    const parsed = createThreadSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const { store, boardId } = resolveBoard(req);
      const actor = resolveActor(req, { role: parsed.data.author, agentName: parsed.data.authorName });
      assertBackingFileCleanForBoard(boardId);
      const thread = store.createThread(parsed.data, actor);
      if (actor.role === "agent") {
        store.emitAgentActivity(
          "thread:created",
          `${actor.agentName || "Agent"} dropped comment pin #${thread.pinNumber}`,
          {
            threadId: thread.id,
            nodeId: thread.anchor.kind === "node-point" ? thread.anchor.nodeId : undefined,
            agentName: actor.agentName,
            actorId: actor.principalId,
          },
        );
      }
      res.status(201).json(thread);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post("/threads/:id/messages", (req, res) => {
    const parsed = createMessageSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const { store, boardId } = resolveBoard(req);
      const actor = resolveActor(req, { role: parsed.data.author, agentName: parsed.data.authorName });
      assertBackingFileCleanForBoard(boardId);
      const updated = store.replyToThread(req.params.id, parsed.data, actor);
      if (!updated) {
        res.status(404).json({ error: "Thread not found" });
        return;
      }
      if (actor.role === "agent") {
        store.emitAgentActivity(
          "thread:replied",
          `${actor.agentName || "Agent"} replied to pin #${updated.pinNumber}`,
          {
            threadId: updated.id,
            nodeId: updated.anchor.kind === "node-point" ? updated.anchor.nodeId : undefined,
            agentName: actor.agentName,
            actorId: actor.principalId,
          },
        );
      }
      res.status(201).json(updated);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.patch("/threads/:id", (req, res) => {
    const parsed = updateThreadSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const { store, boardId } = resolveBoard(req);
      const actor = resolveActor(req);
      assertBackingFileCleanForBoard(boardId);
      const updated = store.updateThread(req.params.id, parsed.data, actor);
      if (!updated) {
        res.status(404).json({ error: "Thread not found" });
        return;
      }
      res.json(updated);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.delete("/threads/:id", (req, res) => {
    try {
      const { store, boardId } = resolveBoard(req);
      const actor = resolveActor(req);
      assertBackingFileCleanForBoard(boardId);
      const ok = store.deleteThread(req.params.id, actor);
      if (!ok) {
        res.status(404).json({ error: "Thread not found" });
        return;
      }
      res.status(204).end();
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  // ==================== Version History & Revert ====================

  router.get("/history", (req, res) => {
    try {
      const { store } = resolveBoard(req);
      const actor = resolveActor(req);
      const role = req.query.role === "human" || req.query.role === "agent" ? req.query.role : undefined;
      const result = store.listHistory(
        {
          limit: parseOptionalNumber(req.query.limit),
          offset: parseOptionalNumber(req.query.offset),
          actorName: typeof req.query.actor === "string" && req.query.actor.trim() ? req.query.actor : undefined,
          role,
          focusSessionId:
            typeof req.query.focusSessionId === "string" && req.query.focusSessionId.trim()
              ? req.query.focusSessionId
              : undefined,
          entityId:
            typeof req.query.entityId === "string" && req.query.entityId.trim() ? req.query.entityId : undefined,
          checkpointsOnly: req.query.checkpointsOnly === "true" || req.query.checkpointsOnly === "1",
        },
        actor,
      );
      res.json(result);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get("/history/compare", (req, res) => {
    try {
      const { store } = resolveBoard(req);
      const from = parseOptionalNumber(req.query.from);
      const to = parseOptionalNumber(req.query.to);
      if (from === undefined || to === undefined) {
        res.status(400).json({ error: "Query parameters 'from' and 'to' version numbers are required" });
        return;
      }
      const actor = resolveActor(req);
      const result = store.compareVersions(from, to, actor);
      res.json(result);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get("/history/:version", (req, res) => {
    try {
      const { store } = resolveBoard(req);
      const version = Number(req.params.version);
      if (!Number.isInteger(version) || version < 1) {
        res.status(400).json({ error: "Invalid version number" });
        return;
      }
      const includeSnapshot = req.query.includeSnapshot === "true" || req.query.includeSnapshot === "1";
      const actor = resolveActor(req);
      const detail = store.getVersion(version, { includeSnapshot }, actor);
      if (!detail) {
        res.status(404).json({ error: `Version v${version} not found` });
        return;
      }
      res.json(detail);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post("/history/checkpoints", (req, res) => {
    const parsed = createCheckpointSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const { store, boardId } = resolveBoard(req);
      const actor = resolveActor(req);
      assertBackingFileCleanForBoard(boardId);
      const checkpoint = store.createCheckpoint(parsed.data, actor);
      if (actor.role === "agent") {
        store.emitAgentActivity(
          "checkpoint:created",
          `${actor.agentName || "Agent"} saved checkpoint "${parsed.data.label}" (v${checkpoint.version})`,
          { agentName: actor.agentName, actorId: actor.principalId, version: checkpoint.version },
        );
      }
      res.status(201).json(checkpoint);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.post("/history/:version/revert", (req, res) => {
    const version = Number(req.params.version);
    if (!Number.isInteger(version) || version < 1) {
      res.status(400).json({ error: "Invalid version number" });
      return;
    }
    const parsed = revertVersionSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const { store, snapshotCache, boardId } = resolveBoard(req);
      const actor = resolveActor(req);
      assertBackingFileCleanForBoard(boardId);
      const result = store.revertVersion(version, parsed.data, actor);
      for (const id of result.affectedWebPreviewIds) {
        snapshotCache.invalidateNode(id);
      }
      if (actor.role === "agent") {
        store.emitAgentActivity(
          "version:reverted",
          `${actor.agentName || "Agent"} reverted v${version} (${parsed.data.mode}) → v${result.version.version}`,
          { agentName: actor.agentName, actorId: actor.principalId, version: result.version.version },
        );
      }
      res.json({
        version: result.version,
        document: result.document,
        affectedWebPreviewIds: result.affectedWebPreviewIds,
        skippedConflicts: result.skippedConflicts,
        conflicts: result.conflicts,
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get("/export/context", (req, res) => {
    try {
      const { store } = resolveBoard(req);
      const actor = resolveActor(req);
      const focusRef = typeof req.query.focus === "string" && req.query.focus.trim() ? req.query.focus : undefined;
      const document = store.getCanvas(actor);
      const markdown = store.buildAgentMarkdownContext(actor, focusRef);
      res.json({
        markdown,
        document,
        dataDir: store.dataDir,
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  return router;
}
