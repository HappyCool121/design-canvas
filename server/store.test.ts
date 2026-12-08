import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { CanvasStore } from "./store.js";
import { SandboxError } from "./sandbox.js";
import { SnapshotCache } from "./snapshot-cache.js";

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
    // Minimal valid ISO BMFF ftyp header so magic-byte video validation passes without ffmpeg
    return {
      buffer: Buffer.from([
        0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
        0x00, 0x00, 0x02, 0x00, 0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32,
      ]),
      hasFfmpeg: false,
    };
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

  it("P1-03: rejects spoofed image/video bytes and strips dangerous extensions like .html and .js", async () => {
    const dir = makeTempDir();
    const store = new CanvasStore(dir);

    // Spoofed HTML bytes pretending to be PNG -> rejected
    await expect(
      store.addImageNodeFromBuffer({
        buffer: Buffer.from("<!doctype html><html><body><script>alert(1)</script></body></html>"),
        filename: "spoofed.png",
        mimeType: "image/png",
      }),
    ).rejects.toThrow(/valid supported image header/i);

    // Spoofed JS bytes -> rejected
    await expect(
      store.addImageNodeFromBuffer({
        buffer: Buffer.from("export default function pwn() { alert(1); }"),
        filename: "payload.js",
        mimeType: "application/javascript",
      }),
    ).rejects.toThrow(/valid supported image header/i);

    // Valid PNG bytes uploaded with .html / .js filename -> stored strictly as .png!
    const validPng = await sharp({
      create: { width: 64, height: 64, channels: 4, background: { r: 79, g: 70, b: 229, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const imgFromHtmlName = await store.addImageNodeFromBuffer({
      buffer: validPng,
      filename: "malicious.html",
      mimeType: "text/html",
    });
    expect(imgFromHtmlName.assetUrl).toMatch(/^\/assets\/[a-zA-Z0-9_-]+\.png$/);
    expect(imgFromHtmlName.mimeType).toBe("image/png");

    const imgFromJsName = await store.addImageNodeFromBuffer({
      buffer: validPng,
      filename: "bundle.mjs",
      mimeType: "application/octet-stream",
    });
    expect(imgFromJsName.assetUrl).toMatch(/^\/assets\/[a-zA-Z0-9_-]+\.png$/);
    expect(imgFromJsName.mimeType).toBe("image/png");

    // Spoofed video bytes -> rejected
    await expect(
      store.addVideoNodeFromBuffer({
        buffer: Buffer.from("<html><script>alert(1)</script></html>"),
        filename: "fake.mp4",
        mimeType: "video/mp4",
      }),
    ).rejects.toThrow(/valid supported video container/i);

    // Valid MP4 bytes with .html filename -> stored strictly as .mp4!
    const { buffer: validMp4Bytes } = createTinyMp4Buffer(dir);
    const vid = await store.addVideoNodeFromBuffer({
      buffer: validMp4Bytes,
      filename: "xss.html",
      mimeType: "text/html",
    });
    expect(vid.assetUrl).toMatch(/^\/assets\/[a-zA-Z0-9_-]+\.mp4$/);
    expect(vid.mimeType).toBe("video/mp4");
  });

  it("P1-07: hydrateDocument never regresses currentVersion and records external sync history", () => {
    const dir = makeTempDir();
    const store = new CanvasStore(dir);
    const n1 = store.addNoteNode({ title: "Card 1", content: "v1" });
    store.updateNode(n1.id, { content: "v2" });
    store.updateNode(n1.id, { content: "v3" });
    store.updateNode(n1.id, { content: "v4" });

    const beforeVer = store.getCanvas().currentVersion;
    expect(beforeVer).toBeGreaterThanOrEqual(5);

    // Hydrate an external document claiming currentVersion=1 with a modified node
    const externalDoc = store.getCanvas();
    externalDoc.currentVersion = 1;
    externalDoc.nodes = [
      {
        ...externalDoc.nodes[0],
        title: "Externally Edited Title",
      },
    ];

    const hydrated = store.hydrateDocument(externalDoc);
    expect(hydrated.currentVersion).toBe(beforeVer + 1);
    expect(hydrated.nodes[0].title).toBe("Externally Edited Title");

    const hist = store.listHistory();
    expect(hist.entries[0].version).toBe(beforeVer + 1);
    expect(hist.entries[0].summary).toContain("Synced external edit");

    // Re-hydrating identical content is a no-op (no version bump)
    const afterNoOp = store.hydrateDocument({ ...hydrated, currentVersion: 1 });
    expect(afterNoOp.currentVersion).toBe(beforeVer + 1);
  });

  it("P1-08: surgical undo preserves later collaborator edits on conflicting fields and separates HTML/CSS", () => {
    const dir = makeTempDir();
    const store = new CanvasStore(dir);
    const agent = { role: "agent" as const, agentName: "claude-agent", isHardBound: false };

    const note = store.addNoteNode({ title: "Initial Title", description: "Initial Desc", content: "body" });

    // Human edits both title and description
    store.updateNode(note.id, { title: "Human Title", description: "Human Desc" });
    const humanEditVer = store.getCanvas().currentVersion;

    // Agent later overwrites ONLY title
    store.updateNode(note.id, { title: "Agent Title" }, agent);

    // Surgical undo of humanEditVer must NOT clobber Agent's newer title,
    // while cleanly reverting the non-conflicting description field!
    const revertRes = store.revertVersion(humanEditVer, { mode: "surgical", restoreMode: "undo-change" });
    const liveNote = store.getNode(note.id);
    expect(liveNote?.title).toBe("Agent Title");
    expect(liveNote?.description).toBe("Initial Desc");
    expect(revertRes.skippedConflicts).toHaveLength(1);
    expect(revertRes.skippedConflicts[0]).toMatchObject({
      entityKind: "node",
      entityId: note.id,
      field: "title",
    });
    expect(revertRes.version.summary).toContain("preserved 1 newer edit");

    // Independent HTML vs CSS surgical undo on web-preview
    const preview = store.addWebPreviewNode({
      title: "Hero",
      source: { kind: "html", html: "<h1>Original HTML</h1>", css: "h1 { color: black; }" },
    });

    // Human edits ONLY CSS
    store.updateNode(preview.id, {
      source: { kind: "html", html: "<h1>Original HTML</h1>", css: "h1 { color: indigo; }" },
    });
    const cssEditVer = store.getCanvas().currentVersion;

    // Agent edits ONLY HTML afterward
    store.updateNode(
      preview.id,
      {
        source: { kind: "html", html: "<h1>Agent New HTML</h1>", css: "h1 { color: indigo; }" },
      },
      agent,
    );
    const htmlEditVer = store.getCanvas().currentVersion;

    // Undoing CSS-only edit reverts CSS back to black while PRESERVING Agent's newer HTML!
    const cssUndo = store.revertVersion(cssEditVer, { mode: "surgical", restoreMode: "undo-change" });
    expect(cssUndo.skippedConflicts).toHaveLength(0);
    const afterCssUndo = store.getNode(preview.id);
    expect(afterCssUndo?.type).toBe("web-preview");
    if (afterCssUndo?.type === "web-preview" && afterCssUndo.source.kind === "html") {
      expect(afterCssUndo.source.css).toBe("h1 { color: black; }");
      expect(afterCssUndo.source.html).toBe("<h1>Agent New HTML</h1>");
    }

    // Undoing HTML-only edit reverts HTML back to Original HTML while PRESERVING reverted CSS!
    const htmlUndo = store.revertVersion(htmlEditVer, { mode: "surgical", restoreMode: "undo-change" });
    expect(htmlUndo.skippedConflicts).toHaveLength(0);
    const afterHtmlUndo = store.getNode(preview.id);
    if (afterHtmlUndo?.type === "web-preview" && afterHtmlUndo.source.kind === "html") {
      expect(afterHtmlUndo.source.html).toBe("<h1>Original HTML</h1>");
      expect(afterHtmlUndo.source.css).toBe("h1 { color: black; }");
    }
  });

  it("P2-15: async video import clears deleted groupId before commit and cleans up media if store is disposed", async () => {
    const dir = makeTempDir();
    const store = new CanvasStore(dir);
    const { buffer } = createTinyMp4Buffer(dir);

    const group = store.addGroup({ title: "Temp Group" });
    // Start async video import targeting group, then immediately delete the group before ffmpeg resolves
    const importPromise = store.addVideoNodeFromBuffer({
      buffer,
      filename: "clip.mp4",
      mimeType: "video/mp4",
      groupId: group.id,
    });
    store.deleteGroup(group.id);

    const video = await importPromise;
    expect(video.groupId ?? null).toBeNull();

    // Start another async video import and dispose the store before commit
    const beforeFiles = new Set(fs.readdirSync(store.assetsDir));
    const disposedImport = store.addVideoNodeFromBuffer({
      buffer,
      filename: "clip-disposed.mp4",
      mimeType: "video/mp4",
    });
    store.dispose();
    await expect(disposedImport).rejects.toThrow(/disposed/i);
    // Written temp video/poster files must be cleaned up on rejection
    const afterFiles = new Set(fs.readdirSync(store.assetsDir));
    expect(Array.from(afterFiles)).toEqual(Array.from(beforeFiles));
  });

  it("P2-16: blocks asset symlink escapes and enforces CANVAS_IMPORT_ROOT containment", async () => {
    const dir = makeTempDir();
    const outsideDir = makeTempDir();
    const store = new CanvasStore(dir);

    const validPng = await sharp({
      create: { width: 32, height: 32, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 1 } },
    })
      .png()
      .toBuffer();

    // Symlink inside assetsDir pointing outside -> getAssetDiskPath must reject
    const secretFile = path.join(outsideDir, "secret.png");
    fs.writeFileSync(secretFile, validPng);
    const symlinkInAssets = path.join(store.assetsDir, "escape.png");
    fs.symlinkSync(secretFile, symlinkInAssets);
    expect(() => store.resolveContainedAssetPath("escape.png")).toThrow(/escapes board assets directory/i);

    // CANVAS_IMPORT_ROOT blocks files & symlinks outside the allowed root
    const allowedRoot = makeTempDir();
    const insidePng = path.join(allowedRoot, "ok.png");
    fs.writeFileSync(insidePng, validPng);
    const escapingLink = path.join(allowedRoot, "link-out.png");
    fs.symlinkSync(secretFile, escapingLink);

    const prevRoot = process.env.CANVAS_IMPORT_ROOT;
    process.env.CANVAS_IMPORT_ROOT = allowedRoot;
    try {
      const okNode = await store.addImageNodeFromPath({ filePath: insidePng });
      expect(okNode.type).toBe("image");

      await expect(store.addImageNodeFromPath({ filePath: secretFile })).rejects.toThrow(
        /outside allowed CANVAS_IMPORT_ROOT/i,
      );
      await expect(store.addImageNodeFromPath({ filePath: escapingLink })).rejects.toThrow(
        /outside allowed CANVAS_IMPORT_ROOT/i,
      );
    } finally {
      if (prevRoot === undefined) delete process.env.CANVAS_IMPORT_ROOT;
      else process.env.CANVAS_IMPORT_ROOT = prevRoot;
    }
  });

  it("H7: conditional creation undo preserves nodes/groups/threads with later work, and guards revert with expectedHeadVersion & idempotencyKey", () => {
    const dir = makeTempDir();
    const store = new CanvasStore(dir);
    const agent = { role: "agent" as const, agentName: "codex-agent", isHardBound: false };

    // 1. Node created by human, later edited by agent AND pinned with a comment -> creation undo must preserve it!
    const note = store.addNoteNode({ title: "Hero Draft", content: "v1" });
    const noteCreateVer = store.getCanvas().currentVersion;

    store.updateNode(note.id, { content: "v2 agent polish" }, agent);
    const pin = store.createThread({
      anchor: { kind: "node-point", nodeId: note.id, nx: 0.5, ny: 0.5 },
      body: "Keep this spacing",
      author: "human",
    });

    const undoEdited = store.revertVersion(noteCreateVer, { mode: "surgical", restoreMode: "undo-change" });
    expect(store.getNode(note.id)).toBeDefined();
    expect((store.getNode(note.id) as { content: string }).content).toBe("v2 agent polish");
    expect(store.getThread(pin.id)).toBeDefined();
    expect(undoEdited.skippedConflicts.length).toBeGreaterThanOrEqual(2);
    expect(undoEdited.skippedConflicts.some((c) => c.entityKind === "node" && c.entityId === note.id)).toBe(true);
    expect(undoEdited.skippedConflicts.some((c) => c.field === "threads")).toBe(true);

    // 2. Untouched created node (even if zIndex changed via bringToFront) CAN be cleanly undone!
    const cleanNote = store.addNoteNode({ title: "Scratch Note", content: "temp" });
    const cleanCreateVer = store.getCanvas().currentVersion;
    store.updateNode(cleanNote.id, { bringToFront: true });
    const undoClean = store.revertVersion(cleanCreateVer, { mode: "surgical", restoreMode: "undo-change" });
    expect(undoClean.skippedConflicts).toHaveLength(0);
    expect(store.getNode(cleanNote.id)).toBeUndefined();

    // 3. Created group that acquired a new member later -> preserved with conflict!
    const extraNode = store.addNoteNode({ title: "Extra Card", content: "added later" });
    const group = store.addGroup({ title: "Section A" });
    const groupCreateVer = store.getCanvas().currentVersion;
    store.updateGroup(group.id, { addNodeIds: [extraNode.id] }, agent);

    const undoGroup = store.revertVersion(groupCreateVer, { mode: "surgical", restoreMode: "undo-change" });
    expect(store.getGroup(group.id)).toBeDefined();
    expect(store.getNode(extraNode.id)?.groupId).toBe(group.id);
    expect(undoGroup.skippedConflicts.some((c) => c.entityKind === "group" && c.field === "members")).toBe(true);

    // 4. Created thread that acquired a reply later -> preserved with conflict!
    const thread = store.createThread({
      anchor: { kind: "canvas-point", x: 50, y: 50 },
      body: "Initial question",
    });
    const threadCreateVer = store.getCanvas().currentVersion;
    store.replyToThread(thread.id, { body: "Agent answer", author: "agent" }, agent);

    const undoThread = store.revertVersion(threadCreateVer, { mode: "surgical", restoreMode: "undo-change" });
    expect(store.getThread(thread.id)).toBeDefined();
    expect(store.getThread(thread.id)?.messages).toHaveLength(2);
    expect(undoThread.skippedConflicts.some((c) => c.entityKind === "thread" && c.field === "messages")).toBe(true);

    // 5. expectedHeadVersion mismatch throws 409 VERSION_CONFLICT
    const currentHead = store.getCanvas().currentVersion;
    try {
      store.revertVersion(noteCreateVer, {
        mode: "surgical",
        expectedHeadVersion: currentHead - 1,
      });
      expect.unreachable("Should have thrown VERSION_CONFLICT");
    } catch (err) {
      expect(err).toBeInstanceOf(SandboxError);
      expect((err as SandboxError).statusCode).toBe(409);
      expect((err as SandboxError).code).toBe("VERSION_CONFLICT");
    }

    // 6. idempotencyKey prevents double-revert and returns identical cached result on retry
    const retryNote = store.addNoteNode({ title: "Retryable Note", content: "before" });
    store.updateNode(retryNote.id, { content: "after" });
    const editVer = store.getCanvas().currentVersion;
    const headBefore = store.getCanvas().currentVersion;

    const firstRevert = store.revertVersion(editVer, {
      mode: "surgical",
      expectedHeadVersion: headBefore,
      idempotencyKey: "undo-op-123",
    });
    const versionAfterFirst = store.getCanvas().currentVersion;
    expect(versionAfterFirst).toBe(headBefore + 1);

    // Duplicate retry with the SAME expectedHeadVersion & idempotencyKey returns cached result without bumping version
    const secondRevert = store.revertVersion(editVer, {
      mode: "surgical",
      expectedHeadVersion: headBefore,
      idempotencyKey: "undo-op-123",
    });
    expect(store.getCanvas().currentVersion).toBe(versionAfterFirst);
    expect(secondRevert.version.version).toBe(firstRevert.version.version);
  });

  it("M8 / L3: supports surgical sourcePatch on web-preview and emits board-qualified preview URLs in Markdown export", () => {
    const dir = makeTempDir();
    const store = new CanvasStore(dir, { boardId: "board_marketing" });

    const preview = store.addWebPreviewNode({
      title: "Hero Banner",
      source: { kind: "html", html: "<h1>Initial HTML</h1>", css: "h1 { color: slate; }" },
    });

    // Simulate collaborator updating HTML
    store.updateNode(preview.id, { sourcePatch: { html: "<h1>Newer Agent HTML</h1>" } });
    // Now UI patches ONLY css via sourcePatch -> newer HTML must be preserved!
    const afterCssPatch = store.updateNode(preview.id, {
      sourcePatch: { css: "h1 { color: indigo; }" },
    });
    expect(afterCssPatch?.type).toBe("web-preview");
    if (afterCssPatch?.type === "web-preview" && afterCssPatch.source.kind === "html") {
      expect(afterCssPatch.source.html).toBe("<h1>Newer Agent HTML</h1>");
      expect(afterCssPatch.source.css).toBe("h1 { color: indigo; }");
      expect(afterCssPatch.revision).toBe(3);
    }

    // L3: Shared Markdown exporter emits board-qualified revisioned preview URL
    const md = store.buildAgentMarkdownContext();
    expect(md).toContain(`/previews/${preview.id}?board=board_marketing&rev=3`);
  });

  it("H9 / M2 / M9 / M11: enforces openContainedAssetFd, allowedImportRoots, bounded srcdoc inlining, strict image decode, and SnapshotCache disposal", async () => {
    const dir = makeTempDir();
    const wsRoot = makeTempDir();
    const outsideDir = makeTempDir();
    const store = new CanvasStore(dir, { allowedImportRoots: [wsRoot] });

    // M9: Corrupt/header-only AVIF & truncated PNG rejected before saving node or writing asset file
    const validPng = await sharp({
      create: { width: 32, height: 32, channels: 4, background: { r: 99, g: 102, b: 241, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const headerOnlyAvif = Buffer.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
      0x61, 0x76, 0x69, 0x66, 0x00, 0x00, 0x00, 0x00,
      0x61, 0x76, 0x69, 0x66, 0x6d, 0x69, 0x66, 0x31,
    ]);
    await expect(
      store.addImageNodeFromBuffer({ buffer: headerOnlyAvif, filename: "fake.avif" }),
    ).rejects.toThrow(/decode verification/i);
    await expect(
      store.addImageNodeFromBuffer({ buffer: validPng.subarray(0, 33), filename: "trunc.png" }),
    ).rejects.toThrow(/decode verification/i);
    expect(store.getCanvas().nodes).toHaveLength(0);
    expect(fs.readdirSync(store.assetsDir)).toHaveLength(0);

    // H9: setAllowedImportRoots blocks outside files and escaping symlinks
    const insidePath = path.join(wsRoot, "ok.png");
    const outsidePath = path.join(outsideDir, "secret.png");
    fs.writeFileSync(insidePath, validPng);
    fs.writeFileSync(outsidePath, validPng);
    const escapingLink = path.join(wsRoot, "escape.png");
    fs.symlinkSync(outsidePath, escapingLink);

    const imported = await store.addImageNodeFromPath({ filePath: insidePath });
    expect(imported.naturalWidth).toBe(32);
    await expect(store.addImageNodeFromPath({ filePath: outsidePath })).rejects.toThrow(/outside allowed/i);
    await expect(store.addImageNodeFromPath({ filePath: escapingLink })).rejects.toThrow(/outside allowed/i);

    // H9: openContainedAssetFd returns valid fd + stable fileKey and rejects escaping symlink
    const assetName = path.basename(imported.assetUrl);
    const opened = store.openContainedAssetFd(assetName);
    try {
      expect(opened.stat.isFile()).toBe(true);
      expect(opened.fileKey).toBe(`${opened.stat.dev}:${opened.stat.ino}:${opened.stat.mtimeMs}:${opened.stat.size}`);
    } finally {
      fs.closeSync(opened.fd);
    }
    fs.symlinkSync(outsidePath, path.join(store.assetsDir, "bad-link.png"));
    expect(() => store.openContainedAssetFd("bad-link.png")).toThrow(/escapes board assets directory/i);

    // M2: renderPreviewHtmlWithStats deduplicates reads and enforces aggregate byte budget
    const preview = store.addWebPreviewNode({
      title: "Repeated Asset Prototype",
      source: {
        kind: "html",
        html: `<img src="/assets/${assetName}" /><img src="/assets/${assetName}" /><img src="/assets/${assetName}" /><img src="/assets/${assetName}" />`,
      },
    });
    const tightBudget = store.renderPreviewHtmlWithStats(preview, { maxTotalInlinedBytes: 350 });
    const generousBudget = store.renderPreviewHtmlWithStats(preview, { maxTotalInlinedBytes: 512 * 1024 });
    expect(tightBudget.omittedAssets).toBeGreaterThan(0);
    expect(tightBudget.totalBytes).toBeLessThan(generousBudget.totalBytes);
    expect(generousBudget.omittedAssets).toBe(0);
    expect(generousBudget.html).toContain("data:image/png;base64,");
    expect(generousBudget.html).not.toContain(`/assets/${assetName}`);

    // M11: SnapshotCache.dispose() immediately rejects new snapshot bakes and drain() resolves cleanly
    const cache = new SnapshotCache(dir);
    cache.dispose();
    expect(cache.isDisposed()).toBe(true);
    await expect(
      cache.getOrBakeSnapshot({ node: preview, targetUrl: "http://127.0.0.1:1/previews/x" }),
    ).rejects.toThrow(/disposed/i);
    await cache.drain();
  });

  it("R3 P1-04 / P1-06 / P2-01 / P2-07 / P2-08 / P2-09 / P3-01: enforces creation undo focus check, idempotency re-auth, stateRevision, video cancel & validation, expectedVersion, FD buffer reads, and actorId", async () => {
    const dir = makeTempDir();
    const store = new CanvasStore(dir);

    // P2-01: bringToFront / z-order-only updates monotonically increment stateRevision even when currentVersion is unchanged
    const n1 = store.addNoteNode({ title: "Card A", content: "a" });
    const n2 = store.addNoteNode({ title: "Card B", content: "b" });
    const g1 = store.addGroup({ title: "Group A", nodeIds: [n1.id] });
    const g2 = store.addGroup({ title: "Group B", nodeIds: [n2.id] });
    const beforeRaise = store.getCanvas();
    const beforeStateRev = beforeRaise.stateRevision ?? 0;
    const beforeHistVer = beforeRaise.currentVersion;

    store.updateNode(n1.id, { bringToFront: true });
    const afterNodeRaise = store.getCanvas();
    expect(afterNodeRaise.currentVersion).toBe(beforeHistVer);
    expect(afterNodeRaise.stateRevision).toBeGreaterThan(beforeStateRev);

    store.updateGroup(g1.id, { bringToFront: true });
    const afterGroupRaise = store.getCanvas();
    expect(afterGroupRaise.currentVersion).toBe(beforeHistVer);
    expect(afterGroupRaise.stateRevision).toBeGreaterThan(afterNodeRaise.stateRevision!);
    expect(g2.id).toBeTruthy();

    // P1-04: Creation undo of a node or group added to a Focus Session afterward preserves both with a skipped conflict
    const focusedLaterNode = store.addNoteNode({ title: "Focused Later Node", content: "draft" });
    const nodeCreateVer = store.getCanvas().currentVersion;
    const laterSession = store.createFocusSession({
      name: "Review Sprint",
      nodeIds: [focusedLaterNode.id],
      restrictionMode: "write-scoped",
    });

    const undoFocusedNode = store.revertVersion(nodeCreateVer, { mode: "surgical", restoreMode: "undo-change" });
    expect(store.getNode(focusedLaterNode.id)).toBeDefined();
    expect(store.getFocusSession(laterSession.id)?.nodeIds).toContain(focusedLaterNode.id);
    expect(
      undoFocusedNode.skippedConflicts.some(
        (c) =>
          c.entityKind === "node" &&
          c.entityId === focusedLaterNode.id &&
          c.field === "focusSessions" &&
          c.reason.includes("Review Sprint"),
      ),
    ).toBe(true);

    const focusedLaterGroup = store.addGroup({ title: "Focused Later Group" });
    const groupCreateVer = store.getCanvas().currentVersion;
    store.updateFocusSession(laterSession.id, { groupIds: [focusedLaterGroup.id] });

    const undoFocusedGroup = store.revertVersion(groupCreateVer, { mode: "surgical", restoreMode: "undo-change" });
    expect(store.getGroup(focusedLaterGroup.id)).toBeDefined();
    expect(store.getFocusSession(laterSession.id)?.groupIds).toContain(focusedLaterGroup.id);
    expect(
      undoFocusedGroup.skippedConflicts.some(
        (c) =>
          c.entityKind === "group" &&
          c.entityId === focusedLaterGroup.id &&
          c.field === "focusSessions" &&
          c.reason.includes("Review Sprint"),
      ),
    ).toBe(true);

    // P1-04: Idempotency replay re-checks live authorization and re-filters returned document
    const scopedNote = store.addNoteNode({ title: "Scoped Target", content: "v1" });
    const otherNote = store.addNoteNode({ title: "Other In Scope", content: "keep" });
    const isoSess = store.createFocusSession({
      name: "Scoped Retry",
      nodeIds: [scopedNote.id, otherNote.id],
      restrictionMode: "isolated",
      allowCreate: true,
    });
    const scopedAgent = {
      role: "agent" as const,
      agentName: "retry-agent",
      principalId: "principal:retry-1",
      boundFocusSession: isoSess.id,
      isHardBound: true,
    };
    store.updateNode(scopedNote.id, { content: "v2" }, scopedAgent);
    const editVer = store.getCanvas().currentVersion;

    const firstIdem = store.revertVersion(
      editVer,
      { mode: "surgical", idempotencyKey: "idem-auth-check" },
      scopedAgent,
    );
    expect(firstIdem.document.nodes.map((n) => n.id).sort()).toEqual([scopedNote.id, otherNote.id].sort());

    // Remove otherNote from isoSess -> idempotent replay MUST re-filter returned document so otherNote is not leaked!
    store.updateFocusSession(isoSess.id, { nodeIds: [scopedNote.id] });
    const secondIdem = store.revertVersion(
      editVer,
      { mode: "surgical", idempotencyKey: "idem-auth-check" },
      scopedAgent,
    );
    expect(secondIdem.version.version).toBe(firstIdem.version.version);
    expect(secondIdem.document.nodes.map((n) => n.id)).toEqual([scopedNote.id]);

    // Remove scopedNote from isoSess -> idempotent replay MUST now fail authorization with SandboxError!
    store.updateFocusSession(isoSess.id, { nodeIds: [] });
    expect(() =>
      store.revertVersion(editVer, { mode: "surgical", idempotencyKey: "idem-auth-check" }, scopedAgent),
    ).toThrow(SandboxError);

    // P2-08: renameCanvas & updateFocusSession enforce expectedVersion (409 VERSION_CONFLICT on stale version)
    const curVer = store.getCanvas().currentVersion;
    expect(() => store.renameCanvas("Stale Rename", undefined, curVer - 1)).toThrow(SandboxError);
    expect(store.renameCanvas("Fresh Rename", undefined, curVer).name).toBe("Fresh Rename");
    const verAfterRename = store.getCanvas().currentVersion;
    expect(() =>
      store.updateFocusSession(isoSess.id, { note: "stale", expectedVersion: verAfterRename - 1 }),
    ).toThrow(SandboxError);
    expect(
      store.updateFocusSession(isoSess.id, { note: "fresh", expectedVersion: verAfterRename })?.note,
    ).toBe("fresh");

    // P2-07: Cancelled addVideoNode aborts before commit and cleans up written files
    const { buffer: realMp4, hasFfmpeg } = createTinyMp4Buffer(dir);
    const filesBeforeCancel = new Set(fs.readdirSync(store.assetsDir));
    let cancelledFlag = false;
    const cancelPromise = store.addVideoNodeFromBuffer({
      buffer: realMp4,
      filename: "cancelled-upload.mp4",
      mimeType: "video/mp4",
      isCancelled: () => cancelledFlag,
    });
    // Cancel mid-flight while ffprobe/ffmpeg runs
    cancelledFlag = true;
    await expect(cancelPromise).rejects.toThrow(/Upload cancelled/i);
    expect(Array.from(fs.readdirSync(store.assetsDir))).toEqual(Array.from(filesBeforeCancel));
    expect(store.getCanvas().nodes.some((n) => n.title === "cancelled-upload")).toBe(false);

    // P2-09: Container-only streamless MP4 rejected with 400 when ffprobe is available, cleaning up temp files
    if (hasFfmpeg) {
      const streamlessMp4 = Buffer.from([
        0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
        0x00, 0x00, 0x02, 0x00, 0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32,
      ]);
      const filesBeforeBad = new Set(fs.readdirSync(store.assetsDir));
      await expect(
        store.addVideoNodeFromBuffer({
          buffer: streamlessMp4,
          filename: "broken-container.mp4",
          mimeType: "video/mp4",
        }),
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(Array.from(fs.readdirSync(store.assetsDir))).toEqual(Array.from(filesBeforeBad));
    }

    // P1-06: readContainedAssetBuffer reads directly from verified FD
    const tinyPng = await sharp({
      create: { width: 16, height: 16, channels: 4, background: { r: 12, g: 34, b: 56, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const imgNode = await store.addImageNodeFromBuffer({ buffer: tinyPng, filename: "fd-read.png" });
    const readRes = store.readContainedAssetBuffer(path.basename(imgNode.assetUrl));
    expect(readRes.buffer.equals(tinyPng)).toBe(true);

    // P3-01: emitAgentActivity populates stable actorId
    const emitted = store.emitAgentActivity("node:added", "Agent added item", {
      nodeId: imgNode.id,
      actor: scopedAgent,
    });
    expect(emitted.actorId).toBe("principal:retry-1");
    expect(emitted.agentName).toBe("retry-agent");
  });

  it("Round 4: isolated revert omits private Focus Session names, pre-authorizes skipped targets, cancels image uploads before commit, and stages video frames via verified FD", async () => {
    const dir = makeTempDir();
    const store = new CanvasStore(dir);

    // 1. P1-04: Creation undo by isolated actor omits private Focus Session name
    const isoSession = store.createFocusSession({
      name: "Agent Sandbox",
      restrictionMode: "isolated",
      allowCreate: true,
    });
    const isolatedAgent = {
      role: "agent" as const,
      agentName: "iso-worker",
      principalId: "principal:iso-r4",
      boundFocusSession: isoSession.id,
      isHardBound: true,
    };

    const agentNode = store.addNoteNode({ title: "Agent Draft", content: "v1" }, isolatedAgent);
    const agentNodeCreateVer = store.getCanvas().currentVersion;

    // Human adds the agent's node into a separate private Focus Session
    const privateSession = store.createFocusSession({
      name: "Secret Exec Roadmap",
      nodeIds: [agentNode.id],
      restrictionMode: "isolated",
    });

    const undoRes = store.revertVersion(
      agentNodeCreateVer,
      { mode: "surgical", restoreMode: "undo-change", idempotencyKey: "r4-iso-undo-node" },
      isolatedAgent,
    );
    expect(store.getNode(agentNode.id)).toBeDefined();
    expect(store.getFocusSession(privateSession.id)?.nodeIds).toContain(agentNode.id);
    expect(undoRes.skippedConflicts).toHaveLength(1);
    expect(undoRes.skippedConflicts[0].reason).toBe("Entity is referenced by another Focus Session");
    expect(JSON.stringify(undoRes)).not.toContain("Secret Exec Roadmap");

    // Same for group creation undo
    const agentGroup = store.addGroup({ title: "Agent Group" }, isolatedAgent);
    const agentGroupCreateVer = store.getCanvas().currentVersion;
    store.updateFocusSession(privateSession.id, { groupIds: [agentGroup.id] });
    const undoGroupRes = store.revertVersion(
      agentGroupCreateVer,
      { mode: "surgical", restoreMode: "undo-change" },
      isolatedAgent,
    );
    expect(store.getGroup(agentGroup.id)).toBeDefined();
    expect(undoGroupRes.skippedConflicts).toHaveLength(1);
    expect(undoGroupRes.skippedConflicts[0].reason).toBe("Entity is referenced by another Focus Session");
    expect(JSON.stringify(undoGroupRes)).not.toContain("Secret Exec Roadmap");

    // 2. P1-04: Pre-authorize requested targets BEFORE building skipped conflicts (even if all changes would skip!)
    const secretNode = store.addNoteNode({ title: "Top Secret Board Note", content: "initial" });
    const secretCreateVer = store.getCanvas().currentVersion;
    store.updateNode(secretNode.id, { content: "edited-later" });
    // Even though undoing secretCreateVer would skip secretNode (producing 0 document diffs),
    // isolatedAgent MUST receive 403 SandboxError instead of leaking secretNode in skippedConflicts!
    expect(() =>
      store.revertVersion(secretCreateVer, { mode: "surgical", restoreMode: "undo-change" }, isolatedAgent),
    ).toThrow(SandboxError);

    // 3. P1-04: Cached idempotent revert response re-authorizes previously-skipped target & filters metadata on scope shrink
    store.updateFocusSession(isoSession.id, { nodeIds: [], groupIds: [] });
    expect(() =>
      store.revertVersion(
        agentNodeCreateVer,
        { mode: "surgical", restoreMode: "undo-change", idempotencyKey: "r4-iso-undo-node" },
        isolatedAgent,
      ),
    ).toThrow(SandboxError);

    // 4. P2-07: Cancelled addImageNodeFromBuffer (mid-decode) and addImageNodeFromPath abort before commit with 0 history entries
    const tinyPng = await sharp({
      create: { width: 16, height: 16, channels: 4, background: { r: 20, g: 120, b: 220, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const verBeforeCancel = store.getCanvas().currentVersion;
    const histBeforeCancel = store.listHistory().total;
    const filesBeforeCancel = new Set(fs.readdirSync(store.assetsDir));

    let imgCancelled = false;
    const cancelBufPromise = store.addImageNodeFromBuffer(
      { buffer: tinyPng, filename: "mid-decode-cancel.png" },
      undefined,
      { isCancelled: () => imgCancelled },
    );
    // Cancel while sharp async decode is in flight
    imgCancelled = true;
    await expect(cancelBufPromise).rejects.toThrow(/Upload cancelled/i);
    expect(store.getCanvas().currentVersion).toBe(verBeforeCancel);
    expect(store.listHistory().total).toBe(histBeforeCancel);
    expect(Array.from(fs.readdirSync(store.assetsDir))).toEqual(Array.from(filesBeforeCancel));
    expect(store.getCanvas().nodes.some((n) => n.title === "mid-decode-cancel")).toBe(false);

    const diskPngPath = path.join(dir, "path-cancel.png");
    fs.writeFileSync(diskPngPath, tinyPng);
    let pathCancelled = false;
    const cancelPathPromise = store.addImageNodeFromPath(
      { filePath: diskPngPath, title: "Path Cancel Image" },
      undefined,
      { isCancelled: () => pathCancelled },
    );
    pathCancelled = true;
    await expect(cancelPathPromise).rejects.toThrow(/Upload cancelled/i);
    expect(store.getCanvas().currentVersion).toBe(verBeforeCancel);
    expect(store.listHistory().total).toBe(histBeforeCancel);
    expect(Array.from(fs.readdirSync(store.assetsDir))).toEqual(Array.from(filesBeforeCancel));

    // 5. P1-06: extractContainedVideoFrame stages bytes from verified FD and rejects symlink escapes
    const { buffer: realMp4, hasFfmpeg } = createTinyMp4Buffer(dir);
    if (hasFfmpeg) {
      const videoNode = await store.addVideoNodeFromBuffer({
        buffer: realMp4,
        filename: "staged-frame.mp4",
        mimeType: "video/mp4",
      });
      const frameBuf = await store.extractContainedVideoFrame(videoNode, 0);
      expect(frameBuf).not.toBeNull();
      // PNG magic bytes: 89 50 4E 47
      expect(frameBuf!.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(true);

      // Replace stored video asset with a symlink escaping assetsDir -> must throw 403
      const outsideVideo = path.join(dir, "outside-video.mp4");
      fs.writeFileSync(outsideVideo, realMp4);
      const storedAssetPath = path.join(store.assetsDir, path.basename(videoNode.assetUrl));
      fs.unlinkSync(storedAssetPath);
      fs.symlinkSync(outsideVideo, storedAssetPath);
      await expect(store.extractContainedVideoFrame(videoNode, 0)).rejects.toMatchObject({ statusCode: 403 });
    }
  });
});
