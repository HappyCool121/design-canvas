import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import sharp from "sharp";
import WebSocket from "ws";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCanvasApp } from "./app.js";
import { BoardManager } from "./board-manager.js";
import { createProxiedMcpServer, resolveStdioConfig } from "./mcp-stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { ServerWsMessage } from "../shared/types.js";

const cleanups: (() => Promise<void> | void)[] = [];
let savedDesignCanvasBoard: string | undefined;
let savedDesignCanvasUrl: string | undefined;

beforeEach(() => {
  savedDesignCanvasBoard = process.env.DESIGN_CANVAS_BOARD;
  savedDesignCanvasUrl = process.env.DESIGN_CANVAS_URL;
  delete process.env.DESIGN_CANVAS_BOARD;
  delete process.env.DESIGN_CANVAS_URL;
});

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  if (savedDesignCanvasBoard === undefined) delete process.env.DESIGN_CANVAS_BOARD;
  else process.env.DESIGN_CANVAS_BOARD = savedDesignCanvasBoard;
  if (savedDesignCanvasUrl === undefined) delete process.env.DESIGN_CANVAS_URL;
  else process.env.DESIGN_CANVAS_URL = savedDesignCanvasUrl;
});

async function callMcp(baseUrl: string, method: string, params: Record<string, unknown>, id = 1) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params,
    }),
  });
  expect(res.status).toBe(200);
  const contentType = res.headers.get("content-type") || "";
  const raw = await res.text();
  if (contentType.includes("text/event-stream")) {
    const dataLine = raw
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .pop();
    return JSON.parse(dataLine || "{}");
  }
  return JSON.parse(raw);
}

