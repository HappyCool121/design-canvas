import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { CanvasStore } from "./store.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-store-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("CanvasStore", () => {
  it("persists images, notes, comments, and replies across reloads", async () => {
    const dir = makeTempDir();
    const store = new CanvasStore(dir);
    store.renameCanvas("Homepage Redesign");

    const png = await sharp({
      create: { width: 640, height: 400, channels: 4, background: { r: 30, g: 41, b: 59, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const img = await store.addImageNodeFromBuffer({
      buffer: png,
      filename: "hero-ref.png",
      mimeType: "image/png",
      title: "Hero Reference",
      description: "Use this hero spacing and typography hierarchy",
    });

    expect(img.naturalWidth).toBe(640);
    expect(img.naturalHeight).toBe(400);
    expect(fs.existsSync(store.getAssetDiskPath(img))).toBe(true);

    const thread = store.createThread({
      anchor: { kind: "node-point", nodeId: img.id, nx: 0.25, ny: 0.5 },
      body: "Make this CTA pill rounded-full",
      author: "human",
    });
    expect(thread.pinNumber).toBe(1);

    const replied = store.replyToThread(thread.id, {
      body: "Got it — will use rounded-full and indigo-600.",
      author: "agent",
    });
    expect(replied?.messages).toHaveLength(2);

    // Reload from disk in a brand-new store instance
    const reloaded = new CanvasStore(dir);
    const doc = reloaded.getCanvas();
    expect(doc.name).toBe("Homepage Redesign");
    expect(doc.nodes).toHaveLength(1);
    expect(doc.threads).toHaveLength(1);
    expect(doc.threads[0].messages).toHaveLength(2);

    const md = reloaded.buildAgentMarkdownContext();
    expect(md).toContain("Hero Reference");
    expect(md).toContain("Use this hero spacing and typography hierarchy");
    expect(md).toContain("Pin #1");
    expect(md).toContain("25.0%, 50.0%");
    expect(md).toContain("pixel (160, 200)");
    expect(md).toContain("Make this CTA pill rounded-full");
  });

  it("cascade-deletes threads and image files when deleting a node", async () => {
    const dir = makeTempDir();
    const store = new CanvasStore(dir);
    const png = await sharp({
      create: { width: 200, height: 200, channels: 4, background: { r: 99, g: 102, b: 241, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const img = await store.addImageNodeFromBuffer({
      buffer: png,
      filename: "card.png",
      mimeType: "image/png",
    });
    const diskPath = store.getAssetDiskPath(img);
    store.createThread({
      anchor: { kind: "node-point", nodeId: img.id, nx: 0.5, ny: 0.5 },
      body: "Check shadow",
    });
    store.createThread({
      anchor: { kind: "canvas-point", x: 10, y: 20 },
      body: "Keep freeform note",
    });

    expect(store.deleteNode(img.id)).toBe(true);
    expect(fs.existsSync(diskPath)).toBe(false);
    expect(store.getCanvas().nodes).toHaveLength(0);
    expect(store.getCanvas().threads).toHaveLength(1);
    expect(store.getCanvas().threads[0].anchor.kind).toBe("canvas-point");
  });

  it("manages web-preview nodes, viewport presets, revisions, and Markdown export", () => {
    const dir = makeTempDir();
    const store = new CanvasStore(dir);

    const preview = store.addWebPreviewNode({
      source: { kind: "html", html: "<main><h1>Hello</h1></main>", css: "h1 { color: indigo; }" },
      title: "Hero Prototype",
      viewportPreset: "mobile",
      createdBy: "agent",
    });

    expect(preview.viewportWidth).toBe(390);
    expect(preview.viewportHeight).toBe(844);
    expect(preview.aspectLocked).toBe(false);
    expect(preview.revision).toBe(1);

    const renderedDoc = store.renderPreviewHtmlDocument(preview);
    expect(renderedDoc).toContain("<!doctype html>");
    expect(renderedDoc).toContain("h1 { color: indigo; }");
    expect(renderedDoc).toContain("<main><h1>Hello</h1></main>");

    const updated = store.updateNode(preview.id, {
      source: { kind: "html", html: "<main><h1>Updated</h1></main>" },
      aspectLocked: true,
    });
    expect(updated?.type === "web-preview" && updated.revision).toBe(2);
    expect(updated?.type === "web-preview" && updated.aspectLocked).toBe(true);

    store.createThread({
      anchor: { kind: "node-point", nodeId: preview.id, nx: 0.5, ny: 0.25 },
      body: "Increase heading size",
    });

    const md = store.buildAgentMarkdownContext();
    expect(md).toContain("[WEB-PREVIEW] Hero Prototype");
    expect(md).toContain("Viewport: 390x844 (mobile)");
    expect(md).toContain("viewport pixel (195, 211)");
  });
});
