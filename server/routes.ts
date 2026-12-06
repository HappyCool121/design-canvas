import express, { type Router } from "express";
import multer from "multer";
import {
  createImageFromPathSchema,
  createMessageSchema,
  createNoteNodeSchema,
  createThreadSchema,
  createWebPreviewNodeSchema,
  renameCanvasSchema,
  updateNodeSchema,
  updateThreadSchema,
} from "../shared/schemas.js";
import type { CanvasStore } from "./store.js";
import { renderAnnotatedBuffer, renderAnnotatedImage } from "./annotator.js";
import { captureWebPreviewScreenshot } from "./screenshot.js";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
});

function parseOptionalNumber(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const num = Number(value);
  return Number.isFinite(num) ? num : undefined;
}

export function createApiRouter(
  store: CanvasStore,
  options?: { getBaseUrl?: () => string },
): Router {
  const router = express.Router();
  const getBaseUrl = options?.getBaseUrl ?? (() => `http://127.0.0.1:${process.env.CANVAS_PORT || 4310}`);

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
    try {
      if (!req.file) {
        res.status(400).json({ error: "Missing uploaded file under field 'file'" });
        return;
      }
      const node = await store.addImageNodeFromBuffer({
        buffer: req.file.buffer,
        filename: req.file.originalname || "pasted-image.png",
        mimeType: req.file.mimetype,
        title: typeof req.body?.title === "string" && req.body.title.trim() ? req.body.title : undefined,
        description: typeof req.body?.description === "string" ? req.body.description : "",
        x: parseOptionalNumber(req.body?.x),
        y: parseOptionalNumber(req.body?.y),
        width: parseOptionalNumber(req.body?.width),
        height: parseOptionalNumber(req.body?.height),
        createdBy: req.body?.createdBy === "agent" ? "agent" : "human",
      });
      res.status(201).json(node);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : "Upload failed" });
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
    res.json(updated);
  });

  router.delete("/nodes/:id", (req, res) => {
    const ok = store.deleteNode(req.params.id);
    if (!ok) {
      res.status(404).json({ error: "Node not found" });
      return;
    }
    res.status(204).end();
  });

  router.get("/nodes/:id/annotated", async (req, res) => {
    const node = store.getNode(req.params.id);
    if (!node || (node.type !== "image" && node.type !== "web-preview")) {
      res.status(404).json({ error: "Image or web-preview node not found" });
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

      // Live headless Chrome screenshot for web-preview nodes
      const targetUrl =
        node.source.kind === "url"
          ? node.source.url
          : `${getBaseUrl()}/previews/${encodeURIComponent(node.id)}?rev=${node.revision}`;
      const shot = await captureWebPreviewScreenshot({
        targetUrl,
        width: node.viewportWidth,
        height: node.viewportHeight,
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
