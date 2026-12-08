import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CanvasStore } from "./store.js";
import { createCanvasMcpServer } from "./mcp.js";
import {
  focusColorSchema,
  focusRestrictionModeSchema,
  groupColorSchema,
  historyEntityKindSchema,
  httpUrlSchema,
  imageCropSchema,
  viewportPresetSchema,
} from "../shared/schemas.js";
import type {
  CanvasDocument,
  CanvasFocus,
  CanvasGroup,
  CanvasNode,
  CanvasVersionDetail,
  CanvasVersionSummary,
  CommentThread,
  FocusSession,
  VersionCompareResult,
} from "../shared/types.js";
import type { ActorContext } from "./sandbox.js";

const SERVER_URL = (process.env.CANVAS_SERVER_URL || "http://localhost:4310").replace(/\/$/, "");

function parseCliOptions(): { actor: ActorContext; boardId?: string } {
  const args = process.argv.slice(2);
  let focusFlag: string | undefined;
  let agentFlag: string | undefined;
  let boardFlag: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--focus" && args[i + 1]) {
      focusFlag = args[++i];
    } else if (arg.startsWith("--focus=")) {
      focusFlag = arg.slice("--focus=".length);
    } else if (arg === "--agent" && args[i + 1]) {
      agentFlag = args[++i];
    } else if (arg.startsWith("--agent=")) {
      agentFlag = arg.slice("--agent=".length);
    } else if (arg === "--board" && args[i + 1]) {
      boardFlag = args[++i];
    } else if (arg.startsWith("--board=")) {
      boardFlag = arg.slice("--board=".length);
    }
  }

  const boundFocusSession = (focusFlag || process.env.CANVAS_FOCUS)?.trim() || undefined;
  const agentName = (agentFlag || process.env.CANVAS_AGENT)?.trim() || "Design Agent";
  const boardId = (boardFlag || process.env.DESIGN_CANVAS_BOARD)?.trim() || undefined;

  return {
    actor: {
      role: "agent",
      agentName,
      boundFocusSession,
      isHardBound: Boolean(boundFocusSession),
    },
    boardId,
  };
}

async function isHttpServerUp(): Promise<boolean> {
  try {
    const res = await fetch(`${SERVER_URL}/api/health`, { signal: AbortSignal.timeout(800) });
    return res.ok;
  } catch {
    return false;
  }
}

let cliDefaultBoardId: string | undefined;

function buildActorHeaders(
  baseActor: ActorContext,
  overrides?: { focusSession?: string; agentName?: string; boardId?: string },
): Record<string, string> {
  const headers: Record<string, string> = {
    "X-Canvas-Actor": "agent",
    "X-Canvas-Agent": overrides?.agentName?.trim() || baseActor.agentName || "Design Agent",
  };
  const board = overrides?.boardId?.trim() || cliDefaultBoardId;
  if (board) {
    headers["X-Canvas-Board"] = board;
  }
  if (baseActor.boundFocusSession) {
    headers["X-Canvas-Focus"] = baseActor.boundFocusSession;
  }
  if (overrides?.focusSession?.trim()) {
    headers["X-Canvas-Focus-Requested"] = overrides.focusSession.trim();
  }
  return headers;
}

async function apiJson<T>(
  path: string,
  baseActor: ActorContext,
  overrides?: { focusSession?: string; agentName?: string; boardId?: string },
  init?: RequestInit,
): Promise<T> {
  const res = await fetch(`${SERVER_URL}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...buildActorHeaders(baseActor, overrides),
      ...(init?.headers || {}),
    },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Canvas server HTTP ${res.status}: ${text}`);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

function proxyError(err: unknown) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: err instanceof Error ? err.message : "Request failed" }],
  };
}

