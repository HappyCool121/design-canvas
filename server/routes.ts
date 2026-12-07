import fs from "node:fs";
import os from "node:os";
import express, { type Router } from "express";
import multer from "multer";
import {
  batchMoveNodesSchema,
  createGroupSchema,
  createImageFromPathSchema,
  createMessageSchema,
  createNoteNodeSchema,
  createThreadSchema,
  createVideoFromPathSchema,
  createWebPreviewNodeSchema,
  renameCanvasSchema,
  setFocusSchema,
  toggleFocusSchema,
  updateGroupSchema,
  updateNodeSchema,
  updateThreadSchema,
} from "../shared/schemas.js";
import type { CanvasStore } from "./store.js";
import { renderAnnotatedBuffer, renderAnnotatedImage } from "./annotator.js";
import { SnapshotCache } from "./snapshot-cache.js";
import { extractVideoFrameBuffer, isVideoMimeOrExt } from "./video-meta.js";

const upload = multer({
  dest: os.tmpdir(),
  limits: { fileSize: 250 * 1024 * 1024 },
});

function parseOptionalNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const num = Number(value);
  return Number.isFinite(num) ? num : undefined;
}

export function createApiRouter(
  store: CanvasStore,
  options?: { getBaseUrl?: () => string; snapshotCache?: SnapshotCache },
): Router {
  const router = express.Router();
  const getBaseUrl = options?.getBaseUrl ?? (() => `http://127.0.0.1:${process.env.CANVAS_PORT || 4310}`);
  const snapshotCache = options?.snapshotCache ?? new SnapshotCache(store.dataDir);

  router.get("/health", (_req, res) => {
    res.json({ ok: true, dataDir: store.dataDir });
  });

  router.get("/canvas", (_req, res) => {
    res.json(store.getCanvas());
  });

  router.patch("/canvas", (req, res) => {
    const parsed = renameCanvasSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    const updated = store.renameCanvas(parsed.data.name);
    res.json(updated);
  });

  router.post("/assets/upload", upload.single("file"), async (req, res) => {
    const tempPath = req.file?.path;
    try {
      if (!req.file || !tempPath) {
        res.status(400).json({ error: "Missing uploaded file under field 'file'" });
        return;
      }

      const isVideo = isVideoMimeOrExt(req.file.mimetype, req.file.originalname);
      const commonParams = {
        filename: req.file.originalname || (isVideo ? "uploaded-video.mp4" : "pasted-image.png"),
        mimeType: req.file.mimetype,
        title: typeof req.body?.title === "string" && req.body.title.trim() ? req.body.title : undefined,
        description: typeof req.body?.description === "string" ? req.body.description : "",
        x: parseOptionalNumber(req.body?.x),
        y: parseOptionalNumber(req.body?.y),
        width: parseOptionalNumber(req.body?.width),
        height: parseOptionalNumber(req.body?.height),
        createdBy: (req.body?.createdBy === "agent" ? "agent" : "human") as "agent" | "human",
      };

      if (isVideo) {
        const node = await store.addVideoNodeFromFile({
          sourceFilePath: tempPath,
          ...commonParams,
          naturalWidth: parseOptionalNumber(req.body?.naturalWidth),
          naturalHeight: parseOptionalNumber(req.body?.naturalHeight),
          duration: parseOptionalNumber(req.body?.duration),
        });
        res.status(201).json(node);
        return;
      }

      const buffer = fs.readFileSync(tempPath);
      const node = await store.addImageNodeFromBuffer({
        buffer,
        ...commonParams,
      });
      res.status(201).json(node);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : "Upload failed" });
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
      if (req.body?.type === "image-from-path") {
        const parsed = createImageFromPathSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: parsed.error.flatten() });
          return;
        }
        const node = await store.addImageNodeFromPath(parsed.data);
        if (parsed.data.createdBy === "agent") {
          store.emitAgentActivity("node:added", `Added image "${node.title}"`, { nodeId: node.id });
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
        const node = await store.addVideoNodeFromPath(parsed.data);
        if (parsed.data.createdBy === "agent") {
          store.emitAgentActivity("node:added", `Added video "${node.title}"`, { nodeId: node.id });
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
        const node = store.addWebPreviewNode(parsed.data);
        if (parsed.data.createdBy === "agent") {
          store.emitAgentActivity("node:added", `Added website preview "${node.title}"`, {
            nodeId: node.id,
          });
        }
        res.status(201).json(node);
        return;
      }

      const parsed = createNoteNodeSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.flatten() });
        return;
      }
      const node = store.addNoteNode(parsed.data);
      if (parsed.data.createdBy === "agent") {
        store.emitAgentActivity("node:added", `Added note "${node.title}"`, { nodeId: node.id });
      }
      res.status(201).json(node);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Failed to create node" });
    }
  });

  router.post("/nodes/batch-move", (req, res) => {
    const parsed = batchMoveNodesSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    const updated = store.batchMoveNodes(parsed.data.moves);
    res.json({ nodes: updated });
  });

  router.patch("/nodes/:id", (req, res) => {
    const parsed = updateNodeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    const updated = store.updateNode(req.params.id, parsed.data);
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
  });

  router.delete("/nodes/:id", (req, res) => {
    const ok = store.deleteNode(req.params.id);
    if (!ok) {
      res.status(404).json({ error: "Node not found" });
      return;
    }
    snapshotCache.invalidateNode(req.params.id);
    res.status(204).end();
  });

  router.get("/nodes/:id/snapshot", async (req, res) => {
    const node = store.getNode(req.params.id);
    if (!node || node.type !== "web-preview") {
      res.status(404).json({ error: "Web-preview node not found" });
      return;
    }
    try {
      const targetUrl =
        node.source.kind === "url"
          ? node.source.url
          : `${getBaseUrl()}/previews/${encodeURIComponent(node.id)}?rev=${node.revision}`;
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
      res.status(500).json({ error: err instanceof Error ? err.message : "Failed to bake snapshot" });
    }
  });

  router.get("/nodes/:id/annotated", async (req, res) => {
    const node = store.getNode(req.params.id);
    if (!node || (node.type !== "image" && node.type !== "video" && node.type !== "web-preview")) {
      res.status(404).json({ error: "Image, video, or web-preview node not found" });
      return;
    }
    try {
      const includePins = req.query.pins !== "false";
      if (node.type === "image") {
        const result = await renderAnnotatedImage({
          diskPath: store.getAssetDiskPath(node),
          node,
          threads: store.getThreadsForNode(node.id),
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
          threads: store.getThreadsForNode(node.id),
          includePins,
        });
        res.setHeader("Content-Type", result.mimeType);
        res.setHeader("Cache-Control", "no-store");
        res.send(result.buffer);
        return;
      }

      // Live headless Chrome screenshot (reuses cached snapshot unless ?fresh=true)
      const targetUrl =
        node.source.kind === "url"
          ? node.source.url
          : `${getBaseUrl()}/previews/${encodeURIComponent(node.id)}?rev=${node.revision}`;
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
        threads: store.getThreadsForNode(node.id),
        includePins,
      });
      res.setHeader("Content-Type", result.mimeType);
      res.setHeader("Cache-Control", "no-store");
      res.send(result.buffer);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : "Failed to render image" });
    }
  });

  router.post("/groups", (req, res) => {
    const parsed = createGroupSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    const group = store.addGroup(parsed.data);
    if (parsed.data.createdBy === "agent") {
      store.emitAgentActivity("group:added", `Added group "${group.title}"`, { groupId: group.id });
    }
    res.status(201).json(group);
  });

  router.patch("/groups/:id", (req, res) => {
    const parsed = updateGroupSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    const updated = store.updateGroup(req.params.id, parsed.data);
    if (!updated) {
      res.status(404).json({ error: "Group not found" });
      return;
    }
    res.json(updated);
  });

  router.delete("/groups/:id", (req, res) => {
    const deleteMembers = req.query.deleteMembers === "true" || req.query.deleteMembers === "1";
    const memberIds = deleteMembers ? store.getNodesInGroup(req.params.id).map((n) => n.id) : [];
    const ok = store.deleteGroup(req.params.id, { deleteMembers });
    if (!ok) {
      res.status(404).json({ error: "Group not found" });
      return;
    }
    for (const id of memberIds) {
      snapshotCache.invalidateNode(id);
    }
    res.status(204).end();
  });

  router.get("/focus", (_req, res) => {
    res.json(store.getFocus());
  });

  router.put("/focus", (req, res) => {
    const parsed = setFocusSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    const focus = store.setFocus(parsed.data);
    res.json(focus);
  });

  router.post("/focus/toggle", (req, res) => {
    const parsed = toggleFocusSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    const focus = store.toggleFocus(parsed.data);
    res.json(focus);
  });

  router.delete("/focus", (_req, res) => {
    const focus = store.clearFocus();
    res.json(focus);
  });

  router.post("/threads", (req, res) => {
    const parsed = createThreadSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const thread = store.createThread(parsed.data);
      if (parsed.data.author === "agent") {
        store.emitAgentActivity("thread:created", `Dropped comment pin #${thread.pinNumber}`, {
          threadId: thread.id,
          nodeId: thread.anchor.kind === "node-point" ? thread.anchor.nodeId : undefined,
        });
      }
      res.status(201).json(thread);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Failed to create thread" });
    }
  });

  router.post("/threads/:id/messages", (req, res) => {
    const parsed = createMessageSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    const updated = store.replyToThread(req.params.id, parsed.data);
    if (!updated) {
      res.status(404).json({ error: "Thread not found" });
      return;
    }
    if (parsed.data.author === "agent") {
      store.emitAgentActivity("thread:replied", `Replied to pin #${updated.pinNumber}`, {
        threadId: updated.id,
        nodeId: updated.anchor.kind === "node-point" ? updated.anchor.nodeId : undefined,
      });
    }
    res.status(201).json(updated);
  });

  router.patch("/threads/:id", (req, res) => {
    const parsed = updateThreadSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() });
      return;
    }
    try {
      const updated = store.updateThread(req.params.id, parsed.data);
      if (!updated) {
        res.status(404).json({ error: "Thread not found" });
        return;
      }
      res.json(updated);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Failed to update thread" });
    }
  });

  router.delete("/threads/:id", (req, res) => {
    const ok = store.deleteThread(req.params.id);
    if (!ok) {
      res.status(404).json({ error: "Thread not found" });
      return;
    }
    res.status(204).end();
  });

  router.get("/export/context", (_req, res) => {
    const document = store.getCanvas();
    const markdown = store.buildAgentMarkdownContext();
    res.json({
      markdown,
      document,
      dataDir: store.dataDir,
    });
  });

  return router;
}
