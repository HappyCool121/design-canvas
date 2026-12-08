import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CanvasStore } from "./store.js";
import { renderAnnotatedImage } from "./annotator.js";
import { createCanvasApp } from "./app.js";

const tempDirs: string[] = [];
let savedDesignCanvasBoard: string | undefined;
let savedDesignCanvasUrl: string | undefined;

beforeEach(() => {
  savedDesignCanvasBoard = process.env.DESIGN_CANVAS_BOARD;
  savedDesignCanvasUrl = process.env.DESIGN_CANVAS_URL;
  delete process.env.DESIGN_CANVAS_BOARD;
  delete process.env.DESIGN_CANVAS_URL;
});

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
  if (savedDesignCanvasBoard === undefined) delete process.env.DESIGN_CANVAS_BOARD;
  else process.env.DESIGN_CANVAS_BOARD = savedDesignCanvasBoard;
  if (savedDesignCanvasUrl === undefined) delete process.env.DESIGN_CANVAS_URL;
  else process.env.DESIGN_CANVAS_URL = savedDesignCanvasUrl;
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

  it("P1-03: always rasterizes SVG images to PNG with nosniff on /api/nodes/:id/annotated and sandboxes /assets/*.svg", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-annotator-svg-"));
    tempDirs.push(dir);
    const appInstance = createCanvasApp({ dataDir: dir, serveStaticDist: false });
    await new Promise<void>((resolve) => appInstance.httpServer.listen(0, "127.0.0.1", () => resolve()));
    const { port } = appInstance.httpServer.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const svgPayload = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><script>alert(1)</script><rect width="200" height="100" fill="#4f46e5"/></svg>',
      );
      const svgNode = await appInstance.store.addImageNodeFromBuffer({
        buffer: svgPayload,
        filename: "diagram.svg",
        mimeType: "image/svg+xml",
      });
      expect(svgNode.assetUrl).toMatch(/\.svg$/);

      // Direct renderAnnotatedImage with includePins=false and 0 pins still returns safe PNG bytes
      const direct = await renderAnnotatedImage({
        diskPath: appInstance.store.getAssetDiskPath(svgNode),
        node: svgNode,
        threads: [],
        includePins: false,
      });
      expect(direct.mimeType).toBe("image/png");
      const meta = await sharp(direct.buffer).metadata();
      expect(meta.format).toBe("png");

      // HTTP /api/nodes/:id/annotated?pins=false returns image/png + X-Content-Type-Options: nosniff
      const annotatedRes = await fetch(`${baseUrl}/api/nodes/${svgNode.id}/annotated?pins=false`);
      expect(annotatedRes.status).toBe(200);
      expect(annotatedRes.headers.get("content-type")).toBe("image/png");
      expect(annotatedRes.headers.get("x-content-type-options")).toBe("nosniff");
      const bodyBuf = Buffer.from(await annotatedRes.arrayBuffer());
      expect((await sharp(bodyBuf).metadata()).format).toBe("png");

      // HTTP /assets/*.svg sets strict sandbox + frame-ancestors 'none' CSP + X-Frame-Options: DENY + nosniff
      const rawSvgRes = await fetch(`${baseUrl}${svgNode.assetUrl}`);
      expect(rawSvgRes.status).toBe(200);
      expect(rawSvgRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(rawSvgRes.headers.get("x-frame-options")).toBe("DENY");
      expect(rawSvgRes.headers.get("content-security-policy")).toBe(
        "default-src 'none'; frame-ancestors 'none'; sandbox",
      );
      expect(rawSvgRes.headers.get("accept-ranges")).toBe("bytes");

      // P1-06: HTTP /assets/:filename streams from verified FD with working Range (206) and invalid Range (416)
      const rangeRes = await fetch(`${baseUrl}${svgNode.assetUrl}`, {
        headers: { Range: "bytes=0-15" },
      });
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(rangeRes.headers.get("content-range")).toBe(`bytes 0-15/${svgPayload.length}`);
      expect(rangeRes.headers.get("content-length")).toBe("16");
      const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
      expect(rangeBuf.equals(svgPayload.subarray(0, 16))).toBe(true);

      const badRangeRes = await fetch(`${baseUrl}${svgNode.assetUrl}`, {
        headers: { Range: "bytes=99999-100000" },
      });
      expect(badRangeRes.status).toBe(416);

      // P1-06: renderAnnotatedImage accepts verified rawBuffer directly without reopening by pathname
      const fdRead = appInstance.store.readContainedAssetBuffer(path.basename(svgNode.assetUrl));
      const directFromBuf = await renderAnnotatedImage({
        rawBuffer: fdRead.buffer,
        node: svgNode,
        threads: [],
        includePins: false,
      });
      expect(directFromBuf.mimeType).toBe("image/png");
      expect((await sharp(directFromBuf.buffer).metadata()).format).toBe("png");

      // P1-06: Escaping symlink in assetsDir is rejected on /api/nodes/:id/annotated
      const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-annotator-out-"));
      tempDirs.push(outsideDir);
      const outsideFile = path.join(outsideDir, "secret.png");
      fs.writeFileSync(outsideFile, bodyBuf);
      const assetDiskPath = appInstance.store.getAssetDiskPath(svgNode);
      fs.unlinkSync(assetDiskPath);
      fs.symlinkSync(outsideFile, assetDiskPath);
      const escapedAnnotated = await fetch(`${baseUrl}/api/nodes/${svgNode.id}/annotated?pins=false`);
      expect(escapedAnnotated.status).toBe(403);
    } finally {
      await appInstance.close();
    }
  });
});
