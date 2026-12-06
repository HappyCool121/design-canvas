import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { nanoid } from "nanoid";
import sharp from "sharp";
import {
  VIEWPORT_PRESET_SIZES,
  type AgentActivityEvent,
  type AuthorRole,
  type CanvasDocument,
  type CanvasNode,
  type CommentAnchor,
  type CommentMessage,
  type CommentThread,
  type CommentThreadStatus,
  type ImageNode,
  type NoteColor,
  type NoteNode,
  type ViewportPreset,
  type WebPreviewNode,
  type WebPreviewSource,
} from "../shared/types.js";
import type { UpdateNodeInput } from "../shared/schemas.js";

const MIME_TO_EXT: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/svg+xml": ".svg",
  "image/avif": ".avif",
};

const EXT_TO_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
};

function createEmptyDocument(): CanvasDocument {
  return {
    id: "default",
    name: "Untitled Design Board",
    nextPinNumber: 1,
    nodes: [],
    threads: [],
    updatedAt: new Date().toISOString(),
  };
}

function defaultAuthorName(role: AuthorRole): string {
  return role === "agent" ? "Design Agent" : "You";
}

function fitInitialCanvasSize(naturalWidth: number, naturalHeight: number): {
  width: number;
  height: number;
} {
  const maxDim = 560;
  const minDim = 180;
  const safeW = Math.max(1, naturalWidth || 800);
  const safeH = Math.max(1, naturalHeight || 600);
  const scale = Math.min(1, maxDim / Math.max(safeW, safeH));
  const width = Math.max(minDim, Math.round(safeW * scale));
  const height = Math.max(Math.round((minDim * safeH) / safeW), Math.round(safeH * scale));
  return { width, height };
}

export class CanvasStore {
  public readonly dataDir: string;
  public readonly assetsDir: string;
  private readonly docPath: string;
  private readonly events = new EventEmitter();
  private doc: CanvasDocument;

  constructor(dataDir?: string) {
    this.dataDir = path.resolve(dataDir || process.env.CANVAS_DATA_DIR || path.join(process.cwd(), "data"));
    this.assetsDir = path.join(this.dataDir, "assets");
    this.docPath = path.join(this.dataDir, "canvas.json");
    fs.mkdirSync(this.assetsDir, { recursive: true });
    this.doc = this.loadFromDisk();
  }

  private loadFromDisk(): CanvasDocument {
    if (!fs.existsSync(this.docPath)) {
      const initial = createEmptyDocument();
      this.saveToDisk(initial);
      return initial;
    }
    try {
      const raw = fs.readFileSync(this.docPath, "utf-8");
      const parsed = JSON.parse(raw) as Partial<CanvasDocument>;
      return {
        id: parsed.id || "default",
        name: parsed.name || "Untitled Design Board",
        nextPinNumber: typeof parsed.nextPinNumber === "number" ? parsed.nextPinNumber : (parsed.threads?.length || 0) + 1,
        nodes: Array.isArray(parsed.nodes) ? parsed.nodes : [],
        threads: Array.isArray(parsed.threads) ? parsed.threads : [],
        updatedAt: parsed.updatedAt || new Date().toISOString(),
      };
    } catch {
      const fallback = createEmptyDocument();
      this.saveToDisk(fallback);
      return fallback;
    }
  }

