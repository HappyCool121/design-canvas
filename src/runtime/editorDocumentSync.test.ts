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
import type { CanvasDocument, NoteNode, WebPreviewNode } from "../../shared/types";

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

  it("P2-01: mergeCanvasDocuments preserves the maximum stateRevision across inputs", () => {
    const base = createClientEmptyDocument("board_rev");
    base.currentVersion = 2;
    base.stateRevision = 4;

    const outside = structuredClone(base);
    outside.stateRevision = 5;

    const mine = structuredClone(base);
    mine.stateRevision = 7;

    const merged = mergeCanvasDocuments(base, outside, mine);
    expect(merged.stateRevision).toBe(7);
  });
});

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("Round 3 store, sync, client auth, and assetCache fixes", () => {
  const origFetch = globalThis.fetch;
  const origWebSocket = globalThis.WebSocket;
  const origDocument = (globalThis as { document?: unknown }).document;

  afterEach(() => {
    globalThis.fetch = origFetch;
    globalThis.WebSocket = origWebSocket;
    if (origDocument === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      (globalThis as { document?: unknown }).document = origDocument;
    }
    if ("window" in globalThis) {
      delete (globalThis as { window?: unknown }).window;
    }
    vi.restoreAllMocks();
  });

  it("P1-01 & P2-08: attaches X-Orca-Bridge-Token on ALL /api/* requests and threads expectedVersion", async () => {
    vi.resetModules();

    const metaRemove = vi.fn();
    (globalThis as { document?: unknown }).document = {
      querySelector: (selector: string) => {
        if (selector === 'meta[name="orca-bridge-token"]') {
          return {
            getAttribute: () => "bridge-secret-token-123",
            remove: metaRemove,
          };
        }
        if (selector === 'meta[name="orca-canvas-mode"]') {
          return { getAttribute: () => "orca-browser" };
        }
        return null;
      },
    };
    (globalThis as { window?: unknown }).window = {
      location: { search: "", href: "http://127.0.0.1:4310/", protocol: "http:", host: "127.0.0.1:4310" },
      history: { replaceState: vi.fn() },
    };

    const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls.push({ url: String(input), init });
      return new Response(JSON.stringify(createClientEmptyDocument("board_auth")), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const api = await import("../api/client");

    await api.fetchCanvas("board_auth");
    await api.renameCanvas("Renamed Board", "board_auth", 7);
    await api.updateFocusSession("default", { name: "Hero Focus", expectedVersion: 7 }, "board_auth");

    const file = new File([new Uint8Array([1, 2, 3])], "photo.png", { type: "image/png" });
    await api.uploadMediaFile({ file, boardId: "board_auth" });

    expect(fetchCalls).toHaveLength(4);
    for (const call of fetchCalls) {
      const headers = call.init?.headers as Record<string, string>;
      expect(headers["X-Orca-Bridge-Token"]).toBe("bridge-secret-token-123");
      expect(headers["X-Canvas-Board"]).toBe("board_auth");
    }

    // Verify renameCanvas JSON body carries expectedVersion
    expect(fetchCalls[1].url).toContain("/api/canvas");
    expect(JSON.parse(String(fetchCalls[1].init?.body))).toEqual({
      name: "Renamed Board",
      expectedVersion: 7,
    });

    // Verify updateFocusSession JSON body carries expectedVersion
    expect(fetchCalls[2].url).toContain("/api/focus-sessions/default");
    expect(JSON.parse(String(fetchCalls[2].init?.body))).toEqual({
      name: "Hero Focus",
      expectedVersion: 7,
    });

    // Multipart upload must NOT force application/json Content-Type
    const uploadHeaders = fetchCalls[3].init?.headers as Record<string, string>;
    expect(uploadHeaders["Content-Type"]).toBeUndefined();

    // Isolated frame RPC also forwards expectedVersion on renameCanvas
    const rpcSpy = vi.fn(async () => createClientEmptyDocument("board_rpc"));
    (globalThis as { document?: unknown }).document = {
      querySelector: () => null,
    };
    (globalThis as { window?: unknown }).window = {
      orca: {
        plugin: { request: rpcSpy, on: () => ({ dispose: () => {} }) },
        document: {},
      },
    };
    await api.renameCanvas("Isolated Rename", "board_rpc", 12);
    expect(rpcSpy).toHaveBeenCalledWith(
      "canvas.rpc",
      expect.objectContaining({
        boardId: "board_rpc",
        action: "renameCanvas",
        payload: { name: "Isolated Rename", expectedVersion: 12 },
      }),
    );
  });

  it("P1-02: handles attachStatus=detached_conflict by keeping saves in native editor session with clear notice", async () => {
    vi.resetModules();

    const initialDoc = createClientEmptyDocument("board_dup");
    initialDoc.currentVersion = 2;
    const changeSpy = vi.fn();
    const listeners = new Map<string, (payload: unknown) => void>();

    (globalThis as { window?: unknown }).window = {
      orca: {
        document: {
          session: async (opts: { decode: (c: { kind: "text"; text: string }) => unknown }) => ({
            value: opts.decode({ kind: "text", text: encodeCanvasFileText(initialDoc) }),
            readOnly: false,
            change: changeSpy,
            flush: async () => {},
            onReplace: () => ({ dispose: () => {} }),
            dispose: () => {},
          }),
        },
        plugin: {
          request: vi.fn(async (name: string) => {
            if (name === "canvas.attach") {
              return {
                boardId: "board_dup_detached",
                document: { ...initialDoc, id: "board_dup_detached" },
                fileBacked: true, // even if true, detached_conflict must force detached native session saves
                attachStatus: "detached_conflict",
                serverPort: 4310,
                serverUrl: "http://127.0.0.1:4310",
                mcpUrl: "http://127.0.0.1:4310/mcp",
              };
            }
            if (name === "canvas.rpc") {
              return { entries: [], total: 0, conflicts: [], currentVersion: 2 };
            }
            if (name === "orca.getSummary") {
              return null;
            }
            return null;
          }),
          on: (event: string, handler: (payload: unknown) => void) => {
            listeners.set(event, handler);
            return { dispose: () => listeners.delete(event) };
          },
        },
      },
    };

    const { useCanvasStore } = await import("../store/useCanvasStore");
    const disconnect = useCanvasStore.getState().connect();
    await flushMicrotasks();
    await flushMicrotasks();

    expect(useCanvasStore.getState().errorMessage).toBe(
      "Opened in detached editor mode (duplicate board ID detected) — saves stay scoped to this file.",
    );
    expect(changeSpy).not.toHaveBeenCalled();

    // Subsequent edit broadcast via canvas:sync MUST mirror into Orca's native session.change()
    const editedDoc = {
      ...initialDoc,
      id: "board_dup_detached",
      name: "Edited Detached Board",
      currentVersion: 3,
      stateRevision: 3,
    };
    listeners.get("canvas:sync")?.({
      boardId: "board_dup_detached",
      document: editedDoc,
    });

    expect(changeSpy).toHaveBeenCalledTimes(1);
    expect(changeSpy).toHaveBeenCalledWith(editedDoc);

    disconnect();
  });

  it("P1-03: serializes onExternalReplace queue and rebases once on stale_rejected (bounded to 1 retry)", async () => {
    vi.resetModules();

    const baseDoc = createClientEmptyDocument("board_q");
    baseDoc.currentVersion = 1;
    baseDoc.nodes = [makeNote("n1", "Original Title", "2026-01-01T00:00:00.000Z")];

    const replaceHolder: { cb: ((doc: typeof baseDoc) => void) | null } = { cb: null };
    const attachCalls: Array<{ document: typeof baseDoc; baseVersion?: number }> = [];
    let resolveFirstReplaceAttach!: (res: unknown) => void;
    let attachIndex = 0;

    (globalThis as { window?: unknown }).window = {
      orca: {
        document: {
          session: async (opts: { decode: (c: { kind: "text"; text: string }) => unknown }) => ({
            value: opts.decode({ kind: "text", text: encodeCanvasFileText(baseDoc) }),
            readOnly: false,
            change: vi.fn(),
            flush: async () => {},
            onReplace: (cb: (doc: typeof baseDoc) => void) => {
              replaceHolder.cb = cb;
              return { dispose: () => {} };
            },
            dispose: () => {},
          }),
        },
        plugin: {
          request: vi.fn(async (name: string, input?: Record<string, unknown>) => {
            if (name === "canvas.attach") {
              attachIndex += 1;
              attachCalls.push({
                document: input?.document as typeof baseDoc,
                baseVersion: input?.baseVersion as number | undefined,
              });
              if (attachIndex === 1) {
                // Initial attach succeeds at v1
                return {
                  boardId: "board_q",
                  document: baseDoc,
                  fileBacked: true,
                  attachStatus: "attached",
                  serverPort: 4310,
                  serverUrl: "http://127.0.0.1:4310",
                  mcpUrl: "http://127.0.0.1:4310/mcp",
                };
              }
              if (attachIndex === 2) {
                // First external replace: hold open so second external replace queues behind it,
                // then return stale_rejected with live v2 (agent renamed title)
                return await new Promise((resolve) => {
                  resolveFirstReplaceAttach = resolve;
                });
              }
              if (attachIndex === 3) {
                // Bounded 1st rebase retry of first external replace against live v2 -> succeeds at v3
                const doc = structuredClone(input?.document as typeof baseDoc);
                doc.currentVersion = 3;
                return {
                  boardId: "board_q",
                  document: doc,
                  fileBacked: true,
                  attachStatus: "hydrated",
                  serverPort: 4310,
                  serverUrl: "http://127.0.0.1:4310",
                  mcpUrl: "http://127.0.0.1:4310/mcp",
                };
              }
              // Queued 2nd external replace -> succeeds at v4
              const doc = structuredClone(input?.document as typeof baseDoc);
              doc.currentVersion = 4;
              return {
                boardId: "board_q",
                document: doc,
                fileBacked: true,
                attachStatus: "hydrated",
                serverPort: 4310,
                serverUrl: "http://127.0.0.1:4310",
                mcpUrl: "http://127.0.0.1:4310/mcp",
              };
            }
            if (name === "canvas.rpc") {
              return { entries: [], total: 0, conflicts: [], currentVersion: 1 };
            }
            return null;
          }),
          on: () => ({ dispose: () => {} }),
        },
      },
    };

    const { useCanvasStore } = await import("../store/useCanvasStore");
    const disconnect = useCanvasStore.getState().connect();
    await flushMicrotasks();
    await flushMicrotasks();
    expect(attachCalls).toHaveLength(1);

    // Trigger external replace #1 (edits n1.content)
    const ext1 = structuredClone(baseDoc);
    (ext1.nodes[0] as NoteNode).content = "External Edit 1";
    replaceHolder.cb?.(ext1);
    await flushMicrotasks();
    expect(attachCalls).toHaveLength(2);
    expect(attachCalls[1].baseVersion).toBe(1);

    // While #1 is in flight, trigger external replace #2 (edits n1.content further + adds n2)
    const ext2 = structuredClone(ext1);
    (ext2.nodes[0] as NoteNode).content = "External Edit 2";
    ext2.nodes.push(makeNote("n2", "External Card 2", "2026-01-01T00:02:00.000Z"));
    replaceHolder.cb?.(ext2);
    await flushMicrotasks();
    // Still serialized — #2 must wait until #1 settles!
    expect(attachCalls).toHaveLength(2);

    // Now #1 returns stale_rejected because server moved to v2 with an agent title edit
    const liveV2 = structuredClone(baseDoc);
    liveV2.currentVersion = 2;
    (liveV2.nodes[0] as NoteNode).title = "Agent Live Title";
    resolveFirstReplaceAttach({
      boardId: "board_q",
      document: liveV2,
      fileBacked: true,
      attachStatus: "stale_rejected",
      serverPort: 4310,
      serverUrl: "http://127.0.0.1:4310",
      mcpUrl: "http://127.0.0.1:4310/mcp",
    });

    await flushMicrotasks();
    await flushMicrotasks();
    await flushMicrotasks();

    // Call 3 = rebased retry of #1 with baseVersion 2; Call 4 = queued #2 with baseVersion 3
    expect(attachCalls).toHaveLength(4);
    expect(attachCalls[2].baseVersion).toBe(2);
    expect((attachCalls[2].document.nodes[0] as NoteNode).title).toBe("Agent Live Title");
    expect((attachCalls[2].document.nodes[0] as NoteNode).content).toBe("External Edit 1");

    expect(attachCalls[3].baseVersion).toBe(3);
    const finalDoc = useCanvasStore.getState().document!;
    expect(finalDoc.currentVersion).toBe(4);
    const finalN1 = finalDoc.nodes.find((n) => n.id === "n1") as NoteNode;
    expect(finalN1.title).toBe("Agent Live Title");
    expect(finalN1.content).toBe("External Edit 2");
    expect(finalDoc.nodes.some((n) => n.id === "n2")).toBe(true);
    expect(useCanvasStore.getState().errorMessage).toBeNull();

    disconnect();
  });

  it("P1-03: stops after 1 stale_rejected rebase retry and surfaces conflict warning with live doc", async () => {
    vi.resetModules();

    const baseDoc = createClientEmptyDocument("board_stale");
    baseDoc.currentVersion = 1;
    const liveV5 = structuredClone(baseDoc);
    liveV5.currentVersion = 5;
    liveV5.name = "Latest Live Board";

    const replaceHolder: { cb: ((doc: typeof baseDoc) => void) | null } = { cb: null };
    let attachCount = 0;

    (globalThis as { window?: unknown }).window = {
      orca: {
        document: {
          session: async (opts: { decode: (c: { kind: "text"; text: string }) => unknown }) => ({
            value: opts.decode({ kind: "text", text: encodeCanvasFileText(baseDoc) }),
            readOnly: false,
            change: vi.fn(),
            flush: async () => {},
            onReplace: (cb: (doc: typeof baseDoc) => void) => {
              replaceHolder.cb = cb;
              return { dispose: () => {} };
            },
            dispose: () => {},
          }),
        },
        plugin: {
          request: vi.fn(async (name: string) => {
            if (name === "canvas.attach") {
              attachCount += 1;
              if (attachCount === 1) {
                return {
                  boardId: "board_stale",
                  document: baseDoc,
                  fileBacked: true,
                  attachStatus: "attached",
                  serverPort: 4310,
                  serverUrl: "http://127.0.0.1:4310",
                  mcpUrl: "http://127.0.0.1:4310/mcp",
                };
              }
              return {
                boardId: "board_stale",
                document: liveV5,
                fileBacked: true,
                attachStatus: "stale_rejected",
                serverPort: 4310,
                serverUrl: "http://127.0.0.1:4310",
                mcpUrl: "http://127.0.0.1:4310/mcp",
              };
            }
            if (name === "canvas.rpc") {
              return { entries: [], total: 0, conflicts: [], currentVersion: 5 };
            }
            return null;
          }),
          on: () => ({ dispose: () => {} }),
        },
      },
    };

    const { useCanvasStore } = await import("../store/useCanvasStore");
    const disconnect = useCanvasStore.getState().connect();
    await flushMicrotasks();
    await flushMicrotasks();
    expect(attachCount).toBe(1);

    const ext = structuredClone(baseDoc);
    ext.name = "Old Disk Name";
    replaceHolder.cb?.(ext);
    await flushMicrotasks();
    await flushMicrotasks();
    await flushMicrotasks();

    // 1 initial attach + 1 external replace + 1 bounded rebase retry = 3 total
    expect(attachCount).toBe(3);
    expect(useCanvasStore.getState().document?.name).toBe("Latest Live Board");
    expect(useCanvasStore.getState().errorMessage).toBe(
      "External file change was older than the live board; showing latest live board.",
    );

    disconnect();
  });

  it("P2-01: orders same-version stateRevision snapshots, guards PATCH replies, and fences initial unbound REST load", async () => {
    vi.resetModules();

    const docRestOld = createClientEmptyDocument("board_old");
    docRestOld.name = "Stale REST Board";
    docRestOld.currentVersion = 1;
    docRestOld.stateRevision = 1;

    const docWsInitial = createClientEmptyDocument("board_ws");
    docWsInitial.name = "WS Authoritative Board";
    docWsInitial.currentVersion = 2;
    docWsInitial.stateRevision = 4;
    docWsInitial.nodes = [makeNote("n1", "Original", "2026-01-01T00:00:00.000Z")];
    docWsInitial.nodes[0].zIndex = 10;

    let resolveInitialFetch!: (res: Response) => void;
    let resolvePatchNode!: (res: Response) => void;
    const wsHolder: {
      instance: {
        onopen: (() => void) | null;
        onmessage: ((e: { data: string }) => void) | null;
        onclose: (() => void) | null;
        onerror: (() => void) | null;
        close: () => void;
      } | null;
    } = { instance: null };

    class MockWebSocket {
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      close = vi.fn();
      constructor(_url: string) {
        wsHolder.instance = this;
      }
    }

    globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket;
    (globalThis as { window?: unknown }).window = {
      location: { search: "", href: "http://127.0.0.1:4310/", protocol: "http:", host: "127.0.0.1:4310" },
      history: { replaceState: vi.fn() },
    };

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("/api/canvas") && (!init?.method || init.method === "GET")) {
        return await new Promise<Response>((resolve) => {
          resolveInitialFetch = resolve;
        });
      }
      if (url.startsWith("/api/nodes/n1") && init?.method === "PATCH") {
        return await new Promise<Response>((resolve) => {
          resolvePatchNode = resolve;
        });
      }
      if (url.startsWith("/api/history")) {
        return new Response(
          JSON.stringify({ entries: [], total: 0, conflicts: [], currentVersion: 2 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ activeBoardId: "board_ws", boards: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    const { useCanvasStore, getDocOrderTuple, compareDocOrderTuple } = await import(
      "../store/useCanvasStore"
    );

    expect(compareDocOrderTuple(getDocOrderTuple(docWsInitial), [3, 2])).toBeGreaterThan(0);

    const disconnect = useCanvasStore.getState().connect();
    await flushMicrotasks();

    // WS delivers first authoritative board BEFORE slower unbound REST fetchCanvas resolves
    wsHolder.instance?.onopen?.();
    wsHolder.instance?.onmessage?.({
      data: JSON.stringify({
        type: "canvas:sync",
        boardId: "board_ws",
        document: docWsInitial,
      }),
    });
    expect(useCanvasStore.getState().document?.id).toBe("board_ws");

    // Now slower unbound REST reply resolves with board_old — MUST be fenced and ignored!
    resolveInitialFetch(
      new Response(JSON.stringify(docRestOld), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await flushMicrotasks();
    expect(useCanvasStore.getState().document?.id).toBe("board_ws");

    // Same-version snapshot with LOWER stateRevision (3 < 4) must be rejected
    const staleSameVersion = structuredClone(docWsInitial);
    staleSameVersion.stateRevision = 3;
    staleSameVersion.nodes[0].zIndex = 1;
    wsHolder.instance?.onmessage?.({
      data: JSON.stringify({
        type: "canvas:sync",
        boardId: "board_ws",
        document: staleSameVersion,
      }),
    });
    expect(useCanvasStore.getState().document?.nodes[0].zIndex).toBe(10);

    // Start single-entity PATCH while doc is at (stateRevision=4, currentVersion=2)
    const patchPromise = useCanvasStore.getState().persistNodePatch("n1", { title: "Draft" });
    await flushMicrotasks();

    // Before PATCH returns, a same-version z-order raise bumps stateRevision to 5
    const raisedDoc = structuredClone(docWsInitial);
    raisedDoc.stateRevision = 5;
    raisedDoc.nodes[0].zIndex = 99;
    wsHolder.instance?.onmessage?.({
      data: JSON.stringify({
        type: "canvas:sync",
        boardId: "board_ws",
        document: raisedDoc,
      }),
    });
    expect(useCanvasStore.getState().document?.nodes[0].zIndex).toBe(99);

    // Older PATCH reply arrives with stale zIndex=10 — MUST NOT overwrite newer zIndex=99!
    const stalePatchedNode = structuredClone(docWsInitial.nodes[0]);
    stalePatchedNode.title = "Draft";
    stalePatchedNode.zIndex = 10;
    resolvePatchNode(
      new Response(JSON.stringify(stalePatchedNode), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await patchPromise;
    expect(useCanvasStore.getState().document?.nodes[0].zIndex).toBe(99);

    disconnect();
  });

  it("P2-07: raw asset transfers ignore unrelated docVersion bumps while still validating fileKey and snapshot docVersion", async () => {
    vi.resetModules();

    const chunk0Bytes = Buffer.from("hello-").toString("base64");
    const chunk1Bytes = Buffer.from("world").toString("base64");

    const rawRequests: number[] = [];
    let fileKeyChangeCalls = 0;
    let snapshotCalls = 0;

    (globalThis as { window?: unknown }).window = {
      orca: {
        document: {},
        plugin: {
          request: vi.fn(async (name: string, input?: Record<string, unknown>) => {
            if (name !== "canvas.asset.read") return null;
            const kind = input?.kind;
            const idx = Number(input?.chunkIndex ?? 0);
            if (kind === "asset" && input?.ref === "/assets/immutable-img.png") {
              rawRequests.push(idx);
              // docVersion increments from 1 -> 2 mid-transfer, but fileKey stays identical
              return {
                mimeType: "image/png",
                totalBytes: 11,
                chunkIndex: idx,
                totalChunks: 2,
                base64: idx === 0 ? chunk0Bytes : chunk1Bytes,
                fileKey: "ino123:mtime456:11",
                docVersion: idx === 0 ? 1 : 2,
              };
            }
            if (kind === "asset" && input?.ref === "/assets/mutated-filekey.png") {
              fileKeyChangeCalls += 1;
              const attempt = fileKeyChangeCalls <= 2 ? 0 : 1;
              return {
                mimeType: "image/png",
                totalBytes: 11,
                chunkIndex: idx,
                totalChunks: 2,
                base64: idx === 0 ? chunk0Bytes : chunk1Bytes,
                fileKey: attempt === 0 ? (idx === 0 ? "fk-1" : "fk-2") : "fk-2",
                docVersion: 1,
              };
            }
            if (kind === "snapshot") {
              snapshotCalls += 1;
              // First attempt changes docVersion on chunk 1 -> must retry; second attempt is consistent
              const attempt = snapshotCalls <= 2 ? 0 : 1;
              return {
                mimeType: "image/png",
                totalBytes: 11,
                chunkIndex: idx,
                totalChunks: 2,
                base64: idx === 0 ? chunk0Bytes : chunk1Bytes,
                transferId: attempt === 0 ? "tx-1" : "tx-2",
                docVersion: attempt === 0 ? (idx === 0 ? 5 : 6) : 6,
              };
            }
            return null;
          }),
          on: () => ({ dispose: () => {} }),
        },
      },
    };

    const { resolveAssetLeaseAsync } = await import("../api/assetCache");

    // Raw asset transfer completes in exactly 2 chunk calls (no retry on docVersion bump!)
    const rawLease = await resolveAssetLeaseAsync("/assets/immutable-img.png", "board_p207");
    expect(rawLease.url.startsWith("blob:")).toBe(true);
    expect(rawRequests).toEqual([0, 1]);
    rawLease.release();

    // Raw asset transfer STILL retries when fileKey changes mid-transfer
    const fkLease = await resolveAssetLeaseAsync("/assets/mutated-filekey.png", "board_p207");
    expect(fkLease.url.startsWith("blob:")).toBe(true);
    expect(fileKeyChangeCalls).toBe(4);
    fkLease.release();

    // Generated snapshot transfer retries when docVersion changes mid-transfer (2 failed + 2 retried = 4 calls)
    const snapLease = await resolveAssetLeaseAsync("/api/nodes/wp1/snapshot?rev=1", "board_p207");
    expect(snapLease.url.startsWith("blob:")).toBe(true);
    expect(snapshotCalls).toBe(4);
    snapLease.release();
  });

  it("R4: Custom Editor subscribes to canvas:snapshot-updated to bump node nonces and notifies canvas.detach on unmount", async () => {
    vi.resetModules();

    const doc: CanvasDocument = {
      ...createClientEmptyDocument("board_mur_sync"),
      currentVersion: 2,
    };
    const listeners = new Map<string, (payload: unknown) => void>();
    const detachCalls: Array<Record<string, unknown>> = [];

    (globalThis as { window?: unknown }).window = {
      location: { search: "", origin: "null" },
      orca: {
        document: {
          session: async (opts: {
            decode: (c: { kind: "text"; text: string }) => CanvasDocument;
          }) => {
            const initial = opts.decode({ kind: "text", text: JSON.stringify(doc) });
            return {
              value: initial,
              readOnly: false,
              change: vi.fn(),
              onReplace: () => ({ dispose: () => {} }),
              dispose: () => {},
            };
          },
        },
        plugin: {
          request: vi.fn(async (name: string, input?: Record<string, unknown>) => {
            if (name === "canvas.attach") {
              return {
                boardId: doc.id,
                document: doc,
                fileBacked: true,
                attachStatus: "attached",
                readOnly: false,
                fileWriteError: null,
                serverPort: 4310,
                serverUrl: `http://127.0.0.1:4310/?board=${doc.id}`,
                mcpUrl: "http://127.0.0.1:4310/mcp",
              };
            }
            if (name === "canvas.detach") {
              detachCalls.push(input ?? {});
              return { ok: true };
            }
            if (name === "orca.getSummary") {
              return {
                workspace: null,
                activeBoardId: doc.id,
                activeBoardName: doc.name,
                boards: [],
                focusSessions: [],
                pins: [],
                agents: [],
                serverPort: 4310,
                configuredPort: 4310,
                portConflict: false,
                serverUrl: "http://127.0.0.1:4310",
                mcpUrl: "http://127.0.0.1:4310/mcp",
                defaultOpenMode: "embedded-browser",
                defaultAgent: "claude",
                themeScheme: "dark",
                themeMode: "orca",
                browserUseAvailable: true,
              };
            }
            if (name === "canvas.rpc") {
              return { entries: [], conflicts: [], total: 0 };
            }
            return null;
          }),
          on: (event: string, cb: (payload: unknown) => void) => {
            listeners.set(event, cb);
            return { dispose: () => listeners.delete(event) };
          },
        },
      },
    };

    const { useCanvasStore } = await import("../store/useCanvasStore");
    const disconnect = useCanvasStore.getState().connect();
    await flushMicrotasks();

    expect(listeners.has("canvas:snapshot-updated")).toBe(true);
    expect(useCanvasStore.getState().snapshotRefreshNonces).toEqual({});

    // Event for another board is ignored
    listeners.get("canvas:snapshot-updated")?.({
      boardId: "board_other",
      nodeIds: ["wp_1"],
      updatedAt: Date.now(),
    });
    expect(useCanvasStore.getState().snapshotRefreshNonces).toEqual({});

    // Event for the active board bumps nonces for affected nodes
    listeners.get("canvas:snapshot-updated")?.({
      boardId: doc.id,
      nodeIds: ["wp_1", "wp_2"],
      origin: "http://127.0.0.1:4320",
      reason: "manifest",
      updatedAt: Date.now(),
    });
    expect(useCanvasStore.getState().snapshotRefreshNonces).toEqual({ wp_1: 1, wp_2: 1 });

    // Second update increments again
    listeners.get("canvas:snapshot-updated")?.({
      boardId: doc.id,
      nodeIds: ["wp_1"],
      updatedAt: Date.now(),
    });
    expect(useCanvasStore.getState().snapshotRefreshNonces).toEqual({ wp_1: 2, wp_2: 1 });

    // Unmount sends canvas.detach
    disconnect();
    await flushMicrotasks();
    expect(detachCalls.length).toBe(1);
    expect(detachCalls[0].boardId).toBe(doc.id);
    expect(typeof detachCalls[0].clientId).toBe("string");
  });
});
