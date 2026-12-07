import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { CanvasStore } from "./store.js";

function createTinyMp4Buffer(dir: string): { buffer: Buffer; hasFfmpeg: boolean } {
  const outPath = path.join(dir, "sample.mp4");
  try {
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=indigo:s=320x180:d=1.5",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        outPath,
      ],
      { timeout: 10000 },
    );
    return { buffer: fs.readFileSync(outPath), hasFfmpeg: true };
  } catch {
    return { buffer: Buffer.from("fake-mp4-bytes"), hasFfmpeg: false };
  }
}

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
    expect(renderedDoc).toContain("design-canvas:set-active");
    expect(renderedDoc).toContain("dc-paused");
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

  it("manages collapsible groups with shared context, lockstep member moves, and Current Focus", () => {
    const dir = makeTempDir();
    const store = new CanvasStore(dir);

    const n1 = store.addNoteNode({ title: "Spec A", content: "Glass tokens", x: 100, y: 100 });
    const n2 = store.addNoteNode({ title: "Spec B", content: "Spacing scale", x: 450, y: 120 });

    const group = store.addGroup({
      title: "Onboarding Flow",
      description: "Interpret all onboarding specs together using dark indigo tokens.",
      color: "violet",
      nodeIds: [n1.id, n2.id],
    });

    expect(group.x).toBeLessThan(100);
    expect(group.y).toBeLessThan(100);
    expect(store.getNode(n1.id)?.groupId).toBe(group.id);
    expect(store.getNode(n2.id)?.groupId).toBe(group.id);

    // Collapse & move group + members in lockstep
    const moved = store.updateGroup(group.id, {
      collapsed: true,
      x: group.x + 80,
      y: group.y + 40,
      moveMembersDelta: { dx: 80, dy: 40 },
    });
    expect(moved?.collapsed).toBe(true);
    expect(store.getNode(n1.id)?.x).toBe(180);
    expect(store.getNode(n1.id)?.y).toBe(140);
    expect(store.getNode(n2.id)?.x).toBe(530);

    // Set Current Focus on the group + note cue
    const focus = store.setFocus({
      groupIds: [group.id],
      nodeIds: [n1.id],
      note: "Align these with the Beside welcome screen",
    });
    expect(focus.groupIds).toEqual([group.id]);
    expect(focus.nodeIds).toEqual([n1.id]);

    const md = store.buildAgentMarkdownContext();
    expect(md).toContain("CURRENT USER FOCUS");
    expect(md).toContain("Align these with the Beside welcome screen");
    expect(md).toContain("## [GROUP] Onboarding Flow");
    expect(md).toContain("Shared Group Context (applies to all items below):");
    expect(md).toContain("### [NOTE] Spec A");

    // Ungroup keeps member nodes and clears focus groupId
    expect(store.deleteGroup(group.id, { deleteMembers: false })).toBe(true);
    expect(store.getCanvas().groups).toHaveLength(0);
    expect(store.getNode(n1.id)?.groupId).toBeNull();
    expect(store.getFocus().groupIds).toEqual([]);
    expect(store.getFocus().nodeIds).toEqual([n1.id]);

    // Deleting a focused node prunes it from focus
    expect(store.deleteNode(n1.id)).toBe(true);
    expect(store.getFocus().nodeIds).toEqual([]);
  });

  it("persists video nodes with probed metadata, poster frames, timestamped pins, and cleans up assets on delete", async () => {
    const dir = makeTempDir();
    const store = new CanvasStore(dir);
    const { buffer, hasFfmpeg } = createTinyMp4Buffer(dir);

    const video = await store.addVideoNodeFromBuffer({
      buffer,
      filename: "spring-demo.mp4",
      mimeType: "video/mp4",
      title: "Spring Animation Ref",
      description: "Match this card entrance easing",
    });

    expect(video.type).toBe("video");
    expect(video.mimeType).toBe("video/mp4");
    expect(video.loop).toBe(true);
    expect(video.muted).toBe(true);
    const videoDiskPath = store.getAssetDiskPath(video);
    expect(fs.existsSync(videoDiskPath)).toBe(true);

    if (hasFfmpeg) {
      expect(video.naturalWidth).toBe(320);
      expect(video.naturalHeight).toBe(180);
      expect(video.duration).toBeGreaterThan(1);
      expect(video.posterUrl).toMatch(/^\/assets\/.*-poster\.png$/);
      const posterPath = store.getPosterDiskPath(video);
      expect(posterPath && fs.existsSync(posterPath)).toBe(true);
    }

    store.createThread({
      anchor: { kind: "node-point", nodeId: video.id, nx: 0.5, ny: 0.5, timestamp: 1.25 },
      body: "Pause right when the badge bounces",
      author: "human",
    });

    const updated = store.updateNode(video.id, { loop: false, muted: false });
    expect(updated?.type === "video" && updated.loop).toBe(false);
    expect(updated?.type === "video" && updated.muted).toBe(false);

    const md = store.buildAgentMarkdownContext();
    expect(md).toContain("[VIDEO] Spring Animation Ref");
    expect(md).toContain("Match this card entrance easing");
    expect(md).toContain("@ 0:01 (1.25s)");

    const posterPath = store.getPosterDiskPath(video);
    expect(store.deleteNode(video.id)).toBe(true);
    expect(fs.existsSync(videoDiskPath)).toBe(false);
    if (posterPath) {
      expect(fs.existsSync(posterPath)).toBe(false);
    }
  });
});
