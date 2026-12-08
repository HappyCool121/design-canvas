import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { nanoid } from "nanoid";
import {
  detectImageFormat,
  isValidImageBuffer,
  verifyImageBuffer,
  type SupportedImageFormat,
} from "./image-meta.js";
import {
  VIEWPORT_PRESET_SIZES,
  type AgentActivityEvent,
  type AuthorRole,
  type CanvasDocument,
  type CanvasFocus,
  type CanvasGroup,
  type CanvasNode,
  type CanvasVersionDetail,
  type CanvasVersionSummary,
  type CommentAnchor,
  type CommentMessage,
  type CommentThread,
  type CommentThreadStatus,
  type EntityConflictSummary,
  type FocusColor,
  type FocusRestrictionMode,
  type FocusSession,
  type GroupColor,
  type HistoryActionType,
  type ImageNode,
  type NoteColor,
  type NoteNode,
  type VersionCompareResult,
  type VideoNode,
  type ViewportPreset,
  type WebPreviewNode,
  type WebPreviewRenderMode,
  type WebPreviewSource,
} from "../shared/types.js";
import type {
  CreateCheckpointInput,
  CreateFocusSessionInput,
  CreateGroupInput,
  RevertVersionInput,
  SetFocusInput,
  ToggleFocusInput,
  ToggleFocusSessionInput,
  UpdateFocusSessionInput,
  UpdateGroupInput,
  UpdateNodeInput,
} from "../shared/schemas.js";
import {
  getCroppedPixelRect,
  normalizeImageCrop,
  remapPinForCropChange,
} from "../shared/crop.js";
import {
  ALLOWED_VIDEO_EXTENSIONS,
  VIDEO_EXT_TO_MIME,
  extractVideoFrameBuffer,
  extractVideoPoster,
  formatVideoTimestamp,
  hasValidVideoSignature,
  probeVideoMetadata,
  resolveVideoMimeAndExt,
} from "./video-meta.js";
import {
  HistoryManager,
  buildFullRevertDocument,
  buildSurgicalRevertDocument,
  computeDocumentChanges,
  type RevertSkippedConflict,
} from "./history.js";
import {
  HUMAN_ACTOR,
  SandboxError,
  assertCanCreate,
  assertCanManageFocusSession,
  assertCanMutateGroup,
  assertCanMutateNode,
  assertCanMutateThread,
  assertCanReadGroup,
  assertCanReadNode,
  assertCanReadThread,
  assertCanRenameCanvas,
  assertCanRevert,
  assertExclusiveLockAvailable,
  filterDocumentForActor,
  filterHistorySummariesForActor,
  findFocusSession,
  getSessionScope,
  resolveEffectiveFocusSession,
  toVersionActor,
  type ActorContext,
  type RevertTargetCheck,
} from "./sandbox.js";

