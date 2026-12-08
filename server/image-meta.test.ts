import { describe, expect, it } from "vitest";
import sharp from "sharp";
import {
  detectImageFormat,
  isValidImageBuffer,
  probeImageDimensions,
  sniffImageMimeType,
  verifyImageBuffer,
} from "./image-meta.js";
import { renderAnnotatedBuffer } from "./annotator.js";
import type { CommentThread } from "../shared/types.js";

describe("probeImageDimensions (zero-dependency image header parser)", () => {
  it("parses PNG, JPEG, WebP, GIF, and SVG dimensions without native sharp", async () => {
    const png = await sharp({
      create: { width: 321, height: 189, channels: 4, background: { r: 20, g: 40, b: 80, alpha: 1 } },
    })
      .png()
      .toBuffer();
    expect(probeImageDimensions(png)).toEqual({ width: 321, height: 189, format: "png" });
    expect(sniffImageMimeType(png)).toBe("image/png");

    const jpeg = await sharp({
      create: { width: 640, height: 480, channels: 3, background: { r: 100, g: 120, b: 140 } },
    })
      .jpeg()
      .toBuffer();
    expect(probeImageDimensions(jpeg)).toEqual({ width: 640, height: 480, format: "jpeg" });
    expect(sniffImageMimeType(jpeg)).toBe("image/jpeg");

    const webp = await sharp({
      create: { width: 412, height: 222, channels: 4, background: { r: 10, g: 200, b: 120, alpha: 1 } },
    })
      .webp()
      .toBuffer();
    expect(probeImageDimensions(webp)).toEqual({ width: 412, height: 222, format: "webp" });

    const gif = await sharp({
      create: { width: 128, height: 96, channels: 4, background: { r: 255, g: 0, b: 100, alpha: 1 } },
    })
      .gif()
      .toBuffer();
    expect(probeImageDimensions(gif)).toEqual({ width: 128, height: 96, format: "gif" });

    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 500"></svg>');
    expect(probeImageDimensions(svg)).toEqual({ width: 800, height: 500, format: "svg" });
  });

  it("renders cropped & pin-annotated PNGs via portable resvg-wasm when sharp is disabled", async () => {
    const prev = process.env.CANVAS_DISABLE_SHARP;
    process.env.CANVAS_DISABLE_SHARP = "1";
    try {
      const basePng = await sharp({
        create: { width: 400, height: 300, channels: 4, background: { r: 240, g: 245, b: 255, alpha: 1 } },
      })
        .png()
        .toBuffer();

      const thread: CommentThread = {
        id: "t1",
        pinNumber: 12,
        anchor: { kind: "node-point", nodeId: "img1", nx: 0.5, ny: 0.5 },
        status: "open",
        messages: [
          { id: "m1", author: "human", authorName: "You", body: "Tighten padding", createdAt: new Date().toISOString() },
        ],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      const res = await renderAnnotatedBuffer({
        rawBuffer: basePng,
        nodeId: "img1",
        fallbackWidth: 400,
        fallbackHeight: 300,
        threads: [thread],
        includePins: true,
        crop: { x: 0.25, y: 0, width: 0.5, height: 1 },
      });

      expect(res.engine).toBe("resvg-wasm");
      expect(res.annotated).toBe(true);
      expect(res.mimeType).toBe("image/png");
      expect(res.width).toBe(200);
      expect(res.height).toBe(300);
      expect(probeImageDimensions(res.buffer)).toEqual({ width: 200, height: 300, format: "png" });
    } finally {
      if (prev === undefined) delete process.env.CANVAS_DISABLE_SHARP;
      else process.env.CANVAS_DISABLE_SHARP = prev;
    }
  });

  it("P1-03: rejects HTML polyglots containing <svg>, validates standalone SVGs, and rasterizes SVGs to PNG via resvg-wasm", async () => {
    const htmlPolyglot = Buffer.from(
      '<!doctype html><html><body><script>alert(1)</script><svg width="100" height="100"></svg></body></html>',
    );
    expect(isValidImageBuffer(htmlPolyglot)).toBe(false);
    expect(detectImageFormat(htmlPolyglot)).toBeNull();

    const plainJs = Buffer.from('console.log("not an image");');
    expect(isValidImageBuffer(plainJs)).toBe(false);

    const validSvgNoDims = Buffer.from(
      '<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg"><circle cx="20" cy="20" r="15" fill="indigo"/></svg>',
    );
    expect(isValidImageBuffer(validSvgNoDims)).toBe(true);
    expect(detectImageFormat(validSvgNoDims)).toBe("svg");
    expect(sniffImageMimeType(validSvgNoDims)).toBe("image/svg+xml");

    const validSvgWithScript = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><script>alert(1)</script><rect width="120" height="80" fill="#4f46e5"/></svg>',
    );
    const prev = process.env.CANVAS_DISABLE_SHARP;
    process.env.CANVAS_DISABLE_SHARP = "1";
    try {
      const res = await renderAnnotatedBuffer({
        rawBuffer: validSvgWithScript,
        nodeId: "svg1",
        fallbackWidth: 120,
        fallbackHeight: 80,
        fallbackMimeType: "image/svg+xml",
        threads: [],
        includePins: false,
      });
      expect(res.mimeType).toBe("image/png");
      expect(res.engine).toBe("resvg-wasm");
      expect(probeImageDimensions(res.buffer)?.format).toBe("png");
    } finally {
      if (prev === undefined) delete process.env.CANVAS_DISABLE_SHARP;
      else process.env.CANVAS_DISABLE_SHARP = prev;
    }
  });

  it("M9: verifies real raster decode via sharp and rejects truncated/header-only PNG, AVIF, and malformed SVG", async () => {
    const validPng = await sharp({
      create: { width: 48, height: 32, channels: 4, background: { r: 79, g: 70, b: 229, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const verifiedPng = await verifyImageBuffer(validPng);
    expect(verifiedPng).toEqual({
      format: "png",
      width: 48,
      height: 32,
      mimeType: "image/png",
    });

    const validAvif = await sharp({
      create: { width: 40, height: 24, channels: 4, background: { r: 16, g: 185, b: 129, alpha: 1 } },
    })
      .avif()
      .toBuffer();
    const verifiedAvif = await verifyImageBuffer(validAvif);
    expect(verifiedAvif).toEqual({
      format: "avif",
      width: 40,
      height: 24,
      mimeType: "image/avif",
    });

    // Header-only PNG (signature + IHDR only, no IDAT/IEND) -> rejected!
    const headerOnlyPng = validPng.subarray(0, 33);
    await expect(verifyImageBuffer(headerOnlyPng)).rejects.toThrow();

    // Partially truncated PNG (IHDR intact, IDAT cut mid-stream) -> rejected!
    const halfPng = validPng.subarray(0, Math.floor(validPng.length * 0.55));
    await expect(verifyImageBuffer(halfPng)).rejects.toThrow();

    // Container-only AVIF header (ftypavif with no real image payload) -> rejected!
    const headerOnlyAvif = Buffer.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
      0x61, 0x76, 0x69, 0x66, 0x00, 0x00, 0x00, 0x00,
      0x61, 0x76, 0x69, 0x66, 0x6d, 0x69, 0x66, 0x31,
    ]);
    await expect(verifyImageBuffer(headerOnlyAvif)).rejects.toThrow();

    // Malformed unclosed SVG -> rejected; well-formed SVG -> accepted
    const unclosedSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect ');
    await expect(verifyImageBuffer(unclosedSvg)).rejects.toThrow(/malformed|closing/i);

    const validSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60"><rect width="120" height="60"/></svg>');
    await expect(verifyImageBuffer(validSvg)).resolves.toEqual({
      format: "svg",
      width: 120,
      height: 60,
      mimeType: "image/svg+xml",
    });
  });
});
