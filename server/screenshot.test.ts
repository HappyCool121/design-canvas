import http from "node:http";
import type { AddressInfo } from "node:net";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { captureWebPreviewScreenshot, findChromeExecutable } from "./screenshot.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("captureWebPreviewScreenshot", () => {
  it("captures a live PNG screenshot at the requested viewport dimensions via local Chrome", async () => {
    const chrome = findChromeExecutable();
    if (!chrome) {
      // Gracefully skip on headless CI images without Chrome
      return;
    }

    const server = http.createServer((_req, res) => {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(
        `<!doctype html><html><body style="margin:0;background:#1e1b4b;color:white;display:flex;align-items:center;justify-content:center;height:100vh;font-family:sans-serif"><h1>Live Preview</h1></body></html>`,
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const shot = await captureWebPreviewScreenshot({
      targetUrl: `http://127.0.0.1:${port}/`,
      width: 800,
      height: 500,
    });

    expect(shot.buffer.length).toBeGreaterThan(500);
    const meta = await sharp(shot.buffer).metadata();
    expect(meta.format).toBe("png");
    expect(meta.width).toBe(800);
    expect(meta.height).toBe(500);
  }, 20_000);
});