  private saveToDisk(doc: CanvasDocument): void {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmpPath = `${this.docPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(doc, null, 2), "utf-8");
    fs.renameSync(tmpPath, this.docPath);
  }

  private commit(): CanvasDocument {
    this.doc.updatedAt = new Date().toISOString();
    this.saveToDisk(this.doc);
    const snapshot = this.getCanvas();
    this.events.emit("change", snapshot);
    return snapshot;
  }

  public onChange(listener: (doc: CanvasDocument) => void): () => void {
    this.events.on("change", listener);
    return () => this.events.off("change", listener);
  }

  public onActivity(listener: (activity: AgentActivityEvent) => void): () => void {
    this.events.on("activity", listener);
    return () => this.events.off("activity", listener);
  }

  public emitAgentActivity(
    action: string,
    detail: string,
    extra?: { nodeId?: string; threadId?: string },
  ): AgentActivityEvent {
    const activity: AgentActivityEvent = {
      id: nanoid(10),
      action,
      detail,
      nodeId: extra?.nodeId,
      threadId: extra?.threadId,
      timestamp: new Date().toISOString(),
    };
    this.events.emit("activity", activity);
    return activity;
  }

  public getCanvas(): CanvasDocument {
    return structuredClone(this.doc);
  }

  public getNode(nodeId: string): CanvasNode | undefined {
    const found = this.doc.nodes.find((n) => n.id === nodeId);
    return found ? structuredClone(found) : undefined;
  }

  public getThread(threadId: string): CommentThread | undefined {
    const found = this.doc.threads.find((t) => t.id === threadId);
    return found ? structuredClone(found) : undefined;
  }

  public getAssetDiskPath(node: ImageNode): string {
    const fileName = path.basename(node.assetUrl);
    return path.join(this.assetsDir, fileName);
  }

  private nextZIndex(): number {
    if (this.doc.nodes.length === 0) return 1;
    return Math.max(...this.doc.nodes.map((n) => n.zIndex)) + 1;
  }

  private suggestPlacement(width: number): { x: number; y: number } {
    if (this.doc.nodes.length === 0) {
      return { x: 120, y: 120 };
    }
    const rightmost = this.doc.nodes.reduce((acc, n) => Math.max(acc, n.x + n.width), 0);
    const topMost = this.doc.nodes.reduce((acc, n) => Math.min(acc, n.y), this.doc.nodes[0].y);
    return {
      x: Math.round(rightmost + Math.min(80, width * 0.25)),
      y: Math.round(topMost),
    };
  }

  public renameCanvas(name: string): CanvasDocument {
    this.doc.name = name.trim();
    return this.commit();
  }

  public async addImageNodeFromBuffer(params: {
    buffer: Buffer;
    filename: string;
    mimeType?: string;
    title?: string;
    description?: string;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    createdBy?: AuthorRole;
  }): Promise<ImageNode> {
    const origExt = path.extname(params.filename).toLowerCase();
    const mimeType = params.mimeType || EXT_TO_MIME[origExt] || "image/png";
    const ext = MIME_TO_EXT[mimeType] || (origExt || ".png");
    const assetId = nanoid(12);
    const storedFileName = `${assetId}${ext}`;
    const fullPath = path.join(this.assetsDir, storedFileName);

    fs.writeFileSync(fullPath, params.buffer);

    let naturalWidth = 800;
    let naturalHeight = 600;
    try {
      const meta = await sharp(params.buffer).metadata();
      if (meta.width && meta.height) {
        naturalWidth = meta.width;
        naturalHeight = meta.height;
      }
    } catch {
      // Keep safe defaults for non-raster or unusual formats
    }

    const fitted = fitInitialCanvasSize(naturalWidth, naturalHeight);
    const width = params.width ?? fitted.width;
    const height = params.height ?? fitted.height;
    const suggested = this.suggestPlacement(width);
    const now = new Date().toISOString();
    const baseName = path.basename(params.filename, path.extname(params.filename)) || "Image";

    const node: ImageNode = {
      id: nanoid(10),
      type: "image",
      title: params.title?.trim() || baseName,
      description: params.description ?? "",
      x: params.x ?? suggested.x,
      y: params.y ?? suggested.y,
      width,
      height,
      zIndex: this.nextZIndex(),
      createdBy: params.createdBy ?? "human",
      createdAt: now,
      updatedAt: now,
      assetId,
      assetUrl: `/assets/${storedFileName}`,
      filename: params.filename,
      mimeType,
      naturalWidth,
      naturalHeight,
    };

    this.doc.nodes.push(node);
    this.commit();
    return structuredClone(node);
  }

  public async addImageNodeFromPath(params: {
    filePath: string;
    title?: string;
    description?: string;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    createdBy?: AuthorRole;
  }): Promise<ImageNode> {
    const resolved = path.resolve(params.filePath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Image file not found: ${resolved}`);
    }
    const buffer = fs.readFileSync(resolved);
    const filename = path.basename(resolved);
    const ext = path.extname(filename).toLowerCase();
    const mimeType = EXT_TO_MIME[ext] || "image/png";
    return this.addImageNodeFromBuffer({
      buffer,
      filename,
      mimeType,
      title: params.title,
      description: params.description,
      x: params.x,
      y: params.y,
      width: params.width,
      height: params.height,
      createdBy: params.createdBy ?? "agent",
    });
  }

  public addNoteNode(params: {
    title?: string;
    description?: string;
    content?: string;
    color?: NoteColor;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    createdBy?: AuthorRole;
  }): NoteNode {
    const width = params.width ?? 280;
    const height = params.height ?? 220;
    const suggested = this.suggestPlacement(width);
    const now = new Date().toISOString();

    const node: NoteNode = {
      id: nanoid(10),
      type: "note",
      title: params.title?.trim() || "Design Note",
      description: params.description ?? "",
      content: params.content ?? "",
      color: params.color ?? (params.createdBy === "agent" ? "emerald" : "amber"),
      x: params.x ?? suggested.x,
      y: params.y ?? suggested.y,
      width,
      height,
      zIndex: this.nextZIndex(),
      createdBy: params.createdBy ?? "human",
      createdAt: now,
      updatedAt: now,
    };

    this.doc.nodes.push(node);
    this.commit();
    return structuredClone(node);
  }

  public addWebPreviewNode(params: {
    source: WebPreviewSource;
    title?: string;
    description?: string;
    viewportPreset?: ViewportPreset;
    viewportWidth?: number;
    viewportHeight?: number;
    aspectLocked?: boolean;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    createdBy?: AuthorRole;
  }): WebPreviewNode {
    const preset: ViewportPreset = params.viewportPreset ?? "desktop";
    let viewportWidth: number;
    let viewportHeight: number;

    if (preset !== "custom" && preset !== "responsive") {
      viewportWidth = params.viewportWidth ?? VIEWPORT_PRESET_SIZES[preset].width;
      viewportHeight = params.viewportHeight ?? VIEWPORT_PRESET_SIZES[preset].height;
    } else {
      viewportWidth = params.viewportWidth ?? (preset === "responsive" ? params.width ?? 640 : 1280);
      viewportHeight = params.viewportHeight ?? (preset === "responsive" ? params.height ?? 420 : 800);
    }

    // Fit initial card cleanly on the canvas while keeping aspect ratio proportional to virtual viewport
    const maxCardWidth = preset === "mobile" ? 320 : preset === "tablet" ? 440 : 680;
    const defaultScale = preset === "responsive" ? 1 : Math.min(1, maxCardWidth / viewportWidth);
    const width = params.width ?? Math.max(240, Math.round(viewportWidth * defaultScale));
    const height = params.height ?? Math.max(180, Math.round(viewportHeight * defaultScale));

    if (preset === "responsive") {
      viewportWidth = width;
      viewportHeight = height;
    }

    const suggested = this.suggestPlacement(width);
    const now = new Date().toISOString();

    let defaultTitle = "Website Preview";
    if (params.source.kind === "url") {
      try {
        const parsed = new URL(params.source.url);
        defaultTitle = parsed.host + (parsed.pathname !== "/" ? parsed.pathname : "");
      } catch {
        defaultTitle = params.source.url;
      }
    } else {
      defaultTitle = "HTML Prototype";
    }

    const node: WebPreviewNode = {
      id: nanoid(10),
      type: "web-preview",
      title: params.title?.trim() || defaultTitle,
      description: params.description ?? "",
      x: params.x ?? suggested.x,
      y: params.y ?? suggested.y,
      width,
      height,
      zIndex: this.nextZIndex(),
      createdBy: params.createdBy ?? "human",
      createdAt: now,
      updatedAt: now,
      source: params.source,
      viewportPreset: preset,
      viewportWidth,
      viewportHeight,
      aspectLocked: params.aspectLocked ?? false,
      revision: 1,
    };

    this.doc.nodes.push(node);
    this.commit();
    return structuredClone(node);
  }

  public renderPreviewHtmlDocument(node: WebPreviewNode): string {
    if (node.source.kind !== "html") {
      throw new Error("Node is not an inline HTML preview");
    }
    const rawHtml = node.source.html.trim();
    const extraCss = node.source.css?.trim();
    const styleTag = extraCss ? `<style>\n${extraCss}\n</style>` : "";

    if (/<!doctype html/i.test(rawHtml) || /<html[\s>]/i.test(rawHtml)) {
      if (styleTag && /<\/head>/i.test(rawHtml)) {
        return rawHtml.replace(/<\/head>/i, `${styleTag}\n</head>`);
      }
      return styleTag ? `${styleTag}\n${rawHtml}` : rawHtml;
    }

    return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${node.title.replace(/</g, "&lt;")}</title>
    <style>
      *, *::before, *::after { box-sizing: border-box; }
      html, body { margin: 0; padding: 0; min-height: 100%; font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    </style>
    ${styleTag}
  </head>
  <body>
    ${rawHtml}
  </body>
</html>`;
  }

  public updateNode(nodeId: string, patch: UpdateNodeInput): CanvasNode | null {
    const node = this.doc.nodes.find((n) => n.id === nodeId);
    if (!node) return null;

    if (patch.title !== undefined) node.title = patch.title;
    if (patch.description !== undefined) node.description = patch.description;
    if (patch.x !== undefined) node.x = patch.x;
    if (patch.y !== undefined) node.y = patch.y;
    if (patch.width !== undefined) node.width = patch.width;
    if (patch.height !== undefined) node.height = patch.height;
    if (patch.bringToFront) {
      node.zIndex = this.nextZIndex();
    } else if (patch.zIndex !== undefined) {
      node.zIndex = patch.zIndex;
    }

    if (node.type === "note") {
      if (patch.content !== undefined) node.content = patch.content;
      if (patch.color !== undefined) node.color = patch.color;
    }

    if (node.type === "web-preview") {
      let shouldBump = Boolean(patch.bumpRevision);
      if (patch.source !== undefined) {
        node.source = patch.source;
        shouldBump = true;
      }
      if (patch.viewportPreset !== undefined) {
        node.viewportPreset = patch.viewportPreset;
        if (
          patch.viewportPreset !== "custom" &&
          patch.viewportPreset !== "responsive" &&
          patch.viewportWidth === undefined &&
          patch.viewportHeight === undefined
        ) {
          node.viewportWidth = VIEWPORT_PRESET_SIZES[patch.viewportPreset].width;
          node.viewportHeight = VIEWPORT_PRESET_SIZES[patch.viewportPreset].height;
        }
      }
      if (patch.viewportWidth !== undefined) node.viewportWidth = patch.viewportWidth;
      if (patch.viewportHeight !== undefined) node.viewportHeight = patch.viewportHeight;
      if (patch.aspectLocked !== undefined) node.aspectLocked = patch.aspectLocked;
      if (node.viewportPreset === "responsive") {
        node.viewportWidth = Math.round(node.width);
        node.viewportHeight = Math.round(node.height);
      }
      if (shouldBump) {
        node.revision = (node.revision || 1) + 1;
      }
    }

    node.updatedAt = new Date().toISOString();
    this.commit();
    return structuredClone(node);
  }

  public deleteNode(nodeId: string): boolean {
    const index = this.doc.nodes.findIndex((n) => n.id === nodeId);
    if (index === -1) return false;
    const [removed] = this.doc.nodes.splice(index, 1);

    // Cascade delete threads anchored to this node
    this.doc.threads = this.doc.threads.filter(
      (t) => !(t.anchor.kind === "node-point" && t.anchor.nodeId === nodeId),
    );

    // Remove stored asset file if image node
    if (removed.type === "image") {
      const diskPath = this.getAssetDiskPath(removed);
      if (fs.existsSync(diskPath)) {
        try {
          fs.unlinkSync(diskPath);
        } catch {
          // Ignore best-effort asset cleanup error
        }
      }
    }

    this.commit();
    return true;
  }

  public createThread(params: {
    anchor: CommentAnchor;
    body: string;
    author?: AuthorRole;
    authorName?: string;
  }): CommentThread {
    if (params.anchor.kind === "node-point") {
      const targetNodeId = params.anchor.nodeId;
      const target = this.doc.nodes.find((n) => n.id === targetNodeId);
      if (!target) {
        throw new Error(`Target node not found: ${targetNodeId}`);
      }
    }

    const now = new Date().toISOString();
    const author = params.author ?? "human";
    const message: CommentMessage = {
      id: nanoid(10),
      author,
      authorName: params.authorName?.trim() || defaultAuthorName(author),
      body: params.body.trim(),
      createdAt: now,
    };

    const thread: CommentThread = {
      id: nanoid(10),
      pinNumber: this.doc.nextPinNumber++,
      anchor: params.anchor,
      status: "open",
      messages: [message],
      createdAt: now,
      updatedAt: now,
    };

    this.doc.threads.push(thread);
    this.commit();
    return structuredClone(thread);
  }

  public replyToThread(
    threadId: string,
    params: { body: string; author?: AuthorRole; authorName?: string },
  ): CommentThread | null {
    const thread = this.doc.threads.find((t) => t.id === threadId);
    if (!thread) return null;

    const now = new Date().toISOString();
    const author = params.author ?? "human";
    thread.messages.push({
      id: nanoid(10),
      author,
      authorName: params.authorName?.trim() || defaultAuthorName(author),
      body: params.body.trim(),
      createdAt: now,
    });
    thread.updatedAt = now;
    this.commit();
    return structuredClone(thread);
  }

  public updateThread(
    threadId: string,
    patch: { status?: CommentThreadStatus; anchor?: CommentAnchor },
  ): CommentThread | null {
    const thread = this.doc.threads.find((t) => t.id === threadId);
    if (!thread) return null;

    if (patch.status !== undefined) thread.status = patch.status;
    if (patch.anchor !== undefined) {
      if (patch.anchor.kind === "node-point") {
        const targetNodeId = patch.anchor.nodeId;
        const target = this.doc.nodes.find((n) => n.id === targetNodeId);
        if (!target) {
          throw new Error(`Target node not found: ${targetNodeId}`);
        }
      }
      thread.anchor = patch.anchor;
    }

    thread.updatedAt = new Date().toISOString();
    this.commit();
    return structuredClone(thread);
  }

  public deleteThread(threadId: string): boolean {
    const idx = this.doc.threads.findIndex((t) => t.id === threadId);
    if (idx === -1) return false;
    this.doc.threads.splice(idx, 1);
    this.commit();
    return true;
  }

  public getThreadsForNode(nodeId: string): CommentThread[] {
    return this.doc.threads
      .filter((t) => t.anchor.kind === "node-point" && t.anchor.nodeId === nodeId)
      .sort((a, b) => a.pinNumber - b.pinNumber)
      .map((t) => structuredClone(t));
  }

  public buildAgentMarkdownContext(): string {
    const lines: string[] = [];
    lines.push(`# Design Canvas: ${this.doc.name}`);
    lines.push(
      `Items: ${this.doc.nodes.length} | Comment Threads: ${this.doc.threads.length} (${
        this.doc.threads.filter((t) => t.status === "open").length
      } open)`,
    );
    lines.push("");

    if (this.doc.nodes.length === 0 && this.doc.threads.length === 0) {
      lines.push("_The canvas is currently empty._");
      return lines.join("\n");
    }

    for (const node of this.doc.nodes) {
      lines.push(`## [${node.type.toUpperCase()}] ${node.title} (id: \`${node.id}\`)`);
      lines.push(
        `- Position: (${Math.round(node.x)}, ${Math.round(node.y)}), Size: ${Math.round(node.width)}x${Math.round(node.height)}, Created by: ${node.createdBy}`,
      );
      if (node.description.trim()) {
        lines.push(`- **Overall Intent / Note:** ${node.description.trim()}`);
      }
      if (node.type === "image") {
        const diskPath = this.getAssetDiskPath(node);
        lines.push(
          `- **Image File:** \`${diskPath}\` (${node.naturalWidth}x${node.naturalHeight}px, ${node.mimeType})`,
        );
      } else if (node.type === "note") {
        lines.push(`- **Note Content:**`);
        for (const contentLine of node.content.split("\n")) {
          lines.push(`  > ${contentLine}`);
        }
      } else if (node.type === "web-preview") {
        const sourceDesc =
          node.source.kind === "url"
            ? `Live URL \`${node.source.url}\``
            : `Inline HTML Prototype (\`/previews/${node.id}\`, rev ${node.revision})`;
        lines.push(
          `- **Web Preview:** ${sourceDesc} | Viewport: ${node.viewportWidth}x${node.viewportHeight} (${node.viewportPreset})`,
        );
      }

      const nodeThreads = this.getThreadsForNode(node.id);
      if (nodeThreads.length > 0) {
        lines.push(`- **Pinned Comments (${nodeThreads.length}):**`);
        for (const thread of nodeThreads) {
          if (thread.anchor.kind !== "node-point") continue;
          const pctX = (thread.anchor.nx * 100).toFixed(1);
          const pctY = (thread.anchor.ny * 100).toFixed(1);
          let coordDetail = `at (${pctX}%, ${pctY}%)`;
          if (node.type === "image") {
            const pxX = Math.round(thread.anchor.nx * node.naturalWidth);
            const pxY = Math.round(thread.anchor.ny * node.naturalHeight);
            coordDetail += ` / pixel (${pxX}, ${pxY})`;
          } else if (node.type === "web-preview") {
            const pxX = Math.round(thread.anchor.nx * node.viewportWidth);
            const pxY = Math.round(thread.anchor.ny * node.viewportHeight);
            coordDetail += ` / viewport pixel (${pxX}, ${pxY})`;
          }
          lines.push(`  - **Pin #${thread.pinNumber}** [${thread.status}] (threadId: \`${thread.id}\`) ${coordDetail}`);
          for (const msg of thread.messages) {
            lines.push(`    - **${msg.authorName}** (${msg.author}): ${msg.body}`);
          }
        }
      }
      lines.push("");
    }

    const canvasThreads = this.doc.threads
      .filter((t) => t.anchor.kind === "canvas-point")
      .sort((a, b) => a.pinNumber - b.pinNumber);

    if (canvasThreads.length > 0) {
      lines.push(`## Freeform Canvas Comments (${canvasThreads.length})`);
      for (const thread of canvasThreads) {
        if (thread.anchor.kind !== "canvas-point") continue;
        lines.push(
          `- **Pin #${thread.pinNumber}** [${thread.status}] (threadId: \`${thread.id}\`) at canvas (${Math.round(thread.anchor.x)}, ${Math.round(thread.anchor.y)})`,
        );
        for (const msg of thread.messages) {
          lines.push(`  - **${msg.authorName}** (${msg.author}): ${msg.body}`);
        }
      }
      lines.push("");
    }

    return lines.join("\n").trim();
  }
}
