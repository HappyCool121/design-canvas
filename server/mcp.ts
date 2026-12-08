import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CanvasGroup, CanvasNode, CommentThread, EntityChange } from "../shared/types.js";
import {
  focusColorSchema,
  focusRestrictionModeSchema,
  groupColorSchema,
  historyEntityKindSchema,
  httpUrlSchema,
  imageCropSchema,
  viewportPresetSchema,
} from "../shared/schemas.js";
import { getCroppedPixelRect, normalizeImageCrop } from "../shared/crop.js";
import type { CanvasStore } from "./store.js";
import type { BoardManager } from "./board-manager.js";
import { renderAnnotatedBuffer, renderAnnotatedImage } from "./annotator.js";
import { SnapshotCache } from "./snapshot-cache.js";
import { formatVideoTimestamp } from "./video-meta.js";
import {
  SandboxError,
  normalizeAgentActor,
  resolveEffectiveFocusSession,
  type ActorContext,
} from "./sandbox.js";

function buildPreviewUrl(
  node: Extract<CanvasNode, { type: "web-preview" }>,
  store: CanvasStore,
): string {
  if (node.source.kind === "url") return node.source.url;
  return `/previews/${encodeURIComponent(node.id)}?board=${encodeURIComponent(store.boardId)}&rev=${node.revision}`;
}

function mcpError(err: unknown) {
  if (err instanceof SandboxError) {
    return {
      isError: true,
      content: [{ type: "text" as const, text: `[${err.code}] ${err.message}` }],
    };
  }
  return {
    isError: true,
    content: [{ type: "text" as const, text: err instanceof Error ? err.message : "Operation failed" }],
  };
}

