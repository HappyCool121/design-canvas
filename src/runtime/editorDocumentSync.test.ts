import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createClientEmptyDocument,
  decodeCanvasFileText,
  encodeCanvasFileText,
  mergeCanvasDocuments,
  mergeDocuments3Way,
  parseCanvasFileText,
  startOrcaEditorDocumentSync,
} from "./editorDocumentSync";
import type { NoteNode, WebPreviewNode } from "../../shared/types";

function makeNote(id: string, title: string, updatedAt: string): NoteNode {
  return {
    id,
    type: "note",
    title,
    description: "",
    content: title,
    color: "amber",
    x: 100,
    y: 100,
    width: 240,
    height: 180,
    zIndex: 1,
    createdBy: "human",
    createdAt: updatedAt,
    updatedAt,
  };
}

function makeWebPreview(id: string, updatedAt: string): WebPreviewNode {
  return {
    id,
    type: "web-preview",
    title: "Hero Preview",
    description: "",
    source: { kind: "html", html: "<h1>Hello</h1>", css: "h1 { color: black; }" },
    viewportPreset: "desktop",
    viewportWidth: 1440,
    viewportHeight: 900,
    revision: 1,
    x: 50,
    y: 50,
    width: 600,
    height: 400,
    zIndex: 1,
    createdBy: "human",
    createdAt: updatedAt,
    updatedAt,
  };
}

