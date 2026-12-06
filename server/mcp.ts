import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CanvasNode, CommentThread } from "../shared/types.js";
import { httpUrlSchema, viewportPresetSchema } from "../shared/schemas.js";
import type { CanvasStore } from "./store.js";
import { renderAnnotatedBuffer, renderAnnotatedImage } from "./annotator.js";
import { captureWebPreviewScreenshot } from "./screenshot.js";

function formatNodeDetails(store: CanvasStore, node: CanvasNode, threads: CommentThread[]): string {
  const lines: string[] = [];
  lines.push(`Node: ${node.title} (${node.type}, id: ${node.id})`);
  lines.push(`Position: (${Math.round(node.x)}, ${Math.round(node.y)}), Size: ${Math.round(node.width)}x${Math.round(node.height)}`);
  lines.push(`Created by: ${node.createdBy}`);
  if (node.description.trim()) {
    lines.push(`Overall intent / note: ${node.description.trim()}`);
  }
  if (node.type === "image") {
    lines.push(`Image path: ${store.getAssetDiskPath(node)}`);
    lines.push(`Natural size: ${node.naturalWidth}x${node.naturalHeight}px (${node.mimeType})`);
    lines.push(`Canvas asset URL (usable in HTML prototypes): ${node.assetUrl}`);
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
      if (node.type === "image") {
        const pxX = Math.round(thread.anchor.nx * node.naturalWidth);
        const pxY = Math.round(thread.anchor.ny * node.naturalHeight);
        coord += ` / pixel (${pxX}, ${pxY})`;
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
  options?: { getBaseUrl?: () => string },
): McpServer {
  const getBaseUrl = options?.getBaseUrl ?? (() => `http://127.0.0.1:${process.env.CANVAS_PORT || 4310}`);
  const server = new McpServer({
    name: "design-canvas",
    version: "0.2.0",
  });

  server.tool(
    "get_canvas",
    "Read the entire design canvas: board name, all images and notes with their descriptions and file paths, and all pinned comment threads with coordinates.",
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
                nodeCount: doc.nodes.length,
                threadCount: doc.threads.length,
                nodes: doc.nodes.map((n) => ({
                  id: n.id,
                  type: n.type,
                  title: n.title,
                  description: n.description,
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
                    : n.type === "note"
                      ? { content: n.content, color: n.color }
                      : {
                          sourceKind: n.source.kind,
                          url: n.source.kind === "url" ? n.source.url : `/previews/${n.id}`,
                          viewportPreset: n.viewportPreset,
                          viewportWidth: n.viewportWidth,
                          viewportHeight: n.viewportHeight,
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
    "Inspect a specific canvas node in detail. For image nodes, returns the image with numbered comment pins (#1, #2, ...) composited directly onto the visual spots so you can see exactly what each comment refers to.",
    {
      nodeId: z.string().min(1).describe("The ID of the node to inspect"),
      includePins: z
        .boolean()
        .optional()
        .default(true)
        .describe("Whether to overlay numbered comment pin badges onto the returned image (default: true)"),
    },
    async ({ nodeId, includePins }) => {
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

      if (node.type === "web-preview") {
        const targetUrl =
          node.source.kind === "url"
            ? node.source.url
            : `${getBaseUrl()}/previews/${encodeURIComponent(node.id)}?rev=${node.revision}`;
        try {
          const shot = await captureWebPreviewScreenshot({
            targetUrl,
            width: node.viewportWidth,
            height: node.viewportHeight,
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
    "Drop a new numbered comment pin on a specific spot of an image/node (using normalized nx, ny in 0..1) or on the freeform canvas (using x, y). Appears live in the user's browser.",
    {
      nodeId: z.string().optional().describe("Node ID to attach the pin to (provide nx & ny when set)"),
      nx: z.number().min(0).max(1).optional().describe("Normalized horizontal position 0..1 on the node"),
      ny: z.number().min(0).max(1).optional().describe("Normalized vertical position 0..1 on the node"),
      x: z.number().optional().describe("Canvas world X coordinate (when not attached to a node)"),
      y: z.number().optional().describe("Canvas world Y coordinate (when not attached to a node)"),
      body: z.string().min(1).describe("The comment text"),
      authorName: z.string().optional().default("Design Agent"),
    },
    async ({ nodeId, nx, ny, x, y, body, authorName }) => {
      try {
        const anchor = nodeId
          ? { kind: "node-point" as const, nodeId, nx: nx ?? 0.5, ny: ny ?? 0.5 }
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

  return server;
}
