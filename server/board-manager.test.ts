import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BoardManager } from "./board-manager.js";
import { CanvasStore } from "./store.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("BoardManager (workspace-aware multi-board store)", () => {
  it("isolates boards per workspace and routes active board switching", () => {
    const root = makeTempDir("dc-boards-");
    const mgr = new BoardManager({ rootDir: root });

    const boardA = mgr.createBoard({ name: "Landing Board", workspaceId: "ws-a" });
    boardA.store.addNoteNode({ title: "Hero Copy", content: "Ship faster", x: 10, y: 10 });

    const boardB = mgr.createBoard({ name: "Checkout Board", workspaceId: "ws-b" });
    boardB.store.addNoteNode({ title: "Billing Note", content: "Stripe flow", x: 20, y: 20 });

    mgr.setActiveWorkspace("ws-a");
    expect(mgr.resolveBoard().id).toBe(boardA.id);
    expect(mgr.resolveBoard().store.getCanvas().nodes.map((n) => n.title)).toEqual(["Hero Copy"]);

    mgr.setActiveWorkspace("ws-b");
    expect(mgr.resolveBoard().id).toBe(boardB.id);
    expect(mgr.resolveBoard().store.getCanvas().nodes.map((n) => n.title)).toEqual(["Billing Note"]);
  });

  it("ensures workspace .canvas.json file, excludes it in .git/info/exclude, and discovers workspace boards", () => {
    const root = makeTempDir("dc-boards-");
    const wsDir = makeTempDir("dc-ws-");
    // Simulate a Git repo with .git/info
    fs.mkdirSync(path.join(wsDir, ".git", "info"), { recursive: true });

    const mgr = new BoardManager({ rootDir: root });
    const ensured = mgr.ensureWorkspaceBoard({
      workspaceId: "ws-git",
      workspacePath: wsDir,
      workspaceName: "demo-repo",
      relativePath: ".orca/design.canvas.json",
      autoExclude: true,
    });

    expect(fs.existsSync(ensured.absolutePath)).toBe(true);
    const excludeContent = fs.readFileSync(path.join(wsDir, ".git", "info", "exclude"), "utf-8");
    expect(excludeContent).toContain(".orca/design.canvas.json");

    // Mutating the live store mirrors atomically back into the .canvas.json file
    ensured.board.store.addNoteNode({ title: "Mirrored Note", content: "Persisted to file", x: 50, y: 50 });
    const onDisk = JSON.parse(fs.readFileSync(ensured.absolutePath, "utf-8")) as {
      nodes: Array<{ title: string }>;
    };
    expect(onDisk.nodes.map((n) => n.title)).toEqual(["Mirrored Note"]);

    // Fresh BoardManager discovers the existing .canvas.json board in the workspace
    const mgr2 = new BoardManager({ rootDir: makeTempDir("dc-boards-2-") });
    const discovered = mgr2.discoverWorkspaceBoards("ws-git", wsDir);
    expect(discovered.some((b) => b.name === "demo-repo Canvas" && b.nodeCount === 1)).toBe(true);
  });

  it("attaches and hydrates external Custom Editor documents cleanly", () => {
    const root = makeTempDir("dc-boards-");
    const mgr = new BoardManager({ rootDir: root });
    const managed = mgr.attachEditorDocument({
      boardId: "custom_board_1",
      document: {
        id: "custom_board_1",
        name: "From Custom Editor",
        nodes: [],
        groups: [],
        threads: [],
      },
    });
    expect(managed.id).toBe("custom_board_1");
    expect(managed.store.getCanvas().name).toBe("From Custom Editor");
  });

  it("persists nodeCount, openThreadCount, and currentVersion across restarts before boards are loaded", () => {
    const root = makeTempDir("dc-boards-stats-");
    const mgr1 = new BoardManager({ rootDir: root });
    const board = mgr1.createBoard({ name: "Persisted Stats Board", workspaceId: "ws-stats" });
    const node = board.store.addNoteNode({ title: "Card 1", content: "Hello", x: 0, y: 0 });
    board.store.addNoteNode({ title: "Card 2", content: "World", x: 200, y: 0 });
    board.store.createThread({
      anchor: { kind: "node-point", nodeId: node.id, nx: 0.5, ny: 0.5 },
      body: "Check spacing",
      author: "human",
    });

    // Fresh BoardManager loads registry.json without hydrating the board store yet
    const mgr2 = new BoardManager({ rootDir: root });
    const summary = mgr2.listBoards().find((b) => b.id === board.id);
    expect(summary).toBeDefined();
    expect(summary?.nodeCount).toBe(2);
    expect(summary?.openThreadCount).toBe(1);
    expect((summary?.currentVersion ?? 0) >= 3).toBe(true);
  });

  it("P1-04: isolates duplicate document IDs across two Git worktrees into distinct boards and stores", () => {
    const root = makeTempDir("dc-boards-dup-");
    const wtA = makeTempDir("dc-wt-a-");
    const wtB = makeTempDir("dc-wt-b-");
    const fileA = path.join(wtA, ".orca", "design.canvas.json");
    const fileB = path.join(wtB, ".orca", "design.canvas.json");
    fs.mkdirSync(path.dirname(fileA), { recursive: true });
    fs.mkdirSync(path.dirname(fileB), { recursive: true });

    const sharedDocId = "board_shared_worktree_id";
    fs.writeFileSync(
      fileA,
      JSON.stringify({
        id: sharedDocId,
        name: "Worktree A Canvas",
        nodes: [{ id: "n-a", type: "note", title: "Only In A", description: "", content: "A", color: "neutral", x: 0, y: 0, width: 200, height: 150, zIndex: 1, createdBy: "human", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }],
        groups: [],
        threads: [],
      }),
    );
    fs.writeFileSync(
      fileB,
      JSON.stringify({
        id: sharedDocId,
        name: "Worktree B Canvas",
        nodes: [{ id: "n-b", type: "note", title: "Only In B", description: "", content: "B", color: "neutral", x: 0, y: 0, width: 200, height: 150, zIndex: 1, createdBy: "human", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }],
        groups: [],
        threads: [],
      }),
    );

    const mgr = new BoardManager({ rootDir: root });
    mgr.discoverWorkspaceBoards("ws-wt-a", wtA);
    mgr.discoverWorkspaceBoards("ws-wt-b", wtB);

    const boards = mgr.listBoards();
    const boardA = boards.find((b) => b.workspaceId === "ws-wt-a");
    const boardB = boards.find((b) => b.workspaceId === "ws-wt-b");
    expect(boardA).toBeDefined();
    expect(boardB).toBeDefined();
    expect(boardA!.id).not.toBe(boardB!.id);
    expect(boardA!.filePath).toBe(fs.realpathSync(fileA));
    expect(boardB!.filePath).toBe(fs.realpathSync(fileB));

    // Mutating Worktree B does not touch Worktree A's store or backing file
    const managedA = mgr.resolveBoard(boardA!.id);
    const managedB = mgr.resolveBoard(boardB!.id);
    managedB.store.addNoteNode({ title: "Extra B Note", content: "Isolated", x: 10, y: 10 });
    expect(managedA.store.getCanvas().nodes.map((n) => n.title)).toEqual(["Only In A"]);
    expect(managedB.store.getCanvas().nodes.map((n) => n.title)).toContain("Extra B Note");
    const diskA = JSON.parse(fs.readFileSync(fileA, "utf-8")) as { nodes: Array<{ title: string }> };
    expect(diskA.nodes.map((n) => n.title)).toEqual(["Only In A"]);
  });

  it("P1-05 & P2-16: never overwrites existing corrupted .canvas.json files and enforces workspace path containment", () => {
    const root = makeTempDir("dc-boards-corrupt-");
    const wsDir = makeTempDir("dc-ws-corrupt-");
    const corruptPath = path.join(wsDir, ".orca", "design.canvas.json");
    fs.mkdirSync(path.dirname(corruptPath), { recursive: true });
    const rawCorrupt = '{ "id": "broken", "nodes": [ corrupted json';
    fs.writeFileSync(corruptPath, rawCorrupt, "utf-8");

    const mgr = new BoardManager({ rootDir: root });
    expect(() =>
      mgr.ensureWorkspaceBoard({
        workspaceId: "ws-corrupt",
        workspacePath: wsDir,
        relativePath: ".orca/design.canvas.json",
      }),
    ).toThrow(/contains invalid JSON and was not overwritten/i);

    // Corrupted bytes remain untouched on disk for manual recovery
    expect(fs.readFileSync(corruptPath, "utf-8")).toBe(rawCorrupt);

    // Path traversal escaping workspace directory is rejected
    expect(() =>
      mgr.ensureWorkspaceBoard({
        workspaceId: "ws-corrupt",
        workspacePath: wsDir,
        relativePath: "../escape.canvas.json",
      }),
    ).toThrow(/escapes workspace/i);
  });

  it("P1-10: tombstones deleted file-backed boards so discovery does not resurrect them until explicitly attached", () => {
    const root = makeTempDir("dc-boards-tomb-");
    const wsDir = makeTempDir("dc-ws-tomb-");
    const mgr = new BoardManager({ rootDir: root });
    const ensured = mgr.ensureWorkspaceBoard({
      workspaceId: "ws-tomb",
      workspacePath: wsDir,
      relativePath: ".orca/design.canvas.json",
      autoExclude: false,
    });
    const deletedId = ensured.board.id;
    const filePath = ensured.absolutePath;

    const del = mgr.deleteBoard(deletedId);
    expect(del.deleted).toBe(true);
    expect(fs.existsSync(filePath)).toBe(true);

    // Re-running workspace discovery (even after restart) must NOT resurrect the deleted board
    const mgrAfterRestart = new BoardManager({ rootDir: root });
    const discovered = mgrAfterRestart.discoverWorkspaceBoards("ws-tomb", wsDir);
    expect(discovered.some((b) => b.id === deletedId || b.filePath === filePath)).toBe(false);

    // Explicit attachEditorDocument with filePath clears the tombstone
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf-8")) as Record<string, unknown>;
    const reattached = mgrAfterRestart.attachEditorDocument({
      document: parsed,
      workspaceId: "ws-tomb",
      workspacePath: wsDir,
      filePath,
    });
    expect(reattached.record.filePath).toBe(fs.realpathSync(filePath));
  });

  it("P2-01: does not create phantom boards on unknown lookups and blocks multi-board ops in single-store mode", () => {
    const root = makeTempDir("dc-boards-phantom-");
    const mgr = new BoardManager({ rootDir: root });
    const beforeCount = mgr.listBoards().length;

    expect(mgr.findBoard("nonexistent_phantom_board")).toBeNull();
    expect(() => mgr.resolveBoard("nonexistent_phantom_board")).toThrow(/not found/i);
    expect(() => mgr.setActiveBoard("nonexistent_phantom_board")).toThrow(/not found/i);
    expect(mgr.listBoards().length).toBe(beforeCount);
    expect(fs.existsSync(path.join(root, "boards", "nonexistent_phantom_board"))).toBe(false);

    // Single-store mode rejects createBoard and setActiveBoard
    const singleDir = makeTempDir("dc-single-");
    const singleStore = new CanvasStore(singleDir);
    const singleMgr = new BoardManager({ singleStore });
    expect(singleMgr.isSingleStoreMode()).toBe(true);
    expect(() => singleMgr.createBoard({ name: "Extra" })).toThrow(/standalone single-board mode/i);
    expect(() => singleMgr.setActiveBoard("default")).toThrow(/standalone single-board mode/i);
  });

  it("P1-06, P2-02 & P3-05: surfaces file write errors, isolates fresh workspaces, materializes storage boards, and resolves linked worktree info/exclude", () => {
    const root = makeTempDir("dc-boards-misc-");
    const mgr = new BoardManager({ rootDir: root });

    // P2-02: Fresh workspace gets its own board instead of leaking another workspace's board
    const boardA = mgr.createBoard({ name: "Workspace A Board", workspaceId: "ws-1" });
    mgr.setActiveWorkspace("ws-1");
    expect(mgr.getActiveBoardId("ws-1")).toBe(boardA.id);

    const freshId = mgr.setActiveWorkspace("ws-fresh", null);
    expect(freshId).not.toBe(boardA.id);

    // P2-02: materializeBoardToFile writes the exact storage-only board to .orca/<slug>.canvas.json
    const wsDir = makeTempDir("dc-ws-linked-");
    // Simulate a linked git worktree (.git file -> worktree gitdir -> commondir -> common .git)
    const commonGit = path.join(wsDir, "..", `common-git-${path.basename(wsDir)}`);
    const wtGitDir = path.join(commonGit, "worktrees", "wt1");
    fs.mkdirSync(path.join(commonGit, "info"), { recursive: true });
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.writeFileSync(path.join(wtGitDir, "commondir"), "../..\n", "utf-8");
    fs.writeFileSync(path.join(wsDir, ".git"), `gitdir: ${wtGitDir}\n`, "utf-8");
    tempDirs.push(commonGit);

    const storageBoard = mgr.createBoard({ name: "Sprint Hero", workspaceId: "ws-linked" });
    storageBoard.store.addNoteNode({ title: "Exact Storage Note", content: "Must materialize", x: 1, y: 2 });
    const mat = mgr.materializeBoardToFile(storageBoard.id, {
      workspaceId: "ws-linked",
      workspacePath: wsDir,
      autoExclude: true,
    });
    expect(mat.board.id).toBe(storageBoard.id);
    expect(mat.relativePath).toBe(path.join(".orca", "sprint-hero.canvas.json"));
    const matDisk = JSON.parse(fs.readFileSync(mat.absolutePath, "utf-8")) as {
      nodes: Array<{ title: string }>;
    };
    expect(matDisk.nodes.map((n) => n.title)).toEqual(["Exact Storage Note"]);

    // P3-05: exclude entry was written to commonGit/info/exclude (not wtGitDir/info/exclude)
    const commonExclude = fs.readFileSync(path.join(commonGit, "info", "exclude"), "utf-8");
    expect(commonExclude).toContain(".orca/sprint-hero.canvas.json");

    // P1-06: file write errors are tracked and emitted rather than swallowed
    const errors: Array<{ boardId: string; error: string | null }> = [];
    const unsub = mgr.onFileWriteError((e) => errors.push(e));
    // Point filePath at an existing directory so atomic write/rename fails cleanly
    const blockerDir = path.join(wsDir, "dir-as-file");
    fs.mkdirSync(blockerDir, { recursive: true });
    storageBoard.record.filePath = blockerDir;
    storageBoard.store.addNoteNode({ title: "Triggers Write Error", content: "", x: 5, y: 5 });
    expect(mgr.getFileWriteError(storageBoard.id)).toMatch(/Failed to write backing canvas file/i);
    expect(errors.some((e) => e.boardId === storageBoard.id && e.error !== null)).toBe(true);
    unsub();
  });
});
