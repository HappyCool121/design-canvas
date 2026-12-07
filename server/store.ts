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
  type CanvasFocus,
  type CanvasGroup,
  type CanvasNode,
  type CommentAnchor,
  type CommentMessage,
  type CommentThread,
  type CommentThreadStatus,
  type GroupColor,
  type ImageNode,
  type NoteColor,
  type NoteNode,
  type VideoNode,
  type ViewportPreset,
  type WebPreviewNode,
  type WebPreviewRenderMode,
  type WebPreviewSource,
} from "../shared/types.js";
import type {
  CreateGroupInput,
  SetFocusInput,
  ToggleFocusInput,
  UpdateGroupInput,
  UpdateNodeInput,
} from "../shared/schemas.js";
import {
  extractVideoPoster,
  formatVideoTimestamp,
  probeVideoMetadata,
  resolveVideoMimeAndExt,
} from "./video-meta.js";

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

const PREVIEW_LIFECYCLE_BRIDGE = `<style data-dc-bridge>html.dc-paused *,html.dc-paused *::before,html.dc-paused *::after{animation-play-state:paused!important;transition:none!important;}</style><script data-dc-bridge>(function(){if(window.__dcLifecycleInstalled)return;window.__dcLifecycleInstalled=true;var origRAF=window.requestAnimationFrame.bind(window);var origCAF=window.cancelAnimationFrame.bind(window);var paused=false;var nextId=1000000;var queued=new Map();window.requestAnimationFrame=function(cb){if(!paused)return origRAF(cb);var id=nextId++;queued.set(id,cb);return id;};window.cancelAnimationFrame=function(id){if(queued.has(id)){queued.delete(id);return;}origCAF(id);};window.addEventListener("message",function(ev){var d=ev&&ev.data;if(!d||d.type!=="design-canvas:set-active")return;var nextPaused=!d.active;if(nextPaused===paused)return;paused=nextPaused;document.documentElement.classList.toggle("dc-paused",paused);if(!paused&&queued.size>0){var cbs=Array.from(queued.values());queued.clear();for(var i=0;i<cbs.length;i++){origRAF(cbs[i]);}}});})();</script>`;

function createEmptyFocus(): CanvasFocus {
  return {
    nodeIds: [],
    groupIds: [],
    note: "",
    updatedAt: new Date().toISOString(),
  };
}

