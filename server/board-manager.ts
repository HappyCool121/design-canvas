import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { nanoid } from "nanoid";
import type {
  AgentActivityEvent,
  BoardSummary,
  CanvasDocument,
  CanvasVersionSummary,
} from "../shared/types.js";
import { CanvasStore, createEmptyCanvasDocument, normalizeCanvasDocument } from "./store.js";
import { SnapshotCache } from "./snapshot-cache.js";
import { cancelAllScreenshots } from "./screenshot.js";

export interface BoardRecord {
  id: string;
  name: string;
  workspaceId?: string | null;
  workspacePath?: string | null;
  filePath?: string | null;
  lastKnownFileHash?: string | null;
  nodeCount?: number;
  openThreadCount?: number;
  focusSessionCount?: number;
  currentVersion?: number;
  createdAt: string;
  updatedAt: string;
}

export interface DismissedBoardRecord {
  id: string;
  filePath: string;
  dismissedAt: string;
}

interface BoardRegistryFile {
  boards: Record<string, BoardRecord>;
  workspaceActiveBoard: Record<string, string>;
  lastActiveBoardId: string;
  dismissedFilePaths?: string[];
  dismissedBoards?: Record<string, DismissedBoardRecord>;
}

export type AttachEditorStatus = "attached" | "hydrated" | "stale_rejected" | "detached_conflict";

export interface AttachEditorResult {
  board: ManagedBoard;
  status: AttachEditorStatus;
  attachStatus: AttachEditorStatus;
  fileBacked: boolean;
}

export interface ManagedBoard {
  id: string;
  store: CanvasStore;
  snapshotCache: SnapshotCache;
  record: BoardRecord;
  lastKnownFileHash: string | null;
  ephemeral?: boolean;
}

const SKIP_SCAN_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "dist-server",
  "orca-plugin",
  ".next",
  ".nuxt",
  "build",
  "target",
  "vendor",
  ".turbo",
]);

function sanitizeBoardId(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  return cleaned || "default";
}

function slugifyBoardFilename(raw: string): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || "board";
}

function canonicalizeFilePath(filePath: string): string {
  const resolved = path.resolve(filePath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const parts: string[] = [];
    let cur = resolved;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      parts.unshift(path.basename(cur));
      cur = parent;
      try {
        const realAncestor = fs.realpathSync(cur);
        return path.join(realAncestor, ...parts);
      } catch {
        // Walk up until an existing ancestor is found
      }
    }
    return resolved;
  }
}

function deriveWorktreeBoardId(canonicalPath: string): string {
  const digest = crypto.createHash("sha256").update(canonicalPath).digest("hex").slice(0, 10);
  return `board_${digest}`;
}

function computeFileSha256(content: string | Buffer): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function resolveContainedWorkspacePath(
  workspacePath: string,
  relativePath: string,
): { absPath: string; relPath: string } {
  const trimmed = relativePath.trim();
  if (!trimmed || path.isAbsolute(trimmed)) {
    throw new Error(`Invalid workspace board path "${relativePath}": must be a relative path inside the workspace.`);
  }
  const canonicalRoot = canonicalizeFilePath(workspacePath);
  const candidate = path.resolve(canonicalRoot, trimmed);
  const rel = path.relative(canonicalRoot, candidate);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Invalid workspace board path "${relativePath}": escapes workspace directory.`);
  }
  const canonicalCandidate = canonicalizeFilePath(candidate);
  const canonicalRel = path.relative(canonicalRoot, canonicalCandidate);
  if (!canonicalRel || canonicalRel.startsWith("..") || path.isAbsolute(canonicalRel)) {
    throw new Error(`Invalid workspace board path "${relativePath}": symlink escapes workspace directory.`);
  }
  return { absPath: canonicalCandidate, relPath: canonicalRel };
}

function validateParsedCanvasFile(parsed: unknown): parsed is Partial<CanvasDocument> {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return false;
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.nodes !== undefined && !Array.isArray(obj.nodes)) return false;
  if (obj.groups !== undefined && !Array.isArray(obj.groups)) return false;
  if (obj.threads !== undefined && !Array.isArray(obj.threads)) return false;
  if (obj.focusSessions !== undefined && !Array.isArray(obj.focusSessions)) return false;
  return true;
}

function extractSemanticDocumentFingerprint(doc: CanvasDocument): string {
  return JSON.stringify({
    name: doc.name,
    nodes: doc.nodes,
    groups: doc.groups,
    threads: doc.threads,
    focusSessions: doc.focusSessions.map((s) => ({
      id: s.id,
      name: s.name,
      color: s.color,
      nodeIds: s.nodeIds,
      groupIds: s.groupIds,
      note: s.note,
      restrictionMode: s.restrictionMode,
      allowCreate: s.allowCreate,
      exclusiveWriteLock: s.exclusiveWriteLock,
      assignedAgent: s.assignedAgent ?? null,
    })),
  });
}

function defaultBoardsRoot(): string {
  if (process.env.CANVAS_DATA_DIR) {
    return path.resolve(process.env.CANVAS_DATA_DIR);
  }
  return path.join(os.homedir(), ".orca-design-canvas");
}

function resolveGitExcludePath(workspacePath: string): string | null {
  try {
    const out = execFileSync("git", ["rev-parse", "--git-path", "info/exclude"], {
      cwd: workspacePath,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    }).trim();
    if (out) {
      return path.resolve(workspacePath, out);
    }
  } catch {
    // Fall back to direct .git inspection when git CLI is unavailable or dir is a minimal fixture
  }

  const gitDot = path.join(workspacePath, ".git");
  if (!fs.existsSync(gitDot)) return null;
  let gitDir = gitDot;
  const stat = fs.statSync(gitDot);
  if (stat.isFile()) {
    const content = fs.readFileSync(gitDot, "utf-8").trim();
    const match = content.match(/^gitdir:\s*(.+)$/i);
    if (!match) return null;
    gitDir = path.resolve(workspacePath, match[1].trim());
    // Linked worktree: info/exclude lives under the repository's common git dir
    const commondirFile = path.join(gitDir, "commondir");
    if (fs.existsSync(commondirFile)) {
      const commonRel = fs.readFileSync(commondirFile, "utf-8").trim();
      if (commonRel) {
        gitDir = path.resolve(gitDir, commonRel);
      }
    }
  }
  return path.join(gitDir, "info", "exclude");
}

function ensureGitInfoExclude(workspacePath: string, relativePath: string): void {
  try {
    const excludePath = resolveGitExcludePath(workspacePath);
    if (!excludePath) return;
    fs.mkdirSync(path.dirname(excludePath), { recursive: true });
    const normalizedEntry = relativePath.replace(/\\/g, "/").replace(/^\.\//, "");
    const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, "utf-8") : "";
    const lines = existing.split(/\r?\n/).map((l) => l.trim());
    if (lines.includes(normalizedEntry) || lines.includes(`/${normalizedEntry}`)) return;
    const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
    fs.appendFileSync(excludePath, `${prefix}# Design Canvas workspace board\n${normalizedEntry}\n`, "utf-8");
  } catch {
    // Non-fatal: workspace may not be a Git repo or gitdir may be read-only
  }
}

export class BoardManager {
  public readonly rootDir: string;
  private readonly boardsDir: string;
  private readonly registryPath: string;
  private readonly singleStoreMode: boolean;
  private readonly loaded = new Map<string, ManagedBoard>();
  private readonly storeUnsubs = new Map<string, Array<() => void>>();
  private readonly lastFileWriteErrors = new Map<string, string | null>();
  private readonly boardAttachedClients = new Map<string, Set<string>>();
  private readonly events = new EventEmitter();
  private registry: BoardRegistryFile;
  private activeWorkspaceId: string | null = null;
  private activeWorkspacePath: string | null = null;

  constructor(options?: { rootDir?: string; singleStore?: CanvasStore; singleSnapshotCache?: SnapshotCache }) {
    if (options?.singleStore) {
      this.singleStoreMode = true;
      this.rootDir = options.singleStore.dataDir;
      this.boardsDir = this.rootDir;
      this.registryPath = path.join(this.rootDir, "registry.json");
      const doc = options.singleStore.getCanvas();
      const now = doc.updatedAt || new Date().toISOString();
      const record: BoardRecord = {
        id: doc.id || "default",
        name: doc.name,
        createdAt: now,
        updatedAt: now,
      };
      this.registry = {
        boards: { [record.id]: record },
        workspaceActiveBoard: {},
        lastActiveBoardId: record.id,
        dismissedFilePaths: [],
        dismissedBoards: {},
      };
      const snapshotCache = options.singleSnapshotCache ?? new SnapshotCache(options.singleStore.dataDir);
      this.registerLoadedBoard({
        id: record.id,
        store: options.singleStore,
        snapshotCache,
        record,
        lastKnownFileHash: null,
      });
      return;
    }

    this.singleStoreMode = false;
    this.rootDir = path.resolve(options?.rootDir || defaultBoardsRoot());
    this.boardsDir = path.join(this.rootDir, "boards");
    this.registryPath = path.join(this.rootDir, "registry.json");
    fs.mkdirSync(this.boardsDir, { recursive: true });
    this.registry = this.loadRegistry();
    // Ensure a default board exists
    this.getOrLoadBoard(this.registry.lastActiveBoardId || "default");
  }

