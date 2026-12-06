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
});
