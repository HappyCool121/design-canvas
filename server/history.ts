import fs from "node:fs";
import path from "node:path";
import { nanoid } from "nanoid";
import { getCroppedPixelRect, normalizeImageCrop } from "../shared/crop.js";
import type {
  AffectedEntityRef,
  CanvasDocument,
  CanvasGroup,
  CanvasNode,
  CanvasVersionDetail,
  CanvasVersionSummary,
  CommentThread,
  EntityChange,
  EntityConflictSummary,
  FieldChange,
  FocusSession,
  HistoryActionType,
  HistoryEntityKind,
  VersionActor,
  VersionCompareResult,
} from "../shared/types.js";

const MAX_NON_CHECKPOINT_VERSIONS = 250;
const MAX_CHECKPOINT_VERSIONS = 100;

interface HistoryIndexFile {
  nextVersion: number;
  entries: CanvasVersionSummary[];
}

function truncateText(value: string, maxLen = 96): string {
  const singleLine = value.replace(/\s+/g, " ").trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen - 1)}…`;
}

/**
 * Generates a readable compact unified-style line diff for multiline text (HTML, CSS, notes, descriptions).
 */
export function buildCompactLineDiff(
  before: string,
  after: string,
  maxOutputLines = 36,
): { added: number; removed: number; diffText: string } {
  const a = before === "" ? [] : before.split(/\r?\n/);
  const b = after === "" ? [] : after.split(/\r?\n/);

  // Fast bounded LCS for reasonable sizes; fallback to prefix/suffix diff for very large files
  if (a.length * b.length > 250_000) {
    let prefix = 0;
    while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
    let suffix = 0;
    while (
      suffix < a.length - prefix &&
      suffix < b.length - prefix &&
      a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
    ) {
      suffix++;
    }
    const removedLines = a.slice(prefix, a.length - suffix);
    const addedLines = b.slice(prefix, b.length - suffix);
    const lines: string[] = [];
    for (const l of removedLines.slice(0, Math.floor(maxOutputLines / 2))) lines.push(`- ${l}`);
    if (removedLines.length > Math.floor(maxOutputLines / 2)) {
      lines.push(`... (${removedLines.length - Math.floor(maxOutputLines / 2)} more removed lines)`);
    }
    for (const l of addedLines.slice(0, Math.floor(maxOutputLines / 2))) lines.push(`+ ${l}`);
    if (addedLines.length > Math.floor(maxOutputLines / 2)) {
      lines.push(`... (${addedLines.length - Math.floor(maxOutputLines / 2)} more added lines)`);
    }
    return {
      added: addedLines.length,
      removed: removedLines.length,
      diffText: lines.join("\n"),
    };
  }

  const m = a.length;
  const n = b.length;
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const ops: Array<{ kind: "eq" | "del" | "add"; text: string }> = [];
  let i = 0;
  let j = 0;
  let added = 0;
  let removed = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ kind: "eq", text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ kind: "del", text: a[i] });
      removed++;
      i++;
    } else {
      ops.push({ kind: "add", text: b[j] });
      added++;
      j++;
    }
  }
  while (i < m) {
    ops.push({ kind: "del", text: a[i++] });
    removed++;
  }
  while (j < n) {
    ops.push({ kind: "add", text: b[j++] });
    added++;
  }

  // Keep changed lines plus 1 line of surrounding context
  const keep = new Array<boolean>(ops.length).fill(false);
  for (let k = 0; k < ops.length; k++) {
    if (ops[k].kind !== "eq") {
      keep[k] = true;
      if (k > 0) keep[k - 1] = true;
      if (k + 1 < ops.length) keep[k + 1] = true;
    }
  }

  const out: string[] = [];
  let skipping = false;
  for (let k = 0; k < ops.length; k++) {
    if (!keep[k]) {
      if (!skipping && out.length > 0) {
        out.push("...");
        skipping = true;
      }
      continue;
    }
    skipping = false;
    const prefix = ops[k].kind === "add" ? "+ " : ops[k].kind === "del" ? "- " : "  ";
    out.push(`${prefix}${ops[k].text}`);
    if (out.length >= maxOutputLines) {
      out.push("... (diff truncated)");
      break;
    }
  }

  return { added, removed, diffText: out.join("\n") };
}

function diffNodeFields(before: CanvasNode, after: CanvasNode): FieldChange[] {
  const fields: FieldChange[] = [];

  if (before.title !== after.title) {
    fields.push({
      field: "title",
      before: before.title,
      after: after.title,
      summary: `title: "${before.title}" → "${after.title}"`,
    });
  }

  if (before.description !== after.description) {
    const diff = buildCompactLineDiff(before.description, after.description, 16);
    fields.push({
      field: "description",
      before: before.description,
      after: after.description,
      summary: `context/description updated (+${diff.added}/-${diff.removed} lines)`,
      diffText: diff.diffText,
    });
  }

  if (Math.round(before.x) !== Math.round(after.x) || Math.round(before.y) !== Math.round(after.y)) {
    fields.push({
      field: "position",
      before: { x: before.x, y: before.y },
      after: { x: after.x, y: after.y },
      summary: `position: (${Math.round(before.x)}, ${Math.round(before.y)}) → (${Math.round(after.x)}, ${Math.round(after.y)})`,
    });
  }

  if (Math.round(before.width) !== Math.round(after.width) || Math.round(before.height) !== Math.round(after.height)) {
    fields.push({
      field: "size",
      before: { width: before.width, height: before.height },
      after: { width: after.width, height: after.height },
      summary: `size: ${Math.round(before.width)}×${Math.round(before.height)} → ${Math.round(after.width)}×${Math.round(after.height)}`,
    });
  }

  if ((before.groupId ?? null) !== (after.groupId ?? null)) {
    fields.push({
      field: "groupId",
      before: before.groupId ?? null,
      after: after.groupId ?? null,
      summary: `group: ${before.groupId ?? "none"} → ${after.groupId ?? "none"}`,
    });
  }

  if (before.type === "image" && after.type === "image") {
    const prevCrop = normalizeImageCrop(before.crop);
    const nextCrop = normalizeImageCrop(after.crop);
    if (JSON.stringify(prevCrop) !== JSON.stringify(nextCrop)) {
      const fmtCrop = (c: typeof prevCrop, node: typeof before) => {
        if (!c) return "full image";
        const r = getCroppedPixelRect(node.naturalWidth, node.naturalHeight, c);
        return `${r.width}×${r.height}px (${Math.round(c.x * 100)}%, ${Math.round(c.y * 100)}%)`;
      };
      fields.push({
        field: "crop",
        before: prevCrop,
        after: nextCrop,
        summary: nextCrop
          ? `crop: ${fmtCrop(prevCrop, before)} → ${fmtCrop(nextCrop, after)}`
          : `crop: reset to full image`,
      });
    }
  }

  if (before.type === "note" && after.type === "note") {
    if (before.content !== after.content) {
      const diff = buildCompactLineDiff(before.content, after.content, 24);
      fields.push({
        field: "content",
        before: before.content,
        after: after.content,
        summary: `note content updated (+${diff.added}/-${diff.removed} lines)`,
        diffText: diff.diffText,
      });
    }
    if (before.color !== after.color) {
      fields.push({
        field: "color",
        before: before.color,
        after: after.color,
        summary: `color: ${before.color} → ${after.color}`,
      });
    }
  }

  if (before.type === "video" && after.type === "video") {
    if (before.loop !== after.loop) {
      fields.push({
        field: "loop",
        before: before.loop,
        after: after.loop,
        summary: `loop: ${String(before.loop)} → ${String(after.loop)}`,
      });
    }
    if (before.muted !== after.muted) {
      fields.push({
        field: "muted",
        before: before.muted,
        after: after.muted,
        summary: `muted: ${String(before.muted)} → ${String(after.muted)}`,
      });
    }
  }

  if (before.type === "web-preview" && after.type === "web-preview") {
    if (before.source.kind !== after.source.kind) {
      fields.push({
        field: "source",
        before: before.source,
        after: after.source,
        summary: `preview source switched: ${before.source.kind} → ${after.source.kind}`,
      });
    } else if (before.source.kind === "url" && after.source.kind === "url") {
      if (before.source.url !== after.source.url) {
        fields.push({
          field: "source.url",
          before: before.source.url,
          after: after.source.url,
          summary: `URL: ${before.source.url} → ${after.source.url}`,
        });
      }
    } else if (before.source.kind === "html" && after.source.kind === "html") {
      if (before.source.html !== after.source.html) {
        const diff = buildCompactLineDiff(before.source.html, after.source.html, 36);
        fields.push({
          field: "source.html",
          before: `${before.source.html.length} chars`,
          after: `${after.source.html.length} chars`,
          summary: `HTML source updated (+${diff.added}/-${diff.removed} lines)`,
          diffText: diff.diffText,
        });
      }
      if ((before.source.css ?? "") !== (after.source.css ?? "")) {
        const diff = buildCompactLineDiff(before.source.css ?? "", after.source.css ?? "", 24);
        fields.push({
          field: "source.css",
          before: `${(before.source.css ?? "").length} chars`,
          after: `${(after.source.css ?? "").length} chars`,
          summary: `CSS source updated (+${diff.added}/-${diff.removed} lines)`,
          diffText: diff.diffText,
        });
      }
    }

    if (before.viewportPreset !== after.viewportPreset) {
      fields.push({
        field: "viewportPreset",
        before: before.viewportPreset,
        after: after.viewportPreset,
        summary: `viewport preset: ${before.viewportPreset} → ${after.viewportPreset}`,
      });
    }
    if (before.viewportWidth !== after.viewportWidth || before.viewportHeight !== after.viewportHeight) {
      fields.push({
        field: "viewportSize",
        before: { viewportWidth: before.viewportWidth, viewportHeight: before.viewportHeight },
        after: { viewportWidth: after.viewportWidth, viewportHeight: after.viewportHeight },
        summary: `viewport: ${before.viewportWidth}×${before.viewportHeight} → ${after.viewportWidth}×${after.viewportHeight}`,
      });
    }
    if (Boolean(before.aspectLocked) !== Boolean(after.aspectLocked)) {
      fields.push({
        field: "aspectLocked",
        before: Boolean(before.aspectLocked),
        after: Boolean(after.aspectLocked),
        summary: `aspect ratio lock: ${before.aspectLocked ? "locked" : "unlocked"} → ${after.aspectLocked ? "locked" : "unlocked"}`,
      });
    }
    if ((before.renderMode ?? "auto") !== (after.renderMode ?? "auto")) {
      fields.push({
        field: "renderMode",
        before: before.renderMode ?? "auto",
        after: after.renderMode ?? "auto",
        summary: `render mode: ${before.renderMode ?? "auto"} → ${after.renderMode ?? "auto"}`,
      });
    }
    if (fields.length === 0 && before.revision !== after.revision) {
      fields.push({
        field: "revision",
        before: before.revision,
        after: after.revision,
        summary: `reloaded preview (rev ${before.revision} → rev ${after.revision})`,
      });
    }
  }

  return fields;
}

function diffGroupFields(before: CanvasGroup, after: CanvasGroup): FieldChange[] {
  const fields: FieldChange[] = [];
  if (before.title !== after.title) {
    fields.push({
      field: "title",
      before: before.title,
      after: after.title,
      summary: `title: "${before.title}" → "${after.title}"`,
    });
  }
  if (before.description !== after.description) {
    const diff = buildCompactLineDiff(before.description, after.description, 16);
    fields.push({
      field: "description",
      before: before.description,
      after: after.description,
      summary: `shared context updated (+${diff.added}/-${diff.removed} lines)`,
      diffText: diff.diffText,
    });
  }
  if (before.color !== after.color) {
    fields.push({
      field: "color",
      before: before.color,
      after: after.color,
      summary: `color: ${before.color} → ${after.color}`,
    });
  }
  if (Math.round(before.x) !== Math.round(after.x) || Math.round(before.y) !== Math.round(after.y)) {
    fields.push({
      field: "position",
      before: { x: before.x, y: before.y },
      after: { x: after.x, y: after.y },
      summary: `position: (${Math.round(before.x)}, ${Math.round(before.y)}) → (${Math.round(after.x)}, ${Math.round(after.y)})`,
    });
  }
  if (Math.round(before.width) !== Math.round(after.width) || Math.round(before.height) !== Math.round(after.height)) {
    fields.push({
      field: "size",
      before: { width: before.width, height: before.height },
      after: { width: after.width, height: after.height },
      summary: `size: ${Math.round(before.width)}×${Math.round(before.height)} → ${Math.round(after.width)}×${Math.round(after.height)}`,
    });
  }
  if (before.collapsed !== after.collapsed) {
    fields.push({
      field: "collapsed",
      before: before.collapsed,
      after: after.collapsed,
      summary: after.collapsed ? "collapsed group" : "expanded group",
    });
  }
  return fields;
}

function diffThreadFields(before: CommentThread, after: CommentThread): FieldChange[] {
  const fields: FieldChange[] = [];
  if (before.status !== after.status) {
    fields.push({
      field: "status",
      before: before.status,
      after: after.status,
      summary: `status: ${before.status} → ${after.status}`,
    });
  }
  if (JSON.stringify(before.anchor) !== JSON.stringify(after.anchor)) {
    fields.push({
      field: "anchor",
      before: before.anchor,
      after: after.anchor,
      summary: "moved pin anchor",
    });
  }
  if (before.messages.length !== after.messages.length) {
    const beforeIds = new Set(before.messages.map((m) => m.id));
    const added = after.messages.filter((m) => !beforeIds.has(m.id));
    const afterIds = new Set(after.messages.map((m) => m.id));
    const removed = before.messages.filter((m) => !afterIds.has(m.id));
    if (added.length > 0) {
      const latest = added[added.length - 1];
      fields.push({
        field: "messages",
        before: before.messages.length,
        after: after.messages.length,
        summary: `reply by ${latest.authorName}: "${truncateText(latest.body, 80)}"`,
      });
    } else if (removed.length > 0) {
      fields.push({
        field: "messages",
        before: before.messages.length,
        after: after.messages.length,
        summary: `removed ${removed.length} comment message${removed.length === 1 ? "" : "s"}`,
      });
    }
  }
  return fields;
}

function diffFocusSessionFields(before: FocusSession, after: FocusSession): FieldChange[] {
  const fields: FieldChange[] = [];
  if (before.name !== after.name) {
    fields.push({
      field: "name",
      before: before.name,
      after: after.name,
      summary: `name: "${before.name}" → "${after.name}"`,
    });
  }
  if (before.color !== after.color) {
    fields.push({
      field: "color",
      before: before.color,
      after: after.color,
      summary: `color: ${before.color} → ${after.color}`,
    });
  }
  if (before.note !== after.note) {
    fields.push({
      field: "note",
      before: before.note,
      after: after.note,
      summary: `focus cue: "${truncateText(before.note || "(empty)", 40)}" → "${truncateText(after.note || "(empty)", 40)}"`,
    });
  }
  if (before.restrictionMode !== after.restrictionMode) {
    fields.push({
      field: "restrictionMode",
      before: before.restrictionMode,
      after: after.restrictionMode,
      summary: `sandbox mode: ${before.restrictionMode} → ${after.restrictionMode}`,
    });
  }
  if (before.allowCreate !== after.allowCreate) {
    fields.push({
      field: "allowCreate",
      before: before.allowCreate,
      after: after.allowCreate,
      summary: `allow create: ${before.allowCreate ? "on" : "off"} → ${after.allowCreate ? "on" : "off"}`,
    });
  }
  if (before.exclusiveWriteLock !== after.exclusiveWriteLock) {
    fields.push({
      field: "exclusiveWriteLock",
      before: before.exclusiveWriteLock,
      after: after.exclusiveWriteLock,
      summary: `exclusive write-lock: ${before.exclusiveWriteLock ? "on" : "off"} → ${after.exclusiveWriteLock ? "on" : "off"}`,
    });
  }
  if ((before.assignedAgent ?? null) !== (after.assignedAgent ?? null)) {
    fields.push({
      field: "assignedAgent",
      before: before.assignedAgent ?? null,
      after: after.assignedAgent ?? null,
      summary: `assigned agent: ${before.assignedAgent || "unassigned"} → ${after.assignedAgent || "unassigned"}`,
    });
  }
  const beforeNodes = new Set(before.nodeIds);
  const afterNodes = new Set(after.nodeIds);
  const addedNodes = after.nodeIds.filter((id) => !beforeNodes.has(id));
  const removedNodes = before.nodeIds.filter((id) => !afterNodes.has(id));
  if (addedNodes.length > 0 || removedNodes.length > 0) {
    const parts: string[] = [];
    if (addedNodes.length > 0) parts.push(`+${addedNodes.length} node${addedNodes.length === 1 ? "" : "s"}`);
    if (removedNodes.length > 0) parts.push(`-${removedNodes.length} node${removedNodes.length === 1 ? "" : "s"}`);
    fields.push({
      field: "nodeIds",
      before: before.nodeIds,
      after: after.nodeIds,
      summary: `focused nodes (${parts.join(", ")})`,
    });
  }

  const beforeGroups = new Set(before.groupIds);
  const afterGroups = new Set(after.groupIds);
  const addedGroups = after.groupIds.filter((id) => !beforeGroups.has(id));
  const removedGroups = before.groupIds.filter((id) => !afterGroups.has(id));
  if (addedGroups.length > 0 || removedGroups.length > 0) {
    const parts: string[] = [];
    if (addedGroups.length > 0) parts.push(`+${addedGroups.length} group${addedGroups.length === 1 ? "" : "s"}`);
    if (removedGroups.length > 0) parts.push(`-${removedGroups.length} group${removedGroups.length === 1 ? "" : "s"}`);
    fields.push({
      field: "groupIds",
      before: before.groupIds,
      after: after.groupIds,
      summary: `focused groups (${parts.join(", ")})`,
    });
  }

  return fields;
}

export function computeDocumentChanges(before: CanvasDocument, after: CanvasDocument): EntityChange[] {
  const changes: EntityChange[] = [];

  if (before.name !== after.name) {
    changes.push({
      entityKind: "canvas",
      entityId: after.id,
      entityTitle: after.name,
      operation: "updated",
      fields: [
        {
          field: "name",
          before: before.name,
          after: after.name,
          summary: `board name: "${before.name}" → "${after.name}"`,
        },
      ],
      before: { name: before.name },
      after: { name: after.name },
    });
  }

  // Groups
  const beforeGroups = new Map(before.groups.map((g) => [g.id, g]));
  const afterGroups = new Map(after.groups.map((g) => [g.id, g]));

  for (const [id, afterG] of afterGroups) {
    const beforeG = beforeGroups.get(id);
    if (!beforeG) {
      changes.push({
        entityKind: "group",
        entityId: id,
        entityTitle: afterG.title,
        operation: "created",
        fields: [
          {
            field: "group",
            before: null,
            after: { title: afterG.title, color: afterG.color },
            summary: `created group "${afterG.title}" (${afterG.color})`,
          },
        ],
        before: null,
        after: structuredClone(afterG),
      });
    } else {
      const fields = diffGroupFields(beforeG, afterG);
      if (fields.length > 0) {
        changes.push({
          entityKind: "group",
          entityId: id,
          entityTitle: afterG.title,
          operation: "updated",
          fields,
          before: structuredClone(beforeG),
          after: structuredClone(afterG),
        });
      }
    }
  }
  for (const [id, beforeG] of beforeGroups) {
    if (!afterGroups.has(id)) {
      changes.push({
        entityKind: "group",
        entityId: id,
        entityTitle: beforeG.title,
        operation: "deleted",
        fields: [
          {
            field: "group",
            before: { title: beforeG.title },
            after: null,
            summary: `deleted/ungrouped "${beforeG.title}"`,
          },
        ],
        before: structuredClone(beforeG),
        after: null,
      });
    }
  }

  // Nodes
  const beforeNodes = new Map(before.nodes.map((n) => [n.id, n]));
  const afterNodes = new Map(after.nodes.map((n) => [n.id, n]));

  for (const [id, afterN] of afterNodes) {
    const beforeN = beforeNodes.get(id);
    if (!beforeN) {
      changes.push({
        entityKind: "node",
        entityId: id,
        entityTitle: afterN.title,
        operation: "created",
        fields: [
          {
            field: "node",
            before: null,
            after: { type: afterN.type, title: afterN.title },
            summary: `added ${afterN.type} "${afterN.title}" at (${Math.round(afterN.x)}, ${Math.round(afterN.y)})`,
          },
        ],
        before: null,
        after: structuredClone(afterN),
      });
    } else {
      const fields = diffNodeFields(beforeN, afterN);
      if (fields.length > 0) {
        changes.push({
          entityKind: "node",
          entityId: id,
          entityTitle: afterN.title,
          operation: "updated",
          fields,
          before: structuredClone(beforeN),
          after: structuredClone(afterN),
        });
      }
    }
  }
  for (const [id, beforeN] of beforeNodes) {
    if (!afterNodes.has(id)) {
      changes.push({
        entityKind: "node",
        entityId: id,
        entityTitle: beforeN.title,
        operation: "deleted",
        fields: [
          {
            field: "node",
            before: { type: beforeN.type, title: beforeN.title },
            after: null,
            summary: `deleted ${beforeN.type} "${beforeN.title}"`,
          },
        ],
        before: structuredClone(beforeN),
        after: null,
      });
    }
  }

  // Comment Threads
  const beforeThreads = new Map(before.threads.map((t) => [t.id, t]));
  const afterThreads = new Map(after.threads.map((t) => [t.id, t]));

  for (const [id, afterT] of afterThreads) {
    const beforeT = beforeThreads.get(id);
    const pinTitle = `Pin #${afterT.pinNumber}`;
    if (!beforeT) {
      const firstBody = afterT.messages[0]?.body ?? "";
      changes.push({
        entityKind: "thread",
        entityId: id,
        entityTitle: pinTitle,
        operation: "created",
        fields: [
          {
            field: "thread",
            before: null,
            after: { pinNumber: afterT.pinNumber, body: truncateText(firstBody, 80) },
            summary: `created ${pinTitle}: "${truncateText(firstBody, 80)}"`,
          },
        ],
        before: null,
        after: structuredClone(afterT),
      });
    } else {
      const fields = diffThreadFields(beforeT, afterT);
      if (fields.length > 0) {
        changes.push({
          entityKind: "thread",
          entityId: id,
          entityTitle: pinTitle,
          operation: "updated",
          fields,
          before: structuredClone(beforeT),
          after: structuredClone(afterT),
        });
      }
    }
  }
  for (const [id, beforeT] of beforeThreads) {
    if (!afterThreads.has(id)) {
      const pinTitle = `Pin #${beforeT.pinNumber}`;
      changes.push({
        entityKind: "thread",
        entityId: id,
        entityTitle: pinTitle,
        operation: "deleted",
        fields: [
          {
            field: "thread",
            before: { pinNumber: beforeT.pinNumber },
            after: null,
            summary: `deleted ${pinTitle}`,
          },
        ],
        before: structuredClone(beforeT),
        after: null,
      });
    }
  }

  // Focus Sessions
  const beforeSessions = new Map((before.focusSessions ?? []).map((s) => [s.id, s]));
  const afterSessions = new Map((after.focusSessions ?? []).map((s) => [s.id, s]));

  for (const [id, afterS] of afterSessions) {
    const beforeS = beforeSessions.get(id);
    if (!beforeS) {
      changes.push({
        entityKind: "focus",
        entityId: id,
        entityTitle: afterS.name,
        operation: "created",
        fields: [
          {
            field: "focusSession",
            before: null,
            after: { name: afterS.name, restrictionMode: afterS.restrictionMode },
            summary: `created focus session "${afterS.name}" (${afterS.restrictionMode})`,
          },
        ],
        before: null,
        after: structuredClone(afterS),
      });
    } else {
      const fields = diffFocusSessionFields(beforeS, afterS);
      if (fields.length > 0) {
        changes.push({
          entityKind: "focus",
          entityId: id,
          entityTitle: afterS.name,
          operation: "updated",
          fields,
          before: structuredClone(beforeS),
          after: structuredClone(afterS),
        });
      }
    }
  }
  for (const [id, beforeS] of beforeSessions) {
    if (!afterSessions.has(id)) {
      changes.push({
        entityKind: "focus",
        entityId: id,
        entityTitle: beforeS.name,
        operation: "deleted",
        fields: [
          {
            field: "focusSession",
            before: { name: beforeS.name },
            after: null,
            summary: `deleted focus session "${beforeS.name}"`,
          },
        ],
        before: structuredClone(beforeS),
        after: null,
      });
    }
  }

  return changes;
}

