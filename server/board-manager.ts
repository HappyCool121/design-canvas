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

function defaultBoardsRoot(): string {
  if (process.env.CANVAS_DATA_DIR) {
    return path.resolve(process.env.CANVAS_DATA_DIR);
  }
  return path.join(os.homedir(), ".orca-design-canvas");
}

function ensureGitInfoExclude(workspacePath: string, relativePath: string): void {
  try {
    const gitDot = path.join(workspacePath, ".git");
    if (!fs.existsSync(gitDot)) return;
    let gitDir = gitDot;
    const stat = fs.statSync(gitDot);
    if (stat.isFile()) {
      // Git worktree `.git` pointer file: `gitdir: /path/to/git/worktrees/<name>`
      const content = fs.readFileSync(gitDot, "utf-8").trim();
      const match = content.match(/^gitdir:\s*(.+)$/i);
      if (!match) return;
      gitDir = path.resolve(workspacePath, match[1].trim());
    }
    const infoDir = path.join(gitDir, "info");
    const excludePath = path.join(infoDir, "exclude");
    fs.mkdirSync(infoDir, { recursive: true });
    const normalizedEntry = relativePath.replace(/\\/g, "/").replace(/^\.\//, "");
    const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, "utf-8") : "";
    const lines = existing.split(/\r?\n/).map((l) => l.trim());
    if (lines.includes(normalizedEntry)) return;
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

  private syncRecordStats(record: BoardRecord, doc: CanvasDocument): void {
    record.name = doc.name;
    record.updatedAt = doc.updatedAt;
    record.nodeCount = doc.nodes.length;
    record.openThreadCount = doc.threads.filter((t) => t.status === "open").length;
    record.focusSessionCount = doc.focusSessions.length;
    record.currentVersion = doc.currentVersion;
  }

  private registerLoadedBoard(managed: ManagedBoard): void {
    this.loaded.set(managed.id, managed);
    this.syncRecordStats(managed.record, managed.store.getCanvas());
    managed.store.onChange((document) => {
      this.syncRecordStats(managed.record, document);
      if (!this.singleStoreMode) {
        this.registry.boards[managed.id] = managed.record;
        this.saveRegistry();
      }
      // If backed by a workspace .canvas.json file on disk, keep it mirrored atomically
      if (managed.record.filePath) {
        this.writeDocumentToFileSafe(managed.record.filePath, document);
      }
      this.events.emit("change", { boardId: managed.id, document });
    });
    managed.store.onActivity((activity) => {
      this.events.emit("activity", { boardId: managed.id, activity });
    });
    managed.store.onHistory((payload) => {
      this.events.emit("history", { boardId: managed.id, ...payload });
    });
  }

  private writeDocumentToFileSafe(filePath: string, doc: CanvasDocument): void {
    try {
      const dir = path.dirname(filePath);
      fs.mkdirSync(dir, { recursive: true });
      const serialized = JSON.stringify(doc, null, 2) + "\n";
      if (fs.existsSync(filePath)) {
        const current = fs.readFileSync(filePath, "utf-8");
        if (current === serialized) return;
      }
      const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, serialized, "utf-8");
      fs.renameSync(tmp, filePath);
    } catch {
      // Ignore write failures if workspace file is temporarily read-only or removed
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

  public getActiveWorkspace(): { workspaceId: string | null; workspacePath: string | null } {
    return { workspaceId: this.activeWorkspaceId, workspacePath: this.activeWorkspacePath };
  }

  public getActiveBoardId(workspaceId?: string | null): string {
    if (this.singleStoreMode) {
      return this.registry.lastActiveBoardId;
    }
    const wsId = workspaceId ?? this.activeWorkspaceId;
    if (wsId && this.registry.workspaceActiveBoard[wsId]) {
      const mapped = this.registry.workspaceActiveBoard[wsId];
      if (this.registry.boards[mapped]) return mapped;
    }
    return this.registry.lastActiveBoardId || "default";
  }

  public setActiveWorkspace(workspaceId: string | null, workspacePath?: string | null): string {
    this.activeWorkspaceId = workspaceId;
    this.activeWorkspacePath = workspacePath ?? null;
    if (!this.singleStoreMode && workspaceId && workspacePath) {
      this.discoverWorkspaceBoards(workspaceId, workspacePath);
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
    const board = this.getOrLoadBoard(boardId);
    if (!this.singleStoreMode) {
      const wsId = workspaceId ?? this.activeWorkspaceId;
      if (wsId) {
        this.registry.workspaceActiveBoard[wsId] = board.id;
      }
      this.registry.lastActiveBoardId = board.id;
      this.saveRegistry();
      this.events.emit("registry");
    }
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
      if (seed?.workspaceId && !existing.record.workspaceId) existing.record.workspaceId = seed.workspaceId;
      if (seed?.workspacePath && !existing.record.workspacePath) existing.record.workspacePath = seed.workspacePath;
      if (seed?.filePath && !existing.record.filePath) existing.record.filePath = seed.filePath;
      return existing;
    }

    const now = new Date().toISOString();
    const record: BoardRecord = this.registry.boards[safeId] ?? {
      id: safeId,
      name: seed?.name?.trim() || "Untitled Design Board",
      workspaceId: seed?.workspaceId ?? null,
      workspacePath: seed?.workspacePath ?? null,
      filePath: seed?.filePath ?? null,
      createdAt: now,
      updatedAt: now,
    };
    if (seed?.workspaceId) record.workspaceId = seed.workspaceId;
    if (seed?.workspacePath) record.workspacePath = seed.workspacePath;
    if (seed?.filePath) record.filePath = seed.filePath;

    const dataDir = path.join(this.boardsDir, safeId);
    const store = new CanvasStore(dataDir, { boardId: safeId, defaultName: record.name });
    const snapshotCache = new SnapshotCache(dataDir);
    this.syncRecordStats(record, store.getCanvas());

    this.registry.boards[safeId] = record;
    this.saveRegistry();

    const managed: ManagedBoard = { id: safeId, store, snapshotCache, record };
    this.registerLoadedBoard(managed);
    return managed;
  }

  public isSingleStoreMode(): boolean {
    return this.singleStoreMode;
  }

  public findBoard(ref?: string | null): ManagedBoard | null {
    if (this.singleStoreMode) {
      return this.loaded.values().next().value ?? null;
    }
    const trimmed = ref?.trim();
    if (!trimmed) return null;
    const safeId = sanitizeBoardId(trimmed);
    if (this.registry.boards[trimmed] || this.loaded.has(trimmed)) {
      return this.getOrLoadBoard(trimmed);
    }
    if (this.registry.boards[safeId] || this.loaded.has(safeId)) {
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
    if (this.singleStoreMode) {
      return this.loaded.values().next().value!;
    }
    const trimmed = ref?.trim();
    if (trimmed) {
      if (this.registry.boards[trimmed] || this.loaded.has(trimmed)) {
        return this.getOrLoadBoard(trimmed);
      }
      const lower = trimmed.toLowerCase();
      const byName = Object.values(this.registry.boards).find(
        (b) => b.name.trim().toLowerCase() === lower,
      );
      if (byName) return this.getOrLoadBoard(byName.id);
      return this.getOrLoadBoard(trimmed);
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
    const id = sanitizeBoardId(options.boardId || `board_${nanoid(10)}`);
    const name = options.name?.trim() || "Untitled Design Board";
    const managed = this.getOrLoadBoard(id, {
      name,
      workspaceId: options.workspaceId ?? this.activeWorkspaceId,
      workspacePath: options.workspacePath ?? this.activeWorkspacePath,
      filePath: options.filePath ?? null,
    });
    if (managed.store.getCanvas().name !== name) {
      managed.store.renameCanvas(name);
    }
    if (options.filePath) {
      this.writeDocumentToFileSafe(options.filePath, managed.store.getCanvas());
    }
    if (options.setActive !== false) {
      this.setActiveBoard(managed.id, options.workspaceId ?? this.activeWorkspaceId);
    } else {
      this.events.emit("registry");
    }
    return managed;
  }

  /**
   * Attaches a CanvasDocument opened in an Orca Custom Editor tab to this BoardManager.
   * Ensures live MCP / Sidebar / Embedded Browser sync for that boardId.
   */
  public attachEditorDocument(params: {
    boardId?: string;
    document: Partial<CanvasDocument>;
    workspaceId?: string | null;
    workspacePath?: string | null;
  }): ManagedBoard {
    const rawId = params.boardId || params.document.id;
    const resolvedId =
      rawId && rawId.trim() && rawId !== "__new__" ? sanitizeBoardId(rawId) : `board_${nanoid(10)}`;
    const managed = this.getOrLoadBoard(resolvedId, {
      name: params.document.name,
      workspaceId: params.workspaceId ?? this.activeWorkspaceId,
      workspacePath: params.workspacePath ?? this.activeWorkspacePath,
    });
    managed.store.hydrateDocument({ ...params.document, id: resolvedId });
    this.setActiveBoard(managed.id, params.workspaceId ?? this.activeWorkspaceId);
    return managed;
  }

  /**
   * Discovers `*.canvas.json` files inside a workspace directory (depth-limited for speed)
   * and registers them in the board registry.
   */
  public discoverWorkspaceBoards(workspaceId: string, workspacePath: string): BoardSummary[] {
    if (this.singleStoreMode || !workspacePath || !fs.existsSync(workspacePath)) {
      return this.listBoards(workspaceId);
    }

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
    scan(workspacePath, 0);

    let changed = false;
    for (const filePath of foundFiles) {
      try {
        const raw = fs.readFileSync(filePath, "utf-8");
        const parsed = JSON.parse(raw) as Partial<CanvasDocument>;
        // Skip starter/new-file template files marked with "__new__"
        if (parsed.id === "__new__") continue;
        const fallbackName = path.basename(filePath, ".canvas.json") || "Design Board";
        const boardId =
          typeof parsed.id === "string" && parsed.id.trim() && parsed.id !== "__new__" && parsed.id !== "default"
            ? sanitizeBoardId(parsed.id)
            : sanitizeBoardId(`ws_${path.basename(workspacePath)}_${fallbackName}`);
        const normalized = normalizeCanvasDocument(parsed, boardId, fallbackName);
        const managed = this.getOrLoadBoard(boardId, {
          name: normalized.name,
          workspaceId,
          workspacePath,
          filePath,
        });
        managed.record.workspaceId = workspaceId;
        managed.record.workspacePath = workspacePath;
        managed.record.filePath = filePath;
        managed.store.hydrateDocument(normalized);
        this.registry.boards[boardId] = managed.record;
        changed = true;
      } catch {
        // Ignore malformed .canvas.json files during discovery
      }
    }

    if (changed) {
      // If workspace has no active board yet, default to its first discovered board
      if (!this.registry.workspaceActiveBoard[workspaceId]) {
        const wsBoard = Object.values(this.registry.boards).find((b) => b.workspaceId === workspaceId);
        if (wsBoard) {
          this.registry.workspaceActiveBoard[workspaceId] = wsBoard.id;
        }
      }
      this.saveRegistry();
    }

    return this.listBoards(workspaceId);
  }

  /**
   * Ensures the workspace has a `.canvas.json` file (creating one at `relativePath` if needed),
   * optionally excluding it via `.git/info/exclude` so `git status` stays clean.
   */
  public ensureWorkspaceBoard(params: {
    workspaceId: string;
    workspacePath: string;
    workspaceName?: string;
    relativePath?: string;
    autoExclude?: boolean;
  }): { board: ManagedBoard; relativePath: string; absolutePath: string } {
    const relPath = (params.relativePath || ".orca/design.canvas.json").replace(/^\.\//, "");
    const absPath = path.resolve(params.workspacePath, relPath);

    // If the workspace already has an active file-backed board on disk, reuse it
    const existingActiveId = this.registry.workspaceActiveBoard[params.workspaceId];
    if (existingActiveId) {
      const existingRec = this.registry.boards[existingActiveId];
      if (existingRec?.filePath && fs.existsSync(existingRec.filePath)) {
        const board = this.getOrLoadBoard(existingActiveId);
        const rel = path.relative(params.workspacePath, existingRec.filePath);
        if (!rel.startsWith("..")) {
          return { board, relativePath: rel, absolutePath: existingRec.filePath };
        }
      }
    }

    if (fs.existsSync(absPath)) {
      this.discoverWorkspaceBoards(params.workspaceId, params.workspacePath);
      const match = Object.values(this.registry.boards).find(
        (b) => b.filePath && path.resolve(b.filePath) === absPath,
      );
      if (match) {
        const board = this.setActiveBoard(match.id, params.workspaceId);
        return { board, relativePath: relPath, absolutePath: absPath };
      }
    }

    // Create a fresh board file on disk with a concise, readable name
    const boardId = `board_${nanoid(10)}`;
    const folderName = path.basename(params.workspacePath);
    const shortLabel =
      params.workspaceName && params.workspaceName.trim().length <= 22
        ? params.workspaceName.trim()
        : folderName || "Workspace";
    const boardName = `${shortLabel} Canvas`;
    const doc = createEmptyCanvasDocument(boardId, boardName);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, JSON.stringify(doc, null, 2) + "\n", "utf-8");

    if (params.autoExclude !== false) {
      ensureGitInfoExclude(params.workspacePath, relPath);
    }

    const board = this.createBoard({
      boardId,
      name: boardName,
      workspaceId: params.workspaceId,
      workspacePath: params.workspacePath,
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
    if (!this.registry.boards[safeId]) {
      return { deleted: false, nextActiveBoardId: this.getActiveBoardId() };
    }
    if (allIds.length <= 1) {
      throw new Error("Cannot delete the last remaining board.");
    }

    this.loaded.delete(safeId);
    delete this.registry.boards[safeId];

    const remainingIds = Object.keys(this.registry.boards);
    const fallbackId = remainingIds[0] || "default";
    for (const [wsId, mappedId] of Object.entries(this.registry.workspaceActiveBoard)) {
      if (mappedId === safeId) {
        const sameWs = Object.values(this.registry.boards).find((b) => b.workspaceId === wsId);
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
    return { deleted: true, nextActiveBoardId: this.getActiveBoardId() };
  }

  public listBoards(workspaceId?: string | null): BoardSummary[] {
    const activeId = this.getActiveBoardId(workspaceId);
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
