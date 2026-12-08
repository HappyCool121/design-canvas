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

export interface DecodedCanvasFileResult {
  document: CanvasDocument;
  isFromNewTemplate: boolean;
  decodeError: string | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const COLLECTION_FIELDS = ["nodes", "groups", "threads", "focusSessions"] as const;

export function parseCanvasFileText(text: string): DecodedCanvasFileResult {
  const trimmed = text.trim();
  if (!trimmed) {
    return {
      document: createClientEmptyDocument(),
      isFromNewTemplate: true,
      decodeError: null,
    };
  }
  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(trimmed);
  } catch (err) {
    const detail = err instanceof Error ? err.message : "Invalid JSON";
    return {
      document: createClientEmptyDocument(),
      isFromNewTemplate: false,
      decodeError: `Cannot parse .canvas.json (opened read-only to protect file contents): ${detail}`,
    };
  }
  if (!isPlainObject(parsedRaw)) {
    return {
      document: createClientEmptyDocument(),
      isFromNewTemplate: false,
      decodeError:
        "Cannot parse .canvas.json (opened read-only to protect file contents): expected a JSON object.",
    };
  }
  for (const field of COLLECTION_FIELDS) {
    if (
      Object.prototype.hasOwnProperty.call(parsedRaw, field) &&
      parsedRaw[field] !== undefined &&
      !Array.isArray(parsedRaw[field])
    ) {
      return {
        document: createClientEmptyDocument(),
        isFromNewTemplate: false,
        decodeError: `Cannot parse .canvas.json (opened read-only to protect file contents): "${field}" must be an array.`,
      };
    }
  }
  if (
    Object.prototype.hasOwnProperty.call(parsedRaw, "focus") &&
    parsedRaw.focus !== undefined &&
    parsedRaw.focus !== null &&
    !isPlainObject(parsedRaw.focus)
  ) {
    return {
      document: createClientEmptyDocument(),
      isFromNewTemplate: false,
      decodeError:
        'Cannot parse .canvas.json (opened read-only to protect file contents): "focus" must be an object.',
    };
  }
  const parsed = parsedRaw as Partial<CanvasDocument>;
  const rawId = typeof parsed.id === "string" ? parsed.id.trim() : "";
  const isFromNewTemplate = !rawId || rawId === "__new__";
  const fallback = createClientEmptyDocument(isFromNewTemplate ? undefined : rawId);
  const document: CanvasDocument = {
    ...fallback,
    ...parsed,
    id: fallback.id,
    name: typeof parsed.name === "string" && parsed.name.trim() ? parsed.name : fallback.name,
    nodes: Array.isArray(parsed.nodes) ? parsed.nodes : [],
    groups: Array.isArray(parsed.groups) ? parsed.groups : [],
    threads: Array.isArray(parsed.threads) ? parsed.threads : [],
    focus: isPlainObject(parsed.focus)
      ? (parsed.focus as CanvasDocument["focus"])
      : fallback.focus,
    focusSessions:
      Array.isArray(parsed.focusSessions) && parsed.focusSessions.length > 0
        ? parsed.focusSessions
        : fallback.focusSessions,
    activeFocusSessionId: parsed.activeFocusSessionId ?? fallback.activeFocusSessionId,
    nextPinNumber:
      typeof parsed.nextPinNumber === "number" && Number.isFinite(parsed.nextPinNumber)
        ? parsed.nextPinNumber
        : 1,
    currentVersion:
      typeof parsed.currentVersion === "number" && Number.isFinite(parsed.currentVersion)
        ? parsed.currentVersion
        : 1,
    updatedAt: parsed.updatedAt || fallback.updatedAt,
  };
  if (typeof parsed.stateRevision === "number" && Number.isFinite(parsed.stateRevision)) {
    document.stateRevision = parsed.stateRevision;
  } else {
    delete document.stateRevision;
  }
  return {
    document,
    isFromNewTemplate,
    decodeError: null,
  };
}

export function decodeCanvasFileText(text: string): CanvasDocument {
  return parseCanvasFileText(text).document;
}

export function encodeCanvasFileText(doc: CanvasDocument): string {
  return JSON.stringify(doc, null, 2) + "\n";
}

function stableEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!stableEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a).filter((k) => a[k] !== undefined);
    const bKeys = Object.keys(b).filter((k) => b[k] !== undefined);
    if (aKeys.length !== bKeys.length) return false;
    for (const k of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(b, k) || !stableEqual(a[k], b[k])) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function mergeRecord3Way<T extends Record<string, unknown>>(base: T, outside: T, mine: T): T {
  const merged: Record<string, unknown> = { ...outside };
  const keys = new Set<string>([
    ...Object.keys(base),
    ...Object.keys(outside),
    ...Object.keys(mine),
  ]);

  for (const key of keys) {
    const baseVal = base[key];
    const outVal = outside[key];
    const mineVal = mine[key];

    if (key === "updatedAt") {
      const outTs = typeof outVal === "string" ? outVal : "";
      const mineTs = typeof mineVal === "string" ? mineVal : "";
      if (outTs || mineTs) {
        merged[key] = outTs > mineTs ? outTs : mineTs;
      }
      continue;
    }

    const mineChanged = !stableEqual(mineVal, baseVal);
    const outsideChanged = !stableEqual(outVal, baseVal);

    if (mineChanged && !outsideChanged) {
      if (mineVal === undefined) {
        delete merged[key];
      } else {
        merged[key] = mineVal;
      }
    } else if (outsideChanged && !mineChanged) {
      if (outVal === undefined) {
        delete merged[key];
      } else {
        merged[key] = outVal;
      }
    } else if (mineChanged && outsideChanged) {
      if (stableEqual(mineVal, outVal)) {
        if (mineVal === undefined) {
          delete merged[key];
        } else {
          merged[key] = mineVal;
        }
      } else if (
        key === "messages" &&
        Array.isArray(baseVal) &&
        Array.isArray(outVal) &&
        Array.isArray(mineVal)
      ) {
        merged[key] = mergeEntityArrayById(
          baseVal as Array<{ id: string }>,
          outVal as Array<{ id: string }>,
          mineVal as Array<{ id: string }>,
        );
      } else if (isPlainObject(baseVal) && isPlainObject(outVal) && isPlainObject(mineVal)) {
        const sameKind =
          !("kind" in baseVal || "kind" in outVal || "kind" in mineVal) ||
          (baseVal.kind === outVal.kind && baseVal.kind === mineVal.kind);
        merged[key] = sameKind ? mergeRecord3Way(baseVal, outVal, mineVal) : mineVal;
      } else {
        // Both sides modified the same field differently: prefer mine cleanly
        if (mineVal === undefined) {
          delete merged[key];
        } else {
          merged[key] = mineVal;
        }
      }
    }
  }

  return merged as T;
}

