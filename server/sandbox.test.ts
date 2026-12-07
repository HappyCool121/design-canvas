import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CanvasStore } from "./store.js";
import { HUMAN_ACTOR, SandboxError, type ActorContext } from "./sandbox.js";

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
});
