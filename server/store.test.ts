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

  it("migrates legacy single-focus canvas.json into named focusSessions cleanly", () => {
    const dir = makeTempDir();
    const legacyDoc = {
      id: "default",
      name: "Legacy Board",
      nextPinNumber: 1,
      nodes: [
        {
          id: "n1",
          type: "note",
          title: "Old Note",
          description: "",
          content: "hello",
          color: "amber",
          x: 10,
          y: 20,
          width: 280,
          height: 200,
          zIndex: 1,
          createdBy: "human",
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      groups: [],
      threads: [],
      focus: {
        nodeIds: ["n1"],
        groupIds: [],
        note: "Legacy cue",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    fs.writeFileSync(path.join(dir, "canvas.json"), JSON.stringify(legacyDoc, null, 2), "utf-8");

    const store = new CanvasStore(dir);
    const doc = store.getCanvas();
    expect(doc.focusSessions).toHaveLength(1);
    expect(doc.focusSessions[0].name).toBe("Default");
    expect(doc.focusSessions[0].nodeIds).toEqual(["n1"]);
    expect(doc.focusSessions[0].note).toBe("Legacy cue");
    expect(doc.focus.nodeIds).toEqual(["n1"]);
    expect(doc.currentVersion).toBe(1);
  });

  it("records detailed version diffs, detects multi-agent conflicts, restores deleted media assets, and supports surgical & full reverts", async () => {
    const dir = makeTempDir();
    const store = new CanvasStore(dir);

    const png = await sharp({
      create: { width: 120, height: 120, channels: 4, background: { r: 16, g: 185, b: 129, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const img = await store.addImageNodeFromBuffer({
      buffer: png,
      filename: "logo.png",
      mimeType: "image/png",
      title: "Brand Logo",
    });
    const imgDiskPath = store.getAssetDiskPath(img);
    store.createThread({
      anchor: { kind: "node-point", nodeId: img.id, nx: 0.5, ny: 0.5 },
      body: "Sharpen icon edges",
    });

    const preview = store.addWebPreviewNode({
      source: { kind: "html", html: "<div>\n  <h1>Hello</h1>\n  <p>Original</p>\n</div>" },
      title: "Landing Preview",
    });

    const cp = store.createCheckpoint({ label: "Clean Baseline", note: "Before multi-agent pass" });
    expect(cp.isCheckpoint).toBe(true);
    expect(cp.checkpointLabel).toBe("Clean Baseline");

    // Agent A updates title & HTML
    const agentA = { role: "agent" as const, agentName: "agent-a", isHardBound: false };
    const agentB = { role: "agent" as const, agentName: "agent-b", isHardBound: false };

    store.updateNode(
      preview.id,
      {
        title: "Landing Hero A",
        source: { kind: "html", html: "<div>\n  <h1>Hello A</h1>\n  <p>Original</p>\n</div>" },
      },
      agentA,
    );
    const vAgentA = store.getCanvas().currentVersion;

    // Agent B updates description (different field on same preview) -> creates multi-agent conflict flag
    store.updateNode(preview.id, { description: "Added responsive notes by B" }, agentB);
    const vAgentB = store.getCanvas().currentVersion;

    // Inspect exact diff documentation on vAgentA
    const detailA = store.getVersion(vAgentA);
    expect(detailA).not.toBeNull();
    const htmlField = detailA!.changes[0].fields.find((f) => f.field === "source.html");
    expect(htmlField?.diffText).toContain("-   <h1>Hello</h1>");
    expect(htmlField?.diffText).toContain("+   <h1>Hello A</h1>");

    // Multi-agent conflict detector flags Landing Preview
    const hist = store.listHistory();
    expect(hist.conflicts.some((c) => c.entityId === preview.id && c.actors.length >= 2)).toBe(true);

    // Compare checkpoint -> vAgentB
    const cmp = store.compareVersions(cp.version, vAgentB);
    expect(cmp.actors).toContain("agent-a");
    expect(cmp.actors).toContain("agent-b");
    expect(cmp.changes.some((c) => c.entityId === preview.id)).toBe(true);

    // Surgical undo of Agent A's version reverts title & HTML while KEEPING Agent B's description!
    store.revertVersion(vAgentA, { mode: "surgical", restoreMode: "undo-change" });
    const afterSurgical = store.getNode(preview.id);
    expect(afterSurgical?.title).toBe("Landing Preview");
    expect(afterSurgical?.description).toBe("Added responsive notes by B");
    expect(
      afterSurgical?.type === "web-preview" &&
        afterSurgical.source.kind === "html" &&
        afterSurgical.source.html,
    ).toContain("<h1>Hello</h1>");

    // Delete image node -> asset moves to archive, threads cascade-deleted
    store.deleteNode(img.id);
    const deleteImgVer = store.getCanvas().currentVersion;
    expect(fs.existsSync(imgDiskPath)).toBe(false);
    expect(store.getThreadsForNode(img.id)).toHaveLength(0);

    // Surgical undo of image deletion restores node, PNG file on disk, AND cascade-deleted pin thread!
    store.revertVersion(deleteImgVer, { mode: "surgical", entityKind: "node", entityId: img.id });
    expect(store.getNode(img.id)?.title).toBe("Brand Logo");
    expect(fs.existsSync(imgDiskPath)).toBe(true);
    expect(store.getThreadsForNode(img.id)).toHaveLength(1);

    // Full-board restore back to Clean Baseline checkpoint (non-destructive -> increments version)
    const beforeFullVer = store.getCanvas().currentVersion;
    const fullRes = store.revertVersion(cp.version, { mode: "full" });
    expect(fullRes.version.version).toBe(beforeFullVer + 1);
    expect(fullRes.version.revertedFromVersion).toBe(cp.version);
    expect(store.getNode(preview.id)?.description).toBe("");

    // Reload from disk and verify history persisted across restart
    const reloaded = new CanvasStore(dir);
    expect(reloaded.getCanvas().currentVersion).toBe(fullRes.version.version);
    expect(reloaded.listHistory().entries.length).toBeGreaterThanOrEqual(7);
  });

  it("supports non-destructive image cropping, pin remapping, version history diff, and crop reset", async () => {
    const dir = makeTempDir();
    const store = new CanvasStore(dir);

    const pngBuffer = await sharp({
      create: { width: 1000, height: 800, channels: 4, background: { r: 79, g: 70, b: 229, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const img = await store.addImageNodeFromBuffer({
      buffer: pngBuffer,
      filename: "hero-shot.png",
      mimeType: "image/png",
      title: "Hero Shot",
      x: 100,
      y: 100,
      width: 500,
      height: 400,
    });

    // Drop a pin at (0.5, 0.5) on the full image
    const thread = store.createThread({
      anchor: { kind: "node-point", nodeId: img.id, nx: 0.5, ny: 0.5 },
      body: "Headline alignment",
      author: "human",
    });

    // Crop to [0.25..0.75] x [0.25..0.75] — the pin at full (0.5, 0.5) remains centered at (0.5, 0.5)
    const cropped = store.updateNode(img.id, {
      x: 225,
      y: 200,
      width: 250,
      height: 200,
      crop: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
    });
    expect(cropped?.type === "image" && cropped.crop).toEqual({
      x: 0.25,
      y: 0.25,
      width: 0.5,
      height: 0.5,
    });

    const cropVer = store.getCanvas().currentVersion;
    const detail = store.getVersion(cropVer);
    expect(detail?.changes.some((c) => c.fields.some((f) => f.field === "crop"))).toBe(true);

    // Move crop to top-right quadrant [0.25..0.75] x [0..0.5] -> pin at full (0.5, 0.5) remaps to (0.5, 1.0)
    store.updateNode(img.id, {
      crop: { x: 0.25, y: 0, width: 0.5, height: 0.5 },
    });
    const remappedThread = store.getCanvas().threads.find((t) => t.id === thread.id);
    expect(remappedThread?.anchor.kind).toBe("node-point");
    if (remappedThread?.anchor.kind === "node-point") {
      expect(remappedThread.anchor.nx).toBeCloseTo(0.5, 3);
      expect(remappedThread.anchor.ny).toBeCloseTo(1, 3);
    }

    const md = store.buildAgentMarkdownContext();
    expect(md).toContain("cropped to 500x400px from 1000x800px");

    // Reset crop back to full image
    const reset = store.updateNode(img.id, {
      x: 100,
      y: 100,
      width: 500,
      height: 400,
      crop: null,
    });
    expect(reset?.type === "image" && reset.crop).toBeNull();
    const restoredThread = store.getCanvas().threads.find((t) => t.id === thread.id);
    if (restoredThread?.anchor.kind === "node-point") {
      expect(restoredThread.anchor.nx).toBeCloseTo(0.5, 3);
      expect(restoredThread.anchor.ny).toBeCloseTo(0.5, 3);
    }
  });
});
