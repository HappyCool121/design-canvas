import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BoardManager } from "./board-manager.js";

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
});