function createProxiedMcpServer(baseActor: ActorContext, defaultBoardId?: string): McpServer {
  cliDefaultBoardId = defaultBoardId;
  const server = new McpServer({
    name: "design-canvas",
    version: "0.6.0",
  });

  const callApi = <T,>(
    path: string,
    overrides?: { focusSession?: string; agentName?: string; boardId?: string },
    init?: RequestInit,
  ) => apiJson<T>(path, baseActor, overrides, init);

  server.tool(
    "list_boards",
    "List all Design Canvas boards available on the local server.",
    {},
    async () => {
      try {
        const data = await callApi("/api/boards");
        return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
      } catch (err) {
        return proxyError(err);
      }
    },
  );

  server.tool(
    "get_canvas",
    "Read the design canvas: board name, named focus sessions, sandbox rules, groups, nodes, and comment threads.",
    {
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ focusSession, agentName }) => {
      try {
        const qs = focusSession ? `?focus=${encodeURIComponent(focusSession)}` : "";
        const data = await apiJson<{ markdown: string; document: CanvasDocument }>(
          `/api/export/context${qs}`,
          baseActor,
          { focusSession, agentName },
        );
        return {
          content: [
            {
              type: "text",
              text: `${data.markdown}\n\n---\nJSON Summary:\n${JSON.stringify(data.document, null, 2)}`,
            },
          ],
        };
      } catch (err) {
        return proxyError(err);
      }
    },
  );

  server.tool(
    "inspect_node",
    "Inspect a specific canvas node in detail with pin-annotated visual frame/screenshot.",
    {
      nodeId: z.string().min(1),
      includePins: z.boolean().optional().default(true),
      timestamp: z.number().min(0).optional(),
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ nodeId, includePins, timestamp, focusSession, agentName }) => {
      try {
        const doc = await apiJson<CanvasDocument>("/api/canvas", baseActor, { focusSession, agentName });
        const node = doc.nodes.find((n) => n.id === nodeId);
        if (!node) {
          return { isError: true, content: [{ type: "text", text: `Node not found or outside isolated session: ${nodeId}` }] };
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
            { headers: buildActorHeaders(baseActor, { focusSession, agentName }) },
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
      } catch (err) {
        return proxyError(err);
      }
    },
  );

  server.tool(
    "list_comments",
    "List comment threads on the canvas, optionally filtered by nodeId or status.",
    {
      nodeId: z.string().optional(),
      status: z.enum(["open", "resolved", "all"]).optional().default("all"),
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ nodeId, status, focusSession, agentName }) => {
      try {
        const doc = await apiJson<CanvasDocument>("/api/canvas", baseActor, { focusSession, agentName });
        let threads = doc.threads;
        if (nodeId) threads = threads.filter((t) => t.anchor.kind === "node-point" && t.anchor.nodeId === nodeId);
        if (status !== "all") threads = threads.filter((t) => t.status === status);
        return { content: [{ type: "text", text: JSON.stringify(threads, null, 2) }] };
      } catch (err) {
        return proxyError(err);
      }
    },
  );

  server.tool(
    "create_comment",
    "Drop a new numbered comment pin on a node or on the canvas.",
    {
      nodeId: z.string().optional(),
      nx: z.number().min(0).max(1).optional(),
      ny: z.number().min(0).max(1).optional(),
      timestamp: z.number().min(0).optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      body: z.string().min(1),
      authorName: z.string().optional(),
      focusSession: z.string().optional(),
    },
    async ({ nodeId, nx, ny, timestamp, x, y, body, authorName, focusSession }) => {
      try {
        const anchor = nodeId
          ? {
              kind: "node-point",
              nodeId,
              nx: nx ?? 0.5,
              ny: ny ?? 0.5,
              ...(timestamp !== undefined ? { timestamp } : {}),
            }
          : { kind: "canvas-point", x: x ?? 160, y: y ?? 160 };
        const thread = await apiJson<CommentThread>(
          "/api/threads",
          baseActor,
          { focusSession, agentName: authorName },
          {
            method: "POST",
            body: JSON.stringify({
              anchor,
              body,
              author: "agent",
              authorName: authorName || baseActor.agentName,
            }),
          },
        );
        return { content: [{ type: "text", text: JSON.stringify(thread, null, 2) }] };
      } catch (err) {
        return proxyError(err);
      }
    },
  );

  server.tool(
    "reply_to_comment",
    "Reply to an existing comment thread.",
    {
      threadId: z.string().min(1),
      body: z.string().min(1),
      authorName: z.string().optional(),
      focusSession: z.string().optional(),
    },
    async ({ threadId, body, authorName, focusSession }) => {
      try {
        const thread = await apiJson<CommentThread>(
          `/api/threads/${encodeURIComponent(threadId)}/messages`,
          baseActor,
          { focusSession, agentName: authorName },
          {
            method: "POST",
            body: JSON.stringify({ body, author: "agent", authorName: authorName || baseActor.agentName }),
          },
        );
        return { content: [{ type: "text", text: JSON.stringify(thread, null, 2) }] };
      } catch (err) {
        return proxyError(err);
      }
    },
  );

  server.tool(
    "set_comment_status",
    "Mark a comment thread as resolved or open.",
    {
      threadId: z.string().min(1),
      status: z.enum(["open", "resolved"]),
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ threadId, status, focusSession, agentName }) => {
      try {
        const thread = await apiJson<CommentThread>(
          `/api/threads/${encodeURIComponent(threadId)}`,
          baseActor,
          { focusSession, agentName },
          {
            method: "PATCH",
            body: JSON.stringify({ status }),
          },
        );
        return { content: [{ type: "text", text: JSON.stringify(thread, null, 2) }] };
      } catch (err) {
        return proxyError(err);
      }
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
      groupId: z.string().nullable().optional(),
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ focusSession, agentName, ...args }) => {
      try {
        const node = await apiJson<CanvasNode>(
          "/api/nodes",
          baseActor,
          { focusSession, agentName },
          {
            method: "POST",
            body: JSON.stringify({
              type: "note",
              createdBy: "agent",
              createdByName: agentName || baseActor.agentName,
              ...args,
            }),
          },
        );
        return { content: [{ type: "text", text: JSON.stringify(node, null, 2) }] };
      } catch (err) {
        return proxyError(err);
      }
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
      groupId: z.string().nullable().optional(),
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ focusSession, agentName, ...args }) => {
      try {
        const node = await apiJson<CanvasNode>(
          "/api/nodes",
          baseActor,
          { focusSession, agentName },
          {
            method: "POST",
            body: JSON.stringify({
              type: "image-from-path",
              createdBy: "agent",
              createdByName: agentName || baseActor.agentName,
              ...args,
            }),
          },
        );
        return { content: [{ type: "text", text: JSON.stringify(node, null, 2) }] };
      } catch (err) {
        return proxyError(err);
      }
    },
  );

  server.tool(
    "add_video_from_path",
    "Place a local video file onto the canvas.",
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
      groupId: z.string().nullable().optional(),
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ focusSession, agentName, ...args }) => {
      try {
        const node = await apiJson<CanvasNode>(
          "/api/nodes",
          baseActor,
          { focusSession, agentName },
          {
            method: "POST",
            body: JSON.stringify({
              type: "video-from-path",
              createdBy: "agent",
              createdByName: agentName || baseActor.agentName,
              ...args,
            }),
          },
        );
        return { content: [{ type: "text", text: JSON.stringify(node, null, 2) }] };
      } catch (err) {
        return proxyError(err);
      }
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
      groupId: z.string().nullable().optional(),
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ url, html, css, focusSession, agentName, ...rest }) => {
      try {
        if (!url && !html) {
          return { isError: true, content: [{ type: "text", text: "Provide either 'url' or 'html'." }] };
        }
        const source = url ? { kind: "url", url } : { kind: "html", html, ...(css ? { css } : {}) };
        const node = await apiJson<CanvasNode>(
          "/api/nodes",
          baseActor,
          { focusSession, agentName },
          {
            method: "POST",
            body: JSON.stringify({
              type: "web-preview",
              createdBy: "agent",
              createdByName: agentName || baseActor.agentName,
              source,
              ...rest,
            }),
          },
        );
        return { content: [{ type: "text", text: JSON.stringify(node, null, 2) }] };
      } catch (err) {
        return proxyError(err);
      }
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
      expectedVersion: z.number().int().min(1).optional(),
      boardId: z.string().optional(),
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ nodeId, url, html, css, reload, expectedVersion, boardId, focusSession, agentName, ...rest }) => {
      try {
        let source = undefined;
        if (url !== undefined) {
          source = { kind: "url", url };
        } else if (html !== undefined || css !== undefined) {
          // Fetch existing node first so CSS-only updates preserve existing HTML (and vice versa)
          const doc = await callApi<CanvasDocument>("/api/canvas", { focusSession, agentName, boardId });
          const existing = doc.nodes.find((n) => n.id === nodeId);
          const prevHtml =
            existing?.type === "web-preview" && existing.source.kind === "html" ? existing.source.html : "";
          const prevCss =
            existing?.type === "web-preview" && existing.source.kind === "html" ? existing.source.css : undefined;
          source = {
            kind: "html",
            html: html ?? prevHtml,
            ...(css !== undefined ? { css } : prevCss !== undefined ? { css: prevCss } : {}),
          };
        }
        const node = await callApi<CanvasNode>(
          `/api/nodes/${encodeURIComponent(nodeId)}`,
          { focusSession, agentName, boardId },
          {
            method: "PATCH",
            body: JSON.stringify({
              ...rest,
              ...(source ? { source } : {}),
              ...(expectedVersion !== undefined ? { expectedVersion } : {}),
              bumpRevision: reload || Boolean(source),
            }),
          },
        );
        return { content: [{ type: "text", text: JSON.stringify(node, null, 2) }] };
      } catch (err) {
        return proxyError(err);
      }
    },
  );

  server.tool(
    "update_node",
    "Update an existing node's title, description, content, color, groupId, crop (for images: normalized {x,y,width,height} or null to reset), position, or size.",
    {
      nodeId: z.string().min(1),
      title: z.string().optional(),
      description: z.string().optional(),
      content: z.string().optional(),
      color: z.enum(["neutral", "amber", "indigo", "emerald"]).optional(),
      groupId: z.string().nullable().optional(),
      crop: imageCropSchema.nullable().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ nodeId, focusSession, agentName, ...patch }) => {
      try {
        const node = await apiJson<CanvasNode>(
          `/api/nodes/${encodeURIComponent(nodeId)}`,
          baseActor,
          { focusSession, agentName },
          {
            method: "PATCH",
            body: JSON.stringify(patch),
          },
        );
        return { content: [{ type: "text", text: JSON.stringify(node, null, 2) }] };
      } catch (err) {
        return proxyError(err);
      }
    },
  );

  server.tool(
    "delete_node",
    "Delete a node from the canvas (recoverable via Version History).",
    {
      nodeId: z.string().min(1),
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ nodeId, focusSession, agentName }) => {
      try {
        await apiJson<void>(
          `/api/nodes/${encodeURIComponent(nodeId)}`,
          baseActor,
          { focusSession, agentName },
          { method: "DELETE" },
        );
        return { content: [{ type: "text", text: JSON.stringify({ deleted: true, nodeId }) }] };
      } catch (err) {
        return proxyError(err);
      }
    },
  );

  // ==================== Focus Session Tools ====================

  server.tool(
    "list_focus_sessions",
    "List all named Focus Sessions on the canvas, including sandbox rules and locks.",
    {
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ focusSession, agentName }) => {
      try {
        const data = await apiJson<{ focusSessions: FocusSession[]; activeFocusSessionId: string | null }>(
          "/api/focus-sessions",
          baseActor,
          { focusSession, agentName },
        );
        return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
      } catch (err) {
        return proxyError(err);
      }
    },
  );

  server.tool(
    "get_focus",
    "Read the elements inside a named Focus Session (or bound/active session) with optional pin-annotated visuals.",
    {
      focusSession: z.string().optional(),
      includeVisuals: z.boolean().optional().default(true),
      includePins: z.boolean().optional().default(true),
      agentName: z.string().optional(),
    },
    async ({ focusSession, includeVisuals, includePins, agentName }) => {
      try {
        const doc = await apiJson<CanvasDocument>("/api/canvas", baseActor, { focusSession, agentName });
        const targetRef = focusSession || baseActor.boundFocusSession || doc.activeFocusSessionId || "";
        const session =
          doc.focusSessions.find(
            (s) => s.id === targetRef || s.name.trim().toLowerCase() === targetRef.trim().toLowerCase(),
          ) ?? doc.focusSessions[0];
        if (!session) {
          return { isError: true, content: [{ type: "text", text: `Focus session not found: ${targetRef}` }] };
        }
        const focusedGroups = session.groupIds
          .map((id) => doc.groups.find((g) => g.id === id))
          .filter((g): g is CanvasGroup => Boolean(g));
        const directNodes = session.nodeIds
          .map((id) => doc.nodes.find((n) => n.id === id))
          .filter((n): n is CanvasNode => Boolean(n));
        if (focusedGroups.length === 0 && directNodes.length === 0) {
          return {
            content: [{ type: "text", text: `Focus session "${session.name}" has no highlighted items.` }],
          };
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
                focusSession: session,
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
              { headers: buildActorHeaders(baseActor, { focusSession, agentName }) },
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
      } catch (err) {
        return proxyError(err);
      }
    },
  );

  server.tool(
    "create_focus_session",
    "Create a new named Focus Session.",
    {
      name: z.string().min(1).max(80),
      color: focusColorSchema.optional(),
      nodeIds: z.array(z.string().min(1)).optional().default([]),
      groupIds: z.array(z.string().min(1)).optional().default([]),
      note: z.string().max(1000).optional().default(""),
      restrictionMode: focusRestrictionModeSchema.optional().default("unrestricted"),
      allowCreate: z.boolean().optional().default(true),
      exclusiveWriteLock: z.boolean().optional().default(false),
      assignedAgent: z.string().max(80).nullable().optional(),
      setActive: z.boolean().optional().default(false),
      agentName: z.string().optional(),
    },
    async ({ agentName, ...input }) => {
      try {
        const session = await apiJson<FocusSession>(
          "/api/focus-sessions",
          baseActor,
          { agentName },
          {
            method: "POST",
            body: JSON.stringify(input),
          },
        );
        return { content: [{ type: "text", text: JSON.stringify(session, null, 2) }] };
      } catch (err) {
        return proxyError(err);
      }
    },
  );

  server.tool(
    "set_focus",
    "Highlight nodes/groups or set cue note on a named Focus Session (or active/bound session).",
    {
      focusSession: z.string().optional(),
      nodeIds: z.array(z.string().min(1)).optional(),
      groupIds: z.array(z.string().min(1)).optional(),
      note: z.string().max(1000).optional(),
      agentName: z.string().optional(),
    },
    async ({ focusSession, nodeIds, groupIds, note, agentName }) => {
      try {
        const focus = await apiJson<CanvasFocus>(
          "/api/focus",
          baseActor,
          { focusSession, agentName },
          {
            method: "PUT",
            body: JSON.stringify({ sessionRef: focusSession, nodeIds, groupIds, note }),
          },
        );
        return { content: [{ type: "text", text: JSON.stringify(focus, null, 2) }] };
      } catch (err) {
        return proxyError(err);
      }
    },
  );

  server.tool(
    "claim_focus_session",
    "Claim an existing named Focus Session by setting its assignedAgent label.",
    {
      focusSession: z.string().min(1),
      agentName: z.string().min(1),
    },
    async ({ focusSession, agentName }) => {
      try {
        const session = await apiJson<FocusSession>(
          `/api/focus-sessions/${encodeURIComponent(focusSession)}`,
          baseActor,
          { focusSession, agentName },
          {
            method: "PATCH",
            body: JSON.stringify({ assignedAgent: agentName }),
          },
        );
        return { content: [{ type: "text", text: JSON.stringify(session, null, 2) }] };
      } catch (err) {
        return proxyError(err);
      }
    },
  );

  server.tool(
    "delete_focus_session",
    "Delete a named Focus Session.",
    {
      focusSession: z.string().min(1),
      agentName: z.string().optional(),
    },
    async ({ focusSession, agentName }) => {
      try {
        await apiJson<void>(
          `/api/focus-sessions/${encodeURIComponent(focusSession)}`,
          baseActor,
          { agentName },
          { method: "DELETE" },
        );
        return { content: [{ type: "text", text: JSON.stringify({ deleted: true, focusSession }) }] };
      } catch (err) {
        return proxyError(err);
      }
    },
  );

  // ==================== Group Tools ====================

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
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ focusSession, agentName, ...args }) => {
      try {
        const group = await apiJson<CanvasGroup>(
          "/api/groups",
          baseActor,
          { focusSession, agentName },
          {
            method: "POST",
            body: JSON.stringify({
              ...args,
              createdBy: "agent",
              createdByName: agentName || baseActor.agentName,
            }),
          },
        );
        return { content: [{ type: "text", text: JSON.stringify(group, null, 2) }] };
      } catch (err) {
        return proxyError(err);
      }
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
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ groupId, focusSession, agentName, ...patch }) => {
      try {
        const group = await apiJson<CanvasGroup>(
          `/api/groups/${encodeURIComponent(groupId)}`,
          baseActor,
          { focusSession, agentName },
          {
            method: "PATCH",
            body: JSON.stringify(patch),
          },
        );
        return { content: [{ type: "text", text: JSON.stringify(group, null, 2) }] };
      } catch (err) {
        return proxyError(err);
      }
    },
  );

  server.tool(
    "delete_group",
    "Ungroup a bounding-box group (or delete with members if deleteMembers=true).",
    {
      groupId: z.string().min(1),
      deleteMembers: z.boolean().optional().default(false),
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ groupId, deleteMembers, focusSession, agentName }) => {
      try {
        await apiJson<void>(
          `/api/groups/${encodeURIComponent(groupId)}?deleteMembers=${deleteMembers ? "true" : "false"}`,
          baseActor,
          { focusSession, agentName },
          { method: "DELETE" },
        );
        return { content: [{ type: "text", text: JSON.stringify({ deleted: true, groupId, deleteMembers }) }] };
      } catch (err) {
        return proxyError(err);
      }
    },
  );

  server.tool(
    "inspect_group",
    "Inspect a group in detail with its shared context and all member nodes.",
    {
      groupId: z.string().min(1),
      includeVisuals: z.boolean().optional().default(true),
      includePins: z.boolean().optional().default(true),
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ groupId, includeVisuals, includePins, focusSession, agentName }) => {
      try {
        const doc = await apiJson<CanvasDocument>("/api/canvas", baseActor, { focusSession, agentName });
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
              { headers: buildActorHeaders(baseActor, { focusSession, agentName }) },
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
      } catch (err) {
        return proxyError(err);
      }
    },
  );

  // ==================== Version History Tools ====================

  server.tool(
    "list_history",
    "List recent canvas version history entries, checkpoints, and multi-agent edit conflicts.",
    {
      limit: z.number().int().min(1).max(200).optional().default(30),
      offset: z.number().int().min(0).optional().default(0),
      actorNameFilter: z.string().optional(),
      role: z.enum(["human", "agent"]).optional(),
      filterFocusSession: z.string().optional(),
      entityId: z.string().optional(),
      checkpointsOnly: z.boolean().optional().default(false),
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({
      limit,
      offset,
      actorNameFilter,
      role,
      filterFocusSession,
      entityId,
      checkpointsOnly,
      focusSession,
      agentName,
    }) => {
      try {
        const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
        if (actorNameFilter) params.set("actor", actorNameFilter);
        if (role) params.set("role", role);
        if (filterFocusSession) params.set("focusSessionId", filterFocusSession);
        if (entityId) params.set("entityId", entityId);
        if (checkpointsOnly) params.set("checkpointsOnly", "true");
        const data = await apiJson(`/api/history?${params.toString()}`, baseActor, { focusSession, agentName });
        return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
      } catch (err) {
        return proxyError(err);
      }
    },
  );

  server.tool(
    "get_version",
    "Inspect exact field-level and line-level diff documentation for a specific canvas version.",
    {
      version: z.number().int().min(1),
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ version, focusSession, agentName }) => {
      try {
        const detail = await apiJson<CanvasVersionDetail>(
          `/api/history/${version}`,
          baseActor,
          { focusSession, agentName },
        );
        return { content: [{ type: "text", text: JSON.stringify(detail, null, 2) }] };
      } catch (err) {
        return proxyError(err);
      }
    },
  );

  server.tool(
    "compare_versions",
    "Compare two canvas versions to inspect all aggregated entity/field diffs and actors involved.",
    {
      fromVersion: z.number().int().min(1),
      toVersion: z.number().int().min(1),
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ fromVersion, toVersion, focusSession, agentName }) => {
      try {
        const cmp = await apiJson<VersionCompareResult>(
          `/api/history/compare?from=${fromVersion}&to=${toVersion}`,
          baseActor,
          { focusSession, agentName },
        );
        return { content: [{ type: "text", text: JSON.stringify(cmp, null, 2) }] };
      } catch (err) {
        return proxyError(err);
      }
    },
  );

  server.tool(
    "create_checkpoint",
    "Save a named Version History checkpoint.",
    {
      label: z.string().min(1).max(120),
      note: z.string().max(1000).optional(),
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ label, note, focusSession, agentName }) => {
      try {
        const cp = await apiJson<CanvasVersionSummary>(
          "/api/history/checkpoints",
          baseActor,
          { focusSession, agentName },
          {
            method: "POST",
            body: JSON.stringify({ label, note }),
          },
        );
        return { content: [{ type: "text", text: JSON.stringify(cp, null, 2) }] };
      } catch (err) {
        return proxyError(err);
      }
    },
  );

  server.tool(
    "revert_version",
    "Non-destructively revert canvas changes (full board or surgical per-change/per-item revert, scoped to sandbox).",
    {
      version: z.number().int().min(1),
      mode: z.enum(["full", "surgical"]).default("surgical"),
      entityKind: historyEntityKindSchema.optional(),
      entityId: z.string().min(1).optional(),
      restoreMode: z.enum(["undo-change", "restore-snapshot"]).optional().default("undo-change"),
      includeFocus: z.boolean().optional().default(false),
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ version, mode, entityKind, entityId, restoreMode, includeFocus, focusSession, agentName }) => {
      try {
        const result = await apiJson(
          `/api/history/${version}/revert`,
          baseActor,
          { focusSession, agentName },
          {
            method: "POST",
            body: JSON.stringify({ mode, entityKind, entityId, restoreMode, includeFocus }),
          },
        );
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return proxyError(err);
      }
    },
  );

  return server;
}

async function main() {
  const { actor, boardId } = parseCliOptions();
  const transport = new StdioServerTransport();
  const useHttpProxy = await isHttpServerUp();
  const server = useHttpProxy
    ? createProxiedMcpServer(actor, boardId)
    : createCanvasMcpServer(new CanvasStore(), { actor });
  await server.connect(transport);
}

main().catch((err) => {
  console.error("[design-canvas-mcp] Fatal error:", err);
  process.exit(1);
});
