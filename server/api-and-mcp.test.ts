import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import sharp from "sharp";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { createCanvasApp } from "./app.js";
import type { ServerWsMessage } from "../shared/types.js";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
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
  }, 25_000);
});
