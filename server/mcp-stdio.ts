import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CanvasStore } from "./store.js";
import { createCanvasMcpServer } from "./mcp.js";
import { groupColorSchema, httpUrlSchema, viewportPresetSchema } from "../shared/schemas.js";
import type { CanvasDocument, CanvasFocus, CanvasGroup, CanvasNode, CommentThread } from "../shared/types.js";

const SERVER_URL = (process.env.CANVAS_SERVER_URL || "http://localhost:4310").replace(/\/$/, "");

async function isHttpServerUp(): Promise<boolean> {
  try {
    const res = await fetch(`${SERVER_URL}/api/health`, { signal: AbortSignal.timeout(800) });
    return res.ok;
  } catch {
    return false;
  }
}

async function apiJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${SERVER_URL}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers || {}),
    },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Canvas server HTTP ${res.status}: ${text}`);
  }
  return (await res.json()) as T;
}

function createProxiedMcpServer(): McpServer {
  const server = new McpServer({
    name: "design-canvas",
    version: "0.3.0",
  });

  server.tool(
    "get_canvas",
    "Read the entire design canvas: board name, current user focus, groups, all images, videos, notes, and web previews with their descriptions and file paths, and all pinned comment threads with coordinates.",
    {},
    async () => {
      const data = await apiJson<{ markdown: string; document: CanvasDocument }>("/api/export/context");
      return {
        content: [
          {
            type: "text",
            text: `${data.markdown}\n\n---\nJSON Summary:\n${JSON.stringify(data.document, null, 2)}`,
          },
        ],
      };
    },
  );

  server.tool(
    "inspect_node",
    "Inspect a specific canvas node in detail. For image, video, and web-preview nodes, returns a frame/screenshot with numbered comment pins (#1, #2, ...) composited onto the visual spots.",
    {
      nodeId: z.string().min(1),
      includePins: z.boolean().optional().default(true),
      timestamp: z.number().min(0).optional(),
    },
    async ({ nodeId, includePins, timestamp }) => {
      const doc = await apiJson<CanvasDocument>("/api/canvas");
      const node = doc.nodes.find((n) => n.id === nodeId);
      if (!node) {
        return { isError: true, content: [{ type: "text", text: `Node not found: ${nodeId}` }] };
      }
      const threads = doc.threads
        .filter((t) => t.anchor.kind === "node-point" && t.anchor.nodeId === nodeId)
        .sort((a, b) => a.pinNumber - b.pinNumber);

      const summary = JSON.stringify({ node, threads }, null, 2);
      if (node.type === "image" || node.type === "video" || node.type === "web-preview") {
        const params = new URLSearchParams({ pins: includePins ? "true" : "false" });
        if (node.type === "video" && timestamp !== undefined && Number.isFinite(timestamp)) {
          params.set("t", String(timestamp));
        }
        const imgRes = await fetch(
          `${SERVER_URL}/api/nodes/${encodeURIComponent(nodeId)}/annotated?${params.toString()}`,
        );
        if (imgRes.ok) {
          const buf = Buffer.from(await imgRes.arrayBuffer());
          return {
            content: [
              { type: "text", text: summary },
              {
                type: "image",
                data: buf.toString("base64"),
                mimeType: imgRes.headers.get("content-type") || "image/png",
              },
            ],
          };
        }
      }
      return { content: [{ type: "text", text: summary }] };
    },
  );

  server.tool(
    "list_comments",
    "List comment threads on the canvas, optionally filtered by nodeId or status.",
    {
      nodeId: z.string().optional(),
      status: z.enum(["open", "resolved", "all"]).optional().default("all"),
    },
    async ({ nodeId, status }) => {
      const doc = await apiJson<CanvasDocument>("/api/canvas");
      let threads = doc.threads;
      if (nodeId) threads = threads.filter((t) => t.anchor.kind === "node-point" && t.anchor.nodeId === nodeId);
      if (status !== "all") threads = threads.filter((t) => t.status === status);
      return { content: [{ type: "text", text: JSON.stringify(threads, null, 2) }] };
    },
  );

  server.tool(
    "create_comment",
    "Drop a new numbered comment pin on a node (optionally at a video timestamp in seconds) or the canvas.",
    {
      nodeId: z.string().optional(),
      nx: z.number().min(0).max(1).optional(),
      ny: z.number().min(0).max(1).optional(),
      timestamp: z.number().min(0).optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      body: z.string().min(1),
      authorName: z.string().optional().default("Design Agent"),
    },
    async ({ nodeId, nx, ny, timestamp, x, y, body, authorName }) => {
      const anchor = nodeId
        ? {
            kind: "node-point",
            nodeId,
            nx: nx ?? 0.5,
            ny: ny ?? 0.5,
            ...(timestamp !== undefined ? { timestamp } : {}),
          }
        : { kind: "canvas-point", x: x ?? 160, y: y ?? 160 };
      const thread = await apiJson<CommentThread>("/api/threads", {
        method: "POST",
        body: JSON.stringify({ anchor, body, author: "agent", authorName }),
      });
      return { content: [{ type: "text", text: JSON.stringify(thread, null, 2) }] };
    },
  );

  server.tool(
    "reply_to_comment",
    "Reply to an existing comment thread.",
    {
      threadId: z.string().min(1),
      body: z.string().min(1),
      authorName: z.string().optional().default("Design Agent"),
    },
    async ({ threadId, body, authorName }) => {
      const thread = await apiJson<CommentThread>(`/api/threads/${encodeURIComponent(threadId)}/messages`, {
        method: "POST",
        body: JSON.stringify({ body, author: "agent", authorName }),
      });
      return { content: [{ type: "text", text: JSON.stringify(thread, null, 2) }] };
    },
  );

  server.tool(
    "set_comment_status",
    "Mark a comment thread as resolved or open.",
    {
      threadId: z.string().min(1),
      status: z.enum(["open", "resolved"]),
    },
    async ({ threadId, status }) => {
      const thread = await apiJson<CommentThread>(`/api/threads/${encodeURIComponent(threadId)}`, {
        method: "PATCH",
        body: JSON.stringify({ status }),
      });
      return { content: [{ type: "text", text: JSON.stringify(thread, null, 2) }] };
    },
  );

  server.tool(
    "add_note",
    "Add a sticky note onto the canvas.",
    {
      title: z.string().min(1).default("Agent Note"),
      content: z.string().default(""),
      description: z.string().optional().default(""),
      color: z.enum(["neutral", "amber", "indigo", "emerald"]).optional().default("emerald"),
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
    },
    async (args) => {
      const node = await apiJson<CanvasNode>("/api/nodes", {
        method: "POST",
        body: JSON.stringify({ type: "note", createdBy: "agent", ...args }),
      });
      return { content: [{ type: "text", text: JSON.stringify(node, null, 2) }] };
    },
  );

  server.tool(
    "add_image_from_path",
    "Place a local image file onto the canvas.",
    {
      filePath: z.string().min(1),
      title: z.string().optional(),
      description: z.string().optional().default(""),
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
    },
    async (args) => {
      const node = await apiJson<CanvasNode>("/api/nodes", {
        method: "POST",
        body: JSON.stringify({ type: "image-from-path", createdBy: "agent", ...args }),
      });
      return { content: [{ type: "text", text: JSON.stringify(node, null, 2) }] };
    },
  );

  server.tool(
    "add_video_from_path",
    "Place a local video file (MP4, WebM, MOV, etc.) onto the canvas with native playback controls and poster frame extraction.",
    {
      filePath: z.string().min(1),
      title: z.string().optional(),
      description: z.string().optional().default(""),
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      loop: z.boolean().optional(),
      muted: z.boolean().optional(),
    },
    async (args) => {
      const node = await apiJson<CanvasNode>("/api/nodes", {
        method: "POST",
        body: JSON.stringify({ type: "video-from-path", createdBy: "agent", ...args }),
      });
      return { content: [{ type: "text", text: JSON.stringify(node, null, 2) }] };
    },
  );

  server.tool(
    "add_web_preview",
    "Place a live website preview onto the canvas from either a live URL or inline HTML/CSS prototype.",
    {
      url: httpUrlSchema.optional(),
      html: z.string().optional(),
      css: z.string().optional(),
      title: z.string().optional(),
      description: z.string().optional().default(""),
      viewportPreset: viewportPresetSchema.optional().default("desktop"),
      viewportWidth: z.number().int().min(240).max(3840).optional(),
      viewportHeight: z.number().int().min(200).max(3840).optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
    },
    async ({ url, html, css, ...rest }) => {
      if (!url && !html) {
        return { isError: true, content: [{ type: "text", text: "Provide either 'url' or 'html'." }] };
      }
      const source = url ? { kind: "url", url } : { kind: "html", html, ...(css ? { css } : {}) };
      const node = await apiJson<CanvasNode>("/api/nodes", {
        method: "POST",
        body: JSON.stringify({ type: "web-preview", createdBy: "agent", source, ...rest }),
      });
      return { content: [{ type: "text", text: JSON.stringify(node, null, 2) }] };
    },
  );

  server.tool(
    "update_web_preview",
    "Update an existing website preview's URL, HTML/CSS source, viewport preset/size, title, or description.",
    {
      nodeId: z.string().min(1),
      url: httpUrlSchema.optional(),
      html: z.string().optional(),
      css: z.string().optional(),
      title: z.string().optional(),
      description: z.string().optional(),
      viewportPreset: viewportPresetSchema.optional(),
      viewportWidth: z.number().int().min(240).max(3840).optional(),
      viewportHeight: z.number().int().min(200).max(3840).optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      reload: z.boolean().optional(),
    },
    async ({ nodeId, url, html, css, reload, ...rest }) => {
      let source = undefined;
      if (url !== undefined) source = { kind: "url", url };
      else if (html !== undefined || css !== undefined) {
        source = { kind: "html", html: html ?? "", ...(css !== undefined ? { css } : {}) };
      }
      const node = await apiJson<CanvasNode>(`/api/nodes/${encodeURIComponent(nodeId)}`, {
        method: "PATCH",
        body: JSON.stringify({ ...rest, ...(source ? { source } : {}), bumpRevision: reload || Boolean(source) }),
      });
      return { content: [{ type: "text", text: JSON.stringify(node, null, 2) }] };
    },
  );

  server.tool(
    "update_node",
    "Update an existing node's title, description, content, color, position, or size.",
    {
      nodeId: z.string().min(1),
      title: z.string().optional(),
      description: z.string().optional(),
      content: z.string().optional(),
      color: z.enum(["neutral", "amber", "indigo", "emerald"]).optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
    },
    async ({ nodeId, ...patch }) => {
      const node = await apiJson<CanvasNode>(`/api/nodes/${encodeURIComponent(nodeId)}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      return { content: [{ type: "text", text: JSON.stringify(node, null, 2) }] };
    },
  );

  server.tool(
    "get_focus",
    "Read the elements the user has currently highlighted as their Current Focus (nodes, groups, focus cue, and optional visuals).",
    {
      includeVisuals: z.boolean().optional().default(true),
      includePins: z.boolean().optional().default(true),
    },
    async ({ includeVisuals, includePins }) => {
      const doc = await apiJson<CanvasDocument>("/api/canvas");
      const focusedGroups = doc.focus.groupIds
        .map((id) => doc.groups.find((g) => g.id === id))
        .filter((g): g is CanvasGroup => Boolean(g));
      const directNodes = doc.focus.nodeIds
        .map((id) => doc.nodes.find((n) => n.id === id))
        .filter((n): n is CanvasNode => Boolean(n));
      if (focusedGroups.length === 0 && directNodes.length === 0) {
        return { content: [{ type: "text", text: "No items are currently highlighted in User Focus." }] };
      }

      const groupMemberMap = focusedGroups.map((group) => ({
        group,
        members: doc.nodes.filter((n) => n.groupId === group.id),
      }));
      const seen = new Set(groupMemberMap.flatMap((entry) => entry.members.map((m) => m.id)));
      const standaloneNodes = directNodes.filter((n) => !seen.has(n.id));
      const allFocusedNodes = [...groupMemberMap.flatMap((e) => e.members), ...standaloneNodes];

      const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
        {
          type: "text",
          text: JSON.stringify(
            {
              focus: doc.focus,
              focusedGroups: groupMemberMap,
              focusedNodes: standaloneNodes,
            },
            null,
            2,
          ),
        },
      ];

      if (includeVisuals) {
        let attached = 0;
        for (const node of allFocusedNodes) {
          if (attached >= 4) break;
          if (node.type !== "image" && node.type !== "video" && node.type !== "web-preview") continue;
          const imgRes = await fetch(
            `${SERVER_URL}/api/nodes/${encodeURIComponent(node.id)}/annotated?pins=${includePins ? "true" : "false"}`,
          );
          if (imgRes.ok) {
            const buf = Buffer.from(await imgRes.arrayBuffer());
            content.push({
              type: "image",
              data: buf.toString("base64"),
              mimeType: imgRes.headers.get("content-type") || "image/png",
            });
            attached++;
          }
        }
      }
      return { content };
    },
  );

  server.tool(
    "set_focus",
    "Highlight one or more nodes and/or groups on the user's canvas as Current Focus.",
    {
      nodeIds: z.array(z.string().min(1)).optional().default([]),
      groupIds: z.array(z.string().min(1)).optional().default([]),
      note: z.string().max(1000).optional().default(""),
    },
    async ({ nodeIds, groupIds, note }) => {
      const focus = await apiJson<CanvasFocus>("/api/focus", {
        method: "PUT",
        body: JSON.stringify({ nodeIds, groupIds, note }),
      });
      return { content: [{ type: "text", text: JSON.stringify(focus, null, 2) }] };
    },
  );

  server.tool(
    "create_group",
    "Create a collapsible bounding-box group around existing nodes (or empty) with shared context.",
    {
      title: z.string().min(1).default("Group"),
      description: z.string().optional().default(""),
      color: groupColorSchema.optional().default("indigo"),
      nodeIds: z.array(z.string().min(1)).optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      collapsed: z.boolean().optional().default(false),
    },
    async (args) => {
      const group = await apiJson<CanvasGroup>("/api/groups", {
        method: "POST",
        body: JSON.stringify({ ...args, createdBy: "agent" }),
      });
      return { content: [{ type: "text", text: JSON.stringify(group, null, 2) }] };
    },
  );

  server.tool(
    "update_group",
    "Update a group's title, shared context, color, collapsed state, bounds, or members.",
    {
      groupId: z.string().min(1),
      title: z.string().optional(),
      description: z.string().optional(),
      color: groupColorSchema.optional(),
      collapsed: z.boolean().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      addNodeIds: z.array(z.string().min(1)).optional(),
      removeNodeIds: z.array(z.string().min(1)).optional(),
      fitToMembers: z.boolean().optional(),
    },
    async ({ groupId, ...patch }) => {
      const group = await apiJson<CanvasGroup>(`/api/groups/${encodeURIComponent(groupId)}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      return { content: [{ type: "text", text: JSON.stringify(group, null, 2) }] };
    },
  );

  server.tool(
    "delete_group",
    "Ungroup a bounding-box group (or delete with members if deleteMembers=true).",
    {
      groupId: z.string().min(1),
      deleteMembers: z.boolean().optional().default(false),
    },
    async ({ groupId, deleteMembers }) => {
      const res = await fetch(
        `${SERVER_URL}/api/groups/${encodeURIComponent(groupId)}?deleteMembers=${deleteMembers ? "true" : "false"}`,
        { method: "DELETE" },
      );
      if (!res.ok) {
        throw new Error(`Canvas server HTTP ${res.status}`);
      }
      return { content: [{ type: "text", text: JSON.stringify({ deleted: true, groupId, deleteMembers }) }] };
    },
  );

  server.tool(
    "inspect_group",
    "Inspect a group in detail with its shared context and all member nodes.",
    {
      groupId: z.string().min(1),
      includeVisuals: z.boolean().optional().default(true),
      includePins: z.boolean().optional().default(true),
    },
    async ({ groupId, includeVisuals, includePins }) => {
      const doc = await apiJson<CanvasDocument>("/api/canvas");
      const group = doc.groups.find((g) => g.id === groupId);
      if (!group) {
        return { isError: true, content: [{ type: "text", text: `Group not found: ${groupId}` }] };
      }
      const members = doc.nodes.filter((n) => n.groupId === groupId);
      const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
        { type: "text", text: JSON.stringify({ group, members }, null, 2) },
      ];
      if (includeVisuals) {
        let attached = 0;
        for (const member of members) {
          if (attached >= 4) break;
          if (member.type !== "image" && member.type !== "video" && member.type !== "web-preview") continue;
          const imgRes = await fetch(
            `${SERVER_URL}/api/nodes/${encodeURIComponent(member.id)}/annotated?pins=${includePins ? "true" : "false"}`,
          );
          if (imgRes.ok) {
            const buf = Buffer.from(await imgRes.arrayBuffer());
            content.push({
              type: "image",
              data: buf.toString("base64"),
              mimeType: imgRes.headers.get("content-type") || "image/png",
            });
            attached++;
          }
        }
      }
      return { content };
    },
  );

  return server;
}

async function main() {
  const transport = new StdioServerTransport();
  const useHttpProxy = await isHttpServerUp();
  const server = useHttpProxy ? createProxiedMcpServer() : createCanvasMcpServer(new CanvasStore());
  await server.connect(transport);
}

main().catch((err) => {
  console.error("[design-canvas-mcp] Fatal error:", err);
  process.exit(1);
});