describe("REST API, WebSocket sync, and MCP Streamable HTTP", () => {
  it("syncs human uploads and MCP agent replies/notes live over WebSockets", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-e2e-test-"));
    const { httpServer, wss } = createCanvasApp({ dataDir, serveStaticDist: false });

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    const { port } = httpServer.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/ws`;

    cleanups.push(async () => {
      wss.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    // Connect a browser-like WebSocket client
    const wsMessages: ServerWsMessage[] = [];
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.on("message", (data) => {
      wsMessages.push(JSON.parse(String(data)) as ServerWsMessage);
    });
    cleanups.push(() => ws.close());

    // 1. Human uploads an image via multipart REST endpoint
    const pngBytes = await sharp({
      create: { width: 500, height: 320, channels: 4, background: { r: 224, g: 231, b: 255, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(pngBytes)], { type: "image/png" }), "pricing-card.png");
    form.append("title", "Pricing Card Ref");
    form.append("description", "Love the subtle elevation and tier badge");

    const uploadRes = await fetch(`${baseUrl}/api/assets/upload`, { method: "POST", body: form });
    expect(uploadRes.status).toBe(201);
    const imageNode = (await uploadRes.json()) as { id: string; title: string };
    expect(imageNode.title).toBe("Pricing Card Ref");

    // 2. Human drops a comment pin on the image
    const threadRes = await fetch(`${baseUrl}/api/threads`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        anchor: { kind: "node-point", nodeId: imageNode.id, nx: 0.5, ny: 0.2 },
        body: "Use this highlighted Pro badge style",
        author: "human",
      }),
    });
    expect(threadRes.status).toBe(201);
    const thread = (await threadRes.json()) as { id: string; pinNumber: number };
    expect(thread.pinNumber).toBe(1);

    // 3. Agent calls MCP `tools/list`
    const listResp = await callMcp(baseUrl, "tools/list", {}, 1);
    const toolNames = (listResp.result.tools as { name: string }[]).map((t) => t.name);
    expect(toolNames).toContain("get_canvas");
    expect(toolNames).toContain("inspect_node");
    expect(toolNames).toContain("reply_to_comment");
    expect(toolNames).toContain("add_note");

    // 4. Agent calls MCP `inspect_node` and receives text + annotated PNG image
    const inspectResp = await callMcp(
      baseUrl,
      "tools/call",
      { name: "inspect_node", arguments: { nodeId: imageNode.id, includePins: true } },
      2,
    );
    const content = inspectResp.result.content as { type: string; text?: string; data?: string; mimeType?: string }[];
    expect(content).toHaveLength(2);
    expect(content[0].type).toBe("text");
    expect(content[0].text).toContain("Use this highlighted Pro badge style");
    expect(content[1].type).toBe("image");
    expect(content[1].mimeType).toBe("image/png");
    expect((content[1].data || "").length).toBeGreaterThan(200);

    // 5. Agent replies to the human's comment pin and adds a summary note via MCP
    await callMcp(
      baseUrl,
      "tools/call",
      {
        name: "reply_to_comment",
        arguments: { threadId: thread.id, body: "Will mirror this badge with indigo-600." },
      },
      3,
    );
    await callMcp(
      baseUrl,
      "tools/call",
      {
        name: "add_note",
        arguments: { title: "Agent Design Plan", content: "1. Build 3-tier pricing grid\n2. Add Pro badge" },
      },
      4,
    );

    // Wait briefly for WS frames to arrive
    await new Promise((r) => setTimeout(r, 80));

    // Verify browser WS client received live agent activity & final synced canvas state
    const activities = wsMessages.filter((m) => m.type === "agent:activity");
    expect(activities.length).toBeGreaterThanOrEqual(2);

    const lastSync = [...wsMessages].reverse().find((m) => m.type === "canvas:sync");
    expect(lastSync?.type).toBe("canvas:sync");
    if (lastSync?.type === "canvas:sync") {
      expect(lastSync.document.nodes).toHaveLength(2);
      expect(lastSync.document.threads[0].messages).toHaveLength(2);
      expect(lastSync.document.threads[0].messages[1].author).toBe("agent");
    }

    // 6. Agent adds a live inline HTML web-preview via MCP, human pins it, agent inspects live Chrome annotated PNG & iterates
    const addPreviewResp = await callMcp(
      baseUrl,
      "tools/call",
      {
        name: "add_web_preview",
        arguments: {
          title: "Live Hero Prototype",
          html: "<div style='min-height:100vh;background:#0f172a;color:#fff;padding:40px'><h1>Jellyfish Studio</h1></div>",
          viewportPreset: "laptop",
        },
      },
      5,
    );
    const createdPreview = JSON.parse(addPreviewResp.result.content[0].text) as {
      id: string;
      revision: number;
    };
    expect(createdPreview.revision).toBe(1);

    // Verify /previews/:id serves the HTML document
    const previewHtmlRes = await fetch(`${baseUrl}/previews/${createdPreview.id}`);
    expect(previewHtmlRes.status).toBe(200);
    expect(await previewHtmlRes.text()).toContain("Jellyfish Studio");

    // Human drops a pin on the web preview
    const previewPinRes = await fetch(`${baseUrl}/api/threads`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        anchor: { kind: "node-point", nodeId: createdPreview.id, nx: 0.4, ny: 0.3 },
        body: "Make headline glow slightly",
        author: "human",
      }),
    });
    expect(previewPinRes.status).toBe(201);

    // Agent calls inspect_node on the web preview and receives annotated live screenshot
    const inspectPreviewResp = await callMcp(
      baseUrl,
      "tools/call",
      { name: "inspect_node", arguments: { nodeId: createdPreview.id, includePins: true } },
      6,
    );
    const previewParts = inspectPreviewResp.result.content as {
      type: string;
      text?: string;
      data?: string;
      mimeType?: string;
    }[];
    expect(previewParts[0].text).toContain("Make headline glow slightly");
    expect(previewParts.some((p) => p.type === "image" && p.mimeType === "image/png")).toBe(true);

    // Agent updates the HTML live and revision increments
    const updatePreviewResp = await callMcp(
      baseUrl,
      "tools/call",
      {
        name: "update_web_preview",
        arguments: {
          nodeId: createdPreview.id,
          html: "<div style='min-height:100vh;background:#0f172a;color:#c7d2fe;padding:40px'><h1>Jellyfish Studio v2</h1></div>",
        },
      },
      7,
    );
    const updatedPreview = JSON.parse(updatePreviewResp.result.content[0].text) as {
      revision: number;
    };
    expect(updatedPreview.revision).toBe(2);

    // 7. Snapshot endpoint bakes once (MISS) and serves instantly from disk cache on second request (HIT)
    const snap1 = await fetch(`${baseUrl}/api/nodes/${createdPreview.id}/snapshot?rev=2`);
    expect(snap1.status).toBe(200);
    expect(snap1.headers.get("content-type")).toBe("image/png");
    expect(snap1.headers.get("x-snapshot-cache")).toBe("MISS");

    const snap2 = await fetch(`${baseUrl}/api/nodes/${createdPreview.id}/snapshot?rev=2`);
    expect(snap2.status).toBe(200);
    expect(snap2.headers.get("x-snapshot-cache")).toBe("HIT");

    // 8. Groups & Shared Context via MCP + inspect_node group enrichment
    const createGroupResp = await callMcp(
      baseUrl,
      "tools/call",
      {
        name: "create_group",
        arguments: {
          title: "Hero Exploration",
          description: "Compare pricing badge styling with live hero prototype",
          nodeIds: [imageNode.id, createdPreview.id],
          color: "violet",
        },
      },
      8,
    );
    const createdGroup = JSON.parse(createGroupResp.result.content[0].text) as { id: string; title: string };
    expect(createdGroup.title).toBe("Hero Exploration");

    const inspectGroupedNode = await callMcp(
      baseUrl,
      "tools/call",
      { name: "inspect_node", arguments: { nodeId: imageNode.id, includePins: false } },
      9,
    );
    expect(inspectGroupedNode.result.content[0].text).toContain('Part of Group: "Hero Exploration"');
    expect(inspectGroupedNode.result.content[0].text).toContain(
      "Compare pricing badge styling with live hero prototype",
    );

    const inspectGroupResp = await callMcp(
      baseUrl,
      "tools/call",
      { name: "inspect_group", arguments: { groupId: createdGroup.id, includeVisuals: true } },
      10,
    );
    const groupParts = inspectGroupResp.result.content as { type: string; text?: string }[];
    expect(groupParts[0].text).toContain("Hero Exploration");
    expect(groupParts.some((p) => p.type === "image")).toBe(true);

    // 9. Current Focus via REST + MCP get_focus / set_focus
    const focusRes = await fetch(`${baseUrl}/api/focus`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        groupIds: [createdGroup.id],
        nodeIds: [createdPreview.id],
        note: "Make the headline glow match the reference card",
      }),
    });
    expect(focusRes.status).toBe(200);

    const getFocusResp = await callMcp(
      baseUrl,
      "tools/call",
      { name: "get_focus", arguments: { includeVisuals: true } },
      11,
    );
    const focusParts = getFocusResp.result.content as { type: string; text?: string }[];
    expect(focusParts[0].text).toContain("Make the headline glow match the reference card");
    expect(focusParts[0].text).toContain("[FOCUSED GROUP] Hero Exploration");
    expect(focusParts.some((p) => p.type === "image")).toBe(true);

    const setFocusResp = await callMcp(
      baseUrl,
      "tools/call",
      { name: "set_focus", arguments: { nodeIds: [imageNode.id], note: "Check spacing here" } },
      12,
    );
    const updatedFocus = JSON.parse(setFocusResp.result.content[0].text) as {
      nodeIds: string[];
      note: string;
    };
    expect(updatedFocus.nodeIds).toEqual([imageNode.id]);
    expect(updatedFocus.note).toBe("Check spacing here");

    // 10. Native Video Upload, HTTP Range streaming, timestamped pin, annotated frame, and MCP inspect/add_video_from_path
    const sampleMp4Path = path.join(dataDir, "sample-motion.mp4");
    let hasFfmpeg = false;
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
          "color=c=0x4f46e5:s=320x180:d=1.2",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          sampleMp4Path,
        ],
        { timeout: 10000 },
      );
      hasFfmpeg = true;
    } catch {
      // Minimal valid ISO BMFF ftyp box so magic-byte video validation passes without ffmpeg
      fs.writeFileSync(
        sampleMp4Path,
        Buffer.from([
          0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
          0x00, 0x00, 0x02, 0x00, 0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32,
        ]),
      );
    }

    const videoForm = new FormData();
    videoForm.append(
      "file",
      new Blob([new Uint8Array(fs.readFileSync(sampleMp4Path))], { type: "video/mp4" }),
      "motion-ref.mp4",
    );
    videoForm.append("title", "Motion Ref Clip");
    videoForm.append("description", "Copy the easing curve from this clip");

    const videoUploadRes = await fetch(`${baseUrl}/api/assets/upload`, {
      method: "POST",
      body: videoForm,
    });
    expect(videoUploadRes.status).toBe(201);
    const videoNode = (await videoUploadRes.json()) as {
      id: string;
      type: string;
      assetUrl: string;
      posterUrl: string | null;
      naturalWidth: number;
      naturalHeight: number;
    };
    expect(videoNode.type).toBe("video");
    expect(videoNode.assetUrl).toMatch(/^\/assets\/.*\.mp4$/);

    // Verify HTTP Range requests work for native HTML5 <video> seeking
    const rangeRes = await fetch(`${baseUrl}${videoNode.assetUrl}`, {
      headers: { Range: "bytes=0-15" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("accept-ranges")).toBe("bytes");

    // Drop a timestamped pin on the video
    const videoPinRes = await fetch(`${baseUrl}/api/threads`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        anchor: { kind: "node-point", nodeId: videoNode.id, nx: 0.6, ny: 0.4, timestamp: 0.5 },
        body: "Match this button glow timing",
        author: "human",
      }),
    });
    expect(videoPinRes.status).toBe(201);

    // MCP inspect_node on video returns text + annotated PNG frame (when ffmpeg available)
    const inspectVideoResp = await callMcp(
      baseUrl,
      "tools/call",
      { name: "inspect_node", arguments: { nodeId: videoNode.id, includePins: true, timestamp: 0.5 } },
      13,
    );
    const videoParts = inspectVideoResp.result.content as {
      type: string;
      text?: string;
      mimeType?: string;
    }[];
    expect(videoParts[0].text).toContain("Match this button glow timing");
    expect(videoParts[0].text).toContain("@ 0:00 (0.50s)");
    if (hasFfmpeg) {
      expect(videoParts.some((p) => p.type === "image" && p.mimeType === "image/png")).toBe(true);
      const annotatedVideoRes = await fetch(`${baseUrl}/api/nodes/${videoNode.id}/annotated?t=0.5`);
      expect(annotatedVideoRes.status).toBe(200);
      expect(annotatedVideoRes.headers.get("content-type")).toBe("image/png");
    }

    // MCP add_video_from_path works cleanly
    const addVideoMcpResp = await callMcp(
      baseUrl,
      "tools/call",
      {
        name: "add_video_from_path",
        arguments: { filePath: sampleMp4Path, title: "Agent Placed Video", loop: false },
      },
      14,
    );
    const agentVideo = JSON.parse(addVideoMcpResp.result.content[0].text) as {
      id: string;
      type: string;
      title: string;
      loop: boolean;
    };
    expect(agentVideo.type).toBe("video");
    expect(agentVideo.title).toBe("Agent Placed Video");
    expect(agentVideo.loop).toBe(false);
  }, 35_000);

  it("coordinates two sandboxed MCP agents with named focus sessions, exclusive locks, and version history revert", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-multi-agent-test-"));
    const { httpServer, wss } = createCanvasApp({ dataDir, serveStaticDist: false });

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    const { port } = httpServer.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsUrl = `ws://127.0.0.1:${port}/ws`;

    cleanups.push(async () => {
      wss.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const wsMessages: ServerWsMessage[] = [];
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.on("message", (data) => {
      wsMessages.push(JSON.parse(String(data)) as ServerWsMessage);
    });
    cleanups.push(() => ws.close());

    // Helper to call scoped HTTP MCP URL
    async function callScopedMcp(
      endpointUrl: string,
      toolName: string,
      args: Record<string, unknown>,
      id: number,
    ) {
      const res = await fetch(endpointUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: toolName, arguments: args },
        }),
      });
      expect(res.status).toBe(200);
      const ct = res.headers.get("content-type") || "";
      const raw = await res.text();
      if (ct.includes("text/event-stream")) {
        const line = raw
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trim())
          .pop();
        return JSON.parse(line || "{}");
      }
      return JSON.parse(raw);
    }

    // 1. Human creates two nodes and two named focus sessions via REST
    const heroNode = (await (
      await fetch(`${baseUrl}/api/nodes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "note", title: "Hero Card", content: "Original Hero" }),
      })
    ).json()) as { id: string };

    const sidebarNode = (await (
      await fetch(`${baseUrl}/api/nodes`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "note", title: "Sidebar Card", content: "Original Sidebar" }),
      })
    ).json()) as { id: string };

    const heroSessionRes = await fetch(`${baseUrl}/api/focus-sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Hero",
        color: "indigo",
        nodeIds: [heroNode.id],
        restrictionMode: "write-scoped",
        allowCreate: true,
        exclusiveWriteLock: true,
        assignedAgent: "claude-hero",
      }),
    });
    expect(heroSessionRes.status).toBe(201);

    const sidebarSessionRes = await fetch(`${baseUrl}/api/focus-sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Sidebar",
        color: "emerald",
        nodeIds: [sidebarNode.id],
        restrictionMode: "isolated",
        allowCreate: true,
        exclusiveWriteLock: false,
        assignedAgent: "codex-sidebar",
      }),
    });
    expect(sidebarSessionRes.status).toBe(201);

    const heroMcpUrl = `${baseUrl}/mcp?focus=Hero&agent=claude-hero`;
    const sidebarMcpUrl = `${baseUrl}/mcp?focus=Sidebar&agent=codex-sidebar`;
    const unscopedMcpUrl = `${baseUrl}/mcp`;

    // 2. Hero agent (write-scoped) can inspect Sidebar node for context, but CANNOT edit it
    const heroInspectSidebar = await callScopedMcp(
      heroMcpUrl,
      "inspect_node",
      { nodeId: sidebarNode.id },
      1,
    );
    expect(heroInspectSidebar.result.isError).toBeFalsy();
    expect(heroInspectSidebar.result.content[0].text).toContain("Original Sidebar");

    const heroEditSidebar = await callScopedMcp(
      heroMcpUrl,
      "update_node",
      { nodeId: sidebarNode.id, content: "Illegal edit" },
      2,
    );
    expect(heroEditSidebar.result.isError).toBe(true);
    expect(heroEditSidebar.result.content[0].text).toContain("SANDBOX_WRITE_DENIED");

    // 3. Isolated Sidebar agent CANNOT see Hero node in get_canvas or inspect_node
    const sidebarCanvasResp = await callScopedMcp(sidebarMcpUrl, "get_canvas", {}, 3);
    expect(sidebarCanvasResp.result.content[0].text).toContain("Sidebar Card");
    expect(sidebarCanvasResp.result.content[0].text).not.toContain("Hero Card");

    const sidebarInspectHero = await callScopedMcp(
      sidebarMcpUrl,
      "inspect_node",
      { nodeId: heroNode.id },
      4,
    );
    expect(sidebarInspectHero.result.isError).toBe(true);
    expect(sidebarInspectHero.result.content[0].text).toContain("SANDBOX_READ_DENIED");

    // 4. Unscoped Agent C is blocked from editing Hero Card because Hero session holds exclusiveWriteLock
    const unscopedEditHero = await callScopedMcp(
      unscopedMcpUrl,
      "update_node",
      { nodeId: heroNode.id, content: "Unscoped hijack", agentName: "rogue-agent" },
      5,
    );
    expect(unscopedEditHero.result.isError).toBe(true);
    expect(unscopedEditHero.result.content[0].text).toContain("EXCLUSIVE_LOCK_CONFLICT");

    // 5. Both agents edit their own scoped nodes, create a checkpoint, and inspect history
    const heroCpResp = await callScopedMcp(
      heroMcpUrl,
      "create_checkpoint",
      { label: "Hero Pre-Edit" },
      6,
    );
    const heroCp = JSON.parse(heroCpResp.result.content[0].text) as { version: number };

    const heroUpdateResp = await callScopedMcp(
      heroMcpUrl,
      "update_node",
      { nodeId: heroNode.id, content: "Updated by claude-hero" },
      7,
    );
    expect(heroUpdateResp.result.isError).toBeFalsy();

    const sidebarUpdateResp = await callScopedMcp(
      sidebarMcpUrl,
      "update_node",
      { nodeId: sidebarNode.id, content: "Updated by codex-sidebar" },
      8,
    );
    expect(sidebarUpdateResp.result.isError).toBeFalsy();

    // Hero agent tries full revert -> blocked!
    const heroFullRevert = await callScopedMcp(
      heroMcpUrl,
      "revert_version",
      { version: heroCp.version, mode: "full" },
      9,
    );
    expect(heroFullRevert.result.isError).toBe(true);
    expect(heroFullRevert.result.content[0].text).toContain("SANDBOX_WRITE_DENIED");

    // Hero agent lists history, inspects its edit version, and surgically reverts ONLY Hero Card
    const heroHistResp = await callScopedMcp(heroMcpUrl, "list_history", { entityId: heroNode.id }, 10);
    const heroHist = JSON.parse(heroHistResp.result.content[0].text) as {
      entries: Array<{ version: number; actor: { name: string } }>;
    };
    const heroEditEntry = heroHist.entries.find((e) => e.actor.name === "claude-hero");
    expect(heroEditEntry).toBeDefined();

    const heroSurgicalRevert = await callScopedMcp(
      heroMcpUrl,
      "revert_version",
      { version: heroEditEntry!.version, mode: "surgical" },
      11,
    );
    expect(heroSurgicalRevert.result.isError).toBeFalsy();

    // Verify Hero Card reverted to Original Hero while Sidebar Card STILL has codex-sidebar's edit!
    const canvasDoc = (await (await fetch(`${baseUrl}/api/canvas`)).json()) as {
      nodes: Array<{ id: string; content?: string }>;
    };
    expect(canvasDoc.nodes.find((n) => n.id === heroNode.id)?.content).toBe("Original Hero");
    expect(canvasDoc.nodes.find((n) => n.id === sidebarNode.id)?.content).toBe("Updated by codex-sidebar");

    // Human full-board restore via REST reverts Sidebar Card too & emits history:updated over WS
    const humanRestoreRes = await fetch(`${baseUrl}/api/history/${heroCp.version}/revert`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "full" }),
    });
    expect(humanRestoreRes.status).toBe(200);

    await new Promise((r) => setTimeout(r, 80));
    expect(wsMessages.some((m) => m.type === "history:updated")).toBe(true);

    const finalDoc = (await (await fetch(`${baseUrl}/api/canvas`)).json()) as {
      nodes: Array<{ id: string; content?: string }>;
    };
    expect(finalDoc.nodes.find((n) => n.id === sidebarNode.id)?.content).toBe("Original Sidebar");
  }, 20_000);

  it("blocks cross-origin / DNS-rebinding requests, rejects invalid local media paths, supports MCP boardId routing, optimistic concurrency, and surgical patch_web_preview", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-hardening-test-"));
    const boardManager = new BoardManager({ rootDir: dataDir });
    const { httpServer, wss } = createCanvasApp({ boardManager, serveStaticDist: false });

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    const { port } = httpServer.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    cleanups.push(async () => {
      wss.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    // 1. Security: block external Origin on REST and MCP endpoints
    const evilOriginRest = await fetch(`${baseUrl}/api/canvas`, {
      headers: { Origin: "https://evil.example" },
    });
    expect(evilOriginRest.status).toBe(403);

    const evilOriginMcp = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Origin: "https://evil.example",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(evilOriginMcp.status).toBe(403);

    // Security: block non-loopback WebSocket Origin
    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
          origin: "https://evil.example",
        });
        ws.once("open", () => {
          ws.close();
          resolve();
        });
        ws.once("error", (err) => reject(err));
      }),
    ).rejects.toThrow();

    // 2. Security: reject non-image / spoofed local files in add_image & add_video
    const secretTxtPath = path.join(dataDir, "secret.txt");
    const fakePngPath = path.join(dataDir, "spoofed.png");
    const fakeMp4Path = path.join(dataDir, "spoofed.mp4");
    fs.writeFileSync(secretTxtPath, "SECRET_API_TOKEN=12345");
    fs.writeFileSync(fakePngPath, "NOT_A_REAL_PNG_FILE");
    fs.writeFileSync(fakeMp4Path, "NOT_A_REAL_VIDEO_FILE");

    const badExtImg = await callMcp(baseUrl, "tools/call", {
      name: "add_image",
      arguments: { filePath: secretTxtPath },
    });
    expect(badExtImg.result.isError).toBe(true);

    const spoofedImg = await callMcp(baseUrl, "tools/call", {
      name: "add_image",
      arguments: { filePath: fakePngPath },
    });
    expect(spoofedImg.result.isError).toBe(true);

    const spoofedVid = await callMcp(baseUrl, "tools/call", {
      name: "add_video",
      arguments: { filePath: fakeMp4Path },
    });
    expect(spoofedVid.result.isError).toBe(true);

    // 3. Multi-board MCP routing via explicit boardId argument even when Board A is active
    const boardBRes = await fetch(`${baseUrl}/api/boards`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Secondary Board B", setActive: false }),
    });
    expect(boardBRes.status).toBe(201);
    const boardB = (await boardBRes.json()) as { id: string };

    // Board A is still the active board; target Board B explicitly via boardId
    const addedToB = await callMcp(baseUrl, "tools/call", {
      name: "add_note",
      arguments: {
        boardId: boardB.id,
        title: "Note on Board B",
        content: "Isolated to B",
        agentName: "codex-b",
      },
    });
    expect(addedToB.result.isError).toBeFalsy();
    const noteB = JSON.parse(addedToB.result.content[0].text) as { id: string };

    const boardADoc = (await (await fetch(`${baseUrl}/api/canvas`)).json()) as {
      nodes: Array<{ id: string }>;
    };
    expect(boardADoc.nodes.some((n) => n.id === noteB.id)).toBe(false);

    const boardBDocRes = await callMcp(baseUrl, "tools/call", {
      name: "get_canvas",
      arguments: { boardId: boardB.id },
    });
    expect(boardBDocRes.result.isError).toBeFalsy();
    const boardBMarkdown = String(boardBDocRes.result.content[0].text);
    expect(boardBMarkdown).toContain("Secondary Board B");
    expect(boardBMarkdown).toContain(noteB.id);
    expect(boardBMarkdown).toContain("Note on Board B");

    // 4. Optimistic concurrency (expectedVersion) blocks stale writes
    const staleUpdate = await callMcp(baseUrl, "tools/call", {
      name: "update_node",
      arguments: {
        boardId: boardB.id,
        nodeId: noteB.id,
        content: "Should conflict",
        expectedVersion: 1,
        agentName: "codex-b",
      },
    });
    expect(staleUpdate.result.isError).toBe(true);
    expect(staleUpdate.result.content[0].text).toContain("VERSION_CONFLICT");

    // 5. Surgical patch_web_preview updates HTML and CSS while bumping revision
    const createdPreview = await callMcp(baseUrl, "tools/call", {
      name: "add_web_preview",
      arguments: {
        boardId: boardB.id,
        title: "CTA Card",
        html: "<button class='cta'>Buy Now</button>",
        css: ".cta { color: blue; }",
        agentName: "claude-ui",
      },
    });
    expect(createdPreview.result.isError).toBeFalsy();
    const previewNode = JSON.parse(createdPreview.result.content[0].text) as {
      id: string;
      revision: number;
    };

    const patchedHtml = await callMcp(baseUrl, "tools/call", {
      name: "patch_web_preview",
      arguments: {
        boardId: boardB.id,
        nodeId: previewNode.id,
        target: "html",
        find: "Buy Now",
        replace: "Start Free Trial",
        agentName: "claude-ui",
      },
    });
    expect(patchedHtml.result.isError).toBeFalsy();
    const patchedNode = JSON.parse(patchedHtml.result.content[0].text) as {
      source: { kind: string; html: string; css?: string };
      revision: number;
    };
    expect(patchedNode.source.html).toContain("Start Free Trial");
    expect(patchedNode.source.css).toBe(".cta { color: blue; }");
    expect(patchedNode.revision).toBeGreaterThan(previewNode.revision);

    // Delete Board B via REST and confirm deleting last board is rejected
    const delBRes = await fetch(`${baseUrl}/api/boards/${encodeURIComponent(boardB.id)}`, {
      method: "DELETE",
    });
    expect(delBRes.status).toBe(200);

    const remainingBoards = (await (await fetch(`${baseUrl}/api/boards`)).json()) as {
      boards: Array<{ id: string }>;
    };
    expect(remainingBoards.boards.length).toBe(1);
    const delLastRes = await fetch(
      `${baseUrl}/api/boards/${encodeURIComponent(remainingBoards.boards[0].id)}`,
      { method: "DELETE" },
    );
    expect(delLastRes.status).toBe(400);
  }, 20_000);

  it("serves built Vite frontend /assets/* alongside uploaded board /assets/* without hijacking static bundles", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-static-assets-test-"));
    const staticDistDir = path.join(dataDir, "web-dist");
    fs.mkdirSync(path.join(staticDistDir, "assets"), { recursive: true });
    fs.writeFileSync(
      path.join(staticDistDir, "index.html"),
      '<!doctype html><html><head><script type="module" src="/assets/index-test.js"></script></head><body><div id="root"></div></body></html>',
    );
    fs.writeFileSync(
      path.join(staticDistDir, "assets", "index-test.js"),
      'console.log("design-canvas-bundle");',
    );

    const boardManager = new BoardManager({ rootDir: dataDir });
    const { httpServer, wss } = createCanvasApp({
      boardManager,
      serveStaticDist: true,
      staticDistDir,
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    const { port } = httpServer.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    cleanups.push(async () => {
      wss.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const htmlRes = await fetch(`${baseUrl}/`);
    expect(htmlRes.status).toBe(200);
    expect(await htmlRes.text()).toContain("/assets/index-test.js");

    const jsRes = await fetch(`${baseUrl}/assets/index-test.js`);
    expect(jsRes.status).toBe(200);
    expect(await jsRes.text()).toContain("design-canvas-bundle");

    const missingRes = await fetch(`${baseUrl}/assets/does-not-exist.png`);
    expect(missingRes.status).toBe(404);
  });

  it("P2-01, P2-04, P2-05, P3-07: blocks phantom boards, scopes hard-bound list_boards, patches literally with version-first checks, emits canonical preview URLs, and parses stdio config", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-mcp-audit-test-"));
    const boardManager = new BoardManager({ rootDir: dataDir });
    const boardB = boardManager.createBoard({ name: "Board Beta", setActive: false });
    const { httpServer, wss } = createCanvasApp({ boardManager, serveStaticDist: false });

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    const { port } = httpServer.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    cleanups.push(async () => {
      wss.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const boardCountBefore = boardManager.listBoards().length;

    // P2-01: Unknown boardId returns MCP error WITHOUT creating a phantom board
    const unknownResp = await callMcp(baseUrl, "tools/call", {
      name: "get_canvas",
      arguments: { boardId: "ghost_board_does_not_exist" },
    });
    expect(unknownResp.result.isError).toBe(true);
    expect(unknownResp.result.content[0].text).toMatch(/not found/i);
    expect(boardManager.listBoards().length).toBe(boardCountBefore);

    // P2-01: Hard-bound MCP endpoint (/mcp?board=boardB) rejects other boards without creating phantoms
    // and list_boards only advertises the bound board
    const boundMcpUrl = `${baseUrl}/mcp?board=${encodeURIComponent(boardB.id)}`;
    const callBound = async (toolName: string, args: Record<string, unknown>, id: number) => {
      const res = await fetch(boundMcpUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: toolName, arguments: args },
        }),
      });
      expect(res.status).toBe(200);
      const ct = res.headers.get("content-type") || "";
      const raw = await res.text();
      if (ct.includes("text/event-stream")) {
        const line = raw
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trim())
          .pop();
        return JSON.parse(line || "{}");
      }
      return JSON.parse(raw);
    };

    const escapeResp = await callBound("get_canvas", { boardId: "phantom_escape_board" }, 1);
    expect(escapeResp.result.isError).toBe(true);
    expect(escapeResp.result.content[0].text).toContain("SANDBOX_ESCAPE_DENIED");
    expect(boardManager.listBoards().length).toBe(boardCountBefore);

    const boundListResp = await callBound("list_boards", {}, 2);
    const boundList = JSON.parse(boundListResp.result.content[0].text) as {
      isBoardHardBound: boolean;
      boundBoardId: string;
      boards: Array<{ id: string }>;
    };
    expect(boundList.isBoardHardBound).toBe(true);
    expect(boundList.boundBoardId).toBe(boardB.id);
    expect(boundList.boards.map((b) => b.id)).toEqual([boardB.id]);

    // P2-05: patch_web_preview treats `$&`, `$1`, `$$` literally in single-match mode AND checks expectedVersion FIRST
    const addPreviewResp = await callMcp(baseUrl, "tools/call", {
      name: "add_web_preview",
      arguments: {
        boardId: boardB.id,
        title: "Pricing Banner",
        html: "<div class='price'>PRICE_TOKEN</div>",
      },
    });
    const preview = JSON.parse(addPreviewResp.result.content[0].text) as { id: string; revision: number };

    const literalPatchResp = await callMcp(baseUrl, "tools/call", {
      name: "patch_web_preview",
      arguments: {
        boardId: boardB.id,
        nodeId: preview.id,
        target: "html",
        find: "PRICE_TOKEN",
        replace: "$& $1 $$99",
        replaceAll: false,
      },
    });
    expect(literalPatchResp.result.isError).toBeFalsy();
    const patched = JSON.parse(literalPatchResp.result.content[0].text) as {
      source: { html: string };
      revision: number;
    };
    expect(patched.source.html).toBe("<div class='price'>$& $1 $$99</div>");

    // Stale expectedVersion with a snippet that no longer exists must return VERSION_CONFLICT (not snippet-not-found)
    const stalePatchResp = await callMcp(baseUrl, "tools/call", {
      name: "patch_web_preview",
      arguments: {
        boardId: boardB.id,
        nodeId: preview.id,
        target: "html",
        find: "PRICE_TOKEN",
        replace: "New Price",
        expectedVersion: 1,
      },
    });
    expect(stalePatchResp.result.isError).toBe(true);
    expect(stalePatchResp.result.content[0].text).toContain("VERSION_CONFLICT");

    // P3-07: get_canvas preview URLs (both JSON and Markdown) include ?board= and &rev=
    const canvasResp = await callMcp(baseUrl, "tools/call", {
      name: "get_canvas",
      arguments: { boardId: boardB.id },
    });
    const canvasText = String(canvasResp.result.content[0].text);
    const expectedCanonicalUrl = `/previews/${encodeURIComponent(preview.id)}?board=${encodeURIComponent(boardB.id)}&rev=${patched.revision}`;
    const [mdPart, jsonPart] = canvasText.split("\n\n---\nJSON Summary:\n");
    expect(mdPart).toContain(expectedCanonicalUrl);
    const parsedSummary = JSON.parse(jsonPart) as { nodes: Array<{ id: string; url?: string }> };
    expect(parsedSummary.nodes.find((n) => n.id === preview.id)?.url).toBe(expectedCanonicalUrl);

    // P2-04: resolveStdioConfig reads DESIGN_CANVAS_URL (stripping /mcp), falls back to CANVAS_SERVER_URL, and parses --offline
    const cfgFromDesignUrl = resolveStdioConfig([], {
      DESIGN_CANVAS_URL: "http://127.0.0.1:4555/mcp?board=board_xyz&focus=Hero&agent=codex",
    });
    expect(cfgFromDesignUrl.serverUrl).toBe("http://127.0.0.1:4555");
    expect(cfgFromDesignUrl.boardId).toBe("board_xyz");
    expect(cfgFromDesignUrl.actor.boundFocusSession).toBe("Hero");
    expect(cfgFromDesignUrl.actor.agentName).toBe("codex");
    expect(cfgFromDesignUrl.offline).toBe(false);

    const cfgFallback = resolveStdioConfig(["--offline", "--board", "board_cli"], {
      CANVAS_SERVER_URL: "http://127.0.0.1:4666/",
    });
    expect(cfgFallback.serverUrl).toBe("http://127.0.0.1:4666");
    expect(cfgFallback.boardId).toBe("board_cli");
    expect(cfgFallback.offline).toBe(true);
  });

  it("M4: stdio proxy preserves /mcp/<session> routing, executes atomic patch_web_preview, and resolves canonical board aliases", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-stdio-m4-test-"));
    const boardManager = new BoardManager({ rootDir: dataDir });
    const boardBeta = boardManager.createBoard({ name: "Board Beta", setActive: false });
    const boardGamma = boardManager.createBoard({ name: "Board Gamma", setActive: false });

    const previewInScope = boardBeta.store.addWebPreviewNode({
      title: "Hero Preview",
      source: { kind: "html", html: "<button>Buy Now</button>", css: "button { color: red; }" },
    });
    const previewOutOfScope = boardBeta.store.addWebPreviewNode({
      title: "Footer Preview",
      source: { kind: "html", html: "<footer>Old Footer</footer>" },
    });
    boardBeta.store.createFocusSession({
      name: "HeroOnly",
      nodeIds: [previewInScope.id],
      restrictionMode: "write-scoped",
    });

    const { httpServer, wss } = createCanvasApp({ boardManager, serveStaticDist: false });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
    const { port } = httpServer.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    cleanups.push(async () => {
      wss.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    // 1. resolveStdioConfig preserves /mcp/<session> path and extracts boundFocusSession
    const scopedUrl = `${baseUrl}/mcp/HeroOnly?board=${encodeURIComponent("Board Beta")}&agent=stdio-hero`;
    const cfg = resolveStdioConfig([], { DESIGN_CANVAS_URL: scopedUrl });
    expect(cfg.serverUrl).toBe(baseUrl);
    expect(cfg.mcpEndpointUrl).toBe(scopedUrl);
    expect(cfg.actor.boundFocusSession).toBe("HeroOnly");
    expect(cfg.actor.isHardBound).toBe(true);
    expect(cfg.boardId).toBe("Board Beta");

    // 2. Connect a real MCP Client to createProxiedMcpServer over InMemoryTransport
    const proxiedServer = createProxiedMcpServer(cfg.actor, {
      defaultBoardId: cfg.boardId,
      serverUrl: cfg.serverUrl,
      mcpEndpointUrl: cfg.mcpEndpointUrl,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "test-stdio-client", version: "1.0.0" });
    await Promise.all([proxiedServer.connect(serverTransport), mcpClient.connect(clientTransport)]);
    cleanups.push(async () => {
      await mcpClient.close().catch(() => {});
      await proxiedServer.close().catch(() => {});
    });

    // 3. list_boards resolves bound board name "Board Beta" canonically
    const listRes = await mcpClient.callTool({ name: "list_boards", arguments: {} });
    const listJson = JSON.parse((listRes.content as Array<{ text: string }>)[0].text) as {
      isBoardHardBound: boolean;
      boundBoardId: string;
      boards: Array<{ id: string; name: string }>;
    };
    expect(listJson.isBoardHardBound).toBe(true);
    expect(listJson.boundBoardId).toBe(boardBeta.id);
    expect(listJson.boards.map((b) => b.id)).toEqual([boardBeta.id]);

    // 4. Canonical board alias (ID and case-insensitive name) succeeds; cross-board access is rejected
    const patchById = await mcpClient.callTool({
      name: "patch_web_preview",
      arguments: {
        boardId: boardBeta.id,
        nodeId: previewInScope.id,
        target: "html",
        find: "Buy Now",
        replace: "$& $1 $$49",
      },
    });
    expect(patchById.isError).toBeFalsy();
    const patchedNode = JSON.parse((patchById.content as Array<{ text: string }>)[0].text) as {
      source: { html: string };
    };
    expect(patchedNode.source.html).toBe("<button>$& $1 $$49</button>");

    const patchByNameAlias = await mcpClient.callTool({
      name: "patch_web_preview",
      arguments: {
        boardId: "board beta",
        nodeId: previewInScope.id,
        target: "css",
        find: "red",
        replace: "indigo",
      },
    });
    expect(patchByNameAlias.isError).toBeFalsy();

    // Cross-board attempt (Board Gamma) rejected cleanly
    const crossBoard = await mcpClient.callTool({
      name: "patch_web_preview",
      arguments: {
        boardId: boardGamma.id,
        nodeId: previewInScope.id,
        target: "html",
        find: "$49",
        replace: "$99",
      },
    });
    expect(crossBoard.isError).toBe(true);
    expect((crossBoard.content as Array<{ text: string }>)[0].text).toContain("SANDBOX_ESCAPE_DENIED");

    // 5. Preserved /mcp/HeroOnly focus scope blocks editing out-of-scope node via atomic HTTP MCP forwarding
    const outOfScopePatch = await mcpClient.callTool({
      name: "patch_web_preview",
      arguments: {
        nodeId: previewOutOfScope.id,
        target: "html",
        find: "Old Footer",
        replace: "Hijacked Footer",
      },
    });
    expect(outOfScopePatch.isError).toBe(true);
    expect((outOfScopePatch.content as Array<{ text: string }>)[0].text).toContain("SANDBOX_WRITE_DENIED");
  });

  it("P2-04: stdio proxy forwards list_boards, get_canvas, inspect_node, update_node, update_group, and revert_version through authenticated HTTP MCP with server-side alias resolution", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-stdio-p204-test-"));
    const boardManager = new BoardManager({ rootDir: dataDir });
    const boardSpec = boardManager.createBoard({
      boardId: "board_p204_spec",
      name: "Spec Board",
      setActive: false,
    });
    const otherBoard = boardManager.createBoard({
      boardId: "board_p204_other",
      name: "Other Board",
      setActive: false,
    });

    const pngBytes = await sharp({
      create: { width: 120, height: 80, channels: 4, background: { r: 99, g: 102, b: 241, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const imgNode = await boardSpec.store.addImageNodeFromBuffer({
      buffer: pngBytes,
      filename: "card.png",
      mimeType: "image/png",
      title: "Hero Image",
    });
    const noteInScope = boardSpec.store.addNoteNode({
      title: "Hero Copy",
      content: "Original copy",
      x: 10,
      y: 10,
    });
    const noteOutOfScope = boardSpec.store.addNoteNode({
      title: "Footer Copy",
      content: "Do not touch",
      x: 400,
      y: 10,
    });
    const heroGroup = boardSpec.store.addGroup({
      title: "Hero Group",
      description: "Initial group context",
      nodeIds: [imgNode.id, noteInScope.id],
    });
    const heroSession = boardSpec.store.createFocusSession({
      name: "HeroFocus",
      nodeIds: [imgNode.id, noteInScope.id],
      groupIds: [heroGroup.id],
      restrictionMode: "write-scoped",
    });

    const appInst = createCanvasApp({ boardManager, serveStaticDist: false });
    await new Promise<void>((resolve) => appInst.httpServer.listen(0, "127.0.0.1", () => resolve()));
    const { port } = appInst.httpServer.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    cleanups.push(async () => {
      await appInst.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const signedCap = appInst.issueScopedCapability({
      role: "agent",
      boardId: boardSpec.id,
      focusSessionId: heroSession.id,
      agentName: "stdio-p204-agent",
    });

    const scopedUrl = `${baseUrl}/mcp/${encodeURIComponent(heroSession.id)}?board=${encodeURIComponent(boardSpec.id)}&cap=${encodeURIComponent(signedCap)}`;
    const cfg = resolveStdioConfig([], { DESIGN_CANVAS_URL: scopedUrl });
    expect(cfg.capabilityToken).toBe(signedCap);

    const proxiedServer = createProxiedMcpServer(cfg.actor, {
      defaultBoardId: cfg.boardId,
      serverUrl: cfg.serverUrl,
      mcpEndpointUrl: cfg.mcpEndpointUrl,
      capabilityToken: cfg.capabilityToken,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: "test-p204-client", version: "1.0.0" });
    await Promise.all([proxiedServer.connect(serverTransport), mcpClient.connect(clientTransport)]);
    cleanups.push(async () => {
      await mcpClient.close().catch(() => {});
      await proxiedServer.close().catch(() => {});
    });

    // 1. list_boards forwards through HTTP MCP and returns hard-bound server registry view
    const listRes = await mcpClient.callTool({ name: "list_boards", arguments: {} });
    expect(listRes.isError).toBeFalsy();
    const listPayload = JSON.parse((listRes.content as Array<{ text: string }>)[0].text) as {
      isBoardHardBound: boolean;
      boundBoardId: string;
      boards: Array<{ id: string }>;
    };
    expect(listPayload.isBoardHardBound).toBe(true);
    expect(listPayload.boundBoardId).toBe(boardSpec.id);
    expect(listPayload.boards.map((b) => b.id)).toEqual([boardSpec.id]);

    // 2. get_canvas resolves normalized board alias ("board:p204:spec" -> "board_p204_spec") server-side!
    const canvasRes = await mcpClient.callTool({
      name: "get_canvas",
      arguments: { boardId: "board:p204:spec" },
    });
    expect(canvasRes.isError).toBeFalsy();
    const canvasText = (canvasRes.content as Array<{ text: string }>)[0].text;
    expect(canvasText).toContain("Spec Board");
    expect(canvasText).toContain("Hero Copy");

    // 3. inspect_node forwards through HTTP MCP and preserves annotated PNG image block
    const inspectRes = await mcpClient.callTool({
      name: "inspect_node",
      arguments: { nodeId: imgNode.id, includePins: true, boardId: "board:p204:spec" },
    });
    expect(inspectRes.isError).toBeFalsy();
    const inspectParts = inspectRes.content as Array<{ type: string; text?: string; mimeType?: string }>;
    expect(inspectParts[0].type).toBe("text");
    expect(inspectParts[0].text).toContain("Hero Image");
    expect(inspectParts.some((p) => p.type === "image" && p.mimeType === "image/png")).toBe(true);

    // 4. update_node & update_group succeed in-scope and reject out-of-scope / cross-board
    const updateNoteRes = await mcpClient.callTool({
      name: "update_node",
      arguments: { nodeId: noteInScope.id, content: "Updated via HTTP MCP", boardId: "board:p204:spec" },
    });
    expect(updateNoteRes.isError).toBeFalsy();
    const editedVersion = boardSpec.store.getCanvas().currentVersion;

    const outOfScopeUpdate = await mcpClient.callTool({
      name: "update_node",
      arguments: { nodeId: noteOutOfScope.id, content: "Blocked edit" },
    });
    expect(outOfScopeUpdate.isError).toBe(true);
    expect((outOfScopeUpdate.content as Array<{ text: string }>)[0].text).toContain("SANDBOX_WRITE_DENIED");

    const crossBoardUpdate = await mcpClient.callTool({
      name: "update_node",
      arguments: { boardId: otherBoard.id, nodeId: noteInScope.id, content: "Cross-board blocked" },
    });
    expect(crossBoardUpdate.isError).toBe(true);
    expect((crossBoardUpdate.content as Array<{ text: string }>)[0].text).toContain("SANDBOX_ESCAPE_DENIED");

    const updateGroupRes = await mcpClient.callTool({
      name: "update_group",
      arguments: { groupId: heroGroup.id, description: "Updated group context via HTTP MCP" },
    });
    expect(updateGroupRes.isError).toBeFalsy();
    expect(boardSpec.store.getGroup(heroGroup.id)?.description).toBe("Updated group context via HTTP MCP");

    // 5. revert_version forwards through HTTP MCP (surgical succeeds in-scope; full revert rejected by sandbox)
    const surgicalRevert = await mcpClient.callTool({
      name: "revert_version",
      arguments: { version: editedVersion, mode: "surgical" },
    });
    expect(surgicalRevert.isError).toBeFalsy();
    expect((boardSpec.store.getNode(noteInScope.id) as { content?: string })?.content).toBe("Original copy");
  });

  it("R2: enforces blanket X-Frame-Options: DENY and frame-ancestors 'none' on all non-preview routes while keeping /previews/:id sandboxed", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-r2-framing-test-"));
    const staticDistDir = path.join(dir, "static-dist");
    fs.mkdirSync(path.join(staticDistDir, "assets"), { recursive: true });
    fs.writeFileSync(
      path.join(staticDistDir, "index.html"),
      "<!doctype html><html><head><title>Canvas</title></head><body><div id='root'></div></body></html>",
      "utf-8",
    );
    fs.writeFileSync(path.join(staticDistDir, "assets", "bundle.js"), "console.log('canvas');", "utf-8");

    const boardManager = new BoardManager({ rootDir: dir });
    const appInstance = createCanvasApp({
      boardManager,
      serveStaticDist: true,
      staticDistDir,
      orcaBridge: {
        getContext: async () => ({
          inOrca: true,
          workspace: null,
          activeBoardId: boardManager.resolveBoard().id,
          boards: boardManager.listBoards(),
          agents: [],
          themeScheme: "dark",
          themeMode: "orca",
          defaultOpenMode: "embedded-browser",
          defaultAgent: "claude",
          serverPort: 4310,
          configuredPort: 4310,
          portConflict: false,
          mcpUrl: "http://127.0.0.1:4310/mcp",
          browserUseAvailable: true,
        }),
        getTheme: () => ({ colorScheme: "dark", themeMode: "orca" }),
        launchAgent: async () => ({ terminalId: "t1" }),
        sendToAgent: async () => ({ accepted: true }),
        focusTerminal: async () => ({ focused: true }),
        openBoardInEditor: async () => ({ opened: true }),
        openBoardInBrowser: async () => ({ opened: true, url: "http://127.0.0.1:4310" }),
      },
    });
    await new Promise<void>((resolve) => appInstance.httpServer.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(async () => {
      await appInstance.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const addr = appInstance.httpServer.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const bridgeToken = appInstance.bridgeToken!;
    const authHeaders = { "X-Orca-Bridge-Token": bridgeToken };

    const board = boardManager.resolveBoard();
    const tinyPng = await sharp({
      create: { width: 4, height: 4, channels: 4, background: { r: 20, g: 30, b: 40, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const imgNode = await board.store.addImageNodeFromBuffer({
      buffer: tinyPng,
      filename: "sample.png",
      mimeType: "image/png",
      title: "Sample PNG",
    });
    const svgNode = await board.store.addImageNodeFromBuffer({
      buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"></svg>', "utf-8"),
      filename: "vector.svg",
      mimeType: "image/svg+xml",
      title: "Sample SVG",
    });
    const htmlPreview = board.store.addWebPreviewNode({
      title: "Inline Proto",
      source: { kind: "html", html: "<h1>Hello Proto</h1>" },
    });

    const assertAntiFramed = (res: Response, label: string) => {
      expect(res.headers.get("x-frame-options"), `${label} X-Frame-Options`).toBe("DENY");
      expect(
        res.headers.get("content-security-policy"),
        `${label} CSP frame-ancestors`,
      ).toContain("frame-ancestors 'none'");
    };

    // 1. App shell `/`
    const rootRes = await fetch(`${baseUrl}/`);
    expect(rootRes.status).toBe(200);
    assertAntiFramed(rootRes, "/");

    // 2. `/api/health`, `/api/boards`, `/api/orca/context`
    const healthRes = await fetch(`${baseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    assertAntiFramed(healthRes, "/api/health");

    const boardsRes = await fetch(`${baseUrl}/api/boards`, { headers: authHeaders });
    expect(boardsRes.status).toBe(200);
    assertAntiFramed(boardsRes, "/api/boards");

    const orcaCtxRes = await fetch(`${baseUrl}/api/orca/context`, { headers: authHeaders });
    expect(orcaCtxRes.status).toBe(200);
    assertAntiFramed(orcaCtxRes, "/api/orca/context");

    // 3. `/mcp` (GET 405 & POST)
    const mcpGetRes = await fetch(`${baseUrl}/mcp`);
    expect(mcpGetRes.status).toBe(405);
    assertAntiFramed(mcpGetRes, "GET /mcp");

    const mcpPostRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "r2-test", version: "1.0.0" },
        },
      }),
    });
    expect(mcpPostRes.status).toBe(200);
    assertAntiFramed(mcpPostRes, "POST /mcp");

    // 4. `/assets/*`: uploaded PNG, uploaded SVG, and static Vite bundle
    const pngRes = await fetch(`${baseUrl}${imgNode.assetUrl}?board=${encodeURIComponent(board.id)}`, {
      headers: authHeaders,
    });
    expect(pngRes.status).toBe(200);
    assertAntiFramed(pngRes, "/assets/*.png");

    const svgRes = await fetch(`${baseUrl}${svgNode.assetUrl}?board=${encodeURIComponent(board.id)}`, {
      headers: authHeaders,
    });
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get("x-frame-options")).toBe("DENY");
    expect(svgRes.headers.get("content-security-policy")).toBe(
      "default-src 'none'; frame-ancestors 'none'; sandbox",
    );

    const staticJsRes = await fetch(`${baseUrl}/assets/bundle.js`);
    expect(staticJsRes.status).toBe(200);
    assertAntiFramed(staticJsRes, "/assets/bundle.js");

    // 5. `/previews/:id` overrides anti-framing to allow self/loopback framing under HTTP sandbox allow-scripts (NO allow-same-origin)
    const previewRes = await fetch(
      `${baseUrl}/previews/${encodeURIComponent(htmlPreview.id)}?rev=${htmlPreview.revision}&board=${encodeURIComponent(board.id)}`,
      { headers: authHeaders },
    );
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers.get("x-frame-options")).toBeNull();
    expect(previewRes.headers.get("content-security-policy")).toBe(
      "sandbox allow-scripts; frame-ancestors 'self' http://127.0.0.1:* http://localhost:*",
    );
  });
});