function createEmptyDocument(): CanvasDocument {
  return {
    id: "default",
    name: "Untitled Design Board",
    nextPinNumber: 1,
    nodes: [],
    groups: [],
    threads: [],
    focus: createEmptyFocus(),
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
      const nodes = Array.isArray(parsed.nodes) ? parsed.nodes : [];
      const groups = Array.isArray(parsed.groups) ? parsed.groups : [];
      const rawFocus = parsed.focus;
      const nodeIdSet = new Set(nodes.map((n) => n.id));
      const groupIdSet = new Set(groups.map((g) => g.id));
      const focus: CanvasFocus = {
        nodeIds: Array.isArray(rawFocus?.nodeIds)
          ? Array.from(new Set(rawFocus.nodeIds.filter((id) => nodeIdSet.has(id))))
          : [],
        groupIds: Array.isArray(rawFocus?.groupIds)
          ? Array.from(new Set(rawFocus.groupIds.filter((id) => groupIdSet.has(id))))
          : [],
        note: typeof rawFocus?.note === "string" ? rawFocus.note : "",
        updatedAt: rawFocus?.updatedAt || parsed.updatedAt || new Date().toISOString(),
      };
      return {
        id: parsed.id || "default",
        name: parsed.name || "Untitled Design Board",
        nextPinNumber: typeof parsed.nextPinNumber === "number" ? parsed.nextPinNumber : (parsed.threads?.length || 0) + 1,
        nodes,
        groups,
        threads: Array.isArray(parsed.threads) ? parsed.threads : [],
        focus,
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
    extra?: { nodeId?: string; groupId?: string; threadId?: string },
  ): AgentActivityEvent {
    const activity: AgentActivityEvent = {
      id: nanoid(10),
      action,
      detail,
      nodeId: extra?.nodeId,
      groupId: extra?.groupId,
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

  public getGroup(groupId: string): CanvasGroup | undefined {
    const found = this.doc.groups.find((g) => g.id === groupId);
    return found ? structuredClone(found) : undefined;
  }

  public getNodesInGroup(groupId: string): CanvasNode[] {
    return this.doc.nodes
      .filter((n) => n.groupId === groupId)
      .map((n) => structuredClone(n));
  }

  public getFocus(): CanvasFocus {
    return structuredClone(this.doc.focus);
  }

  public getThread(threadId: string): CommentThread | undefined {
    const found = this.doc.threads.find((t) => t.id === threadId);
    return found ? structuredClone(found) : undefined;
  }

  public getAssetDiskPath(node: ImageNode | VideoNode): string {
    const fileName = path.basename(node.assetUrl);
    return path.join(this.assetsDir, fileName);
  }

  public getPosterDiskPath(node: VideoNode): string | null {
    if (!node.posterUrl) return null;
    const fileName = path.basename(node.posterUrl);
    return path.join(this.assetsDir, fileName);
  }

  private cleanupNodeAssets(node: CanvasNode): void {
    if (node.type === "image" || node.type === "video") {
      const diskPath = this.getAssetDiskPath(node);
      if (fs.existsSync(diskPath)) {
        try {
          fs.unlinkSync(diskPath);
        } catch {
          // Ignore best-effort asset cleanup error
        }
      }
    }
    if (node.type === "video") {
      const posterPath = this.getPosterDiskPath(node);
      if (posterPath && fs.existsSync(posterPath)) {
        try {
          fs.unlinkSync(posterPath);
        } catch {
          // Ignore best-effort poster cleanup error
        }
      }
    }
  }

  private nextGroupZIndex(): number {
    if (this.doc.groups.length === 0) return 1;
    return Math.max(...this.doc.groups.map((g) => g.zIndex)) + 1;
  }

  private computeMembersBoundingBox(members: CanvasNode[]): {
    x: number;
    y: number;
    width: number;
    height: number;
  } {
    const padX = 44;
    const padTop = 76;
    const padBottom = 64;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (const n of members) {
      const headerAllowance = n.type === "web-preview" ? 72 : n.type === "video" ? 76 : 34;
      const footerAllowance = 36;
      minX = Math.min(minX, n.x);
      minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x + n.width);
      maxY = Math.max(maxY, n.y + n.height + headerAllowance + footerAllowance);
    }

    return {
      x: Math.round(minX - padX),
      y: Math.round(minY - padTop),
      width: Math.max(300, Math.round(maxX - minX + padX * 2)),
      height: Math.max(220, Math.round(maxY - minY + padTop + padBottom)),
    };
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
    groupId?: string | null;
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
      ...(params.groupId ? { groupId: params.groupId } : {}),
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
    groupId?: string | null;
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
      groupId: params.groupId,
      createdBy: params.createdBy ?? "agent",
    });
  }

  public async addVideoNodeFromFile(params: {
    sourceFilePath: string;
    filename: string;
    mimeType?: string;
    title?: string;
    description?: string;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    naturalWidth?: number;
    naturalHeight?: number;
    duration?: number;
    loop?: boolean;
    muted?: boolean;
    groupId?: string | null;
    createdBy?: AuthorRole;
  }): Promise<VideoNode> {
    const { mimeType, ext } = resolveVideoMimeAndExt(params.mimeType, params.filename);
    const assetId = nanoid(12);
    const storedFileName = `${assetId}${ext}`;
    const fullPath = path.join(this.assetsDir, storedFileName);

    fs.copyFileSync(params.sourceFilePath, fullPath);
    return this.finalizeVideoNode({
      assetId,
      storedFileName,
      fullPath,
      filename: params.filename,
      mimeType,
      title: params.title,
      description: params.description,
      x: params.x,
      y: params.y,
      width: params.width,
      height: params.height,
      naturalWidth: params.naturalWidth,
      naturalHeight: params.naturalHeight,
      duration: params.duration,
      loop: params.loop,
      muted: params.muted,
      groupId: params.groupId,
      createdBy: params.createdBy,
    });
  }

  public async addVideoNodeFromBuffer(params: {
    buffer: Buffer;
    filename: string;
    mimeType?: string;
    title?: string;
    description?: string;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    naturalWidth?: number;
    naturalHeight?: number;
    duration?: number;
    loop?: boolean;
    muted?: boolean;
    groupId?: string | null;
    createdBy?: AuthorRole;
  }): Promise<VideoNode> {
    const { mimeType, ext } = resolveVideoMimeAndExt(params.mimeType, params.filename);
    const assetId = nanoid(12);
    const storedFileName = `${assetId}${ext}`;
    const fullPath = path.join(this.assetsDir, storedFileName);

    fs.writeFileSync(fullPath, params.buffer);
    return this.finalizeVideoNode({
      assetId,
      storedFileName,
      fullPath,
      filename: params.filename,
      mimeType,
      title: params.title,
      description: params.description,
      x: params.x,
      y: params.y,
      width: params.width,
      height: params.height,
      naturalWidth: params.naturalWidth,
      naturalHeight: params.naturalHeight,
      duration: params.duration,
      loop: params.loop,
      muted: params.muted,
      groupId: params.groupId,
      createdBy: params.createdBy,
    });
  }

  private async finalizeVideoNode(params: {
    assetId: string;
    storedFileName: string;
    fullPath: string;
    filename: string;
    mimeType: string;
    title?: string;
    description?: string;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    naturalWidth?: number;
    naturalHeight?: number;
    duration?: number;
    loop?: boolean;
    muted?: boolean;
    groupId?: string | null;
    createdBy?: AuthorRole;
  }): Promise<VideoNode> {
    const probed = await probeVideoMetadata(params.fullPath);
    const naturalWidth = probed.width ?? params.naturalWidth ?? 1280;
    const naturalHeight = probed.height ?? params.naturalHeight ?? 720;
    const duration = probed.duration ?? params.duration ?? 0;

    const posterFileName = `${params.assetId}-poster.png`;
    const posterPath = path.join(this.assetsDir, posterFileName);
    const hasPoster = await extractVideoPoster(
      params.fullPath,
      posterPath,
      duration > 1 ? Math.min(1, duration * 0.15) : 0,
    );

    const fitted = fitInitialCanvasSize(naturalWidth, naturalHeight);
    const width = params.width ?? fitted.width;
    const height = params.height ?? fitted.height;
    const suggested = this.suggestPlacement(width);
    const now = new Date().toISOString();
    const baseName = path.basename(params.filename, path.extname(params.filename)) || "Video";

    const node: VideoNode = {
      id: nanoid(10),
      type: "video",
      title: params.title?.trim() || baseName,
      description: params.description ?? "",
      x: params.x ?? suggested.x,
      y: params.y ?? suggested.y,
      width,
      height,
      zIndex: this.nextZIndex(),
      ...(params.groupId ? { groupId: params.groupId } : {}),
      createdBy: params.createdBy ?? "human",
      createdAt: now,
      updatedAt: now,
      assetId: params.assetId,
      assetUrl: `/assets/${params.storedFileName}`,
      filename: params.filename,
      mimeType: params.mimeType,
      naturalWidth,
      naturalHeight,
      duration,
      posterUrl: hasPoster ? `/assets/${posterFileName}` : null,
      loop: params.loop ?? true,
      muted: params.muted ?? true,
    };

    this.doc.nodes.push(node);
    this.commit();
    return structuredClone(node);
  }

  public async addVideoNodeFromPath(params: {
    filePath: string;
    title?: string;
    description?: string;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    loop?: boolean;
    muted?: boolean;
    groupId?: string | null;
    createdBy?: AuthorRole;
  }): Promise<VideoNode> {
    const resolved = path.resolve(params.filePath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Video file not found: ${resolved}`);
    }
    const filename = path.basename(resolved);
    return this.addVideoNodeFromFile({
      sourceFilePath: resolved,
      filename,
      title: params.title,
      description: params.description,
      x: params.x,
      y: params.y,
      width: params.width,
      height: params.height,
      loop: params.loop,
      muted: params.muted,
      groupId: params.groupId,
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
    groupId?: string | null;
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
      ...(params.groupId ? { groupId: params.groupId } : {}),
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
    renderMode?: WebPreviewRenderMode;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    groupId?: string | null;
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
      ...(params.groupId ? { groupId: params.groupId } : {}),
      createdBy: params.createdBy ?? "human",
      createdAt: now,
      updatedAt: now,
      source: params.source,
      viewportPreset: preset,
      viewportWidth,
      viewportHeight,
      aspectLocked: params.aspectLocked ?? false,
      renderMode: params.renderMode ?? "auto",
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
      let out = rawHtml;
      if (/<head[\s>]/i.test(out)) {
        out = out.replace(/<head([\s>])/i, `<head$1\n${PREVIEW_LIFECYCLE_BRIDGE}\n`);
      } else {
        out = `${PREVIEW_LIFECYCLE_BRIDGE}\n${out}`;
      }
      if (styleTag) {
        out = /<\/head>/i.test(out) ? out.replace(/<\/head>/i, `${styleTag}\n</head>`) : `${styleTag}\n${out}`;
      }
      return out;
    }

    return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${node.title.replace(/</g, "&lt;")}</title>
    ${PREVIEW_LIFECYCLE_BRIDGE}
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
    if (patch.groupId !== undefined) {
      if (patch.groupId === null) {
        node.groupId = null;
      } else if (this.doc.groups.some((g) => g.id === patch.groupId)) {
        node.groupId = patch.groupId;
      }
    }
    if (patch.bringToFront) {
      node.zIndex = this.nextZIndex();
    } else if (patch.zIndex !== undefined) {
      node.zIndex = patch.zIndex;
    }

    if (node.type === "note") {
      if (patch.content !== undefined) node.content = patch.content;
      if (patch.color !== undefined) node.color = patch.color;
    }

    if (node.type === "video") {
      if (patch.loop !== undefined) node.loop = patch.loop;
      if (patch.muted !== undefined) node.muted = patch.muted;
      if (patch.naturalWidth !== undefined) node.naturalWidth = patch.naturalWidth;
      if (patch.naturalHeight !== undefined) node.naturalHeight = patch.naturalHeight;
      if (patch.duration !== undefined) node.duration = patch.duration;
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
      if (patch.renderMode !== undefined) node.renderMode = patch.renderMode;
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

  public batchMoveNodes(moves: Array<{ id: string; x: number; y: number }>): CanvasNode[] {
    const now = new Date().toISOString();
    const updated: CanvasNode[] = [];
    for (const move of moves) {
      const node = this.doc.nodes.find((n) => n.id === move.id);
      if (!node) continue;
      node.x = Math.round(move.x);
      node.y = Math.round(move.y);
      node.updatedAt = now;
      updated.push(structuredClone(node));
    }
    if (updated.length > 0) {
      this.commit();
    }
    return updated;
  }

  public deleteNode(nodeId: string): boolean {
    const index = this.doc.nodes.findIndex((n) => n.id === nodeId);
    if (index === -1) return false;
    const [removed] = this.doc.nodes.splice(index, 1);

    // Cascade delete threads anchored to this node
    this.doc.threads = this.doc.threads.filter(
      (t) => !(t.anchor.kind === "node-point" && t.anchor.nodeId === nodeId),
    );

    // Remove from current focus if present
    if (this.doc.focus.nodeIds.includes(nodeId)) {
      this.doc.focus.nodeIds = this.doc.focus.nodeIds.filter((id) => id !== nodeId);
      this.doc.focus.updatedAt = new Date().toISOString();
    }

    // Remove stored asset files if image or video node
    this.cleanupNodeAssets(removed);

    this.commit();
    return true;
  }

  public addGroup(params: Partial<CreateGroupInput> = {}): CanvasGroup {
    const now = new Date().toISOString();
    const requestedIds = Array.from(new Set(params.nodeIds ?? []));
    const members = requestedIds
      .map((id) => this.doc.nodes.find((n) => n.id === id))
      .filter((n): n is CanvasNode => Boolean(n));

    let bounds: { x: number; y: number; width: number; height: number };
    if (members.length > 0 && params.x === undefined && params.y === undefined) {
      bounds = this.computeMembersBoundingBox(members);
    } else {
      const width = params.width ?? 560;
      const height = params.height ?? 420;
      const suggested = this.suggestPlacement(width);
      bounds = {
        x: Math.round(params.x ?? suggested.x),
        y: Math.round(params.y ?? suggested.y),
        width: Math.round(width),
        height: Math.round(height),
      };
    }

    const group: CanvasGroup = {
      id: nanoid(10),
      title: params.title?.trim() || "Group",
      description: params.description ?? "",
      color: (params.color ?? "indigo") as GroupColor,
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      collapsed: Boolean(params.collapsed),
      zIndex: this.nextGroupZIndex(),
      createdBy: params.createdBy ?? "human",
      createdAt: now,
      updatedAt: now,
    };

    for (const member of members) {
      member.groupId = group.id;
      member.updatedAt = now;
    }

    this.doc.groups.push(group);
    this.commit();
    return structuredClone(group);
  }

  public updateGroup(groupId: string, patch: UpdateGroupInput): CanvasGroup | null {
    const group = this.doc.groups.find((g) => g.id === groupId);
    if (!group) return null;

    const now = new Date().toISOString();
    if (patch.title !== undefined) group.title = patch.title;
    if (patch.description !== undefined) group.description = patch.description;
    if (patch.color !== undefined) group.color = patch.color;
    if (patch.x !== undefined) group.x = Math.round(patch.x);
    if (patch.y !== undefined) group.y = Math.round(patch.y);
    if (patch.width !== undefined) group.width = Math.round(patch.width);
    if (patch.height !== undefined) group.height = Math.round(patch.height);
    if (patch.collapsed !== undefined) group.collapsed = patch.collapsed;
    if (patch.bringToFront) {
      group.zIndex = this.nextGroupZIndex();
    } else if (patch.zIndex !== undefined) {
      group.zIndex = patch.zIndex;
    }

    if (patch.moveMembersDelta && (patch.moveMembersDelta.dx !== 0 || patch.moveMembersDelta.dy !== 0)) {
      const dx = Math.round(patch.moveMembersDelta.dx);
      const dy = Math.round(patch.moveMembersDelta.dy);
      for (const node of this.doc.nodes) {
        if (node.groupId === groupId) {
          node.x = Math.round(node.x + dx);
          node.y = Math.round(node.y + dy);
          node.updatedAt = now;
        }
      }
    }

    if (patch.addNodeIds?.length) {
      for (const id of patch.addNodeIds) {
        const node = this.doc.nodes.find((n) => n.id === id);
        if (node) {
          node.groupId = groupId;
          node.updatedAt = now;
        }
      }
    }

    if (patch.removeNodeIds?.length) {
      for (const id of patch.removeNodeIds) {
        const node = this.doc.nodes.find((n) => n.id === id);
        if (node && node.groupId === groupId) {
          node.groupId = null;
          node.updatedAt = now;
        }
      }
    }

    if (patch.fitToMembers) {
      const members = this.doc.nodes.filter((n) => n.groupId === groupId);
      if (members.length > 0) {
        const fitted = this.computeMembersBoundingBox(members);
        group.x = fitted.x;
        group.y = fitted.y;
        group.width = fitted.width;
        group.height = fitted.height;
      }
    }

    group.updatedAt = now;
    this.commit();
    return structuredClone(group);
  }

  public deleteGroup(groupId: string, options?: { deleteMembers?: boolean }): boolean {
    const idx = this.doc.groups.findIndex((g) => g.id === groupId);
    if (idx === -1) return false;
    this.doc.groups.splice(idx, 1);

    const now = new Date().toISOString();
    if (options?.deleteMembers) {
      const memberIds = this.doc.nodes.filter((n) => n.groupId === groupId).map((n) => n.id);
      for (const memberId of memberIds) {
        const nodeIdx = this.doc.nodes.findIndex((n) => n.id === memberId);
        if (nodeIdx !== -1) {
          const [removed] = this.doc.nodes.splice(nodeIdx, 1);
          this.doc.threads = this.doc.threads.filter(
            (t) => !(t.anchor.kind === "node-point" && t.anchor.nodeId === memberId),
          );
          this.cleanupNodeAssets(removed);
        }
      }
      this.doc.focus.nodeIds = this.doc.focus.nodeIds.filter((id) => !memberIds.includes(id));
    } else {
      for (const node of this.doc.nodes) {
        if (node.groupId === groupId) {
          node.groupId = null;
          node.updatedAt = now;
        }
      }
    }

    if (this.doc.focus.groupIds.includes(groupId)) {
      this.doc.focus.groupIds = this.doc.focus.groupIds.filter((id) => id !== groupId);
      this.doc.focus.updatedAt = now;
    }

    this.commit();
    return true;
  }

  public setFocus(input: SetFocusInput): CanvasFocus {
    const validNodeIds = new Set(this.doc.nodes.map((n) => n.id));
    const validGroupIds = new Set(this.doc.groups.map((g) => g.id));

    if (input.nodeIds !== undefined) {
      this.doc.focus.nodeIds = Array.from(new Set(input.nodeIds.filter((id) => validNodeIds.has(id))));
    }
    if (input.groupIds !== undefined) {
      this.doc.focus.groupIds = Array.from(new Set(input.groupIds.filter((id) => validGroupIds.has(id))));
    }
    if (input.note !== undefined) {
      this.doc.focus.note = input.note;
    }
    this.doc.focus.updatedAt = new Date().toISOString();
    this.commit();
    return structuredClone(this.doc.focus);
  }

  public toggleFocus(input: ToggleFocusInput): CanvasFocus {
    const mode = input.mode ?? "toggle";
    const validNodeIds = new Set(this.doc.nodes.map((n) => n.id));
    const validGroupIds = new Set(this.doc.groups.map((g) => g.id));
    const nextNodes = new Set(this.doc.focus.nodeIds.filter((id) => validNodeIds.has(id)));
    const nextGroups = new Set(this.doc.focus.groupIds.filter((id) => validGroupIds.has(id)));

    for (const id of input.nodeIds ?? []) {
      if (!validNodeIds.has(id)) continue;
      if (mode === "add") nextNodes.add(id);
      else if (mode === "remove") nextNodes.delete(id);
      else if (nextNodes.has(id)) nextNodes.delete(id);
      else nextNodes.add(id);
    }

    for (const id of input.groupIds ?? []) {
      if (!validGroupIds.has(id)) continue;
      if (mode === "add") nextGroups.add(id);
      else if (mode === "remove") nextGroups.delete(id);
      else if (nextGroups.has(id)) nextGroups.delete(id);
      else nextGroups.add(id);
    }

    this.doc.focus.nodeIds = Array.from(nextNodes);
    this.doc.focus.groupIds = Array.from(nextGroups);
    if (this.doc.focus.nodeIds.length === 0 && this.doc.focus.groupIds.length === 0) {
      this.doc.focus.note = "";
    }
    this.doc.focus.updatedAt = new Date().toISOString();
    this.commit();
    return structuredClone(this.doc.focus);
  }

  public clearFocus(): CanvasFocus {
    this.doc.focus = createEmptyFocus();
    this.commit();
    return structuredClone(this.doc.focus);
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

  private appendNodeMarkdown(lines: string[], node: CanvasNode, headingPrefix: string): void {
    const isFocused = this.doc.focus.nodeIds.includes(node.id);
    const focusTag = isFocused ? " 🎯 FOCUSED" : "";
    lines.push(`${headingPrefix} [${node.type.toUpperCase()}] ${node.title} (id: \`${node.id}\`)${focusTag}`);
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
    } else if (node.type === "video") {
      const diskPath = this.getAssetDiskPath(node);
      const durationStr = node.duration > 0 ? `, ${formatVideoTimestamp(node.duration)}` : "";
      lines.push(
        `- **Video File:** \`${diskPath}\` (${node.naturalWidth}x${node.naturalHeight}px${durationStr}, ${node.mimeType})`,
      );
      lines.push(`- **Asset URL:** \`${node.assetUrl}\`${node.posterUrl ? ` | Poster: \`${node.posterUrl}\`` : ""}`);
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
        if (node.type === "image" || node.type === "video") {
          const pxX = Math.round(thread.anchor.nx * node.naturalWidth);
          const pxY = Math.round(thread.anchor.ny * node.naturalHeight);
          coordDetail += ` / pixel (${pxX}, ${pxY})`;
          if (node.type === "video" && thread.anchor.timestamp !== undefined) {
            coordDetail += ` @ ${formatVideoTimestamp(thread.anchor.timestamp)} (${thread.anchor.timestamp.toFixed(2)}s)`;
          }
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

  public buildAgentMarkdownContext(): string {
    const lines: string[] = [];
    lines.push(`# Design Canvas: ${this.doc.name}`);
    lines.push(
      `Items: ${this.doc.nodes.length} | Groups: ${this.doc.groups.length} | Comment Threads: ${this.doc.threads.length} (${
        this.doc.threads.filter((t) => t.status === "open").length
      } open)`,
    );
    lines.push("");

    const focusedGroups = this.doc.focus.groupIds
      .map((id) => this.doc.groups.find((g) => g.id === id))
      .filter((g): g is CanvasGroup => Boolean(g));
    const focusedNodes = this.doc.focus.nodeIds
      .map((id) => this.doc.nodes.find((n) => n.id === id))
      .filter((n): n is CanvasNode => Boolean(n));

    if (focusedGroups.length > 0 || focusedNodes.length > 0) {
      const totalFocused = focusedGroups.length + focusedNodes.length;
      lines.push(`## 🎯 CURRENT USER FOCUS (${totalFocused} ${totalFocused === 1 ? "target" : "targets"})`);
      lines.push(
        `> The user has explicitly highlighted these elements as their current focus. When the user says "this", "these", or "the highlighted item(s)", refer to these items first.`,
      );
      if (this.doc.focus.note.trim()) {
        lines.push(`- **Focus Cue:** ${this.doc.focus.note.trim()}`);
      }
      for (const group of focusedGroups) {
        const members = this.doc.nodes.filter((n) => n.groupId === group.id);
        lines.push(
          `- **Focused Group:** ${group.title} (id: \`${group.id}\`, ${members.length} ${
            members.length === 1 ? "member" : "members"
          })${group.description.trim() ? ` — Shared Context: ${group.description.trim()}` : ""}`,
        );
      }
      for (const node of focusedNodes) {
        const parentGroup = node.groupId ? this.doc.groups.find((g) => g.id === node.groupId) : null;
        lines.push(
          `- **Focused Node:** [${node.type}] ${node.title} (id: \`${node.id}\`)${
            parentGroup ? ` (in group "${parentGroup.title}")` : ""
          }`,
        );
      }
      lines.push("");
    }

    if (this.doc.nodes.length === 0 && this.doc.groups.length === 0 && this.doc.threads.length === 0) {
      lines.push("_The canvas is currently empty._");
      return lines.join("\n");
    }

    const groupedNodeIds = new Set<string>();
    for (const group of this.doc.groups) {
      const members = this.doc.nodes.filter((n) => n.groupId === group.id);
      for (const m of members) groupedNodeIds.add(m.id);
      const isFocused = this.doc.focus.groupIds.includes(group.id);
      const focusTag = isFocused ? " 🎯 FOCUSED" : "";
      lines.push(
        `## [GROUP] ${group.title} (id: \`${group.id}\`, ${members.length} ${
          members.length === 1 ? "item" : "items"
        }, ${group.collapsed ? "collapsed" : "expanded"})${focusTag}`,
      );
      lines.push(
        `- Bounds: (${Math.round(group.x)}, ${Math.round(group.y)}), Size: ${Math.round(group.width)}x${Math.round(group.height)}, Color: ${group.color}`,
      );
      if (group.description.trim()) {
        lines.push(`- **Shared Group Context (applies to all items below):** ${group.description.trim()}`);
      }
      lines.push("");
      for (const member of members) {
        this.appendNodeMarkdown(lines, member, "###");
      }
    }

    const ungroupedNodes = this.doc.nodes.filter((n) => !groupedNodeIds.has(n.id));
    for (const node of ungroupedNodes) {
      this.appendNodeMarkdown(lines, node, "##");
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
