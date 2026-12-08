import fs from "node:fs";
import os from "node:os";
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
import type { BoardManager } from "./board-manager.js";
import { renderAnnotatedBuffer, renderAnnotatedImage } from "./annotator.js";
import { SnapshotCache } from "./snapshot-cache.js";
import { extractVideoFrameBuffer, isVideoMimeOrExt } from "./video-meta.js";
import { SandboxError, type ActorContext } from "./sandbox.js";

const upload = multer({
  dest: os.tmpdir(),
  limits: { fileSize: 250 * 1024 * 1024 },
});

function parseOptionalNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const num = Number(value);
  return Number.isFinite(num) ? num : undefined;
}

function extractActor(req: Request, bodyHint?: { role?: "human" | "agent"; agentName?: string }): ActorContext {
  const actorHeader = req.header("x-canvas-actor")?.trim().toLowerCase();
  const focusHeader = req.header("x-canvas-focus")?.trim() || undefined;
  const softFocusHeader = req.header("x-canvas-focus-requested")?.trim() || undefined;
  const agentHeader = req.header("x-canvas-agent")?.trim() || undefined;

  const isAgent =
    actorHeader === "agent" ||
    Boolean(focusHeader) ||
    Boolean(agentHeader) ||
    bodyHint?.role === "agent";

  return {
    role: isAgent ? "agent" : "human",
    agentName: agentHeader || bodyHint?.agentName || (isAgent ? "Design Agent" : "You"),
    boundFocusSession: focusHeader,
    requestedFocusSession: softFocusHeader,
    isHardBound: Boolean(focusHeader),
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
  options?: { getBaseUrl?: () => string; snapshotCache?: SnapshotCache },
): Router {
  const router = express.Router();
  const getBaseUrl = options?.getBaseUrl ?? (() => `http://127.0.0.1:${process.env.CANVAS_PORT || 4310}`);
  const fallbackStore = isBoardManager(source) ? null : source;
  const fallbackSnapshotCache = fallbackStore
    ? options?.snapshotCache ?? new SnapshotCache(fallbackStore.dataDir)
    : null;

  const resolveBoard = (req: Request): { store: CanvasStore; snapshotCache: SnapshotCache; boardId: string } => {
    if (isBoardManager(source)) {
      const managed = source.resolveBoard(extractBoardRef(req));
      return { store: managed.store, snapshotCache: managed.snapshotCache, boardId: managed.id };
    }
    return {
      store: fallbackStore!,
      snapshotCache: fallbackSnapshotCache!,
      boardId: fallbackStore!.boardId,
    };
  };

  router.get("/health", (req, res) => {
    const { store, boardId } = resolveBoard(req);
    res.json({ ok: true, boardId, dataDir: store.dataDir });
  });

  // ==================== Multi-Board Management ====================

  router.get("/boards", (_req, res) => {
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
  });

  router.post("/boards", (req, res) => {
    if (!isBoardManager(source)) {
      res.status(400).json({ error: "Multi-board creation is only enabled in multi-board/Orca mode." });
      return;
    }
    try {
      const name = typeof req.body?.name === "string" && req.body.name.trim() ? req.body.name.trim() : undefined;
      const managed = source.createBoard({ name, setActive: req.body?.setActive !== false });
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
    if (!isBoardManager(source)) {
      res.json({ activeBoardId: fallbackStore!.getCanvas().id });
      return;
    }
    try {
      const managed = source.setActiveBoard(req.params.id);
      res.json({ activeBoardId: managed.id, document: managed.store.getCanvas() });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.delete("/boards/:id", (req, res) => {
    if (!isBoardManager(source)) {
      res.status(400).json({ error: "Cannot delete the sole board in standalone mode." });
      return;
    }
    try {
      const result = source.deleteBoard(req.params.id);
      if (!result.deleted) {
        res.status(404).json({ error: "Board not found" });
        return;
      }
      const next = source.resolveBoard(result.nextActiveBoardId);
      res.json({ deleted: true, activeBoardId: next.id, document: next.store.getCanvas() });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get("/canvas", (req, res) => {
    try {
      const { store } = resolveBoard(req);
      const actor = extractActor(req);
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
    try {
      const { store } = resolveBoard(req);
      const actor = extractActor(req);
      const updated = store.renameCanvas(parsed.data.name, actor);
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

      const { store } = resolveBoard(req);

      const isVideo = isVideoMimeOrExt(req.file.mimetype, req.file.originalname);
      const createdBy = (req.body?.createdBy === "agent" ? "agent" : "human") as "agent" | "human";
      const actor = extractActor(req, { role: createdBy });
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
      const { store } = resolveBoard(req);
      if (req.body?.type === "image-from-path") {
        const parsed = createImageFromPathSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: parsed.error.flatten() });
          return;
        }
        const actor = extractActor(req, { role: parsed.data.createdBy, agentName: parsed.data.createdByName });
        const node = await store.addImageNodeFromPath(parsed.data, actor);
        if (actor.role === "agent") {
          store.emitAgentActivity("node:added", `${actor.agentName || "Agent"} added image "${node.title}"`, {
            nodeId: node.id,
            agentName: actor.agentName,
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
        const actor = extractActor(req, { role: parsed.data.createdBy, agentName: parsed.data.createdByName });
        const node = await store.addVideoNodeFromPath(parsed.data, actor);
        if (actor.role === "agent") {
          store.emitAgentActivity("node:added", `${actor.agentName || "Agent"} added video "${node.title}"`, {
            nodeId: node.id,
            agentName: actor.agentName,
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
        const actor = extractActor(req, { role: parsed.data.createdBy, agentName: parsed.data.createdByName });
        const node = store.addWebPreviewNode(parsed.data, actor);
        if (actor.role === "agent") {
          store.emitAgentActivity(
            "node:added",
            `${actor.agentName || "Agent"} added website preview "${node.title}"`,
            { nodeId: node.id, agentName: actor.agentName },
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
      const actor = extractActor(req, { role: parsed.data.createdBy, agentName: parsed.data.createdByName });
      const node = store.addNoteNode(parsed.data, actor);
      if (actor.role === "agent") {
        store.emitAgentActivity("node:added", `${actor.agentName || "Agent"} added note "${node.title}"`, {
          nodeId: node.id,
          agentName: actor.agentName,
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
      const { store } = resolveBoard(req);
      const actor = extractActor(req);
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
      const { store, snapshotCache } = resolveBoard(req);
      const actor = extractActor(req);
      const updated = store.updateNode(req.params.id, parsed.data, actor);
      if (!updated) {
        res.status(404).json({ error: "Node not found" });
        return;
      }
      if (
        updated.type === "web-preview" &&
        (parsed.data.source !== undefined ||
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
      const { store, snapshotCache } = resolveBoard(req);
      const actor = extractActor(req);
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
      const actor = extractActor(req);
      const node = store.getNode(req.params.id, actor);
      if (!node || node.type !== "web-preview") {
        res.status(404).json({ error: "Web-preview node not found" });
        return;
      }
      const targetUrl =
        node.source.kind === "url"
          ? node.source.url
          : `${getBaseUrl()}/previews/${encodeURIComponent(node.id)}?rev=${node.revision}&board=${encodeURIComponent(boardId)}`;
      const forceRefresh = req.query.refresh === "1" || req.query.refresh === "true";
      const result = await snapshotCache.getOrBakeSnapshot({
        node,
        targetUrl,
        forceRefresh,
      });
      res.setHeader("Content-Type", "image/png");
      res.setHeader("X-Snapshot-Cache", result.fromCache ? "HIT" : "MISS");
      if (!forceRefresh && req.query.rev) {
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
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
      const actor = extractActor(req);
      const node = store.getNode(req.params.id, actor);
      if (!node || (node.type !== "image" && node.type !== "video" && node.type !== "web-preview")) {
        res.status(404).json({ error: "Image, video, or web-preview node not found" });
        return;
      }
      const includePins = req.query.pins !== "false";
      if (node.type === "image") {
        const result = await renderAnnotatedImage({
          diskPath: store.getAssetDiskPath(node),
          node,
          threads: store.getThreadsForNode(node.id, actor),
          includePins,
        });
        res.setHeader("Content-Type", result.mimeType);
        res.setHeader("Cache-Control", "no-store");
        res.send(result.buffer);
        return;
      }

      if (node.type === "video") {
        const requestedTs = parseOptionalNumber(req.query.t);
        let frameBuffer: Buffer | null = null;
        if (requestedTs !== undefined && requestedTs >= 0) {
          frameBuffer = await extractVideoFrameBuffer(store.getAssetDiskPath(node), requestedTs);
        }
        if (!frameBuffer) {
          const posterPath = store.getPosterDiskPath(node);
          if (posterPath && fs.existsSync(posterPath)) {
            frameBuffer = fs.readFileSync(posterPath);
          } else {
            frameBuffer = await extractVideoFrameBuffer(store.getAssetDiskPath(node), 0);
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
        res.setHeader("Content-Type", result.mimeType);
        res.setHeader("Cache-Control", "no-store");
        res.send(result.buffer);
        return;
      }

      const targetUrl =
        node.source.kind === "url"
          ? node.source.url
          : `${getBaseUrl()}/previews/${encodeURIComponent(node.id)}?rev=${node.revision}&board=${encodeURIComponent(boardId)}`;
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
      res.setHeader("Content-Type", result.mimeType);
      res.setHeader("Cache-Control", "no-store");
      res.send(result.buffer);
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
      const { store } = resolveBoard(req);
      const actor = extractActor(req, { role: parsed.data.createdBy, agentName: parsed.data.createdByName });
      const group = store.addGroup(parsed.data, actor);
      if (actor.role === "agent") {
        store.emitAgentActivity("group:added", `${actor.agentName || "Agent"} added group "${group.title}"`, {
          groupId: group.id,
          agentName: actor.agentName,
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
      const { store } = resolveBoard(req);
      const actor = extractActor(req);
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
      const { store, snapshotCache } = resolveBoard(req);
      const actor = extractActor(req);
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
      const actor = extractActor(req);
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
      const { store } = resolveBoard(req);
      const actor = extractActor(req);
      const created = store.createFocusSession(parsed.data, actor);
      res.status(201).json(created);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get("/focus-sessions/:ref", (req, res) => {
    try {
      const { store } = resolveBoard(req);
      const actor = extractActor(req);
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
      const { store } = resolveBoard(req);
      const actor = extractActor(req);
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
      const { store } = resolveBoard(req);
      const actor = extractActor(req);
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
      const { store } = resolveBoard(req);
      const actor = extractActor(req);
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
      const actor = extractActor(req);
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
      const { store } = resolveBoard(req);
      const actor = extractActor(req);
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
      const { store } = resolveBoard(req);
      const actor = extractActor(req);
      const focus = store.toggleFocus(parsed.data, actor);
      res.json(focus);
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.delete("/focus", (req, res) => {
    try {
      const { store } = resolveBoard(req);
      const actor = extractActor(req);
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
      const { store } = resolveBoard(req);
      const actor = extractActor(req, { role: parsed.data.author, agentName: parsed.data.authorName });
      const thread = store.createThread(parsed.data, actor);
      if (actor.role === "agent") {
        store.emitAgentActivity(
          "thread:created",
          `${actor.agentName || "Agent"} dropped comment pin #${thread.pinNumber}`,
          {
            threadId: thread.id,
            nodeId: thread.anchor.kind === "node-point" ? thread.anchor.nodeId : undefined,
            agentName: actor.agentName,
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
      const { store } = resolveBoard(req);
      const actor = extractActor(req, { role: parsed.data.author, agentName: parsed.data.authorName });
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
      const { store } = resolveBoard(req);
      const actor = extractActor(req);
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
      const { store } = resolveBoard(req);
      const actor = extractActor(req);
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
      const actor = extractActor(req);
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
      const actor = extractActor(req);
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
      const actor = extractActor(req);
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
      const { store } = resolveBoard(req);
      const actor = extractActor(req);
      const checkpoint = store.createCheckpoint(parsed.data, actor);
      if (actor.role === "agent") {
        store.emitAgentActivity(
          "checkpoint:created",
          `${actor.agentName || "Agent"} saved checkpoint "${parsed.data.label}" (v${checkpoint.version})`,
          { agentName: actor.agentName, version: checkpoint.version },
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
      const { store, snapshotCache } = resolveBoard(req);
      const actor = extractActor(req);
      const result = store.revertVersion(version, parsed.data, actor);
      for (const id of result.affectedWebPreviewIds) {
        snapshotCache.invalidateNode(id);
      }
      if (actor.role === "agent") {
        store.emitAgentActivity(
          "version:reverted",
          `${actor.agentName || "Agent"} reverted v${version} (${parsed.data.mode}) → v${result.version.version}`,
          { agentName: actor.agentName, version: result.version.version },
        );
      }
      res.json({
        version: result.version,
        document: result.document,
        affectedWebPreviewIds: result.affectedWebPreviewIds,
      });
    } catch (err) {
      handleRouteError(res, err);
    }
  });

  router.get("/export/context", (req, res) => {
    try {
      const { store } = resolveBoard(req);
      const actor = extractActor(req);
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
