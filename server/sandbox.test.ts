import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import sharp from "sharp";
import WebSocket from "ws";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CanvasStore } from "./store.js";
import { BoardManager } from "./board-manager.js";
import { createCanvasApp, isAllowedBrowserOrigin, isLoopbackOrigin } from "./app.js";
import {
  HUMAN_ACTOR,
  SandboxError,
  actorFromCapabilityClaims,
  createCapabilitySecret,
  issueCapabilityToken,
  issueOrcaSessionCookie,
  verifyCapabilityToken,
  verifyOrcaSessionCookie,
  type ActorContext,
} from "./sandbox.js";
import type { ServerWsMessage } from "../shared/types.js";

const tempDirs: string[] = [];
let savedDesignCanvasBoard: string | undefined;
let savedDesignCanvasUrl: string | undefined;

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-sandbox-test-"));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  savedDesignCanvasBoard = process.env.DESIGN_CANVAS_BOARD;
  savedDesignCanvasUrl = process.env.DESIGN_CANVAS_URL;
  delete process.env.DESIGN_CANVAS_BOARD;
  delete process.env.DESIGN_CANVAS_URL;
});

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (savedDesignCanvasBoard === undefined) delete process.env.DESIGN_CANVAS_BOARD;
  else process.env.DESIGN_CANVAS_BOARD = savedDesignCanvasBoard;
  if (savedDesignCanvasUrl === undefined) delete process.env.DESIGN_CANVAS_URL;
  else process.env.DESIGN_CANVAS_URL = savedDesignCanvasUrl;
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
      const humanHeaders = { "X-Orca-Bridge-Token": bridgeToken };

      // P1-01: Unauthenticated Orca-mode /previews/:id and /api/* return 401
      expect((await fetch(`${baseUrl}/previews/${previewNode.id}`)).status).toBe(401);
      expect((await fetch(`${baseUrl}/api/canvas`)).status).toBe(401);
      expect((await fetch(`${baseUrl}${imgA.assetUrl}`)).status).toBe(401);
      expect((await fetch(`${baseUrl}/api/health`)).status).toBe(200);

      // P1-01: Authenticated /previews/:id sets sandbox allow-scripts (NO allow-same-origin) + nosniff
      const previewRes = await fetch(`${baseUrl}/previews/${previewNode.id}`, { headers: humanHeaders });
      expect(previewRes.status).toBe(200);
      const previewCsp = previewRes.headers.get("content-security-policy") || "";
      expect(previewCsp).toContain("sandbox allow-scripts");
      expect(previewCsp).not.toContain("allow-same-origin");
      expect(previewRes.headers.get("x-content-type-options")).toBe("nosniff");

      // P1-01: Origin: null rejected with 403
      const nullOriginRes = await fetch(`${baseUrl}/api/canvas`, {
        headers: { ...humanHeaders, Origin: "null" },
      });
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

      // P1-01 / P1-02: With Orca bridge token active, unauthenticated external REST returns 401;
      // an authenticated agent capability still cannot bypass exclusive lock (409)
      const unauthBypass = await fetch(`${baseUrl}/api/nodes/${heroNote.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "Unauthenticated bypass" }),
      });
      expect(unauthBypass.status).toBe(401);

      const agentCapOnBoardA = appInstance.issueScopedCapability({
        role: "agent",
        boardId: boardA.id,
        agentName: "unscoped-agent",
      });
      const agentLockBypass = await fetch(`${baseUrl}/api/nodes/${heroNote.id}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "X-Canvas-Capability": agentCapOnBoardA,
        },
        body: JSON.stringify({ content: "Agent lock bypass" }),
      });
      expect(agentLockBypass.status).toBe(409);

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
      expect((await fetch(`${baseUrl}/api/canvas?board=does-not-exist`, { headers: humanHeaders })).status).toBe(404);
      expect((await fetch(`${baseUrl}/api/health?board=does-not-exist`)).status).toBe(404);
      expect(
        (await fetch(`${baseUrl}/previews/${previewNode.id}?board=does-not-exist`, { headers: humanHeaders })).status,
      ).toBe(404);
      expect(
        (
          await fetch(`${baseUrl}/api/boards/does-not-exist/activate`, {
            method: "POST",
            headers: { "X-Orca-Bridge-Token": bridgeToken },
          })
        ).status,
      ).toBe(404);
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
      const crossBoardAsset = await fetch(`${baseUrl}${imgA.assetUrl}?board=${encodeURIComponent(boardB.id)}`, {
        headers: humanHeaders,
      });
      expect(crossBoardAsset.status).toBe(404);
      const ownBoardAsset = await fetch(`${baseUrl}${imgA.assetUrl}?board=${encodeURIComponent(boardA.id)}`, {
        headers: humanHeaders,
      });
      expect(ownBoardAsset.status).toBe(200);
      expect(ownBoardAsset.headers.get("x-content-type-options")).toBe("nosniff");

      // P1-03 + R2: Unknown non-media asset in assetsDir gets sandbox + frame-ancestors 'none' CSP + X-Frame-Options: DENY + attachment + nosniff
      const legacyHtmlRes = await fetch(`${baseUrl}/assets/legacy.html?board=${encodeURIComponent(boardA.id)}`, {
        headers: humanHeaders,
      });
      expect(legacyHtmlRes.status).toBe(200);
      expect(legacyHtmlRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(legacyHtmlRes.headers.get("x-frame-options")).toBe("DENY");
      expect(legacyHtmlRes.headers.get("content-security-policy")).toBe(
        "default-src 'none'; frame-ancestors 'none'; sandbox",
      );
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

      // P2-03: Unknown explicit ?board= on authenticated Orca WS closes with 4004
      const closeCode = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(bridgeToken)}&board=nonexistent-board`,
        );
        ws.once("close", (code) => resolve(code));
        ws.once("error", reject);
      });
      expect(closeCode).toBe(4004);

      // P1-02 / H2 (WS): Isolated focus-scoped WS (authenticated with signed capability) receives ONLY isolated items on initial sync AND broadcasts
      const isoCap = appInstance.issueScopedCapability({
        role: "agent",
        boardId: boardA.id,
        focusSessionId: isoSession.id,
        agentName: "iso-ws-agent",
      });
      const isoWsMsgs: ServerWsMessage[] = [];
      const isoWs = new WebSocket(
        `ws://127.0.0.1:${port}/ws?cap=${encodeURIComponent(isoCap)}`,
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
      const aliasWs = new WebSocket(
        `ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(bridgeToken)}&board=${encodeURIComponent("Alpha Board")}`,
      );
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
      const followWs = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(bridgeToken)}`);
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

  it("H1 / H2 / H5-WS / M3 / M11: enforces app-shell anti-framing headers, signed capabilities, strict CORS, scoped media, Orca WS auth, fileWriteError broadcasts, and fail-closed DESIGN_CANVAS_BOARD", async () => {
    // Unit check signed capability token issuance, verification, tamper rejection, and expiry
    const secret = createCapabilitySecret();
    const validTok = issueCapabilityToken(secret, {
      role: "agent",
      boardId: "board_a",
      focusSessionId: "sess_1",
      agentName: "codex",
    });
    expect(verifyCapabilityToken(secret, validTok)).toMatchObject({
      role: "agent",
      boardId: "board_a",
      focusSessionId: "sess_1",
      agentName: "codex",
    });
    expect(verifyCapabilityToken(secret, `${validTok}tamper`)).toBeNull();
    expect(verifyCapabilityToken("wrong-secret", validTok)).toBeNull();
    const expiredTok = issueCapabilityToken(secret, {
      role: "agent",
      iat: 1000,
      exp: 1001,
    });
    expect(verifyCapabilityToken(secret, expiredTok)).toBeNull();

    // Unit check isAllowedBrowserOrigin (P1-01: exact http: scheme + exact port only)
    expect(isAllowedBrowserOrigin("http://127.0.0.1:4310", { actualPort: 4310, allowViteDev: false })).toBe(true);
    expect(isAllowedBrowserOrigin("http://localhost:4310", { actualPort: 4310, allowViteDev: false })).toBe(true);
    expect(isAllowedBrowserOrigin("http://[::1]:4310", { actualPort: 4310, allowViteDev: false })).toBe(true);
    expect(isAllowedBrowserOrigin("https://127.0.0.1:4310", { actualPort: 4310, allowViteDev: false })).toBe(false);
    expect(isAllowedBrowserOrigin("https://localhost:4310", { actualPort: 4310, allowViteDev: true })).toBe(false);
    expect(isAllowedBrowserOrigin("http://localhost:9999", { actualPort: 4310, allowViteDev: true })).toBe(false);
    expect(isAllowedBrowserOrigin("http://localhost:5173", { actualPort: 4310, allowViteDev: true })).toBe(true);
    expect(isAllowedBrowserOrigin("http://127.0.0.1:5173", { actualPort: 4310, allowViteDev: true })).toBe(true);
    expect(isAllowedBrowserOrigin("http://localhost:5173", { actualPort: 4310, allowViteDev: false })).toBe(false);

    const rootDir = makeTempDir();
    const distDir = makeTempDir();
    fs.writeFileSync(
      path.join(distDir, "index.html"),
      "<!doctype html><html><head><title>Canvas</title></head><body><div id='root'></div></body></html>",
    );

    const boardManager = new BoardManager({ rootDir });
    const wsDir = makeTempDir();
    const backingFile = path.join(wsDir, "board-a.canvas.json");
    const boardA = boardManager.createBoard({ name: "Alpha", filePath: backingFile, setActive: true });
    const boardB = boardManager.createBoard({ name: "Beta", setActive: false });

    const pngBuf = await sharp({
      create: { width: 20, height: 20, channels: 4, background: { r: 20, g: 30, b: 40, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const hiddenImg = await boardA.store.addImageNodeFromBuffer({ buffer: pngBuf, filename: "secret.png" });
    const visibleImg = await boardA.store.addImageNodeFromBuffer({ buffer: pngBuf, filename: "visible.png" });
    const hiddenPreview = boardA.store.addWebPreviewNode({
      title: "Secret Preview",
      source: { kind: "html", html: "<h1>Secret</h1>" },
    });
    const visiblePreview = boardA.store.addWebPreviewNode({
      title: "Visible Preview",
      source: { kind: "html", html: "<h1>Visible</h1>" },
    });

    const isoSession = boardA.store.createFocusSession({
      name: "Isolated Lane",
      nodeIds: [visibleImg.id, visiblePreview.id],
      restrictionMode: "isolated",
      allowCreate: false,
    });

    const appInstance = createCanvasApp({
      boardManager,
      serveStaticDist: true,
      staticDistDir: distDir,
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

    const isoCap = appInstance.issueScopedCapability({
      role: "agent",
      boardId: boardA.id,
      focusSessionId: isoSession.id,
      agentName: "iso-agent",
    });

    const prevEnvBoard = process.env.DESIGN_CANVAS_BOARD;
    try {
      const humanHeaders = { "X-Orca-Bridge-Token": bridgeToken };

      // H1 / P1-01: GET / without bootstrap ticket sends anti-framing headers and MUST NOT leak bridge token!
      const rootRes = await fetch(`${baseUrl}/`);
      expect(rootRes.status).toBe(200);
      expect(rootRes.headers.get("x-frame-options")).toBe("DENY");
      expect(rootRes.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(rootRes.headers.get("referrer-policy")).toBe("no-referrer");
      const unauthHtml = await rootRes.text();
      expect(unauthHtml).not.toContain("orca-bridge-token");
      expect(unauthHtml).not.toContain(bridgeToken);

      // P1-01: GET /?bootstrap=<ticket> sets HttpOnly SameSite=Strict signed session cookie (NOT raw bridgeToken!) and injects bridge token; ticket is single-use
      const ticket = appInstance.issueBootstrapTicket();
      const bootRes = await fetch(`${baseUrl}/?bootstrap=${encodeURIComponent(ticket)}`);
      expect(bootRes.status).toBe(200);
      const setCookie = bootRes.headers.get("set-cookie") || "";
      expect(setCookie).toContain("dc_orca_session=");
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("SameSite=Strict");
      const rawCookieVal = decodeURIComponent(setCookie.split(";")[0].split("=").slice(1).join("="));
      expect(rawCookieVal).not.toBe(bridgeToken);
      expect(setCookie).not.toContain(bridgeToken);
      const bootHtml = await bootRes.text();
      expect(bootHtml).toContain(`name="orca-bridge-token" content="${bridgeToken}"`);

      // Raw bridgeToken sent as dc_orca_session cookie MUST be rejected (cookie requires signed port-bound session cap)
      const rawBridgeCookieRes = await fetch(`${baseUrl}/api/canvas`, {
        headers: { Cookie: `dc_orca_session=${encodeURIComponent(bridgeToken)}` },
      });
      expect(rawBridgeCookieRes.status).toBe(401);

      // Session cookie token presented as ?cap= or X-Canvas-Capability MUST be rejected
      const capSessionCookieRes = await fetch(`${baseUrl}/api/canvas`, {
        headers: { "X-Canvas-Capability": rawCookieVal },
      });
      expect(capSessionCookieRes.status).toBe(401);

      // GET /api/health omits dataDir and boardId
      const healthRes = await fetch(`${baseUrl}/api/health`);
      expect(healthRes.status).toBe(200);
      const healthBody = (await healthRes.json()) as Record<string, unknown>;
      expect(healthBody).toEqual({ ok: true, status: "healthy" });
      expect(healthBody.dataDir).toBeUndefined();
      expect(healthBody.boardId).toBeUndefined();

      // Replaying consumed bootstrap ticket without cookie MUST NOT inject bridge token
      const replayRes = await fetch(`${baseUrl}/?bootstrap=${encodeURIComponent(ticket)}`);
      expect(replayRes.status).toBe(200);
      expect(await replayRes.text()).not.toContain(bridgeToken);

      // Reloading GET / with dc_orca_session cookie keeps injecting bridge token and authenticates REST/assets/previews
      const sessionCookieHeader = setCookie.split(";")[0];
      const reloadRes = await fetch(`${baseUrl}/`, { headers: { Cookie: sessionCookieHeader } });
      expect(reloadRes.status).toBe(200);
      expect(await reloadRes.text()).toContain(`name="orca-bridge-token" content="${bridgeToken}"`);

      const cookieCanvasRes = await fetch(`${baseUrl}/api/canvas`, { headers: { Cookie: sessionCookieHeader } });
      expect(cookieCanvasRes.status).toBe(200);
      const cookieAssetRes = await fetch(`${baseUrl}${visibleImg.assetUrl}`, {
        headers: { Cookie: sessionCookieHeader },
      });
      expect(cookieAssetRes.status).toBe(200);
      const cookiePreviewRes = await fetch(`${baseUrl}/previews/${visiblePreview.id}`, {
        headers: { Cookie: sessionCookieHeader },
      });
      expect(cookiePreviewRes.status).toBe(200);

      const orcaCtxRes = await fetch(`${baseUrl}/api/orca/context`, {
        headers: { "X-Orca-Bridge-Token": bridgeToken },
      });
      expect(orcaCtxRes.status).toBe(200);
      expect(orcaCtxRes.headers.get("referrer-policy")).toBe("no-referrer");

      // H2 / P1-01: Strict CORS rejects https://127.0.0.1:<port>, http://localhost:9999, and (in prod mode) http://localhost:5173
      const httpsSamePortRes = await fetch(`${baseUrl}/api/canvas`, {
        headers: { ...humanHeaders, Origin: `https://127.0.0.1:${port}` },
      });
      expect(httpsSamePortRes.status).toBe(403);
      const badOriginRes = await fetch(`${baseUrl}/api/canvas`, {
        headers: { ...humanHeaders, Origin: "http://localhost:9999" },
      });
      expect(badOriginRes.status).toBe(403);
      const viteInProdRes = await fetch(`${baseUrl}/api/canvas`, {
        headers: { ...humanHeaders, Origin: "http://localhost:5173" },
      });
      expect(viteInProdRes.status).toBe(403);
      const samePortOriginRes = await fetch(`${baseUrl}/api/canvas`, {
        headers: { ...humanHeaders, Origin: `http://127.0.0.1:${port}` },
      });
      expect(samePortOriginRes.status).toBe(200);

      // P1-01: Single-node preview capability allows only its preview node and is rejected on other nodes & /api/*
      const previewOnlyCap = appInstance.issueScopedCapability({
        role: "agent",
        boardId: boardA.id,
        nodeId: visiblePreview.id,
        agentName: "snapshot-baker",
        exp: Math.floor(Date.now() / 1000) + 60,
      });
      expect((await fetch(`${baseUrl}/previews/${visiblePreview.id}?cap=${encodeURIComponent(previewOnlyCap)}`)).status).toBe(200);
      expect((await fetch(`${baseUrl}/previews/${hiddenPreview.id}?cap=${encodeURIComponent(previewOnlyCap)}`)).status).toBe(403);
      expect((await fetch(`${baseUrl}/api/canvas?cap=${encodeURIComponent(previewOnlyCap)}`)).status).toBe(401);

      // H2: Board admin endpoints reject agents with 403 and unauthenticated Orca callers with 401
      const agentCreateBoard = await fetch(`${baseUrl}/api/boards`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Canvas-Capability": isoCap,
        },
        body: JSON.stringify({ name: "Rogue Board" }),
      });
      expect(agentCreateBoard.status).toBe(403);

      const agentDeleteBoard = await fetch(`${baseUrl}/api/boards/${encodeURIComponent(boardB.id)}`, {
        method: "DELETE",
        headers: { "X-Orca-Bridge-Token": bridgeToken, "X-Canvas-Actor": "agent" },
      });
      expect(agentDeleteBoard.status).toBe(403);

      const unauthCreateBoard = await fetch(`${baseUrl}/api/boards`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Unauth Board" }),
      });
      expect(unauthCreateBoard.status).toBe(401);

      // Isolated agent calling GET /api/boards sees ONLY its bound board with scoped counts
      const isoBoardsRes = await fetch(`${baseUrl}/api/boards`, {
        headers: { "X-Canvas-Capability": isoCap },
      });
      expect(isoBoardsRes.status).toBe(200);
      const isoBoardsBody = (await isoBoardsRes.json()) as {
        activeBoardId: string;
        boards: Array<{ id: string; nodeCount: number }>;
      };
      expect(isoBoardsBody.boards).toHaveLength(1);
      expect(isoBoardsBody.boards[0].id).toBe(boardA.id);
      expect(isoBoardsBody.boards[0].nodeCount).toBe(2);

      // H2: Signed capability ignores spoofed X-Canvas-Actor: human and blocks cross-board access with 403
      const crossBoardViaCap = await fetch(`${baseUrl}/api/canvas?board=${encodeURIComponent(boardB.id)}`, {
        headers: {
          "X-Canvas-Capability": isoCap,
          "X-Canvas-Actor": "human",
          "X-Orca-Bridge-Token": bridgeToken,
        },
      });
      expect(crossBoardViaCap.status).toBe(403);

      const invalidCapRes = await fetch(`${baseUrl}/api/canvas`, {
        headers: { "X-Canvas-Capability": "dc1.invalid.sig" },
      });
      expect(invalidCapRes.status).toBe(401);

      // H2 / P1-01: Scoped /previews/:id and /assets/:filename return 403 for isolated hidden nodes, 200 for visible nodes, and 401 when unauthenticated
      const hiddenPrevRes = await fetch(`${baseUrl}/previews/${hiddenPreview.id}?cap=${encodeURIComponent(isoCap)}`);
      expect(hiddenPrevRes.status).toBe(403);
      expect(hiddenPrevRes.headers.get("referrer-policy")).toBe("no-referrer");

      const hiddenPrevUnauth = await fetch(
        `${baseUrl}/previews/${hiddenPreview.id}?board=${encodeURIComponent(boardA.id)}&focus=${encodeURIComponent(isoSession.id)}`,
      );
      expect(hiddenPrevUnauth.status).toBe(401);

      const visiblePrevRes = await fetch(`${baseUrl}/previews/${visiblePreview.id}?cap=${encodeURIComponent(isoCap)}`);
      expect(visiblePrevRes.status).toBe(200);
      expect(visiblePrevRes.headers.get("referrer-policy")).toBe("no-referrer");

      const hiddenAssetRes = await fetch(`${baseUrl}${hiddenImg.assetUrl}?cap=${encodeURIComponent(isoCap)}`);
      expect(hiddenAssetRes.status).toBe(403);

      const hiddenAssetUnauth = await fetch(
        `${baseUrl}${hiddenImg.assetUrl}?board=${encodeURIComponent(boardA.id)}&focus=${encodeURIComponent(isoSession.name)}`,
      );
      expect(hiddenAssetUnauth.status).toBe(401);

      const visibleAssetRes = await fetch(`${baseUrl}${visibleImg.assetUrl}?cap=${encodeURIComponent(isoCap)}`);
      expect(visibleAssetRes.status).toBe(200);

      // P2-08 (REST): PATCH /api/canvas and PATCH /api/focus-sessions/:ref enforce expectedVersion
      const curBoardVer = boardA.store.getCanvas().currentVersion;
      const staleRenameRes = await fetch(`${baseUrl}/api/canvas`, {
        method: "PATCH",
        headers: { ...humanHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Stale Name", expectedVersion: Math.max(1, curBoardVer - 1) }),
      });
      if (curBoardVer > 1) {
        expect(staleRenameRes.status).toBe(409);
      }
      const staleFocusPatchRes = await fetch(`${baseUrl}/api/focus-sessions/${encodeURIComponent(isoSession.id)}`, {
        method: "PATCH",
        headers: { ...humanHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ note: "Stale note", expectedVersion: Math.max(1, curBoardVer - 1) }),
      });
      if (curBoardVer > 1) {
        expect(staleFocusPatchRes.status).toBe(409);
      }

      // P2-02 (REST): /api/nodes/:id/snapshot with strictRev=1 returns 409 on revision mismatch
      const mismatchSnapRes = await fetch(
        `${baseUrl}/api/nodes/${visiblePreview.id}/snapshot?rev=999&strictRev=1`,
        { headers: humanHeaders },
      );
      expect(mismatchSnapRes.status).toBe(409);
      expect(mismatchSnapRes.headers.get("cache-control")).toBe("no-store");
      expect(mismatchSnapRes.headers.get("x-canvas-node-revision")).toBe(String(visiblePreview.revision));

      // H2 (WS): Orca-mode WS rejects unauthenticated connections (401) and non-matching localhost ports (403)
      await expect(
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
          ws.once("open", () => { ws.close(); resolve(); });
          ws.once("error", reject);
        }),
      ).rejects.toThrow(/401/);

      await expect(
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(bridgeToken)}`, {
            origin: "http://localhost:9999",
          });
          ws.once("open", () => { ws.close(); resolve(); });
          ws.once("error", reject);
        }),
      ).rejects.toThrow(/403/);

      // H5 (WS): Broadcast fileWriteError on canvas:sync when backing file mirror fails
      const wsEvents: ServerWsMessage[] = [];
      const humanWs = new WebSocket(
        `ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(bridgeToken)}&board=${encodeURIComponent(boardA.id)}`,
      );
      await new Promise<void>((resolve, reject) => {
        humanWs.once("message", (raw) => {
          wsEvents.push(JSON.parse(String(raw)) as ServerWsMessage);
          resolve();
        });
        humanWs.once("error", reject);
      });
      humanWs.on("message", (raw) => {
        wsEvents.push(JSON.parse(String(raw)) as ServerWsMessage);
      });
      try {
        // Replace backing file with a directory so mirroring fails cleanly
        fs.rmSync(backingFile, { force: true });
        fs.mkdirSync(backingFile);
        boardA.store.addNoteNode({ title: "Trigger Mirror Error", content: "fail write" });
        await new Promise((r) => setTimeout(r, 80));

        const errSync = [...wsEvents]
          .reverse()
          .find((m) => m.type === "canvas:sync" && typeof m.fileWriteError === "string" && m.fileWriteError.length > 0);
        expect(errSync).toBeDefined();
      } finally {
        humanWs.close();
      }

      // M3: Stale DESIGN_CANVAS_BOARD fails closed with 404 across REST, previews, MCP, and WS
      process.env.DESIGN_CANVAS_BOARD = "board_deleted_stale_id";
      expect((await fetch(`${baseUrl}/api/canvas`, { headers: humanHeaders })).status).toBe(404);
      expect((await fetch(`${baseUrl}/api/health`)).status).toBe(404);
      expect((await fetch(`${baseUrl}/previews/${visiblePreview.id}`, { headers: humanHeaders })).status).toBe(404);

      const staleMcpRes = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      expect(staleMcpRes.status).toBe(404);
      const staleMcpBody = (await staleMcpRes.json()) as { error?: { message?: string } };
      expect(staleMcpBody.error?.message).toContain("board_deleted_stale_id");

      const staleWsClose = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(bridgeToken)}`);
        ws.once("close", (code) => resolve(code));
        ws.once("error", reject);
      });
      expect(staleWsClose).toBe(4004);

      // P2-03: Stale DESIGN_CANVAS_BOARD ALSO fails closed (404 / 4004) in singleStoreMode!
      const singleStoreDir = makeTempDir();
      const singleApp = createCanvasApp({ dataDir: singleStoreDir, serveStaticDist: false });
      await new Promise<void>((resolve) => singleApp.httpServer.listen(0, "127.0.0.1", () => resolve()));
      const singlePort = (singleApp.httpServer.address() as AddressInfo).port;
      const singleBase = `http://127.0.0.1:${singlePort}`;
      const singlePrev = singleApp.store.addWebPreviewNode({
        title: "Single Preview",
        source: { kind: "html", html: "<h1>Single</h1>" },
      });
      try {
        expect(singleApp.boardManager.isSingleStoreMode()).toBe(true);
        expect((await fetch(`${singleBase}/api/canvas`)).status).toBe(404);
        expect((await fetch(`${singleBase}/api/health`)).status).toBe(404);
        expect((await fetch(`${singleBase}/previews/${singlePrev.id}`)).status).toBe(404);
        const singleStaleMcp = await fetch(`${singleBase}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        });
        expect(singleStaleMcp.status).toBe(404);
        const singleStaleWsClose = await new Promise<number>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${singlePort}/ws`);
          ws.once("close", (code) => resolve(code));
          ws.once("error", reject);
        });
        expect(singleStaleWsClose).toBe(4004);
      } finally {
        await singleApp.close();
      }
    } finally {
      if (prevEnvBoard === undefined) delete process.env.DESIGN_CANVAS_BOARD;
      else process.env.DESIGN_CANVAS_BOARD = prevEnvBoard;
      await appInstance.close();
      // H8 / M11: appInstance.close() fences accessed stores and snapshot caches
      expect(boardA.store.isDisposed()).toBe(true);
      expect(boardA.snapshotCache.isDisposed()).toBe(true);
    }
  }, 20_000);

  it("Round 4: signed preview subresources, strict rev checks, private snapshot cache, distinct principals, backing-file REST/MCP guard, and 503 shutdown admission", async () => {
    // 1. P3-01: Two same-named capability tokens minted in the same second get distinct principalIds
    const capSecret = createCapabilitySecret();
    const fixedIat = Math.floor(Date.now() / 1000);
    const tok1 = issueCapabilityToken(capSecret, {
      role: "agent",
      boardId: "b1",
      agentName: "claude",
      iat: fixedIat,
    });
    const tok2 = issueCapabilityToken(capSecret, {
      role: "agent",
      boardId: "b1",
      agentName: "claude",
      iat: fixedIat,
    });
    const claims1 = verifyCapabilityToken(capSecret, tok1)!;
    const claims2 = verifyCapabilityToken(capSecret, tok2)!;
    expect(claims1.jti).toBeTruthy();
    expect(claims2.jti).toBeTruthy();
    expect(claims1.jti).not.toBe(claims2.jti);
    const actor1 = actorFromCapabilityClaims(claims1);
    const actor2 = actorFromCapabilityClaims(claims2);
    expect(actor1.principalId).not.toBe(actor2.principalId);

    // Explicit principalId is preserved verbatim
    const explicitTok = issueCapabilityToken(capSecret, {
      role: "agent",
      boardId: "b1",
      agentName: "claude",
      principalId: "launch:term-abc",
      iat: fixedIat,
    });
    expect(actorFromCapabilityClaims(verifyCapabilityToken(capSecret, explicitTok)!).principalId).toBe(
      "launch:term-abc",
    );

    // Session cookie binds strictly to port
    const portCookie = issueOrcaSessionCookie(capSecret, 4310);
    expect(verifyOrcaSessionCookie(capSecret, portCookie, 4310)).not.toBeNull();
    expect(verifyOrcaSessionCookie(capSecret, portCookie, 4311)).toBeNull();

    // 2. Live HTTP server tests for preview asset rewriting, rev mismatch 409, backing-file guard, and shutdown 503
    const managerDir = makeTempDir();
    const workspaceDir = makeTempDir();
    const backingFile = path.join(workspaceDir, "r4-board.canvas.json");
    const boardManager = new BoardManager({ rootDir: managerDir });
    const board = boardManager.createBoard({ name: "R4 Board", filePath: backingFile, setActive: true });

    const tinyPng = await sharp({
      create: { width: 12, height: 12, channels: 4, background: { r: 220, g: 50, b: 80, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const embeddedImg = await board.store.addImageNodeFromBuffer({ buffer: tinyPng, filename: "hero-embed.png" });
    const secretImg = await board.store.addImageNodeFromBuffer({ buffer: tinyPng, filename: "secret-unreferenced.png" });
    const previewNode = board.store.addWebPreviewNode({
      title: "Hero With Asset",
      source: {
        kind: "html",
        html: `<div class="hero"><img id="hero" src="${embeddedImg.assetUrl}" /></div>`,
        css: `.hero { background-image: url(${embeddedImg.assetUrl}); }`,
      },
    });

    const appInstance = createCanvasApp({
      boardManager,
      serveStaticDist: false,
      orcaBridge: {
        getContext: async () => ({
          inOrca: true,
          workspace: null,
          activeBoardId: board.id,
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
    const humanHeaders = { "X-Orca-Bridge-Token": bridgeToken };

    try {
      // Cross-port session cookie signed with same capabilitySecret but wrong port is rejected
      const wrongPortCookie = issueOrcaSessionCookie(appInstance.capabilitySecret, port + 1);
      const wrongPortRes = await fetch(`${baseUrl}/api/canvas`, {
        headers: { Cookie: `dc_orca_session=${encodeURIComponent(wrongPortCookie)}` },
      });
      expect(wrongPortRes.status).toBe(401);

      // Signed preview request with matching rev returns 200 and rewrites embedded /assets/* with short-lived asset cap
      const previewCap = appInstance.issueScopedCapability({
        role: "agent",
        boardId: board.id,
        nodeId: previewNode.id,
        agentName: "snapshot-baker",
        exp: Math.floor(Date.now() / 1000) + 60,
      });

      const previewRes = await fetch(
        `${baseUrl}/previews/${previewNode.id}?rev=${previewNode.revision}&board=${encodeURIComponent(board.id)}&cap=${encodeURIComponent(previewCap)}`,
      );
      expect(previewRes.status).toBe(200);
      const previewHtml = await previewRes.text();
      const imgMatch = previewHtml.match(/src="(\/assets\/[^"]+)"/);
      expect(imgMatch).not.toBeNull();
      const rewrittenImgUrl = imgMatch![1];
      expect(rewrittenImgUrl).toContain(`board=${encodeURIComponent(board.id)}`);
      expect(rewrittenImgUrl).toContain("cap=");

      // Fetching the rewritten embedded asset URL succeeds with 200 OK (no cookie or bridge token needed!)
      const embeddedAssetRes = await fetch(`${baseUrl}${rewrittenImgUrl}`);
      expect(embeddedAssetRes.status).toBe(200);
      const downloadedBytes = Buffer.from(await embeddedAssetRes.arrayBuffer());
      expect(downloadedBytes.equals(tinyPng)).toBe(true);

      // The minted assetCap CANNOT read an unreferenced asset on the same board (403)
      const rewrittenParams = new URL(rewrittenImgUrl, baseUrl).searchParams;
      const mintedAssetCap = rewrittenParams.get("cap")!;
      expect(mintedAssetCap).toBeTruthy();
      const unreferencedRes = await fetch(
        `${baseUrl}${secretImg.assetUrl}?board=${encodeURIComponent(board.id)}&cap=${encodeURIComponent(mintedAssetCap)}`,
      );
      expect(unreferencedRes.status).toBe(403);

      // Mismatched ?rev= on /previews/:id returns 409
      const mismatchPreviewRes = await fetch(
        `${baseUrl}/previews/${previewNode.id}?rev=${previewNode.revision + 5}&board=${encodeURIComponent(board.id)}&cap=${encodeURIComponent(previewCap)}`,
      );
      expect(mismatchPreviewRes.status).toBe(409);
      expect(await mismatchPreviewRes.text()).toContain("Preview revision mismatch");

      // Snapshot endpoint uses Cache-Control: private, max-age=31536000, immutable on matching rev, and no-store on mismatch
      const origGetOrBake = board.snapshotCache.getOrBakeSnapshot.bind(board.snapshotCache);
      board.snapshotCache.getOrBakeSnapshot = async () => ({
        buffer: tinyPng,
        width: 12,
        height: 12,
        fromCache: true,
        capturedAt: new Date().toISOString(),
      });
      try {
        const matchSnapRes = await fetch(
          `${baseUrl}/api/nodes/${previewNode.id}/snapshot?rev=${previewNode.revision}&board=${encodeURIComponent(board.id)}`,
          { headers: humanHeaders },
        );
        expect(matchSnapRes.status).toBe(200);
        expect(matchSnapRes.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
        expect(matchSnapRes.headers.get("x-canvas-node-revision")).toBe(String(previewNode.revision));

        const mismatchNoStrictRes = await fetch(
          `${baseUrl}/api/nodes/${previewNode.id}/snapshot?rev=999&board=${encodeURIComponent(board.id)}`,
          { headers: humanHeaders },
        );
        expect(mismatchNoStrictRes.status).toBe(200);
        expect(mismatchNoStrictRes.headers.get("cache-control")).toBe("no-store");
        expect(mismatchNoStrictRes.headers.get("x-canvas-node-revision")).toBe(String(previewNode.revision));
      } finally {
        board.snapshotCache.getOrBakeSnapshot = origGetOrBake;
      }

      // 3. P1-03: Unified backing-file save guard blocks REST (409) & MCP (isError) before mutating live store
      const diskDoc = JSON.parse(fs.readFileSync(backingFile, "utf-8")) as { name: string };
      diskDoc.name = "Externally Edited On Disk";
      fs.writeFileSync(backingFile, JSON.stringify(diskDoc, null, 2) + "\n", "utf-8");

      const verBeforeBlocked = board.store.getCanvas().currentVersion;
      const blockedRestRes = await fetch(`${baseUrl}/api/canvas?board=${encodeURIComponent(board.id)}`, {
        method: "PATCH",
        headers: { ...humanHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Overwrite Attempt" }),
      });
      expect(blockedRestRes.status).toBe(409);
      expect(board.store.getCanvas().currentVersion).toBe(verBeforeBlocked);
      expect(JSON.parse(fs.readFileSync(backingFile, "utf-8")).name).toBe("Externally Edited On Disk");

      const blockedMcpRes = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 77,
          method: "tools/call",
          params: {
            name: "add_note",
            arguments: { title: "Blocked Note", content: "should not commit" },
          },
        }),
      });
      expect(blockedMcpRes.status).toBe(200);
      const mcpText = await blockedMcpRes.text();
      expect(mcpText).toContain("Backing file changed externally");
      expect(board.store.getCanvas().currentVersion).toBe(verBeforeBlocked);

      // 4. P2-10: app.close() immediately rejects new requests with 503 and drains cleanly
      let releaseDrain!: () => void;
      const drainHold = new Promise<void>((resolve) => {
        releaseDrain = resolve;
      });
      const origDrainAllCaches = boardManager.drainAllCaches.bind(boardManager);
      boardManager.drainAllCaches = async (timeoutMs?: number) => {
        await drainHold;
        return origDrainAllCaches(timeoutMs);
      };

      const closePromise = appInstance.close();
      const [api503, mcp503, preview503, asset503] = await Promise.all([
        fetch(`${baseUrl}/api/health`),
        fetch(`${baseUrl}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
        fetch(`${baseUrl}/previews/${previewNode.id}`),
        fetch(`${baseUrl}${embeddedImg.assetUrl}`),
      ]);
      expect(api503.status).toBe(503);
      expect(mcp503.status).toBe(503);
      expect(preview503.status).toBe(503);
      expect(asset503.status).toBe(503);

      releaseDrain();
      await closePromise;
      expect(board.store.isDisposed()).toBe(true);
      expect(board.snapshotCache.isDisposed()).toBe(true);
      expect(appInstance.httpServer.listening).toBe(false);
    } finally {
      await appInstance.close();
    }
  }, 20_000);
});
