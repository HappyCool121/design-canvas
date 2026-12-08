import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { CanvasStore } from "./store.js";
import { renderAnnotatedImage } from "./annotator.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("renderAnnotatedImage", () => {
  it("composites numbered pin markers onto an image as valid PNG bytes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-annotator-test-"));
    tempDirs.push(dir);
    const store = new CanvasStore(dir);

    const basePng = await sharp({
      create: { width: 800, height: 500, channels: 4, background: { r: 245, g: 246, b: 248, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const node = await store.addImageNodeFromBuffer({
      buffer: basePng,
      filename: "layout.png",
      mimeType: "image/png",
    });

    store.createThread({
      anchor: { kind: "node-point", nodeId: node.id, nx: 0.3, ny: 0.4 },
      body: "Header nav",
      author: "human",
    });
    store.createThread({
      anchor: { kind: "node-point", nodeId: node.id, nx: 0.75, ny: 0.7 },
      body: "Footer links",
      author: "agent",
    });

    const threads = store.getThreadsForNode(node.id);
    const annotated = await renderAnnotatedImage({
      diskPath: store.getAssetDiskPath(node),
      node,
      threads,
      includePins: true,
    });

    const raw = await renderAnnotatedImage({
      diskPath: store.getAssetDiskPath(node),
      node,
      threads,
      includePins: false,
    });

    expect(annotated.annotated).toBe(true);
    expect(annotated.mimeType).toBe("image/png");
    expect(raw.annotated).toBe(false);

    const meta = await sharp(annotated.buffer).metadata();
    expect(meta.format).toBe("png");
    expect(meta.width).toBe(800);
    expect(meta.height).toBe(500);
    // Annotated buffer should differ from unannotated buffer because pins were composited
    expect(Buffer.compare(annotated.buffer, raw.buffer)).not.toBe(0);
  });

  it("extracts the cropped region before resizing and compositing pins", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-annotator-crop-"));
    tempDirs.push(dir);
    const store = new CanvasStore(dir);

    // Build an 800x400 image with a distinct green right half (x >= 400)
    const rightHalf = await sharp({
      create: { width: 400, height: 400, channels: 4, background: { r: 16, g: 185, b: 129, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const basePng = await sharp({
      create: { width: 800, height: 400, channels: 4, background: { r: 239, g: 68, b: 68, alpha: 1 } },
    })
      .composite([{ input: rightHalf, left: 400, top: 0 }])
      .png()
      .toBuffer();

    const node = await store.addImageNodeFromBuffer({
      buffer: basePng,
      filename: "split.png",
      mimeType: "image/png",
    });

    const cropped = store.updateNode(node.id, {
      crop: { x: 0.5, y: 0.25, width: 0.5, height: 0.5 },
    });
    expect(cropped?.type).toBe("image");
    if (!cropped || cropped.type !== "image") throw new Error("Expected image node");

    store.createThread({
      anchor: { kind: "node-point", nodeId: node.id, nx: 0.5, ny: 0.5 },
      body: "Center of green crop",
      author: "human",
    });

    const result = await renderAnnotatedImage({
      diskPath: store.getAssetDiskPath(cropped),
      node: cropped,
      threads: store.getThreadsForNode(node.id),
      includePins: false,
    });

    const meta = await sharp(result.buffer).metadata();
    expect(meta.width).toBe(400);
    expect(meta.height).toBe(200);

    // Sample top-left pixel (should be emerald green from the right half, not red)
    const rawPixels = await sharp(result.buffer).raw().toBuffer();
    expect(rawPixels[0]).toBeLessThan(40); // R
    expect(rawPixels[1]).toBeGreaterThan(150); // G
  });
});