export function buildChangeDocumentation(
  action: HistoryActionType,
  changes: EntityChange[],
  overrideSummary?: string,
): { summary: string; details: string } {
  const detailLines: string[] = [];
  for (const ch of changes) {
    const verb = ch.operation === "created" ? "Created" : ch.operation === "deleted" ? "Deleted" : "Updated";
    if (ch.fields.length === 1) {
      detailLines.push(`- ${verb} ${ch.entityKind} "${ch.entityTitle}": ${ch.fields[0].summary}`);
    } else {
      detailLines.push(`- ${verb} ${ch.entityKind} "${ch.entityTitle}":`);
      for (const f of ch.fields) {
        detailLines.push(`  - ${f.summary}`);
      }
    }
  }

  let summary = overrideSummary?.trim();
  if (!summary) {
    if (changes.length === 0) {
      summary = action === "checkpoint:created" ? "Saved checkpoint" : "Canvas state snapshot";
    } else if (changes.length === 1) {
      const c = changes[0];
      if (c.operation === "created" || c.operation === "deleted") {
        summary = c.fields[0]?.summary
          ? c.fields[0].summary.charAt(0).toUpperCase() + c.fields[0].summary.slice(1)
          : `${c.operation} ${c.entityKind} "${c.entityTitle}"`;
      } else {
        const fieldList = c.fields.map((f) => f.summary).slice(0, 2).join("; ");
        summary = `Updated ${c.entityKind} "${c.entityTitle}" (${fieldList}${c.fields.length > 2 ? `, +${c.fields.length - 2} more` : ""})`;
      }
    } else {
      const primary = changes.find((c) => c.entityKind !== "focus") ?? changes[0];
      const others = changes.length - 1;
      const verb = primary.operation === "created" ? "Added" : primary.operation === "deleted" ? "Deleted" : "Updated";
      summary = `${verb} ${primary.entityKind} "${primary.entityTitle}" (+${others} related change${others === 1 ? "" : "s"})`;
    }
  }

  return {
    summary,
    details: detailLines.join("\n"),
  };
}

