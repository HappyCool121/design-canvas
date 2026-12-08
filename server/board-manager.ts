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

export interface BoardRecord {
  id: string;
  name: string;
  workspaceId?: string | null;
  workspacePath?: string | null;
  filePath?: string | null;
  nodeCount?: number;
  openThreadCount?: number;
  focusSessionCount?: number;
  currentVersion?: number;
  createdAt: string;
  updatedAt: string;
}

interface BoardRegistryFile {
  boards: Record<string, BoardRecord>;
  workspaceActiveBoard: Record<string, string>;
  lastActiveBoardId: string;
  dismissedFilePaths?: string[];
}

export interface ManagedBoard {
  id: string;
  store: CanvasStore;
  snapshotCache: SnapshotCache;
  record: BoardRecord;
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
      };
      const snapshotCache = options.singleSnapshotCache ?? new SnapshotCache(options.singleStore.dataDir);
      this.registerLoadedBoard({
        id: record.id,
        store: options.singleStore,
        snapshotCache,
        record,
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
      };
      this.saveRegistry(initial);
      return initial;
    }
    try {
      const raw = fs.readFileSync(this.registryPath, "utf-8");
      const parsed = JSON.parse(raw) as Partial<BoardRegistryFile>;
      return {
        boards: parsed.boards && typeof parsed.boards === "object" ? parsed.boards : {},
        workspaceActiveBoard:
          parsed.workspaceActiveBoard && typeof parsed.workspaceActiveBoard === "object"
            ? parsed.workspaceActiveBoard
            : {},
        lastActiveBoardId: typeof parsed.lastActiveBoardId === "string" && parsed.lastActiveBoardId.trim()
          ? parsed.lastActiveBoardId
          : "default",
        dismissedFilePaths: Array.isArray(parsed.dismissedFilePaths)
          ? parsed.dismissedFilePaths
              .filter((p): p is string => typeof p === "string" && p.trim().length > 0)
              .map((p) => canonicalizeFilePath(p))
          : [],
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
    if (!list || list.length === 0) return false;
    return list.some((entry) => canonicalizeFilePath(entry) === canonical);
  }

  private dismissFilePath(filePath: string): void {
    const canonical = canonicalizeFilePath(filePath);
    const list = this.registry.dismissedFilePaths ?? [];
    if (!list.some((entry) => canonicalizeFilePath(entry) === canonical)) {
      list.push(canonical);
      this.registry.dismissedFilePaths = list;
    }
  }

  private undismissFilePath(filePath: string): boolean {
    const canonical = canonicalizeFilePath(filePath);
    const list = this.registry.dismissedFilePaths;
    if (!list || list.length === 0) return false;
    const next = list.filter((entry) => canonicalizeFilePath(entry) !== canonical);
    if (next.length !== list.length) {
      this.registry.dismissedFilePaths = next;
      return true;
    }
    return false;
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
        if (!this.singleStoreMode) {
          this.registry.boards[managed.id] = managed.record;
          this.saveRegistry();
        }
        // If backed by a workspace .canvas.json file on disk, keep it mirrored atomically
        if (managed.record.filePath) {
          this.writeDocumentToFileSafe(managed.id, managed.record.filePath, document);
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

  private writeDocumentToFileSafe(boardId: string, filePath: string, doc: CanvasDocument): void {
    let tmp: string | null = null;
    try {
      const dir = path.dirname(filePath);
      fs.mkdirSync(dir, { recursive: true });
      const serialized = JSON.stringify(doc, null, 2) + "\n";
      if (fs.existsSync(filePath)) {
        const current = fs.readFileSync(filePath, "utf-8");
        if (current === serialized) {
          this.recordFileWriteError(boardId, null);
          return;
        }
      }
      tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, serialized, "utf-8");
      fs.renameSync(tmp, filePath);
      tmp = null;
      this.recordFileWriteError(boardId, null);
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
        modified = true;
      }
      if (seed?.filePath && !existing.record.filePath) {
        existing.record.filePath = canonicalizeFilePath(seed.filePath);
        modified = true;
      }
      if (modified) {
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
    if (seed?.workspaceId && record.workspaceId !== seed.workspaceId) {
      record.workspaceId = seed.workspaceId;
      seedChanged = true;
    }
    if (seed?.workspacePath) {
      const canonWs = canonicalizeFilePath(seed.workspacePath);
      if (record.workspacePath !== canonWs) {
        record.workspacePath = canonWs;
        seedChanged = true;
      }
    }
    if (seed?.filePath) {
      const canonFp = canonicalizeFilePath(seed.filePath);
      if (record.filePath !== canonFp) {
        record.filePath = canonFp;
        seedChanged = true;
      }
    }

    const dataDir = path.join(this.boardsDir, safeId);
    const store = new CanvasStore(dataDir, { boardId: safeId, defaultName: record.name });
    const snapshotCache = new SnapshotCache(dataDir);
    this.syncRecordStats(record, store.getCanvas());

    this.registry.boards[safeId] = record;
    if (!hadRecord || seedChanged) {
      this.saveRegistry();
    }

    const managed: ManagedBoard = { id: safeId, store, snapshotCache, record };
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
    const id = sanitizeBoardId(options.boardId || `board_${nanoid(10)}`);
    const name = options.name?.trim() || "Untitled Design Board";
    const canonicalFilePath = options.filePath ? canonicalizeFilePath(options.filePath) : null;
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
   */
  public materializeBoardToFile(
    boardId: string,
    params: {
      workspaceId: string;
      workspacePath: string;
      preferredRelativePath?: string;
      autoExclude?: boolean;
    },
  ): { board: ManagedBoard; relativePath: string; absolutePath: string } {
    const managed = this.resolveBoard(boardId);
    const canonicalWsPath = canonicalizeFilePath(params.workspacePath);

    // If already backed by an existing file inside this workspace, reuse it directly
    if (managed.record.filePath && fs.existsSync(managed.record.filePath)) {
      const canonicalExisting = canonicalizeFilePath(managed.record.filePath);
      const rel = path.relative(canonicalWsPath, canonicalExisting);
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
        return { board: managed, relativePath: rel, absolutePath: canonicalExisting };
      }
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
      if (!fs.existsSync(contained.absPath)) {
        chosen = contained;
        break;
      }
    }
    if (!chosen) {
      chosen = resolveContainedWorkspacePath(canonicalWsPath, `.orca/${managed.id}-${nanoid(4)}.canvas.json`);
    }

    const doc = managed.store.getCanvas();
    fs.mkdirSync(path.dirname(chosen.absPath), { recursive: true });
    fs.writeFileSync(chosen.absPath, JSON.stringify(doc, null, 2) + "\n", { encoding: "utf-8", flag: "wx" });

    if (params.autoExclude !== false) {
      ensureGitInfoExclude(canonicalWsPath, chosen.relPath);
    }

    this.undismissFilePath(chosen.absPath);
    managed.record.filePath = chosen.absPath;
    managed.record.workspaceId = params.workspaceId;
    managed.record.workspacePath = canonicalWsPath;
    this.registry.boards[managed.id] = managed.record;
    this.recordFileWriteError(managed.id, null);
    this.saveRegistry();
    this.events.emit("registry");

    return { board: managed, relativePath: chosen.relPath, absolutePath: chosen.absPath };
  }

  /**
   * Attaches a CanvasDocument opened in an Orca Custom Editor tab to this BoardManager.
   * Ensures live MCP / Sidebar / Embedded Browser sync for that boardId while isolating
   * duplicate document IDs across different Git worktrees / file paths.
   */
  public attachEditorDocument(params: {
    boardId?: string;
    document: Partial<CanvasDocument>;
    workspaceId?: string | null;
    workspacePath?: string | null;
    filePath?: string | null;
  }): ManagedBoard {
    const canonicalFilePath = params.filePath ? canonicalizeFilePath(params.filePath) : null;
    const canonicalWsPath = params.workspacePath
      ? canonicalizeFilePath(params.workspacePath)
      : this.activeWorkspacePath;

    if (canonicalFilePath) {
      // Explicit open/attach clears any prior deletion tombstone for this file
      if (this.undismissFilePath(canonicalFilePath)) {
        this.saveRegistry();
      }
      // Look up by canonical filePath FIRST before checking embedded doc.id
      const existingByPath = this.findRecordByCanonicalFilePath(canonicalFilePath);
      if (existingByPath) {
        const managed = this.getOrLoadBoard(existingByPath.id, {
          name: params.document.name,
          workspaceId: params.workspaceId ?? this.activeWorkspaceId,
          workspacePath: canonicalWsPath,
          filePath: canonicalFilePath,
        });
        managed.store.hydrateDocument({ ...params.document, id: existingByPath.id });
        if (!this.singleStoreMode) {
          this.setActiveBoard(managed.id, params.workspaceId ?? this.activeWorkspaceId);
        }
        return managed;
      }
    }

    const rawId = params.boardId || params.document.id;
    let resolvedId =
      rawId && rawId.trim() && rawId !== "__new__" ? sanitizeBoardId(rawId) : `board_${nanoid(10)}`;

    // Isolate duplicate document IDs across different files / Git worktrees
    const existingRecord = this.registry.boards[resolvedId];
    if (existingRecord) {
      const existingFile = existingRecord.filePath ? canonicalizeFilePath(existingRecord.filePath) : null;
      const existingWs = existingRecord.workspacePath ? canonicalizeFilePath(existingRecord.workspacePath) : null;
      if (
        canonicalFilePath &&
        existingFile &&
        existingFile !== canonicalFilePath &&
        fs.existsSync(existingFile)
      ) {
        resolvedId = deriveWorktreeBoardId(canonicalFilePath);
      } else if (
        !canonicalFilePath &&
        canonicalWsPath &&
        existingWs &&
        existingWs !== canonicalWsPath &&
        existingFile &&
        fs.existsSync(existingFile)
      ) {
        resolvedId = deriveWorktreeBoardId(`${canonicalWsPath}::${resolvedId}`);
      }
    }

    const managed = this.getOrLoadBoard(resolvedId, {
      name: params.document.name,
      workspaceId: params.workspaceId ?? this.activeWorkspaceId,
      workspacePath: canonicalWsPath,
      filePath: canonicalFilePath,
    });
    managed.store.hydrateDocument({ ...params.document, id: resolvedId });
    if (!this.singleStoreMode) {
      this.setActiveBoard(managed.id, params.workspaceId ?? this.activeWorkspaceId);
    }
    return managed;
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
        const raw = fs.readFileSync(canonicalPath, "utf-8");
        const parsed: unknown = JSON.parse(raw);
        if (!validateParsedCanvasFile(parsed)) continue;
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

          // 2. If embedded doc.id already exists in registry pointing to a DIFFERENT existing canonical filePath,
          //    derive a deterministic distinct runtime board ID to keep both worktrees completely isolated (P1-04).
          const collision = this.registry.boards[preferredId];
          if (
            collision?.filePath &&
            canonicalizeFilePath(collision.filePath) !== canonicalPath &&
            fs.existsSync(collision.filePath)
          ) {
            boardId = deriveWorktreeBoardId(canonicalPath);
          } else {
            boardId = preferredId;
          }
        }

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
        managed.store.hydrateDocument(normalized);
        this.registry.boards[boardId] = managed.record;
        changed = true;
      } catch {
        // Never overwrite malformed .canvas.json files during discovery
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

    // If the workspace already has an active file-backed board on disk inside this workspace, reuse it
    const existingActiveId = this.registry.workspaceActiveBoard[params.workspaceId];
    if (existingActiveId) {
      const existingRec = this.registry.boards[existingActiveId];
      if (existingRec?.filePath && fs.existsSync(existingRec.filePath)) {
        const canonicalExisting = canonicalizeFilePath(existingRec.filePath);
        const rel = path.relative(canonicalWsPath, canonicalExisting);
        if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
          const board = this.getOrLoadBoard(existingActiveId);
          return { board, relativePath: rel, absolutePath: canonicalExisting };
        }
      }
    }

    // If target file ALREADY exists on disk, NEVER overwrite it — validate and load, or throw recoverable error
    if (fs.existsSync(absPath)) {
      let parsed: unknown;
      try {
        const raw = fs.readFileSync(absPath, "utf-8");
        parsed = JSON.parse(raw);
      } catch {
        throw new Error(
          `Existing canvas file "${absPath}" contains invalid JSON and was not overwritten. Repair or move the file to recreate it.`,
        );
      }
      if (!validateParsedCanvasFile(parsed)) {
        throw new Error(
          `Existing canvas file "${absPath}" contains invalid JSON and was not overwritten. Repair or move the file to recreate it.`,
        );
      }

      this.undismissFilePath(absPath);
      this.discoverWorkspaceBoards(params.workspaceId, canonicalWsPath);
      const match = this.findRecordByCanonicalFilePath(absPath);
      if (match) {
        const board = this.setActiveBoard(match.id, params.workspaceId);
        return { board, relativePath: relPath, absolutePath: absPath };
      }

      // Valid existing file that was outside scan depth or had id "__new__": attach without clobbering
      const attached = this.attachEditorDocument({
        document: parsed,
        workspaceId: params.workspaceId,
        workspacePath: canonicalWsPath,
        filePath: absPath,
      });
      return { board: attached, relativePath: relPath, absolutePath: absPath };
    }

    // If workspace already has a storage-only active board (no file yet), materialize it at absPath
    if (existingActiveId) {
      const existingRec = this.registry.boards[existingActiveId];
      if (existingRec && existingRec.workspaceId === params.workspaceId && !existingRec.filePath) {
        return this.materializeBoardToFile(existingActiveId, {
          workspaceId: params.workspaceId,
          workspacePath: canonicalWsPath,
          preferredRelativePath: relPath,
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
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, JSON.stringify(doc, null, 2) + "\n", { encoding: "utf-8", flag: "wx" });

    if (params.autoExclude !== false) {
      ensureGitInfoExclude(canonicalWsPath, relPath);
    }

    const board = this.createBoard({
      boardId,
      name: boardName,
      workspaceId: params.workspaceId,
      workspacePath: canonicalWsPath,
      filePath: absPath,
      setActive: true,
    });
    return { board, relativePath: relPath, absolutePath: absPath };
  }

  public deleteBoard(boardId: string): { deleted: boolean; nextActiveBoardId: string } {
    if (this.singleStoreMode) {
      throw new Error("Cannot delete the sole board in standalone mode.");
    }
    const safeId = sanitizeBoardId(boardId);
    const allIds = Object.keys(this.registry.boards);
    const targetRecord = this.registry.boards[safeId];
    if (!targetRecord) {
      return { deleted: false, nextActiveBoardId: this.getActiveBoardId(undefined, { createIfMissing: false }) };
    }
    if (allIds.length <= 1) {
      throw new Error("Cannot delete the last remaining board.");
    }

    // Tombstone file-backed boards so workspace discovery does not silently resurrect them (P1-10)
    if (targetRecord.filePath) {
      this.dismissFilePath(targetRecord.filePath);
    }

    // Detach live store listeners cleanly before removing from loaded map
    const unsubs = this.storeUnsubs.get(safeId);
    if (unsubs) {
      for (const unsub of unsubs) unsub();
      this.storeUnsubs.delete(safeId);
    }
    this.loaded.delete(safeId);
    this.lastFileWriteErrors.delete(safeId);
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

    // Remove board storage dir under ~/.orca-design-canvas/boards/<id> (never delete workspace .canvas.json files on disk)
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
}
