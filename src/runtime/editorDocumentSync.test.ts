import { describe, expect, it } from "vitest";
import {
  createClientEmptyDocument,
  decodeCanvasFileText,
  encodeCanvasFileText,
  mergeCanvasDocuments,
} from "./editorDocumentSync";
import type { NoteNode } from "../../shared/types";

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

describe("editorDocumentSync", () => {
  it("assigns a fresh board id when decoding starter __new__ template", () => {
    const doc = decodeCanvasFileText(JSON.stringify({ id: "__new__", name: "Starter Board" }));
    expect(doc.id).not.toBe("__new__");
    expect(doc.id.startsWith("board_")).toBe(true);
    expect(doc.name).toBe("Starter Board");
    expect(encodeCanvasFileText(doc)).toContain('"Starter Board"');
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
});