function mergeEntityArrayById<T extends { id: string }>(
  baseList: readonly T[],
  outsideList: readonly T[],
  mineList: readonly T[],
): T[] {
  const baseMap = new Map(baseList.map((item) => [item.id, item]));
  const outsideMap = new Map(outsideList.map((item) => [item.id, item]));
  const mineMap = new Map(mineList.map((item) => [item.id, item]));

  const allIds = new Set<string>([
    ...outsideList.map((i) => i.id),
    ...mineList.map((i) => i.id),
  ]);

  const result: T[] = [];
  for (const id of allIds) {
    const baseItem = baseMap.get(id);
    const outItem = outsideMap.get(id);
    const mineItem = mineMap.get(id);

    if (stableEqual(outItem, mineItem)) {
      if (mineItem) result.push(mineItem);
      continue;
    }

    const mineChanged = !stableEqual(mineItem, baseItem);
    const outsideChanged = !stableEqual(outItem, baseItem);

    if (mineChanged && !outsideChanged) {
      if (mineItem) result.push(mineItem);
    } else if (outsideChanged && !mineChanged) {
      if (outItem) result.push(outItem);
    } else {
      // Both sides changed this entity
      if (baseItem && outItem && mineItem) {
        result.push(
          mergeRecord3Way(
            baseItem as unknown as Record<string, unknown>,
            outItem as unknown as Record<string, unknown>,
            mineItem as unknown as Record<string, unknown>,
          ) as unknown as T,
        );
      } else if (outItem && mineItem) {
        result.push(
          mergeRecord3Way(
            {} as Record<string, unknown>,
            outItem as unknown as Record<string, unknown>,
            mineItem as unknown as Record<string, unknown>,
          ) as unknown as T,
        );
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
 * Deterministic field-level 3-way merge for CanvasDocument so concurrent MCP agent edits
 * and user edits inside Orca's `.canvas.json` Custom Editor never clobber disjoint fields.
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

  const baseVer = Number.isFinite(base.currentVersion) ? base.currentVersion : 1;
  const outsideVer = Number.isFinite(outside.currentVersion) ? outside.currentVersion : 1;
  const mineVer = Number.isFinite(mine.currentVersion) ? mine.currentVersion : 1;
  const stateRevisions = [base.stateRevision, outside.stateRevision, mine.stateRevision].filter(
    (v): v is number => typeof v === "number" && Number.isFinite(v),
  );
  const stateRevision = stateRevisions.length > 0 ? Math.max(...stateRevisions) : undefined;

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
    currentVersion: Math.max(baseVer, outsideVer, mineVer),
    ...(stateRevision !== undefined ? { stateRevision } : {}),
    updatedAt:
      outside.updatedAt > mine.updatedAt ? outside.updatedAt : mine.updatedAt,
  };
}

export const mergeDocuments3Way = mergeCanvasDocuments;

export interface EditorSyncHandle {
  readonly initialDocument: CanvasDocument;
  readonly readOnly: boolean;
  readonly isFromNewTemplate: boolean;
  readonly decodeError: string | null;
  syncBaseline: (doc: CanvasDocument) => void;
  pushDocument: (doc: CanvasDocument) => void;
  onExternalReplace: (listener: (doc: CanvasDocument) => void) => () => void;
  dispose: () => void;
}

export async function startOrcaEditorDocumentSync(): Promise<EditorSyncHandle | null> {
  const orca = getOrcaFrame();
  if (!orca?.document?.session) return null;

  let isFromNewTemplate = false;
  let decodeError: string | null = null;
  let rawCorruptedText: string | null = null;
  let initialDecodeDone = false;

  const session = await orca.document.session<CanvasDocument>({
    decode: (content) => {
      if (content.kind !== "text") {
        const err =
          "Cannot parse .canvas.json (opened read-only to protect file contents): expected a text document.";
        if (!initialDecodeDone) {
          initialDecodeDone = true;
          isFromNewTemplate = false;
        }
        decodeError = err;
        rawCorruptedText = null;
        return createClientEmptyDocument();
      }

      const parsed = parseCanvasFileText(content.text);
      if (!initialDecodeDone) {
        initialDecodeDone = true;
        isFromNewTemplate = parsed.isFromNewTemplate;
      }
      decodeError = parsed.decodeError;
      rawCorruptedText = parsed.decodeError ? content.text : null;
      return parsed.document;
    },
    encode: (doc) => {
      if (decodeError && rawCorruptedText !== null) {
        return { kind: "text", text: rawCorruptedText };
      }
      return { kind: "text", text: encodeCanvasFileText(doc) };
    },
    merge: (base, outside, mine) => mergeCanvasDocuments(base, outside, mine),
    debounceMs: 250,
  });

  let lastSerialized = encodeCanvasFileText(session.value);
  let wasInDecodeError = Boolean(decodeError);

  return {
    initialDocument: session.value,
    get readOnly() {
      return session.readOnly || Boolean(decodeError);
    },
    isFromNewTemplate,
    get decodeError() {
      return decodeError;
    },
    syncBaseline: (doc: CanvasDocument) => {
      lastSerialized = encodeCanvasFileText(doc);
    },
    pushDocument: (doc: CanvasDocument) => {
      if (session.readOnly || decodeError) return;
      const nextSerialized = encodeCanvasFileText(doc);
      if (nextSerialized === lastSerialized) return;
      lastSerialized = nextSerialized;
      session.change(doc);
    },
    onExternalReplace: (listener: (doc: CanvasDocument) => void) => {
      const sub = session.onReplace((nextDoc) => {
        if (decodeError) {
          wasInDecodeError = true;
          listener(nextDoc);
          return;
        }
        const recoveredFromDecodeError = wasInDecodeError;
        wasInDecodeError = false;
        const nextSerialized = encodeCanvasFileText(nextDoc);
        if (!recoveredFromDecodeError && nextSerialized === lastSerialized) return;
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

export interface SnapshotUpdatedPayload {
  boardId: string;
  nodeIds: string[];
  origin?: string;
  reason?: string;
  updatedAt?: number;
}

/**
 * Subscribe to worker-pushed `canvas:snapshot-updated` events in Orca's isolated Custom Editor
 * so headless-Chrome auto-rebakes (e.g., from the MUR WebSocket watcher) refresh cards automatically.
 */
export function subscribeOrcaSnapshotUpdated(
  listener: (payload: SnapshotUpdatedPayload) => void,
): { dispose(): void } | null {
  const orca = getOrcaFrame();
  if (!orca?.plugin?.on) return null;
  return orca.plugin.on("canvas:snapshot-updated", (raw) => {
    if (!raw || typeof raw !== "object") return;
    const msg = raw as Record<string, unknown>;
    const boardId = typeof msg.boardId === "string" ? msg.boardId.trim() : "";
    const nodeIds = Array.isArray(msg.nodeIds)
      ? msg.nodeIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
      : [];
    if (!boardId || nodeIds.length === 0) return;
    listener({
      boardId,
      nodeIds,
      origin: typeof msg.origin === "string" ? msg.origin : undefined,
      reason: typeof msg.reason === "string" ? msg.reason : undefined,
      updatedAt: typeof msg.updatedAt === "number" ? msg.updatedAt : undefined,
    });
  });
}

/**
 * Notify the Orca worker when an isolated Custom Editor tab detaches/unmounts so background
 * MUR WebSocket watchers can be torn down immediately.
 */
export function notifyOrcaEditorDetach(boardId?: string | null, clientId?: string): void {
  const orca = getOrcaFrame();
  if (!orca?.plugin?.request) return;
  void orca.plugin
    .request("canvas.detach", {
      ...(boardId ? { boardId } : {}),
      ...(clientId ? { clientId } : {}),
    })
    .catch(() => {});
}