  private loadRegistry(): BoardRegistryFile {
    if (!fs.existsSync(this.registryPath)) {
      const now = new Date().toISOString();
      const initial: BoardRegistryFile = {
        boards: {
          default: {
            id: "default",
            name: "Untitled Design Board",
            createdAt: now,
            updatedAt: now,
          },
        },
        workspaceActiveBoard: {},
        lastActiveBoardId: "default",
        dismissedFilePaths: [],
        dismissedBoards: {},
      };
      this.saveRegistry(initial);
      return initial;
    }
    try {
      const raw = fs.readFileSync(this.registryPath, "utf-8");
      const parsed = JSON.parse(raw) as Partial<BoardRegistryFile>;
      const now = new Date().toISOString();
      const dismissedBoards: Record<string, DismissedBoardRecord> = {};
      if (parsed.dismissedBoards && typeof parsed.dismissedBoards === "object" && !Array.isArray(parsed.dismissedBoards)) {
        for (const [key, entry] of Object.entries(parsed.dismissedBoards)) {
          if (!entry || typeof entry !== "object") continue;
          const filePath = typeof entry.filePath === "string" ? entry.filePath.trim() : "";
          if (!filePath) continue;
          const safeId = sanitizeBoardId(typeof entry.id === "string" && entry.id.trim() ? entry.id : key);
          dismissedBoards[safeId] = {
            id: safeId,
            filePath: canonicalizeFilePath(filePath),
            dismissedAt: typeof entry.dismissedAt === "string" && entry.dismissedAt.trim() ? entry.dismissedAt : now,
          };
        }
      }
      const dismissedPathSet = new Set<string>(
        Array.isArray(parsed.dismissedFilePaths)
          ? parsed.dismissedFilePaths
              .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
              .map((p) => canonicalizeFilePath(p))
          : [],
      );
      for (const entry of Object.values(dismissedBoards)) {
        dismissedPathSet.add(entry.filePath);
      }
      return {
        boards: parsed.boards && typeof parsed.boards === "object" ? parsed.boards : {},
        workspaceActiveBoard:
          parsed.workspaceActiveBoard && typeof parsed.workspaceActiveBoard === "object"
            ? parsed.workspaceActiveBoard
            : {},
        lastActiveBoardId: typeof parsed.lastActiveBoardId === "string" && parsed.lastActiveBoardId.trim()
          ? parsed.lastActiveBoardId
          : "default",
        dismissedFilePaths: Array.from(dismissedPathSet),
        dismissedBoards,
      };
    } catch {
      const now = new Date().toISOString();
      return {
        boards: {
          default: {
            id: "default",
            name: "Untitled Design Board",
            createdAt: now,
            updatedAt: now,
          },
        },
        workspaceActiveBoard: {},
        lastActiveBoardId: "default",
        dismissedFilePaths: [],
        dismissedBoards: {},
      };
    }
  }