function collectAssetFilenamesFromDoc(doc: CanvasDocument): Set<string> {
  const files = new Set<string>();
  for (const node of doc.nodes) {
    if (node.type === "image" || node.type === "video") {
      files.add(path.basename(node.assetUrl));
    }
    if (node.type === "video" && node.posterUrl) {
      files.add(path.basename(node.posterUrl));
    }
  }
  return files;
}

export interface RevertSkippedConflict {
  entityKind: HistoryEntityKind;
  entityId: string;
  entityTitle: string;
  field: string;
  reason: string;
}

export interface BuiltRevertResult {
  nextDoc: CanvasDocument;
  affectedWebPreviewIds: string[];
  assetsToRestore: string[];
  assetsToArchive: string[];
  summary: string;
  skippedConflicts: RevertSkippedConflict[];
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined);
  const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, key)) return false;
    if (!deepEqual(objA[key], objB[key])) return false;
  }
  return true;
}

export function buildFullRevertDocument(
  currentDoc: CanvasDocument,
  targetSnapshot: CanvasDocument,
  targetVersion: number,
  options?: { includeFocus?: boolean },
): BuiltRevertResult {
  const restored = structuredClone(targetSnapshot);
  restored.nextPinNumber = Math.max(currentDoc.nextPinNumber, restored.nextPinNumber);

  if (!options?.includeFocus) {
    const validNodeIds = new Set(restored.nodes.map((n) => n.id));
    const validGroupIds = new Set(restored.groups.map((g) => g.id));
    restored.focusSessions = structuredClone(currentDoc.focusSessions).map((s) => ({
      ...s,
      nodeIds: s.nodeIds.filter((id) => validNodeIds.has(id)),
      groupIds: s.groupIds.filter((id) => validGroupIds.has(id)),
    }));
    restored.activeFocusSessionId = currentDoc.activeFocusSessionId;
  }

  const currentById = new Map(currentDoc.nodes.map((n) => [n.id, n]));
  const affectedWebPreviewIds: string[] = [];

  for (const node of restored.nodes) {
    if (node.type !== "web-preview") continue;
    const prev = currentById.get(node.id);
    if (
      !prev ||
      prev.type !== "web-preview" ||
      JSON.stringify(prev.source) !== JSON.stringify(node.source) ||
      prev.viewportWidth !== node.viewportWidth ||
      prev.viewportHeight !== node.viewportHeight
    ) {
      node.revision = Math.max(prev?.type === "web-preview" ? prev.revision : 0, node.revision || 1) + 1;
      affectedWebPreviewIds.push(node.id);
    }
  }
  for (const prev of currentDoc.nodes) {
    if (prev.type === "web-preview" && !restored.nodes.some((n) => n.id === prev.id)) {
      affectedWebPreviewIds.push(prev.id);
    }
  }

  const currentAssets = collectAssetFilenamesFromDoc(currentDoc);
  const restoredAssets = collectAssetFilenamesFromDoc(restored);
  const assetsToRestore = Array.from(restoredAssets).filter((f) => !currentAssets.has(f));
  const assetsToArchive = Array.from(currentAssets).filter((f) => !restoredAssets.has(f));

  return {
    nextDoc: restored,
    affectedWebPreviewIds: Array.from(new Set(affectedWebPreviewIds)),
    assetsToRestore,
    assetsToArchive,
    summary: `Restored full board to v${targetVersion}`,
    skippedConflicts: [],
  };
}

