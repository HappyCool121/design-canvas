import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { captureWebPreviewScreenshot, findChromeExecutable } from "./screenshot.js";
import { SnapshotCache } from "./snapshot-cache.js";
import { CanvasStore } from "./store.js";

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

  it("caches and invalidates baked snapshots via SnapshotCache", async () => {
    const chrome = findChromeExecutable();
    if (!chrome) return;

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-snap-test-"));
    cleanups.push(async () => fs.rmSync(dir, { recursive: true, force: true }));

    const server = http.createServer((_req, res) => {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(
        `<!doctype html><html><body style="margin:0;background:#0f172a"><canvas id="c" width="400" height="300"></canvas><script>const gl=c.getContext("webgl");if(gl){gl.clearColor(0.35,0.2,0.85,1);gl.clear(gl.COLOR_BUFFER_BIT);}</script></body></html>`,
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));

    const store = new CanvasStore(dir);
    const cache = new SnapshotCache(dir);
    const node = store.addWebPreviewNode({
      source: { kind: "url", url: `http://127.0.0.1:${port}/` },
      viewportPreset: "custom",
      viewportWidth: 400,
      viewportHeight: 300,
    });

    const first = await cache.getOrBakeSnapshot({ node, targetUrl: `http://127.0.0.1:${port}/` });
    expect(first.fromCache).toBe(false);
    expect(first.buffer.length).toBeGreaterThan(200);

    const second = await cache.getOrBakeSnapshot({ node, targetUrl: `http://127.0.0.1:${port}/` });
    expect(second.fromCache).toBe(true);
    expect(second.buffer.equals(first.buffer)).toBe(true);

    cache.invalidateNode(node.id);
    const third = await cache.getOrBakeSnapshot({ node, targetUrl: `http://127.0.0.1:${port}/` });
    expect(third.fromCache).toBe(false);
  }, 25_000);
});
