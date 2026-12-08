import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CanvasStore } from "./store.js";
import { BoardManager } from "./board-manager.js";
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
  BoardSummary,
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

export interface StdioCliOptions {
  serverUrl: string;
  mcpEndpointUrl: string;
  actor: ActorContext;
  boardId?: string;
  capabilityToken?: string;
  offline: boolean;
}

export function resolveStdioConfig(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): StdioCliOptions {
  let focusFlag: string | undefined;
  let agentFlag: string | undefined;
  let boardFlag: string | undefined;
  let offline = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--focus" && argv[i + 1]) {
      focusFlag = argv[++i];
    } else if (arg.startsWith("--focus=")) {
      focusFlag = arg.slice("--focus=".length);
    } else if (arg === "--agent" && argv[i + 1]) {
      agentFlag = argv[++i];
    } else if (arg.startsWith("--agent=")) {
      agentFlag = arg.slice("--agent=".length);
    } else if (arg === "--board" && argv[i + 1]) {
      boardFlag = argv[++i];
    } else if (arg.startsWith("--board=")) {
      boardFlag = arg.slice("--board=".length);
    } else if (arg === "--offline") {
      offline = true;
    }
  }

  const rawDesignUrl = env.DESIGN_CANVAS_URL?.trim();
  const rawFallbackUrl = env.CANVAS_SERVER_URL?.trim();
  let serverUrl = "http://127.0.0.1:4310";
  let mcpEndpointUrl = "http://127.0.0.1:4310/mcp";
  let urlBoard: string | undefined;
  let urlFocus: string | undefined;
  let urlAgent: string | undefined;
  let urlCap: string | undefined;

  const chosenUrl = rawDesignUrl || rawFallbackUrl;
  if (chosenUrl) {
    try {
      const parsed = new URL(chosenUrl);
      urlBoard = parsed.searchParams.get("board")?.trim() || undefined;
      urlCap = parsed.searchParams.get("cap")?.trim() || undefined;
      const mcpPathMatch = parsed.pathname.match(/\/mcp\/([^/]+)/i);
      const pathFocus = mcpPathMatch
        ? (() => {
            try {
              return decodeURIComponent(mcpPathMatch[1]).trim() || undefined;
            } catch {
              return mcpPathMatch[1].trim() || undefined;
            }
          })()
        : undefined;
      urlFocus = pathFocus || parsed.searchParams.get("focus")?.trim() || undefined;
      urlAgent = parsed.searchParams.get("agent")?.trim() || undefined;
      // Strip `/mcp` or `/mcp/<session>` suffix when deriving base HTTP server URL
      const strippedPath = parsed.pathname.replace(/\/mcp(?:\/.*)?$/i, "").replace(/\/$/, "");
      serverUrl = `${parsed.origin}${strippedPath}`;
      // Preserve exact `/mcp` or `/mcp/<session>` path and query parameters when present (M4)
      if (/\/mcp(?:\/|$)/i.test(parsed.pathname)) {
        mcpEndpointUrl = parsed.toString();
      } else {
        mcpEndpointUrl = `${serverUrl}/mcp`;
      }
    } catch {
      serverUrl = chosenUrl.replace(/\/mcp(?:\/.*|\?.*)?$/i, "").replace(/\/$/, "");
      mcpEndpointUrl = /\/mcp(?:\/|\?|$)/i.test(chosenUrl) ? chosenUrl : `${serverUrl}/mcp`;
    }
  }

  const boundFocusSession = (focusFlag || env.CANVAS_FOCUS || urlFocus)?.trim() || undefined;
  const agentName = (agentFlag || env.CANVAS_AGENT || urlAgent)?.trim() || "Design Agent";
  const boardId = (boardFlag || env.DESIGN_CANVAS_BOARD || urlBoard)?.trim() || undefined;
  const capabilityToken = (env.CANVAS_CAPABILITY || urlCap)?.trim() || undefined;

  return {
    serverUrl,
    mcpEndpointUrl,
    actor: {
      role: "agent",
      agentName,
      boundFocusSession,
      isHardBound: Boolean(boundFocusSession),
    },
    boardId,
    capabilityToken,
    offline,
  };
}