function formatNodeDetails(store: CanvasStore, node: CanvasNode, threads: CommentThread[]): string {
  const lines: string[] = [];
  const memberSessions = store.getFocusSessionsForNode(node.id);
  const focusBadge =
    memberSessions.length > 0
      ? ` [🎯 FOCUSED IN: ${memberSessions.map((s) => `${s.name}${s.exclusiveWriteLock ? " 🔒" : ""}`).join(", ")}]`
      : "";
  lines.push(`Node: ${node.title} (${node.type}, id: ${node.id})${focusBadge}`);
  lines.push(
    `Position: (${Math.round(node.x)}, ${Math.round(node.y)}), Size: ${Math.round(node.width)}x${Math.round(node.height)}`,
  );
  lines.push(`Created by: ${node.createdByName || node.createdBy}`);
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
    const activeCrop = normalizeImageCrop(node.crop);
    if (activeCrop) {
      const rect = getCroppedPixelRect(node.naturalWidth, node.naturalHeight, activeCrop);
      lines.push(
        `Cropped size: ${rect.width}x${rect.height}px (cropped from ${node.naturalWidth}x${node.naturalHeight}px at left=${rect.left}, top=${rect.top}; ${node.mimeType})`,
      );
    } else {
      lines.push(`Natural size: ${node.naturalWidth}x${node.naturalHeight}px (${node.mimeType})`);
    }
    lines.push(`Canvas asset URL (usable in HTML prototypes): ${node.assetUrl}`);
  } else if (node.type === "video") {
    lines.push(`Video path: ${store.getAssetDiskPath(node)}`);
    const durationPart =
      node.duration > 0 ? `, duration ${formatVideoTimestamp(node.duration)} (${node.duration}s)` : "";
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
          : `Inline HTML prototype (${buildPreviewUrl(node, store)}, rev ${node.revision})`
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
        const eff = getCroppedPixelRect(node.naturalWidth, node.naturalHeight, node.crop);
        const pxX = Math.round(thread.anchor.nx * eff.width);
        const pxY = Math.round(thread.anchor.ny * eff.height);
        coord += ` / pixel (${pxX}, ${pxY})`;
      } else if (node.type === "video") {
        const pxX = Math.round(thread.anchor.nx * node.naturalWidth);
        const pxY = Math.round(thread.anchor.ny * node.naturalHeight);
        coord += ` / pixel (${pxX}, ${pxY})`;
        if (thread.anchor.timestamp !== undefined) {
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

function formatChangesMarkdown(changes: EntityChange[]): string {
  if (changes.length === 0) return "_No field-level changes._";
  const lines: string[] = [];
  for (const ch of changes) {
    lines.push(`### [${ch.operation.toUpperCase()}] ${ch.entityKind} "${ch.entityTitle}" (id: \`${ch.entityId}\`)`);
    for (const f of ch.fields) {
      lines.push(`- **${f.field}**: ${f.summary}`);
      if (f.diffText) {
        lines.push("```diff");
        lines.push(f.diffText);
        lines.push("```");
      }
    }
  }
  return lines.join("\n");
}

export function createCanvasMcpServer(
  defaultStore: CanvasStore,
  options?: {
    getBaseUrl?: () => string;
    snapshotCache?: SnapshotCache;
    actor?: ActorContext;
    boardManager?: BoardManager;
    isBoardHardBound?: boolean;
    issuePreviewCapability?: (boardId: string, nodeId: string) => string;
  },
): McpServer {
  const getBaseUrl = options?.getBaseUrl ?? (() => `http://127.0.0.1:${process.env.CANVAS_PORT || 4310}`);
  const issuePreviewCapability = options?.issuePreviewCapability;
  const buildInternalBakeUrl = (
    node: Extract<CanvasNode, { type: "web-preview" }>,
    targetStore: CanvasStore,
  ): string => {
    if (node.source.kind === "url") return node.source.url;
    const base = `${getBaseUrl()}${buildPreviewUrl(node, targetStore)}`;
    if (!issuePreviewCapability) return base;
    const cap = issuePreviewCapability(targetStore.boardId, node.id);
    return `${base}&cap=${encodeURIComponent(cap)}`;
  };
  const defaultSnapshotCache = options?.snapshotCache ?? new SnapshotCache(defaultStore.dataDir);
  const boardManager = options?.boardManager;
  const isBoardHardBound = Boolean(options?.isBoardHardBound);
  const baseActor: ActorContext = options?.actor ?? {
    role: "agent",
    agentName: "Design Agent",
    isHardBound: false,
  };

  const boardIdField = z
    .string()
    .optional()
    .describe("Optional target board ID or name (from list_boards); defaults to active workspace board");

  const expectedVersionField = z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      "Optional optimistic concurrency guard: rejects with VERSION_CONFLICT if the board version moved past this number",
    );

  function resolveCallBoard(
    boardId?: string,
    options?: { forMutation?: boolean },
  ): { store: CanvasStore; snapshotCache: SnapshotCache } {
    const trimmed = boardId?.trim();
    let resolved: { store: CanvasStore; snapshotCache: SnapshotCache };
    if (!trimmed || !boardManager) {
      resolved = { store: defaultStore, snapshotCache: defaultSnapshotCache };
    } else if (isBoardHardBound) {
      if (trimmed === defaultStore.boardId) {
        resolved = { store: defaultStore, snapshotCache: defaultSnapshotCache };
      } else {
        const found = boardManager.findBoard(trimmed);
        if (!found || found.id !== defaultStore.boardId) {
          throw new SandboxError(
            `This MCP connection is bound to board "${defaultStore.boardId}" and cannot access board "${trimmed}".`,
            403,
            "SANDBOX_ESCAPE_DENIED",
          );
        }
        resolved = { store: defaultStore, snapshotCache: defaultSnapshotCache };
      }
    } else {
      const found = boardManager.findBoard(trimmed);
      if (!found) {
        throw new Error(`Board "${trimmed}" not found`);
      }
      resolved = { store: found.store, snapshotCache: found.snapshotCache };
    }
    if (options?.forMutation && boardManager) {
      boardManager.assertBackingFileClean(resolved.store.boardId);
    }
    return resolved;
  }

  const server = new McpServer({
    name: "design-canvas",
    version: "0.6.0",
  });

  if (boardManager) {
    server.tool(
      "list_boards",
      "List all Design Canvas boards available in the current Orca workspace and globally, showing which board is currently active. Pass any board's id as `boardId` in subsequent tools to target it reliably.",
      {},
      async () => {
        try {
          const allBoards = boardManager.listBoards();
          const boards = isBoardHardBound
            ? allBoards.filter((b) => b.id === defaultStore.boardId)
            : allBoards;
          const activeBoardId = isBoardHardBound ? defaultStore.boardId : boardManager.getActiveBoardId();
          const ws = boardManager.getActiveWorkspace();
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    activeBoardId,
                    activeWorkspaceId: ws.workspaceId,
                    currentRequestBoardId: defaultStore.boardId,
                    isBoardHardBound,
                    ...(isBoardHardBound ? { boundBoardId: defaultStore.boardId } : {}),
                    boards,
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        } catch (err) {
          return mcpError(err);
        }
      },
    );
  }

  function resolveCallActor(args?: { focusSession?: string; agentName?: string }): ActorContext {
    return normalizeAgentActor(baseActor, args);
  }

  function emitScopedActivity(
    targetStore: CanvasStore,
    action: string,
    detail: string,
    actor: ActorContext,
    extra?: { nodeId?: string; groupId?: string; threadId?: string; version?: number },
  ): void {
    let focusSessionId: string | undefined;
    let focusSessionName: string | undefined;
    try {
      const s = resolveEffectiveFocusSession(targetStore.getCanvas(), actor);
      if (s) {
        focusSessionId = s.id;
        focusSessionName = s.name;
      }
    } catch {
      // Ignore lookup errors for activity log
    }
    const label = actor.agentName || "Agent";
    const prefix = focusSessionName ? `${label} [${focusSessionName}]` : label;
    targetStore.emitAgentActivity(action, `${prefix}: ${detail}`, {
      ...extra,
      agentName: label,
      actorId: actor.principalId,
      focusSessionId,
      focusSessionName,
    });
  }

  async function renderVisualForNode(
    targetStore: CanvasStore,
    targetSnapshotCache: SnapshotCache,
    node: CanvasNode,
    includePins: boolean,
    actor: ActorContext,
    timestampSec?: number,
  ): Promise<{ data: string; mimeType: string; annotated: boolean } | null> {
    const threads = targetStore.getThreadsForNode(node.id, actor);
    if (node.type === "image") {
      const safeName = path.basename(node.assetUrl.split("?")[0]);
      const rendered = await renderAnnotatedImage({
        rawBuffer: targetStore.readContainedAssetBuffer(safeName).buffer,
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
        frameBuffer = await targetStore.extractContainedVideoFrame(node, timestampSec);
      }
      if (!frameBuffer) {
        if (node.posterUrl) {
          try {
            const safePoster = path.basename(node.posterUrl.split("?")[0]);
            frameBuffer = targetStore.readContainedAssetBuffer(safePoster).buffer;
          } catch {
            frameBuffer = null;
          }
        }
        if (!frameBuffer) {
          frameBuffer = await targetStore.extractContainedVideoFrame(node, 0);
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
      const targetUrl = buildInternalBakeUrl(node, targetStore);
      const shot = await targetSnapshotCache.getOrBakeSnapshot({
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
    "Read the design canvas: named focus sessions, sandbox rules, groups (with shared context), images/videos/notes/web previews, and pinned comment threads. If bound to an isolated focus session, returns only items in that session.",
    {
      boardId: boardIdField,
      focusSession: z.string().optional().describe("Optional focus session ID or name to operate under"),
      agentName: z.string().optional().describe("Optional display name for this agent"),
    },
    async ({ boardId, focusSession, agentName }) => {
      try {
        const { store } = resolveCallBoard(boardId);
        const actor = resolveCallActor({ focusSession, agentName });
        const doc = store.getCanvas(actor);
        let markdown = store.buildAgentMarkdownContext(actor, focusSession);
        for (const n of doc.nodes) {
          if (n.type === "web-preview" && n.source.kind === "html") {
            const bareToken = `\`/previews/${n.id}\``;
            const canonicalToken = `\`${buildPreviewUrl(n, store)}\``;
            if (markdown.includes(bareToken)) {
              markdown = markdown.split(bareToken).join(canonicalToken);
            }
          }
        }
        emitScopedActivity(store, "canvas:read", "read the canvas overview", actor);
        return {
          content: [
            {
              type: "text",
              text: `${markdown}\n\n---\nJSON Summary:\n${JSON.stringify(
                {
                  id: doc.id,
                  boardId: store.boardId,
                  name: doc.name,
                  currentVersion: doc.currentVersion,
                  activeFocusSessionId: doc.activeFocusSessionId,
                  focus: doc.focus,
                  focusSessions: doc.focusSessions,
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
                      ? (() => {
                          const activeCrop = normalizeImageCrop(n.crop);
                          const croppedRect = activeCrop
                            ? getCroppedPixelRect(n.naturalWidth, n.naturalHeight, activeCrop)
                            : null;
                          return {
                            diskPath: store.getAssetDiskPath(n),
                            assetUrl: n.assetUrl,
                            naturalWidth: n.naturalWidth,
                            naturalHeight: n.naturalHeight,
                            crop: activeCrop,
                            ...(croppedRect
                              ? { croppedWidth: croppedRect.width, croppedHeight: croppedRect.height }
                              : {}),
                          };
                        })()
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
                              url: buildPreviewUrl(n, store),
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
      } catch (err) {
        return mcpError(err);
      }
    },
  );

  server.tool(
    "inspect_node",
    "Inspect a specific canvas node in detail. For image, video, and web-preview nodes, returns a frame/screenshot with numbered comment pins (#1, #2, ...) composited directly onto the visual spots.",
    {
      nodeId: z.string().min(1).describe("The ID of the node to inspect"),
      includePins: z.boolean().optional().default(true),
      timestamp: z.number().min(0).optional().describe("Optional timestamp in seconds for video nodes"),
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ nodeId, includePins, timestamp, boardId, focusSession, agentName }) => {
      try {
        const { store, snapshotCache } = resolveCallBoard(boardId);
        const actor = resolveCallActor({ focusSession, agentName });
        const node = store.getNode(nodeId, actor);
        if (!node) {
          return {
            isError: true,
            content: [{ type: "text", text: `Node not found: ${nodeId}` }],
          };
        }

        const threads = store.getThreadsForNode(node.id, actor);
        emitScopedActivity(store, "node:inspected", `inspected "${node.title}"`, actor, { nodeId: node.id });
        const textSummary = formatNodeDetails(store, node, threads);

        if (node.type === "image") {
          const safeName = path.basename(node.assetUrl.split("?")[0]);
          const rendered = await renderAnnotatedImage({
            rawBuffer: store.readContainedAssetBuffer(safeName).buffer,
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
          const visual = await renderVisualForNode(store, snapshotCache, node, includePins, actor, timestamp);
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
          const targetUrl = buildInternalBakeUrl(node, store);
          try {
            const shot = await snapshotCache.getOrBakeSnapshot({ node, targetUrl });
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
      } catch (err) {
        return mcpError(err);
      }
    },
  );

  server.tool(
    "list_comments",
    "List comment threads on the canvas, optionally filtered by nodeId or status (open/resolved).",
    {
      nodeId: z.string().optional(),
      status: z.enum(["open", "resolved", "all"]).optional().default("all"),
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ nodeId, status, boardId, focusSession, agentName }) => {
      try {
        const { store } = resolveCallBoard(boardId);
        const actor = resolveCallActor({ focusSession, agentName });
        const doc = store.getCanvas(actor);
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
      } catch (err) {
        return mcpError(err);
      }
    },
  );

  server.tool(
    "create_comment",
    "Drop a new numbered comment pin on a node (nx, ny in 0..1) or on the freeform canvas (x, y). Respects focus-session sandboxing and exclusive write-locks.",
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
        const { store } = resolveCallBoard(boardId, { forMutation: true });
        const actor = resolveCallActor({ focusSession, agentName: authorName });
        const anchor = nodeId
          ? {
              kind: "node-point" as const,
              nodeId,
              nx: nx ?? 0.5,
              ny: ny ?? 0.5,
              ...(timestamp !== undefined ? { timestamp } : {}),
            }
          : { kind: "canvas-point" as const, x: x ?? 160, y: y ?? 160 };
        const thread = store.createThread(
          {
            anchor,
            body,
            author: "agent",
            authorName: actor.agentName,
          },
          actor,
        );
        emitScopedActivity(store, "thread:created", `dropped pin #${thread.pinNumber}`, actor, {
          threadId: thread.id,
          nodeId,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(thread, null, 2) }],
        };
      } catch (err) {
        return mcpError(err);
      }
    },
  );

  server.tool(
    "reply_to_comment",
    "Reply to an existing comment thread on the canvas.",
    {
      threadId: z.string().min(1),
      body: z.string().min(1),
      authorName: z.string().optional(),
      boardId: boardIdField,
      focusSession: z.string().optional(),
    },
    async ({ threadId, body, authorName, boardId, focusSession }) => {
      try {
        const { store } = resolveCallBoard(boardId, { forMutation: true });
        const actor = resolveCallActor({ focusSession, agentName: authorName });
        const updated = store.replyToThread(
          threadId,
          { body, author: "agent", authorName: actor.agentName },
          actor,
        );
        if (!updated) {
          return {
            isError: true,
            content: [{ type: "text", text: `Thread not found: ${threadId}` }],
          };
        }
        emitScopedActivity(store, "thread:replied", `replied to pin #${updated.pinNumber}`, actor, {
          threadId: updated.id,
          nodeId: updated.anchor.kind === "node-point" ? updated.anchor.nodeId : undefined,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(updated, null, 2) }],
        };
      } catch (err) {
        return mcpError(err);
      }
    },
  );

  server.tool(
    "set_comment_status",
    "Mark a comment thread as resolved or reopen it.",
    {
      threadId: z.string().min(1),
      status: z.enum(["open", "resolved"]),
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ threadId, status, boardId, focusSession, agentName }) => {
      try {
        const { store } = resolveCallBoard(boardId, { forMutation: true });
        const actor = resolveCallActor({ focusSession, agentName });
        const updated = store.updateThread(threadId, { status }, actor);
        if (!updated) {
          return {
            isError: true,
            content: [{ type: "text", text: `Thread not found: ${threadId}` }],
          };
        }
        emitScopedActivity(store, "thread:status", `marked pin #${updated.pinNumber} as ${status}`, actor, {
          threadId: updated.id,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(updated, null, 2) }],
        };
      } catch (err) {
        return mcpError(err);
      }
    },
  );

  server.tool(
    "add_note",
    "Add a sticky note / design brief card onto the canvas. When sandboxed in a focus session with allowCreate enabled, automatically joins that focus session.",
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
        const { store } = resolveCallBoard(boardId, { forMutation: true });
        const actor = resolveCallActor({ focusSession, agentName });
        const node = store.addNoteNode(
          { ...args, createdBy: "agent", createdByName: actor.agentName },
          actor,
        );
        emitScopedActivity(store, "node:added", `added note "${node.title}"`, actor, { nodeId: node.id });
        return {
          content: [{ type: "text", text: JSON.stringify(node, null, 2) }],
        };
      } catch (err) {
        return mcpError(err);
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
        const { store } = resolveCallBoard(boardId, { forMutation: true });
        const actor = resolveCallActor({ focusSession, agentName });
        const node = await store.addImageNodeFromPath(
          { ...args, createdBy: "agent", createdByName: actor.agentName },
          actor,
        );
        emitScopedActivity(store, "node:added", `placed image "${node.title}"`, actor, { nodeId: node.id });
        return {
          content: [{ type: "text", text: JSON.stringify(node, null, 2) }],
        };
      } catch (err) {
        return mcpError(err);
      }
    },
  );

  server.tool(
    "add_video_from_path",
    "Place a local video file (MP4, WebM, MOV, etc.) onto the canvas.",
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
        const { store } = resolveCallBoard(boardId, { forMutation: true });
        const actor = resolveCallActor({ focusSession, agentName });
        const node = await store.addVideoNodeFromPath(
          { ...args, createdBy: "agent", createdByName: actor.agentName },
          actor,
        );
        emitScopedActivity(store, "node:added", `placed video "${node.title}"`, actor, { nodeId: node.id });
        return {
          content: [{ type: "text", text: JSON.stringify(node, null, 2) }],
        };
      } catch (err) {
        return mcpError(err);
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
          return {
            isError: true,
            content: [{ type: "text", text: "Provide either 'url' or 'html' to create a web preview." }],
          };
        }
        const { store } = resolveCallBoard(boardId, { forMutation: true });
        const actor = resolveCallActor({ focusSession, agentName });
        const source = url
          ? ({ kind: "url", url } as const)
          : ({ kind: "html", html: html!, ...(css ? { css } : {}) } as const);

        const node = store.addWebPreviewNode(
          { source, ...rest, createdBy: "agent", createdByName: actor.agentName },
          actor,
        );
        emitScopedActivity(store, "node:added", `added web preview "${node.title}"`, actor, { nodeId: node.id });
        return {
          content: [{ type: "text", text: JSON.stringify(node, null, 2) }],
        };
      } catch (err) {
        return mcpError(err);
      }
    },
  );

  server.tool(
    "update_web_preview",
    "Update an existing website preview's URL, HTML/CSS source, viewport preset/dimensions, title, or description. Supports optional expectedVersion for multi-agent concurrency safety.",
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
        const { store, snapshotCache } = resolveCallBoard(boardId, { forMutation: true });
        const actor = resolveCallActor({ focusSession, agentName });
        const existing = store.getNode(nodeId, actor);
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

        const updated = store.updateNode(
          nodeId,
          {
            ...rest,
            ...(nextSource ? { source: nextSource } : {}),
            ...(expectedVersion !== undefined ? { expectedVersion } : {}),
            bumpRevision: reload || Boolean(nextSource),
          },
          actor,
        );
        if (!updated) {
          return {
            isError: true,
            content: [{ type: "text", text: `Failed to update web preview: ${nodeId}` }],
          };
        }
        snapshotCache.invalidateNode(updated.id);
        emitScopedActivity(store, "node:updated", `updated preview "${updated.title}"`, actor, {
          nodeId: updated.id,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(updated, null, 2) }],
        };
      } catch (err) {
        return mcpError(err);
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
        const { store, snapshotCache } = resolveCallBoard(boardId, { forMutation: true });
        const actor = resolveCallActor({ focusSession, agentName });
        const existing = store.getNode(nodeId, actor);
        if (!existing || existing.type !== "web-preview" || existing.source.kind !== "html") {
          return {
            isError: true,
            content: [{ type: "text", text: `Inline HTML web preview node not found: ${nodeId}` }],
          };
        }

        // Check expectedVersion BEFORE snippet matching so stale agents receive VERSION_CONFLICT
        if (expectedVersion !== undefined) {
          const liveDoc = store.getCanvas();
          if (liveDoc.currentVersion !== expectedVersion) {
            let diffHint = "";
            try {
              const cmp = store.compareVersions(expectedVersion, liveDoc.currentVersion, actor);
              const actors = cmp.actors.length > 0 ? ` by ${cmp.actors.join(", ")}` : "";
              diffHint = ` Intervening changes${actors}: ${cmp.summary}. Call get_canvas or compare_versions(${expectedVersion}, ${liveDoc.currentVersion}) before retrying.`;
            } catch {
              diffHint = " Call get_canvas to refresh before retrying.";
            }
            throw new SandboxError(
              `Version conflict: expected canvas v${expectedVersion}, but current board "${liveDoc.name}" is at v${liveDoc.currentVersion}.${diffHint}`,
              409,
              "VERSION_CONFLICT",
            );
          }
        }

        const currentText = target === "css" ? (existing.source.css ?? "") : existing.source.html;
        if (!currentText.includes(find)) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Target snippet not found in ${target} of "${existing.title}" (${nodeId}). Call inspect_node to check current source.`,
              },
            ],
          };
        }
        const nextText = replaceAll
          ? currentText.split(find).join(replace)
          : currentText.replace(find, () => replace);
        const nextSource =
          target === "css"
            ? { kind: "html" as const, html: existing.source.html, css: nextText }
            : {
                kind: "html" as const,
                html: nextText,
                ...(existing.source.css !== undefined ? { css: existing.source.css } : {}),
              };

        const updated = store.updateNode(
          nodeId,
          {
            source: nextSource,
            bumpRevision: true,
            ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          },
          actor,
        );
        if (!updated) {
          return { isError: true, content: [{ type: "text", text: `Failed to patch preview: ${nodeId}` }] };
        }
        snapshotCache.invalidateNode(updated.id);
        emitScopedActivity(store, "node:updated", `patched ${target.toUpperCase()} on "${updated.title}"`, actor, {
          nodeId: updated.id,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(updated, null, 2) }],
        };
      } catch (err) {
        return mcpError(err);
      }
    },
  );

  server.tool(
    "update_node",
    "Update an existing node's title, description, content (for notes), color, groupId, crop (for images: normalized {x,y,width,height} or null to reset), position, or size. Supports optional expectedVersion for multi-agent concurrency safety.",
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
        const { store } = resolveCallBoard(boardId, { forMutation: true });
        const actor = resolveCallActor({ focusSession, agentName });
        const updated = store.updateNode(nodeId, patch, actor);
        if (!updated) {
          return {
            isError: true,
            content: [{ type: "text", text: `Node not found: ${nodeId}` }],
          };
        }
        emitScopedActivity(store, "node:updated", `updated "${updated.title}"`, actor, { nodeId: updated.id });
        return {
          content: [{ type: "text", text: JSON.stringify(updated, null, 2) }],
        };
      } catch (err) {
        return mcpError(err);
      }
    },
  );

  server.tool(
    "delete_node",
    "Delete a node from the canvas (recoverable via Version History). Respects focus-session sandboxing and exclusive write-locks.",
    {
      nodeId: z.string().min(1),
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ nodeId, boardId, focusSession, agentName }) => {
      try {
        const { store, snapshotCache } = resolveCallBoard(boardId, { forMutation: true });
        const actor = resolveCallActor({ focusSession, agentName });
        const existing = store.getNode(nodeId, actor);
        if (!existing) {
          return { isError: true, content: [{ type: "text", text: `Node not found: ${nodeId}` }] };
        }
        const ok = store.deleteNode(nodeId, actor);
        if (!ok) {
          return { isError: true, content: [{ type: "text", text: `Node not found: ${nodeId}` }] };
        }
        snapshotCache.invalidateNode(nodeId);
        emitScopedActivity(store, "node:deleted", `deleted "${existing.title}"`, actor, { nodeId });
        return {
          content: [{ type: "text", text: JSON.stringify({ deleted: true, nodeId, title: existing.title }) }],
        };
      } catch (err) {
        return mcpError(err);
      }
    },
  );

  // ==================== Named Focus Session Tools ====================

  server.tool(
    "list_focus_sessions",
    "List all named Focus Sessions on the canvas, including their item counts, sandbox restriction modes (unrestricted / write-scoped / isolated), exclusive write-locks, and assigned agents.",
    {
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ boardId, focusSession, agentName }) => {
      try {
        const { store } = resolveCallBoard(boardId);
        const actor = resolveCallActor({ focusSession, agentName });
        const result = store.listFocusSessions(actor);
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return mcpError(err);
      }
    },
  );

  server.tool(
    "get_focus",
    "Read the elements inside a named Focus Session (defaults to your bound session or the board's active session), including groups with shared context, sandbox rules, focus cue note, open comment pins, and optional pin-annotated visuals.",
    {
      focusSession: z
        .string()
        .optional()
        .describe("Focus session ID or name (optional; defaults to your bound session or active focus session)"),
      includeVisuals: z.boolean().optional().default(true),
      includePins: z.boolean().optional().default(true),
      boardId: boardIdField,
      agentName: z.string().optional(),
    },
    async ({ focusSession, includeVisuals, includePins, boardId, agentName }) => {
      try {
        const { store, snapshotCache } = resolveCallBoard(boardId);
        const actor = resolveCallActor({ focusSession, agentName });
        const session = store.getFocusSession(focusSession, actor);
        if (!session) {
          return {
            isError: true,
            content: [{ type: "text", text: `Focus session not found: ${focusSession ?? "(active)"}` }],
          };
        }

        const doc = store.getCanvas(actor);
        const focusedGroups = session.groupIds
          .map((id) => doc.groups.find((g) => g.id === id))
          .filter((g): g is CanvasGroup => Boolean(g));
        const directNodes = session.nodeIds
          .map((id) => doc.nodes.find((n) => n.id === id))
          .filter((n): n is CanvasNode => Boolean(n));

        if (focusedGroups.length === 0 && directNodes.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: `Focus session "${session.name}" (id: ${session.id}, board: "${doc.name}" / ${store.boardId}, v${doc.currentVersion}, sandbox: ${session.restrictionMode}${
                  session.exclusiveWriteLock ? ", exclusively write-locked" : ""
                }${session.note.trim() ? `, cue: ${session.note.trim()}` : ""}) currently has no highlighted items. Use list_focus_sessions or get_canvas to inspect other sessions/items.`,
              },
            ],
          };
        }

        emitScopedActivity(
          store,
          "focus:read",
          `read focus "${session.name}" (${focusedGroups.length + directNodes.length} targets)`,
          actor,
        );

        const lines: string[] = [];
        lines.push(`# 🎯 Focus Session: ${session.name} (id: ${session.id}, board: "${doc.name}" / \`${store.boardId}\`, v${doc.currentVersion})`);
        lines.push(
          `**Sandbox Policy:** \`${session.restrictionMode}\` | **Allow Create:** ${session.allowCreate ? "yes" : "no"} | **Exclusive Write-Lock:** ${session.exclusiveWriteLock ? "LOCKED 🔒" : "no"}${
            session.assignedAgent ? ` | **Assigned Agent:** ${session.assignedAgent}` : ""
          }`,
        );
        if (session.note.trim()) {
          lines.push(`**Focus Cue:** ${session.note.trim()}`);
        }
        lines.push("");

        const visualCandidates: CanvasNode[] = [];
        const seenNodeIds = new Set<string>();

        for (const group of focusedGroups) {
          const members = doc.nodes.filter((n) => n.groupId === group.id);
          lines.push(
            `## [FOCUSED GROUP] ${group.title} (id: ${group.id}, ${members.length} members, ${group.collapsed ? "collapsed" : "expanded"})`,
          );
          if (group.description.trim()) {
            lines.push(`**Shared Group Context:** ${group.description.trim()}`);
          }
          lines.push("");
          for (const member of members) {
            seenNodeIds.add(member.id);
            visualCandidates.push(member);
            lines.push(formatNodeDetails(store, member, store.getThreadsForNode(member.id, actor)));
            lines.push("");
          }
        }

        const standaloneFocused = directNodes.filter((n) => !seenNodeIds.has(n.id));
        for (const node of standaloneFocused) {
          visualCandidates.push(node);
          lines.push(formatNodeDetails(store, node, store.getThreadsForNode(node.id, actor)));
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
              const visual = await renderVisualForNode(store, snapshotCache, candidate, includePins, actor);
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
      } catch (err) {
        return mcpError(err);
      }
    },
  );

  server.tool(
    "create_focus_session",
    "Create a new named Focus Session on the canvas for organizing a workstream or scoping an agent.",
    {
      name: z.string().min(1).max(80).describe("Unique human-friendly name, e.g. 'Hero Redesign' or 'Auth Flow'"),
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
        const { store } = resolveCallBoard(boardId, { forMutation: true });
        const actor = resolveCallActor({ agentName });
        const created = store.createFocusSession(input, actor);
        emitScopedActivity(store, "focus:created", `created focus session "${created.name}"`, actor);
        return {
          content: [{ type: "text", text: JSON.stringify(created, null, 2) }],
        };
      } catch (err) {
        return mcpError(err);
      }
    },
  );

  server.tool(
    "set_focus",
    "Update highlighted nodes, groups, or cue note on a named Focus Session (or the active/bound session).",
    {
      focusSession: z.string().optional().describe("Focus session ID or name (defaults to bound or active session)"),
      nodeIds: z.array(z.string().min(1)).optional(),
      groupIds: z.array(z.string().min(1)).optional(),
      note: z.string().max(1000).optional(),
      boardId: boardIdField,
      agentName: z.string().optional(),
    },
    async ({ focusSession, nodeIds, groupIds, note, boardId, agentName }) => {
      try {
        const { store } = resolveCallBoard(boardId, { forMutation: true });
        const actor = resolveCallActor({ focusSession, agentName });
        const updated = store.setFocus({ sessionRef: focusSession, nodeIds, groupIds, note }, actor);
        const count = updated.nodeIds.length + updated.groupIds.length;
        emitScopedActivity(
          store,
          "focus:updated",
          count > 0 ? `focused ${count} item${count === 1 ? "" : "s"}` : "cleared focus",
          actor,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(updated, null, 2) }],
        };
      } catch (err) {
        return mcpError(err);
      }
    },
  );

  server.tool(
    "claim_focus_session",
    "Claim an existing named Focus Session by setting its assignedAgent label so humans and peer agents see who is working in it.",
    {
      focusSession: z.string().min(1).describe("Focus session ID or name to claim"),
      agentName: z.string().min(1).describe("Agent name claiming this session (e.g. 'claude-hero')"),
      boardId: boardIdField,
    },
    async ({ focusSession, agentName, boardId }) => {
      try {
        const { store } = resolveCallBoard(boardId, { forMutation: true });
        const actor = resolveCallActor({ focusSession, agentName });
        const updated = store.updateFocusSession(focusSession, { assignedAgent: agentName }, actor);
        if (!updated) {
          return { isError: true, content: [{ type: "text", text: `Focus session not found: ${focusSession}` }] };
        }
        emitScopedActivity(store, "focus:claimed", `claimed focus session "${updated.name}"`, actor);
        return {
          content: [{ type: "text", text: JSON.stringify(updated, null, 2) }],
        };
      } catch (err) {
        return mcpError(err);
      }
    },
  );

  server.tool(
    "delete_focus_session",
    "Delete a named Focus Session (blocked for hard-bound sandboxed agents or exclusively locked sessions).",
    {
      focusSession: z.string().min(1),
      boardId: boardIdField,
      agentName: z.string().optional(),
    },
    async ({ focusSession, boardId, agentName }) => {
      try {
        const { store } = resolveCallBoard(boardId, { forMutation: true });
        const actor = resolveCallActor({ agentName });
        const ok = store.deleteFocusSession(focusSession, actor);
        if (!ok) {
          return { isError: true, content: [{ type: "text", text: `Focus session not found: ${focusSession}` }] };
        }
        emitScopedActivity(store, "focus:deleted", `deleted focus session "${focusSession}"`, actor);
        return {
          content: [{ type: "text", text: JSON.stringify({ deleted: true, focusSession }) }],
        };
      } catch (err) {
        return mcpError(err);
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
        const { store } = resolveCallBoard(boardId, { forMutation: true });
        const actor = resolveCallActor({ focusSession, agentName });
        const group = store.addGroup(
          { ...args, createdBy: "agent", createdByName: actor.agentName },
          actor,
        );
        emitScopedActivity(store, "group:added", `created group "${group.title}"`, actor, { groupId: group.id });
        return {
          content: [{ type: "text", text: JSON.stringify(group, null, 2) }],
        };
      } catch (err) {
        return mcpError(err);
      }
    },
  );

  server.tool(
    "update_group",
    "Update a group's title, shared context description, color, collapsed state, bounds, or member nodes. Supports optional expectedVersion for multi-agent concurrency safety.",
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
        const { store } = resolveCallBoard(boardId, { forMutation: true });
        const actor = resolveCallActor({ focusSession, agentName });
        const updated = store.updateGroup(groupId, patch, actor);
        if (!updated) {
          return { isError: true, content: [{ type: "text", text: `Group not found: ${groupId}` }] };
        }
        emitScopedActivity(store, "group:updated", `updated group "${updated.title}"`, actor, { groupId: updated.id });
        return {
          content: [{ type: "text", text: JSON.stringify(updated, null, 2) }],
        };
      } catch (err) {
        return mcpError(err);
      }
    },
  );

  server.tool(
    "delete_group",
    "Ungroup a bounding-box group (keeps member items by default, or deletes them when deleteMembers=true).",
    {
      groupId: z.string().min(1),
      deleteMembers: z.boolean().optional().default(false),
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ groupId, deleteMembers, boardId, focusSession, agentName }) => {
      try {
        const { store, snapshotCache } = resolveCallBoard(boardId, { forMutation: true });
        const actor = resolveCallActor({ focusSession, agentName });
        const existing = store.getGroup(groupId, actor);
        if (!existing) {
          return { isError: true, content: [{ type: "text", text: `Group not found: ${groupId}` }] };
        }
        const memberIds = deleteMembers ? store.getNodesInGroup(groupId, actor).map((n) => n.id) : [];
        store.deleteGroup(groupId, { deleteMembers }, actor);
        for (const id of memberIds) snapshotCache.invalidateNode(id);
        emitScopedActivity(
          store,
          "group:deleted",
          `${deleteMembers ? "deleted" : "ungrouped"} "${existing.title}"`,
          actor,
        );
        return {
          content: [{ type: "text", text: JSON.stringify({ deleted: true, groupId, deleteMembers }) }],
        };
      } catch (err) {
        return mcpError(err);
      }
    },
  );

  server.tool(
    "inspect_group",
    "Inspect a group in detail: shared context, member nodes, comment pins, and optional pin-annotated visuals.",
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
        const { store, snapshotCache } = resolveCallBoard(boardId);
        const actor = resolveCallActor({ focusSession, agentName });
        const group = store.getGroup(groupId, actor);
        if (!group) {
          return { isError: true, content: [{ type: "text", text: `Group not found: ${groupId}` }] };
        }
        const members = store.getNodesInGroup(groupId, actor);
        emitScopedActivity(store, "group:inspected", `inspected group "${group.title}"`, actor, { groupId: group.id });

        const lines: string[] = [];
        lines.push(
          `Group: ${group.title} (id: ${group.id}, ${members.length} members, ${group.collapsed ? "collapsed" : "expanded"})`,
        );
        lines.push(
          `Bounds: (${Math.round(group.x)}, ${Math.round(group.y)}), Size: ${Math.round(group.width)}x${Math.round(group.height)}, Color: ${group.color}`,
        );
        if (group.description.trim()) {
          lines.push(`Shared Group Context: ${group.description.trim()}`);
        }
        lines.push("");
        if (members.length === 0) {
          lines.push("Members: none");
        } else {
          for (const member of members) {
            lines.push(formatNodeDetails(store, member, store.getThreadsForNode(member.id, actor)));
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
              const visual = await renderVisualForNode(store, snapshotCache, member, includePins, actor);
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
      } catch (err) {
        return mcpError(err);
      }
    },
  );

  // ==================== Version History & Revert Tools ====================

  server.tool(
    "list_history",
    "List recent canvas version history entries with exact change summaries, actors, focus sessions, checkpoints, and detected multi-agent edit conflicts.",
    {
      limit: z.number().int().min(1).max(200).optional().default(30),
      offset: z.number().int().min(0).optional().default(0),
      actorNameFilter: z.string().optional().describe("Filter history to a specific actor name"),
      role: z.enum(["human", "agent"]).optional().describe("Filter by human or agent mutations"),
      filterFocusSession: z.string().optional().describe("Filter history to a specific focus session ID or name"),
      entityId: z.string().optional().describe("Filter history to changes affecting a specific node, group, or thread ID"),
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
        const { store } = resolveCallBoard(boardId);
        const actor = resolveCallActor({ focusSession, agentName });
        const result = store.listHistory(
          {
            limit,
            offset,
            actorName: actorNameFilter,
            role,
            focusSessionId: filterFocusSession,
            entityId,
            checkpointsOnly,
          },
          actor,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return mcpError(err);
      }
    },
  );

  server.tool(
    "get_version",
    "Inspect exact field-level and line-level diff documentation for a specific canvas version number (e.g. v12) to understand precisely what changed and deconflict concurrent edits.",
    {
      version: z.number().int().min(1).describe("Version number to inspect"),
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ version, boardId, focusSession, agentName }) => {
      try {
        const { store } = resolveCallBoard(boardId);
        const actor = resolveCallActor({ focusSession, agentName });
        const detail = store.getVersion(version, { includeSnapshot: false }, actor);
        if (!detail) {
          return { isError: true, content: [{ type: "text", text: `Version v${version} not found` }] };
        }
        const md = [
          `# Version v${detail.version} — ${detail.summary}`,
          `- **Timestamp:** ${detail.timestamp}`,
          `- **Actor:** ${detail.actor.name} (${detail.actor.role})${
            detail.actor.focusSessionName ? ` · Focus: ${detail.actor.focusSessionName}` : ""
          }`,
          `- **Action:** \`${detail.action}\``,
          ...(detail.checkpointLabel ? [`- **Checkpoint:** ${detail.checkpointLabel}`] : []),
          ...(detail.revertedFromVersion
            ? [`- **Reverted From:** v${detail.revertedFromVersion} (${detail.revertScope})`]
            : []),
          "",
          formatChangesMarkdown(detail.changes),
          "",
          "---",
          JSON.stringify(detail, null, 2),
        ].join("\n");
        return {
          content: [{ type: "text", text: md }],
        };
      } catch (err) {
        return mcpError(err);
      }
    },
  );

  server.tool(
    "compare_versions",
    "Compare any two canvas versions (fromVersion → toVersion) to see every aggregated entity/field/HTML diff and all actors who contributed changes in between.",
    {
      fromVersion: z.number().int().min(1),
      toVersion: z.number().int().min(1),
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ fromVersion, toVersion, boardId, focusSession, agentName }) => {
      try {
        const { store } = resolveCallBoard(boardId);
        const actor = resolveCallActor({ focusSession, agentName });
        const cmp = store.compareVersions(fromVersion, toVersion, actor);
        const md = [
          `# Diff: v${cmp.fromVersion} → v${cmp.toVersion}`,
          `**Summary:** ${cmp.summary}`,
          `**Actors involved:** ${cmp.actors.length > 0 ? cmp.actors.join(", ") : "none"}`,
          `**Intervening versions:** ${cmp.interveningVersions.map((v) => `v${v.version}`).join(", ") || "none"}`,
          "",
          formatChangesMarkdown(cmp.changes),
          "",
          "---",
          JSON.stringify(cmp, null, 2),
        ].join("\n");
        return {
          content: [{ type: "text", text: md }],
        };
      } catch (err) {
        return mcpError(err);
      }
    },
  );

  server.tool(
    "create_checkpoint",
    "Create a named Version History checkpoint (pinned snapshot) before or after a multi-step agent edit so you or the user can quickly revert to this milestone.",
    {
      label: z.string().min(1).max(120).describe("Short checkpoint name, e.g. 'Before Hero refactor'"),
      note: z.string().max(1000).optional(),
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ label, note, boardId, focusSession, agentName }) => {
      try {
        const { store } = resolveCallBoard(boardId, { forMutation: true });
        const actor = resolveCallActor({ focusSession, agentName });
        const checkpoint = store.createCheckpoint({ label, note }, actor);
        emitScopedActivity(
          store,
          "checkpoint:created",
          `saved checkpoint "${label}" (v${checkpoint.version})`,
          actor,
          { version: checkpoint.version },
        );
        return {
          content: [{ type: "text", text: JSON.stringify(checkpoint, null, 2) }],
        };
      } catch (err) {
        return mcpError(err);
      }
    },
  );

  server.tool(
    "revert_version",
    "Non-destructively revert canvas changes (creates a new version entry). Use mode='surgical' to undo a single version's change or restore a single entity without clobbering other agents' edits, or mode='full' for a full-board restore (sandboxed agents may only use surgical revert within their focus session).",
    {
      version: z.number().int().min(1).describe("Target version number to revert or restore from"),
      mode: z.enum(["full", "surgical"]).default("surgical"),
      entityKind: historyEntityKindSchema
        .optional()
        .describe("For surgical revert: optional entity kind ('node' | 'group' | 'thread' | 'focus' | 'canvas')"),
      entityId: z.string().min(1).optional().describe("For surgical revert: optional specific entity ID"),
      restoreMode: z
        .enum(["undo-change", "restore-snapshot"])
        .optional()
        .default("undo-change")
        .describe("'undo-change' inverts only the fields modified in that version; 'restore-snapshot' resets the entity to its exact state at that version"),
      includeFocus: z.boolean().optional().default(false).describe("For full revert: also restore focus sessions"),
      boardId: boardIdField,
      focusSession: z.string().optional(),
      agentName: z.string().optional(),
    },
    async ({ version, mode, entityKind, entityId, restoreMode, includeFocus, boardId, focusSession, agentName }) => {
      try {
        const { store, snapshotCache } = resolveCallBoard(boardId, { forMutation: true });
        const actor = resolveCallActor({ focusSession, agentName });
        const result = store.revertVersion(
          version,
          { mode, entityKind, entityId, restoreMode, includeFocus },
          actor,
        );
        for (const id of result.affectedWebPreviewIds) {
          snapshotCache.invalidateNode(id);
        }
        emitScopedActivity(
          store,
          "version:reverted",
          `reverted v${version} (${mode}) → v${result.version.version}`,
          actor,
          { version: result.version.version },
        );
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  reverted: true,
                  newVersion: result.version,
                  affectedWebPreviewIds: result.affectedWebPreviewIds,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        return mcpError(err);
      }
    },
  );

  return server;
}