const FORMAT_TO_IMAGE_META: Record<SupportedImageFormat, { mimeType: string; ext: string }> = {
  png: { mimeType: "image/png", ext: ".png" },
  jpeg: { mimeType: "image/jpeg", ext: ".jpg" },
  webp: { mimeType: "image/webp", ext: ".webp" },
  gif: { mimeType: "image/gif", ext: ".gif" },
  svg: { mimeType: "image/svg+xml", ext: ".svg" },
  avif: { mimeType: "image/avif", ext: ".avif" },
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

function createHttpError(message: string, statusCode: number): Error & { statusCode: number } {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = statusCode;
  return err;
}

function isPathInsideDir(realDir: string, realTarget: string): boolean {
  const rel = path.relative(realDir, realTarget);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

const FOCUS_COLOR_CYCLE: FocusColor[] = ["amber", "indigo", "emerald", "rose", "violet", "sky"];

const PREVIEW_LIFECYCLE_BRIDGE = `<style data-dc-bridge>html.dc-paused *,html.dc-paused *::before,html.dc-paused *::after{animation-play-state:paused!important;transition:none!important;}</style><script data-dc-bridge>(function(){if(window.__dcLifecycleInstalled)return;window.__dcLifecycleInstalled=true;var origRAF=window.requestAnimationFrame.bind(window);var origCAF=window.cancelAnimationFrame.bind(window);var paused=false;var nextId=1000000;var queued=new Map();window.requestAnimationFrame=function(cb){if(!paused)return origRAF(cb);var id=nextId++;queued.set(id,cb);return id;};window.cancelAnimationFrame=function(id){if(queued.has(id)){queued.delete(id);return;}origCAF(id);};window.addEventListener("message",function(ev){var d=ev&&ev.data;if(!d||d.type!=="design-canvas:set-active")return;var nextPaused=!d.active;if(nextPaused===paused)return;paused=nextPaused;document.documentElement.classList.toggle("dc-paused",paused);if(!paused&&queued.size>0){var cbs=Array.from(queued.values());queued.clear();for(var i=0;i<cbs.length;i++){origRAF(cbs[i]);}}});})();</script>`;

function createEmptyFocus(): CanvasFocus {
  return {
    nodeIds: [],
    groupIds: [],
    note: "",
    updatedAt: new Date().toISOString(),
  };
}

function createDefaultFocusSession(seed?: Partial<CanvasFocus>): FocusSession {
  const now = seed?.updatedAt || new Date().toISOString();
  return {
    id: "default",
    name: "Default",
    color: "amber",
    nodeIds: Array.isArray(seed?.nodeIds) ? [...seed.nodeIds] : [],
    groupIds: Array.isArray(seed?.groupIds) ? [...seed.groupIds] : [],
    note: typeof seed?.note === "string" ? seed.note : "",
    restrictionMode: "unrestricted",
    allowCreate: true,
    exclusiveWriteLock: false,
    assignedAgent: null,
    createdAt: now,
    updatedAt: now,
  };
}

function syncLegacyFocusProjection(doc: CanvasDocument): void {
  if (!Array.isArray(doc.focusSessions) || doc.focusSessions.length === 0) {
    const def = createDefaultFocusSession(doc.focus);
    doc.focusSessions = [def];
    doc.activeFocusSessionId = def.id;
  }
  const active =
    doc.focusSessions.find((s) => s.id === doc.activeFocusSessionId) ?? doc.focusSessions[0];
  doc.activeFocusSessionId = active.id;
  doc.focus = {
    nodeIds: [...active.nodeIds],
    groupIds: [...active.groupIds],
    note: active.note,
    updatedAt: active.updatedAt,
  };
}

export function createEmptyCanvasDocument(id = "default", name = "Untitled Design Board"): CanvasDocument {
  const defaultSession = createDefaultFocusSession();
  return {
    id,
    name,
    nextPinNumber: 1,
    nodes: [],
    groups: [],
    threads: [],
    focus: {
      nodeIds: [],
      groupIds: [],
      note: "",
      updatedAt: defaultSession.updatedAt,
    },
    focusSessions: [defaultSession],
    activeFocusSessionId: defaultSession.id,
    currentVersion: 1,
    stateRevision: 1,
    updatedAt: defaultSession.updatedAt,
  };
}

export function normalizeCanvasDocument(
  parsed: Partial<CanvasDocument> | null | undefined,
  fallbackId = "default",
  fallbackName = "Untitled Design Board",
): CanvasDocument {
  if (!parsed || typeof parsed !== "object") {
    return createEmptyCanvasDocument(fallbackId, fallbackName);
  }
  const nodes = Array.isArray(parsed.nodes) ? parsed.nodes : [];
  const groups = Array.isArray(parsed.groups) ? parsed.groups : [];
  const nodeIdSet = new Set(nodes.map((n) => n.id));
  const groupIdSet = new Set(groups.map((g) => g.id));
  const now = parsed.updatedAt || new Date().toISOString();

  let focusSessions: FocusSession[] = [];
  if (Array.isArray(parsed.focusSessions) && parsed.focusSessions.length > 0) {
    focusSessions = parsed.focusSessions.map((rawS, idx) => ({
      id: typeof rawS?.id === "string" && rawS.id.trim() ? rawS.id : idx === 0 ? "default" : nanoid(8),
      name: typeof rawS?.name === "string" && rawS.name.trim() ? rawS.name.trim() : `Focus ${idx + 1}`,
      color: FOCUS_COLOR_CYCLE.includes(rawS?.color as FocusColor)
        ? (rawS.color as FocusColor)
        : FOCUS_COLOR_CYCLE[idx % FOCUS_COLOR_CYCLE.length],
      nodeIds: Array.isArray(rawS?.nodeIds)
        ? Array.from(new Set(rawS.nodeIds.filter((id) => nodeIdSet.has(id))))
        : [],
      groupIds: Array.isArray(rawS?.groupIds)
        ? Array.from(new Set(rawS.groupIds.filter((id) => groupIdSet.has(id))))
        : [],
      note: typeof rawS?.note === "string" ? rawS.note : "",
      restrictionMode:
        rawS?.restrictionMode === "write-scoped" || rawS?.restrictionMode === "isolated"
          ? rawS.restrictionMode
          : "unrestricted",
      allowCreate: typeof rawS?.allowCreate === "boolean" ? rawS.allowCreate : true,
      exclusiveWriteLock: Boolean(rawS?.exclusiveWriteLock),
      assignedAgent:
        typeof rawS?.assignedAgent === "string" && rawS.assignedAgent.trim() ? rawS.assignedAgent.trim() : null,
      createdAt: rawS?.createdAt || now,
      updatedAt: rawS?.updatedAt || now,
    }));
  } else {
    const rawFocus = parsed.focus;
    const migrated = createDefaultFocusSession({
      nodeIds: Array.isArray(rawFocus?.nodeIds)
        ? Array.from(new Set(rawFocus.nodeIds.filter((id) => nodeIdSet.has(id))))
        : [],
      groupIds: Array.isArray(rawFocus?.groupIds)
        ? Array.from(new Set(rawFocus.groupIds.filter((id) => groupIdSet.has(id))))
        : [],
      note: typeof rawFocus?.note === "string" ? rawFocus.note : "",
      updatedAt: rawFocus?.updatedAt || now,
    });
    focusSessions = [migrated];
  }

  const activeId =
    typeof parsed.activeFocusSessionId === "string" &&
    focusSessions.some((s) => s.id === parsed.activeFocusSessionId)
      ? parsed.activeFocusSessionId
      : focusSessions[0].id;

  const currentVersion = typeof parsed.currentVersion === "number" ? parsed.currentVersion : 1;
  const parsedStateRev =
    typeof parsed.stateRevision === "number" && Number.isFinite(parsed.stateRevision) && parsed.stateRevision >= 1
      ? Math.floor(parsed.stateRevision)
      : 1;

  const doc: CanvasDocument = {
    id: typeof parsed.id === "string" && parsed.id.trim() && parsed.id !== "__new__" ? parsed.id.trim() : fallbackId,
    name: typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : fallbackName,
    nextPinNumber:
      typeof parsed.nextPinNumber === "number" ? parsed.nextPinNumber : (parsed.threads?.length || 0) + 1,
    nodes,
    groups,
    threads: Array.isArray(parsed.threads) ? parsed.threads : [],
    focus: createEmptyFocus(),
    focusSessions,
    activeFocusSessionId: activeId,
    currentVersion,
    stateRevision: Math.max(1, currentVersion, parsedStateRev),
    updatedAt: now,
  };
  syncLegacyFocusProjection(doc);
  return doc;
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
  public readonly boardId: string;
  public readonly dataDir: string;
  public readonly assetsDir: string;
  public readonly history: HistoryManager;
  private readonly docPath: string;
  private readonly defaultName: string;
  private readonly events = new EventEmitter();
  private doc: CanvasDocument;
  private disposed = false;
  private allowedImportRoots: string[] = [];
  private readonly revertIdempotencyCache = new Map<
    string,
    {
      mode: "full" | "surgical";
      targets: RevertTargetCheck[];
      version: CanvasVersionSummary;
      affectedWebPreviewIds: string[];
      skippedConflicts: RevertSkippedConflict[];
      conflicts: RevertSkippedConflict[];
    }
  >();

  public dispose(): void {
    this.disposed = true;
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  public setAllowedImportRoots(roots: string[]): void {
    this.allowedImportRoots = roots
      .map((r) => r.trim())
      .filter((r) => r.length > 0)
      .map((r) => path.resolve(r));
  }

  constructor(
    dataDir?: string,
    options?: { boardId?: string; defaultName?: string; allowedImportRoots?: string[] },
  ) {
    this.boardId = options?.boardId?.trim() || "default";
    this.defaultName = options?.defaultName?.trim() || "Untitled Design Board";
    this.dataDir = path.resolve(dataDir || process.env.CANVAS_DATA_DIR || path.join(process.cwd(), "data"));
    this.assetsDir = path.join(this.dataDir, "assets");
    this.docPath = path.join(this.dataDir, "canvas.json");
    if (options?.allowedImportRoots) {
      this.setAllowedImportRoots(options.allowedImportRoots);
    }
    fs.mkdirSync(this.assetsDir, { recursive: true });
    this.history = new HistoryManager(this.dataDir);
    this.doc = this.loadFromDisk();
    const baseline = this.history.ensureBaseline(this.doc);
    if (this.doc.currentVersion !== baseline.version) {
      this.doc.currentVersion = baseline.version;
      this.doc.stateRevision = Math.max(1, this.doc.stateRevision ?? 1, baseline.version);
      this.saveToDisk(this.doc);
    } else if (typeof this.doc.stateRevision !== "number" || this.doc.stateRevision < this.doc.currentVersion) {
      this.doc.stateRevision = Math.max(1, this.doc.currentVersion);
      this.saveToDisk(this.doc);
    }
  }

  private loadFromDisk(): CanvasDocument {
    if (!fs.existsSync(this.docPath)) {
      const initial = createEmptyCanvasDocument(this.boardId, this.defaultName);
      this.saveToDisk(initial);
      return initial;
    }
    try {
      const raw = fs.readFileSync(this.docPath, "utf-8");
      const parsed = JSON.parse(raw) as Partial<CanvasDocument>;
      return normalizeCanvasDocument(parsed, this.boardId, this.defaultName);
    } catch {
      const fallback = createEmptyCanvasDocument(this.boardId, this.defaultName);
      this.saveToDisk(fallback);
      return fallback;
    }
  }

  /**
   * Synchronizes an externally loaded or edited CanvasDocument (e.g. from an Orca .canvas.json
   * custom editor session or disk edit) into this live store without creating noisy no-op versions.
   * Never regresses `currentVersion`, and records an external-sync history entry whenever
   * incoming content actually differs from the live document.
   */
  public hydrateDocument(incoming: Partial<CanvasDocument>, options?: { recordHistory?: boolean }): CanvasDocument {
    if (this.disposed) {
      throw createHttpError(`Canvas store "${this.boardId}" has been disposed.`, 409);
    }
    const normalized = normalizeCanvasDocument(incoming, this.boardId, this.defaultName);
    const beforeDoc = structuredClone(this.doc);
    const changes = computeDocumentChanges(beforeDoc, normalized);
    if (changes.length === 0) {
      return this.getCanvas();
    }
    const floorVersion = Math.max(this.doc.currentVersion, normalized.currentVersion || 1);
    const prevStateRevision = Math.max(1, this.doc.stateRevision ?? this.doc.currentVersion ?? 1);
    const incomingStateRevision = Math.max(1, normalized.stateRevision ?? normalized.currentVersion ?? 1);
    this.doc = normalized;
    this.doc.currentVersion = floorVersion;
    if (options?.recordHistory === false) {
      this.doc.stateRevision = Math.max(prevStateRevision, incomingStateRevision, floorVersion) + 1;
      this.doc.updatedAt = normalized.updatedAt || new Date().toISOString();
      syncLegacyFocusProjection(this.doc);
      this.saveToDisk(this.doc);
      const snapshot = structuredClone(this.doc);
      this.events.emit("change", snapshot);
      return snapshot;
    }
    this.doc.stateRevision = Math.max(prevStateRevision, incomingStateRevision);
    return this.commit(beforeDoc, {
      action: "node:updated",
      actor: HUMAN_ACTOR,
      summary: `Synced external edit to "${normalized.name}"`,
      minVersion: floorVersion + 1,
    }).doc;
  }

  private assertExpectedVersion(expectedVersion?: number): void {
    if (expectedVersion === undefined) return;
    if (this.doc.currentVersion === expectedVersion) return;
    let diffHint = "";
    try {
      const cmp = this.compareVersions(expectedVersion, this.doc.currentVersion);
      const actors = cmp.actors.length > 0 ? ` by ${cmp.actors.join(", ")}` : "";
      diffHint = ` Intervening changes${actors}: ${cmp.summary}. Call get_canvas or compare_versions(${expectedVersion}, ${this.doc.currentVersion}) before retrying.`;
    } catch {
      diffHint = " Call get_canvas to refresh before retrying.";
    }
    throw new SandboxError(
      `Version conflict: expected canvas v${expectedVersion}, but current board "${this.doc.name}" is at v${this.doc.currentVersion}.${diffHint}`,
      409,
      "VERSION_CONFLICT",
    );
  }

  private saveToDisk(doc: CanvasDocument): void {
    if (this.disposed) return;
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmpPath = `${this.docPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(doc, null, 2), "utf-8");
    fs.renameSync(tmpPath, this.docPath);
  }

  private commit(
    beforeDoc: CanvasDocument,
    meta: {
      action: HistoryActionType;
      actor?: ActorContext;
      summary?: string;
      details?: string;
      checkpointLabel?: string;
      forceRecord?: boolean;
      revertedFromVersion?: number;
      revertScope?: "full" | "surgical";
      minVersion?: number;
    },
  ): { doc: CanvasDocument; version: CanvasVersionSummary | null } {
    if (this.disposed) {
      throw createHttpError(`Canvas store "${this.boardId}" has been disposed.`, 409);
    }
    syncLegacyFocusProjection(this.doc);
    this.doc.updatedAt = new Date().toISOString();

    const versionActor = toVersionActor(this.doc, meta.actor ?? HUMAN_ACTOR);
    const recorded = this.history.recordVersion({
      beforeDoc,
      afterDoc: this.doc,
      action: meta.action,
      actor: versionActor,
      summary: meta.summary,
      details: meta.details,
      checkpointLabel: meta.checkpointLabel,
      forceRecord: meta.forceRecord,
      revertedFromVersion: meta.revertedFromVersion,
      revertScope: meta.revertScope,
      minVersion: meta.minVersion,
    });

    if (recorded) {
      this.doc.currentVersion = recorded.version;
    }
    const prevStateRevision = Math.max(
      1,
      beforeDoc.stateRevision ?? beforeDoc.currentVersion ?? 1,
      this.doc.stateRevision ?? 1,
    );
    this.doc.stateRevision = Math.max(prevStateRevision + 1, this.doc.currentVersion);

    this.saveToDisk(this.doc);
    const snapshot = structuredClone(this.doc);
    this.events.emit("change", snapshot);
    if (recorded) {
      this.events.emit("history", {
        latestVersion: recorded,
        totalVersions: this.history.getTotalCount(),
      });
    }
    return { doc: snapshot, version: recorded };
  }

  public onChange(listener: (doc: CanvasDocument) => void): () => void {
    this.events.on("change", listener);
    return () => this.events.off("change", listener);
  }

  public onActivity(listener: (activity: AgentActivityEvent) => void): () => void {
    this.events.on("activity", listener);
    return () => this.events.off("activity", listener);
  }

  public onHistory(
    listener: (payload: { latestVersion: CanvasVersionSummary; totalVersions: number }) => void,
  ): () => void {
    this.events.on("history", listener);
    return () => this.events.off("history", listener);
  }

  public emitAgentActivity(
    action: string,
    detail: string,
    extra?: {
      nodeId?: string;
      groupId?: string;
      threadId?: string;
      agentName?: string;
      actorId?: string;
      actor?: ActorContext;
      focusSessionId?: string;
      focusSessionName?: string;
      version?: number;
    },
  ): AgentActivityEvent {
    const actorId = extra?.actorId ?? extra?.actor?.principalId;
    const activity: AgentActivityEvent = {
      id: nanoid(10),
      action,
      detail,
      nodeId: extra?.nodeId,
      groupId: extra?.groupId,
      threadId: extra?.threadId,
      agentName: extra?.agentName ?? extra?.actor?.agentName,
      ...(actorId ? { actorId } : {}),
      focusSessionId: extra?.focusSessionId,
      focusSessionName: extra?.focusSessionName,
      version: extra?.version ?? this.doc.currentVersion,
      timestamp: new Date().toISOString(),
    };
    this.events.emit("activity", activity);
    return activity;
  }

  public getCanvas(actor?: ActorContext): CanvasDocument {
    return filterDocumentForActor(this.doc, actor);
  }

  public getScopedCanvas(actor?: ActorContext): CanvasDocument {
    return filterDocumentForActor(this.doc, actor);
  }

  public getNode(nodeId: string, actor?: ActorContext): CanvasNode | undefined {
    assertCanReadNode(this.doc, actor, nodeId);
    const found = this.doc.nodes.find((n) => n.id === nodeId);
    return found ? structuredClone(found) : undefined;
  }

  public getGroup(groupId: string, actor?: ActorContext): CanvasGroup | undefined {
    assertCanReadGroup(this.doc, actor, groupId);
    const found = this.doc.groups.find((g) => g.id === groupId);
    return found ? structuredClone(found) : undefined;
  }

  public getNodesInGroup(groupId: string, actor?: ActorContext): CanvasNode[] {
    assertCanReadGroup(this.doc, actor, groupId);
    return this.doc.nodes
      .filter((n) => n.groupId === groupId)
      .map((n) => structuredClone(n));
  }

  public getFocus(actor?: ActorContext): CanvasFocus {
    const session = this.getActiveFocusSession(actor);
    if (!session) return createEmptyFocus();
    return {
      nodeIds: [...session.nodeIds],
      groupIds: [...session.groupIds],
      note: session.note,
      updatedAt: session.updatedAt,
    };
  }

  public listFocusSessions(actor?: ActorContext): {
    focusSessions: FocusSession[];
    activeFocusSessionId: string | null;
  } {
    if (actor && actor.role === "agent") {
      const resolved = resolveEffectiveFocusSession(this.doc, actor);
      if (resolved?.restrictionMode === "isolated") {
        return {
          focusSessions: [structuredClone(resolved)],
          activeFocusSessionId: resolved.id,
        };
      }
    }
    return {
      focusSessions: structuredClone(this.doc.focusSessions),
      activeFocusSessionId: this.doc.activeFocusSessionId,
    };
  }

  public getFocusSession(ref?: string | null, actor?: ActorContext): FocusSession | null {
    if (actor && actor.role === "agent") {
      const bound = resolveEffectiveFocusSession(this.doc, actor);
      if (bound?.restrictionMode === "isolated") {
        if (!ref) return structuredClone(bound);
        const requested = findFocusSession(this.doc, ref);
        if (!requested || requested.id !== bound.id) {
          throw new SandboxError(
            `Access denied: focus session "${ref}" is outside isolated focus session "${bound.name}".`,
            403,
            "SANDBOX_READ_DENIED",
            bound,
          );
        }
        return structuredClone(bound);
      }
      if (!ref && bound) {
        return structuredClone(bound);
      }
    }
    const found = ref ? findFocusSession(this.doc, ref) : this.getActiveFocusSession();
    return found ? structuredClone(found) : null;
  }

  public getActiveFocusSession(actor?: ActorContext): FocusSession | null {
    if (actor && actor.role === "agent") {
      const resolved = resolveEffectiveFocusSession(this.doc, actor);
      if (resolved) return structuredClone(resolved);
    }
    const active =
      this.doc.focusSessions.find((s) => s.id === this.doc.activeFocusSessionId) ??
      this.doc.focusSessions[0] ??
      null;
    return active ? structuredClone(active) : null;
  }

  public getFocusSessionsForNode(nodeId: string): FocusSession[] {
    const node = this.doc.nodes.find((n) => n.id === nodeId);
    return this.doc.focusSessions
      .filter(
        (s) =>
          s.nodeIds.includes(nodeId) ||
          Boolean(node?.groupId && s.groupIds.includes(node.groupId)),
      )
      .map((s) => structuredClone(s));
  }

  public getFocusSessionsForGroup(groupId: string): FocusSession[] {
    return this.doc.focusSessions
      .filter((s) => s.groupIds.includes(groupId))
      .map((s) => structuredClone(s));
  }

  public getThread(threadId: string, actor?: ActorContext): CommentThread | undefined {
    assertCanReadThread(this.doc, actor, threadId);
    const found = this.doc.threads.find((t) => t.id === threadId);
    return found ? structuredClone(found) : undefined;
  }

  private lstatExists(targetPath: string): boolean {
    try {
      fs.lstatSync(targetPath);
      return true;
    } catch {
      return false;
    }
  }

  public resolveContainedAssetPath(fileName: string): string {
    const safeName = path.basename(fileName);
    const candidate = path.join(this.assetsDir, safeName);
    const resolvedDir = path.resolve(this.assetsDir);
    const resolvedCandidate = path.resolve(candidate);
    if (!isPathInsideDir(resolvedDir, resolvedCandidate)) {
      throw createHttpError(`Asset path escapes board assets directory: ${safeName}`, 403);
    }
    const existsOnDisk = fs.existsSync(candidate) || this.lstatExists(candidate);
    if (!existsOnDisk) {
      return resolvedCandidate;
    }
    const realAssetsDir = fs.realpathSync(this.assetsDir);
    let realTarget: string;
    try {
      realTarget = fs.realpathSync(candidate);
    } catch {
      throw createHttpError(`Asset symlink could not be resolved safely: ${safeName}`, 403);
    }
    if (!isPathInsideDir(realAssetsDir, realTarget)) {
      throw createHttpError(`Asset symlink escapes board assets directory: ${safeName}`, 403);
    }
    return realTarget;
  }

  public openContainedAssetFd(filename: string): {
    fd: number;
    diskPath: string;
    stat: fs.Stats;
    fileKey: string;
  } {
    const safeName = path.basename(filename);
    const diskPath = this.resolveContainedAssetPath(safeName);
    if (!fs.existsSync(diskPath)) {
      throw createHttpError(`Asset not found: ${safeName}`, 404);
    }
    const fd = fs.openSync(diskPath, "r");
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) {
        throw createHttpError(`Asset is not a regular file: ${safeName}`, 403);
      }
      const realAssetsDir = fs.realpathSync(this.assetsDir);
      const realDiskPath = fs.realpathSync(diskPath);
      if (!isPathInsideDir(realAssetsDir, realDiskPath)) {
        throw createHttpError(`Asset symlink escapes board assets directory: ${safeName}`, 403);
      }
      const pathStat = fs.statSync(realDiskPath);
      if (pathStat.dev !== stat.dev || pathStat.ino !== stat.ino) {
        throw createHttpError(`Asset changed concurrently during open: ${safeName}`, 409);
      }
      const fileKey = `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.size}`;
      return { fd, diskPath: realDiskPath, stat, fileKey };
    } catch (err) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failure
      }
      throw err;
    }
  }

  public readContainedAssetBuffer(filename: string): {
    buffer: Buffer;
    diskPath: string;
    stat: fs.Stats;
    fileKey: string;
  } {
    const opened = this.openContainedAssetFd(filename);
    try {
      const size = opened.stat.size;
      const buf = Buffer.allocUnsafe(size);
      let offset = 0;
      while (offset < size) {
        const bytesRead = fs.readSync(opened.fd, buf, offset, size - offset, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      return {
        buffer: offset === size ? buf : buf.subarray(0, offset),
        diskPath: opened.diskPath,
        stat: opened.stat,
        fileKey: opened.fileKey,
      };
    } finally {
      try {
        fs.closeSync(opened.fd);
      } catch {
        // Ignore close failure
      }
    }
  }

  public getAssetDiskPath(node: ImageNode | VideoNode): string {
    const fileName = path.basename(node.assetUrl);
    return this.resolveContainedAssetPath(fileName);
  }

  public getPosterDiskPath(node: VideoNode): string | null {
    if (!node.posterUrl) return null;
    const fileName = path.basename(node.posterUrl);
    return this.resolveContainedAssetPath(fileName);
  }

  /**
   * P1-06: Opens the video via a verified contained descriptor, stages bytes into a private
   * temporary file from that verified FD (never reopening the asset path), runs ffmpeg on the
   * staged copy, and deletes the temporary directory in `finally`.
   */
  public async extractContainedVideoFrame(node: VideoNode, timestampSec = 0): Promise<Buffer | null> {
    const safeName = path.basename(node.assetUrl.split("?")[0]);
    const opened = this.openContainedAssetFd(safeName);
    let tmpDir: string | null = null;
    let fdClosed = false;
    const closeOpened = () => {
      if (fdClosed) return;
      fdClosed = true;
      try {
        fs.closeSync(opened.fd);
      } catch {
        // Ignore close error
      }
    };
    try {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-video-stage-"));
      try {
        fs.chmodSync(tmpDir, 0o700);
      } catch {
        // Best-effort on non-POSIX filesystems
      }
      const rawExt = path.extname(safeName).toLowerCase();
      const safeExt = ALLOWED_VIDEO_EXTENSIONS.has(rawExt) ? rawExt : ".mp4";
      const stagedPath = path.join(tmpDir, `input${safeExt}`);
      const outFd = fs.openSync(stagedPath, "wx", 0o600);
      try {
        const chunkSize = 256 * 1024;
        const buf = Buffer.allocUnsafe(chunkSize);
        let position = 0;
        while (true) {
          const bytesRead = fs.readSync(opened.fd, buf, 0, chunkSize, position);
          if (bytesRead <= 0) break;
          let written = 0;
          while (written < bytesRead) {
            const n = fs.writeSync(outFd, buf, written, bytesRead - written);
            if (n <= 0) break;
            written += n;
          }
          position += bytesRead;
        }
      } finally {
        fs.closeSync(outFd);
      }
      closeOpened();
      return await extractVideoFrameBuffer(stagedPath, timestampSec);
    } finally {
      closeOpened();
      if (tmpDir) {
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {
          // Best-effort temp cleanup
        }
      }
    }
  }

  public resolveContainedImportPath(filePath: string, kindLabel = "Import"): { realPath: string; stat: fs.Stats } {
    const rawResolved = path.resolve(filePath);
    if (!fs.existsSync(rawResolved)) {
      throw createHttpError(`${kindLabel} file not found: ${rawResolved}`, 404);
    }
    const lstat = fs.lstatSync(rawResolved);
    if (!lstat.isFile() && !lstat.isSymbolicLink()) {
      throw createHttpError(`${kindLabel} path is not a regular file: ${rawResolved}`, 400);
    }
    let realPath: string;
    try {
      realPath = fs.realpathSync(rawResolved);
    } catch {
      throw createHttpError(`${kindLabel} path cannot be resolved: ${rawResolved}`, 400);
    }
    const stat = fs.statSync(realPath);
    if (!stat.isFile()) {
      throw createHttpError(`${kindLabel} path is not a regular file: ${realPath}`, 400);
    }

    const envRootRaw = process.env.CANVAS_IMPORT_ROOT?.trim() || "";
    const envImportRoots = envRootRaw
      ? envRootRaw
          .split(path.delimiter)
          .map((r) => r.trim())
          .filter(Boolean)
      : [];
    const configuredRoots = [...this.allowedImportRoots, ...envImportRoots];
    if (configuredRoots.length > 0) {
      const resolvedRoots: string[] = [];
      for (const root of configuredRoots) {
        try {
          resolvedRoots.push(fs.realpathSync(path.resolve(root)));
        } catch {
          // Ignore individual missing roots unless none resolve
        }
      }
      if (resolvedRoots.length === 0) {
        throw createHttpError(`Configured CANVAS_IMPORT_ROOT does not exist: ${envRootRaw || configuredRoots[0]}`, 403);
      }
      const allowed = resolvedRoots.some((realRoot) => isPathInsideDir(realRoot, realPath));
      if (!allowed) {
        const label = envImportRoots.length > 0 ? "CANVAS_IMPORT_ROOT" : "allowed import roots";
        throw createHttpError(`${kindLabel} path "${realPath}" is outside allowed ${label}`, 403);
      }
    }
    return { realPath, stat };
  }

  private resolveValidatedImportFile(filePath: string, kindLabel: string): { realPath: string; stat: fs.Stats } {
    return this.resolveContainedImportPath(filePath, kindLabel);
  }

  private cleanupNodeAssets(node: CanvasNode): void {
    if (node.type === "image" || node.type === "video") {
      const fileName = path.basename(node.assetUrl);
      this.history.archiveAssetFile(this.assetsDir, fileName);
    }
    if (node.type === "video" && node.posterUrl) {
      const posterName = path.basename(node.posterUrl);
      this.history.archiveAssetFile(this.assetsDir, posterName);
    }
  }

  private pruneDeletedEntityFromAllFocusSessions(opts: { nodeIds?: string[]; groupIds?: string[] }): void {
    const removeNodes = new Set(opts.nodeIds ?? []);
    const removeGroups = new Set(opts.groupIds ?? []);
    const now = new Date().toISOString();
    for (const session of this.doc.focusSessions) {
      let changed = false;
      if (removeNodes.size > 0 && session.nodeIds.some((id) => removeNodes.has(id))) {
        session.nodeIds = session.nodeIds.filter((id) => !removeNodes.has(id));
        changed = true;
      }
      if (removeGroups.size > 0 && session.groupIds.some((id) => removeGroups.has(id))) {
        session.groupIds = session.groupIds.filter((id) => !removeGroups.has(id));
        changed = true;
      }
      if (changed) {
        session.updatedAt = now;
      }
    }
  }

  private autoJoinFocusSession(
    sessionId: string | null,
    target: { nodeId?: string; groupId?: string },
  ): void {
    if (!sessionId) return;
    const session = this.doc.focusSessions.find((s) => s.id === sessionId);
    if (!session) return;
    const now = new Date().toISOString();
    if (target.nodeId && !session.nodeIds.includes(target.nodeId)) {
      session.nodeIds.push(target.nodeId);
      session.updatedAt = now;
    }
    if (target.groupId && !session.groupIds.includes(target.groupId)) {
      session.groupIds.push(target.groupId);
      session.updatedAt = now;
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

  public renameCanvas(name: string, actor?: ActorContext, expectedVersion?: number): CanvasDocument {
    assertCanRenameCanvas(this.doc, actor);
    this.assertExpectedVersion(expectedVersion);
    const beforeDoc = structuredClone(this.doc);
    this.doc.name = name.trim();
    return this.commit(beforeDoc, { action: "canvas:renamed", actor }).doc;
  }

  public async addImageNodeFromBuffer(
    params: {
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
      createdByName?: string;
      isCancelled?: () => boolean;
    },
    actor?: ActorContext,
    options?: { isCancelled?: () => boolean },
  ): Promise<ImageNode> {
    const isCancelled = params.isCancelled ?? options?.isCancelled;
    const checkCancelled = () => {
      if (isCancelled?.()) {
        throw createHttpError("Upload cancelled", 499);
      }
    };
    checkCancelled();
    if (this.disposed) {
      throw createHttpError(`Canvas store "${this.boardId}" has been disposed.`, 409);
    }
    const effectiveActor: ActorContext =
      actor ?? {
        role: params.createdBy ?? "human",
        agentName: params.createdByName,
        isHardBound: false,
      };
    const { autoAddToSessionId } = assertCanCreate(this.doc, effectiveActor, {
      kind: "node",
      groupId: params.groupId,
    });

    const detectedFormat = detectImageFormat(params.buffer);
    if (!detectedFormat || !isValidImageBuffer(params.buffer)) {
      throw createHttpError(
        `Uploaded image "${params.filename}" does not contain a valid supported image header (supported: png, jpg, webp, gif, avif, svg).`,
        400,
      );
    }

    let verified: Awaited<ReturnType<typeof verifyImageBuffer>>;
    try {
      verified = await verifyImageBuffer(params.buffer);
    } catch (err) {
      throw createHttpError(
        `Uploaded image "${params.filename}" failed decode verification: ${err instanceof Error ? err.message : String(err)}`,
        400,
      );
    }

    checkCancelled();
    if (this.disposed) {
      throw createHttpError(`Canvas store "${this.boardId}" was disposed before image import could commit.`, 409);
    }
    const liveGroupId =
      params.groupId && this.doc.groups.some((g) => g.id === params.groupId) ? params.groupId : null;
    const { autoAddToSessionId: liveAutoAddToSessionId } = assertCanCreate(this.doc, effectiveActor, {
      kind: "node",
      groupId: liveGroupId,
    });

    const { mimeType, ext } = FORMAT_TO_IMAGE_META[verified.format];
    const assetId = nanoid(12);
    const storedFileName = `${assetId}${ext}`;
    const fullPath = path.join(this.assetsDir, storedFileName);

    checkCancelled();
    fs.writeFileSync(fullPath, params.buffer);
    try {
      checkCancelled();
      const naturalWidth = verified.width;
      const naturalHeight = verified.height;

      const fitted = fitInitialCanvasSize(naturalWidth, naturalHeight);
      const width = params.width ?? fitted.width;
      const height = params.height ?? fitted.height;
      const suggested = this.suggestPlacement(width);
      const now = new Date().toISOString();
      const baseName = path.basename(params.filename, path.extname(params.filename)) || "Image";
      const createdBy = params.createdBy ?? effectiveActor.role;

      checkCancelled();
      const beforeDoc = structuredClone(this.doc);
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
        ...(liveGroupId ? { groupId: liveGroupId } : {}),
        createdBy,
        createdByName: params.createdByName || effectiveActor.agentName || defaultAuthorName(createdBy),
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
      this.autoJoinFocusSession(liveAutoAddToSessionId ?? autoAddToSessionId, { nodeId: node.id });
      this.commit(beforeDoc, { action: "node:created", actor: effectiveActor });
      return structuredClone(node);
    } catch (err) {
      if (fs.existsSync(fullPath)) {
        try {
          fs.unlinkSync(fullPath);
        } catch {
          // Best-effort cleanup of written asset on cancellation or commit failure
        }
      }
      throw err;
    }
  }

  public async addImageNodeFromPath(
    params: {
      filePath: string;
      title?: string;
      description?: string;
      x?: number;
      y?: number;
      width?: number;
      height?: number;
      groupId?: string | null;
      createdBy?: AuthorRole;
      createdByName?: string;
      isCancelled?: () => boolean;
    },
    actor?: ActorContext,
    options?: { isCancelled?: () => boolean },
  ): Promise<ImageNode> {
    const isCancelled = params.isCancelled ?? options?.isCancelled;
    if (isCancelled?.()) {
      throw createHttpError("Upload cancelled", 499);
    }
    const { realPath, stat } = this.resolveValidatedImportFile(params.filePath, "Image");
    if (stat.size > 50 * 1024 * 1024) {
      throw createHttpError(`Image file exceeds maximum allowed size of 50 MiB`, 400);
    }
    const filename = path.basename(realPath);
    const ext = path.extname(filename).toLowerCase();
    const mimeType = EXT_TO_MIME[ext];
    if (!mimeType) {
      throw createHttpError(
        `Unsupported image file extension "${ext || "(none)"}". Allowed: ${Object.keys(EXT_TO_MIME).join(", ")}`,
        400,
      );
    }
    const fd = fs.openSync(realPath, "r");
    let buffer: Buffer;
    try {
      const fdStat = fs.fstatSync(fd);
      if (!fdStat.isFile() || fdStat.dev !== stat.dev || fdStat.ino !== stat.ino) {
        throw createHttpError(`Image file changed concurrently during import: ${filename}`, 409);
      }
      if (fdStat.size > 50 * 1024 * 1024) {
        throw createHttpError(`Image file exceeds maximum allowed size of 50 MiB`, 400);
      }
      const raw = Buffer.allocUnsafe(fdStat.size);
      let offset = 0;
      while (offset < fdStat.size) {
        const bytesRead = fs.readSync(fd, raw, offset, fdStat.size - offset, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      buffer = offset === fdStat.size ? raw : raw.subarray(0, offset);
    } finally {
      fs.closeSync(fd);
    }
    if (!isValidImageBuffer(buffer)) {
      throw createHttpError(`File "${filename}" does not contain a valid image header`, 400);
    }
    return this.addImageNodeFromBuffer(
      {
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
        createdByName: params.createdByName,
        isCancelled,
      },
      actor,
      options,
    );
  }

  public async addVideoNodeFromFile(
    params: {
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
      createdByName?: string;
      isCancelled?: () => boolean;
    },
    actor?: ActorContext,
    options?: { isCancelled?: () => boolean },
  ): Promise<VideoNode> {
    const isCancelled = params.isCancelled ?? options?.isCancelled;
    if (isCancelled?.()) {
      throw createHttpError("Upload cancelled", 499);
    }
    if (this.disposed) {
      throw createHttpError(`Canvas store "${this.boardId}" has been disposed.`, 409);
    }
    const effectiveActor: ActorContext =
      actor ?? {
        role: params.createdBy ?? "human",
        agentName: params.createdByName,
        isHardBound: false,
      };
    const { autoAddToSessionId } = assertCanCreate(this.doc, effectiveActor, {
      kind: "node",
      groupId: params.groupId,
    });

    const stat = fs.statSync(params.sourceFilePath);
    const headerBuf = Buffer.alloc(Math.min(stat.size, 64));
    const fd = fs.openSync(params.sourceFilePath, "r");
    try {
      fs.readSync(fd, headerBuf, 0, headerBuf.length, 0);
    } finally {
      fs.closeSync(fd);
    }
    if (!hasValidVideoSignature(headerBuf)) {
      throw createHttpError(
        `Uploaded video "${params.filename}" does not contain a valid supported video container header`,
        400,
      );
    }

    const { mimeType, ext } = resolveVideoMimeAndExt(params.mimeType, params.filename, headerBuf);
    if (!ALLOWED_VIDEO_EXTENSIONS.has(ext)) {
      throw createHttpError(`Unsupported video extension "${ext}"`, 400);
    }
    const assetId = nanoid(12);
    const storedFileName = `${assetId}${ext}`;
    const fullPath = path.join(this.assetsDir, storedFileName);

    fs.copyFileSync(params.sourceFilePath, fullPath);
    return this.finalizeVideoNode(
      {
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
        createdByName: params.createdByName,
        isCancelled,
      },
      effectiveActor,
      autoAddToSessionId,
    );
  }

  public async addVideoNodeFromBuffer(
    params: {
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
      createdByName?: string;
      isCancelled?: () => boolean;
    },
    actor?: ActorContext,
    options?: { isCancelled?: () => boolean },
  ): Promise<VideoNode> {
    const isCancelled = params.isCancelled ?? options?.isCancelled;
    if (isCancelled?.()) {
      throw createHttpError("Upload cancelled", 499);
    }
    if (this.disposed) {
      throw createHttpError(`Canvas store "${this.boardId}" has been disposed.`, 409);
    }
    const effectiveActor: ActorContext =
      actor ?? {
        role: params.createdBy ?? "human",
        agentName: params.createdByName,
        isHardBound: false,
      };
    const { autoAddToSessionId } = assertCanCreate(this.doc, effectiveActor, {
      kind: "node",
      groupId: params.groupId,
    });

    if (!hasValidVideoSignature(params.buffer)) {
      throw createHttpError(
        `Uploaded video "${params.filename}" does not contain a valid supported video container header`,
        400,
      );
    }

    const { mimeType, ext } = resolveVideoMimeAndExt(params.mimeType, params.filename, params.buffer);
    if (!ALLOWED_VIDEO_EXTENSIONS.has(ext)) {
      throw createHttpError(`Unsupported video extension "${ext}"`, 400);
    }
    const assetId = nanoid(12);
    const storedFileName = `${assetId}${ext}`;
    const fullPath = path.join(this.assetsDir, storedFileName);

    fs.writeFileSync(fullPath, params.buffer);
    return this.finalizeVideoNode(
      {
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
        createdByName: params.createdByName,
        isCancelled,
      },
      effectiveActor,
      autoAddToSessionId,
    );
  }

  private async finalizeVideoNode(
    params: {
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
      createdByName?: string;
      isCancelled?: () => boolean;
    },
    actor: ActorContext,
    _initialAutoAddToSessionId: string | null,
  ): Promise<VideoNode> {
    const posterFileName = `${params.assetId}-poster.png`;
    const posterPath = path.join(this.assetsDir, posterFileName);
    const cleanupWrittenMedia = () => {
      for (const filePath of [params.fullPath, posterPath]) {
        if (filePath && fs.existsSync(filePath)) {
          try {
            fs.unlinkSync(filePath);
          } catch {
            // Best-effort temp media cleanup
          }
        }
      }
    };
    const checkCancelled = () => {
      if (params.isCancelled?.()) {
        throw createHttpError("Upload cancelled", 499);
      }
    };

    try {
      checkCancelled();
      const probed = await probeVideoMetadata(params.fullPath);
      checkCancelled();
      if (probed.probeStatus === "invalid_media") {
        throw createHttpError("Invalid or corrupt video file: no decodable video stream found.", 400);
      }
      const naturalWidth = probed.width ?? params.naturalWidth ?? 1280;
      const naturalHeight = probed.height ?? params.naturalHeight ?? 720;
      const duration = probed.duration ?? params.duration ?? 0;

      const hasPoster = await extractVideoPoster(
        params.fullPath,
        posterPath,
        duration > 1 ? Math.min(1, duration * 0.15) : 0,
      );
      checkCancelled();

      // Revalidate liveness, target group existence, and live focus/lock authorization
      // immediately before mutating the document or committing history.
      if (this.disposed) {
        throw createHttpError(
          `Canvas store "${this.boardId}" was disposed before video import could commit.`,
          409,
        );
      }

      const liveGroupId =
        params.groupId && this.doc.groups.some((g) => g.id === params.groupId) ? params.groupId : null;

      const { autoAddToSessionId: liveAutoAddToSessionId } = assertCanCreate(this.doc, actor, {
        kind: "node",
        groupId: liveGroupId,
      });

      const fitted = fitInitialCanvasSize(naturalWidth, naturalHeight);
      const width = params.width ?? fitted.width;
      const height = params.height ?? fitted.height;
      const suggested = this.suggestPlacement(width);
      const now = new Date().toISOString();
      const baseName = path.basename(params.filename, path.extname(params.filename)) || "Video";
      const createdBy = params.createdBy ?? actor.role;

      checkCancelled();
      const beforeDoc = structuredClone(this.doc);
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
        ...(liveGroupId ? { groupId: liveGroupId } : {}),
        createdBy,
        createdByName: params.createdByName || actor.agentName || defaultAuthorName(createdBy),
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
      this.autoJoinFocusSession(liveAutoAddToSessionId, { nodeId: node.id });
      this.commit(beforeDoc, { action: "node:created", actor });
      return structuredClone(node);
    } catch (err) {
      cleanupWrittenMedia();
      throw err;
    }
  }

  public async addVideoNodeFromPath(
    params: {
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
      createdByName?: string;
      isCancelled?: () => boolean;
    },
    actor?: ActorContext,
    options?: { isCancelled?: () => boolean },
  ): Promise<VideoNode> {
    const isCancelled = params.isCancelled ?? options?.isCancelled;
    if (isCancelled?.()) {
      throw createHttpError("Upload cancelled", 499);
    }
    const { realPath, stat } = this.resolveValidatedImportFile(params.filePath, "Video");
    if (stat.size > 250 * 1024 * 1024) {
      throw createHttpError(`Video file exceeds maximum allowed size of 250 MiB`, 400);
    }
    const filename = path.basename(realPath);
    const ext = path.extname(filename).toLowerCase();
    if (!ALLOWED_VIDEO_EXTENSIONS.has(ext) || !(ext in VIDEO_EXT_TO_MIME)) {
      throw createHttpError(
        `Unsupported video file extension "${ext || "(none)"}". Allowed: ${Array.from(ALLOWED_VIDEO_EXTENSIONS).join(", ")}`,
        400,
      );
    }
    const headerBuf = Buffer.alloc(Math.min(stat.size, 64));
    const fd = fs.openSync(realPath, "r");
    try {
      fs.readSync(fd, headerBuf, 0, headerBuf.length, 0);
    } finally {
      fs.closeSync(fd);
    }
    if (!hasValidVideoSignature(headerBuf)) {
      throw createHttpError(`File "${filename}" does not contain a valid video container header`, 400);
    }
    return this.addVideoNodeFromFile(
      {
        sourceFilePath: realPath,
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
        createdByName: params.createdByName,
        isCancelled,
      },
      actor,
    );
  }

  public addNoteNode(
    params: {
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
      createdByName?: string;
    },
    actor?: ActorContext,
  ): NoteNode {
    const effectiveActor: ActorContext =
      actor ?? {
        role: params.createdBy ?? "human",
        agentName: params.createdByName,
        isHardBound: false,
      };
    const { autoAddToSessionId } = assertCanCreate(this.doc, effectiveActor, {
      kind: "node",
      groupId: params.groupId,
    });

    const width = params.width ?? 280;
    const height = params.height ?? 220;
    const suggested = this.suggestPlacement(width);
    const now = new Date().toISOString();
    const createdBy = params.createdBy ?? effectiveActor.role;

    const beforeDoc = structuredClone(this.doc);
    const node: NoteNode = {
      id: nanoid(10),
      type: "note",
      title: params.title?.trim() || "Design Note",
      description: params.description ?? "",
      content: params.content ?? "",
      color: params.color ?? (createdBy === "agent" ? "emerald" : "amber"),
      x: params.x ?? suggested.x,
      y: params.y ?? suggested.y,
      width,
      height,
      zIndex: this.nextZIndex(),
      ...(params.groupId ? { groupId: params.groupId } : {}),
      createdBy,
      createdByName: params.createdByName || effectiveActor.agentName || defaultAuthorName(createdBy),
      createdAt: now,
      updatedAt: now,
    };

    this.doc.nodes.push(node);
    this.autoJoinFocusSession(autoAddToSessionId, { nodeId: node.id });
    this.commit(beforeDoc, { action: "node:created", actor: effectiveActor });
    return structuredClone(node);
  }

  public addWebPreviewNode(
    params: {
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
      createdByName?: string;
    },
    actor?: ActorContext,
  ): WebPreviewNode {
    const effectiveActor: ActorContext =
      actor ?? {
        role: params.createdBy ?? "human",
        agentName: params.createdByName,
        isHardBound: false,
      };
    const { autoAddToSessionId } = assertCanCreate(this.doc, effectiveActor, {
      kind: "node",
      groupId: params.groupId,
    });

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

    const createdBy = params.createdBy ?? effectiveActor.role;
    const beforeDoc = structuredClone(this.doc);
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
      createdBy,
      createdByName: params.createdByName || effectiveActor.agentName || defaultAuthorName(createdBy),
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
    this.autoJoinFocusSession(autoAddToSessionId, { nodeId: node.id });
    this.commit(beforeDoc, { action: "node:created", actor: effectiveActor });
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

  /**
   * Renders an inline HTML prototype with local `/assets/<filename>` URLs inlined as data URIs
   * so it can render offline inside zero-network isolated plugin frames via `<iframe srcDoc>`.
   * Deduplicates asset reads/encoding and enforces an aggregate byte budget across the document.
   */
  public renderPreviewHtmlWithStats(
    node: WebPreviewNode,
    options?: { maxTotalInlinedBytes?: number },
  ): { html: string; totalBytes: number; omittedAssets: number } {
    const baseHtml = this.renderPreviewHtmlDocument(node);
    const MAX_TOTAL_INLINED_BYTES = options?.maxTotalInlinedBytes ?? 512 * 1024;
    const encodedCache = new Map<string, { dataUri: string; encodedBytes: number } | null>();
    let totalInlinedBytes = 0;
    let omittedAssets = 0;

    const html = baseHtml.replace(/(["'(])\/assets\/([a-zA-Z0-9._-]+)(["')])/g, (full, open, fileName, close) => {
      const safeName = path.basename(fileName);
      let cached = encodedCache.get(safeName);
      if (cached === undefined) {
        try {
          const opened = this.openContainedAssetFd(safeName);
          try {
            // Skip reading/base64-encoding files whose base64 representation alone exceeds the total budget
            const estimatedB64Bytes = Math.ceil(opened.stat.size / 3) * 4;
            if (estimatedB64Bytes > MAX_TOTAL_INLINED_BYTES) {
              cached = { dataUri: "", encodedBytes: estimatedB64Bytes };
            } else {
              const buf = Buffer.allocUnsafe(opened.stat.size);
              let offset = 0;
              while (offset < opened.stat.size) {
                const n = fs.readSync(opened.fd, buf, offset, opened.stat.size - offset, offset);
                if (n <= 0) break;
                offset += n;
              }
              const ext = path.extname(safeName).toLowerCase();
              const mime = EXT_TO_MIME[ext] || "application/octet-stream";
              const dataUri = `data:${mime};base64,${buf.subarray(0, offset).toString("base64")}`;
              cached = { dataUri, encodedBytes: Buffer.byteLength(dataUri, "utf-8") };
            }
          } finally {
            fs.closeSync(opened.fd);
          }
        } catch {
          cached = null;
        }
        encodedCache.set(safeName, cached);
      }

      if (!cached) return full;
      if (!cached.dataUri || totalInlinedBytes + cached.encodedBytes > MAX_TOTAL_INLINED_BYTES) {
        omittedAssets += 1;
        return full;
      }
      totalInlinedBytes += cached.encodedBytes;
      return `${open}${cached.dataUri}${close}`;
    });

    return {
      html,
      totalBytes: Buffer.byteLength(html, "utf-8"),
      omittedAssets,
    };
  }

  public renderInlineSrcDocHtml(node: WebPreviewNode): string {
    return this.renderPreviewHtmlWithStats(node).html;
  }

  public updateNode(nodeId: string, patch: UpdateNodeInput, actor?: ActorContext): CanvasNode | null {
    const node = this.doc.nodes.find((n) => n.id === nodeId);
    if (!node) return null;

    assertCanMutateNode(this.doc, actor, nodeId, { targetGroupId: patch.groupId });
    this.assertExpectedVersion(patch.expectedVersion);

    const beforeDoc = structuredClone(this.doc);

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

    if (node.type === "image") {
      if (patch.crop !== undefined) {
        const prevCrop = normalizeImageCrop(node.crop);
        const nextCrop = normalizeImageCrop(patch.crop);
        const cropChanged = JSON.stringify(prevCrop) !== JSON.stringify(nextCrop);
        if (cropChanged) {
          const nowIso = new Date().toISOString();
          for (const thread of this.doc.threads) {
            if (thread.anchor.kind === "node-point" && thread.anchor.nodeId === node.id) {
              const remapped = remapPinForCropChange(
                thread.anchor.nx,
                thread.anchor.ny,
                prevCrop,
                nextCrop,
              );
              thread.anchor = {
                ...thread.anchor,
                nx: remapped.nx,
                ny: remapped.ny,
              };
              thread.updatedAt = nowIso;
            }
          }
          node.crop = nextCrop;
        }
      }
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
      } else if (patch.sourcePatch !== undefined && node.source.kind === "html") {
        const nextHtml = patch.sourcePatch.html !== undefined ? patch.sourcePatch.html : node.source.html;
        const nextCss = patch.sourcePatch.css !== undefined ? patch.sourcePatch.css : node.source.css;
        if (nextHtml !== node.source.html || nextCss !== node.source.css) {
          node.source = {
            kind: "html",
            html: nextHtml,
            ...(nextCss !== undefined ? { css: nextCss } : {}),
          };
          shouldBump = true;
        }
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
    const isMoveOnly =
      (patch.x !== undefined || patch.y !== undefined) &&
      patch.title === undefined &&
      patch.description === undefined &&
      patch.content === undefined &&
      patch.source === undefined &&
      patch.sourcePatch === undefined &&
      patch.crop === undefined &&
      patch.width === undefined &&
      patch.height === undefined;

    this.commit(beforeDoc, {
      action: isMoveOnly ? "node:moved" : "node:updated",
      actor,
    });
    return structuredClone(node);
  }

  public batchMoveNodes(
    moves: Array<{ id: string; x: number; y: number }>,
    actor?: ActorContext,
  ): CanvasNode[] {
    for (const move of moves) {
      if (this.doc.nodes.some((n) => n.id === move.id)) {
        assertCanMutateNode(this.doc, actor, move.id);
      }
    }

    const beforeDoc = structuredClone(this.doc);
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
      this.commit(beforeDoc, { action: "node:moved", actor });
    }
    return updated;
  }

  public deleteNode(nodeId: string, actor?: ActorContext): boolean {
    const index = this.doc.nodes.findIndex((n) => n.id === nodeId);
    if (index === -1) return false;

    assertCanMutateNode(this.doc, actor, nodeId);

    const beforeDoc = structuredClone(this.doc);
    const [removed] = this.doc.nodes.splice(index, 1);

    this.doc.threads = this.doc.threads.filter(
      (t) => !(t.anchor.kind === "node-point" && t.anchor.nodeId === nodeId),
    );

    this.pruneDeletedEntityFromAllFocusSessions({ nodeIds: [nodeId] });
    this.cleanupNodeAssets(removed);

    this.commit(beforeDoc, { action: "node:deleted", actor });
    return true;
  }

  public addGroup(params: Partial<CreateGroupInput> = {}, actor?: ActorContext): CanvasGroup {
    const effectiveActor: ActorContext =
      actor ?? {
        role: params.createdBy ?? "human",
        agentName: params.createdByName,
        isHardBound: false,
      };
    const requestedIds = Array.from(new Set(params.nodeIds ?? []));
    const { autoAddToSessionId } = assertCanCreate(this.doc, effectiveActor, {
      kind: "group",
      memberNodeIds: requestedIds,
    });

    const beforeDoc = structuredClone(this.doc);
    const now = new Date().toISOString();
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

    const createdBy = params.createdBy ?? effectiveActor.role;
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
      createdBy,
      createdByName: params.createdByName || effectiveActor.agentName || defaultAuthorName(createdBy),
      createdAt: now,
      updatedAt: now,
    };

    for (const member of members) {
      member.groupId = group.id;
      member.updatedAt = now;
    }

    this.doc.groups.push(group);
    this.autoJoinFocusSession(autoAddToSessionId, { groupId: group.id });
    this.commit(beforeDoc, { action: "group:created", actor: effectiveActor });
    return structuredClone(group);
  }

  public updateGroup(groupId: string, patch: UpdateGroupInput, actor?: ActorContext): CanvasGroup | null {
    const group = this.doc.groups.find((g) => g.id === groupId);
    if (!group) return null;

    assertCanMutateGroup(this.doc, actor, groupId, {
      addNodeIds: patch.addNodeIds,
      removeNodeIds: patch.removeNodeIds,
    });
    this.assertExpectedVersion(patch.expectedVersion);

    const beforeDoc = structuredClone(this.doc);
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
    this.commit(beforeDoc, { action: "group:updated", actor });
    return structuredClone(group);
  }

  public deleteGroup(
    groupId: string,
    options?: { deleteMembers?: boolean },
    actor?: ActorContext,
  ): boolean {
    const idx = this.doc.groups.findIndex((g) => g.id === groupId);
    if (idx === -1) return false;

    assertCanMutateGroup(this.doc, actor, groupId, { deleteMembers: options?.deleteMembers });

    const beforeDoc = structuredClone(this.doc);
    this.doc.groups.splice(idx, 1);

    const now = new Date().toISOString();
    const deletedMemberIds: string[] = [];
    if (options?.deleteMembers) {
      const memberIds = this.doc.nodes.filter((n) => n.groupId === groupId).map((n) => n.id);
      for (const memberId of memberIds) {
        const nodeIdx = this.doc.nodes.findIndex((n) => n.id === memberId);
        if (nodeIdx !== -1) {
          const [removed] = this.doc.nodes.splice(nodeIdx, 1);
          deletedMemberIds.push(memberId);
          this.doc.threads = this.doc.threads.filter(
            (t) => !(t.anchor.kind === "node-point" && t.anchor.nodeId === memberId),
          );
          this.cleanupNodeAssets(removed);
        }
      }
    } else {
      for (const node of this.doc.nodes) {
        if (node.groupId === groupId) {
          node.groupId = null;
          node.updatedAt = now;
        }
      }
    }

    this.pruneDeletedEntityFromAllFocusSessions({
      groupIds: [groupId],
      nodeIds: deletedMemberIds,
    });

    this.commit(beforeDoc, { action: "group:deleted", actor });
    return true;
  }

  public createFocusSession(input: CreateFocusSessionInput, actor?: ActorContext): FocusSession {
    assertCanManageFocusSession(this.doc, actor, "create");

    const trimmedName = input.name.trim();
    if (!trimmedName) {
      throw new Error("Focus session name cannot be empty");
    }
    if (this.doc.focusSessions.some((s) => s.name.trim().toLowerCase() === trimmedName.toLowerCase())) {
      throw new Error(`A focus session named "${trimmedName}" already exists.`);
    }

    const validNodeIds = new Set(this.doc.nodes.map((n) => n.id));
    const validGroupIds = new Set(this.doc.groups.map((g) => g.id));
    const nodeIds = Array.from(new Set((input.nodeIds ?? []).filter((id) => validNodeIds.has(id))));
    const groupIds = Array.from(new Set((input.groupIds ?? []).filter((id) => validGroupIds.has(id))));
    const exclusiveWriteLock = Boolean(input.exclusiveWriteLock);

    if (exclusiveWriteLock) {
      assertExclusiveLockAvailable(this.doc, null, nodeIds, groupIds);
    }

    const usedColors = new Set(this.doc.focusSessions.map((s) => s.color));
    const defaultColor =
      FOCUS_COLOR_CYCLE.find((c) => !usedColors.has(c)) ??
      FOCUS_COLOR_CYCLE[this.doc.focusSessions.length % FOCUS_COLOR_CYCLE.length];

    const now = new Date().toISOString();
    const beforeDoc = structuredClone(this.doc);
    const session: FocusSession = {
      id: nanoid(8),
      name: trimmedName,
      color: (input.color ?? defaultColor) as FocusColor,
      nodeIds,
      groupIds,
      note: input.note ?? "",
      restrictionMode: (input.restrictionMode ?? "unrestricted") as FocusRestrictionMode,
      allowCreate: input.allowCreate ?? true,
      exclusiveWriteLock,
      assignedAgent: input.assignedAgent?.trim() || null,
      createdAt: now,
      updatedAt: now,
    };

    this.doc.focusSessions.push(session);
    if (input.setActive !== false) {
      this.doc.activeFocusSessionId = session.id;
    }

    this.commit(beforeDoc, { action: "focus:created", actor });
    return structuredClone(session);
  }

  public updateFocusSession(
    ref: string,
    patch: UpdateFocusSessionInput,
    actor?: ActorContext,
  ): FocusSession | null {
    const session = findFocusSession(this.doc, ref);
    if (!session) return null;

    assertCanManageFocusSession(this.doc, actor, "update", session, patch);
    this.assertExpectedVersion(patch.expectedVersion);

    if (patch.name !== undefined) {
      const trimmed = patch.name.trim();
      if (!trimmed) throw new Error("Focus session name cannot be empty");
      const duplicate = this.doc.focusSessions.find(
        (s) => s.id !== session.id && s.name.trim().toLowerCase() === trimmed.toLowerCase(),
      );
      if (duplicate) {
        throw new Error(`A focus session named "${trimmed}" already exists.`);
      }
    }

    const validNodeIds = new Set(this.doc.nodes.map((n) => n.id));
    const validGroupIds = new Set(this.doc.groups.map((g) => g.id));
    const nextNodeIds =
      patch.nodeIds !== undefined
        ? Array.from(new Set(patch.nodeIds.filter((id) => validNodeIds.has(id))))
        : session.nodeIds;
    const nextGroupIds =
      patch.groupIds !== undefined
        ? Array.from(new Set(patch.groupIds.filter((id) => validGroupIds.has(id))))
        : session.groupIds;
    const nextLock =
      patch.exclusiveWriteLock !== undefined ? patch.exclusiveWriteLock : session.exclusiveWriteLock;

    if (nextLock) {
      assertExclusiveLockAvailable(this.doc, session.id, nextNodeIds, nextGroupIds);
    }

    const beforeDoc = structuredClone(this.doc);

    if (patch.name !== undefined) session.name = patch.name.trim();
    if (patch.color !== undefined) session.color = patch.color;
    if (patch.nodeIds !== undefined) session.nodeIds = nextNodeIds;
    if (patch.groupIds !== undefined) session.groupIds = nextGroupIds;
    if (patch.note !== undefined) session.note = patch.note;
    if (patch.restrictionMode !== undefined) session.restrictionMode = patch.restrictionMode;
    if (patch.allowCreate !== undefined) session.allowCreate = patch.allowCreate;
    if (patch.exclusiveWriteLock !== undefined) session.exclusiveWriteLock = patch.exclusiveWriteLock;
    if (patch.assignedAgent !== undefined) {
      session.assignedAgent = patch.assignedAgent?.trim() || null;
    }

    const activeChanged = Boolean(patch.setActive && this.doc.activeFocusSessionId !== session.id);
    if (patch.setActive) {
      this.doc.activeFocusSessionId = session.id;
    }

    session.updatedAt = new Date().toISOString();
    const { version } = this.commit(beforeDoc, { action: "focus:updated", actor });
    if (!version && activeChanged) {
      // Switching active focus session updates activeFocusSessionId on disk & notifies clients without polluting history
      syncLegacyFocusProjection(this.doc);
      this.saveToDisk(this.doc);
      this.events.emit("change", structuredClone(this.doc));
    }
    return structuredClone(session);
  }

  public setActiveFocusSession(ref: string, actor?: ActorContext): FocusSession | null {
    return this.updateFocusSession(ref, { setActive: true }, actor);
  }

  public toggleFocusSessionItems(
    ref: string,
    input: ToggleFocusSessionInput,
    actor?: ActorContext,
  ): FocusSession | null {
    const session = findFocusSession(this.doc, ref);
    if (!session) return null;

    const mode = input.mode ?? "toggle";
    const addingNodes = mode === "remove" ? [] : (input.nodeIds ?? []);
    const addingGroups = mode === "remove" ? [] : (input.groupIds ?? []);
    assertCanManageFocusSession(this.doc, actor, "toggle", session, {
      nodeIds: addingNodes,
      groupIds: addingGroups,
    });

    const validNodeIds = new Set(this.doc.nodes.map((n) => n.id));
    const validGroupIds = new Set(this.doc.groups.map((g) => g.id));
    const nextNodes = new Set(session.nodeIds.filter((id) => validNodeIds.has(id)));
    const nextGroups = new Set(session.groupIds.filter((id) => validGroupIds.has(id)));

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

    const nextNodeList = Array.from(nextNodes);
    const nextGroupList = Array.from(nextGroups);
    if (session.exclusiveWriteLock) {
      assertExclusiveLockAvailable(this.doc, session.id, nextNodeList, nextGroupList);
    }

    const beforeDoc = structuredClone(this.doc);
    session.nodeIds = nextNodeList;
    session.groupIds = nextGroupList;
    if (session.nodeIds.length === 0 && session.groupIds.length === 0) {
      session.note = "";
    }
    session.updatedAt = new Date().toISOString();
    this.commit(beforeDoc, { action: "focus:updated", actor });
    return structuredClone(session);
  }

  public deleteFocusSession(ref: string, actor?: ActorContext): boolean {
    const session = findFocusSession(this.doc, ref);
    if (!session) return false;

    assertCanManageFocusSession(this.doc, actor, "delete", session);

    const beforeDoc = structuredClone(this.doc);
    this.doc.focusSessions = this.doc.focusSessions.filter((s) => s.id !== session.id);
    if (this.doc.focusSessions.length === 0) {
      const fresh = createDefaultFocusSession();
      this.doc.focusSessions = [fresh];
      this.doc.activeFocusSessionId = fresh.id;
    } else if (this.doc.activeFocusSessionId === session.id) {
      this.doc.activeFocusSessionId = this.doc.focusSessions[0].id;
    }
    this.commit(beforeDoc, { action: "focus:deleted", actor });
    return true;
  }

  // Legacy single-focus helpers (operate on sessionRef, actor's bound session, or activeFocusSessionId)
  private resolveLegacyTargetSessionId(sessionRef?: string, actor?: ActorContext): string {
    if (sessionRef) {
      const found = findFocusSession(this.doc, sessionRef);
      if (!found) throw new SandboxError(`Focus session "${sessionRef}" not found.`, 404, "SESSION_NOT_FOUND");
      return found.id;
    }
    if (actor && actor.role === "agent") {
      const resolved = resolveEffectiveFocusSession(this.doc, actor);
      if (resolved) return resolved.id;
    }
    syncLegacyFocusProjection(this.doc);
    return this.doc.activeFocusSessionId!;
  }

  public setFocus(input: SetFocusInput, actor?: ActorContext): CanvasFocus {
    const targetId = this.resolveLegacyTargetSessionId(input.sessionRef, actor);
    const updated = this.updateFocusSession(
      targetId,
      {
        ...(input.nodeIds !== undefined ? { nodeIds: input.nodeIds } : {}),
        ...(input.groupIds !== undefined ? { groupIds: input.groupIds } : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
      },
      actor,
    );
    return updated
      ? { nodeIds: updated.nodeIds, groupIds: updated.groupIds, note: updated.note, updatedAt: updated.updatedAt }
      : createEmptyFocus();
  }

  public toggleFocus(input: ToggleFocusInput, actor?: ActorContext): CanvasFocus {
    const targetId = this.resolveLegacyTargetSessionId(input.sessionRef, actor);
    const updated = this.toggleFocusSessionItems(
      targetId,
      {
        nodeIds: input.nodeIds,
        groupIds: input.groupIds,
        mode: input.mode,
      },
      actor,
    );
    return updated
      ? { nodeIds: updated.nodeIds, groupIds: updated.groupIds, note: updated.note, updatedAt: updated.updatedAt }
      : createEmptyFocus();
  }

  public clearFocus(sessionRef?: string, actor?: ActorContext): CanvasFocus {
    const targetId = this.resolveLegacyTargetSessionId(sessionRef, actor);
    const updated = this.updateFocusSession(
      targetId,
      { nodeIds: [], groupIds: [], note: "" },
      actor,
    );
    return updated
      ? { nodeIds: updated.nodeIds, groupIds: updated.groupIds, note: updated.note, updatedAt: updated.updatedAt }
      : createEmptyFocus();
  }

  public createThread(
    params: {
      anchor: CommentAnchor;
      body: string;
      author?: AuthorRole;
      authorName?: string;
      focusSessionId?: string | null;
    },
    actor?: ActorContext,
  ): CommentThread {
    if (params.anchor.kind === "node-point") {
      const targetNodeId = params.anchor.nodeId;
      const target = this.doc.nodes.find((n) => n.id === targetNodeId);
      if (!target) {
        throw new Error(`Target node not found: ${targetNodeId}`);
      }
    }

    const effectiveActor: ActorContext =
      actor ?? {
        role: params.author ?? "human",
        agentName: params.authorName,
        isHardBound: false,
      };
    const { session, autoAddToSessionId } = assertCanCreate(this.doc, effectiveActor, {
      kind: "thread",
      anchor: params.anchor,
    });

    let resolvedFocusSessionId: string | null = null;
    if (params.anchor.kind === "canvas-point") {
      if (params.focusSessionId && effectiveActor.role === "agent") {
        const requestedSession = findFocusSession(this.doc, params.focusSessionId);
        const requestedId = requestedSession?.id ?? params.focusSessionId.trim();
        if (effectiveActor.boundFocusSession || session) {
          if (!session || requestedId !== session.id) {
            throw new SandboxError(
              `Create denied: cannot assign canvas-point comment to focus session "${params.focusSessionId}" outside authorized focus session "${session?.name ?? effectiveActor.boundFocusSession}".`,
              403,
              "SANDBOX_WRITE_DENIED",
              session,
            );
          }
          resolvedFocusSessionId = session.id;
        } else if (requestedSession?.exclusiveWriteLock) {
          throw new SandboxError(
            `Create denied: focus session "${requestedSession.name}" holds an exclusive write-lock.`,
            409,
            "EXCLUSIVE_LOCK_CONFLICT",
            requestedSession,
          );
        } else {
          resolvedFocusSessionId = requestedId;
        }
      } else {
        resolvedFocusSessionId = params.focusSessionId ?? autoAddToSessionId ?? null;
      }
    }

    const beforeDoc = structuredClone(this.doc);
    const now = new Date().toISOString();
    const author = params.author ?? effectiveActor.role;
    const message: CommentMessage = {
      id: nanoid(10),
      author,
      authorName: params.authorName?.trim() || effectiveActor.agentName || defaultAuthorName(author),
      body: params.body.trim(),
      createdAt: now,
    };

    const thread: CommentThread = {
      id: nanoid(10),
      pinNumber: this.doc.nextPinNumber++,
      anchor: params.anchor,
      status: "open",
      messages: [message],
      ...(params.anchor.kind === "canvas-point" && resolvedFocusSessionId
        ? { focusSessionId: resolvedFocusSessionId }
        : {}),
      createdAt: now,
      updatedAt: now,
    };

    this.doc.threads.push(thread);
    this.commit(beforeDoc, { action: "thread:created", actor: effectiveActor });
    return structuredClone(thread);
  }

  public replyToThread(
    threadId: string,
    params: { body: string; author?: AuthorRole; authorName?: string },
    actor?: ActorContext,
  ): CommentThread | null {
    const thread = this.doc.threads.find((t) => t.id === threadId);
    if (!thread) return null;

    const effectiveActor: ActorContext =
      actor ?? {
        role: params.author ?? "human",
        agentName: params.authorName,
        isHardBound: false,
      };
    assertCanMutateThread(this.doc, effectiveActor, threadId);

    const beforeDoc = structuredClone(this.doc);
    const now = new Date().toISOString();
    const author = params.author ?? effectiveActor.role;
    thread.messages.push({
      id: nanoid(10),
      author,
      authorName: params.authorName?.trim() || effectiveActor.agentName || defaultAuthorName(author),
      body: params.body.trim(),
      createdAt: now,
    });
    thread.updatedAt = now;
    this.commit(beforeDoc, { action: "thread:replied", actor: effectiveActor });
    return structuredClone(thread);
  }

  public updateThread(
    threadId: string,
    patch: { status?: CommentThreadStatus; anchor?: CommentAnchor },
    actor?: ActorContext,
  ): CommentThread | null {
    const thread = this.doc.threads.find((t) => t.id === threadId);
    if (!thread) return null;

    assertCanMutateThread(this.doc, actor, threadId);

    if (patch.anchor !== undefined && patch.anchor.kind === "node-point") {
      const targetNodeId = patch.anchor.nodeId;
      const target = this.doc.nodes.find((n) => n.id === targetNodeId);
      if (!target) {
        throw new Error(`Target node not found: ${targetNodeId}`);
      }
      assertCanMutateNode(this.doc, actor, targetNodeId);
    }

    const beforeDoc = structuredClone(this.doc);
    if (patch.status !== undefined) thread.status = patch.status;
    if (patch.anchor !== undefined) thread.anchor = patch.anchor;

    thread.updatedAt = new Date().toISOString();
    this.commit(beforeDoc, { action: "thread:updated", actor });
    return structuredClone(thread);
  }

  public deleteThread(threadId: string, actor?: ActorContext): boolean {
    const idx = this.doc.threads.findIndex((t) => t.id === threadId);
    if (idx === -1) return false;

    assertCanMutateThread(this.doc, actor, threadId);

    const beforeDoc = structuredClone(this.doc);
    this.doc.threads.splice(idx, 1);
    this.commit(beforeDoc, { action: "thread:deleted", actor });
    return true;
  }

  public getThreadsForNode(nodeId: string, actor?: ActorContext): CommentThread[] {
    assertCanReadNode(this.doc, actor, nodeId);
    return this.doc.threads
      .filter((t) => t.anchor.kind === "node-point" && t.anchor.nodeId === nodeId)
      .sort((a, b) => a.pinNumber - b.pinNumber)
      .map((t) => structuredClone(t));
  }

  // ==================== Version History & Revert ====================

  public listHistory(
    filters?: {
      limit?: number;
      offset?: number;
      actorName?: string;
      role?: "human" | "agent";
      focusSessionId?: string;
      entityId?: string;
      checkpointsOnly?: boolean;
    },
    actor?: ActorContext,
  ): {
    entries: CanvasVersionSummary[];
    total: number;
    conflicts: EntityConflictSummary[];
    currentVersion: number;
  } {
    let all = this.history.getAllSummariesNewestFirst();
    all = filterHistorySummariesForActor(this.doc, all, actor);

    if (filters?.role) {
      all = all.filter((e) => e.actor.role === filters.role);
    }
    if (filters?.actorName) {
      const target = filters.actorName.trim().toLowerCase();
      all = all.filter((e) => e.actor.name.trim().toLowerCase() === target);
    }
    if (filters?.focusSessionId) {
      const session = findFocusSession(this.doc, filters.focusSessionId);
      const targetId = session?.id ?? filters.focusSessionId;
      all = all.filter(
        (e) =>
          e.actor.focusSessionId === targetId ||
          e.affectedEntities.some((ref) => ref.kind === "focus" && ref.id === targetId),
      );
    }
    if (filters?.entityId) {
      all = all.filter((e) => e.affectedEntities.some((ref) => ref.id === filters.entityId));
    }
    if (filters?.checkpointsOnly) {
      all = all.filter((e) => e.isCheckpoint);
    }

    const total = all.length;
    const offset = Math.max(0, filters?.offset ?? 0);
    const limit = Math.max(1, Math.min(200, filters?.limit ?? 60));
    const entries = all.slice(offset, offset + limit);

    let conflicts = this.history.detectConflicts(50);
    if (actor && actor.role === "agent") {
      const session = resolveEffectiveFocusSession(this.doc, actor);
      if (session?.restrictionMode === "isolated") {
        const scope = getSessionScope(this.doc, session);
        conflicts = conflicts.filter((c) => {
          if (c.entityKind === "node") return scope.nodeIds.has(c.entityId);
          if (c.entityKind === "group") return scope.groupIds.has(c.entityId);
          if (c.entityKind === "thread") return scope.threadIds.has(c.entityId);
          return false;
        });
      }
    }

    return {
      entries,
      total,
      conflicts,
      currentVersion: this.doc.currentVersion,
    };
  }

  public getVersion(
    version: number,
    options?: { includeSnapshot?: boolean },
    actor?: ActorContext,
  ): CanvasVersionDetail | null {
    const detail = this.history.getVersion(version, options);
    if (!detail) return null;

    if (actor && actor.role === "agent") {
      const session = resolveEffectiveFocusSession(this.doc, actor);
      if (session?.restrictionMode === "isolated") {
        const scope = getSessionScope(this.doc, session);
        const touchesSession =
          detail.actor.focusSessionId === session.id ||
          detail.isCheckpoint ||
          detail.affectedEntities.some((ref) => {
            if (ref.kind === "node") return scope.nodeIds.has(ref.id);
            if (ref.kind === "group") return scope.groupIds.has(ref.id);
            if (ref.kind === "thread") return scope.threadIds.has(ref.id);
            if (ref.kind === "focus") return ref.id === session.id;
            return false;
          });
        if (!touchesSession) {
          throw new SandboxError(
            `Access denied: version v${version} is outside isolated focus session "${session.name}".`,
            403,
            "SANDBOX_READ_DENIED",
            session,
          );
        }
        detail.changes = detail.changes.filter((c) => {
          if (c.entityKind === "node") return scope.nodeIds.has(c.entityId) || detail.actor.focusSessionId === session.id;
          if (c.entityKind === "group") return scope.groupIds.has(c.entityId) || detail.actor.focusSessionId === session.id;
          if (c.entityKind === "thread") return scope.threadIds.has(c.entityId) || detail.actor.focusSessionId === session.id;
          if (c.entityKind === "focus") return c.entityId === session.id;
          return false;
        });
        if (detail.snapshot) {
          detail.snapshot = filterDocumentForActor(detail.snapshot, actor);
        }
      }
    }

    return detail;
  }

  public compareVersions(fromVersion: number, toVersion: number, actor?: ActorContext): VersionCompareResult {
    const result = this.history.compareVersions(fromVersion, toVersion);
    if (actor && actor.role === "agent") {
      const session = resolveEffectiveFocusSession(this.doc, actor);
      if (session?.restrictionMode === "isolated") {
        const scope = getSessionScope(this.doc, session);
        result.interveningVersions = filterHistorySummariesForActor(this.doc, result.interveningVersions, actor);
        result.changes = result.changes.filter((c) => {
          if (c.entityKind === "node") return scope.nodeIds.has(c.entityId);
          if (c.entityKind === "group") return scope.groupIds.has(c.entityId);
          if (c.entityKind === "thread") return scope.threadIds.has(c.entityId);
          if (c.entityKind === "focus") return c.entityId === session.id;
          return false;
        });
      }
    }
    return result;
  }

  public createCheckpoint(input: CreateCheckpointInput, actor?: ActorContext): CanvasVersionSummary {
    if (actor && actor.role === "agent") {
      // Validate actor session binding before recording checkpoint
      resolveEffectiveFocusSession(this.doc, actor);
    }
    const beforeDoc = structuredClone(this.doc);
    const label = input.label.trim();
    const { version } = this.commit(beforeDoc, {
      action: "checkpoint:created",
      actor,
      summary: `Checkpoint: ${label}`,
      details: input.note?.trim() || `Saved named checkpoint "${label}".`,
      checkpointLabel: label,
      forceRecord: true,
    });
    return version!;
  }

  private filterRevertResultForActor(
    raw: {
      version: CanvasVersionSummary;
      affectedWebPreviewIds: string[];
      skippedConflicts: RevertSkippedConflict[];
      conflicts: RevertSkippedConflict[];
    },
    actor?: ActorContext,
  ): {
    document: CanvasDocument;
    version: CanvasVersionSummary;
    affectedWebPreviewIds: string[];
    skippedConflicts: RevertSkippedConflict[];
    conflicts: RevertSkippedConflict[];
  } {
    const document = this.getScopedCanvas(actor);
    if (!actor || actor.role === "human") {
      return {
        document,
        version: structuredClone(raw.version),
        affectedWebPreviewIds: [...raw.affectedWebPreviewIds],
        skippedConflicts: structuredClone(raw.skippedConflicts),
        conflicts: structuredClone(raw.conflicts),
      };
    }

    const session = resolveEffectiveFocusSession(this.doc, actor);
    if (!session || session.restrictionMode !== "isolated") {
      return {
        document,
        version: structuredClone(raw.version),
        affectedWebPreviewIds: [...raw.affectedWebPreviewIds],
        skippedConflicts: structuredClone(raw.skippedConflicts),
        conflicts: structuredClone(raw.conflicts),
      };
    }

    const scope = getSessionScope(this.doc, session);
    const isEntityVisible = (kind: string, id: string): boolean => {
      if (kind === "node") return scope.nodeIds.has(id);
      if (kind === "group") return scope.groupIds.has(id);
      if (kind === "thread") return scope.threadIds.has(id);
      if (kind === "focus") return id === session.id;
      return false;
    };

    const filteredConflicts = structuredClone(raw.skippedConflicts).filter((c) =>
      isEntityVisible(c.entityKind, c.entityId),
    );
    const filteredAffectedPreviewIds = raw.affectedWebPreviewIds.filter((id) => scope.nodeIds.has(id));
    const filteredVersion = structuredClone(raw.version);
    filteredVersion.affectedEntities = filteredVersion.affectedEntities.filter((ref) =>
      isEntityVisible(ref.kind, ref.id),
    );

    return {
      document,
      version: filteredVersion,
      affectedWebPreviewIds: filteredAffectedPreviewIds,
      skippedConflicts: filteredConflicts,
      conflicts: structuredClone(filteredConflicts),
    };
  }

  public revertVersion(
    targetVersion: number,
    input: RevertVersionInput,
    actor?: ActorContext,
  ): {
    document: CanvasDocument;
    version: CanvasVersionSummary;
    affectedWebPreviewIds: string[];
    skippedConflicts: RevertSkippedConflict[];
    conflicts: RevertSkippedConflict[];
  } {
    const mode = input.mode ?? "full";
    const restoreMode = input.restoreMode ?? "undo-change";
    const includeFocus = Boolean(input.includeFocus);
    const principalKey =
      actor?.principalId ||
      `${actor?.role ?? "human"}:${actor?.agentName ?? ""}:${actor?.boundFocusSession ?? ""}:${actor?.boundBoardId ?? ""}`;
    const requestFingerprint = JSON.stringify({
      targetVersion,
      mode,
      entityKind: input.entityKind ?? null,
      entityId: input.entityId ?? null,
      restoreMode,
      includeFocus,
    });
    const idempotencyKey = input.idempotencyKey?.trim();
    const scopedIdemKey = idempotencyKey ? `${principalKey}|${requestFingerprint}|${idempotencyKey}` : null;

    if (scopedIdemKey) {
      const cached = this.revertIdempotencyCache.get(scopedIdemKey);
      if (cached) {
        const currentSession =
          actor && actor.role === "agent" ? resolveEffectiveFocusSession(this.doc, actor) : null;
        const replayTargets =
          cached.mode === "full"
            ? cached.targets
            : cached.targets.filter((t) => {
                if (t.operation === "created" && currentSession && t.sourceVersionFocusSessionId === currentSession.id) {
                  if (t.entityKind === "node" && !this.doc.nodes.some((n) => n.id === t.entityId)) return false;
                  if (t.entityKind === "group" && !this.doc.groups.some((g) => g.id === t.entityId)) return false;
                  if (t.entityKind === "thread" && !this.doc.threads.some((th) => th.id === t.entityId)) return false;
                }
                return true;
              });
        assertCanRevert(this.doc, actor, cached.mode, replayTargets);
        return this.filterRevertResultForActor(
          {
            version: cached.version,
            affectedWebPreviewIds: cached.affectedWebPreviewIds,
            skippedConflicts: cached.skippedConflicts,
            conflicts: cached.conflicts,
          },
          actor,
        );
      }
    }

    this.assertExpectedVersion(input.expectedHeadVersion);

    const targetDetail = this.history.getVersion(targetVersion, { includeSnapshot: true });
    if (!targetDetail) {
      throw new Error(`Version v${targetVersion} not found`);
    }

    const resolvedActorSession =
      actor && actor.role === "agent" ? resolveEffectiveFocusSession(this.doc, actor) : null;
    const isTargetFocusMutation = targetDetail.action.startsWith("focus:");

    // P1-04: Pre-authorize requested revert targets BEFORE constructing skipped conflicts
    // so an isolated/scoped actor can never probe or receive conflict metadata for out-of-scope entities
    // even when every change in the target version would be skipped.
    const requestedTargets: RevertTargetCheck[] = [];
    if (mode === "full") {
      assertCanRevert(this.doc, actor, "full", []);
    } else if (restoreMode === "restore-snapshot" && input.entityKind && input.entityId) {
      const snap = targetDetail.snapshot;
      let operation: "created" | "updated" | "deleted" = "updated";
      let restoredGroupId: string | null = null;
      let threadNodeId: string | null = null;
      if (input.entityKind === "node") {
        const snapNode = snap?.nodes.find((n) => n.id === input.entityId) ?? null;
        const curNode = this.doc.nodes.find((n) => n.id === input.entityId) ?? null;
        if (snapNode && !curNode) operation = "deleted";
        else if (!snapNode && curNode) operation = "created";
        restoredGroupId = (snapNode ?? curNode)?.groupId ?? null;
      } else if (input.entityKind === "group") {
        const snapGroup = snap?.groups.find((g) => g.id === input.entityId) ?? null;
        const curGroup = this.doc.groups.find((g) => g.id === input.entityId) ?? null;
        if (snapGroup && !curGroup) operation = "deleted";
        else if (!snapGroup && curGroup) operation = "created";
      } else if (input.entityKind === "thread") {
        const snapThread = snap?.threads.find((t) => t.id === input.entityId) ?? null;
        const curThread = this.doc.threads.find((t) => t.id === input.entityId) ?? null;
        if (snapThread && !curThread) operation = "deleted";
        else if (!snapThread && curThread) operation = "created";
        const refThread = snapThread ?? curThread;
        if (refThread?.anchor.kind === "node-point") {
          threadNodeId = refThread.anchor.nodeId;
        }
      }
      requestedTargets.push({
        entityKind: input.entityKind,
        entityId: input.entityId,
        operation,
        sourceVersionFocusSessionId: targetDetail.actor.focusSessionId ?? null,
        restoredGroupId,
        threadNodeId,
      });
      assertCanRevert(this.doc, actor, mode, requestedTargets);
    } else {
      let selectedChanges = targetDetail.changes.filter((c) => {
        if (input.entityKind && c.entityKind !== input.entityKind) return false;
        if (input.entityId && c.entityId !== input.entityId) return false;
        return true;
      });
      if (input.entityKind === "node" && input.entityId) {
        const isNodeDelete = selectedChanges.some(
          (c) => c.entityKind === "node" && c.entityId === input.entityId && c.operation === "deleted",
        );
        if (isNodeDelete) {
          const cascaded = targetDetail.changes.filter((c) => {
            if (c.entityKind !== "thread" || c.operation !== "deleted" || !c.before) return false;
            const bt = c.before as CommentThread;
            return bt.anchor.kind === "node-point" && bt.anchor.nodeId === input.entityId;
          });
          selectedChanges = [...selectedChanges, ...cascaded];
        }
      }
      if (!input.entityKind && !input.entityId) {
        const hasNonFocus = selectedChanges.some((c) => c.entityKind !== "focus");
        if (
          hasNonFocus &&
          targetDetail.action !== "focus:updated" &&
          targetDetail.action !== "focus:created" &&
          targetDetail.action !== "focus:deleted"
        ) {
          selectedChanges = selectedChanges.filter((c) => c.entityKind !== "focus");
        }
      }
      for (const c of selectedChanges) {
        if (
          !isTargetFocusMutation &&
          c.entityKind === "focus" &&
          resolvedActorSession &&
          c.entityId === resolvedActorSession.id
        ) {
          continue;
        }
        let restoredGroupId: string | null = null;
        let threadNodeId: string | null = null;
        if (c.entityKind === "node") {
          const refNode = (c.before ?? c.after) as CanvasNode | null;
          restoredGroupId = refNode?.groupId ?? null;
        } else if (c.entityKind === "thread") {
          const refThread = (c.before ?? c.after) as CommentThread | null;
          if (refThread?.anchor.kind === "node-point") {
            threadNodeId = refThread.anchor.nodeId;
          }
        }
        requestedTargets.push({
          entityKind: c.entityKind,
          entityId: c.entityId,
          operation: c.operation,
          sourceVersionFocusSessionId: targetDetail.actor.focusSessionId ?? null,
          restoredGroupId,
          threadNodeId,
        });
      }
      if (requestedTargets.length === 0 && input.entityKind && input.entityId) {
        requestedTargets.push({
          entityKind: input.entityKind,
          entityId: input.entityId,
          operation: "updated",
          sourceVersionFocusSessionId: targetDetail.actor.focusSessionId ?? null,
        });
      }
      assertCanRevert(this.doc, actor, mode, requestedTargets);
    }

    const canSeeSession =
      resolvedActorSession?.restrictionMode === "isolated"
        ? (sessionId: string) => sessionId === resolvedActorSession.id
        : undefined;

    // Build dry-run document first so SandboxGuard also inspects the exact resulting mutations
    const built =
      mode === "full"
        ? buildFullRevertDocument(this.doc, targetDetail.snapshot!, targetVersion, {
            includeFocus: input.includeFocus,
          })
        : buildSurgicalRevertDocument(this.doc, targetDetail, {
            entityKind: input.entityKind,
            entityId: input.entityId,
            restoreMode: input.restoreMode,
            autoAddRestoredToSessionId:
              resolvedActorSession &&
              (resolvedActorSession.restrictionMode === "write-scoped" ||
                resolvedActorSession.restrictionMode === "isolated")
                ? resolvedActorSession.id
                : null,
            canSeeSession,
          });

    const resultingChanges = computeDocumentChanges(this.doc, built.nextDoc);
    const resultingTargets: RevertTargetCheck[] = resultingChanges
      .filter(
        (c) =>
          !(
            !isTargetFocusMutation &&
            mode === "surgical" &&
            c.entityKind === "focus" &&
            resolvedActorSession &&
            c.entityId === resolvedActorSession.id
          ),
      )
      .map((c) => {
        let restoredGroupId: string | null = null;
        let threadNodeId: string | null = null;
        if (c.entityKind === "node") {
          const refNode = (c.after ?? c.before) as CanvasNode | null;
          restoredGroupId = refNode?.groupId ?? null;
        } else if (c.entityKind === "thread") {
          const refThread = (c.after ?? c.before) as CommentThread | null;
          if (refThread?.anchor.kind === "node-point") {
            threadNodeId = refThread.anchor.nodeId;
          }
        }
        // Note: if resultingChanges says "created" during revert, we are restoring a deletion!
        const originalOp =
          c.operation === "created" ? "deleted" : c.operation === "deleted" ? "created" : "updated";
        return {
          entityKind: c.entityKind,
          entityId: c.entityId,
          operation: originalOp,
          sourceVersionFocusSessionId: targetDetail.actor.focusSessionId ?? null,
          restoredGroupId,
          threadNodeId,
        };
      });

    // Combine requested targets (including any skipped entities) with resulting targets
    const seenTargetKeys = new Set<string>();
    const allTargets: RevertTargetCheck[] = [];
    for (const t of [...requestedTargets, ...resultingTargets]) {
      const key = `${t.entityKind}:${t.entityId}:${t.operation}`;
      if (seenTargetKeys.has(key)) continue;
      seenTargetKeys.add(key);
      allTargets.push(t);
    }

    assertCanRevert(this.doc, actor, mode, allTargets);

    // Restore archived assets and archive newly removed assets
    for (const file of built.assetsToRestore) {
      this.history.restoreAssetFile(this.assetsDir, file);
    }
    for (const file of built.assetsToArchive) {
      this.history.archiveAssetFile(this.assetsDir, file);
    }

    const beforeDoc = structuredClone(this.doc);
    this.doc = built.nextDoc;
    const { version } = this.commit(beforeDoc, {
      action: mode === "full" ? "version:reverted" : "change:reverted",
      actor,
      summary: built.summary,
      revertedFromVersion: targetVersion,
      revertScope: mode,
      forceRecord: true,
    });

    const rawResult = {
      version: version!,
      affectedWebPreviewIds: [...built.affectedWebPreviewIds],
      skippedConflicts: structuredClone(built.skippedConflicts),
      conflicts: structuredClone(built.skippedConflicts),
    };

    if (scopedIdemKey) {
      if (this.revertIdempotencyCache.size >= 32) {
        const oldestKey = this.revertIdempotencyCache.keys().next().value;
        if (oldestKey !== undefined) this.revertIdempotencyCache.delete(oldestKey);
      }
      this.revertIdempotencyCache.set(scopedIdemKey, {
        mode,
        targets: structuredClone(allTargets),
        version: structuredClone(rawResult.version),
        affectedWebPreviewIds: [...rawResult.affectedWebPreviewIds],
        skippedConflicts: structuredClone(rawResult.skippedConflicts),
        conflicts: structuredClone(rawResult.conflicts),
      });
    }

    return this.filterRevertResultForActor(rawResult, actor);
  }

  // ==================== Markdown Context Export ====================

  private appendNodeMarkdown(
    lines: string[],
    doc: CanvasDocument,
    node: CanvasNode,
    headingPrefix: string,
  ): void {
    const memberSessions = doc.focusSessions.filter(
      (s) => s.nodeIds.includes(node.id) || Boolean(node.groupId && s.groupIds.includes(node.groupId)),
    );
    const focusTag =
      memberSessions.length > 0
        ? ` 🎯 FOCUSED (${memberSessions
            .map((s) => `${s.name}${s.exclusiveWriteLock ? " 🔒" : ""}`)
            .join(", ")})`
        : "";
    lines.push(`${headingPrefix} [${node.type.toUpperCase()}] ${node.title} (id: \`${node.id}\`)${focusTag}`);
    lines.push(
      `- Position: (${Math.round(node.x)}, ${Math.round(node.y)}), Size: ${Math.round(node.width)}x${Math.round(node.height)}, Created by: ${node.createdByName || node.createdBy}`,
    );
    if (node.description.trim()) {
      lines.push(`- **Overall Intent / Note:** ${node.description.trim()}`);
    }
    if (node.type === "image") {
      const diskPath = this.getAssetDiskPath(node);
      const cropRect = node.crop
        ? getCroppedPixelRect(node.naturalWidth, node.naturalHeight, node.crop)
        : null;
      if (cropRect) {
        lines.push(
          `- **Image File:** \`${diskPath}\` (cropped to ${cropRect.width}x${cropRect.height}px from ${node.naturalWidth}x${node.naturalHeight}px, region left=${cropRect.left} top=${cropRect.top}, ${node.mimeType})`,
        );
      } else {
        lines.push(
          `- **Image File:** \`${diskPath}\` (${node.naturalWidth}x${node.naturalHeight}px, ${node.mimeType})`,
        );
      }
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
      const previewUrl = `/previews/${encodeURIComponent(node.id)}?board=${encodeURIComponent(this.boardId)}&rev=${node.revision}`;
      const sourceDesc =
        node.source.kind === "url"
          ? `Live URL \`${node.source.url}\``
          : `Inline HTML Prototype (\`${previewUrl}\`, rev ${node.revision})`;
      lines.push(
        `- **Web Preview:** ${sourceDesc} | Viewport: ${node.viewportWidth}x${node.viewportHeight} (${node.viewportPreset})`,
      );
    }

    const nodeThreads = doc.threads
      .filter((t) => t.anchor.kind === "node-point" && t.anchor.nodeId === node.id)
      .sort((a, b) => a.pinNumber - b.pinNumber);
    if (nodeThreads.length > 0) {
      lines.push(`- **Pinned Comments (${nodeThreads.length}):**`);
      for (const thread of nodeThreads) {
        if (thread.anchor.kind !== "node-point") continue;
        const pctX = (thread.anchor.nx * 100).toFixed(1);
        const pctY = (thread.anchor.ny * 100).toFixed(1);
        let coordDetail = `at (${pctX}%, ${pctY}%)`;
        if (node.type === "image") {
          const eff = getCroppedPixelRect(node.naturalWidth, node.naturalHeight, node.crop);
          const pxX = Math.round(thread.anchor.nx * eff.width);
          const pxY = Math.round(thread.anchor.ny * eff.height);
          coordDetail += ` / pixel (${pxX}, ${pxY})`;
        } else if (node.type === "video") {
          const pxX = Math.round(thread.anchor.nx * node.naturalWidth);
          const pxY = Math.round(thread.anchor.ny * node.naturalHeight);
          coordDetail += ` / pixel (${pxX}, ${pxY})`;
          if (thread.anchor.timestamp !== undefined) {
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

  public buildAgentMarkdownContext(actor?: ActorContext, focusSessionRef?: string): string {
    const scopedDoc = filterDocumentForActor(this.doc, actor);
    const lines: string[] = [];
    lines.push(`# Design Canvas: ${scopedDoc.name} (v${scopedDoc.currentVersion})`);
    lines.push(
      `Items: ${scopedDoc.nodes.length} | Groups: ${scopedDoc.groups.length} | Focus Sessions: ${scopedDoc.focusSessions.length} | Comment Threads: ${scopedDoc.threads.length} (${
        scopedDoc.threads.filter((t) => t.status === "open").length
      } open)`,
    );
    lines.push("");

    const activeSession = focusSessionRef
      ? findFocusSession(scopedDoc, focusSessionRef)
      : scopedDoc.focusSessions.find((s) => s.id === scopedDoc.activeFocusSessionId) ??
        scopedDoc.focusSessions[0] ??
        null;

    // Show active / requested focus prominently (preserving CURRENT USER FOCUS heading)
    if (activeSession && (activeSession.groupIds.length > 0 || activeSession.nodeIds.length > 0)) {
      const focusedGroups = activeSession.groupIds
        .map((id) => scopedDoc.groups.find((g) => g.id === id))
        .filter((g): g is CanvasGroup => Boolean(g));
      const focusedNodes = activeSession.nodeIds
        .map((id) => scopedDoc.nodes.find((n) => n.id === id))
        .filter((n): n is CanvasNode => Boolean(n));
      const totalFocused = focusedGroups.length + focusedNodes.length;
      if (totalFocused > 0) {
        lines.push(
          `## 🎯 CURRENT USER FOCUS — "${activeSession.name}" (${totalFocused} ${totalFocused === 1 ? "target" : "targets"})`,
        );
        lines.push(
          `- **Sandbox:** \`${activeSession.restrictionMode}\` | **Allow Create:** ${activeSession.allowCreate ? "yes" : "no"} | **Exclusive Write Lock:** ${activeSession.exclusiveWriteLock ? "LOCKED 🔒" : "no"}${
            activeSession.assignedAgent ? ` | **Assigned Agent:** ${activeSession.assignedAgent}` : ""
          }`,
        );
        if (activeSession.note.trim()) {
          lines.push(`- **Focus Cue:** ${activeSession.note.trim()}`);
        }
        for (const group of focusedGroups) {
          const members = scopedDoc.nodes.filter((n) => n.groupId === group.id);
          lines.push(
            `- **Focused Group:** ${group.title} (id: \`${group.id}\`, ${members.length} ${
              members.length === 1 ? "member" : "members"
            })${group.description.trim() ? ` — Shared Context: ${group.description.trim()}` : ""}`,
          );
        }
        for (const node of focusedNodes) {
          const parentGroup = node.groupId ? scopedDoc.groups.find((g) => g.id === node.groupId) : null;
          lines.push(
            `- **Focused Node:** [${node.type}] ${node.title} (id: \`${node.id}\`)${
              parentGroup ? ` (in group "${parentGroup.title}")` : ""
            }`,
          );
        }
        lines.push("");
      }
    }

    // List other named focus sessions if multiple exist
    const otherSessions = scopedDoc.focusSessions.filter((s) => s.id !== activeSession?.id);
    if (otherSessions.length > 0) {
      lines.push(`## Named Focus Sessions (${scopedDoc.focusSessions.length} total)`);
      for (const s of scopedDoc.focusSessions) {
        const count = s.groupIds.length + s.nodeIds.length;
        const lockLabel = s.exclusiveWriteLock ? " · 🔒 Exclusive Lock" : "";
        const agentLabel = s.assignedAgent ? ` · Agent: ${s.assignedAgent}` : "";
        lines.push(
          `- **${s.name}** (id: \`${s.id}\`, ${count} target${count === 1 ? "" : "s"}, sandbox: \`${s.restrictionMode}\`${lockLabel}${agentLabel})${
            s.note.trim() ? ` — ${s.note.trim()}` : ""
          }`,
        );
      }
      lines.push("");
    }

    if (scopedDoc.nodes.length === 0 && scopedDoc.groups.length === 0 && scopedDoc.threads.length === 0) {
      lines.push("_The canvas is currently empty._");
      return lines.join("\n");
    }

    const groupedNodeIds = new Set<string>();
    for (const group of scopedDoc.groups) {
      const members = scopedDoc.nodes.filter((n) => n.groupId === group.id);
      for (const m of members) groupedNodeIds.add(m.id);
      const groupSessions = scopedDoc.focusSessions.filter((s) => s.groupIds.includes(group.id));
      const focusTag =
        groupSessions.length > 0
          ? ` 🎯 FOCUSED (${groupSessions.map((s) => `${s.name}${s.exclusiveWriteLock ? " 🔒" : ""}`).join(", ")})`
          : "";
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
        this.appendNodeMarkdown(lines, scopedDoc, member, "###");
      }
    }

    const ungroupedNodes = scopedDoc.nodes.filter((n) => !groupedNodeIds.has(n.id));
    for (const node of ungroupedNodes) {
      this.appendNodeMarkdown(lines, scopedDoc, node, "##");
    }

    const canvasThreads = scopedDoc.threads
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
