import fs from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CanvasGroup, CanvasNode, CommentThread } from "../shared/types.js";
import { groupColorSchema, httpUrlSchema, viewportPresetSchema } from "../shared/schemas.js";
import type { CanvasStore } from "./store.js";
import { renderAnnotatedBuffer, renderAnnotatedImage } from "./annotator.js";
import { SnapshotCache } from "./snapshot-cache.js";
import { extractVideoFrameBuffer, formatVideoTimestamp } from "./video-meta.js";

function formatNodeDetails(store: CanvasStore, node: CanvasNode, threads: CommentThread[]): string {
  const lines: string[] = [];
  const focus = store.getFocus();
  const isFocused = focus.nodeIds.includes(node.id);
  lines.push(`Node: ${node.title} (${node.type}, id: ${node.id})${isFocused ? " [🎯 CURRENTLY FOCUSED BY USER]" : ""}`);
  lines.push(`Position: (${Math.round(node.x)}, ${Math.round(node.y)}), Size: ${Math.round(node.width)}x${Math.round(node.height)}`);
  lines.push(`Created by: ${node.createdBy}`);
  if (node.groupId) {
    const group = store.getGroup(node.groupId);
    if (group) {
      lines.push(`Part of Group: "${group.title}" (id: ${group.id}, ${group.collapsed ? "collapsed" : "expanded"})`);
      if (group.description.trim()) {
        lines.push(`Shared Group Context: ${group.description.trim()}`);
      }
    }
  }
  if (node.description.trim()) {
    lines.push(`Overall intent / note: ${node.description.trim()}`);
  }
  if (node.type === "image") {
    lines.push(`Image path: ${store.getAssetDiskPath(node)}`);
    lines.push(`Natural size: ${node.naturalWidth}x${node.naturalHeight}px (${node.mimeType})`);
    lines.push(`Canvas asset URL (usable in HTML prototypes): ${node.assetUrl}`);
  } else if (node.type === "video") {
    lines.push(`Video path: ${store.getAssetDiskPath(node)}`);
    const durationPart = node.duration > 0 ? `, duration ${formatVideoTimestamp(node.duration)} (${node.duration}s)` : "";
    lines.push(`Natural size: ${node.naturalWidth}x${node.naturalHeight}px${durationPart} (${node.mimeType})`);
    lines.push(`Canvas asset URL (usable in HTML prototypes): ${node.assetUrl}`);
    if (node.posterUrl) {
      lines.push(`Poster frame URL: ${node.posterUrl}`);
    }
  } else if (node.type === "note") {
    lines.push(`Note content:\n${node.content}`);
  } else if (node.type === "web-preview") {
    lines.push(
      `Source: ${
        node.source.kind === "url"
          ? `Live URL ${node.source.url}`
          : `Inline HTML prototype (/previews/${node.id}, rev ${node.revision})`
      }`,
    );
    lines.push(`Viewport: ${node.viewportWidth}x${node.viewportHeight} (${node.viewportPreset})`);
    if (node.source.kind === "html") {
      lines.push(`HTML source (${node.source.html.length} chars)`);
    }
  }

  if (threads.length === 0) {
    lines.push("Pinned comments: none");
  } else {
    lines.push(`Pinned comments (${threads.length}):`);
    for (const thread of threads) {
      if (thread.anchor.kind !== "node-point") continue;
      const pctX = (thread.anchor.nx * 100).toFixed(1);
      const pctY = (thread.anchor.ny * 100).toFixed(1);
      let coord = `(${pctX}%, ${pctY}%)`;
      if (node.type === "image" || node.type === "video") {
        const pxX = Math.round(thread.anchor.nx * node.naturalWidth);
        const pxY = Math.round(thread.anchor.ny * node.naturalHeight);
        coord += ` / pixel (${pxX}, ${pxY})`;
        if (node.type === "video" && thread.anchor.timestamp !== undefined) {
          coord += ` @ ${formatVideoTimestamp(thread.anchor.timestamp)} (${thread.anchor.timestamp.toFixed(2)}s)`;
        }
      } else if (node.type === "web-preview") {
        const pxX = Math.round(thread.anchor.nx * node.viewportWidth);
        const pxY = Math.round(thread.anchor.ny * node.viewportHeight);
        coord += ` / viewport pixel (${pxX}, ${pxY})`;
      }
      lines.push(`- Pin #${thread.pinNumber} [${thread.status}] (threadId: ${thread.id}) at ${coord}`);
      for (const msg of thread.messages) {
        lines.push(`    ${msg.authorName} (${msg.author}): ${msg.body}`);
      }
    }
  }
  return lines.join("\n");
}

