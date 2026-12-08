import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Bookmark,
  Bot,
  ChevronDown,
  ChevronRight,
  GitCompare,
  History,
  RotateCcw,
  Undo2,
  User,
  X,
} from "lucide-react";
import type { EntityChange, VersionCompareResult } from "../../shared/types";
import * as api from "../api/client";
import { useCanvasStore } from "../store/useCanvasStore";

function formatRelativeTime(iso: string): string {
  const diffSec = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 10) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return new Date(iso).toLocaleDateString();
}

function ChangeDiffBlock({
  change,
  version,
  showRevertButtons,
  disabled,
  busyKey,
  onUndoEntity,
  onRestoreEntity,
}: {
  change: EntityChange;
  version?: number;
  showRevertButtons?: boolean;
  disabled?: boolean;
  busyKey?: string | null;
  onUndoEntity?: (change: EntityChange) => void;
  onRestoreEntity?: (change: EntityChange) => void;
}) {
  const opBadge =
    change.operation === "created"
      ? "bg-emerald-100 text-emerald-800"
      : change.operation === "deleted"
        ? "bg-rose-100 text-rose-800"
        : "bg-indigo-100 text-indigo-800";

  const entityKey = `${version}-${change.entityKind}-${change.entityId}`;

  return (
    <div className="rounded-xl border border-slate-200/80 bg-white p-2 space-y-1.5 dark:border-transparent dark:bg-[#1b1c21]">
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className={`shrink-0 rounded px-1.5 py-0.2 text-[9px] font-bold uppercase ${opBadge}`}>
            {change.operation}
          </span>
          <span className="truncate text-[11px] font-semibold text-slate-800">
            {change.entityTitle}
          </span>
          <span className="shrink-0 text-[9px] uppercase text-slate-400">{change.entityKind}</span>
        </div>

        {showRevertButtons && version !== undefined && change.entityKind !== "canvas" && (
          <div className="flex shrink-0 items-center gap-1">
            {onUndoEntity && (
              <button
                type="button"
                disabled={disabled || busyKey === entityKey}
                onClick={() => onUndoEntity(change)}
                title={
                  disabled
                    ? "Read-only canvas"
                    : `Surgically undo this v${version} change on "${change.entityTitle}"`
                }
                className="inline-flex items-center gap-0.5 rounded-md bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-slate-700 hover:bg-amber-100 hover:text-amber-900 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
              >
                <Undo2 className="h-2.5 w-2.5" />
                <span>Undo</span>
              </button>
            )}
            {onRestoreEntity && change.entityKind !== "focus" && (
              <button
                type="button"
                disabled={disabled || busyKey === entityKey}
                onClick={() => onRestoreEntity(change)}
                title={
                  disabled
                    ? "Read-only canvas"
                    : `Reset "${change.entityTitle}" to its exact state at v${version}`
                }
                className="inline-flex items-center gap-0.5 rounded-md bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600 hover:bg-indigo-100 hover:text-indigo-800 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
              >
                <RotateCcw className="h-2.5 w-2.5" />
                <span>v{version}</span>
              </button>
            )}
          </div>
        )}
      </div>

      <ul className="space-y-1">
        {change.fields.map((f, idx) => (
          <li key={`${f.field}-${idx}`} className="text-[11px] text-slate-600">
            <div className="leading-snug">
              <span className="font-mono text-[10px] font-semibold text-slate-500">{f.field}:</span>{" "}
              <span>{f.summary}</span>
            </div>
            {f.diffText && (
              <pre className="mt-1 max-h-36 overflow-auto rounded-lg bg-slate-900 p-2 font-mono text-[10px] leading-relaxed text-slate-200">
                {f.diffText.split("\n").map((line, i) => (
                  <div
                    key={i}
                    className={
                      line.startsWith("+ ")
                        ? "text-emerald-300"
                        : line.startsWith("- ")
                          ? "text-rose-300"
                          : "text-slate-400"
                    }
                  >
                    {line}
                  </div>
                ))}
              </pre>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function HistoryPanel() {
  const {
    document,
    selectedNodeId,
    selectedGroupId,
    historyEntries,
    historyConflicts,
    historyLoading,
    historyEntityFilterId,
    versionDetailsByNumber,
    isReadOnlyEditor,
    setHistoryEntityFilterId,
    loadHistory,
    loadVersionDetail,
    createCheckpoint,
    revertToVersion,
    revertChange,
  } = useCanvasStore();

  const [roleFilter, setRoleFilter] = useState<"all" | "human" | "agent">("all");
  const [sessionFilter, setSessionFilter] = useState<string>("all");
  const [checkpointsOnly, setCheckpointsOnly] = useState(false);

  const [expandedVersion, setExpandedVersion] = useState<number | null>(null);
  const [confirmFullVersion, setConfirmFullVersion] = useState<number | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const [creatingCheckpoint, setCreatingCheckpoint] = useState(false);
  const [cpLabel, setCpLabel] = useState("");
  const [cpNote, setCpNote] = useState("");

  const [compareOpen, setCompareOpen] = useState(false);
  const [compareFrom, setCompareFrom] = useState<number>(1);
  const [compareTo, setCompareTo] = useState<number>(1);
  const [compareResult, setCompareResult] = useState<VersionCompareResult | null>(null);
  const [compareLoading, setCompareLoading] = useState(false);

  useEffect(() => {
    void loadHistory({
      limit: 80,
      role: roleFilter === "all" ? undefined : roleFilter,
      focusSessionId: sessionFilter === "all" ? undefined : sessionFilter,
      entityId: historyEntityFilterId ?? undefined,
      checkpointsOnly,
    });
  }, [roleFilter, sessionFilter, historyEntityFilterId, checkpointsOnly, loadHistory]);

  useEffect(() => {
    if (historyEntries.length >= 2) {
      setCompareTo(historyEntries[0].version);
      setCompareFrom(historyEntries[Math.min(historyEntries.length - 1, 5)].version);
    }
  }, [historyEntries.length]);

  const activeEntityName = useMemo(() => {
    if (!historyEntityFilterId || !document) return null;
    const node = document.nodes.find((n) => n.id === historyEntityFilterId);
    if (node) return node.title;
    const group = document.groups.find((g) => g.id === historyEntityFilterId);
    if (group) return group.title;
    return historyEntityFilterId;
  }, [historyEntityFilterId, document]);

  const currentSelectionId = selectedNodeId || selectedGroupId || null;

  const toggleExpand = async (version: number) => {
    if (expandedVersion === version) {
      setExpandedVersion(null);
      return;
    }
    setExpandedVersion(version);
    setConfirmFullVersion(null);
    await loadVersionDetail(version);
  };

  const handleSaveCheckpoint = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isReadOnlyEditor || !cpLabel.trim()) return;
    const cp = await createCheckpoint(cpLabel.trim(), cpNote.trim() || undefined);
    if (cp) {
      setCreatingCheckpoint(false);
      setCpLabel("");
      setCpNote("");
    }
  };

  const handleRunCompare = async () => {
    setCompareLoading(true);
    try {
      const res = await api.compareVersions(compareFrom, compareTo);
      setCompareResult(res);
    } catch {
      setCompareResult(null);
    } finally {
      setCompareLoading(false);
    }
  };

  const sessions = document?.focusSessions ?? [];

  return (
    <div data-testid="history-panel-content" className="flex flex-1 flex-col overflow-hidden">
      {/* Top Action Strip */}
      <div className="space-y-2 border-b border-slate-100 px-3.5 py-2.5 dark:border-white/[0.06]">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <History className="h-3.5 w-3.5 text-indigo-600 dark:text-[#aeb3be]" />
            <span className="text-xs font-semibold text-slate-900">
              Version History
            </span>
            <span className="rounded-full bg-slate-100 px-1.5 py-0.2 text-[10px] font-bold text-slate-600 dark:bg-[#2a2d35] dark:text-[#cfd3dc]">
              v{document?.currentVersion ?? 1}
            </span>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setCompareOpen((v) => !v)}
              title="Compare any two versions"
              className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[10px] font-semibold transition-colors cursor-pointer ${
                compareOpen
                  ? "bg-indigo-600 text-white dark:bg-[#383c48] dark:text-[#f5f6f8]"
                  : "bg-slate-100 text-slate-700 hover:bg-slate-200/80 dark:bg-[#272a32] dark:text-[#d5d9e2] dark:hover:bg-[#323640]"
              }`}
            >
              <GitCompare className="h-3 w-3" />
              <span>Diff</span>
            </button>
            <button
              type="button"
              disabled={isReadOnlyEditor}
              onClick={() => {
                if (!isReadOnlyEditor) setCreatingCheckpoint((v) => !v);
              }}
              title={isReadOnlyEditor ? "Read-only canvas" : "Save a named checkpoint"}
              className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-2 py-1 text-[10px] font-semibold text-white hover:bg-slate-800 disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer dark:bg-[#31343e] dark:text-[#f0f2f5] dark:hover:bg-[#3c404d]"
            >
              <Bookmark className="h-3 w-3 text-amber-400" />
              <span>Checkpoint</span>
            </button>
          </div>
        </div>

        {/* Inline Checkpoint Form */}
        {creatingCheckpoint && (
          <form
            onSubmit={(e) => void handleSaveCheckpoint(e)}
            className="space-y-2 rounded-xl border border-amber-200 bg-amber-50/70 p-2.5 dark:border-transparent dark:bg-[#272219]"
          >
            <input
              autoFocus
              value={cpLabel}
              onChange={(e) => setCpLabel(e.target.value)}
              placeholder="Checkpoint label (e.g. Before Agent B pass)"
              className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-amber-400 focus:outline-none dark:border-transparent dark:bg-[#191a1f] dark:text-[#eceef2]"
            />
            <input
              value={cpNote}
              onChange={(e) => setCpNote(e.target.value)}
              placeholder="Optional note…"
              className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] text-slate-700 focus:border-amber-400 focus:outline-none dark:border-transparent dark:bg-[#191a1f] dark:text-[#eceef2]"
            />
            <div className="flex justify-end gap-1.5">
              <button
                type="button"
                onClick={() => setCreatingCheckpoint(false)}
                className="rounded-lg px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-white cursor-pointer dark:text-[#9ea4b2] dark:hover:bg-[#352e22] dark:hover:text-[#eceef2]"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isReadOnlyEditor || !cpLabel.trim()}
                className="rounded-lg bg-amber-500 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-amber-600 disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer dark:bg-[#4c3f28] dark:text-[#fde68a] dark:hover:bg-[#5c4c30]"
              >
                Save Checkpoint
              </button>
            </div>
          </form>
        )}

        {/* Compare Versions Drawer */}
        {compareOpen && (
          <div className="space-y-2 rounded-xl border border-indigo-200 bg-indigo-50/50 p-2.5 dark:border-transparent dark:bg-[#23252b]">
            <div className="flex items-center gap-1.5 text-[11px]">
              <span className="font-semibold text-indigo-900 dark:text-[#c7ccd6]">From v</span>
              <input
                type="number"
                min={1}
                max={document?.currentVersion ?? 1}
                value={compareFrom}
                onChange={(e) => setCompareFrom(Number(e.target.value))}
                className="w-14 rounded-lg border border-slate-200 bg-white px-1.5 py-0.5 text-xs font-semibold text-slate-800 dark:border-transparent dark:bg-[#191a1f] dark:text-[#eceef2]"
              />
              <span className="font-semibold text-indigo-900 dark:text-[#c7ccd6]">→ v</span>
              <input
                type="number"
                min={1}
                max={document?.currentVersion ?? 1}
                value={compareTo}
                onChange={(e) => setCompareTo(Number(e.target.value))}
                className="w-14 rounded-lg border border-slate-200 bg-white px-1.5 py-0.5 text-xs font-semibold text-slate-800 dark:border-transparent dark:bg-[#191a1f] dark:text-[#eceef2]"
              />
              <button
                type="button"
                onClick={() => void handleRunCompare()}
                disabled={compareLoading}
                className="ml-auto rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-indigo-700 disabled:opacity-50 cursor-pointer dark:bg-[#363a45] dark:text-[#f5f6f8] dark:hover:bg-[#434856]"
              >
                {compareLoading ? "…" : "Compare"}
              </button>
            </div>

            {compareResult && (
              <div className="max-h-56 space-y-1.5 overflow-y-auto pt-1">
                <div className="text-[11px] font-semibold text-slate-800">{compareResult.summary}</div>
                {compareResult.actors.length > 0 && (
                  <div className="text-[10px] text-slate-500">
                    Actors: {compareResult.actors.join(", ")}
                  </div>
                )}
                {compareResult.changes.length === 0 ? (
                  <div className="text-[11px] text-slate-500">Identical state.</div>
                ) : (
                  compareResult.changes.map((c, idx) => (
                    <ChangeDiffBlock key={`${c.entityId}-${idx}`} change={c} />
                  ))
                )}
              </div>
            )}
          </div>
        )}

        {/* Filter Row */}
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="flex items-center rounded-lg bg-slate-100 p-0.5 text-[10px] font-semibold dark:bg-[#141519]">
            {(["all", "agent", "human"] as const).map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => setRoleFilter(r)}
                className={`rounded-md px-2 py-0.5 capitalize cursor-pointer ${
                  roleFilter === r
                    ? "bg-white text-slate-900 shadow-2xs dark:bg-[#30333d] dark:text-[#f5f6f8] dark:shadow-none"
                    : "text-slate-500 dark:text-[#8e93a0] dark:hover:text-[#eceef2]"
                }`}
              >
                {r}
              </button>
            ))}
          </div>

          {sessions.length > 1 && (
            <select
              value={sessionFilter}
              onChange={(e) => setSessionFilter(e.target.value)}
              className="max-w-28 rounded-lg border border-slate-200 bg-white px-1.5 py-0.5 text-[10px] font-medium text-slate-700 dark:border-transparent dark:bg-[#262930] dark:text-[#dfe2e8]"
            >
              <option value="all">All Sessions</option>
              {sessions.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          )}

          <button
            type="button"
            onClick={() => setCheckpointsOnly((v) => !v)}
            className={`rounded-lg px-2 py-0.5 text-[10px] font-semibold transition-colors cursor-pointer ${
              checkpointsOnly
                ? "bg-amber-500 text-white dark:bg-[#3a3020] dark:text-[#f2cf94]"
                : "bg-slate-100 text-slate-600 hover:bg-slate-200/70 dark:bg-[#262930] dark:text-[#a1a6b2] dark:hover:bg-[#31343e] dark:hover:text-[#eceef2]"
            }`}
          >
            Checkpoints
          </button>

          {currentSelectionId && !historyEntityFilterId && (
            <button
              type="button"
              onClick={() => setHistoryEntityFilterId(currentSelectionId)}
              className="rounded-lg bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold text-indigo-700 hover:bg-indigo-100 cursor-pointer"
            >
              Selected Item
            </button>
          )}
        </div>

        {/* Active Entity Filter Pill */}
        {historyEntityFilterId && (
          <div className="flex items-center justify-between rounded-lg bg-indigo-50 px-2.5 py-1 text-[11px] text-indigo-800">
            <span className="truncate font-medium">
              Filtered to: <strong>{activeEntityName}</strong>
            </span>
            <button
              type="button"
              onClick={() => setHistoryEntityFilterId(null)}
              className="ml-2 rounded p-0.5 text-indigo-500 hover:bg-indigo-100 cursor-pointer"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}
      </div>

      {/* Multi-Agent Conflict Alert Banner */}
      {historyConflicts.length > 0 && !historyEntityFilterId && (
        <div className="border-b border-amber-200 bg-amber-50/80 px-3.5 py-2.5 space-y-1.5 dark:border-white/[0.06] dark:bg-[#272219]">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold text-amber-900 dark:text-[#e8c68e]">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
            <span>
              {historyConflicts.length} multi-actor edit{historyConflicts.length === 1 ? "" : "s"} detected
            </span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {historyConflicts.slice(0, 4).map((c) => (
              <button
                key={`${c.entityKind}-${c.entityId}`}
                type="button"
                onClick={() => setHistoryEntityFilterId(c.entityId)}
                title={`Edited by: ${c.actors.join(", ")} (versions ${c.versions.map((v) => `v${v}`).join(", ")})`}
                className="inline-flex items-center gap-1 rounded-lg border border-amber-300 bg-white px-2 py-0.5 text-[10px] font-semibold text-amber-900 hover:bg-amber-100 cursor-pointer dark:border-transparent dark:bg-[#352e22] dark:text-[#f2d6a6] dark:hover:bg-[#433a2b]"
              >
                <span className="max-w-28 truncate">{c.entityTitle}</span>
                <span className="text-amber-600 dark:text-[#c9a870]">({c.actors.length} actors)</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Version Timeline */}
      <div className="flex-1 overflow-y-auto p-3 space-y-2">
        {historyLoading && historyEntries.length === 0 ? (
          <div className="py-8 text-center text-xs text-slate-400">Loading version history…</div>
        ) : historyEntries.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-slate-200 p-6 text-center">
            <p className="text-xs font-medium text-slate-600">No matching versions yet</p>
            <p className="mt-1 text-[11px] text-slate-400">
              Every canvas edit by humans or AI agents is automatically recorded here with exact diffs.
            </p>
          </div>
        ) : (
          historyEntries.map((entry) => {
            const isExpanded = expandedVersion === entry.version;
            const detail = versionDetailsByNumber[entry.version];
            const isCurrent = entry.version === document?.currentVersion;
            const isAgent = entry.actor.role === "agent";

            return (
              <div
                key={entry.id}
                data-version-number={entry.version}
                className={`rounded-xl border transition-all ${
                  isExpanded
                    ? "border-indigo-300 bg-indigo-50/35 ring-1 ring-indigo-100 dark:border-transparent dark:bg-[#2b2e37] dark:ring-0"
                    : "border-slate-200/85 bg-white hover:border-slate-300 dark:border-transparent dark:bg-[#23252b] dark:hover:bg-[#292c34]"
                }`}
              >
                {/* Header Row */}
                <button
                  type="button"
                  onClick={() => void toggleExpand(entry.version)}
                  className="flex w-full items-start gap-2 p-2.5 text-left cursor-pointer"
                >
                  <span className="mt-0.5 shrink-0 text-slate-400">
                    {isExpanded ? (
                      <ChevronDown className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5" />
                    )}
                  </span>

                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1">
                      <span
                        className={`rounded-md px-1.5 py-0.2 font-mono text-[10px] font-bold ${
                          isCurrent
                            ? "bg-indigo-600 text-white dark:bg-[#e5e7eb] dark:text-[#141518]"
                            : "bg-slate-100 text-slate-700 dark:bg-[#31343e] dark:text-[#cfd3dc]"
                        }`}
                      >
                        v{entry.version}
                      </span>

                      <span
                        className={`inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.2 text-[10px] font-semibold ${
                          isAgent
                            ? "bg-emerald-100 text-emerald-800 dark:bg-[#21332c] dark:text-[#8ce0ba]"
                            : "bg-slate-100 text-slate-700 dark:bg-[#2d3038] dark:text-[#b7bcc8]"
                        }`}
                      >
                        {isAgent ? <Bot className="h-2.5 w-2.5" /> : <User className="h-2.5 w-2.5" />}
                        <span className="max-w-24 truncate">{entry.actor.name}</span>
                      </span>

                      {entry.actor.focusSessionName && (
                        <span className="max-w-24 truncate rounded-full bg-violet-100 px-1.5 py-0.2 text-[9px] font-semibold text-violet-800">
                          {entry.actor.focusSessionName}
                        </span>
                      )}

                      {entry.isCheckpoint && (
                        <span className="inline-flex items-center gap-0.5 rounded-full bg-amber-100 px-1.5 py-0.2 text-[9px] font-bold text-amber-800">
                          <Bookmark className="h-2.5 w-2.5" />
                          {entry.checkpointLabel || "Checkpoint"}
                        </span>
                      )}

                      {entry.revertedFromVersion !== undefined && (
                        <span className="rounded-full bg-rose-100 px-1.5 py-0.2 text-[9px] font-semibold text-rose-800">
                          {entry.revertScope === "surgical" ? "Surgical undo" : "Restored"} v
                          {entry.revertedFromVersion}
                        </span>
                      )}

                      <span className="ml-auto text-[10px] text-slate-400">
                        {formatRelativeTime(entry.timestamp)}
                      </span>
                    </div>

                    <p className="text-xs font-medium leading-snug text-slate-800">
                      {entry.summary}
                    </p>
                  </div>
                </button>

                {/* Expanded Diff Documentation & Revert Controls */}
                {isExpanded && (
                  <div className="space-y-2.5 border-t border-slate-200/70 px-3 py-2.5 dark:border-white/[0.06]">
                    {!detail ? (
                      <div className="text-[11px] text-slate-400">Loading exact diff…</div>
                    ) : (
                      <>
                        {detail.changes.length === 0 ? (
                          <div className="rounded-lg bg-slate-50 px-2.5 py-2 text-[11px] text-slate-600">
                            {detail.details || "Snapshot checkpoint — no entity mutations in this entry."}
                          </div>
                        ) : (
                          <div className="space-y-1.5">
                            {detail.changes.map((ch, idx) => (
                              <ChangeDiffBlock
                                key={`${ch.entityKind}-${ch.entityId}-${idx}`}
                                change={ch}
                                version={entry.version}
                                showRevertButtons
                                disabled={isReadOnlyEditor}
                                busyKey={busyKey}
                                onUndoEntity={async (target) => {
                                  const key = `${entry.version}-${target.entityKind}-${target.entityId}`;
                                  setBusyKey(key);
                                  await revertChange(entry.version, {
                                    entityKind: target.entityKind,
                                    entityId: target.entityId,
                                    restoreMode: "undo-change",
                                  });
                                  setBusyKey(null);
                                }}
                                onRestoreEntity={async (target) => {
                                  const key = `${entry.version}-${target.entityKind}-${target.entityId}`;
                                  setBusyKey(key);
                                  await revertChange(entry.version, {
                                    entityKind: target.entityKind,
                                    entityId: target.entityId,
                                    restoreMode: "restore-snapshot",
                                  });
                                  setBusyKey(null);
                                }}
                              />
                            ))}
                          </div>
                        )}

                        {/* Version-level Revert Actions */}
                        <div className="flex flex-wrap items-center gap-1.5 pt-1">
                          {detail.changes.length > 0 && (
                            <button
                              type="button"
                              disabled={isReadOnlyEditor || busyKey === `undo-${entry.version}`}
                              title={isReadOnlyEditor ? "Read-only canvas" : undefined}
                              onClick={async () => {
                                if (isReadOnlyEditor) return;
                                setBusyKey(`undo-${entry.version}`);
                                await revertChange(entry.version, { restoreMode: "undo-change" });
                                setBusyKey(null);
                              }}
                              className="inline-flex items-center gap-1 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1 text-[11px] font-semibold text-amber-900 hover:bg-amber-100 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer dark:border-transparent dark:bg-[#352e22] dark:text-[#f2d6a6] dark:hover:bg-[#433a2b]"
                            >
                              <Undo2 className="h-3 w-3" />
                              <span>Undo This Change</span>
                            </button>
                          )}

                          {!isCurrent &&
                            (confirmFullVersion === entry.version ? (
                              <div className="flex flex-1 items-center justify-end gap-1">
                                <button
                                  type="button"
                                  disabled={isReadOnlyEditor || busyKey === `full-${entry.version}`}
                                  title={isReadOnlyEditor ? "Read-only canvas" : undefined}
                                  onClick={async () => {
                                    if (isReadOnlyEditor) return;
                                    setBusyKey(`full-${entry.version}`);
                                    await revertToVersion(entry.version, false);
                                    setConfirmFullVersion(null);
                                    setBusyKey(null);
                                  }}
                                  className="rounded-lg bg-rose-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-rose-700 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                                >
                                  Confirm Restore v{entry.version}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmFullVersion(null)}
                                  className="rounded-lg px-1.5 py-1 text-[11px] text-slate-500 hover:bg-slate-100 cursor-pointer"
                                >
                                  Cancel
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                disabled={isReadOnlyEditor}
                                title={isReadOnlyEditor ? "Read-only canvas" : undefined}
                                onClick={() => {
                                  if (!isReadOnlyEditor) setConfirmFullVersion(entry.version);
                                }}
                                className="ml-auto inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                              >
                                <RotateCcw className="h-3 w-3" />
                                <span>Restore Board to v{entry.version}</span>
                              </button>
                            ))}
                        </div>
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