  private saveRegistry(reg: BoardRegistryFile = this.registry): void {
    if (this.singleStoreMode) return;
    fs.mkdirSync(this.rootDir, { recursive: true });
    const tmp = `${this.registryPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(reg, null, 2), "utf-8");
    fs.renameSync(tmp, this.registryPath);
  }

  private isFilePathDismissed(filePath: string): boolean {
    const canonical = canonicalizeFilePath(filePath);
    const list = this.registry.dismissedFilePaths;
    if (list && list.some((entry) => canonicalizeFilePath(entry) === canonical)) {
      return true;
    }
    const dismissedBoards = this.registry.dismissedBoards;
    if (!dismissedBoards) return false;
    return Object.values(dismissedBoards).some((entry) => canonicalizeFilePath(entry.filePath) === canonical);
  }

  private dismissFilePath(filePath: string): void {
    const canonical = canonicalizeFilePath(filePath);
    const list = this.registry.dismissedFilePaths ?? [];
    if (!list.some((entry) => canonicalizeFilePath(entry) === canonical)) {
      list.push(canonical);
      this.registry.dismissedFilePaths = list;
    }
  }

  private dismissBoardRecord(boardId: string, filePath: string): void {
    const safeId = sanitizeBoardId(boardId);
    const canonical = canonicalizeFilePath(filePath);
    const dismissedBoards = this.registry.dismissedBoards ?? {};
    dismissedBoards[safeId] = {
      id: safeId,
      filePath: canonical,
      dismissedAt: new Date().toISOString(),
    };
    this.registry.dismissedBoards = dismissedBoards;
    this.dismissFilePath(canonical);
  }

  private findDismissedBoardByFilePath(canonicalPath: string): DismissedBoardRecord | undefined {
    const dismissedBoards = this.registry.dismissedBoards;
    if (!dismissedBoards) return undefined;
    return Object.values(dismissedBoards).find(
      (entry) => canonicalizeFilePath(entry.filePath) === canonicalPath,
    );
  }

  private isBoardIdReservedForOtherFile(boardId: string, canonicalFilePath: string | null): boolean {
    const safeId = sanitizeBoardId(boardId);
    const dismissed = this.registry.dismissedBoards?.[safeId];
    if (!dismissed) return false;
    if (!canonicalFilePath) return true;
    return canonicalizeFilePath(dismissed.filePath) !== canonicalFilePath;
  }

  private deriveUniqueBoardId(canonicalPath: string): string {
    let candidate = deriveWorktreeBoardId(canonicalPath);
    let salt = 1;
    while (true) {
      const existing = this.registry.boards[candidate];
      const existingMatches =
        existing?.filePath && canonicalizeFilePath(existing.filePath) === canonicalPath;
      const reservedByOther = this.isBoardIdReservedForOtherFile(candidate, canonicalPath);
      if ((!existing || existingMatches) && !reservedByOther) {
        return candidate;
      }
      const digest = crypto
        .createHash("sha256")
        .update(`${canonicalPath}#${salt++}`)
        .digest("hex")
        .slice(0, 10);
      candidate = `board_${digest}`;
    }
  }

  private undismissFilePath(filePath: string): boolean {
    const canonical = canonicalizeFilePath(filePath);
    let changed = false;
    const list = this.registry.dismissedFilePaths;
    if (list && list.length > 0) {
      const next = list.filter((entry) => canonicalizeFilePath(entry) !== canonical);
      if (next.length !== list.length) {
        this.registry.dismissedFilePaths = next;
        changed = true;
      }
    }
    const dismissedBoards = this.registry.dismissedBoards;
    if (dismissedBoards) {
      for (const [id, entry] of Object.entries(dismissedBoards)) {
        if (canonicalizeFilePath(entry.filePath) === canonical) {
          delete dismissedBoards[id];
          changed = true;
        }
      }
    }
    return changed;
  }

  private removeDismissedBoard(boardId: string): DismissedBoardRecord | null {
    const safeId = sanitizeBoardId(boardId);
    const dismissedBoards = this.registry.dismissedBoards;
    const removed = dismissedBoards?.[safeId] ?? null;
    if (!removed || !dismissedBoards) return null;
    delete dismissedBoards[safeId];
    const canonical = canonicalizeFilePath(removed.filePath);
    const stillReferenced = Object.values(dismissedBoards).some(
      (entry) => canonicalizeFilePath(entry.filePath) === canonical,
    );
    if (!stillReferenced && this.registry.dismissedFilePaths) {
      this.registry.dismissedFilePaths = this.registry.dismissedFilePaths.filter(
        (entry) => canonicalizeFilePath(entry) !== canonical,
      );
    }
    return removed;
  }

  private setBoardLastKnownFileHash(managed: ManagedBoard, hash: string | null, persist = true): void {
    const changed = managed.record.lastKnownFileHash !== hash;
    managed.lastKnownFileHash = hash;
    managed.record.lastKnownFileHash = hash;
    if (persist && changed && !this.singleStoreMode && !managed.ephemeral) {
      this.registry.boards[managed.id] = managed.record;
      this.saveRegistry();
    }
  }

  private findRecordByCanonicalFilePath(canonicalPath: string): BoardRecord | undefined {
    return Object.values(this.registry.boards).find(
      (b) => Boolean(b.filePath) && canonicalizeFilePath(b.filePath!) === canonicalPath,
    );
  }

  private syncRecordStats(record: BoardRecord, doc: CanvasDocument): void {
    record.name = doc.name;
    record.updatedAt = doc.updatedAt;
    record.nodeCount = doc.nodes.length;
    record.openThreadCount = doc.threads.filter((t) => t.status === "open").length;
    record.focusSessionCount = doc.focusSessions.length;
    record.currentVersion = doc.currentVersion;
  }

  private registerLoadedBoard(managed: ManagedBoard): void {
    // Dispose any prior subscriptions if re-registering
    const priorUnsubs = this.storeUnsubs.get(managed.id);
    if (priorUnsubs) {
      for (const unsub of priorUnsubs) unsub();
    }
    this.loaded.set(managed.id, managed);
    this.syncRecordStats(managed.record, managed.store.getCanvas());
    const unsubs: Array<() => void> = [];
    unsubs.push(
      managed.store.onChange((document) => {
        if (!this.loaded.has(managed.id)) return;
        this.syncRecordStats(managed.record, document);
        // If backed by a workspace .canvas.json file on disk, keep it mirrored atomically
        // BEFORE saving registry.json so record.lastKnownFileHash is persisted in the same pass.
        if (managed.record.filePath) {
          this.writeDocumentToFileSafe(managed.id, managed.record.filePath, document, false);
        }
        if (!this.singleStoreMode && !managed.ephemeral) {
          this.registry.boards[managed.id] = managed.record;
          this.saveRegistry();
        }
        this.events.emit("change", { boardId: managed.id, document });
      }),
    );
    unsubs.push(
      managed.store.onActivity((activity) => {
        if (!this.loaded.has(managed.id)) return;
        this.events.emit("activity", { boardId: managed.id, activity });
      }),
    );
    unsubs.push(
      managed.store.onHistory((payload) => {
        if (!this.loaded.has(managed.id)) return;
        this.events.emit("history", { boardId: managed.id, ...payload });
      }),
    );
    this.storeUnsubs.set(managed.id, unsubs);
  }

  private recordFileWriteError(boardId: string, error: string | null): void {
    const prev = this.lastFileWriteErrors.get(boardId) ?? null;
    if (error === null) {
      this.lastFileWriteErrors.delete(boardId);
    } else {
      this.lastFileWriteErrors.set(boardId, error);
    }
    if (prev !== error) {
      this.events.emit("file-write-error", { boardId, error });
    }
  }

  public getFileWriteError(boardId: string): string | null {
    const safeId = sanitizeBoardId(boardId);
    return this.lastFileWriteErrors.get(safeId) ?? null;
  }

  /**
   * P1-03: Pre-flight backing-file integrity check executed BEFORE mutating a file-backed board.
   * Verifies the backing file still exists (when previously tracked), is a writable regular file,
   * parses as valid canvas JSON, and matches `lastKnownFileHash`.
   * Sets `fileWriteError` and throws BEFORE the in-memory store commits if any check fails.
   */
  public assertBackingFileClean(boardId: string): void {
    const safeId = sanitizeBoardId(boardId);
    const managed = this.loaded.get(safeId) ?? this.findBoard(boardId);
    if (!managed || !managed.record.filePath) return;

    const filePath = managed.record.filePath;
    if (!fs.existsSync(filePath)) {
      if (managed.lastKnownFileHash !== null) {
        const msg = "Backing file was moved or deleted on disk; refusing to recreate automatically.";
        this.recordFileWriteError(managed.id, msg);
        throw new Error(msg);
      }
      return;
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch (err) {
      const msg = `Failed to inspect backing canvas file "${filePath}": ${err instanceof Error ? err.message : String(err)}`;
      this.recordFileWriteError(managed.id, msg);
      throw new Error(msg);
    }
    if (!stat.isFile()) {
      const msg = `Failed to write backing canvas file "${filePath}": target is not a regular file.`;
      this.recordFileWriteError(managed.id, msg);
      throw new Error(msg);
    }

    try {
      fs.accessSync(filePath, fs.constants.R_OK | fs.constants.W_OK);
      fs.accessSync(path.dirname(filePath), fs.constants.W_OK);
    } catch (err) {
      const msg = `Backing canvas file "${filePath}" is not writable: ${err instanceof Error ? err.message : String(err)}`;
      this.recordFileWriteError(managed.id, msg);
      throw new Error(msg);
    }

    let currentBuf: Buffer;
    let parsedDisk: unknown;
    try {
      currentBuf = fs.readFileSync(filePath);
      parsedDisk = JSON.parse(currentBuf.toString("utf-8"));
    } catch {
      const msg = "Backing file was externally modified with invalid JSON; refusing to overwrite.";
      this.recordFileWriteError(managed.id, msg);
      throw new Error(msg);
    }
    if (!validateParsedCanvasFile(parsedDisk)) {
      const msg = "Backing file was externally modified with invalid JSON; refusing to overwrite.";
      this.recordFileWriteError(managed.id, msg);
      throw new Error(msg);
    }

    const currentHash = computeFileSha256(currentBuf);
    if (managed.lastKnownFileHash !== null && currentHash !== managed.lastKnownFileHash) {
      const msg = "Backing file changed externally on disk; reload or reconcile before saving.";
      this.recordFileWriteError(managed.id, msg);
      throw new Error(msg);
    }
  }

  private writeDocumentToFileSafe(
    boardId: string,
    filePath: string,
    doc: CanvasDocument,
    persistHashToRegistry = true,
  ): boolean {
    let tmp: string | null = null;
    const managed = this.loaded.get(boardId);
    try {
      const dir = path.dirname(filePath);
      const serialized = JSON.stringify(doc, null, 2) + "\n";
      const nextHash = computeFileSha256(serialized);
      if (!fs.existsSync(filePath)) {
        if (managed && managed.lastKnownFileHash !== null) {
          this.recordFileWriteError(
            boardId,
            "Backing file was moved or deleted on disk; refusing to recreate automatically.",
          );
          return false;
        }
        fs.mkdirSync(dir, { recursive: true });
      } else {
        fs.mkdirSync(dir, { recursive: true });
        const currentBuf = fs.readFileSync(filePath);
        const currentText = currentBuf.toString("utf-8");
        const currentHash = computeFileSha256(currentBuf);
        if (currentText === serialized) {
          if (managed) this.setBoardLastKnownFileHash(managed, currentHash, persistHashToRegistry);
          this.recordFileWriteError(boardId, null);
          return true;
        }

        let diskIsValidJson = false;
        try {
          const parsedDisk: unknown = JSON.parse(currentText);
          diskIsValidJson = validateParsedCanvasFile(parsedDisk);
        } catch {
          diskIsValidJson = false;
        }

        const lastHash = managed?.lastKnownFileHash ?? null;
        if (!diskIsValidJson) {
          this.recordFileWriteError(
            boardId,
            "Backing file was externally modified with invalid JSON; refusing to overwrite.",
          );
          return false;
        }
        if (lastHash !== null && currentHash !== lastHash) {
          this.recordFileWriteError(
            boardId,
            "Backing file changed externally on disk; reload or reconcile before saving.",
          );
          return false;
        }
      }
      tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, serialized, "utf-8");
      fs.renameSync(tmp, filePath);
      tmp = null;
      if (managed) this.setBoardLastKnownFileHash(managed, nextHash, persistHashToRegistry);
      this.recordFileWriteError(boardId, null);
      return true;
    } catch (err) {
      if (tmp) {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {
          // Best-effort temp cleanup
        }
      }
      const message = err instanceof Error ? err.message : String(err);
      this.recordFileWriteError(boardId, `Failed to write backing canvas file "${filePath}": ${message}`);
      return false;
    }
  }

  public onChange(listener: (payload: { boardId: string; document: CanvasDocument }) => void): () => void {
    this.events.on("change", listener);
    return () => this.events.off("change", listener);
  }

  public onActivity(listener: (payload: { boardId: string; activity: AgentActivityEvent }) => void): () => void {
    this.events.on("activity", listener);
    return () => this.events.off("activity", listener);
  }

  public onHistory(
    listener: (payload: { boardId: string; latestVersion: CanvasVersionSummary; totalVersions: number }) => void,
  ): () => void {
    this.events.on("history", listener);
    return () => this.events.off("history", listener);
  }

  public onRegistryChanged(listener: () => void): () => void {
    this.events.on("registry", listener);
    return () => this.events.off("registry", listener);
  }

  public onFileWriteError(listener: (payload: { boardId: string; error: string | null }) => void): () => void {
    this.events.on("file-write-error", listener);
    return () => this.events.off("file-write-error", listener);
  }

  public getActiveWorkspace(): { workspaceId: string | null; workspacePath: string | null } {
    return { workspaceId: this.activeWorkspaceId, workspacePath: this.activeWorkspacePath };
  }

  public getActiveBoardId(workspaceId?: string | null, options?: { createIfMissing?: boolean }): string {
    if (this.singleStoreMode) {
      return this.registry.lastActiveBoardId;
    }
    const wsId = workspaceId !== undefined ? workspaceId : this.activeWorkspaceId;
    if (wsId) {
      const mapped = this.registry.workspaceActiveBoard[wsId];
      if (mapped && this.registry.boards[mapped]) {
        return mapped;
      }
      // Prefer the most recently updated board belonging to this workspace
      const wsBoards = Object.values(this.registry.boards)
        .filter((b) => b.workspaceId === wsId)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      if (wsBoards.length > 0) {
        this.registry.workspaceActiveBoard[wsId] = wsBoards[0].id;
        return wsBoards[0].id;
      }
      // Fresh workspace with no boards yet: create an isolated workspace board rather than leaking another workspace's board
      if (options?.createIfMissing !== false) {
        const wsPath = wsId === this.activeWorkspaceId ? this.activeWorkspacePath : null;
        const folderLabel = wsPath ? path.basename(wsPath) : wsId;
        const boardName = `${folderLabel || "Workspace"} Canvas`;
        const created = this.createBoard({
          name: boardName,
          workspaceId: wsId,
          workspacePath: wsPath,
          setActive: false,
        });
        this.registry.workspaceActiveBoard[wsId] = created.id;
        this.registry.lastActiveBoardId = created.id;
        this.saveRegistry();
        return created.id;
      }
    }
    return this.registry.lastActiveBoardId || "default";
  }

  public setActiveWorkspace(workspaceId: string | null, workspacePath?: string | null): string {
    this.activeWorkspaceId = workspaceId;
    this.activeWorkspacePath = workspacePath ? canonicalizeFilePath(workspacePath) : null;
    if (!this.singleStoreMode && workspaceId && this.activeWorkspacePath) {
      this.discoverWorkspaceBoards(workspaceId, this.activeWorkspacePath);
    }
    const activeId = this.getActiveBoardId(workspaceId);
    if (!this.singleStoreMode) {
      this.registry.lastActiveBoardId = activeId;
      this.saveRegistry();
      this.events.emit("registry");
    }
    return activeId;
  }

  public setActiveBoard(boardId: string, workspaceId?: string | null): ManagedBoard {
    if (this.singleStoreMode) {
      throw new Error("Cannot switch active board in standalone single-board mode.");
    }
    const board = this.findBoard(boardId);
    if (!board) {
      throw new Error(`Board "${boardId}" not found`);
    }
    const wsId = workspaceId ?? this.activeWorkspaceId;
    if (wsId) {
      this.registry.workspaceActiveBoard[wsId] = board.id;
    }
    this.registry.lastActiveBoardId = board.id;
    this.saveRegistry();
    this.events.emit("registry");
    return board;
  }

  public getOrLoadBoard(boardId: string, seed?: Partial<BoardRecord>): ManagedBoard {
    if (this.singleStoreMode) {
      const first = this.loaded.values().next().value;
      if (first) return first;
    }
    const safeId = sanitizeBoardId(boardId);
    const existing = this.loaded.get(safeId);
    if (existing) {
      let modified = false;
      if (seed?.workspaceId && !existing.record.workspaceId) {
        existing.record.workspaceId = seed.workspaceId;
        modified = true;
      }
      if (seed?.workspacePath && !existing.record.workspacePath) {
        existing.record.workspacePath = canonicalizeFilePath(seed.workspacePath);
        existing.store.setAllowedImportRoots([existing.record.workspacePath]);
        modified = true;
      } else if (existing.record.workspacePath) {
        existing.store.setAllowedImportRoots([canonicalizeFilePath(existing.record.workspacePath)]);
      }
      if (seed?.filePath && !existing.record.filePath) {
        existing.record.filePath = canonicalizeFilePath(seed.filePath);
        modified = true;
      }
      if (modified && !existing.ephemeral) {
        this.registry.boards[safeId] = existing.record;
        this.saveRegistry();
      }
      return existing;
    }

    const hadRecord = Boolean(this.registry.boards[safeId]);
    const now = new Date().toISOString();
    const record: BoardRecord = this.registry.boards[safeId] ?? {
      id: safeId,
      name: seed?.name?.trim() || "Untitled Design Board",
      workspaceId: seed?.workspaceId ?? null,
      workspacePath: seed?.workspacePath ? canonicalizeFilePath(seed.workspacePath) : null,
      filePath: seed?.filePath ? canonicalizeFilePath(seed.filePath) : null,
      createdAt: now,
      updatedAt: now,
    };
    let seedChanged = false;
    if (seed?.workspaceId && !record.workspaceId) {
      record.workspaceId = seed.workspaceId;
      seedChanged = true;
    }
    if (seed?.workspacePath && !record.workspacePath) {
      record.workspacePath = canonicalizeFilePath(seed.workspacePath);
      seedChanged = true;
    }
    if (seed?.filePath && !record.filePath) {
      record.filePath = canonicalizeFilePath(seed.filePath);
      seedChanged = true;
    }

    const dataDir = path.join(this.boardsDir, safeId);
    const store = new CanvasStore(dataDir, {
      boardId: safeId,
      defaultName: record.name,
      // P1-06: Scope storage-only board imports strictly to this board's own dataDir (never sibling boards in rootDir).
      allowedImportRoots: record.workspacePath ? [record.workspacePath] : [dataDir],
    });
    const snapshotCache = new SnapshotCache(dataDir);
    const loadedDoc = store.getCanvas();
    this.syncRecordStats(record, loadedDoc);

    // P1-03: Restore persisted lastKnownFileHash across restarts so missing/deleted backing files
    // are still detected and refused automatic recreation.
    const persistedHash =
      typeof record.lastKnownFileHash === "string" && record.lastKnownFileHash.trim().length > 0
        ? record.lastKnownFileHash.trim()
        : null;
    let lastKnownFileHash: string | null = persistedHash;
    if (record.filePath) {
      if (!fs.existsSync(record.filePath)) {
        if (lastKnownFileHash !== null) {
          this.recordFileWriteError(
            safeId,
            "Backing file was moved or deleted on disk; refusing to recreate automatically.",
          );
        }
      } else {
        try {
          const stat = fs.statSync(record.filePath);
          if (stat.isFile()) {
            const rawBuf = fs.readFileSync(record.filePath);
            const parsedDisk: unknown = JSON.parse(rawBuf.toString("utf-8"));
            if (validateParsedCanvasFile(parsedDisk)) {
              // P1-03: Pair (document, lastKnownFileHash) strictly — only adopt the disk hash if the disk
              // snapshot semantically matches the loaded store document.
              const currentDiskHash = computeFileSha256(rawBuf);
              const normalizedDisk = normalizeCanvasDocument(parsedDisk, safeId, record.name);
              if (
                extractSemanticDocumentFingerprint(normalizedDisk) ===
                extractSemanticDocumentFingerprint(loadedDoc)
              ) {
                lastKnownFileHash = currentDiskHash;
              } else if (lastKnownFileHash !== null && currentDiskHash !== lastKnownFileHash) {
                this.recordFileWriteError(
                  safeId,
                  "Backing file changed externally on disk; reload or reconcile before saving.",
                );
              } else {
                const storeHasLiveState =
                  loadedDoc.currentVersion > 1 ||
                  loadedDoc.nodes.length > 0 ||
                  loadedDoc.groups.length > 0 ||
                  loadedDoc.threads.length > 0;
                if (storeHasLiveState) {
                  // Store has live state that diverges from disk: mark hash as our live doc's hash so writes
                  // refuse to overwrite unmerged disk bytes and surface the conflict cleanly.
                  if (lastKnownFileHash === null) {
                    lastKnownFileHash = computeFileSha256(JSON.stringify(loadedDoc, null, 2) + "\n");
                  }
                  this.recordFileWriteError(
                    safeId,
                    "Backing file changed externally on disk; reload or reconcile before saving.",
                  );
                }
              }
            } else {
              this.recordFileWriteError(
                safeId,
                `Existing canvas file "${record.filePath}" contains invalid JSON and was not overwritten. Repair or move the file to recreate it.`,
              );
            }
          }
        } catch {
          this.recordFileWriteError(
            safeId,
            `Existing canvas file "${record.filePath}" contains invalid JSON and was not overwritten. Repair or move the file to recreate it.`,
          );
        }
      }
    }

    if (record.lastKnownFileHash !== lastKnownFileHash) {
      record.lastKnownFileHash = lastKnownFileHash;
      seedChanged = true;
    }

    this.registry.boards[safeId] = record;
    if (!hadRecord || seedChanged) {
      this.saveRegistry();
    }

    const managed: ManagedBoard = { id: safeId, store, snapshotCache, record, lastKnownFileHash };
    this.registerLoadedBoard(managed);
    return managed;
  }

  public isSingleStoreMode(): boolean {
    return this.singleStoreMode;
  }

  public findBoard(ref?: string | null): ManagedBoard | null {
    const trimmed = ref?.trim();
    if (this.singleStoreMode) {
      const sole = this.loaded.values().next().value ?? null;
      if (!sole) return null;
      if (!trimmed) return sole;
      const safeId = sanitizeBoardId(trimmed);
      if (
        trimmed === sole.id ||
        safeId === sole.id ||
        trimmed.toLowerCase() === sole.record.name.trim().toLowerCase()
      ) {
        return sole;
      }
      return null;
    }
    if (!trimmed) return null;
    const safeId = sanitizeBoardId(trimmed);
    if (this.loaded.has(trimmed)) {
      return this.loaded.get(trimmed)!;
    }
    if (this.registry.boards[trimmed]) {
      return this.getOrLoadBoard(trimmed);
    }
    if (this.loaded.has(safeId)) {
      return this.loaded.get(safeId)!;
    }
    if (this.registry.boards[safeId]) {
      return this.getOrLoadBoard(safeId);
    }
    const lower = trimmed.toLowerCase();
    const byName = Object.values(this.registry.boards).find(
      (b) => b.name.trim().toLowerCase() === lower,
    );
    if (byName) return this.getOrLoadBoard(byName.id);
    return null;
  }

  public resolveBoard(ref?: string | null, workspaceId?: string | null): ManagedBoard {
    const trimmed = ref?.trim();
    if (trimmed) {
      const found = this.findBoard(trimmed);
      if (!found) {
        throw new Error(`Board "${trimmed}" not found`);
      }
      return found;
    }
    if (this.singleStoreMode) {
      return this.loaded.values().next().value!;
    }
    return this.getOrLoadBoard(this.getActiveBoardId(workspaceId));
  }

  public createBoard(options: {
    name?: string;
    boardId?: string;
    workspaceId?: string | null;
    workspacePath?: string | null;
    filePath?: string | null;
    setActive?: boolean;
  }): ManagedBoard {
    if (this.singleStoreMode) {
      throw new Error("Cannot create additional boards in standalone single-board mode.");
    }
    let id = sanitizeBoardId(options.boardId || `board_${nanoid(10)}`);
    const name = options.name?.trim() || "Untitled Design Board";
    const canonicalFilePath = options.filePath ? canonicalizeFilePath(options.filePath) : null;
    if (this.isBoardIdReservedForOtherFile(id, canonicalFilePath)) {
      id = canonicalFilePath ? this.deriveUniqueBoardId(canonicalFilePath) : `board_${nanoid(10)}`;
    }
    const canonicalWorkspacePath = options.workspacePath
      ? canonicalizeFilePath(options.workspacePath)
      : this.activeWorkspacePath;
    if (canonicalFilePath) {
      this.undismissFilePath(canonicalFilePath);
    }
    const managed = this.getOrLoadBoard(id, {
      name,
      workspaceId: options.workspaceId ?? this.activeWorkspaceId,
      workspacePath: canonicalWorkspacePath,
      filePath: canonicalFilePath,
    });
    if (managed.store.getCanvas().name !== name) {
      managed.store.renameCanvas(name);
    }
    if (canonicalFilePath) {
      this.writeDocumentToFileSafe(managed.id, canonicalFilePath, managed.store.getCanvas());
    }
    if (options.setActive !== false) {
      this.setActiveBoard(managed.id, options.workspaceId ?? this.activeWorkspaceId);
    } else {
      this.saveRegistry();
      this.events.emit("registry");
    }
    return managed;
  }

  /**
   * Materializes an existing storage-only board to a workspace `.canvas.json` file
   * without overwriting any existing unrelated file on disk.
   * If the board is already file-backed (even in another workspace), returns its
   * existing owning file identity directly without cloning or rebinding workspaces (H3).
   */
  public materializeBoardToFile(
    boardId: string,
    params: {
      workspaceId: string;
      workspacePath: string;
      preferredRelativePath?: string;
      autoExclude?: boolean;
    },
  ): {
    board: ManagedBoard;
    relativePath: string;
    absolutePath: string;
    workspaceId?: string | null;
    workspacePath?: string | null;
  } {
    const managed = this.resolveBoard(boardId);
    const canonicalWsPath = canonicalizeFilePath(params.workspacePath);

    // H3: If already file-backed (in this or another workspace), NEVER clone or rebind its workspaceId/filePath!
    if (managed.record.filePath) {
      const canonicalExisting = canonicalizeFilePath(managed.record.filePath);
      const relInRequested = path.relative(canonicalWsPath, canonicalExisting);
      if (relInRequested && !relInRequested.startsWith("..") && !path.isAbsolute(relInRequested)) {
        return {
          board: managed,
          relativePath: relInRequested,
          absolutePath: canonicalExisting,
          workspaceId: managed.record.workspaceId ?? params.workspaceId,
          workspacePath: managed.record.workspacePath ?? canonicalWsPath,
        };
      }
      const ownerWsPath = managed.record.workspacePath ? canonicalizeFilePath(managed.record.workspacePath) : null;
      const relInOwner = ownerWsPath ? path.relative(ownerWsPath, canonicalExisting) : "";
      const relativePath =
        relInOwner && !relInOwner.startsWith("..") && !path.isAbsolute(relInOwner)
          ? relInOwner
          : canonicalExisting;
      return {
        board: managed,
        relativePath,
        absolutePath: canonicalExisting,
        workspaceId: managed.record.workspaceId ?? null,
        workspacePath: ownerWsPath,
      };
    }

    const slug = slugifyBoardFilename(managed.store.getCanvas().name || managed.record.name || managed.id);
    const candidates: string[] = [];
    if (params.preferredRelativePath?.trim()) {
      candidates.push(params.preferredRelativePath.trim());
    }
    candidates.push(
      `.orca/${slug}.canvas.json`,
      `.orca/${slug}-${managed.id.slice(-6)}.canvas.json`,
      `.orca/${managed.id}.canvas.json`,
    );

    let chosen: { absPath: string; relPath: string } | null = null;
    for (const candidateRel of candidates) {
      const contained = resolveContainedWorkspacePath(canonicalWsPath, candidateRel);
      if (!fs.existsSync(contained.absPath) && !this.isFilePathDismissed(contained.absPath)) {
        chosen = contained;
        break;
      }
    }
    if (!chosen) {
      chosen = resolveContainedWorkspacePath(canonicalWsPath, `.orca/${managed.id}-${nanoid(4)}.canvas.json`);
    }

    const doc = managed.store.getCanvas();
    const serialized = JSON.stringify(doc, null, 2) + "\n";
    fs.mkdirSync(path.dirname(chosen.absPath), { recursive: true });
    fs.writeFileSync(chosen.absPath, serialized, { encoding: "utf-8", flag: "wx" });

    if (params.autoExclude !== false) {
      ensureGitInfoExclude(canonicalWsPath, chosen.relPath);
    }

    this.undismissFilePath(chosen.absPath);
    managed.record.filePath = chosen.absPath;
    managed.record.workspaceId = params.workspaceId;
    managed.record.workspacePath = canonicalWsPath;
    managed.store.setAllowedImportRoots([canonicalWsPath]);
    this.setBoardLastKnownFileHash(managed, computeFileSha256(serialized), false);
    this.registry.boards[managed.id] = managed.record;
    this.recordFileWriteError(managed.id, null);
    this.saveRegistry();
    this.events.emit("registry");

    return {
      board: managed,
      relativePath: chosen.relPath,
      absolutePath: chosen.absPath,
      workspaceId: params.workspaceId,
      workspacePath: canonicalWsPath,
    };
  }

  /**
   * Attaches a CanvasDocument opened in an Orca Custom Editor tab to this BoardManager.
   * Ensures live MCP / Sidebar / Embedded Browser sync for that boardId while isolating
   * duplicate document IDs across different Git worktrees / file paths (H3 / P1-02), enforcing
   * read-only (H5), revision-checked hydration (H6 / P1-03), and returning explicit attachStatus.
   */
  public attachEditorDocument(params: {
    boardId?: string;
    document: Partial<CanvasDocument>;
    workspaceId?: string | null;
    workspacePath?: string | null;
    filePath?: string | null;
    baseVersion?: number;
    readOnly?: boolean;
    clientId?: string;
    externalMerge?: boolean;
  }): AttachEditorResult {
    const isReadOnly = Boolean(params.readOnly);
    const trimmedFilePath = params.filePath?.trim() || "";
    const canonicalFilePath = trimmedFilePath ? canonicalizeFilePath(trimmedFilePath) : null;
    const trimmedClientId = params.clientId?.trim() || undefined;
    let effectiveWorkspaceId = params.workspaceId;
    let canonicalWsPath = params.workspacePath ? canonicalizeFilePath(params.workspacePath) : null;

    if (effectiveWorkspaceId === undefined) {
      if (canonicalFilePath && this.activeWorkspacePath) {
        const rel = path.relative(this.activeWorkspacePath, canonicalFilePath);
        if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
          effectiveWorkspaceId = this.activeWorkspaceId;
          canonicalWsPath = canonicalWsPath ?? this.activeWorkspacePath;
        } else {
          effectiveWorkspaceId = null;
        }
      } else if (!canonicalFilePath) {
        effectiveWorkspaceId = this.activeWorkspaceId;
        canonicalWsPath = canonicalWsPath ?? this.activeWorkspacePath;
      } else {
        effectiveWorkspaceId = null;
      }
    }

    const recordClientAttachment = (boardId: string) => {
      if (!trimmedClientId) return;
      let set = this.boardAttachedClients.get(boardId);
      if (!set) {
        set = new Set<string>();
        this.boardAttachedClients.set(boardId, set);
      }
      set.add(trimmedClientId);
    };

    const createOrReuseDetachedBoard = (): AttachEditorResult => {
      const detachedId = `detached_${sanitizeBoardId(trimmedClientId || nanoid(8))}`;
      const existingDetached = this.loaded.get(detachedId);
      if (existingDetached) {
        maybeHydrate(existingDetached, detachedId);
        return {
          board: existingDetached,
          status: "detached_conflict",
          attachStatus: "detached_conflict",
          fileBacked: false,
        };
      }

      const now = new Date().toISOString();
      // P1-05: Store detached conflict boards under the standard boards/<detachedId> layout
      // so saving and reopening after a restart keeps assets & version history 100% readable.
      const dataDir = path.join(this.boardsDir, detachedId);
      const normalized = normalizeCanvasDocument(
        { ...params.document, id: detachedId },
        detachedId,
        params.document.name?.trim() || "Untitled Design Board",
      );
      const store = new CanvasStore(dataDir, {
        boardId: detachedId,
        defaultName: normalized.name,
        allowedImportRoots: canonicalWsPath ? [canonicalWsPath] : [dataDir],
      });
      const snapshotCache = new SnapshotCache(dataDir);
      const record: BoardRecord = {
        id: detachedId,
        name: normalized.name,
        workspaceId: effectiveWorkspaceId ?? null,
        workspacePath: canonicalWsPath,
        filePath: null,
        createdAt: now,
        updatedAt: now,
      };
      store.hydrateDocument({ ...params.document, id: detachedId });
      const detachedBoard: ManagedBoard = {
        id: detachedId,
        store,
        snapshotCache,
        record,
        lastKnownFileHash: null,
        ephemeral: true,
      };
      this.registerLoadedBoard(detachedBoard);
      recordClientAttachment(detachedId);
      return {
        board: detachedBoard,
        status: "detached_conflict",
        attachStatus: "detached_conflict",
        fileBacked: false,
      };
    };

    const maybeHydrate = (managed: ManagedBoard, resolvedId: string): AttachEditorStatus => {
      if (isReadOnly) return "attached";

      const liveDoc = managed.store.getCanvas();
      const normalizedIncoming = normalizeCanvasDocument(
        { ...params.document, id: resolvedId },
        resolvedId,
        managed.record.name,
      );
      if (
        extractSemanticDocumentFingerprint(normalizedIncoming) ===
        extractSemanticDocumentFingerprint(liveDoc)
      ) {
        if (managed.record.filePath && fs.existsSync(managed.record.filePath)) {
          try {
            const rawBuf = fs.readFileSync(managed.record.filePath);
            const parsedDisk: unknown = JSON.parse(rawBuf.toString("utf-8"));
            if (validateParsedCanvasFile(parsedDisk)) {
              const normalizedDisk = normalizeCanvasDocument(parsedDisk, resolvedId, managed.record.name);
              if (
                extractSemanticDocumentFingerprint(normalizedDisk) ===
                extractSemanticDocumentFingerprint(liveDoc)
              ) {
                this.setBoardLastKnownFileHash(managed, computeFileSha256(rawBuf));
                this.recordFileWriteError(managed.id, null);
              }
            }
          } catch {
            // Preserve existing error state if disk cannot be parsed
          }
        }
        return "attached";
      }

      const hasLiveState =
        liveDoc.currentVersion > 1 ||
        liveDoc.nodes.length > 0 ||
        liveDoc.groups.length > 0 ||
        liveDoc.threads.length > 0;

      if (hasLiveState) {
        const incomingVersion =
          typeof params.document.currentVersion === "number" && Number.isFinite(params.document.currentVersion)
            ? params.document.currentVersion
            : undefined;
        // H6 / P1-03: Reject stale attachments (lower version or mismatched/missing baseVersion) explicitly
        if (incomingVersion !== undefined && incomingVersion < liveDoc.currentVersion) {
          return "stale_rejected";
        }
        if (params.baseVersion === undefined || params.baseVersion !== liveDoc.currentVersion) {
          return "stale_rejected";
        }
      }

      // P1-03: NEVER overwrite lastKnownFileHash to unmerged disk bytes before writing.
      // Verify backing file matches our last accepted snapshot before hydrating a file-backed board,
      // EXCEPT when receiving a valid explicit external 3-way merge (`params.externalMerge === true`)
      // or exact disk reload against the current head, in which case reconcile lastKnownFileHash cleanly
      // with the verified disk bytes so hydration + mirror write succeed without wedging.
      let verifiedExternalDiskHash: string | null = null;
      if (managed.record.filePath) {
        const filePath = managed.record.filePath;
        if (!fs.existsSync(filePath)) {
          if (managed.lastKnownFileHash !== null) {
            this.recordFileWriteError(
              managed.id,
              "Backing file was moved or deleted on disk; refusing to recreate automatically.",
            );
            return "stale_rejected";
          }
        } else {
          let currentBuf: Buffer;
          let parsedDisk: unknown;
          try {
            currentBuf = fs.readFileSync(filePath);
            parsedDisk = JSON.parse(currentBuf.toString("utf-8"));
          } catch {
            this.recordFileWriteError(
              managed.id,
              "Backing file was externally modified with invalid JSON; refusing to overwrite.",
            );
            return "stale_rejected";
          }
          if (!validateParsedCanvasFile(parsedDisk)) {
            this.recordFileWriteError(
              managed.id,
              "Backing file was externally modified with invalid JSON; refusing to overwrite.",
            );
            return "stale_rejected";
          }
          const currentDiskHash = computeFileSha256(currentBuf);
          if (managed.lastKnownFileHash !== null && currentDiskHash !== managed.lastKnownFileHash) {
            const matchesCurrentHead = !hasLiveState || params.baseVersion === liveDoc.currentVersion;
            const isExplicitExternalMerge = params.externalMerge === true && matchesCurrentHead;
            const normalizedDisk = normalizeCanvasDocument(parsedDisk, resolvedId, managed.record.name);
            const isVerifiedDiskReload =
              matchesCurrentHead &&
              extractSemanticDocumentFingerprint(normalizedIncoming) ===
                extractSemanticDocumentFingerprint(normalizedDisk);
            if (isExplicitExternalMerge || isVerifiedDiskReload) {
              verifiedExternalDiskHash = currentDiskHash;
            } else {
              this.recordFileWriteError(
                managed.id,
                "Backing file changed externally on disk; reload or reconcile before saving.",
              );
              return "stale_rejected";
            }
          }
        }
      }

      if (verifiedExternalDiskHash !== null) {
        // Reconcile lastKnownFileHash with the verified disk bytes so the store's onChange mirror write
        // atomically commits the merged document and persists the post-merge file hash.
        managed.lastKnownFileHash = verifiedExternalDiskHash;
        managed.record.lastKnownFileHash = verifiedExternalDiskHash;
      }
      managed.store.hydrateDocument({ ...params.document, id: resolvedId });
      return "hydrated";
    };

    let reclaimedDismissedId: string | null = null;
    if (canonicalFilePath) {
      const dismissedByPath = this.findDismissedBoardByFilePath(canonicalFilePath);
      if (dismissedByPath) {
        reclaimedDismissedId = dismissedByPath.id;
      }
      // Explicit writable open/attach clears any prior deletion tombstone for this file
      if (!isReadOnly && this.undismissFilePath(canonicalFilePath)) {
        this.saveRegistry();
      }
      // Look up by canonical filePath FIRST before checking embedded doc.id
      const existingByPath = this.findRecordByCanonicalFilePath(canonicalFilePath);
      if (existingByPath) {
        const managed = this.getOrLoadBoard(existingByPath.id, {
          name: params.document.name,
          workspaceId: existingByPath.workspaceId ?? effectiveWorkspaceId ?? null,
          workspacePath: existingByPath.workspacePath ?? canonicalWsPath,
          filePath: canonicalFilePath,
        });
        const status = maybeHydrate(managed, existingByPath.id);
        recordClientAttachment(managed.id);
        if (!isReadOnly && !this.singleStoreMode) {
          this.setActiveBoard(managed.id, existingByPath.workspaceId ?? effectiveWorkspaceId ?? null);
        }
        return {
          board: managed,
          status,
          attachStatus: status,
          fileBacked: Boolean(managed.record.filePath),
        };
      }
    }

    const rawId = reclaimedDismissedId || params.boardId || params.document.id;
    let resolvedId =
      rawId && rawId.trim() && rawId !== "__new__" ? sanitizeBoardId(rawId) : `board_${nanoid(10)}`;

    // P1-02: Strict exact content match for pathless Custom Editor attach when a file-backed board owns resolvedId.
    // Only attach as fileBacked: true when normalized content (name, nodes, groups, threads, focusSessions)
    // exactly matches the live board's content, OR when this exact clientId was already verified against this board
    // (e.g. subsequent onExternalReplace 3-way merge). Otherwise isolate into a detached conflict board.
    const existingRecord = this.registry.boards[resolvedId];
    const existingLoaded = this.loaded.get(resolvedId);
    const existingFilePath = existingLoaded?.record.filePath ?? existingRecord?.filePath ?? null;
    if (!canonicalFilePath && existingFilePath) {
      const existing = existingLoaded ?? this.getOrLoadBoard(resolvedId);
      const existingWs = existing.record.workspacePath
        ? canonicalizeFilePath(existing.record.workspacePath)
        : null;
      const liveDoc = existing.store.getCanvas();
      const normalizedIncoming = normalizeCanvasDocument(
        { ...params.document, id: resolvedId },
        resolvedId,
        existing.record.name,
      );
      const workspaceDiffers = Boolean(canonicalWsPath && existingWs && existingWs !== canonicalWsPath);
      const incomingContentMatchesLive =
        extractSemanticDocumentFingerprint(normalizedIncoming) ===
        extractSemanticDocumentFingerprint(liveDoc);
      const clientPreviouslyAttached = Boolean(
        trimmedClientId && this.boardAttachedClients.get(existing.id)?.has(trimmedClientId),
      );

      if (workspaceDiffers || (!incomingContentMatchesLive && !clientPreviouslyAttached)) {
        // NEVER overwrite `existing` or write to `existing.record.filePath`!
        // Route into an isolated session-scoped detached board with `fileBacked: false`.
        return createOrReuseDetachedBoard();
      }

      const status = maybeHydrate(existing, existing.id);
      recordClientAttachment(existing.id);
      if (!isReadOnly && !this.singleStoreMode) {
        this.setActiveBoard(existing.id, existing.record.workspaceId ?? effectiveWorkspaceId ?? null);
      }
      return {
        board: existing,
        status,
        attachStatus: status,
        fileBacked: Boolean(existing.record.filePath),
      };
    }

    // H3: Isolate duplicate document IDs across different files / Git worktrees even if the prior file no longer exists on disk
    if (existingRecord) {
      const existingFile = existingRecord.filePath ? canonicalizeFilePath(existingRecord.filePath) : null;
      if (canonicalFilePath && existingFile && existingFile !== canonicalFilePath) {
        resolvedId = this.deriveUniqueBoardId(canonicalFilePath);
      }
    }

    // P1-05: Never let a different file (or pathless frame) hijack a board ID reserved by a soft-unlinked tombstone!
    if (this.isBoardIdReservedForOtherFile(resolvedId, canonicalFilePath)) {
      if (canonicalFilePath) {
        resolvedId = this.deriveUniqueBoardId(canonicalFilePath);
      } else {
        return createOrReuseDetachedBoard();
      }
    }

    const managed = this.getOrLoadBoard(resolvedId, {
      name: params.document.name,
      workspaceId: effectiveWorkspaceId ?? null,
      workspacePath: canonicalWsPath,
      filePath: canonicalFilePath,
    });
    const status = maybeHydrate(managed, resolvedId);
    recordClientAttachment(managed.id);
    if (!isReadOnly && !this.singleStoreMode && !managed.ephemeral) {
      this.setActiveBoard(managed.id, effectiveWorkspaceId ?? null);
    }
    return {
      board: managed,
      status,
      attachStatus: status,
      fileBacked: Boolean(managed.record.filePath),
    };
  }

  /**
   * Discovers `*.canvas.json` files inside a workspace directory (depth-limited for speed)
   * and registers them in the board registry without clobbering duplicate IDs from other worktrees
   * or resurrecting tombstoned boards.
   */
  public discoverWorkspaceBoards(workspaceId: string, workspacePath: string): BoardSummary[] {
    if (this.singleStoreMode || !workspacePath || !fs.existsSync(workspacePath)) {
      return this.listBoards(workspaceId);
    }

    const canonicalWsPath = canonicalizeFilePath(workspacePath);
    const foundFiles: string[] = [];
    const scan = (dir: string, depth: number) => {
      if (depth > 3 || foundFiles.length >= 24) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (foundFiles.length >= 24) break;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (SKIP_SCAN_DIRS.has(entry.name)) continue;
          // Allow `.orca` directory specifically because default workspace board lives there
          if (entry.name.startsWith(".") && entry.name !== ".orca") continue;
          scan(full, depth + 1);
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".canvas.json")) {
          foundFiles.push(full);
        }
      }
    };
    scan(canonicalWsPath, 0);

    let changed = false;
    for (const rawFilePath of foundFiles) {
      const canonicalPath = canonicalizeFilePath(rawFilePath);
      // Skip tombstoned boards deleted by the user (P1-10)
      if (this.isFilePathDismissed(canonicalPath)) continue;

      try {
        const rawBuf = fs.readFileSync(canonicalPath);
        const raw = rawBuf.toString("utf-8");
        const parsed: unknown = JSON.parse(raw);
        if (!validateParsedCanvasFile(parsed)) {
          const existingByPath = this.findRecordByCanonicalFilePath(canonicalPath);
          if (existingByPath) {
            this.recordFileWriteError(
              existingByPath.id,
              `Existing canvas file "${canonicalPath}" contains invalid JSON and was not overwritten. Repair or move the file to recreate it.`,
            );
          }
          continue;
        }
        // Skip starter/new-file template files marked with "__new__"
        if (parsed.id === "__new__") continue;

        const fallbackName = path.basename(canonicalPath, ".canvas.json") || "Design Board";
        // 1. Look up existing board by canonical filePath FIRST
        const existingByPath = this.findRecordByCanonicalFilePath(canonicalPath);
        let boardId: string;
        if (existingByPath) {
          boardId = existingByPath.id;
        } else {
          const preferredId =
            typeof parsed.id === "string" && parsed.id.trim() && parsed.id !== "__new__" && parsed.id !== "default"
              ? sanitizeBoardId(parsed.id)
              : sanitizeBoardId(`ws_${path.basename(canonicalWsPath)}_${fallbackName}`);

          // 2. H3 & P1-05: If embedded doc.id already exists in registry pointing to a DIFFERENT canonical filePath,
          //    OR is reserved by a soft-unlinked tombstone in dismissedBoards for a DIFFERENT filePath,
          //    ALWAYS derive a deterministic distinct runtime board ID so the new file cannot hijack the ID or retained store.
          const collision = this.registry.boards[preferredId];
          const collidesWithActive = Boolean(
            collision?.filePath && canonicalizeFilePath(collision.filePath) !== canonicalPath,
          );
          const collidesWithDismissed = this.isBoardIdReservedForOtherFile(preferredId, canonicalPath);
          if (collidesWithActive || collidesWithDismissed) {
            boardId = this.deriveUniqueBoardId(canonicalPath);
          } else {
            boardId = preferredId;
          }
        }

        const diskHash = computeFileSha256(rawBuf);
        const wasLoaded = this.loaded.has(boardId);
        const normalized = normalizeCanvasDocument(parsed, boardId, fallbackName);
        const managed = this.getOrLoadBoard(boardId, {
          name: normalized.name,
          workspaceId,
          workspacePath: canonicalWsPath,
          filePath: canonicalPath,
        });
        managed.record.workspaceId = workspaceId;
        managed.record.workspacePath = canonicalWsPath;
        managed.record.filePath = canonicalPath;
        managed.store.setAllowedImportRoots([canonicalWsPath]);
        if (!wasLoaded) {
          const liveDoc = managed.store.getCanvas();
          const liveIsEmpty =
            liveDoc.currentVersion <= 1 &&
            liveDoc.nodes.length === 0 &&
            liveDoc.groups.length === 0 &&
            liveDoc.threads.length === 0;
          const contentMatches =
            extractSemanticDocumentFingerprint(normalized) ===
            extractSemanticDocumentFingerprint(liveDoc);
          if (contentMatches) {
            this.setBoardLastKnownFileHash(managed, diskHash, false);
            this.recordFileWriteError(boardId, null);
          } else if (liveIsEmpty || normalized.currentVersion > liveDoc.currentVersion) {
            // Pair hash with the disk snapshot we are explicitly adopting on initial load
            this.setBoardLastKnownFileHash(managed, diskHash, false);
            managed.store.hydrateDocument(normalized);
          } else {
            this.recordFileWriteError(
              boardId,
              "Backing file changed externally on disk; reload or reconcile before saving.",
            );
          }
        } else if (managed.lastKnownFileHash !== null && diskHash !== managed.lastKnownFileHash) {
          // P1-03: NEVER re-hydrate or blindly refresh lastKnownFileHash on an already-loaded board
          this.recordFileWriteError(
            boardId,
            "Backing file changed externally on disk; reload or reconcile before saving.",
          );
        }
        this.registry.boards[boardId] = managed.record;
        changed = true;
      } catch {
        // H4: Surface validation error for already-registered corrupted files; never overwrite during discovery
        const existingByPath = this.findRecordByCanonicalFilePath(canonicalPath);
        if (existingByPath) {
          this.recordFileWriteError(
            existingByPath.id,
            `Existing canvas file "${canonicalPath}" contains invalid JSON and was not overwritten. Repair or move the file to recreate it.`,
          );
        }
      }
    }

    if (changed) {
      // If workspace has no active board yet, default to its most recently updated discovered board
      if (!this.registry.workspaceActiveBoard[workspaceId]) {
        const wsBoards = Object.values(this.registry.boards)
          .filter((b) => b.workspaceId === workspaceId)
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        if (wsBoards.length > 0) {
          this.registry.workspaceActiveBoard[workspaceId] = wsBoards[0].id;
        }
      }
      this.saveRegistry();
    }

    return this.listBoards(workspaceId);
  }

  /**
   * Ensures the workspace has a `.canvas.json` file (creating one at `relativePath` if needed),
   * optionally excluding it via `.git/info/exclude` so `git status` stays clean.
   * Never overwrites existing valid or corrupted `.canvas.json` files.
   */
  public ensureWorkspaceBoard(params: {
    workspaceId: string;
    workspacePath: string;
    workspaceName?: string;
    relativePath?: string;
    autoExclude?: boolean;
  }): { board: ManagedBoard; relativePath: string; absolutePath: string } {
    const rawRelPath = (params.relativePath || ".orca/design.canvas.json").replace(/^\.\//, "");
    const { absPath, relPath } = resolveContainedWorkspacePath(params.workspacePath, rawRelPath);
    const canonicalWsPath = canonicalizeFilePath(params.workspacePath);

    // If the workspace already has an active file-backed board on disk inside this workspace, validate & reuse it (H4)
    const existingActiveId = this.registry.workspaceActiveBoard[params.workspaceId];
    if (existingActiveId) {
      const existingRec = this.registry.boards[existingActiveId];
      if (existingRec?.filePath && fs.existsSync(existingRec.filePath)) {
        const canonicalExisting = canonicalizeFilePath(existingRec.filePath);
        const rel = path.relative(canonicalWsPath, canonicalExisting);
        if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
          let rawBuf: Buffer;
          let parsed: unknown;
          try {
            rawBuf = fs.readFileSync(canonicalExisting);
            parsed = JSON.parse(rawBuf.toString("utf-8"));
          } catch {
            const msg = `Existing canvas file "${canonicalExisting}" contains invalid JSON and was not overwritten. Repair or move the file to recreate it.`;
            this.recordFileWriteError(existingActiveId, msg);
            throw new Error(msg);
          }
          if (!validateParsedCanvasFile(parsed)) {
            const msg = `Existing canvas file "${canonicalExisting}" contains invalid JSON and was not overwritten. Repair or move the file to recreate it.`;
            this.recordFileWriteError(existingActiveId, msg);
            throw new Error(msg);
          }
          const board = this.getOrLoadBoard(existingActiveId);
          const currentDiskHash = computeFileSha256(rawBuf);
          if (board.lastKnownFileHash !== null && currentDiskHash !== board.lastKnownFileHash) {
            // P1-03: NEVER overwrite lastKnownFileHash to unmerged disk bytes!
            this.recordFileWriteError(
              existingActiveId,
              "Backing file changed externally on disk; reload or reconcile before saving.",
            );
          } else if (board.lastKnownFileHash === null) {
            const normalizedDisk = normalizeCanvasDocument(parsed, existingActiveId, board.record.name);
            if (
              extractSemanticDocumentFingerprint(normalizedDisk) ===
              extractSemanticDocumentFingerprint(board.store.getCanvas())
            ) {
              this.setBoardLastKnownFileHash(board, currentDiskHash, true);
              this.recordFileWriteError(existingActiveId, null);
            } else {
              this.recordFileWriteError(
                existingActiveId,
                "Backing file changed externally on disk; reload or reconcile before saving.",
              );
            }
          } else {
            this.recordFileWriteError(existingActiveId, null);
          }
          return { board, relativePath: rel, absolutePath: canonicalExisting };
        }
      }
    }

    // Helper to pick a fresh non-conflicting filename when the default path is tombstoned (H8)
    const pickNonConflictingPath = (): { absPath: string; relPath: string } => {
      const dirName = path.dirname(relPath);
      const baseName = path.basename(relPath, ".canvas.json") || "design";
      for (let i = 2; i <= 20; i++) {
        const candidateRel = dirName === "." ? `${baseName}-${i}.canvas.json` : path.join(dirName, `${baseName}-${i}.canvas.json`);
        const contained = resolveContainedWorkspacePath(canonicalWsPath, candidateRel);
        if (!fs.existsSync(contained.absPath) && !this.isFilePathDismissed(contained.absPath)) {
          return contained;
        }
      }
      const fallbackRel =
        dirName === "."
          ? `${baseName}-${nanoid(4)}.canvas.json`
          : path.join(dirName, `${baseName}-${nanoid(4)}.canvas.json`);
      return resolveContainedWorkspacePath(canonicalWsPath, fallbackRel);
    };

    let targetAbsPath = absPath;
    let targetRelPath = relPath;

    // H8: If the configured default path was tombstoned by deleteBoard, NEVER silently undismiss or reattach it!
    if (this.isFilePathDismissed(absPath)) {
      const freshTarget = pickNonConflictingPath();
      targetAbsPath = freshTarget.absPath;
      targetRelPath = freshTarget.relPath;
    } else if (fs.existsSync(absPath)) {
      // If target file ALREADY exists on disk (and is not dismissed), NEVER overwrite it — validate and load, or throw recoverable error
      let rawBuf: Buffer;
      let parsed: unknown;
      try {
        rawBuf = fs.readFileSync(absPath);
        parsed = JSON.parse(rawBuf.toString("utf-8"));
      } catch {
        const msg = `Existing canvas file "${absPath}" contains invalid JSON and was not overwritten. Repair or move the file to recreate it.`;
        const existingRec = this.findRecordByCanonicalFilePath(absPath);
        if (existingRec) this.recordFileWriteError(existingRec.id, msg);
        throw new Error(msg);
      }
      if (!validateParsedCanvasFile(parsed)) {
        const msg = `Existing canvas file "${absPath}" contains invalid JSON and was not overwritten. Repair or move the file to recreate it.`;
        const existingRec = this.findRecordByCanonicalFilePath(absPath);
        if (existingRec) this.recordFileWriteError(existingRec.id, msg);
        throw new Error(msg);
      }

      this.discoverWorkspaceBoards(params.workspaceId, canonicalWsPath);
      const match = this.findRecordByCanonicalFilePath(absPath);
      if (match) {
        const board = this.setActiveBoard(match.id, params.workspaceId);
        const currentDiskHash = computeFileSha256(rawBuf);
        if (board.lastKnownFileHash !== null && currentDiskHash !== board.lastKnownFileHash) {
          this.recordFileWriteError(
            board.id,
            "Backing file changed externally on disk; reload or reconcile before saving.",
          );
        }
        return { board, relativePath: relPath, absolutePath: absPath };
      }

      // Valid existing file that was outside scan depth or had id "__new__": attach without clobbering
      const attached = this.attachEditorDocument({
        document: parsed,
        workspaceId: params.workspaceId,
        workspacePath: canonicalWsPath,
        filePath: absPath,
      });
      return { board: attached.board, relativePath: relPath, absolutePath: absPath };
    }

    // If workspace already has a storage-only active board (no file yet), materialize it at targetRelPath
    if (existingActiveId) {
      const existingRec = this.registry.boards[existingActiveId];
      if (existingRec && existingRec.workspaceId === params.workspaceId && !existingRec.filePath) {
        return this.materializeBoardToFile(existingActiveId, {
          workspaceId: params.workspaceId,
          workspacePath: canonicalWsPath,
          preferredRelativePath: targetRelPath,
          autoExclude: params.autoExclude,
        });
      }
    }

    // Create a genuinely new board file on disk using exclusive write (`wx`) so concurrent/existing files can never be clobbered
    const boardId = `board_${nanoid(10)}`;
    const folderName = path.basename(canonicalWsPath);
    const shortLabel =
      params.workspaceName && params.workspaceName.trim().length <= 22
        ? params.workspaceName.trim()
        : folderName || "Workspace";
    const boardName = `${shortLabel} Canvas`;
    const doc = createEmptyCanvasDocument(boardId, boardName);
    const serialized = JSON.stringify(doc, null, 2) + "\n";
    fs.mkdirSync(path.dirname(targetAbsPath), { recursive: true });
    fs.writeFileSync(targetAbsPath, serialized, { encoding: "utf-8", flag: "wx" });

    if (params.autoExclude !== false) {
      ensureGitInfoExclude(canonicalWsPath, targetRelPath);
    }

    const board = this.createBoard({
      boardId,
      name: boardName,
      workspaceId: params.workspaceId,
      workspacePath: canonicalWsPath,
      filePath: targetAbsPath,
      setActive: true,
    });
    return { board, relativePath: targetRelPath, absolutePath: targetAbsPath };
  }

  public deleteBoard(
    boardId: string,
    options?: { purgeData?: boolean },
  ): { deleted: boolean; nextActiveBoardId: string } {
    if (this.singleStoreMode) {
      throw new Error("Cannot delete the sole board in standalone mode.");
    }
    const safeId = sanitizeBoardId(boardId);
    const allIds = Object.keys(this.registry.boards);
    const targetRecord = this.registry.boards[safeId];
    if (!targetRecord) {
      // P1-05: Support explicit purgeData: true on a previously soft-unlinked board tombstone
      const dismissed = this.registry.dismissedBoards?.[safeId];
      if (options?.purgeData === true && dismissed) {
        this.removeDismissedBoard(safeId);
        const dataDir = path.join(this.boardsDir, safeId);
        if (fs.existsSync(dataDir)) {
          try {
            fs.rmSync(dataDir, { recursive: true, force: true });
          } catch {
            // Best-effort cleanup
          }
        }
        this.saveRegistry();
        this.events.emit("registry");
        return {
          deleted: true,
          nextActiveBoardId: this.getActiveBoardId(undefined, { createIfMissing: false }),
        };
      }
      return { deleted: false, nextActiveBoardId: this.getActiveBoardId(undefined, { createIfMissing: false }) };
    }
    if (allIds.length <= 1) {
      throw new Error("Cannot delete the last remaining board.");
    }

    // P1-05: Soft unlink of file-backed boards preserves ~/.orca-design-canvas/boards/<safeId>
    // (assets + version history) and reserves safeId in dismissedBoards unless purgeData === true.
    const shouldPurgeData = !targetRecord.filePath || options?.purgeData === true;

    // Tombstone file-backed boards so workspace discovery does not silently resurrect them (P1-10 / P1-05)
    if (targetRecord.filePath) {
      if (shouldPurgeData) {
        if (this.registry.dismissedBoards?.[safeId]) {
          delete this.registry.dismissedBoards[safeId];
        }
        this.dismissFilePath(targetRecord.filePath);
      } else {
        this.dismissBoardRecord(safeId, targetRecord.filePath);
      }
    }

    // H8: Look up and dispose loaded store & snapshotCache BEFORE removing from loaded map or deleting storage
    const loaded = this.loaded.get(safeId);
    if (loaded) {
      try {
        loaded.store.dispose();
      } catch {
        // Best-effort disposal
      }
      try {
        loaded.snapshotCache.dispose();
      } catch {
        // Best-effort disposal
      }
    }

    // Detach live store listeners cleanly before removing from loaded map
    const unsubs = this.storeUnsubs.get(safeId);
    if (unsubs) {
      for (const unsub of unsubs) unsub();
      this.storeUnsubs.delete(safeId);
    }
    this.loaded.delete(safeId);
    this.lastFileWriteErrors.delete(safeId);
    this.boardAttachedClients.delete(safeId);
    delete this.registry.boards[safeId];

    const remainingIds = Object.keys(this.registry.boards);
    const fallbackId = remainingIds[0] || "default";
    for (const [wsId, mappedId] of Object.entries(this.registry.workspaceActiveBoard)) {
      if (mappedId === safeId) {
        const sameWs = Object.values(this.registry.boards)
          .filter((b) => b.workspaceId === wsId)
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
        if (sameWs) {
          this.registry.workspaceActiveBoard[wsId] = sameWs.id;
        } else {
          delete this.registry.workspaceActiveBoard[wsId];
        }
      }
    }
    if (this.registry.lastActiveBoardId === safeId) {
      this.registry.lastActiveBoardId = fallbackId;
    }

    if (shouldPurgeData) {
      const dataDir = path.join(this.boardsDir, safeId);
      if (fs.existsSync(dataDir)) {
        try {
          fs.rmSync(dataDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup
        }
      }
    }

    this.saveRegistry();
    this.events.emit("registry");
    return { deleted: true, nextActiveBoardId: this.getActiveBoardId(undefined, { createIfMissing: false }) };
  }

  public listBoards(workspaceId?: string | null): BoardSummary[] {
    const activeId = this.getActiveBoardId(workspaceId, { createIfMissing: false });
    const records = Object.values(this.registry.boards);
    const summaries: BoardSummary[] = records.map((rec) => {
      const loaded = this.loaded.get(rec.id);
      const doc = loaded ? loaded.store.getCanvas() : null;
      return {
        id: rec.id,
        name: doc?.name ?? rec.name,
        workspaceId: rec.workspaceId ?? null,
        workspacePath: rec.workspacePath ?? null,
        filePath: rec.filePath ?? null,
        nodeCount: doc ? doc.nodes.length : (rec.nodeCount ?? 0),
        openThreadCount: doc ? doc.threads.filter((t) => t.status === "open").length : (rec.openThreadCount ?? 0),
        focusSessionCount: doc ? doc.focusSessions.length : (rec.focusSessionCount ?? 1),
        currentVersion: doc ? doc.currentVersion : (rec.currentVersion ?? 1),
        updatedAt: doc?.updatedAt ?? rec.updatedAt,
        isActive: rec.id === activeId,
      };
    });

    // Sort: active first, then current workspace boards, then most recently updated
    const targetWs = workspaceId ?? this.activeWorkspaceId;
    summaries.sort((a, b) => {
      if (a.isActive && !b.isActive) return -1;
      if (!a.isActive && b.isActive) return 1;
      const aWs = Boolean(targetWs && a.workspaceId === targetWs);
      const bWs = Boolean(targetWs && b.workspaceId === targetWs);
      if (aWs && !bWs) return -1;
      if (!aWs && bWs) return 1;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
    return summaries;
  }

  /**
   * Disposes all currently loaded board stores and snapshot caches (used during clean worker shutdown).
   */
  public disposeAll(): void {
    for (const managed of this.loaded.values()) {
      try {
        managed.store.dispose();
      } catch {
        // Best-effort disposal
      }
      try {
        managed.snapshotCache.dispose();
      } catch {
        // Best-effort disposal
      }
    }
  }

  /**
   * P2-10: Disposes all loaded stores & snapshot caches and awaits all in-flight bake drains
   * under a bounded shutdown timeout so worker-only boards cannot outlive shutdown.
   */
  public async drainAllCaches(timeoutMs = 2000): Promise<void> {
    const loadedBoards = Array.from(this.loaded.values());
    cancelAllScreenshots();
    const drainTasks: Array<Promise<unknown>> = [];
    for (const managed of loadedBoards) {
      try {
        managed.store.dispose();
      } catch {
        // Best-effort disposal
      }
      try {
        const maybePromise = managed.snapshotCache.dispose() as unknown;
        if (maybePromise && typeof (maybePromise as Promise<unknown>).then === "function") {
          drainTasks.push(maybePromise as Promise<unknown>);
        }
      } catch {
        // Best-effort disposal
      }
      try {
        if (typeof managed.snapshotCache.drain === "function") {
          drainTasks.push(managed.snapshotCache.drain());
        }
      } catch {
        // Best-effort drain
      }
    }
    if (drainTasks.length === 0) return;

    const boundedMs = Math.max(0, timeoutMs);
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        Promise.allSettled(drainTasks),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, boundedMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