describe("editorDocumentSync", () => {
  afterEach(() => {
    // Clean up any mocked global window
    if ("window" in globalThis) {
      delete (globalThis as { window?: unknown }).window;
    }
  });

  it("assigns a fresh board id when decoding starter __new__ template", () => {
    const parsed = parseCanvasFileText(JSON.stringify({ id: "__new__", name: "Starter Board" }));
    expect(parsed.isFromNewTemplate).toBe(true);
    expect(parsed.decodeError).toBeNull();
    expect(parsed.document.id).not.toBe("__new__");
    expect(parsed.document.id.startsWith("board_")).toBe(true);
    expect(parsed.document.name).toBe("Starter Board");

    const doc = decodeCanvasFileText(JSON.stringify({ id: "__new__", name: "Starter Board" }));
    expect(doc.id).not.toBe("__new__");
    expect(doc.id.startsWith("board_")).toBe(true);
    expect(doc.name).toBe("Starter Board");
    expect(encodeCanvasFileText(doc)).toContain('"Starter Board"');
  });

  it("treats blank text as a new template with no decode error", () => {
    const parsed = parseCanvasFileText("   \n\t  ");
    expect(parsed.isFromNewTemplate).toBe(true);
    expect(parsed.decodeError).toBeNull();
    expect(parsed.document.id.startsWith("board_")).toBe(true);
  });

  it("reports decodeError on corrupted non-empty JSON without fabricating a new template", () => {
    const corrupted = '{"id": "board_123", "name": "Broken", "nodes": [';
    const parsed = parseCanvasFileText(corrupted);
    expect(parsed.isFromNewTemplate).toBe(false);
    expect(parsed.decodeError).toBeTruthy();
    expect(parsed.decodeError).toContain("Cannot parse .canvas.json");

    const nonObject = parseCanvasFileText("[1, 2, 3]");
    expect(nonObject.isFromNewTemplate).toBe(false);
    expect(nonObject.decodeError).toContain("expected a JSON object");
  });

  it("exposes decodeError and readOnly=true on EditorSyncHandle and refuses writes for corrupted files", async () => {
    const corruptedText = '{"id": "board_abc", "nodes": [BROKEN';
    const changeSpy = vi.fn();
    let capturedEncode: ((value: unknown) => { kind: string; text?: string }) | undefined;

    (globalThis as { window?: unknown }).window = {
      orca: {
        document: {
          session: async (opts: {
            decode: (c: { kind: "text"; text: string }) => unknown;
            encode: (v: unknown) => { kind: "text"; text: string };
          }) => {
            capturedEncode = opts.encode;
            const decoded = opts.decode({ kind: "text", text: corruptedText });
            return {
              value: decoded,
              readOnly: false,
              change: changeSpy,
              flush: async () => {},
              onReplace: () => ({ dispose: () => {} }),
              dispose: () => {},
            };
          },
        },
      },
    };

    const handle = await startOrcaEditorDocumentSync();
    expect(handle).not.toBeNull();
    expect(handle!.isFromNewTemplate).toBe(false);
    expect(handle!.decodeError).toBeTruthy();
    expect(handle!.readOnly).toBe(true);

    // Attempting to push a blank or modified doc must be blocked
    const nextDoc = createClientEmptyDocument("board_new");
    handle!.pushDocument(nextDoc);
    expect(changeSpy).not.toHaveBeenCalled();

    // Encoding while decodeError is active preserves original raw file bytes
    expect(capturedEncode?.(nextDoc)).toEqual({ kind: "text", text: corruptedText });
  });

  it("3-way merges concurrent agent and human node edits by entity ID without clobbering", () => {
    const base = createClientEmptyDocument("b1");
    base.nodes = [makeNote("n-shared", "Shared", "2026-01-01T00:00:00.000Z")];

    const outside = structuredClone(base);
    outside.nodes.push(makeNote("n-agent", "Agent Card", "2026-01-01T00:01:00.000Z"));
    outside.currentVersion = 2;

    const mine = structuredClone(base);
    mine.nodes.push(makeNote("n-human", "Human Note", "2026-01-01T00:01:05.000Z"));
    mine.name = "Renamed Board";
    mine.currentVersion = 2;

    const merged = mergeCanvasDocuments(base, outside, mine);
    expect(merged.name).toBe("Renamed Board");
    expect(merged.nodes.map((n) => n.id).sort()).toEqual(["n-agent", "n-human", "n-shared"]);
  });

  it("performs true field-level 3-way merge for disjoint edits on the same node", () => {
    const base = createClientEmptyDocument("b1");
    base.currentVersion = 5;
    base.nodes = [makeNote("n1", "Original Title", "2026-01-01T00:00:00.000Z")];

    // Agent (outside) edits content and position with a later timestamp
    const outside = structuredClone(base);
    const outNode = outside.nodes[0] as NoteNode;
    outNode.content = "Agent updated body copy";
    outNode.x = 420;
    outNode.y = 310;
    outNode.updatedAt = "2026-01-01T00:02:00.000Z";
    outside.currentVersion = 6;

    // Human (mine) renames title and changes color
    const mine = structuredClone(base);
    const mineNode = mine.nodes[0] as NoteNode;
    mineNode.title = "Human Renamed Title";
    mineNode.color = "indigo";
    mineNode.updatedAt = "2026-01-01T00:01:30.000Z";
    mine.currentVersion = 5;

    const merged = mergeCanvasDocuments(base, outside, mine);
    const mergedNode = merged.nodes[0] as NoteNode;

    // Both disjoint edits survive!
    expect(mergedNode.title).toBe("Human Renamed Title");
    expect(mergedNode.color).toBe("indigo");
    expect(mergedNode.content).toBe("Agent updated body copy");
    expect(mergedNode.x).toBe(420);
    expect(mergedNode.y).toBe(310);
    expect(mergedNode.updatedAt).toBe("2026-01-01T00:02:00.000Z");
    expect(merged.currentVersion).toBe(6);
  });

  it("prefers mine when both sides modify the same field and merges nested source fields", () => {
    const base = createClientEmptyDocument("b1");
    base.currentVersion = 5;
    base.nodes = [makeWebPreview("wp1", "2026-01-01T00:00:00.000Z")];

    const outside = structuredClone(base);
    const outWp = outside.nodes[0] as WebPreviewNode;
    outWp.title = "Agent Title";
    if (outWp.source.kind === "html") {
      outWp.source.css = "h1 { color: indigo; }";
    }
    outside.currentVersion = 1; // Attempted regression

    const mine = structuredClone(base);
    const mineWp = mine.nodes[0] as WebPreviewNode;
    mineWp.title = "Human Title";
    if (mineWp.source.kind === "html") {
      mineWp.source.html = "<h1>Updated Hero</h1>";
    }
    mine.currentVersion = 3;

    const merged = mergeCanvasDocuments(base, outside, mine);
    const mergedWp = merged.nodes[0] as WebPreviewNode;

    // Same-field conflict prefers mine
    expect(mergedWp.title).toBe("Human Title");
    // Disjoint nested HTML + CSS edits both survive
    expect(mergedWp.source).toEqual({
      kind: "html",
      html: "<h1>Updated Hero</h1>",
      css: "h1 { color: indigo; }",
    });
    // currentVersion never regresses downward below base (5)
    expect(merged.currentVersion).toBe(5);
  });

  it("H4: returns decodeError when any collection field is present and not an array or root is not an object", () => {
    const cases: Array<{ label: string; text: string; expectedSubstring: string }> = [
      {
        label: "nodes string",
        text: JSON.stringify({ id: "board_1", nodes: "bad" }),
        expectedSubstring: '"nodes" must be an array',
      },
      {
        label: "groups number",
        text: JSON.stringify({ id: "board_1", groups: 123 }),
        expectedSubstring: '"groups" must be an array',
      },
      {
        label: "threads object",
        text: JSON.stringify({ id: "board_1", threads: {} }),
        expectedSubstring: '"threads" must be an array',
      },
      {
        label: "focusSessions null",
        text: JSON.stringify({ id: "board_1", focusSessions: null }),
        expectedSubstring: '"focusSessions" must be an array',
      },
      {
        label: "root null",
        text: "null",
        expectedSubstring: "expected a JSON object",
      },
      {
        label: "root primitive",
        text: '"just a string"',
        expectedSubstring: "expected a JSON object",
      },
      {
        label: "root number",
        text: "42",
        expectedSubstring: "expected a JSON object",
      },
    ];

    for (const c of cases) {
      const parsed = parseCanvasFileText(c.text);
      expect(parsed.isFromNewTemplate, c.label).toBe(false);
      expect(parsed.decodeError, c.label).toContain(c.expectedSubstring);
    }

    // Valid partial object omitting optional collections still parses cleanly
    const validPartial = parseCanvasFileText(JSON.stringify({ id: "board_valid", nodes: [] }));
    expect(validPartial.decodeError).toBeNull();
    expect(validPartial.isFromNewTemplate).toBe(false);
    expect(validPartial.document.id).toBe("board_valid");
    expect(validPartial.document.nodes).toEqual([]);
    expect(validPartial.document.groups).toEqual([]);
    expect(validPartial.document.threads).toEqual([]);
  });

  it("H4: protects corrupted collection bytes as readOnly in EditorSyncHandle", async () => {
    const rawCorrupted = JSON.stringify({ id: "board_bad", nodes: "corrupted" });
    const changeSpy = vi.fn();
    let capturedEncode: ((value: unknown) => { kind: string; text?: string }) | undefined;

    (globalThis as { window?: unknown }).window = {
      orca: {
        document: {
          session: async (opts: {
            decode: (c: { kind: "text"; text: string }) => unknown;
            encode: (v: unknown) => { kind: "text"; text: string };
          }) => {
            capturedEncode = opts.encode;
            const decoded = opts.decode({ kind: "text", text: rawCorrupted });
            return {
              value: decoded,
              readOnly: false,
              change: changeSpy,
              flush: async () => {},
              onReplace: () => ({ dispose: () => {} }),
              dispose: () => {},
            };
          },
        },
      },
    };

    const handle = await startOrcaEditorDocumentSync();
    expect(handle).not.toBeNull();
    expect(handle!.readOnly).toBe(true);
    expect(handle!.decodeError).toContain('"nodes" must be an array');

    handle!.pushDocument(createClientEmptyDocument("board_bad"));
    expect(changeSpy).not.toHaveBeenCalled();
    expect(capturedEncode?.(createClientEmptyDocument("board_bad"))).toEqual({
      kind: "text",
      text: rawCorrupted,
    });
  });

  it("H6: 3-way merge preserves disjoint edits on external replace and never regresses currentVersion", () => {
    const base = createClientEmptyDocument("board_h6");
    base.currentVersion = 2;
    base.nodes = [makeNote("n1", "Base Title", "2026-01-01T00:00:00.000Z")];

    // Live document advanced to v4 with an agent edit to n1.title and a new note n2
    const mine = structuredClone(base);
    mine.currentVersion = 4;
    (mine.nodes[0] as NoteNode).title = "Live Agent Title";
    (mine.nodes[0] as NoteNode).updatedAt = "2026-01-01T00:03:00.000Z";
    mine.nodes.push(makeNote("n2", "Live Agent Card", "2026-01-01T00:03:00.000Z"));
    mine.updatedAt = "2026-01-01T00:03:00.000Z";

    // Stale external replace replays v2 with only an outside edit to n1.content
    const outside = structuredClone(base);
    outside.currentVersion = 2;
    (outside.nodes[0] as NoteNode).content = "External File Body";
    (outside.nodes[0] as NoteNode).updatedAt = "2026-01-01T00:02:00.000Z";

    const merged = mergeDocuments3Way(base, outside, mine);
    const mergedN1 = merged.nodes.find((n) => n.id === "n1") as NoteNode;

    expect(merged.currentVersion).toBe(4);
    expect(mergedN1.title).toBe("Live Agent Title");
    expect(mergedN1.content).toBe("External File Body");
    expect(merged.nodes.map((n) => n.id).sort()).toEqual(["n1", "n2"]);

    // Pure stale replay identical to base must not clobber live document or regress version
    const staleReplayMerged = mergeDocuments3Way(base, structuredClone(base), mine);
    const staleN1 = staleReplayMerged.nodes.find((n) => n.id === "n1") as NoteNode;
    expect(staleReplayMerged.currentVersion).toBe(4);
    expect(staleN1.title).toBe("Live Agent Title");
    expect(staleReplayMerged.nodes.map((n) => n.id).sort()).toEqual(["n1", "n2"]);
  });
});
