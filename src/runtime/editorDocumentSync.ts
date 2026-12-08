import type { CanvasDocument } from "../../shared/types";
import { getOrcaFrame } from "./env";

function generateBoardId(): string {
  const bytes = new Uint8Array(8);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return `board_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export function createClientEmptyDocument(id?: string): CanvasDocument {
  const now = new Date().toISOString();
  const boardId = id && id !== "__new__" ? id : generateBoardId();
  return {
    id: boardId,
    name: "Untitled Design Board",
    nextPinNumber: 1,
    nodes: [],
    groups: [],
    threads: [],
    focus: {
      nodeIds: [],
      groupIds: [],
      note: "",
      updatedAt: now,
    },
    focusSessions: [
      {
        id: "default",
        name: "Default",
        color: "amber",
        nodeIds: [],
        groupIds: [],
        note: "",
        restrictionMode: "unrestricted",
        allowCreate: true,
        exclusiveWriteLock: false,
        assignedAgent: null,
        createdAt: now,
        updatedAt: now,
      },
    ],
    activeFocusSessionId: "default",
    currentVersion: 1,
    updatedAt: now,
  };
}

export function decodeCanvasFileText(text: string): CanvasDocument {
  const trimmed = text.trim();
  if (!trimmed) {
    return createClientEmptyDocument();
  }
  try {
    const parsed = JSON.parse(trimmed) as Partial<CanvasDocument>;
    const fallback = createClientEmptyDocument(
      typeof parsed.id === "string" && parsed.id.trim() && parsed.id !== "__new__"
        ? parsed.id.trim()
        : undefined,
    );
    return {
      ...fallback,
      ...parsed,
      id: fallback.id,
      name: typeof parsed.name === "string" && parsed.name.trim() ? parsed.name : fallback.name,
      nodes: Array.isArray(parsed.nodes) ? parsed.nodes : [],
      groups: Array.isArray(parsed.groups) ? parsed.groups : [],
      threads: Array.isArray(parsed.threads) ? parsed.threads : [],
      focusSessions:
        Array.isArray(parsed.focusSessions) && parsed.focusSessions.length > 0
          ? parsed.focusSessions
          : fallback.focusSessions,
      activeFocusSessionId: parsed.activeFocusSessionId ?? fallback.activeFocusSessionId,
      nextPinNumber: typeof parsed.nextPinNumber === "number" ? parsed.nextPinNumber : 1,
      currentVersion: typeof parsed.currentVersion === "number" ? parsed.currentVersion : 1,
      updatedAt: parsed.updatedAt || fallback.updatedAt,
    };
  } catch {
    return createClientEmptyDocument();
  }
}

export function encodeCanvasFileText(doc: CanvasDocument): string {
  return JSON.stringify(doc, null, 2) + "\n";
}

function mergeEntityArrayById<T extends { id: string }>(
  baseList: readonly T[],
  outsideList: readonly T[],
  mineList: readonly T[],
): T[] {
  const baseMap = new Map(baseList.map((item) => [item.id, JSON.stringify(item)]));
  const outsideMap = new Map(outsideList.map((item) => [item.id, item]));
  const mineMap = new Map(mineList.map((item) => [item.id, item]));

  const allIds = new Set<string>([
    ...outsideList.map((i) => i.id),
    ...mineList.map((i) => i.id),
  ]);

  const result: T[] = [];
  for (const id of allIds) {
    const baseStr = baseMap.get(id);
    const outItem = outsideMap.get(id);
    const mineItem = mineMap.get(id);
    const outStr = outItem ? JSON.stringify(outItem) : undefined;
    const mineStr = mineItem ? JSON.stringify(mineItem) : undefined;

    if (outStr === mineStr) {
      if (mineItem) result.push(mineItem);
      continue;
    }

    const mineChanged = mineStr !== baseStr;
    const outsideChanged = outStr !== baseStr;

    if (mineChanged && !outsideChanged) {
      if (mineItem) result.push(mineItem);
    } else if (outsideChanged && !mineChanged) {
      if (outItem) result.push(outItem);
    } else {
      // Both sides changed this entity: keep whichever was updated most recently (defaulting to mine)
      if (mineItem && outItem) {
        const mineTs = (mineItem as { updatedAt?: string }).updatedAt || "";
        const outTs = (outItem as { updatedAt?: string }).updatedAt || "";
        result.push(outTs > mineTs ? outItem : mineItem);
      } else if (mineItem) {
        result.push(mineItem);
      } else if (outItem) {
        result.push(outItem);
      }
    }
  }
  return result;
}

/**
 * Deterministic 3-way merge for CanvasDocument by entity ID so concurrent MCP agent edits
 * and user edits inside Orca's `.canvas.json` Custom Editor never clobber each other.
 */
export function mergeCanvasDocuments(
  base: CanvasDocument,
  outside: CanvasDocument,
  mine: CanvasDocument,
): CanvasDocument {
  const nodes = mergeEntityArrayById(base.nodes, outside.nodes, mine.nodes);
  const groups = mergeEntityArrayById(base.groups, outside.groups, mine.groups);
  const threads = mergeEntityArrayById(base.threads, outside.threads, mine.threads);
  const focusSessions = mergeEntityArrayById(
    base.focusSessions,
    outside.focusSessions,
    mine.focusSessions,
  );
  const finalSessions = focusSessions.length > 0 ? focusSessions : mine.focusSessions;
  const activeFocusSessionId =
    mine.activeFocusSessionId !== base.activeFocusSessionId
      ? mine.activeFocusSessionId
      : outside.activeFocusSessionId;
  const activeSession =
    finalSessions.find((s) => s.id === activeFocusSessionId) ?? finalSessions[0];

  return {
    id: outside.id || mine.id || base.id,
    name: mine.name !== base.name ? mine.name : outside.name,
    nextPinNumber: Math.max(base.nextPinNumber, outside.nextPinNumber, mine.nextPinNumber),
    nodes,
    groups,
    threads,
    focusSessions: finalSessions,
    activeFocusSessionId: activeSession?.id ?? null,
    focus: activeSession
      ? {
          nodeIds: [...activeSession.nodeIds],
          groupIds: [...activeSession.groupIds],
          note: activeSession.note,
          updatedAt: activeSession.updatedAt,
        }
      : mine.focus,
    currentVersion: Math.max(base.currentVersion, outside.currentVersion, mine.currentVersion),
    updatedAt:
      outside.updatedAt > mine.updatedAt ? outside.updatedAt : mine.updatedAt,
  };
}

export interface EditorSyncHandle {
  readonly initialDocument: CanvasDocument;
  readonly readOnly: boolean;
  readonly isFromNewTemplate: boolean;
  syncBaseline: (doc: CanvasDocument) => void;
  pushDocument: (doc: CanvasDocument) => void;
  onExternalReplace: (listener: (doc: CanvasDocument) => void) => () => void;
  dispose: () => void;
}

export async function startOrcaEditorDocumentSync(): Promise<EditorSyncHandle | null> {
  const orca = getOrcaFrame();
  if (!orca?.document?.session) return null;

  let isFromNewTemplate = false;
  let initialDecodeDone = false;

  const session = await orca.document.session<CanvasDocument>({
    decode: (content) => {
      if (content.kind !== "text") {
        if (!initialDecodeDone) {
          initialDecodeDone = true;
          isFromNewTemplate = true;
        }
        return createClientEmptyDocument();
      }
      if (!initialDecodeDone) {
        initialDecodeDone = true;
        const trimmed = content.text.trim();
        if (!trimmed) {
          isFromNewTemplate = true;
        } else {
          try {
            const parsed = JSON.parse(trimmed) as { id?: unknown };
            if (!parsed.id || parsed.id === "__new__") {
              isFromNewTemplate = true;
            }
          } catch {
            isFromNewTemplate = true;
          }
        }
      }
      return decodeCanvasFileText(content.text);
    },
    encode: (doc) => ({ kind: "text", text: encodeCanvasFileText(doc) }),
    merge: (base, outside, mine) => mergeCanvasDocuments(base, outside, mine),
    debounceMs: 250,
  });

  let lastSerialized = encodeCanvasFileText(session.value);

  return {
    initialDocument: session.value,
    readOnly: session.readOnly,
    isFromNewTemplate,
    syncBaseline: (doc: CanvasDocument) => {
      lastSerialized = encodeCanvasFileText(doc);
    },
    pushDocument: (doc: CanvasDocument) => {
      const nextSerialized = encodeCanvasFileText(doc);
      if (nextSerialized === lastSerialized) return;
      lastSerialized = nextSerialized;
      session.change(doc);
    },
    onExternalReplace: (listener: (doc: CanvasDocument) => void) => {
      const sub = session.onReplace((nextDoc) => {
        const nextSerialized = encodeCanvasFileText(nextDoc);
        if (nextSerialized === lastSerialized) return;
        lastSerialized = nextSerialized;
        listener(nextDoc);
      });
      return () => sub.dispose();
    },
    dispose: () => {
      session.dispose();
    },
  };
}