function applyNodeFieldUndo(
  target: CanvasNode,
  before: CanvasNode,
  after: CanvasNode | null,
  fields: FieldChange[],
  skippedConflicts: RevertSkippedConflict[],
): boolean {
  let previewChanged = false;
  let anyApplied = false;

  const recordConflict = (field: string) => {
    skippedConflicts.push({
      entityKind: "node",
      entityId: target.id,
      entityTitle: target.title,
      field,
      reason: `Field "${field}" was modified by a later edit and was preserved instead of overwritten.`,
    });
  };

  for (const f of fields) {
    switch (f.field) {
      case "title":
        if (after && !deepEqual(target.title, after.title)) {
          recordConflict("title");
        } else {
          target.title = before.title;
          anyApplied = true;
        }
        break;
      case "description":
        if (after && !deepEqual(target.description, after.description)) {
          recordConflict("description");
        } else {
          target.description = before.description;
          anyApplied = true;
        }
        break;
      case "position":
        if (
          after &&
          !deepEqual(
            { x: Math.round(target.x), y: Math.round(target.y) },
            { x: Math.round(after.x), y: Math.round(after.y) },
          )
        ) {
          recordConflict("position");
        } else {
          target.x = before.x;
          target.y = before.y;
          anyApplied = true;
        }
        break;
      case "size":
        if (
          after &&
          !deepEqual(
            { width: Math.round(target.width), height: Math.round(target.height) },
            { width: Math.round(after.width), height: Math.round(after.height) },
          )
        ) {
          recordConflict("size");
        } else {
          target.width = before.width;
          target.height = before.height;
          anyApplied = true;
        }
        break;
      case "groupId":
        if (after && !deepEqual(target.groupId ?? null, after.groupId ?? null)) {
          recordConflict("groupId");
        } else {
          target.groupId = before.groupId ?? null;
          anyApplied = true;
        }
        break;
      case "crop":
        if (target.type === "image" && before.type === "image") {
          const afterCrop = after && after.type === "image" ? normalizeImageCrop(after.crop) : undefined;
          if (after && after.type === "image" && !deepEqual(normalizeImageCrop(target.crop), afterCrop)) {
            recordConflict("crop");
          } else {
            target.crop = before.crop ? structuredClone(before.crop) : null;
            anyApplied = true;
          }
        }
        break;
      case "content":
        if (target.type === "note" && before.type === "note") {
          if (after && after.type === "note" && !deepEqual(target.content, after.content)) {
            recordConflict("content");
          } else {
            target.content = before.content;
            anyApplied = true;
          }
        }
        break;
      case "color":
        if (target.type === "note" && before.type === "note") {
          if (after && after.type === "note" && !deepEqual(target.color, after.color)) {
            recordConflict("color");
          } else {
            target.color = before.color;
            anyApplied = true;
          }
        }
        break;
      case "loop":
        if (target.type === "video" && before.type === "video") {
          if (after && after.type === "video" && !deepEqual(target.loop, after.loop)) {
            recordConflict("loop");
          } else {
            target.loop = before.loop;
            anyApplied = true;
          }
        }
        break;
      case "muted":
        if (target.type === "video" && before.type === "video") {
          if (after && after.type === "video" && !deepEqual(target.muted, after.muted)) {
            recordConflict("muted");
          } else {
            target.muted = before.muted;
            anyApplied = true;
          }
        }
        break;
      case "source":
        if (target.type === "web-preview" && before.type === "web-preview") {
          if (after && after.type === "web-preview" && !deepEqual(target.source, after.source)) {
            recordConflict("source");
          } else {
            target.source = structuredClone(before.source);
            previewChanged = true;
            anyApplied = true;
          }
        }
        break;
      case "source.url":
        if (target.type === "web-preview" && before.type === "web-preview") {
          if (target.source.kind !== "url" || before.source.kind !== "url") {
            recordConflict("source.url");
          } else if (
            after &&
            after.type === "web-preview" &&
            (after.source.kind !== "url" || !deepEqual(target.source.url, after.source.url))
          ) {
            recordConflict("source.url");
          } else {
            target.source.url = before.source.url;
            previewChanged = true;
            anyApplied = true;
          }
        }
        break;
      case "source.html":
        if (target.type === "web-preview" && before.type === "web-preview") {
          if (target.source.kind !== "html" || before.source.kind !== "html") {
            recordConflict("source.html");
          } else if (
            after &&
            after.type === "web-preview" &&
            (after.source.kind !== "html" || !deepEqual(target.source.html, after.source.html))
          ) {
            recordConflict("source.html");
          } else {
            target.source = {
              ...target.source,
              html: before.source.html,
            };
            previewChanged = true;
            anyApplied = true;
          }
        }
        break;
      case "source.css":
        if (target.type === "web-preview" && before.type === "web-preview") {
          if (target.source.kind !== "html" || before.source.kind !== "html") {
            recordConflict("source.css");
          } else if (
            after &&
            after.type === "web-preview" &&
            (after.source.kind !== "html" || !deepEqual(target.source.css ?? "", after.source.css ?? ""))
          ) {
            recordConflict("source.css");
          } else {
            target.source = {
              ...target.source,
              css: before.source.css,
            };
            previewChanged = true;
            anyApplied = true;
          }
        }
        break;
      case "viewportPreset":
        if (target.type === "web-preview" && before.type === "web-preview") {
          if (after && after.type === "web-preview" && !deepEqual(target.viewportPreset, after.viewportPreset)) {
            recordConflict("viewportPreset");
          } else {
            target.viewportPreset = before.viewportPreset;
            previewChanged = true;
            anyApplied = true;
          }
        }
        break;
      case "viewportSize":
        if (target.type === "web-preview" && before.type === "web-preview") {
          if (
            after &&
            after.type === "web-preview" &&
            !deepEqual(
              { viewportWidth: target.viewportWidth, viewportHeight: target.viewportHeight },
              { viewportWidth: after.viewportWidth, viewportHeight: after.viewportHeight },
            )
          ) {
            recordConflict("viewportSize");
          } else {
            target.viewportWidth = before.viewportWidth;
            target.viewportHeight = before.viewportHeight;
            previewChanged = true;
            anyApplied = true;
          }
        }
        break;
      case "aspectLocked":
        if (target.type === "web-preview" && before.type === "web-preview") {
          if (
            after &&
            after.type === "web-preview" &&
            !deepEqual(Boolean(target.aspectLocked), Boolean(after.aspectLocked))
          ) {
            recordConflict("aspectLocked");
          } else {
            target.aspectLocked = before.aspectLocked;
            anyApplied = true;
          }
        }
        break;
      case "renderMode":
        if (target.type === "web-preview" && before.type === "web-preview") {
          if (
            after &&
            after.type === "web-preview" &&
            !deepEqual(target.renderMode ?? "auto", after.renderMode ?? "auto")
          ) {
            recordConflict("renderMode");
          } else {
            target.renderMode = before.renderMode;
            anyApplied = true;
          }
        }
        break;
      default:
        break;
    }
  }
  if (previewChanged && target.type === "web-preview") {
    target.revision = (target.revision || 1) + 1;
  }
  if (anyApplied) {
    target.updatedAt = new Date().toISOString();
  }
  return previewChanged;
}

function applyGroupFieldUndo(
  target: CanvasGroup,
  before: CanvasGroup,
  after: CanvasGroup | null,
  fields: FieldChange[],
  skippedConflicts: RevertSkippedConflict[],
): void {
  let anyApplied = false;
  const recordConflict = (field: string) => {
    skippedConflicts.push({
      entityKind: "group",
      entityId: target.id,
      entityTitle: target.title,
      field,
      reason: `Field "${field}" was modified by a later edit and was preserved instead of overwritten.`,
    });
  };

  for (const f of fields) {
    switch (f.field) {
      case "title":
        if (after && !deepEqual(target.title, after.title)) {
          recordConflict("title");
        } else {
          target.title = before.title;
          anyApplied = true;
        }
        break;
      case "description":
        if (after && !deepEqual(target.description, after.description)) {
          recordConflict("description");
        } else {
          target.description = before.description;
          anyApplied = true;
        }
        break;
      case "color":
        if (after && !deepEqual(target.color, after.color)) {
          recordConflict("color");
        } else {
          target.color = before.color;
          anyApplied = true;
        }
        break;
      case "position":
        if (
          after &&
          !deepEqual(
            { x: Math.round(target.x), y: Math.round(target.y) },
            { x: Math.round(after.x), y: Math.round(after.y) },
          )
        ) {
          recordConflict("position");
        } else {
          target.x = before.x;
          target.y = before.y;
          anyApplied = true;
        }
        break;
      case "size":
        if (
          after &&
          !deepEqual(
            { width: Math.round(target.width), height: Math.round(target.height) },
            { width: Math.round(after.width), height: Math.round(after.height) },
          )
        ) {
          recordConflict("size");
        } else {
          target.width = before.width;
          target.height = before.height;
          anyApplied = true;
        }
        break;
      case "collapsed":
        if (after && !deepEqual(target.collapsed, after.collapsed)) {
          recordConflict("collapsed");
        } else {
          target.collapsed = before.collapsed;
          anyApplied = true;
        }
        break;
      default:
        break;
    }
  }
  if (anyApplied) {
    target.updatedAt = new Date().toISOString();
  }
}

function applyThreadFieldUndo(
  target: CommentThread,
  before: CommentThread,
  after: CommentThread | null,
  fields: FieldChange[],
  skippedConflicts: RevertSkippedConflict[],
): void {
  let anyApplied = false;
  const recordConflict = (field: string) => {
    skippedConflicts.push({
      entityKind: "thread",
      entityId: target.id,
      entityTitle: `Pin #${target.pinNumber}`,
      field,
      reason: `Field "${field}" was modified by a later edit and was preserved instead of overwritten.`,
    });
  };

  for (const f of fields) {
    if (f.field === "status") {
      if (after && !deepEqual(target.status, after.status)) {
        recordConflict("status");
      } else {
        target.status = before.status;
        anyApplied = true;
      }
    } else if (f.field === "anchor") {
      if (after && !deepEqual(target.anchor, after.anchor)) {
        recordConflict("anchor");
      } else {
        target.anchor = structuredClone(before.anchor);
        anyApplied = true;
      }
    } else if (f.field === "messages" && after) {
      const beforeIds = new Set(before.messages.map((m) => m.id));
      const addedIds = new Set(after.messages.filter((m) => !beforeIds.has(m.id)).map((m) => m.id));
      if (addedIds.size > 0) {
        const nextMsgs = target.messages.filter((m) => !addedIds.has(m.id));
        if (nextMsgs.length !== target.messages.length) {
          target.messages = nextMsgs;
          anyApplied = true;
        }
      } else if (!deepEqual(target.messages, after.messages)) {
        recordConflict("messages");
      } else {
        target.messages = structuredClone(before.messages);
        anyApplied = true;
      }
    }
  }
  if (anyApplied) {
    target.updatedAt = new Date().toISOString();
  }
}

function getNodeChangesSinceCreation(live: CanvasNode, created: CanvasNode): string[] {
  const changed: string[] = [];
  if (!deepEqual(live.title, created.title)) changed.push("title");
  if (!deepEqual(live.description, created.description)) changed.push("description");
  if (
    !deepEqual(
      { x: Math.round(live.x), y: Math.round(live.y) },
      { x: Math.round(created.x), y: Math.round(created.y) },
    )
  ) {
    changed.push("position");
  }
  if (
    !deepEqual(
      { width: Math.round(live.width), height: Math.round(live.height) },
      { width: Math.round(created.width), height: Math.round(created.height) },
    )
  ) {
    changed.push("size");
  }
  if (!deepEqual(live.groupId ?? null, created.groupId ?? null)) changed.push("groupId");

  if (live.type === "note" && created.type === "note") {
    if (!deepEqual(live.content, created.content)) changed.push("content");
    if (!deepEqual(live.color, created.color)) changed.push("color");
  } else if (live.type === "image" && created.type === "image") {
    if (!deepEqual(normalizeImageCrop(live.crop), normalizeImageCrop(created.crop))) changed.push("crop");
  } else if (live.type === "video" && created.type === "video") {
    if (!deepEqual(live.loop, created.loop)) changed.push("loop");
    if (!deepEqual(live.muted, created.muted)) changed.push("muted");
  } else if (live.type === "web-preview" && created.type === "web-preview") {
    if (!deepEqual(live.source, created.source)) changed.push("source");
    if (!deepEqual(live.viewportPreset, created.viewportPreset)) changed.push("viewportPreset");
    if (
      !deepEqual(
        { width: live.viewportWidth, height: live.viewportHeight },
        { width: created.viewportWidth, height: created.viewportHeight },
      )
    ) {
      changed.push("viewportSize");
    }
    if (!deepEqual(Boolean(live.aspectLocked), Boolean(created.aspectLocked))) changed.push("aspectLocked");
    if (!deepEqual(live.renderMode ?? "auto", created.renderMode ?? "auto")) changed.push("renderMode");
  }
  return changed;
}

