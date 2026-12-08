import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import sharp from "sharp";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { CanvasStore } from "./store.js";
import { BoardManager } from "./board-manager.js";
import { createCanvasApp, isLoopbackOrigin } from "./app.js";
import { HUMAN_ACTOR, SandboxError, type ActorContext } from "./sandbox.js";
import type { ServerWsMessage } from "../shared/types.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-sandbox-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Focus-Session Sandboxing & Exclusive Write-Locks", () => {
  it("enforces write-scoped and isolated sandboxes, allowCreate auto-join, and hard-bound anti-escalation", () => {
    const store = new CanvasStore(makeTempDir());
    const sharedRef = store.addNoteNode({ title: "Design Tokens", content: "Indigo 600" });
    const heroCard = store.addNoteNode({ title: "Hero Spec", content: "v1" });
    const pricingCard = store.addNoteNode({ title: "Pricing Spec", content: "v1" });

    const heroGroup = store.addGroup({
      title: "Hero Section",
      nodeIds: [heroCard.id],
    });

    const heroSession = store.createFocusSession({
      name: "Hero Redesign",
      groupIds: [heroGroup.id],
      restrictionMode: "write-scoped",
      allowCreate: true,
      exclusiveWriteLock: true,
      assignedAgent: "agent-hero",
    });

    const pricingSession = store.createFocusSession({
      name: "Pricing Work",
      nodeIds: [pricingCard.id, sharedRef.id],
      restrictionMode: "isolated",
      allowCreate: false,
      exclusiveWriteLock: false,
      assignedAgent: "agent-pricing",
    });

    const heroActor: ActorContext = {
      role: "agent",
      agentName: "agent-hero",
      boundFocusSession: heroSession.name,
      isHardBound: true,
    };
    const pricingActor: ActorContext = {
      role: "agent",
      agentName: "agent-pricing",
      boundFocusSession: pricingSession.name,
      isHardBound: true,
    };
    const unscopedAgent: ActorContext = {
      role: "agent",
      agentName: "agent-unscoped",
      isHardBound: false,
    };

    // 1. Write-scoped agent can READ external items (design tokens & pricing)
    expect(store.getCanvas(heroActor).nodes.map((n) => n.id)).toContain(pricingCard.id);
    expect(store.getNode(sharedRef.id, heroActor)?.title).toBe("Design Tokens");

    // 2. Write-scoped agent can EDIT items inside its group, but NOT outside
    const updatedHero = store.updateNode(heroCard.id, { content: "v2 by hero agent" }, heroActor);
    expect(updatedHero?.type === "note" && updatedHero.content).toBe("v2 by hero agent");

    expect(() => store.updateNode(pricingCard.id, { content: "hijack" }, heroActor)).toThrowError(
      SandboxError,
    );

    // 3. Write-scoped agent with allowCreate=true can create a new node, which auto-joins its focus session
    const createdByHero = store.addNoteNode({ title: "Hero Variant", content: "Alt" }, heroActor);
    expect(store.getFocusSession(heroSession.id)?.nodeIds).toContain(createdByHero.id);

    // 4. Isolated agent can ONLY see items in its own focus session
    const pricingCanvas = store.getCanvas(pricingActor);
    expect(pricingCanvas.nodes.map((n) => n.id).sort()).toEqual([pricingCard.id, sharedRef.id].sort());
    expect(pricingCanvas.groups).toHaveLength(0);
    expect(pricingCanvas.focusSessions.map((s) => s.id)).toEqual([pricingSession.id]);
    expect(() => store.getNode(heroCard.id, pricingActor)).toThrowError(SandboxError);

    // 5. Isolated agent with allowCreate=false cannot create new items
    expect(() => store.addNoteNode({ title: "Forbidden Note" }, pricingActor)).toThrowError(
      /allowCreate is disabled/i,
    );

    // 6. Exclusive write-lock on Hero Redesign blocks unscoped agents AND other sessions
    expect(() => store.updateNode(heroCard.id, { content: "unscoped edit" }, unscopedAgent)).toThrowError(
      /exclusively write-locked/i,
    );

    // 7. Human admin can ALWAYS edit exclusively locked items
    const humanEdit = store.updateNode(heroCard.id, { content: "human override" }, HUMAN_ACTOR);
    expect(humanEdit?.type === "note" && humanEdit.content).toBe("human override");

    // 8. Overlapping exclusive write-locks on the same item are rejected (409)
    expect(() =>
      store.createFocusSession({
        name: "Conflicting Lock",
        nodeIds: [heroCard.id],
        exclusiveWriteLock: true,
      }),
    ).toThrowError(/Exclusive write-lock conflict/i);

    // Overlapping NON-exclusive session (shared reference) IS allowed!
    const readerSession = store.createFocusSession({
      name: "QA Review",
      nodeIds: [heroCard.id],
      restrictionMode: "write-scoped",
      exclusiveWriteLock: false,
    });
    expect(readerSession.nodeIds).toContain(heroCard.id);
    const qaActor: ActorContext = {
      role: "agent",
      agentName: "agent-qa",
      boundFocusSession: readerSession.id,
      isHardBound: true,
    };
    // QA can read heroCard, but cannot edit it because Hero Redesign holds exclusive write-lock
    expect(store.getNode(heroCard.id, qaActor)?.id).toBe(heroCard.id);
    expect(() => store.updateNode(heroCard.id, { title: "QA hijack" }, qaActor)).toThrowError(
      /exclusively write-locked/i,
    );

    // 9. Hard-bound agent cannot escape its sandbox via tool args or session mutation
    const escapeActor: ActorContext = {
      ...heroActor,
      requestedFocusSession: pricingSession.name,
    };
    expect(() => store.getCanvas(escapeActor)).toThrowError(/cannot switch to/i);

    expect(() =>
      store.updateFocusSession(heroSession.id, { restrictionMode: "unrestricted" }, heroActor),
    ).toThrowError(/cannot modify restriction settings/i);

    expect(() =>
      store.updateFocusSession(heroSession.id, { nodeIds: [heroCard.id, pricingCard.id] }, heroActor),
    ).toThrowError(/cannot add external node/i);

    expect(() => store.deleteFocusSession(heroSession.id, heroActor)).toThrowError(SandboxError);

    // 10. Non-existent bound session fails closed
    const missingBoundActor: ActorContext = {
      role: "agent",
      agentName: "ghost",
      boundFocusSession: "does-not-exist",
      isHardBound: true,
    };
    expect(() => store.getCanvas(missingBoundActor)).toThrowError(/fail-closed/i);
  });

  it("scopes agent version reverts to their focus session while blocking full-board rollback", () => {
    const store = new CanvasStore(makeTempDir());
    const nHero = store.addNoteNode({ title: "Hero", content: "initial" });
    const nOther = store.addNoteNode({ title: "Other", content: "initial" });

    const heroSession = store.createFocusSession({
      name: "Hero",
      nodeIds: [nHero.id],
      restrictionMode: "write-scoped",
      allowCreate: true,
    });

    const heroActor: ActorContext = {
      role: "agent",
      agentName: "agent-hero",
      boundFocusSession: heroSession.id,
      isHardBound: true,
    };

    // Hero agent edits Hero note
    store.updateNode(nHero.id, { content: "agent mistake" }, heroActor);
    const mistakeVersion = store.getCanvas().currentVersion;

    // Human edits Other note
    store.updateNode(nOther.id, { content: "human good edit" }, HUMAN_ACTOR);
    const otherEditVersion = store.getCanvas().currentVersion;

    // Sandboxed agent CANNOT perform full-board restore
    expect(() =>
      store.revertVersion(mistakeVersion - 1, { mode: "full" }, heroActor),
    ).toThrowError(/Full-board revert is blocked/i);

    // Sandboxed agent CANNOT surgically revert Other note outside its session
    expect(() =>
      store.revertVersion(
        otherEditVersion,
        { mode: "surgical", entityKind: "node", entityId: nOther.id },
        heroActor,
      ),
    ).toThrowError(/outside focus session/i);

    // Sandboxed agent CAN surgically undo its own edit on Hero note without touching Other!
    const reverted = store.revertVersion(mistakeVersion, { mode: "surgical" }, heroActor);
    expect(reverted.version.revertScope).toBe("surgical");
    expect(store.getNode(nHero.id)?.type === "note" && (store.getNode(nHero.id) as { content: string }).content).toBe(
      "initial",
    );
    expect(
      store.getNode(nOther.id)?.type === "note" && (store.getNode(nOther.id) as { content: string }).content,
    ).toBe("human good edit");

    // Sandboxed agent CAN delete its own node and surgically restore it (auto-rejoining session)
    store.deleteNode(nHero.id, heroActor);
    const deleteVer = store.getCanvas().currentVersion;
    expect(store.getNode(nHero.id)).toBeUndefined();

    store.revertVersion(deleteVer, { mode: "surgical" }, heroActor);
    expect(store.getNode(nHero.id)?.title).toBe("Hero");
    expect(store.getFocusSession(heroSession.id)?.nodeIds).toContain(nHero.id);
  });

  it("P1-02 / P2-07: rejects cross-session focusSessionId spoofing on canvas-point thread creation", () => {
    const store = new CanvasStore(makeTempDir());
    const s1 = store.createFocusSession({ name: "Session One", restrictionMode: "write-scoped", allowCreate: true });
    const s2 = store.createFocusSession({ name: "Session Two", restrictionMode: "isolated", allowCreate: true });

    const s1Actor: ActorContext = {
      role: "agent",
      agentName: "agent-one",
      boundFocusSession: s1.id,
      isHardBound: true,
    };

    // Trying to pin a canvas-point thread into Session Two while bound to Session One -> 403 SANDBOX_WRITE_DENIED
    expect(() =>
      store.createThread(
        {
          anchor: { kind: "canvas-point", x: 100, y: 100 },
          body: "Cross-session injection",
          focusSessionId: s2.id,
        },
        s1Actor,
      ),
    ).toThrowError(SandboxError);

    // Pinning into own authorized Session One succeeds and normalizes focusSessionId
    const okThread = store.createThread(
      {
        anchor: { kind: "canvas-point", x: 100, y: 100 },
        body: "In-scope pin",
        focusSessionId: s1.name,
      },
      s1Actor,
    );
    expect(okThread.focusSessionId).toBe(s1.id);
  });

  it("P1-01 / P1-02 / P2-01 / P2-03 / P2-16: isolates previews, hardens REST & WS boundaries, routes canonical boards, and scopes assets", async () => {
    expect(isLoopbackOrigin("null")).toBe(false);

    const rootDir = makeTempDir();
    const boardManager = new BoardManager({ rootDir });
    const boardA = boardManager.createBoard({ name: "Alpha Board", setActive: true });
    const boardB = boardManager.createBoard({ name: "Beta Board", setActive: false });

    const heroNote = boardA.store.addNoteNode({ title: "Hero Secret", content: "Top secret hero" });
    const isoNote = boardA.store.addNoteNode({ title: "Isolated Note", content: "Visible to isolated" });
    const previewNode = boardA.store.addWebPreviewNode({
      title: "Inline Prototype",
      source: { kind: "html", html: "<h1>Sandboxed Prototype</h1>" },
    });

    boardA.store.createFocusSession({
      name: "Locked Hero",
      nodeIds: [heroNote.id],
      restrictionMode: "write-scoped",
      exclusiveWriteLock: true,
    });
    const isoSession = boardA.store.createFocusSession({
      name: "Iso Scope",
      nodeIds: [isoNote.id],
      restrictionMode: "isolated",
      allowCreate: true,
    });

    // Add a valid PNG asset to boardA only
    const pngBuf = await sharp({
      create: { width: 16, height: 16, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const imgA = await boardA.store.addImageNodeFromBuffer({
      buffer: pngBuf,
      filename: "alpha.png",
      mimeType: "image/png",
    });
    // Also place a non-media file inside boardA assetsDir to verify attachment + sandbox headers
    fs.writeFileSync(path.join(boardA.store.assetsDir, "legacy.html"), "<script>alert(1)</script>");

    const appInstance = createCanvasApp({
      boardManager,
      serveStaticDist: false,
      orcaBridge: {
        getContext: async () => ({
          inOrca: true,
          workspace: null,
          activeBoardId: boardManager.getActiveBoardId(),
          boards: boardManager.listBoards(),
          agents: [],
          themeScheme: "light",
          themeMode: "orca",
          defaultOpenMode: "embedded-browser",
          defaultAgent: "claude",
          serverPort: 0,
          mcpUrl: "",
          browserUseAvailable: false,
        }),
        getTheme: () => ({ colorScheme: "light", themeMode: "orca" }),
        launchAgent: async () => ({ terminalId: "t1" }),
        sendToAgent: async () => ({ accepted: true }),
        focusTerminal: async () => ({ focused: true }),
        openBoardInEditor: async () => ({ opened: false }),
        openBoardInBrowser: async () => ({ opened: false, url: "" }),
      },
    });
    await new Promise<void>((resolve) => appInstance.httpServer.listen(0, "127.0.0.1", () => resolve()));
    const { port } = appInstance.httpServer.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const bridgeToken = appInstance.bridgeToken!;

    // Also spin up a standalone single-store app to verify P2-01 single-store rejections
    const singleDir = makeTempDir();
    const singleApp = createCanvasApp({ dataDir: singleDir, serveStaticDist: false });
    await new Promise<void>((resolve) => singleApp.httpServer.listen(0, "127.0.0.1", () => resolve()));
    const singlePort = (singleApp.httpServer.address() as AddressInfo).port;
    const singleUrl = `http://127.0.0.1:${singlePort}`;

    try {
      // P1-01: /previews/:id sets sandbox allow-scripts (NO allow-same-origin) + nosniff
      const previewRes = await fetch(`${baseUrl}/previews/${previewNode.id}`);
      expect(previewRes.status).toBe(200);
      const previewCsp = previewRes.headers.get("content-security-policy") || "";
      expect(previewCsp).toContain("sandbox allow-scripts");
      expect(previewCsp).not.toContain("allow-same-origin");
      expect(previewRes.headers.get("x-content-type-options")).toBe("nosniff");

      // P1-01: Origin: null rejected with 403
      const nullOriginRes = await fetch(`${baseUrl}/api/canvas`, { headers: { Origin: "null" } });
      expect(nullOriginRes.status).toBe(403);

      // P1-02: REST focus/agent params ALWAYS force agent role (cannot combine with X-Canvas-Actor: human or bridge token)
      const spoofedHumanFocus = await fetch(
        `${baseUrl}/api/nodes/${heroNote.id}?focus=${encodeURIComponent(isoSession.name)}`,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            "X-Canvas-Actor": "human",
            "X-Orca-Bridge-Token": bridgeToken,
          },
          body: JSON.stringify({ content: "Bypass attempt" }),
        },
      );
      expect(spoofedHumanFocus.status).toBe(409);

      // P1-02: With Orca bridge token active, unauthenticated external REST cannot bypass exclusive lock as human
      const unauthBypass = await fetch(`${baseUrl}/api/nodes/${heroNote.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Unauthenticated bypass" }),
      });
      expect(unauthBypass.status).toBe(409);

      // Authenticated human with valid X-Orca-Bridge-Token CAN edit exclusively locked node
      const authHumanEdit = await fetch(`${baseUrl}/api/nodes/${heroNote.id}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "X-Orca-Bridge-Token": bridgeToken,
        },
        body: JSON.stringify({ content: "Authorized human edit" }),
      });
      expect(authHumanEdit.status).toBe(200);

      // P2-01: Unknown explicit ?board= returns 404 without creating a phantom board
      const boardsBefore = boardManager.listBoards().length;
      expect((await fetch(`${baseUrl}/api/canvas?board=does-not-exist`)).status).toBe(404);
      expect((await fetch(`${baseUrl}/api/health?board=does-not-exist`)).status).toBe(404);
      expect((await fetch(`${baseUrl}/previews/${previewNode.id}?board=does-not-exist`)).status).toBe(404);
      expect((await fetch(`${baseUrl}/api/boards/does-not-exist/activate`, { method: "POST" })).status).toBe(404);
      expect(boardManager.listBoards().length).toBe(boardsBefore);

      // P2-01: Single-store standalone mode rejects POST /api/boards and POST /api/boards/:id/activate with 400
      const singleCreate = await fetch(`${singleUrl}/api/boards`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Should Fail" }),
      });
      expect(singleCreate.status).toBe(400);
      const singleActivate = await fetch(`${singleUrl}/api/boards/default/activate`, { method: "POST" });
      expect(singleActivate.status).toBe(400);

      // P2-16: Scoped asset ownership — requesting boardA's asset with ?board=boardB returns 404 (no cross-board leak)
      const crossBoardAsset = await fetch(`${baseUrl}${imgA.assetUrl}?board=${encodeURIComponent(boardB.id)}`);
      expect(crossBoardAsset.status).toBe(404);
      const ownBoardAsset = await fetch(`${baseUrl}${imgA.assetUrl}?board=${encodeURIComponent(boardA.id)}`);
      expect(ownBoardAsset.status).toBe(200);
      expect(ownBoardAsset.headers.get("x-content-type-options")).toBe("nosniff");

      // P1-03: Unknown non-media asset in assetsDir gets sandbox CSP + Content-Disposition: attachment + nosniff
      const legacyHtmlRes = await fetch(`${baseUrl}/assets/legacy.html?board=${encodeURIComponent(boardA.id)}`);
      expect(legacyHtmlRes.status).toBe(200);
      expect(legacyHtmlRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(legacyHtmlRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
      expect(legacyHtmlRes.headers.get("content-disposition")).toContain("attachment");

      // P2-16 (WS): Reject Origin: null and non-loopback Host on WebSocket upgrade
      await expect(
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin: "null" });
          ws.once("open", () => { ws.close(); resolve(); });
          ws.once("error", reject);
        }),
      ).rejects.toThrow();
      await expect(
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Host: "evil.example:4310" } });
          ws.once("open", () => { ws.close(); resolve(); });
          ws.once("error", reject);
        }),
      ).rejects.toThrow();

      // P2-03: Unknown explicit ?board= on WS closes with 4004
      const closeCode = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?board=nonexistent-board`);
        ws.once("close", (code) => resolve(code));
        ws.once("error", reject);
      });
      expect(closeCode).toBe(4004);

      // P1-02 (WS): Isolated focus-scoped WS receives ONLY isolated items on initial sync AND broadcasts
      const isoWsMsgs: ServerWsMessage[] = [];
      const isoWs = new WebSocket(
        `ws://127.0.0.1:${port}/ws?board=${encodeURIComponent(boardA.id)}&focus=${encodeURIComponent(isoSession.name)}`,
      );
      await new Promise<void>((resolve, reject) => {
        isoWs.once("message", (raw) => {
          isoWsMsgs.push(JSON.parse(String(raw)) as ServerWsMessage);
          resolve();
        });
        isoWs.once("error", reject);
      });
      isoWs.on("message", (raw) => {
        isoWsMsgs.push(JSON.parse(String(raw)) as ServerWsMessage);
      });
      try {
        const firstIso = isoWsMsgs[0];
        expect(firstIso.type).toBe("canvas:sync");
        if (firstIso.type === "canvas:sync") {
          expect(firstIso.document.nodes.map((n) => n.id)).toEqual([isoNote.id]);
          expect(firstIso.document.nodes.some((n) => n.id === heroNote.id)).toBe(false);
        }

        // Mutate a hidden node outside isoSession -> broadcast to isoWs MUST NOT leak hidden node!
        boardA.store.addNoteNode({ title: "Hidden After Connect", content: "Secret" });
        await new Promise((r) => setTimeout(r, 60));
        const syncMsgs = isoWsMsgs.filter((m) => m.type === "canvas:sync");
        expect(syncMsgs.length).toBeGreaterThanOrEqual(2);
        const latestIso = syncMsgs[syncMsgs.length - 1];
        if (latestIso.type === "canvas:sync") {
          expect(latestIso.document.nodes.map((n) => n.id)).toEqual([isoNote.id]);
        }
      } finally {
        isoWs.close();
      }

      // P2-03: WS alias (?board=Alpha Board) tags canonical ID and receives live updates;
      // follow-active WS (no ?board=) atomically resnapshots when active board switches to Beta Board!
      const aliasMsgs: ServerWsMessage[] = [];
      const aliasWs = new WebSocket(`ws://127.0.0.1:${port}/ws?board=${encodeURIComponent("Alpha Board")}`);
      await new Promise<void>((resolve, reject) => {
        aliasWs.once("message", (raw) => {
          aliasMsgs.push(JSON.parse(String(raw)) as ServerWsMessage);
          resolve();
        });
        aliasWs.once("error", reject);
      });
      aliasWs.on("message", (raw) => {
        aliasMsgs.push(JSON.parse(String(raw)) as ServerWsMessage);
      });

      const followMsgs: ServerWsMessage[] = [];
      const followWs = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      await new Promise<void>((resolve, reject) => {
        followWs.once("message", (raw) => {
          followMsgs.push(JSON.parse(String(raw)) as ServerWsMessage);
          resolve();
        });
        followWs.once("error", reject);
      });
      followWs.on("message", (raw) => {
        followMsgs.push(JSON.parse(String(raw)) as ServerWsMessage);
      });

      try {
        const createdOnAlpha = boardA.store.addNoteNode({ title: "Live Alias Update", content: "Ping" });
        await new Promise((r) => setTimeout(r, 60));
        const aliasSyncs = aliasMsgs.filter((m) => m.type === "canvas:sync");
        const lastAliasSync = aliasSyncs[aliasSyncs.length - 1];
        expect(lastAliasSync?.type).toBe("canvas:sync");
        if (lastAliasSync?.type === "canvas:sync") {
          expect(lastAliasSync.boardId).toBe(boardA.id);
          expect(lastAliasSync.document.nodes.some((n) => n.id === createdOnAlpha.id)).toBe(true);
        }

        // Switch active workspace board to Beta Board -> followWs receives atomic resnapshot of Beta Board!
        boardManager.setActiveBoard(boardB.id);
        await new Promise((r) => setTimeout(r, 60));
        const followSyncs = followMsgs.filter((m) => m.type === "canvas:sync");
        const lastFollowSync = followSyncs[followSyncs.length - 1];
        expect(lastFollowSync?.type).toBe("canvas:sync");
        if (lastFollowSync?.type === "canvas:sync") {
          expect(lastFollowSync.boardId).toBe(boardB.id);
          expect(lastFollowSync.document.name).toBe("Beta Board");
        }
      } finally {
        aliasWs.close();
        followWs.close();
      }
    } finally {
      await appInstance.close();
      await singleApp.close();
    }
  }, 20_000);
});
