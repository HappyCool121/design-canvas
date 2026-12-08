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
    const attached = mgr.attachEditorDocument({
      boardId: "custom_board_1",
      document: {
        id: "custom_board_1",
        name: "From Custom Editor",
        nodes: [],
        groups: [],
        threads: [],
      },
    });
    expect(attached.board.id).toBe("custom_board_1");
    expect(attached.board.store.getCanvas().name).toBe("From Custom Editor");
    expect(attached.fileBacked).toBe(false);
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
    expect(reattached.board.record.filePath).toBe(fs.realpathSync(filePath));
    expect(reattached.fileBacked).toBe(true);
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

  it("H3: never copies/rebinds foreign file-backed boards and isolates duplicate IDs even when prior file is deleted", () => {
    const root = makeTempDir("dc-boards-h3-");
    const wsA = makeTempDir("dc-ws-h3-a-");
    const wsB = makeTempDir("dc-ws-h3-b-");
    const mgr = new BoardManager({ rootDir: root });

    // Create a file-backed board in wsA
    const ensuredA = mgr.ensureWorkspaceBoard({
      workspaceId: "ws-h3-a",
      workspacePath: wsA,
      relativePath: ".orca/design.canvas.json",
      autoExclude: false,
    });
    const origBoardId = ensuredA.board.id;
    const origFilePath = ensuredA.absolutePath;

    // Opening/materializing that foreign board from wsB MUST NOT copy or rebind its workspaceId/filePath
    const matFromB = mgr.materializeBoardToFile(origBoardId, {
      workspaceId: "ws-h3-b",
      workspacePath: wsB,
      autoExclude: false,
    });
    expect(matFromB.board.id).toBe(origBoardId);
    expect(matFromB.absolutePath).toBe(origFilePath);
    expect(matFromB.board.record.workspaceId).toBe("ws-h3-a");
    expect(matFromB.board.record.filePath).toBe(origFilePath);
    expect(fs.existsSync(path.join(wsB, ".orca"))).toBe(false);

    // Now delete the old file on disk in wsA, and create a new file in wsB carrying the SAME embedded ID
    fs.rmSync(origFilePath, { force: true });
    const fileB = path.join(wsB, ".orca", "design.canvas.json");
    fs.mkdirSync(path.dirname(fileB), { recursive: true });
    const sharedPayload = {
      id: origBoardId,
      name: "Worktree B Duplicate",
      nodes: [],
      groups: [],
      threads: [],
    };
    fs.writeFileSync(fileB, JSON.stringify(sharedPayload), "utf-8");

    // discoverWorkspaceBoards MUST STILL derive a distinct board ID even though origFilePath is gone
    mgr.discoverWorkspaceBoards("ws-h3-b", wsB);
    const boardB = mgr.listBoards().find((b) => b.filePath === fs.realpathSync(fileB));
    expect(boardB).toBeDefined();
    expect(boardB!.id).not.toBe(origBoardId);

    // Same isolation guarantee for attachEditorDocument with a third path carrying origBoardId
    const wsC = makeTempDir("dc-ws-h3-c-");
    const fileC = path.join(wsC, ".orca", "other.canvas.json");
    fs.mkdirSync(path.dirname(fileC), { recursive: true });
    fs.writeFileSync(fileC, JSON.stringify(sharedPayload), "utf-8");
    const attachedC = mgr.attachEditorDocument({
      boardId: origBoardId,
      document: sharedPayload,
      workspaceId: "ws-h3-c",
      workspacePath: wsC,
      filePath: fileC,
    });
    expect(attachedC.board.id).not.toBe(origBoardId);
    expect(attachedC.board.id).not.toBe(boardB!.id);
  });

  it("H4: validates registered backing files on open and guards mirror writes with SHA-256 fingerprint", () => {
    const root = makeTempDir("dc-boards-h4-");
    const wsDir = makeTempDir("dc-ws-h4-");
    const mgr = new BoardManager({ rootDir: root });
    const ensured = mgr.ensureWorkspaceBoard({
      workspaceId: "ws-h4",
      workspacePath: wsDir,
      relativePath: ".orca/design.canvas.json",
      autoExclude: false,
    });
    const filePath = ensured.absolutePath;
    const errors: Array<{ boardId: string; error: string | null }> = [];
    const unsub = mgr.onFileWriteError((e) => errors.push(e));

    // 1. Externally corrupt the registered backing file with invalid JSON
    const damagedBytes = "{ damaged";
    fs.writeFileSync(filePath, damagedBytes, "utf-8");

    // Next live mutation MUST NOT overwrite the corrupted file and must surface fileWriteError
    ensured.board.store.addNoteNode({ title: "Should Not Clobber Corrupt", content: "", x: 0, y: 0 });
    expect(fs.readFileSync(filePath, "utf-8")).toBe(damagedBytes);
    expect(mgr.getFileWriteError(ensured.board.id)).toMatch(/invalid JSON; refusing to overwrite/i);
    expect(errors.some((e) => e.boardId === ensured.board.id && e.error?.includes("invalid JSON"))).toBe(true);

    // Opening the already-registered corrupted board via ensureWorkspaceBoard MUST throw (not short-circuit)
    expect(() =>
      mgr.ensureWorkspaceBoard({
        workspaceId: "ws-h4",
        workspacePath: wsDir,
        relativePath: ".orca/design.canvas.json",
        autoExclude: false,
      }),
    ).toThrow(/contains invalid JSON/i);
    expect(fs.readFileSync(filePath, "utf-8")).toBe(damagedBytes);

    // 2. Replace with different VALID JSON -> mirror write must refuse silent clobber
    const validExternal = JSON.stringify({ id: ensured.board.id, name: "External Valid Edit", nodes: [], groups: [], threads: [] }, null, 2);
    fs.writeFileSync(filePath, validExternal, "utf-8");
    ensured.board.store.addNoteNode({ title: "Should Not Clobber External Valid", content: "", x: 10, y: 10 });
    expect(fs.readFileSync(filePath, "utf-8")).toBe(validExternal);
    expect(mgr.getFileWriteError(ensured.board.id)).toMatch(/changed externally on disk/i);
    unsub();
  });

  it("H6: revision-checks attachEditorDocument so stale tabs never overwrite newer live edits", () => {
    const root = makeTempDir("dc-boards-h6-");
    const wsDir = makeTempDir("dc-ws-h6-");
    const mgr = new BoardManager({ rootDir: root });
    const ensured = mgr.ensureWorkspaceBoard({
      workspaceId: "ws-h6",
      workspacePath: wsDir,
      relativePath: ".orca/design.canvas.json",
      autoExclude: false,
    });

    // Advance live board to v2, snapshot a stale v2 copy, then advance live board to v3
    ensured.board.store.addNoteNode({ title: "V2 Note", content: "Old", x: 0, y: 0 });
    const staleV2Doc = ensured.board.store.getCanvas();
    expect(staleV2Doc.currentVersion).toBe(2);

    ensured.board.store.renameCanvas("Authoritative V3 Title");
    const liveV3Doc = ensured.board.store.getCanvas();
    expect(liveV3Doc.currentVersion).toBe(3);

    // Stale v2 tab attaching (without baseVersion or with stale baseVersion) MUST NOT overwrite v3 or mirror v2 to disk
    const attachedStale = mgr.attachEditorDocument({
      boardId: ensured.board.id,
      document: staleV2Doc,
      baseVersion: 2,
      workspaceId: "ws-h6",
      workspacePath: wsDir,
      filePath: ensured.absolutePath,
    });
    expect(attachedStale.status).toBe("stale_rejected");
    expect(attachedStale.attachStatus).toBe("stale_rejected");
    expect(attachedStale.board.store.getCanvas().currentVersion).toBe(3);
    expect(attachedStale.board.store.getCanvas().name).toBe("Authoritative V3 Title");
    const diskDoc = JSON.parse(fs.readFileSync(ensured.absolutePath, "utf-8")) as { name: string; currentVersion: number };
    expect(diskDoc.name).toBe("Authoritative V3 Title");
    expect(diskDoc.currentVersion).toBe(3);

    // Confirmed edit on top of current head (baseVersion === 3) succeeds
    const headEdit = { ...liveV3Doc, name: "Confirmed V4 Title" };
    const attachedHead = mgr.attachEditorDocument({
      boardId: ensured.board.id,
      document: headEdit,
      baseVersion: 3,
      workspaceId: "ws-h6",
      workspacePath: wsDir,
      filePath: ensured.absolutePath,
    });
    expect(attachedHead.status).toBe("hydrated");
    expect(attachedHead.board.store.getCanvas().name).toBe("Confirmed V4 Title");
    expect(attachedHead.board.store.getCanvas().currentVersion).toBe(4);
  });

  it("H8: deleteBoard disposes store & snapshotCache and ensureWorkspaceBoard never silently undismisses tombstones", () => {
    const root = makeTempDir("dc-boards-h8-");
    const wsDir = makeTempDir("dc-ws-h8-");
    const mgr = new BoardManager({ rootDir: root });
    const ensured = mgr.ensureWorkspaceBoard({
      workspaceId: "ws-h8",
      workspacePath: wsDir,
      relativePath: ".orca/design.canvas.json",
      autoExclude: false,
    });
    const deletedBoard = ensured.board;
    const deletedPath = ensured.absolutePath;
    deletedBoard.store.addNoteNode({ title: "Deleted Board Note", content: "Old", x: 0, y: 0 });
    const deletedDiskSnapshot = fs.readFileSync(deletedPath, "utf-8");

    const del = mgr.deleteBoard(deletedBoard.id);
    expect(del.deleted).toBe(true);
    expect(deletedBoard.store.isDisposed()).toBe(true);
    expect(deletedBoard.snapshotCache.isDisposed()).toBe(true);

    // Calling ensureWorkspaceBoard MUST NOT silently undismiss or reattach the tombstoned default file
    const reopened = mgr.ensureWorkspaceBoard({
      workspaceId: "ws-h8",
      workspacePath: wsDir,
      relativePath: ".orca/design.canvas.json",
      autoExclude: false,
    });
    expect(reopened.board.id).not.toBe(deletedBoard.id);
    expect(reopened.absolutePath).not.toBe(deletedPath);
    expect(reopened.board.store.getCanvas().nodes).toHaveLength(0);
    // Original tombstoned file stays untouched on disk and remains dismissed during discovery
    expect(fs.readFileSync(deletedPath, "utf-8")).toBe(deletedDiskSnapshot);
    const discovered = mgr.discoverWorkspaceBoards("ws-h8", wsDir);
    expect(discovered.some((b) => b.filePath === deletedPath)).toBe(false);
  });

  it("P1-02: pathless attach with duplicate embedded ID & different content creates isolated detached board without modifying File 1", () => {
    const root = makeTempDir("dc-boards-p102-");
    const wsDir = makeTempDir("dc-ws-p102-");
    const mgr = new BoardManager({ rootDir: root });

    // File 1 registered in workspace with embedded ID and a live note
    const ensured = mgr.ensureWorkspaceBoard({
      workspaceId: "ws-p102",
      workspacePath: wsDir,
      relativePath: ".orca/file1.canvas.json",
      autoExclude: false,
    });
    ensured.board.store.addNoteNode({ title: "File 1 Original Note", content: "Do not touch", x: 10, y: 10 });
    const file1Doc = ensured.board.store.getCanvas();
    const file1DiskBefore = fs.readFileSync(ensured.absolutePath, "utf-8");

    // Simulate a second file in the same workspace carrying the EXACT same embedded ID and currentVersion, but different content
    const now = new Date().toISOString();
    const file2Doc = {
      id: file1Doc.id,
      name: "File 2 Duplicate ID",
      currentVersion: file1Doc.currentVersion,
      nodes: [
        {
          id: "note-file-2-only",
          type: "note" as const,
          title: "File 2 Note",
          description: "",
          content: "From File 2",
          color: "amber" as const,
          x: 40,
          y: 40,
          width: 240,
          height: 180,
          zIndex: 1,
          createdBy: "human" as const,
          createdAt: now,
          updatedAt: now,
        },
      ],
      groups: [],
      threads: [],
    };

    // Pathless Custom Editor attach (no filePath!)
    const result = mgr.attachEditorDocument({
      boardId: file1Doc.id,
      document: file2Doc,
      workspaceId: "ws-p102",
      workspacePath: wsDir,
      clientId: "frame-file-2",
    });

    expect(result.status).toBe("detached_conflict");
    expect(result.attachStatus).toBe("detached_conflict");
    expect(result.fileBacked).toBe(false);
    expect(result.board.id).toMatch(/^detached_/);
    expect(result.board.record.filePath).toBeNull();
    expect(result.board.store.getCanvas().name).toBe("File 2 Duplicate ID");
    expect(result.board.store.getCanvas().nodes.map((n) => n.title)).toEqual(["File 2 Note"]);

    // Mutating the detached board NEVER touches File 1 in memory or on disk
    result.board.store.addNoteNode({ title: "Mutated On Detached", content: "Safe", x: 100, y: 100 });
    expect(ensured.board.store.getCanvas().nodes.map((n) => n.title)).toEqual(["File 1 Original Note"]);
    expect(fs.readFileSync(ensured.absolutePath, "utf-8")).toBe(file1DiskBefore);

    // Opening the REAL File 1 pathlessly (matching content) still attaches cleanly as fileBacked: true
    const realFile1Attach = mgr.attachEditorDocument({
      boardId: file1Doc.id,
      document: file1Doc,
      workspaceId: "ws-p102",
      workspacePath: wsDir,
      clientId: "frame-file-1",
    });
    expect(realFile1Attach.status).toBe("attached");
    expect(realFile1Attach.fileBacked).toBe(true);
    expect(realFile1Attach.board.id).toBe(ensured.board.id);
  });

  it("P1-03: preserves external disk edits across ensureWorkspaceBoard, discovery, attach, and rejects mutations pre-flight via assertBackingFileClean", () => {
    const root = makeTempDir("dc-boards-p103-");
    const wsDir = makeTempDir("dc-ws-p103-");
    const mgr = new BoardManager({ rootDir: root });

    const ensured = mgr.ensureWorkspaceBoard({
      workspaceId: "ws-p103",
      workspacePath: wsDir,
      relativePath: ".orca/design.canvas.json",
      autoExclude: false,
    });
    ensured.board.store.addNoteNode({ title: "Live Note V2", content: "v2", x: 0, y: 0 });
    const liveBeforeExternal = ensured.board.store.getCanvas();
    const versionBeforeExternal = liveBeforeExternal.currentVersion;

    // External valid edit on disk (same version, different name!)
    const externalDoc = { ...liveBeforeExternal, name: "Externally Edited On Disk" };
    const externalBytes = JSON.stringify(externalDoc, null, 2) + "\n";
    fs.writeFileSync(ensured.absolutePath, externalBytes, "utf-8");

    // 1. ensureWorkspaceBoard MUST NOT refresh lastKnownFileHash to unmerged disk bytes
    mgr.ensureWorkspaceBoard({
      workspaceId: "ws-p103",
      workspacePath: wsDir,
      relativePath: ".orca/design.canvas.json",
      autoExclude: false,
    });
    expect(mgr.getFileWriteError(ensured.board.id)).toMatch(/changed externally on disk/i);

    // 2. discoverWorkspaceBoards MUST NOT re-hydrate already-loaded board on same-version external edit
    mgr.discoverWorkspaceBoards("ws-p103", wsDir);
    expect(ensured.board.store.getCanvas().name).toBe(liveBeforeExternal.name);
    expect(mgr.getFileWriteError(ensured.board.id)).toMatch(/changed externally on disk/i);

    // 3. assertBackingFileClean MUST throw BEFORE any in-memory mutation commits
    expect(() => mgr.assertBackingFileClean(ensured.board.id)).toThrow(/changed externally on disk/i);
    expect(ensured.board.store.getCanvas().currentVersion).toBe(versionBeforeExternal);

    // 4. Matching-head attach MUST NOT blindly adopt disk hash and clobber external edit
    const attachRes = mgr.attachEditorDocument({
      boardId: ensured.board.id,
      document: { ...liveBeforeExternal, name: "Client Overwrite Attempt" },
      baseVersion: versionBeforeExternal,
      workspaceId: "ws-p103",
      workspacePath: wsDir,
      filePath: ensured.absolutePath,
    });
    expect(attachRes.status).toBe("stale_rejected");
    expect(fs.readFileSync(ensured.absolutePath, "utf-8")).toBe(externalBytes);

    // 5. External file deletion refuses automatic recreation
    fs.rmSync(ensured.absolutePath, { force: true });
    expect(() => mgr.assertBackingFileClean(ensured.board.id)).toThrow(/moved or deleted on disk/i);
    ensured.board.store.addNoteNode({ title: "After Delete", content: "", x: 20, y: 20 });
    expect(fs.existsSync(ensured.absolutePath)).toBe(false);
    expect(mgr.getFileWriteError(ensured.board.id)).toMatch(/moved or deleted on disk/i);
  });

  it("P1-05: soft deleteBoard on file-backed board preserves media & history for reattach; purgeData removes storage", async () => {
    const root = makeTempDir("dc-boards-p105-");
    const wsDir = makeTempDir("dc-ws-p105-");
    const mgr = new BoardManager({ rootDir: root });

    const ensured = mgr.ensureWorkspaceBoard({
      workspaceId: "ws-p105",
      workspacePath: wsDir,
      relativePath: ".orca/design.canvas.json",
      autoExclude: false,
    });
    const boardId = ensured.board.id;
    const filePath = ensured.absolutePath;
    const boardDataDir = path.join(root, "boards", boardId);

    // Upload a real 1x1 PNG asset & create history entries
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const imgNode = await ensured.board.store.addImageNodeFromBuffer({
      buffer: tinyPng,
      filename: "hero.png",
      mimeType: "image/png",
      title: "Preserved Hero Asset",
    });
    const assetDiskPath = ensured.board.store.getAssetDiskPath(imgNode);
    expect(fs.existsSync(assetDiskPath)).toBe(true);
    const historyCountBefore = ensured.board.store.listHistory().total;
    expect(historyCountBefore).toBeGreaterThanOrEqual(2);

    // Soft unlink (default purgeData: false) tombstones discovery while keeping boardDataDir intact!
    const softDel = mgr.deleteBoard(boardId);
    expect(softDel.deleted).toBe(true);
    expect(fs.existsSync(boardDataDir)).toBe(true);
    expect(fs.existsSync(assetDiskPath)).toBe(true);
    expect(mgr.discoverWorkspaceBoards("ws-p105", wsDir).some((b) => b.filePath === filePath)).toBe(false);

    // Deliberate reattach clears tombstone and reconnects cleanly to ALL intact assets & history!
    const parsedFromDisk = JSON.parse(fs.readFileSync(filePath, "utf-8")) as Record<string, unknown>;
    const reattached = mgr.attachEditorDocument({
      document: parsedFromDisk,
      workspaceId: "ws-p105",
      workspacePath: wsDir,
      filePath,
    });
    expect(reattached.board.id).toBe(boardId);
    expect(reattached.fileBacked).toBe(true);
    const reopenedImg = reattached.board.store.getNode(imgNode.id);
    expect(reopenedImg?.type).toBe("image");
    expect(fs.existsSync(reattached.board.store.getAssetDiskPath(reopenedImg as typeof imgNode))).toBe(true);
    expect(reattached.board.store.listHistory().total).toBeGreaterThanOrEqual(historyCountBefore);

    // Explicit purgeData: true removes boardDataDir completely
    const purged = mgr.deleteBoard(boardId, { purgeData: true });
    expect(purged.deleted).toBe(true);
    expect(fs.existsSync(boardDataDir)).toBe(false);
  });

  it("P1-06 & P2-10: materializeBoardToFile updates allowedImportRoots, storage-only boards stay bounded, and drainAllCaches disposes all loaded boards", async () => {
    const root = makeTempDir("dc-boards-p106-");
    const wsDir = makeTempDir("dc-ws-p106-");
    const outsideDir = makeTempDir("dc-outside-p106-");
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const outsideImg = path.join(outsideDir, "secret.png");
    const wsImg = path.join(wsDir, "inside.png");
    fs.writeFileSync(outsideImg, tinyPng);
    fs.writeFileSync(wsImg, tinyPng);

    const mgr = new BoardManager({ rootDir: root });
    const siblingBoard = mgr.createBoard({ name: "Sibling Storage Board", workspaceId: "ws-p106", workspacePath: null });
    const siblingImg = path.join(root, "boards", siblingBoard.id, "sibling-secret.png");
    fs.writeFileSync(siblingImg, tinyPng);

    const storageBoard = mgr.createBoard({ name: "Storage Bounded Board", workspaceId: "ws-p106", workspacePath: null });
    const ownImg = path.join(root, "boards", storageBoard.id, "own.png");
    fs.writeFileSync(ownImg, tinyPng);

    // P1-06: Storage-only board has default allowedImportRoots = [dataDir], blocking outsideDir AND sibling boards!
    await expect(
      storageBoard.store.addImageNodeFromPath({ filePath: outsideImg }),
    ).rejects.toThrow(/outside allowed/i);
    await expect(
      storageBoard.store.addImageNodeFromPath({ filePath: siblingImg }),
    ).rejects.toThrow(/outside allowed/i);
    const ownImported = await storageBoard.store.addImageNodeFromPath({ filePath: ownImg });
    expect(ownImported.type).toBe("image");

    // Materializing to wsDir updates allowedImportRoots to [canonicalWsPath]
    mgr.materializeBoardToFile(storageBoard.id, {
      workspaceId: "ws-p106",
      workspacePath: wsDir,
      autoExclude: false,
    });
    const imported = await storageBoard.store.addImageNodeFromPath({ filePath: wsImg });
    expect(imported.type).toBe("image");
    await expect(
      storageBoard.store.addImageNodeFromPath({ filePath: outsideImg }),
    ).rejects.toThrow(/outside allowed/i);

    // P2-10: drainAllCaches disposes every loaded store and snapshotCache cleanly
    await mgr.drainAllCaches(1000);
    expect(storageBoard.store.isDisposed()).toBe(true);
    expect(storageBoard.snapshotCache.isDisposed()).toBe(true);
  });

  it("R4 P1-02: pathless duplicate-ID copy WITH shared node ID and equal currentVersion/baseVersion isolates into detached_conflict without touching File 1", () => {
    const root = makeTempDir("dc-boards-r4-p102-");
    const wsDir = makeTempDir("dc-ws-r4-p102-");
    const mgr = new BoardManager({ rootDir: root });

    const ensured = mgr.ensureWorkspaceBoard({
      workspaceId: "ws-r4-p102",
      workspacePath: wsDir,
      relativePath: ".orca/file1.canvas.json",
      autoExclude: false,
    });
    const sharedNode = ensured.board.store.addNoteNode({
      title: "Shared Node Original",
      content: "File 1 original body",
      x: 10,
      y: 10,
    });
    const file1Doc = ensured.board.store.getCanvas();
    const file1DiskBefore = fs.readFileSync(ensured.absolutePath, "utf-8");

    // Copied file keeps the EXACT same embedded board ID, currentVersion, AND shares sharedNode.id,
    // while differing in content (passing baseVersion === live.currentVersion just like a real Custom Editor frame!).
    const copiedDoc = structuredClone(file1Doc);
    copiedDoc.name = "Copied File 2";
    const copiedNote = copiedDoc.nodes.find((n) => n.id === sharedNode.id);
    if (copiedNote && copiedNote.type === "note") {
      copiedNote.content = "Edited in File 2 copy";
    }

    const result = mgr.attachEditorDocument({
      boardId: file1Doc.id,
      document: copiedDoc,
      baseVersion: file1Doc.currentVersion,
      workspaceId: "ws-r4-p102",
      workspacePath: wsDir,
      clientId: "frame-copy-with-shared-node",
    });

    expect(result.status).toBe("detached_conflict");
    expect(result.attachStatus).toBe("detached_conflict");
    expect(result.fileBacked).toBe(false);
    expect(result.board.id).toMatch(/^detached_/);
    expect(result.board.record.filePath).toBeNull();
    expect(result.board.store.getCanvas().name).toBe("Copied File 2");

    // File 1 in memory and on disk MUST remain completely untouched
    expect(ensured.board.store.getCanvas().name).toBe(file1Doc.name);
    const liveNote = ensured.board.store.getNode(sharedNode.id);
    expect(liveNote?.type === "note" ? liveNote.content : null).toBe("File 1 original body");
    expect(fs.readFileSync(ensured.absolutePath, "utf-8")).toBe(file1DiskBefore);
  });

  it("R4 P1-05: soft-unlinked board ID is reserved against hijack by other files, original file reclaims it, and purgeData purges unlinked tombstone + data dir", async () => {
    const root = makeTempDir("dc-boards-r4-p105-");
    const wsDir = makeTempDir("dc-ws-r4-p105-");
    const mgr = new BoardManager({ rootDir: root });

    const ensured = mgr.ensureWorkspaceBoard({
      workspaceId: "ws-r4-p105",
      workspacePath: wsDir,
      relativePath: ".orca/original.canvas.json",
      autoExclude: false,
    });
    const origId = ensured.board.id;
    const origPath = ensured.absolutePath;
    const origDataDir = path.join(root, "boards", origId);
    ensured.board.store.addNoteNode({ title: "Original Retained Note", content: "Keep private", x: 0, y: 0 });
    const origDocOnDisk = JSON.parse(fs.readFileSync(origPath, "utf-8")) as Record<string, unknown>;

    // Soft unlink (purgeData: false) -> reserves origId in dismissedBoards while keeping boards/<origId>
    const softDel = mgr.deleteBoard(origId);
    expect(softDel.deleted).toBe(true);
    expect(fs.existsSync(origDataDir)).toBe(true);

    // Create a DIFFERENT physical file carrying the SAME embedded origId
    const impostorPath = path.join(wsDir, ".orca", "impostor.canvas.json");
    fs.writeFileSync(
      impostorPath,
      JSON.stringify({
        id: origId,
        name: "Impostor Board",
        nodes: [],
        groups: [],
        threads: [],
      }),
      "utf-8",
    );

    // Discovery of impostor MUST NOT hijack origId or read Original Retained Note!
    mgr.discoverWorkspaceBoards("ws-r4-p105", wsDir);
    const impostorSummary = mgr.listBoards("ws-r4-p105").find((b) => b.filePath === fs.realpathSync(impostorPath));
    expect(impostorSummary).toBeDefined();
    expect(impostorSummary!.id).not.toBe(origId);
    expect(mgr.resolveBoard(impostorSummary!.id).store.getCanvas().nodes).toHaveLength(0);

    // Explicit attach of a third file with origId MUST ALSO mint a distinct ID
    const impostor2Path = path.join(wsDir, ".orca", "impostor2.canvas.json");
    fs.writeFileSync(
      impostor2Path,
      JSON.stringify({ id: origId, name: "Impostor 2", nodes: [], groups: [], threads: [] }),
      "utf-8",
    );
    const impostor2Attach = mgr.attachEditorDocument({
      boardId: origId,
      document: { id: origId, name: "Impostor 2", nodes: [], groups: [], threads: [] },
      workspaceId: "ws-r4-p105",
      workspacePath: wsDir,
      filePath: impostor2Path,
    });
    expect(impostor2Attach.board.id).not.toBe(origId);

    // Original file reattaches and reclaims origId with its intact retained store!
    const reclaimed = mgr.attachEditorDocument({
      document: origDocOnDisk,
      workspaceId: "ws-r4-p105",
      workspacePath: wsDir,
      filePath: origPath,
    });
    expect(reclaimed.board.id).toBe(origId);
    expect(reclaimed.board.store.getCanvas().nodes.map((n) => n.title)).toEqual(["Original Retained Note"]);

    // Now soft-unlink again, restart manager, and explicitly purge the UNLINKED tombstone by origId!
    expect(mgr.deleteBoard(origId).deleted).toBe(true);
    expect(fs.existsSync(origDataDir)).toBe(true);

    const mgrAfterRestart = new BoardManager({ rootDir: root });
    const purgedAfterUnlink = mgrAfterRestart.deleteBoard(origId, { purgeData: true });
    expect(purgedAfterUnlink.deleted).toBe(true);
    expect(fs.existsSync(origDataDir)).toBe(false);

    // Purging a second time returns deleted: false
    expect(mgrAfterRestart.deleteBoard(origId, { purgeData: true }).deleted).toBe(false);
  });

  it("R4 P1-05: detached conflict board stores assets under standard boards/<detachedId> layout so reopening after restart preserves asset reads", async () => {
    const root = makeTempDir("dc-boards-r4-detached-");
    const wsDir = makeTempDir("dc-ws-r4-detached-");
    const mgr = new BoardManager({ rootDir: root });

    const ensured = mgr.ensureWorkspaceBoard({
      workspaceId: "ws-r4-det",
      workspacePath: wsDir,
      relativePath: ".orca/file1.canvas.json",
      autoExclude: false,
    });
    ensured.board.store.addNoteNode({ title: "File 1 Note", content: "Original", x: 0, y: 0 });
    const file1Doc = ensured.board.store.getCanvas();

    // Pathless conflicting attach creates a detached board under boards/<detachedId>
    const detachedRes = mgr.attachEditorDocument({
      boardId: file1Doc.id,
      document: { id: file1Doc.id, name: "Detached Copy", currentVersion: file1Doc.currentVersion, nodes: [], groups: [], threads: [] },
      workspaceId: "ws-r4-det",
      workspacePath: wsDir,
      clientId: "frame-detached-media",
    });
    expect(detachedRes.attachStatus).toBe("detached_conflict");
    const detachedId = detachedRes.board.id;
    expect(fs.existsSync(path.join(root, "boards", detachedId))).toBe(true);
    expect(fs.existsSync(path.join(root, "detached", detachedId))).toBe(false);

    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const imgNode = await detachedRes.board.store.addImageNodeFromBuffer({
      buffer: tinyPng,
      filename: "detached-pic.png",
      mimeType: "image/png",
      title: "Detached Image",
    });

    // Simulate Orca's native session saving the detached document to File 2 on disk
    const savedDoc = detachedRes.board.store.getCanvas();
    const file2Path = path.join(wsDir, ".orca", "file2-saved.canvas.json");
    fs.writeFileSync(file2Path, JSON.stringify(savedDoc, null, 2) + "\n", "utf-8");

    // Restart BoardManager and reopen File 2 -> asset bytes remain 100% readable!
    const mgrRestart = new BoardManager({ rootDir: root });
    const reopened = mgrRestart.attachEditorDocument({
      document: savedDoc,
      workspaceId: "ws-r4-det",
      workspacePath: wsDir,
      filePath: file2Path,
    });
    expect(reopened.board.id).toBe(detachedId);
    const assetName = path.basename(imgNode.assetUrl);
    const readBack = reopened.board.store.readContainedAssetBuffer(assetName);
    expect(readBack.buffer.equals(tinyPng)).toBe(true);
  });

  it("R4 P1-03: persists lastKnownFileHash across restart to detect deleted backing files AND reconciles explicit externalMerge cleanly", () => {
    const root = makeTempDir("dc-boards-r4-p103-");
    const wsDir = makeTempDir("dc-ws-r4-p103-");
    const mgr1 = new BoardManager({ rootDir: root });

    const ensured = mgr1.ensureWorkspaceBoard({
      workspaceId: "ws-r4-p103",
      workspacePath: wsDir,
      relativePath: ".orca/design.canvas.json",
      autoExclude: false,
    });
    const boardId = ensured.board.id;
    const filePath = ensured.absolutePath;
    ensured.board.store.addNoteNode({ title: "Live V2", content: "v2", x: 0, y: 0 });
    const liveBeforeExternal = ensured.board.store.getCanvas();

    // 1. External edit on disk + explicit 3-way externalMerge reconciles hash instead of wedging on stale_rejected
    const externalDiskDoc = { ...liveBeforeExternal, name: "External Disk Rename" };
    fs.writeFileSync(filePath, JSON.stringify(externalDiskDoc, null, 2) + "\n", "utf-8");

    const mergedDoc = {
      ...externalDiskDoc,
      nodes: [
        ...externalDiskDoc.nodes,
        {
          id: "merged-local-node",
          type: "note" as const,
          title: "Preserved Local Edit",
          description: "",
          content: "3-way merged",
          color: "emerald" as const,
          x: 200,
          y: 0,
          width: 240,
          height: 160,
          zIndex: 2,
          createdBy: "human" as const,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ],
    };
    const mergeRes = mgr1.attachEditorDocument({
      boardId,
      document: mergedDoc,
      baseVersion: liveBeforeExternal.currentVersion,
      workspaceId: "ws-r4-p103",
      workspacePath: wsDir,
      filePath,
      externalMerge: true,
    });
    expect(mergeRes.status).toBe("hydrated");
    expect(mgr1.getFileWriteError(boardId)).toBeNull();
    const diskAfterMerge = JSON.parse(fs.readFileSync(filePath, "utf-8")) as {
      name: string;
      nodes: Array<{ title: string }>;
    };
    expect(diskAfterMerge.name).toBe("External Disk Rename");
    expect(diskAfterMerge.nodes.map((n) => n.title)).toContain("Preserved Local Edit");
    // Subsequent pre-flight check passes cleanly because lastKnownFileHash was reconciled!
    expect(() => mgr1.assertBackingFileClean(boardId)).not.toThrow();

    // 2. Delete backing file on disk, restart BoardManager -> persisted lastKnownFileHash catches deletion!
    fs.rmSync(filePath, { force: true });
    const mgrAfterRestart = new BoardManager({ rootDir: root });
    const reloaded = mgrAfterRestart.resolveBoard(boardId);
    expect(reloaded.lastKnownFileHash).not.toBeNull();
    expect(() => mgrAfterRestart.assertBackingFileClean(boardId)).toThrow(/moved or deleted on disk/i);
    reloaded.store.addNoteNode({ title: "Should Not Recreate After Restart", content: "", x: 0, y: 0 });
    expect(fs.existsSync(filePath)).toBe(false);
    expect(mgrAfterRestart.getFileWriteError(boardId)).toMatch(/moved or deleted on disk/i);
  });
});