function getGroupChangesSinceCreation(live: CanvasGroup, created: CanvasGroup): string[] {
  const changed: string[] = [];
  if (!deepEqual(live.title, created.title)) changed.push("title");
  if (!deepEqual(live.description, created.description)) changed.push("description");
  if (!deepEqual(live.color, created.color)) changed.push("color");
  if (!deepEqual(Boolean(live.collapsed), Boolean(created.collapsed))) changed.push("collapsed");
  if (
    !deepEqual(
      { x: Math.round(live.x), y: Math.round(live.y) },
      { x: Math.round(created.x), y: Math.round(created.y) },
    )
  ) {
    changed.push("position");
  }
  if (
    !deepEqual(
      { width: Math.round(live.width), height: Math.round(live.height) },
      { width: Math.round(created.width), height: Math.round(created.height) },
    )
  ) {
    changed.push("size");
  }
  return changed;
}

function getThreadChangesSinceCreation(live: CommentThread, created: CommentThread): string[] {
  const changed: string[] = [];
  if (!deepEqual(live.status, created.status)) changed.push("status");
  if (!deepEqual(live.messages, created.messages)) changed.push("messages");
  if (!deepEqual(live.anchor, created.anchor)) changed.push("anchor");
  return changed;
}

function getFocusChangesSinceCreation(live: FocusSession, created: FocusSession): string[] {
  const changed: string[] = [];
  if (!deepEqual(live.name, created.name)) changed.push("name");
  if (!deepEqual(live.color, created.color)) changed.push("color");
  if (!deepEqual(live.note, created.note)) changed.push("note");
  if (!deepEqual(live.restrictionMode, created.restrictionMode)) changed.push("restrictionMode");
  if (!deepEqual(live.allowCreate, created.allowCreate)) changed.push("allowCreate");
  if (!deepEqual(live.exclusiveWriteLock, created.exclusiveWriteLock)) changed.push("exclusiveWriteLock");
  if (!deepEqual(live.assignedAgent ?? null, created.assignedAgent ?? null)) changed.push("assignedAgent");
  if (!deepEqual([...live.nodeIds].sort(), [...created.nodeIds].sort())) changed.push("nodeIds");
  if (!deepEqual([...live.groupIds].sort(), [...created.groupIds].sort())) changed.push("groupIds");
  return changed;
}