export function createCanvasMcpServer(
  store: CanvasStore,
  options?: { getBaseUrl?: () => string; snapshotCache?: SnapshotCache },
): McpServer {
  const getBaseUrl = options?.getBaseUrl ?? (() => `http://127.0.0.1:${process.env.CANVAS_PORT || 4310}`);
  const snapshotCache = options?.snapshotCache ?? new SnapshotCache(store.dataDir);
  const server = new McpServer({
    name: "design-canvas",
    version: "0.3.0",
  });

  async function renderVisualForNode(
    node: CanvasNode,
    includePins: boolean,
    timestampSec?: number,
  ): Promise<{ data: string; mimeType: string; annotated: boolean } | null> {
    const threads = store.getThreadsForNode(node.id);
    if (node.type === "image") {
      const rendered = await renderAnnotatedImage({
        diskPath: store.getAssetDiskPath(node),
        node,
        threads,
        includePins,
      });
      return {
        data: rendered.buffer.toString("base64"),
        mimeType: rendered.mimeType,
        annotated: rendered.annotated,
      };
    }
    if (node.type === "video") {
      let frameBuffer: Buffer | null = null;
      if (timestampSec !== undefined && Number.isFinite(timestampSec) && timestampSec >= 0) {
        frameBuffer = await extractVideoFrameBuffer(store.getAssetDiskPath(node), timestampSec);
      }
      if (!frameBuffer) {
        const posterPath = store.getPosterDiskPath(node);
        if (posterPath && fs.existsSync(posterPath)) {
          frameBuffer = fs.readFileSync(posterPath);
        } else {
          frameBuffer = await extractVideoFrameBuffer(store.getAssetDiskPath(node), 0);
        }
      }
      if (!frameBuffer) return null;
      const rendered = await renderAnnotatedBuffer({
        rawBuffer: frameBuffer,
        nodeId: node.id,
        fallbackWidth: node.naturalWidth,
        fallbackHeight: node.naturalHeight,
        fallbackMimeType: "image/png",
        threads,
        includePins,
      });
      return {
        data: rendered.buffer.toString("base64"),
        mimeType: rendered.mimeType,
        annotated: rendered.annotated,
      };
    }
    if (node.type === "web-preview") {
      const targetUrl =
        node.source.kind === "url"
          ? node.source.url
          : `${getBaseUrl()}/previews/${encodeURIComponent(node.id)}?rev=${node.revision}`;
      const shot = await snapshotCache.getOrBakeSnapshot({
        node,
        targetUrl,
      });
      const rendered = await renderAnnotatedBuffer({
        rawBuffer: shot.buffer,
        nodeId: node.id,
        fallbackWidth: shot.width,
        fallbackHeight: shot.height,
        fallbackMimeType: "image/png",
        threads,
        includePins,
      });
      return {
        data: rendered.buffer.toString("base64"),
        mimeType: rendered.mimeType,
        annotated: rendered.annotated,
      };
    }
    return null;
  }

  server.tool(
    "get_canvas",
    "Read the entire design canvas: current user focus, groups (with shared context), all images/videos/notes/web previews, and all pinned comment threads with coordinates.",
    {},
    async () => {
      store.emitAgentActivity("canvas:read", "Agent read the canvas overview");
      const doc = store.getCanvas();
      const markdown = store.buildAgentMarkdownContext();
      return {
        content: [
          {
            type: "text",
            text: `${markdown}\n\n---\nJSON Summary:\n${JSON.stringify(
              {
                id: doc.id,
                name: doc.name,
                focus: doc.focus,
                nodeCount: doc.nodes.length,
                groupCount: doc.groups.length,
                threadCount: doc.threads.length,
                groups: doc.groups,
                nodes: doc.nodes.map((n) => ({
                  id: n.id,
                  type: n.type,
                  title: n.title,
                  description: n.description,
                  groupId: n.groupId ?? null,
                  x: n.x,
                  y: n.y,
                  width: n.width,
                  height: n.height,
                  ...(n.type === "image"
                    ? {
                        diskPath: store.getAssetDiskPath(n),
                        assetUrl: n.assetUrl,
                        naturalWidth: n.naturalWidth,
                        naturalHeight: n.naturalHeight,
                      }
                    : n.type === "video"
                      ? {
                          diskPath: store.getAssetDiskPath(n),
                          assetUrl: n.assetUrl,
                          posterUrl: n.posterUrl ?? null,
                          mimeType: n.mimeType,
                          naturalWidth: n.naturalWidth,
                          naturalHeight: n.naturalHeight,
                          duration: n.duration,
                          loop: n.loop ?? true,
                          muted: n.muted ?? true,
                        }
                      : n.type === "note"
                        ? { content: n.content, color: n.color }
                        : {
                            sourceKind: n.source.kind,
                            url: n.source.kind === "url" ? n.source.url : `/previews/${n.id}`,
                            viewportPreset: n.viewportPreset,
                            viewportWidth: n.viewportWidth,
                            viewportHeight: n.viewportHeight,
                            renderMode: n.renderMode ?? "auto",
                            revision: n.revision,
                          }),
                })),
                threads: doc.threads,
              },
              null,
              2,
            )}`,
          },
        ],
      };
    },
  );

  server.tool(
    "inspect_node",
    "Inspect a specific canvas node in detail. For image, video, and web-preview nodes, returns a frame/screenshot with numbered comment pins (#1, #2, ...) composited directly onto the visual spots so you can see exactly what each comment refers to.",
    {
      nodeId: z.string().min(1).describe("The ID of the node to inspect"),
      includePins: z
        .boolean()
        .optional()
        .default(true)
        .describe("Whether to overlay numbered comment pin badges onto the returned image (default: true)"),
      timestamp: z
        .number()
        .min(0)
        .optional()
        .describe("Optional timestamp in seconds to extract a specific frame when inspecting a video node"),
    },
    async ({ nodeId, includePins, timestamp }) => {
      const node = store.getNode(nodeId);
      if (!node) {
        return {
          isError: true,
          content: [{ type: "text", text: `Node not found: ${nodeId}` }],
        };
      }

      const threads = store.getThreadsForNode(node.id);
      store.emitAgentActivity("node:inspected", `Agent inspected "${node.title}"`, { nodeId: node.id });
      const textSummary = formatNodeDetails(store, node, threads);

      if (node.type === "image") {
        const rendered = await renderAnnotatedImage({
          diskPath: store.getAssetDiskPath(node),
          node,
          threads,
          includePins,
        });
        return {
          content: [
            {
              type: "text",
              text: `${textSummary}\n\n${
                rendered.annotated
                  ? "The image below has numbered pin markers (#1, #2, ...) drawn directly over each commented spot."
                  : "Raw image attached below."
              }`,
            },
            {
              type: "image",
              data: rendered.buffer.toString("base64"),
              mimeType: rendered.mimeType,
            },
          ],
        };
      }

      if (node.type === "video") {
        const visual = await renderVisualForNode(node, includePins, timestamp);
        if (visual) {
          const tsLabel =
            timestamp !== undefined ? ` at ${formatVideoTimestamp(timestamp)}` : " (poster frame)";
          return {
            content: [
              {
                type: "text",
                text: `${textSummary}\n\n${
                  visual.annotated
                    ? `Video frame${tsLabel} below with numbered pin markers (#1, #2, ...) composited over each commented spot.`
                    : `Video frame${tsLabel} attached below.`
                }`,
              },
              {
                type: "image",
                data: visual.data,
                mimeType: visual.mimeType,
              },
            ],
          };
        }
        return {
          content: [
            {
              type: "text",
              text: `${textSummary}\n\nVideo frame extraction unavailable; returning video metadata and file path.`,
            },
          ],
        };
      }

      if (node.type === "web-preview") {
        const targetUrl =
          node.source.kind === "url"
            ? node.source.url
            : `${getBaseUrl()}/previews/${encodeURIComponent(node.id)}?rev=${node.revision}`;
        try {
          const shot = await snapshotCache.getOrBakeSnapshot({
            node,
            targetUrl,
          });
          const rendered = await renderAnnotatedBuffer({
            rawBuffer: shot.buffer,
            nodeId: node.id,
            fallbackWidth: shot.width,
            fallbackHeight: shot.height,
            fallbackMimeType: "image/png",
            threads,
            includePins,
          });
          return {
            content: [
              {
                type: "text",
                text: `${textSummary}\n\n${
                  rendered.annotated
                    ? "Live headless Chrome screenshot below with numbered pin markers (#1, #2, ...) composited onto the rendered page."
                    : "Live headless Chrome screenshot of the website preview attached below."
                }`,
              },
              {
                type: "image",
                data: rendered.buffer.toString("base64"),
                mimeType: rendered.mimeType,
              },
            ],
          };
        } catch (err) {
          const fallbackNote = `Live screenshot unavailable (${err instanceof Error ? err.message : "capture failed"}). Returning metadata${
            node.source.kind === "html" ? " and HTML source" : ""
          }.`;
          const htmlSection =
            node.source.kind === "html"
              ? `\n\n--- HTML ---\n${node.source.html}${node.source.css ? `\n\n--- CSS ---\n${node.source.css}` : ""}`
              : "";
          return {
            content: [{ type: "text", text: `${textSummary}\n\n${fallbackNote}${htmlSection}` }],
          };
        }
      }

      return {
        content: [{ type: "text", text: textSummary }],
      };
    },
  );

  server.tool(
    "list_comments",
    "List comment threads on the canvas, optionally filtered by nodeId or status (open/resolved).",
    {
      nodeId: z.string().optional().describe("Filter comments anchored to a specific node ID"),
      status: z.enum(["open", "resolved", "all"]).optional().default("all"),
    },
    async ({ nodeId, status }) => {
      const doc = store.getCanvas();
      let threads = doc.threads;
      if (nodeId) {
        threads = threads.filter((t) => t.anchor.kind === "node-point" && t.anchor.nodeId === nodeId);
      }
      if (status !== "all") {
        threads = threads.filter((t) => t.status === status);
      }
      threads.sort((a, b) => a.pinNumber - b.pinNumber);
      return {
        content: [{ type: "text", text: JSON.stringify(threads, null, 2) }],
      };
    },
  );

  server.tool(
    "create_comment",
    "Drop a new numbered comment pin on a specific spot of an image/video/node (using normalized nx, ny in 0..1) or on the freeform canvas (using x, y). Appears live in the user's browser.",
    {
      nodeId: z.string().optional().describe("Node ID to attach the pin to (provide nx & ny when set)"),
      nx: z.number().min(0).max(1).optional().describe("Normalized horizontal position 0..1 on the node"),
      ny: z.number().min(0).max(1).optional().describe("Normalized vertical position 0..1 on the node"),
      timestamp: z.number().min(0).optional().describe("Optional video timestamp in seconds when commenting on a video node"),
      x: z.number().optional().describe("Canvas world X coordinate (when not attached to a node)"),
      y: z.number().optional().describe("Canvas world Y coordinate (when not attached to a node)"),
      body: z.string().min(1).describe("The comment text"),
      authorName: z.string().optional().default("Design Agent"),
    },
    async ({ nodeId, nx, ny, timestamp, x, y, body, authorName }) => {
      try {
        const anchor = nodeId
          ? {
              kind: "node-point" as const,
              nodeId,
              nx: nx ?? 0.5,
              ny: ny ?? 0.5,
              ...(timestamp !== undefined ? { timestamp } : {}),
            }
          : { kind: "canvas-point" as const, x: x ?? 160, y: y ?? 160 };
        const thread = store.createThread({
          anchor,
          body,
          author: "agent",
          authorName,
        });
        store.emitAgentActivity("thread:created", `Agent dropped pin #${thread.pinNumber}`, {
          threadId: thread.id,
          nodeId,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(thread, null, 2) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : "Failed to create comment" }],
        };
      }
    },
  );

  server.tool(
    "reply_to_comment",
    "Reply to an existing comment thread on the canvas. Appears live in the user's browser.",
    {
      threadId: z.string().min(1).describe("ID of the comment thread to reply to"),
      body: z.string().min(1).describe("Reply text"),
      authorName: z.string().optional().default("Design Agent"),
    },
    async ({ threadId, body, authorName }) => {
      const updated = store.replyToThread(threadId, {
        body,
        author: "agent",
        authorName,
      });
      if (!updated) {
        return {
          isError: true,
          content: [{ type: "text", text: `Thread not found: ${threadId}` }],
        };
      }
      store.emitAgentActivity("thread:replied", `Agent replied to pin #${updated.pinNumber}`, {
        threadId: updated.id,
        nodeId: updated.anchor.kind === "node-point" ? updated.anchor.nodeId : undefined,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(updated, null, 2) }],
      };
    },
  );

  server.tool(
    "set_comment_status",
    "Mark a comment thread as resolved or reopen it.",
    {
      threadId: z.string().min(1),
      status: z.enum(["open", "resolved"]),
    },
    async ({ threadId, status }) => {
      const updated = store.updateThread(threadId, { status });
      if (!updated) {
        return {
          isError: true,
          content: [{ type: "text", text: `Thread not found: ${threadId}` }],
        };
      }
      store.emitAgentActivity(
        "thread:status",
        `Agent marked pin #${updated.pinNumber} as ${status}`,
        { threadId: updated.id },
      );
      return {
        content: [{ type: "text", text: JSON.stringify(updated, null, 2) }],
      };
    },
  );

  server.tool(
    "add_note",
    "Add a sticky note / design brief card onto the canvas (useful for summarizing design specs, clarifying questions, or implementation plans). Appears live in the user's browser.",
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
      const node = store.addNoteNode({
        ...args,
        createdBy: "agent",
      });
      store.emitAgentActivity("node:added", `Agent added note "${node.title}"`, { nodeId: node.id });
      return {
        content: [{ type: "text", text: JSON.stringify(node, null, 2) }],
      };
    },
  );

  server.tool(
    "add_image_from_path",
    "Place a local image file (e.g. a generated mockup or screenshot) onto the canvas. Appears live in the user's browser.",
    {
      filePath: z.string().min(1).describe("Absolute or relative local path to the image file"),
      title: z.string().optional(),
      description: z.string().optional().default(""),
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
    },
    async (args) => {
      try {
        const node = await store.addImageNodeFromPath({
          ...args,
          createdBy: "agent",
        });
        store.emitAgentActivity("node:added", `Agent placed image "${node.title}"`, { nodeId: node.id });
        return {
          content: [{ type: "text", text: JSON.stringify(node, null, 2) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : "Failed to add image" }],
        };
      }
    },
  );

  server.tool(
    "add_video_from_path",
    "Place a local video file (MP4, WebM, MOV, etc.) onto the canvas with native playback controls and poster frame extraction. Appears live in the user's browser.",
    {
      filePath: z.string().min(1).describe("Absolute or relative local path to the video file"),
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
      try {
        const node = await store.addVideoNodeFromPath({
          ...args,
          createdBy: "agent",
        });
        store.emitAgentActivity("node:added", `Agent placed video "${node.title}"`, { nodeId: node.id });
        return {
          content: [{ type: "text", text: JSON.stringify(node, null, 2) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : "Failed to add video" }],
        };
      }
    },
  );

  server.tool(
    "add_web_preview",
    "Place a live website preview onto the canvas from either a live URL (e.g. http://localhost:3000) or inline HTML/CSS prototype. Inline prototypes can directly reference uploaded canvas images via their assetUrl (e.g. /assets/...). Appears live in the user's browser.",
    {
      url: httpUrlSchema.optional().describe("Live http:// or https:// URL to embed (mutually exclusive with html)"),
      html: z.string().optional().describe("Inline HTML document or body fragment to render live (mutually exclusive with url)"),
      css: z.string().optional().describe("Optional CSS stylesheet injected into an inline HTML prototype"),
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
        return {
          isError: true,
          content: [{ type: "text", text: "Provide either 'url' or 'html' to create a web preview." }],
        };
      }
      const source = url
        ? ({ kind: "url", url } as const)
        : ({ kind: "html", html: html!, ...(css ? { css } : {}) } as const);

      const node = store.addWebPreviewNode({
        source,
        ...rest,
        createdBy: "agent",
      });
      store.emitAgentActivity("node:added", `Agent added web preview "${node.title}"`, {
        nodeId: node.id,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(node, null, 2) }],
      };
    },
  );

  server.tool(
    "update_web_preview",
    "Update an existing website preview's URL, HTML/CSS prototype source, viewport preset/dimensions, title, or description. Automatically reloads the live iframe in the user's browser.",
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
      const existing = store.getNode(nodeId);
      if (!existing || existing.type !== "web-preview") {
        return {
          isError: true,
          content: [{ type: "text", text: `Web preview node not found: ${nodeId}` }],
        };
      }

      let nextSource = undefined;
      if (url !== undefined) {
        nextSource = { kind: "url" as const, url };
      } else if (html !== undefined || css !== undefined) {
        const prevHtml = existing.source.kind === "html" ? existing.source.html : "";
        const prevCss = existing.source.kind === "html" ? existing.source.css : undefined;
        nextSource = {
          kind: "html" as const,
          html: html ?? prevHtml,
          ...(css !== undefined ? { css } : prevCss ? { css: prevCss } : {}),
        };
      }

      const updated = store.updateNode(nodeId, {
        ...rest,
        ...(nextSource ? { source: nextSource } : {}),
        bumpRevision: reload || Boolean(nextSource),
      });
      if (!updated) {
        return {
          isError: true,
          content: [{ type: "text", text: `Failed to update web preview: ${nodeId}` }],
        };
      }
      snapshotCache.invalidateNode(updated.id);
      store.emitAgentActivity("node:updated", `Agent updated preview "${updated.title}"`, {
        nodeId: updated.id,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(updated, null, 2) }],
      };
    },
  );

  server.tool(
    "update_node",
    "Update an existing node's title, description, content (for notes), color, position, or size.",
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
      const updated = store.updateNode(nodeId, patch);
      if (!updated) {
        return {
          isError: true,
          content: [{ type: "text", text: `Node not found: ${nodeId}` }],
        };
      }
      store.emitAgentActivity("node:updated", `Agent updated "${updated.title}"`, { nodeId: updated.id });
      return {
        content: [{ type: "text", text: JSON.stringify(updated, null, 2) }],
      };
    },
  );

  server.tool(
    "get_focus",
    "Read the elements the user has currently highlighted as their Current Focus (nodes, groups with shared context, focus cue note, open comment pins, and optional pin-annotated visuals). Call this first whenever the user says 'this', 'these', or 'the highlighted items'.",
    {
      includeVisuals: z
        .boolean()
        .optional()
        .default(true)
        .describe("Attach pin-annotated images/screenshots for up to 4 focused visual items (default: true)"),
      includePins: z
        .boolean()
        .optional()
        .default(true)
        .describe("Overlay numbered comment pin markers on attached visuals (default: true)"),
    },
    async ({ includeVisuals, includePins }) => {
      const focus = store.getFocus();
      const doc = store.getCanvas();
      const focusedGroups = focus.groupIds
        .map((id) => doc.groups.find((g) => g.id === id))
        .filter((g): g is CanvasGroup => Boolean(g));
      const directNodes = focus.nodeIds
        .map((id) => doc.nodes.find((n) => n.id === id))
        .filter((n): n is CanvasNode => Boolean(n));

      if (focusedGroups.length === 0 && directNodes.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: "No items are currently highlighted in User Focus. Use get_canvas to inspect the full board, or ask the user to highlight elements with F.",
            },
          ],
        };
      }

      store.emitAgentActivity(
        "focus:read",
        `Agent read Current Focus (${focusedGroups.length + directNodes.length} targets)`,
      );

      const lines: string[] = [];
      lines.push(`# 🎯 Current User Focus`);
      if (focus.note.trim()) {
        lines.push(`**Focus Cue:** ${focus.note.trim()}`);
      }
      lines.push("");

      const visualCandidates: CanvasNode[] = [];
      const seenNodeIds = new Set<string>();

      for (const group of focusedGroups) {
        const members = doc.nodes.filter((n) => n.groupId === group.id);
        lines.push(`## [FOCUSED GROUP] ${group.title} (id: ${group.id}, ${members.length} members, ${group.collapsed ? "collapsed" : "expanded"})`);
        if (group.description.trim()) {
          lines.push(`**Shared Group Context:** ${group.description.trim()}`);
        }
        lines.push("");
        for (const member of members) {
          seenNodeIds.add(member.id);
          visualCandidates.push(member);
          lines.push(formatNodeDetails(store, member, store.getThreadsForNode(member.id)));
          lines.push("");
        }
      }

      const standaloneFocused = directNodes.filter((n) => !seenNodeIds.has(n.id));
      for (const node of standaloneFocused) {
        visualCandidates.push(node);
        lines.push(formatNodeDetails(store, node, store.getThreadsForNode(node.id)));
        lines.push("");
      }

      const content: Array<
        { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
      > = [{ type: "text", text: lines.join("\n").trim() }];

      if (includeVisuals) {
        let attached = 0;
        for (const candidate of visualCandidates) {
          if (attached >= 4) break;
          if (candidate.type !== "image" && candidate.type !== "video" && candidate.type !== "web-preview") continue;
          try {
            const visual = await renderVisualForNode(candidate, includePins);
            if (visual) {
              content.push({
                type: "text",
                text: `Visual for focused item "${candidate.title}" (id: ${candidate.id}):`,
              });
              content.push({
                type: "image",
                data: visual.data,
                mimeType: visual.mimeType,
              });
              attached++;
            }
          } catch {
            // Skip unavailable preview screenshot cleanly
          }
        }
      }

      return { content };
    },
  );

  server.tool(
    "set_focus",
    "Highlight one or more nodes and/or groups on the user's canvas as the Current Focus (appears live with a glowing spotlight ring & Focus Bar in the user's browser).",
    {
      nodeIds: z.array(z.string().min(1)).optional().default([]),
      groupIds: z.array(z.string().min(1)).optional().default([]),
      note: z.string().max(1000).optional().default(""),
    },
    async ({ nodeIds, groupIds, note }) => {
      const updated = store.setFocus({ nodeIds, groupIds, note });
      const count = updated.nodeIds.length + updated.groupIds.length;
      store.emitAgentActivity(
        "focus:updated",
        count > 0 ? `Agent focused ${count} item${count === 1 ? "" : "s"}` : "Agent cleared focus",
      );
      return {
        content: [{ type: "text", text: JSON.stringify(updated, null, 2) }],
      };
    },
  );

  server.tool(
    "create_group",
    "Create a collapsible bounding-box group around existing nodes (or an empty section box) with shared design context that applies to all grouped members.",
    {
      title: z.string().min(1).default("Group"),
      description: z.string().optional().default("").describe("Shared context for all items in this group"),
      color: groupColorSchema.optional().default("indigo"),
      nodeIds: z.array(z.string().min(1)).optional().describe("Existing node IDs to wrap inside this group"),
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      collapsed: z.boolean().optional().default(false),
    },
    async (args) => {
      const group = store.addGroup({
        ...args,
        createdBy: "agent",
      });
      store.emitAgentActivity("group:added", `Agent created group "${group.title}"`, { groupId: group.id });
      return {
        content: [{ type: "text", text: JSON.stringify(group, null, 2) }],
      };
    },
  );

  server.tool(
    "update_group",
    "Update a group's title, shared context description, color, collapsed state, bounds, or member nodes (addNodeIds / removeNodeIds / fitToMembers).",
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
      const updated = store.updateGroup(groupId, patch);
      if (!updated) {
        return { isError: true, content: [{ type: "text", text: `Group not found: ${groupId}` }] };
      }
      store.emitAgentActivity("group:updated", `Agent updated group "${updated.title}"`, { groupId: updated.id });
      return {
        content: [{ type: "text", text: JSON.stringify(updated, null, 2) }],
      };
    },
  );

  server.tool(
    "delete_group",
    "Ungroup a bounding-box group (keeps member items by default, or deletes them when deleteMembers=true).",
    {
      groupId: z.string().min(1),
      deleteMembers: z.boolean().optional().default(false),
    },
    async ({ groupId, deleteMembers }) => {
      const existing = store.getGroup(groupId);
      if (!existing) {
        return { isError: true, content: [{ type: "text", text: `Group not found: ${groupId}` }] };
      }
      const memberIds = deleteMembers ? store.getNodesInGroup(groupId).map((n) => n.id) : [];
      store.deleteGroup(groupId, { deleteMembers });
      for (const id of memberIds) snapshotCache.invalidateNode(id);
      store.emitAgentActivity(
        "group:deleted",
        `Agent ${deleteMembers ? "deleted" : "ungrouped"} "${existing.title}"`,
      );
      return {
        content: [{ type: "text", text: JSON.stringify({ deleted: true, groupId, deleteMembers }) }],
      };
    },
  );

  server.tool(
    "inspect_group",
    "Inspect a group in detail: returns its shared context, every member node's metadata and comment pins, and optional pin-annotated visuals (up to 4 visual members).",
    {
      groupId: z.string().min(1),
      includeVisuals: z.boolean().optional().default(true),
      includePins: z.boolean().optional().default(true),
    },
    async ({ groupId, includeVisuals, includePins }) => {
      const group = store.getGroup(groupId);
      if (!group) {
        return { isError: true, content: [{ type: "text", text: `Group not found: ${groupId}` }] };
      }
      const members = store.getNodesInGroup(groupId);
      store.emitAgentActivity("group:inspected", `Agent inspected group "${group.title}"`, { groupId: group.id });

      const lines: string[] = [];
      lines.push(`Group: ${group.title} (id: ${group.id}, ${members.length} members, ${group.collapsed ? "collapsed" : "expanded"})`);
      lines.push(`Bounds: (${Math.round(group.x)}, ${Math.round(group.y)}), Size: ${Math.round(group.width)}x${Math.round(group.height)}, Color: ${group.color}`);
      if (group.description.trim()) {
        lines.push(`Shared Group Context: ${group.description.trim()}`);
      }
      lines.push("");
      if (members.length === 0) {
        lines.push("Members: none");
      } else {
        for (const member of members) {
          lines.push(formatNodeDetails(store, member, store.getThreadsForNode(member.id)));
          lines.push("");
        }
      }

      const content: Array<
        { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
      > = [{ type: "text", text: lines.join("\n").trim() }];

      if (includeVisuals) {
        let attached = 0;
        for (const member of members) {
          if (attached >= 4) break;
          if (member.type !== "image" && member.type !== "video" && member.type !== "web-preview") continue;
          try {
            const visual = await renderVisualForNode(member, includePins);
            if (visual) {
              content.push({
                type: "text",
                text: `Visual for group member "${member.title}" (id: ${member.id}):`,
              });
              content.push({
                type: "image",
                data: visual.data,
                mimeType: visual.mimeType,
              });
              attached++;
            }
          } catch {
            // Skip unavailable screenshot
          }
        }
      }

      return { content };
    },
  );

  return server;
}