async function isHttpServerUp(serverUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${serverUrl}/api/health`, { signal: AbortSignal.timeout(800) });
    return res.ok;
  } catch {
    return false;
  }
}

function proxyError(err: unknown) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: err instanceof Error ? err.message : "Request failed" }],
  };
}

export function createProxiedMcpServer(
  baseActor: ActorContext,
  options?: {
    defaultBoardId?: string;
    serverUrl?: string;
    mcpEndpointUrl?: string;
    capabilityToken?: string;
  },
): McpServer {
  const defaultBoardId = options?.defaultBoardId?.trim() || undefined;
  const isBoardHardBound = Boolean(defaultBoardId);
  const capabilityToken = options?.capabilityToken?.trim() || undefined;
  const serverUrl = (options?.serverUrl || "http://127.0.0.1:4310").replace(/\/$/, "");
  const mcpEndpointUrl =
    options?.mcpEndpointUrl?.trim() ||
    (baseActor.boundFocusSession
      ? `${serverUrl}/mcp/${encodeURIComponent(baseActor.boundFocusSession)}`
      : `${serverUrl}/mcp`);
  let rpcRequestId = 1;
  let cachedBoundBoard: { id: string; name: string } | null = null;

  const server = new McpServer({
    name: "design-canvas",
    version: "0.6.0",
  });

  const boardIdField = z
    .string()
    .optional()
    .describe("Optional target board ID or name (from list_boards); enforced when this stdio connection is bound to a board");

  const expectedVersionField = z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      "Optional optimistic concurrency guard: rejects with VERSION_CONFLICT if the board version moved past this number",
    );

  function matchBoardSummary(boards: BoardSummary[], ref: string): BoardSummary | undefined {
    const trimmed = ref.trim();
    if (!trimmed) return undefined;
    const lower = trimmed.toLowerCase();
    return (
      boards.find((b) => b.id === trimmed) ??
      boards.find((b) => b.name.trim().toLowerCase() === lower)
    );
  }

  async function fetchBoardsIndex(): Promise<{ activeBoardId: string; boards: BoardSummary[] }> {
    const res = await fetch(`${serverUrl}/api/boards`, {
      headers: {
        "Content-Type": "application/json",
        "X-Canvas-Actor": "agent",
        "X-Canvas-Agent": baseActor.agentName || "Design Agent",
      },
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Canvas server HTTP ${res.status}: ${text}`);
    }
    return (await res.json()) as { activeBoardId: string; boards: BoardSummary[] };
  }

  async function resolveEffectiveBoardId(requestedBoardId?: string): Promise<string | undefined> {
    const trimmed = requestedBoardId?.trim();
    if (!isBoardHardBound || !defaultBoardId) {
      return trimmed || undefined;
    }

    if (!trimmed) {
      if (cachedBoundBoard) return cachedBoundBoard.id;
      const data = await fetchBoardsIndex();
      const bound = matchBoardSummary(data.boards, defaultBoardId);
      if (!bound) {
        throw new Error(`Bound board "${defaultBoardId}" not found`);
      }
      cachedBoundBoard = { id: bound.id, name: bound.name };
      return bound.id;
    }

    if (
      cachedBoundBoard &&
      (trimmed === cachedBoundBoard.id ||
        trimmed.toLowerCase() === cachedBoundBoard.name.trim().toLowerCase())
    ) {
      return cachedBoundBoard.id;
    }

    const data = await fetchBoardsIndex();
    const bound = matchBoardSummary(data.boards, defaultBoardId);
    if (!bound) {
      throw new Error(`Bound board "${defaultBoardId}" not found`);
    }
    cachedBoundBoard = { id: bound.id, name: bound.name };

    const requested = matchBoardSummary(data.boards, trimmed);
    if (!requested || requested.id !== bound.id) {
      throw new Error(
        `[SANDBOX_ESCAPE_DENIED] This MCP connection is bound to board "${bound.id}" and cannot access board "${trimmed}".`,
      );
    }
    return bound.id;
  }

  async function buildActorHeaders(
    overrides?: { focusSession?: string; agentName?: string; boardId?: string },
  ): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      "X-Canvas-Actor": "agent",
      "X-Canvas-Agent": overrides?.agentName?.trim() || baseActor.agentName || "Design Agent",
    };
    const board = await resolveEffectiveBoardId(overrides?.boardId);
    if (board) {
      headers["X-Canvas-Board"] = board;
    }
    if (capabilityToken) {
      headers["X-Canvas-Capability"] = capabilityToken;
    }
    if (baseActor.boundFocusSession) {
      headers["X-Canvas-Focus"] = baseActor.boundFocusSession;
    }
    if (overrides?.focusSession?.trim()) {
      headers["X-Canvas-Focus-Requested"] = overrides.focusSession.trim();
    }
    return headers;
  }

  async function callApi<T>(
    apiPath: string,
    overrides?: { focusSession?: string; agentName?: string; boardId?: string },
    init?: RequestInit,
  ): Promise<T> {
    const headers = await buildActorHeaders(overrides);
    const res = await fetch(`${serverUrl}${apiPath}`, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...headers,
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

  async function forwardMcpToolCall(
    toolName: string,
    args: Record<string, unknown>,
    overrides?: { focusSession?: string; agentName?: string; boardId?: string },
  ): Promise<{ isError?: boolean; content: Array<{ type: "text"; text: string }> }> {
    const resolvedBoardId = await resolveEffectiveBoardId(overrides?.boardId);
    const headers = await buildActorHeaders({
      ...overrides,
      boardId: resolvedBoardId,
    });
    const forwardedArgs: Record<string, unknown> = {
      ...args,
      ...(resolvedBoardId ? { boardId: resolvedBoardId } : {}),
    };
    const res = await fetch(mcpEndpointUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: rpcRequestId++,
        method: "tools/call",
        params: {
          name: toolName,
          arguments: forwardedArgs,
        },
      }),
    });
    const contentType = res.headers.get("content-type") || "";
    const raw = await res.text();
    let parsed: {
      result?: { isError?: boolean; content?: Array<{ type: "text"; text: string }> };
      error?: { message?: string };
    } = {};
    try {
      if (contentType.includes("text/event-stream")) {
        const dataLine = raw
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim())
          .pop();
        parsed = JSON.parse(dataLine || "{}") as typeof parsed;
      } else if (raw.trim()) {
        parsed = JSON.parse(raw) as typeof parsed;
      }
    } catch {
      if (!res.ok) {
        throw new Error(`Canvas MCP HTTP ${res.status}: ${raw}`);
      }
      throw new Error(`Invalid JSON-RPC response from ${mcpEndpointUrl}`);
    }
    if (!res.ok || parsed.error) {
      throw new Error(parsed.error?.message || `Canvas MCP HTTP ${res.status}: ${raw}`);
    }
    if (parsed.result && Array.isArray(parsed.result.content)) {
      return {
        ...(parsed.result.isError ? { isError: true } : {}),
        content: parsed.result.content,
      };
    }
    throw new Error(`Unexpected MCP response for tool "${toolName}"`);
  }

  server.tool(
    "list_boards",
    "List Design Canvas boards available to this MCP connection.",
    {},
    async () => {
      try {
        const data = await fetchBoardsIndex();
        if (isBoardHardBound && defaultBoardId) {
          const bound = matchBoardSummary(data.boards, defaultBoardId);
          if (!bound) {
            return proxyError(new Error(`Bound board "${defaultBoardId}" not found`));
          }
          cachedBoundBoard = { id: bound.id, name: bound.name };
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    activeBoardId: bound.id,
                    isBoardHardBound: true,
                    boundBoardId: bound.id,
                    boards: [bound],
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  activeBoardId: data.activeBoardId,
                  isBoardHardBound: false,
                  boards: data.boards,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return proxyError(err);
      }
    },
  );

  server.tool(
    "get_canvas",
    "Read the design canvas: board name, named focus sessions, sandbox rules, groups, nodes, and comment threads.",
    {
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ boardId, focusSession, agentName }) => {
      try {
        const qs = focusSession ? `?focus=${encodeURIComponent(focusSession)}` : "";
        const data = await callApi<{ markdown: string; document: CanvasDocument }>(
          `/api/export/context${qs}`,
          { boardId, focusSession, agentName },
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
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ nodeId, includePins, timestamp, boardId, focusSession, agentName }) => {
      try {
        const doc = await callApi<CanvasDocument>("/api/canvas", { boardId, focusSession, agentName });
        const node = doc.nodes.find((n) => n.id === nodeId);
        if (!node) {
          return {
            isError: true,
            content: [{ type: "text", text: `Node not found or outside isolated session: ${nodeId}` }],
          };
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
            `${serverUrl}/api/nodes/${encodeURIComponent(nodeId)}/annotated?${params.toString()}`,
            { headers: await buildActorHeaders({ boardId, focusSession, agentName }) },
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
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ nodeId, status, boardId, focusSession, agentName }) => {
      try {
        const doc = await callApi<CanvasDocument>("/api/canvas", { boardId, focusSession, agentName });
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
      boardId: boardIdField,
      focusSession: z.string().optional(),
    },
    async ({ nodeId, nx, ny, timestamp, x, y, body, authorName, boardId, focusSession }) => {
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
        const thread = await callApi<CommentThread>(
          "/api/threads",
          { boardId, focusSession, agentName: authorName },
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
      boardId: boardIdField,
      focusSession: z.string().optional(),
    },
    async ({ threadId, body, authorName, boardId, focusSession }) => {
      try {
        const thread = await callApi<CommentThread>(
          `/api/threads/${encodeURIComponent(threadId)}/messages`,
          { boardId, focusSession, agentName: authorName },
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
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ threadId, status, boardId, focusSession, agentName }) => {
      try {
        const thread = await callApi<CommentThread>(
          `/api/threads/${encodeURIComponent(threadId)}`,
          { boardId, focusSession, agentName },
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
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ boardId, focusSession, agentName, ...args }) => {
      try {
        const node = await callApi<CanvasNode>(
          "/api/nodes",
          { boardId, focusSession, agentName },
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
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ boardId, focusSession, agentName, ...args }) => {
      try {
        const node = await callApi<CanvasNode>(
          "/api/nodes",
          { boardId, focusSession, agentName },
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
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ boardId, focusSession, agentName, ...args }) => {
      try {
        const node = await callApi<CanvasNode>(
          "/api/nodes",
          { boardId, focusSession, agentName },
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
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ url, html, css, boardId, focusSession, agentName, ...rest }) => {
      try {
        if (!url && !html) {
          return { isError: true, content: [{ type: "text", text: "Provide either 'url' or 'html'." }] };
        }
        const source = url ? { kind: "url", url } : { kind: "html", html, ...(css ? { css } : {}) };
        const node = await callApi<CanvasNode>(
          "/api/nodes",
          { boardId, focusSession, agentName },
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
    "Update an existing website preview's URL, HTML/CSS source, viewport preset/size, title, or description. Supports optional expectedVersion for multi-agent concurrency safety.",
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
      expectedVersion: expectedVersionField,
      boardId: boardIdField,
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
    "patch_web_preview",
    "Surgically find-and-replace a snippet inside an inline HTML or CSS web preview without rewriting the entire file. Safer for concurrent multi-agent edits; supports optional expectedVersion.",
    {
      nodeId: z.string().min(1),
      target: z.enum(["html", "css"]).optional().default("html"),
      find: z.string().min(1).describe("Exact existing substring to match"),
      replace: z.string().describe("Replacement text"),
      replaceAll: z.boolean().optional().default(false),
      expectedVersion: expectedVersionField,
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ nodeId, target, find, replace, replaceAll, expectedVersion, boardId, focusSession, agentName }) => {
      try {
        // M4: Forward atomically to the live HTTP MCP endpoint (preserving /mcp/<session> & query scope)
        return await forwardMcpToolCall(
          "patch_web_preview",
          {
            nodeId,
            target,
            find,
            replace,
            replaceAll,
            ...(expectedVersion !== undefined ? { expectedVersion } : {}),
            ...(focusSession ? { focusSession } : {}),
            ...(agentName ? { agentName } : {}),
          },
          { boardId, focusSession, agentName },
        );
      } catch (err) {
        return proxyError(err);
      }
    },
  );

  server.tool(
    "update_node",
    "Update an existing node's title, description, content, color, groupId, crop (for images: normalized {x,y,width,height} or null to reset), position, or size. Supports optional expectedVersion for multi-agent concurrency safety.",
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
      expectedVersion: expectedVersionField,
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ nodeId, boardId, focusSession, agentName, ...patch }) => {
      try {
        const node = await callApi<CanvasNode>(
          `/api/nodes/${encodeURIComponent(nodeId)}`,
          { boardId, focusSession, agentName },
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
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ nodeId, boardId, focusSession, agentName }) => {
      try {
        await callApi<void>(
          `/api/nodes/${encodeURIComponent(nodeId)}`,
          { boardId, focusSession, agentName },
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
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ boardId, focusSession, agentName }) => {
      try {
        const data = await callApi<{ focusSessions: FocusSession[]; activeFocusSessionId: string | null }>(
          "/api/focus-sessions",
          { boardId, focusSession, agentName },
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
      boardId: boardIdField,
      agentName: z.string().optional(),
    },
    async ({ focusSession, includeVisuals, includePins, boardId, agentName }) => {
      try {
        const doc = await callApi<CanvasDocument>("/api/canvas", { boardId, focusSession, agentName });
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
              `${serverUrl}/api/nodes/${encodeURIComponent(node.id)}/annotated?pins=${includePins ? "true" : "false"}`,
              { headers: await buildActorHeaders({ boardId, focusSession, agentName }) },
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
      boardId: boardIdField,
      agentName: z.string().optional(),
    },
    async ({ boardId, agentName, ...input }) => {
      try {
        const session = await callApi<FocusSession>(
          "/api/focus-sessions",
          { boardId, agentName },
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
      boardId: boardIdField,
      agentName: z.string().optional(),
    },
    async ({ focusSession, nodeIds, groupIds, note, boardId, agentName }) => {
      try {
        const focus = await callApi<CanvasFocus>(
          "/api/focus",
          { boardId, focusSession, agentName },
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
      boardId: boardIdField,
    },
    async ({ focusSession, agentName, boardId }) => {
      try {
        const session = await callApi<FocusSession>(
          `/api/focus-sessions/${encodeURIComponent(focusSession)}`,
          { boardId, focusSession, agentName },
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
      boardId: boardIdField,
      agentName: z.string().optional(),
    },
    async ({ focusSession, boardId, agentName }) => {
      try {
        await callApi<void>(
          `/api/focus-sessions/${encodeURIComponent(focusSession)}`,
          { boardId, agentName },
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
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ boardId, focusSession, agentName, ...args }) => {
      try {
        const group = await callApi<CanvasGroup>(
          "/api/groups",
          { boardId, focusSession, agentName },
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
    "Update a group's title, shared context, color, collapsed state, bounds, or members. Supports optional expectedVersion for multi-agent concurrency safety.",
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
      expectedVersion: expectedVersionField,
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ groupId, boardId, focusSession, agentName, ...patch }) => {
      try {
        const group = await callApi<CanvasGroup>(
          `/api/groups/${encodeURIComponent(groupId)}`,
          { boardId, focusSession, agentName },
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
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ groupId, deleteMembers, boardId, focusSession, agentName }) => {
      try {
        await callApi<void>(
          `/api/groups/${encodeURIComponent(groupId)}?deleteMembers=${deleteMembers ? "true" : "false"}`,
          { boardId, focusSession, agentName },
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
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ groupId, includeVisuals, includePins, boardId, focusSession, agentName }) => {
      try {
        const doc = await callApi<CanvasDocument>("/api/canvas", { boardId, focusSession, agentName });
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
              `${serverUrl}/api/nodes/${encodeURIComponent(member.id)}/annotated?pins=${includePins ? "true" : "false"}`,
              { headers: await buildActorHeaders({ boardId, focusSession, agentName }) },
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
      boardId: boardIdField,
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
      boardId,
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
        const data = await callApi(`/api/history?${params.toString()}`, { boardId, focusSession, agentName });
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
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ version, boardId, focusSession, agentName }) => {
      try {
        const detail = await callApi<CanvasVersionDetail>(
          `/api/history/${version}`,
          { boardId, focusSession, agentName },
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
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ fromVersion, toVersion, boardId, focusSession, agentName }) => {
      try {
        const cmp = await callApi<VersionCompareResult>(
          `/api/history/compare?from=${fromVersion}&to=${toVersion}`,
          { boardId, focusSession, agentName },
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
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ label, note, boardId, focusSession, agentName }) => {
      try {
        const cp = await callApi<CanvasVersionSummary>(
          "/api/history/checkpoints",
          { boardId, focusSession, agentName },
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
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ version, mode, entityKind, entityId, restoreMode, includeFocus, boardId, focusSession, agentName }) => {
      try {
        const result = await callApi(
          `/api/history/${version}/revert`,
          { boardId, focusSession, agentName },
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
  const { serverUrl, mcpEndpointUrl, actor, boardId, capabilityToken, offline } = resolveStdioConfig();
  const useHttpProxy = await isHttpServerUp(serverUrl);

  let server: McpServer;
  if (useHttpProxy) {
    server = createProxiedMcpServer(actor, {
      defaultBoardId: boardId,
      serverUrl,
      mcpEndpointUrl,
      capabilityToken,
    });
  } else {
    if (!offline) {
      throw new Error(
        `Cannot reach Design Canvas server at ${serverUrl}${
          boardId ? ` for bound board "${boardId}"` : ""
        }. Start the Design Canvas server or pass --offline explicitly to run against local storage.`,
      );
    }
    if (boardId) {
      const boardManager = new BoardManager();
      const target = boardManager.findBoard(boardId);
      if (!target) {
        throw new Error(`Offline board "${boardId}" not found in local board registry.`);
      }
      server = createCanvasMcpServer(target.store, {
        actor,
        boardManager,
        snapshotCache: target.snapshotCache,
        isBoardHardBound: true,
      });
    } else {
      server = createCanvasMcpServer(new CanvasStore(), { actor });
    }
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isDirectExecution = (() => {
  try {
    return (
      Boolean(process.argv[1]) &&
      fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1])
    );
  } catch {
    return false;
  }
})();

if (isDirectExecution) {
  main().catch((err) => {
    console.error("[design-canvas-mcp] Fatal error:", err);
    process.exit(1);
  });
}