export function buildSurgicalRevertDocument(
  currentDoc: CanvasDocument,
  targetDetail: CanvasVersionDetail,
  options?: {
    entityKind?: HistoryEntityKind;
    entityId?: string;
    restoreMode?: "undo-change" | "restore-snapshot";
    autoAddRestoredToSessionId?: string | null;
    canSeeSession?: (sessionId: string) => boolean;
  },
): BuiltRevertResult {
  const nextDoc = structuredClone(currentDoc);
  const restoreMode = options?.restoreMode ?? "undo-change";
  const affectedWebPreviewIds = new Set<string>();
  const now = new Date().toISOString();

  if (restoreMode === "restore-snapshot" && options?.entityKind && options?.entityId) {
    const snap = targetDetail.snapshot;
    if (!snap) {
      throw new Error(`Snapshot unavailable for version v${targetDetail.version}`);
    }
    const { entityKind, entityId } = options;
    let label = entityId;

    if (entityKind === "node") {
      const snapNode = snap.nodes.find((n) => n.id === entityId);
      const curIdx = nextDoc.nodes.findIndex((n) => n.id === entityId);
      if (snapNode) {
        const cloned = structuredClone(snapNode);
        label = cloned.title;
        if (cloned.groupId && !nextDoc.groups.some((g) => g.id === cloned.groupId)) {
          cloned.groupId = null;
        }
        if (cloned.type === "web-preview") {
          const prevNode = curIdx !== -1 ? nextDoc.nodes[curIdx] : null;
          cloned.revision = Math.max(prevNode?.type === "web-preview" ? prevNode.revision : 0, cloned.revision || 1) + 1;
          affectedWebPreviewIds.add(cloned.id);
        }
        cloned.updatedAt = now;
        if (curIdx !== -1) {
          nextDoc.nodes[curIdx] = cloned;
        } else {
          nextDoc.nodes.push(cloned);
          if (options.autoAddRestoredToSessionId) {
            const s = nextDoc.focusSessions.find((fs) => fs.id === options.autoAddRestoredToSessionId);
            if (s && !s.nodeIds.includes(cloned.id)) s.nodeIds.push(cloned.id);
          }
        }
      } else if (curIdx !== -1) {
        label = nextDoc.nodes[curIdx].title;
        if (nextDoc.nodes[curIdx].type === "web-preview") affectedWebPreviewIds.add(entityId);
        nextDoc.nodes.splice(curIdx, 1);
        nextDoc.threads = nextDoc.threads.filter(
          (t) => !(t.anchor.kind === "node-point" && t.anchor.nodeId === entityId),
        );
        for (const s of nextDoc.focusSessions) {
          s.nodeIds = s.nodeIds.filter((id) => id !== entityId);
        }
      }
    } else if (entityKind === "group") {
      const snapGroup = snap.groups.find((g) => g.id === entityId);
      const curIdx = nextDoc.groups.findIndex((g) => g.id === entityId);
      if (snapGroup) {
        const cloned = structuredClone(snapGroup);
        label = cloned.title;
        cloned.updatedAt = now;
        if (curIdx !== -1) nextDoc.groups[curIdx] = cloned;
        else {
          nextDoc.groups.push(cloned);
          if (options.autoAddRestoredToSessionId) {
            const s = nextDoc.focusSessions.find((fs) => fs.id === options.autoAddRestoredToSessionId);
            if (s && !s.groupIds.includes(cloned.id)) s.groupIds.push(cloned.id);
          }
        }
      } else if (curIdx !== -1) {
        label = nextDoc.groups[curIdx].title;
        nextDoc.groups.splice(curIdx, 1);
        for (const n of nextDoc.nodes) {
          if (n.groupId === entityId) n.groupId = null;
        }
        for (const s of nextDoc.focusSessions) {
          s.groupIds = s.groupIds.filter((id) => id !== entityId);
        }
      }
    } else if (entityKind === "thread") {
      const snapThread = snap.threads.find((t) => t.id === entityId);
      const curIdx = nextDoc.threads.findIndex((t) => t.id === entityId);
      if (snapThread) {
        label = `Pin #${snapThread.pinNumber}`;
        const cloned = structuredClone(snapThread);
        cloned.updatedAt = now;
        if (curIdx !== -1) nextDoc.threads[curIdx] = cloned;
        else nextDoc.threads.push(cloned);
      } else if (curIdx !== -1) {
        label = `Pin #${nextDoc.threads[curIdx].pinNumber}`;
        nextDoc.threads.splice(curIdx, 1);
      }
    }

    const currentAssets = collectAssetFilenamesFromDoc(currentDoc);
    const nextAssets = collectAssetFilenamesFromDoc(nextDoc);
    return {
      nextDoc,
      affectedWebPreviewIds: Array.from(affectedWebPreviewIds),
      assetsToRestore: Array.from(nextAssets).filter((f) => !currentAssets.has(f)),
      assetsToArchive: Array.from(currentAssets).filter((f) => !nextAssets.has(f)),
      summary: `Restored ${entityKind} "${label}" to v${targetDetail.version}`,
      skippedConflicts: [],
    };
  }

  const skippedConflicts: RevertSkippedConflict[] = [];

  // undo-change mode: invert recorded EntityChange operations from targetDetail
  let selectedChanges = targetDetail.changes.filter((c) => {
    if (options?.entityKind && c.entityKind !== options.entityKind) return false;
    if (options?.entityId && c.entityId !== options.entityId) return false;
    return true;
  });

  // If undoing a node deletion, also restore cascade-deleted threads from the same version
  if (options?.entityKind === "node" && options?.entityId) {
    const isNodeDelete = selectedChanges.some(
      (c) => c.entityKind === "node" && c.entityId === options.entityId && c.operation === "deleted",
    );
    if (isNodeDelete) {
      const cascaded = targetDetail.changes.filter((c) => {
        if (c.entityKind !== "thread" || c.operation !== "deleted" || !c.before) return false;
        const bt = c.before as CommentThread;
        return bt.anchor.kind === "node-point" && bt.anchor.nodeId === options.entityId;
      });
      selectedChanges = [...selectedChanges, ...cascaded];
    }
  }

  // When undoing an entire version, ignore incidental focus pruning changes unless focus was the primary change
  if (!options?.entityKind && !options?.entityId) {
    const hasNonFocus = selectedChanges.some((c) => c.entityKind !== "focus");
    if (hasNonFocus && targetDetail.action !== "focus:updated" && targetDetail.action !== "focus:created" && targetDetail.action !== "focus:deleted") {
      selectedChanges = selectedChanges.filter((c) => c.entityKind !== "focus");
    }
  }

  if (selectedChanges.length === 0) {
    throw new Error(`No matching changes found in v${targetDetail.version} to revert.`);
  }

  // Process groups first (so restored nodes can attach to restored groups), then nodes, then threads, then focus/canvas
  const order: Record<HistoryEntityKind, number> = { canvas: 0, group: 1, node: 2, thread: 3, focus: 4 };
  selectedChanges.sort((a, b) => order[a.entityKind] - order[b.entityKind]);

  const sameVersionCreatedThreadIds = new Set(
    targetDetail.changes
      .filter((c) => c.entityKind === "thread" && c.operation === "created")
      .map((c) => c.entityId),
  );
  const preservedCreatedGroupIds = new Set<string>();

  for (const ch of selectedChanges) {
    if (ch.entityKind === "canvas" && ch.operation === "updated" && ch.before) {
      const prev = ch.before as { name?: string };
      const after = (ch.after as { name?: string } | null) ?? null;
      if (prev.name) {
        if (after?.name !== undefined && !deepEqual(nextDoc.name, after.name)) {
          skippedConflicts.push({
            entityKind: "canvas",
            entityId: nextDoc.id,
            entityTitle: nextDoc.name,
            field: "name",
            reason: `Field "name" was modified by a later edit and was preserved instead of overwritten.`,
          });
        } else {
          nextDoc.name = prev.name;
        }
      }
    } else if (ch.entityKind === "group") {
      if (ch.operation === "created") {
        const liveGroup = nextDoc.groups.find((g) => g.id === ch.entityId);
        if (liveGroup) {
          const createdAfter = (ch.after as CanvasGroup | null) ?? null;
          const changedFields = createdAfter ? getGroupChangesSinceCreation(liveGroup, createdAfter) : [];
          const initialMemberIds = new Set<string>(
            targetDetail.snapshot
              ? targetDetail.snapshot.nodes.filter((n) => n.groupId === ch.entityId).map((n) => n.id)
              : targetDetail.changes
                  .filter((c) => c.entityKind === "node" && (c.after as CanvasNode | null)?.groupId === ch.entityId)
                  .map((c) => c.entityId),
          );
          const addedMembers = nextDoc.nodes.filter(
            (n) => n.groupId === ch.entityId && !initialMemberIds.has(n.id),
          );
          const initialFocusSessionIdsForGroup = new Set<string>(
            targetDetail.snapshot
              ? targetDetail.snapshot.focusSessions
                  .filter((s) => s.groupIds.includes(ch.entityId))
                  .map((s) => s.id)
              : targetDetail.changes
                  .filter(
                    (c) =>
                      c.entityKind === "focus" &&
                      Array.isArray((c.after as FocusSession | null)?.groupIds) &&
                      (c.after as FocusSession).groupIds.includes(ch.entityId),
                  )
                  .map((c) => c.entityId),
          );
          const laterFocusSessionsForGroup = nextDoc.focusSessions.filter(
            (s) => s.groupIds.includes(ch.entityId) && !initialFocusSessionIdsForGroup.has(s.id),
          );
          if (changedFields.length > 0 || addedMembers.length > 0 || laterFocusSessionsForGroup.length > 0) {
            preservedCreatedGroupIds.add(liveGroup.id);
            if (changedFields.length > 0) {
              skippedConflicts.push({
                entityKind: "group",
                entityId: liveGroup.id,
                entityTitle: liveGroup.title,
                field: changedFields.join(", "),
                reason: `Group "${liveGroup.title}" was modified after creation (${changedFields.join(", ")}) and was preserved instead of deleted.`,
              });
            }
            if (addedMembers.length > 0) {
              skippedConflicts.push({
                entityKind: "group",
                entityId: liveGroup.id,
                entityTitle: liveGroup.title,
                field: "members",
                reason: `Group "${liveGroup.title}" contains ${addedMembers.length} member node(s) added after creation and was preserved instead of deleted.`,
              });
            }
            let addedHiddenGroupSessionConflict = false;
            for (const laterSession of laterFocusSessionsForGroup) {
              const visible = options?.canSeeSession ? options.canSeeSession(laterSession.id) : true;
              if (visible) {
                skippedConflicts.push({
                  entityKind: "group",
                  entityId: liveGroup.id,
                  entityTitle: liveGroup.title,
                  field: "focusSessions",
                  reason: `Group "${liveGroup.title}" was added to Focus Session "${laterSession.name}" after creation and was preserved instead of deleted.`,
                });
              } else if (!addedHiddenGroupSessionConflict) {
                addedHiddenGroupSessionConflict = true;
                skippedConflicts.push({
                  entityKind: "group",
                  entityId: liveGroup.id,
                  entityTitle: liveGroup.title,
                  field: "focusSessions",
                  reason: "Entity is referenced by another Focus Session",
                });
              }
            }
          } else {
            nextDoc.groups = nextDoc.groups.filter((g) => g.id !== ch.entityId);
            for (const n of nextDoc.nodes) {
              if (n.groupId === ch.entityId) n.groupId = null;
            }
            for (const s of nextDoc.focusSessions) {
              s.groupIds = s.groupIds.filter((id) => id !== ch.entityId);
            }
          }
        }
      } else if (ch.operation === "deleted" && ch.before) {
        const restoredGroup = structuredClone(ch.before as CanvasGroup);
        restoredGroup.updatedAt = now;
        if (!nextDoc.groups.some((g) => g.id === restoredGroup.id)) {
          nextDoc.groups.push(restoredGroup);
        }
        if (options?.autoAddRestoredToSessionId) {
          const s = nextDoc.focusSessions.find((fs) => fs.id === options.autoAddRestoredToSessionId);
          if (s && !s.groupIds.includes(restoredGroup.id)) s.groupIds.push(restoredGroup.id);
        }
      } else if (ch.operation === "updated" && ch.before) {
        const live = nextDoc.groups.find((g) => g.id === ch.entityId);
        if (live) {
          applyGroupFieldUndo(
            live,
            ch.before as CanvasGroup,
            (ch.after as CanvasGroup | null) ?? null,
            ch.fields,
            skippedConflicts,
          );
        }
      }
    } else if (ch.entityKind === "node") {
      if (ch.operation === "created") {
        const existing = nextDoc.nodes.find((n) => n.id === ch.entityId);
        if (existing) {
          const createdAfter = (ch.after as CanvasNode | null) ?? null;
          const changedFields = createdAfter ? getNodeChangesSinceCreation(existing, createdAfter) : [];
          const laterThreads = nextDoc.threads.filter(
            (t) =>
              t.anchor.kind === "node-point" &&
              t.anchor.nodeId === ch.entityId &&
              !sameVersionCreatedThreadIds.has(t.id),
          );
          const initialFocusSessionIdsForNode = new Set<string>(
            targetDetail.snapshot
              ? targetDetail.snapshot.focusSessions
                  .filter((s) => s.nodeIds.includes(ch.entityId))
                  .map((s) => s.id)
              : targetDetail.changes
                  .filter(
                    (c) =>
                      c.entityKind === "focus" &&
                      Array.isArray((c.after as FocusSession | null)?.nodeIds) &&
                      (c.after as FocusSession).nodeIds.includes(ch.entityId),
                  )
                  .map((c) => c.entityId),
          );
          const laterFocusSessionsForNode = nextDoc.focusSessions.filter(
            (s) => s.nodeIds.includes(ch.entityId) && !initialFocusSessionIdsForNode.has(s.id),
          );
          if (changedFields.length > 0 || laterThreads.length > 0 || laterFocusSessionsForNode.length > 0) {
            if (changedFields.length > 0) {
              skippedConflicts.push({
                entityKind: "node",
                entityId: existing.id,
                entityTitle: existing.title,
                field: changedFields.join(", "),
                reason: `Node "${existing.title}" was modified after creation (${changedFields.join(", ")}) and was preserved instead of deleted.`,
              });
            }
            if (laterThreads.length > 0) {
              skippedConflicts.push({
                entityKind: "node",
                entityId: existing.id,
                entityTitle: existing.title,
                field: "threads",
                reason: `Node "${existing.title}" has ${laterThreads.length} comment thread(s) anchored after creation and was preserved instead of deleted.`,
              });
            }
            let addedHiddenNodeSessionConflict = false;
            for (const laterSession of laterFocusSessionsForNode) {
              const visible = options?.canSeeSession ? options.canSeeSession(laterSession.id) : true;
              if (visible) {
                skippedConflicts.push({
                  entityKind: "node",
                  entityId: existing.id,
                  entityTitle: existing.title,
                  field: "focusSessions",
                  reason: `Node "${existing.title}" was added to Focus Session "${laterSession.name}" after creation and was preserved instead of deleted.`,
                });
              } else if (!addedHiddenNodeSessionConflict) {
                addedHiddenNodeSessionConflict = true;
                skippedConflicts.push({
                  entityKind: "node",
                  entityId: existing.id,
                  entityTitle: existing.title,
                  field: "focusSessions",
                  reason: "Entity is referenced by another Focus Session",
                });
              }
            }
          } else {
            if (existing.type === "web-preview") affectedWebPreviewIds.add(existing.id);
            nextDoc.nodes = nextDoc.nodes.filter((n) => n.id !== ch.entityId);
            nextDoc.threads = nextDoc.threads.filter(
              (t) => !(t.anchor.kind === "node-point" && t.anchor.nodeId === ch.entityId),
            );
            for (const s of nextDoc.focusSessions) {
              s.nodeIds = s.nodeIds.filter((id) => id !== ch.entityId);
            }
          }
        }
      } else if (ch.operation === "deleted" && ch.before) {
        const restoredNode = structuredClone(ch.before as CanvasNode);
        if (restoredNode.groupId && !nextDoc.groups.some((g) => g.id === restoredNode.groupId)) {
          restoredNode.groupId = null;
        }
        if (restoredNode.type === "web-preview") {
          restoredNode.revision = (restoredNode.revision || 1) + 1;
          affectedWebPreviewIds.add(restoredNode.id);
        }
        restoredNode.updatedAt = now;
        if (!nextDoc.nodes.some((n) => n.id === restoredNode.id)) {
          nextDoc.nodes.push(restoredNode);
        }
        if (options?.autoAddRestoredToSessionId) {
          const s = nextDoc.focusSessions.find((fs) => fs.id === options.autoAddRestoredToSessionId);
          if (s && !s.nodeIds.includes(restoredNode.id)) s.nodeIds.push(restoredNode.id);
        }
      } else if (ch.operation === "updated" && ch.before) {
        const live = nextDoc.nodes.find((n) => n.id === ch.entityId);
        if (live) {
          const afterNode = (ch.after as CanvasNode | null) ?? null;
          const isOnlyPreservedGroupAttach =
            ch.fields.length === 1 &&
            ch.fields[0].field === "groupId" &&
            Boolean(afterNode?.groupId && preservedCreatedGroupIds.has(afterNode.groupId));
          if (!isOnlyPreservedGroupAttach) {
            const previewChanged = applyNodeFieldUndo(
              live,
              ch.before as CanvasNode,
              afterNode,
              ch.fields,
              skippedConflicts,
            );
            if (live.groupId && !nextDoc.groups.some((g) => g.id === live.groupId)) {
              live.groupId = null;
            }
            if (previewChanged) affectedWebPreviewIds.add(live.id);
          }
        }
      }
    } else if (ch.entityKind === "thread") {
      if (ch.operation === "created") {
        const liveThread = nextDoc.threads.find((t) => t.id === ch.entityId);
        if (liveThread) {
          const createdAfter = (ch.after as CommentThread | null) ?? null;
          const changedFields = createdAfter ? getThreadChangesSinceCreation(liveThread, createdAfter) : [];
          if (changedFields.length > 0) {
            skippedConflicts.push({
              entityKind: "thread",
              entityId: liveThread.id,
              entityTitle: `Pin #${liveThread.pinNumber}`,
              field: changedFields.join(", "),
              reason: `Comment thread Pin #${liveThread.pinNumber} was modified after creation (${changedFields.join(", ")}) and was preserved instead of deleted.`,
            });
          } else {
            nextDoc.threads = nextDoc.threads.filter((t) => t.id !== ch.entityId);
          }
        }
      } else if (ch.operation === "deleted" && ch.before) {
        const restoredThread = structuredClone(ch.before as CommentThread);
        const anchorValid =
          restoredThread.anchor.kind === "canvas-point" ||
          nextDoc.nodes.some((n) => n.id === (restoredThread.anchor as { nodeId: string }).nodeId);
        if (anchorValid && !nextDoc.threads.some((t) => t.id === restoredThread.id)) {
          restoredThread.updatedAt = now;
          nextDoc.threads.push(restoredThread);
        }
      } else if (ch.operation === "updated" && ch.before) {
        const live = nextDoc.threads.find((t) => t.id === ch.entityId);
        if (live) {
          applyThreadFieldUndo(
            live,
            ch.before as CommentThread,
            (ch.after as CommentThread) ?? null,
            ch.fields,
            skippedConflicts,
          );
        }
      }
    } else if (ch.entityKind === "focus") {
      const validNodeIds = new Set(nextDoc.nodes.map((n) => n.id));
      const validGroupIds = new Set(nextDoc.groups.map((g) => g.id));
      if (ch.operation === "created") {
        const liveSession = nextDoc.focusSessions.find((s) => s.id === ch.entityId);
        if (liveSession) {
          const createdAfter = (ch.after as FocusSession | null) ?? null;
          const changedFields = createdAfter ? getFocusChangesSinceCreation(liveSession, createdAfter) : [];
          if (changedFields.length > 0) {
            skippedConflicts.push({
              entityKind: "focus",
              entityId: liveSession.id,
              entityTitle: liveSession.name,
              field: changedFields.join(", "),
              reason: `Focus session "${liveSession.name}" was modified after creation (${changedFields.join(", ")}) and was preserved instead of deleted.`,
            });
          } else if (nextDoc.focusSessions.length > 1) {
            nextDoc.focusSessions = nextDoc.focusSessions.filter((s) => s.id !== ch.entityId);
            if (nextDoc.activeFocusSessionId === ch.entityId) {
              nextDoc.activeFocusSessionId = nextDoc.focusSessions[0]?.id ?? null;
            }
          }
        }
      } else if (ch.operation === "deleted" && ch.before) {
        const restoredSession = structuredClone(ch.before as FocusSession);
        restoredSession.nodeIds = restoredSession.nodeIds.filter((id) => validNodeIds.has(id));
        restoredSession.groupIds = restoredSession.groupIds.filter((id) => validGroupIds.has(id));
        restoredSession.updatedAt = now;
        if (!nextDoc.focusSessions.some((s) => s.id === restoredSession.id)) {
          nextDoc.focusSessions.push(restoredSession);
        }
      } else if (ch.operation === "updated" && ch.before) {
        const live = nextDoc.focusSessions.find((s) => s.id === ch.entityId);
        const prev = ch.before as FocusSession;
        const after = (ch.after as FocusSession | null) ?? null;
        if (live) {
          let focusApplied = false;
          const recordFocusConflict = (field: string) => {
            skippedConflicts.push({
              entityKind: "focus",
              entityId: live.id,
              entityTitle: live.name,
              field,
              reason: `Field "${field}" was modified by a later edit and was preserved instead of overwritten.`,
            });
          };
          for (const f of ch.fields) {
            switch (f.field) {
              case "name":
                if (after && !deepEqual(live.name, after.name)) recordFocusConflict("name");
                else { live.name = prev.name; focusApplied = true; }
                break;
              case "color":
                if (after && !deepEqual(live.color, after.color)) recordFocusConflict("color");
                else { live.color = prev.color; focusApplied = true; }
                break;
              case "note":
                if (after && !deepEqual(live.note, after.note)) recordFocusConflict("note");
                else { live.note = prev.note; focusApplied = true; }
                break;
              case "restrictionMode":
                if (after && !deepEqual(live.restrictionMode, after.restrictionMode)) recordFocusConflict("restrictionMode");
                else { live.restrictionMode = prev.restrictionMode; focusApplied = true; }
                break;
              case "allowCreate":
                if (after && !deepEqual(live.allowCreate, after.allowCreate)) recordFocusConflict("allowCreate");
                else { live.allowCreate = prev.allowCreate; focusApplied = true; }
                break;
              case "exclusiveWriteLock":
                if (after && !deepEqual(live.exclusiveWriteLock, after.exclusiveWriteLock)) recordFocusConflict("exclusiveWriteLock");
                else { live.exclusiveWriteLock = prev.exclusiveWriteLock; focusApplied = true; }
                break;
              case "assignedAgent":
                if (after && !deepEqual(live.assignedAgent ?? null, after.assignedAgent ?? null)) recordFocusConflict("assignedAgent");
                else { live.assignedAgent = prev.assignedAgent ?? null; focusApplied = true; }
                break;
              case "nodeIds":
                if (after && !deepEqual(live.nodeIds, after.nodeIds)) recordFocusConflict("nodeIds");
                else { live.nodeIds = prev.nodeIds.filter((id) => validNodeIds.has(id)); focusApplied = true; }
                break;
              case "groupIds":
                if (after && !deepEqual(live.groupIds, after.groupIds)) recordFocusConflict("groupIds");
                else { live.groupIds = prev.groupIds.filter((id) => validGroupIds.has(id)); focusApplied = true; }
                break;
              default:
                break;
            }
          }
          if (focusApplied) {
            live.updatedAt = now;
          }
        }
      }
    }
  }

  const currentAssets = collectAssetFilenamesFromDoc(currentDoc);
  const nextAssets = collectAssetFilenamesFromDoc(nextDoc);
  let label =
    options?.entityId && selectedChanges[0]
      ? `Undid v${targetDetail.version} on ${selectedChanges[0].entityKind} "${selectedChanges[0].entityTitle}"`
      : `Undid change v${targetDetail.version} (${targetDetail.summary})`;
  if (skippedConflicts.length > 0) {
    const fieldList = skippedConflicts.map((c) => `${c.entityTitle}.${c.field}`).slice(0, 3).join(", ");
    const extra = skippedConflicts.length > 3 ? ` (+${skippedConflicts.length - 3} more)` : "";
    label += ` — preserved ${skippedConflicts.length} newer edit${skippedConflicts.length === 1 ? "" : "s"} (${fieldList}${extra})`;
  }

  return {
    nextDoc,
    affectedWebPreviewIds: Array.from(affectedWebPreviewIds),
    assetsToRestore: Array.from(nextAssets).filter((f) => !currentAssets.has(f)),
    assetsToArchive: Array.from(currentAssets).filter((f) => !nextAssets.has(f)),
    summary: label,
    skippedConflicts,
  };
}

export class HistoryManager {
  public readonly historyDir: string;
  public readonly archivedAssetsDir: string;
  private readonly indexPath: string;
  private index: HistoryIndexFile;

  constructor(dataDir: string) {
    this.historyDir = path.join(path.resolve(dataDir), "history");
    this.archivedAssetsDir = path.join(this.historyDir, "assets");
    this.indexPath = path.join(this.historyDir, "index.json");
    fs.mkdirSync(this.archivedAssetsDir, { recursive: true });
    this.index = this.loadIndex();
  }

  private versionFilePath(version: number): string {
    return path.join(this.historyDir, `v${String(version).padStart(4, "0")}.json`);
  }

  private writeAtomicJson(filePath: string, data: unknown): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf-8");
    fs.renameSync(tmp, filePath);
  }

  private loadIndex(): HistoryIndexFile {
    if (!fs.existsSync(this.indexPath)) {
      return { nextVersion: 1, entries: [] };
    }
    try {
      const raw = fs.readFileSync(this.indexPath, "utf-8");
      const parsed = JSON.parse(raw) as Partial<HistoryIndexFile>;
      const entries = Array.isArray(parsed.entries) ? parsed.entries : [];
      const maxVer = entries.reduce((acc, e) => Math.max(acc, e.version || 0), 0);
      return {
        nextVersion: typeof parsed.nextVersion === "number" ? Math.max(parsed.nextVersion, maxVer + 1) : maxVer + 1,
        entries,
      };
    } catch {
      return { nextVersion: 1, entries: [] };
    }
  }

  private saveIndex(): void {
    this.writeAtomicJson(this.indexPath, this.index);
  }

  public getLatestVersionNumber(): number {
    if (this.index.entries.length === 0) return 0;
    return this.index.entries[this.index.entries.length - 1].version;
  }

  public getTotalCount(): number {
    return this.index.entries.length;
  }

  public ensureBaseline(doc: CanvasDocument): CanvasVersionSummary {
    if (this.index.entries.length > 0) {
      return structuredClone(this.index.entries[this.index.entries.length - 1]);
    }
    const version = this.index.nextVersion++;
    const timestamp = doc.updatedAt || new Date().toISOString();
    const snapshot = structuredClone(doc);
    snapshot.currentVersion = version;

    const summary: CanvasVersionSummary = {
      version,
      id: nanoid(10),
      timestamp,
      actor: { role: "human", name: "System", focusSessionId: null, focusSessionName: null },
      action: "canvas:init",
      summary: `Initial board snapshot (${doc.nodes.length} items, ${doc.groups.length} groups)`,
      details: `Baseline snapshot for "${doc.name}".`,
      checkpointLabel: "Initial State",
      isCheckpoint: true,
      affectedEntities: [],
      changeCount: 0,
    };

    const detail: CanvasVersionDetail = {
      ...summary,
      changes: [],
      snapshot,
    };

    this.writeAtomicJson(this.versionFilePath(version), detail);
    this.index.entries.push(summary);
    this.saveIndex();
    return structuredClone(summary);
  }

  public recordVersion(params: {
    beforeDoc: CanvasDocument;
    afterDoc: CanvasDocument;
    action: HistoryActionType;
    actor: VersionActor;
    summary?: string;
    details?: string;
    checkpointLabel?: string;
    forceRecord?: boolean;
    revertedFromVersion?: number;
    revertScope?: "full" | "surgical";
    minVersion?: number;
  }): CanvasVersionSummary | null {
    const changes = computeDocumentChanges(params.beforeDoc, params.afterDoc);
    if (changes.length === 0 && !params.forceRecord && !params.checkpointLabel) {
      return null;
    }

    if (params.minVersion !== undefined && this.index.nextVersion < params.minVersion) {
      this.index.nextVersion = params.minVersion;
    }
    const version = this.index.nextVersion++;
    const timestamp = params.afterDoc.updatedAt || new Date().toISOString();
    const docBuilt = buildChangeDocumentation(params.action, changes, params.summary);
    const affectedEntities: AffectedEntityRef[] = changes.map((c) => ({
      kind: c.entityKind,
      id: c.entityId,
      title: c.entityTitle,
      operation: c.operation,
    }));
    const changeCount = changes.reduce((sum, c) => sum + Math.max(1, c.fields.length), 0);

    const snapshot = structuredClone(params.afterDoc);
    snapshot.currentVersion = version;

    const summary: CanvasVersionSummary = {
      version,
      id: nanoid(10),
      timestamp,
      actor: params.actor,
      action: params.action,
      summary: docBuilt.summary,
      details: params.details?.trim() || docBuilt.details,
      ...(params.checkpointLabel ? { checkpointLabel: params.checkpointLabel } : {}),
      isCheckpoint: Boolean(params.checkpointLabel || params.action === "checkpoint:created"),
      ...(params.revertedFromVersion !== undefined ? { revertedFromVersion: params.revertedFromVersion } : {}),
      ...(params.revertScope ? { revertScope: params.revertScope } : {}),
      affectedEntities,
      changeCount,
    };

    const detail: CanvasVersionDetail = {
      ...summary,
      changes,
      snapshot,
    };

    this.writeAtomicJson(this.versionFilePath(version), detail);
    this.index.entries.push(summary);
    this.pruneAndGarbageCollect(snapshot);
    this.saveIndex();
    return structuredClone(summary);
  }

  public listSummaries(filters?: {
    limit?: number;
    offset?: number;
    actorName?: string;
    role?: "human" | "agent";
    focusSessionId?: string;
    entityId?: string;
    checkpointsOnly?: boolean;
  }): { entries: CanvasVersionSummary[]; total: number } {
    // Newest first
    let list = [...this.index.entries].reverse();

    if (filters?.role) {
      list = list.filter((e) => e.actor.role === filters.role);
    }
    if (filters?.actorName) {
      const target = filters.actorName.trim().toLowerCase();
      list = list.filter((e) => e.actor.name.trim().toLowerCase() === target);
    }
    if (filters?.focusSessionId) {
      list = list.filter(
        (e) =>
          e.actor.focusSessionId === filters.focusSessionId ||
          e.affectedEntities.some((ref) => ref.kind === "focus" && ref.id === filters.focusSessionId),
      );
    }
    if (filters?.entityId) {
      list = list.filter((e) => e.affectedEntities.some((ref) => ref.id === filters.entityId));
    }
    if (filters?.checkpointsOnly) {
      list = list.filter((e) => e.isCheckpoint);
    }

    const total = list.length;
    const offset = Math.max(0, filters?.offset ?? 0);
    const limit = Math.max(1, Math.min(200, filters?.limit ?? 60));
    const entries = list.slice(offset, offset + limit).map((e) => structuredClone(e));
    return { entries, total };
  }

  public getAllSummariesNewestFirst(): CanvasVersionSummary[] {
    return [...this.index.entries].reverse().map((e) => structuredClone(e));
  }

  public getVersion(version: number, options?: { includeSnapshot?: boolean }): CanvasVersionDetail | null {
    const filePath = this.versionFilePath(version);
    if (!fs.existsSync(filePath)) return null;
    try {
      const raw = fs.readFileSync(filePath, "utf-8");
      const detail = JSON.parse(raw) as CanvasVersionDetail;
      if (!options?.includeSnapshot) {
        const { snapshot: _omit, ...withoutSnapshot } = detail;
        return withoutSnapshot;
      }
      return detail;
    } catch {
      return null;
    }
  }

  public compareVersions(fromVersion: number, toVersion: number): VersionCompareResult {
    const fromDetail = this.getVersion(fromVersion, { includeSnapshot: true });
    const toDetail = this.getVersion(toVersion, { includeSnapshot: true });
    if (!fromDetail?.snapshot) {
      throw new Error(`Version v${fromVersion} not found`);
    }
    if (!toDetail?.snapshot) {
      throw new Error(`Version v${toVersion} not found`);
    }

    const low = Math.min(fromVersion, toVersion);
    const high = Math.max(fromVersion, toVersion);
    const interveningVersions = this.index.entries
      .filter((e) => e.version > low && e.version <= high)
      .map((e) => structuredClone(e));

    const actors = Array.from(new Set(interveningVersions.map((e) => e.actor.name)));
    const changes = computeDocumentChanges(fromDetail.snapshot, toDetail.snapshot);
    const docBuilt = buildChangeDocumentation(
      "node:updated",
      changes,
      changes.length === 0
        ? `No differences between v${fromVersion} and v${toVersion}`
        : `${changes.length} entit${changes.length === 1 ? "y" : "ies"} changed between v${fromVersion} and v${toVersion}`,
    );

    return {
      fromVersion,
      toVersion,
      fromTimestamp: fromDetail.timestamp,
      toTimestamp: toDetail.timestamp,
      interveningVersions,
      actors,
      changes,
      summary: docBuilt.summary,
      details: docBuilt.details,
    };
  }

  public detectConflicts(windowSize = 50): EntityConflictSummary[] {
    const recent = this.index.entries.slice(-windowSize);
    const map = new Map<
      string,
      {
        entityKind: HistoryEntityKind;
        entityId: string;
        entityTitle: string;
        actors: Set<string>;
        focusSessions: Set<string>;
        versions: number[];
        lastUpdatedAt: string;
      }
    >();

    for (const entry of recent) {
      if (entry.action === "canvas:init" || entry.action === "checkpoint:created") continue;
      const actorKey =
        entry.actor.role === "agent"
          ? `${entry.actor.name}${entry.actor.focusSessionName ? ` [${entry.actor.focusSessionName}]` : ""}`
          : entry.actor.name;

      for (const ref of entry.affectedEntities) {
        if (ref.kind === "focus" || ref.kind === "canvas") continue;
        const key = `${ref.kind}:${ref.id}`;
        let bucket = map.get(key);
        if (!bucket) {
          bucket = {
            entityKind: ref.kind,
            entityId: ref.id,
            entityTitle: ref.title,
            actors: new Set(),
            focusSessions: new Set(),
            versions: [],
            lastUpdatedAt: entry.timestamp,
          };
          map.set(key, bucket);
        }
        bucket.entityTitle = ref.title;
        bucket.actors.add(actorKey);
        if (entry.actor.focusSessionName) bucket.focusSessions.add(entry.actor.focusSessionName);
        bucket.versions.push(entry.version);
        bucket.lastUpdatedAt = entry.timestamp;
      }
    }

    const conflicts: EntityConflictSummary[] = [];
    for (const bucket of map.values()) {
      if (bucket.actors.size >= 2) {
        conflicts.push({
          entityKind: bucket.entityKind,
          entityId: bucket.entityId,
          entityTitle: bucket.entityTitle,
          actors: Array.from(bucket.actors),
          focusSessions: Array.from(bucket.focusSessions),
          versions: bucket.versions,
          lastUpdatedAt: bucket.lastUpdatedAt,
        });
      }
    }

    conflicts.sort((a, b) => b.lastUpdatedAt.localeCompare(a.lastUpdatedAt));
    return conflicts;
  }

  public archiveAssetFile(liveAssetsDir: string, filename: string): void {
    const src = path.join(liveAssetsDir, filename);
    const dst = path.join(this.archivedAssetsDir, filename);
    if (!fs.existsSync(src)) return;
    try {
      fs.mkdirSync(this.archivedAssetsDir, { recursive: true });
      if (fs.existsSync(dst)) {
        fs.unlinkSync(src);
      } else {
        fs.renameSync(src, dst);
      }
    } catch {
      try {
        fs.copyFileSync(src, dst);
        fs.unlinkSync(src);
      } catch {
        // Ignore best-effort archival error
      }
    }
  }

  public restoreAssetFile(liveAssetsDir: string, filename: string): boolean {
    const dst = path.join(liveAssetsDir, filename);
    if (fs.existsSync(dst)) return true;
    const src = path.join(this.archivedAssetsDir, filename);
    if (!fs.existsSync(src)) return false;
    try {
      fs.mkdirSync(liveAssetsDir, { recursive: true });
      fs.copyFileSync(src, dst);
      return true;
    } catch {
      return false;
    }
  }

  private pruneAndGarbageCollect(liveDoc: CanvasDocument): void {
    const nonCheckpoints = this.index.entries.filter((e) => !e.isCheckpoint);
    const checkpoints = this.index.entries.filter((e) => e.isCheckpoint);

    const toRemoveVersions = new Set<number>();
    if (nonCheckpoints.length > MAX_NON_CHECKPOINT_VERSIONS) {
      const excess = nonCheckpoints.length - MAX_NON_CHECKPOINT_VERSIONS;
      for (let i = 0; i < excess; i++) {
        toRemoveVersions.add(nonCheckpoints[i].version);
      }
    }
    if (checkpoints.length > MAX_CHECKPOINT_VERSIONS) {
      const excess = checkpoints.length - MAX_CHECKPOINT_VERSIONS;
      for (let i = 0; i < excess; i++) {
        toRemoveVersions.add(checkpoints[i].version);
      }
    }

    if (toRemoveVersions.size === 0) return;

    this.index.entries = this.index.entries.filter((e) => !toRemoveVersions.has(e.version));
    for (const ver of toRemoveVersions) {
      const fp = this.versionFilePath(ver);
      if (fs.existsSync(fp)) {
        try {
          fs.unlinkSync(fp);
        } catch {
          // Best-effort cleanup
        }
      }
    }

    // Garbage-collect archived assets that are no longer referenced by liveDoc or any retained snapshot
    try {
      const archivedFiles = fs.readdirSync(this.archivedAssetsDir);
      if (archivedFiles.length === 0) return;
      const referenced = collectAssetFilenamesFromDoc(liveDoc);
      for (const entry of this.index.entries) {
        const detail = this.getVersion(entry.version, { includeSnapshot: true });
        if (!detail?.snapshot) continue;
        for (const f of collectAssetFilenamesFromDoc(detail.snapshot)) {
          referenced.add(f);
        }
      }
      for (const file of archivedFiles) {
        if (!referenced.has(file)) {
          try {
            fs.unlinkSync(path.join(this.archivedAssetsDir, file));
          } catch {
            // Best-effort cleanup
          }
        }
      }
    } catch {
      // Ignore missing archive dir
    }
  }
}
