import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Bot,
  Check,
  Copy,
  Crosshair,
  Eye,
  EyeOff,
  Film,
  FolderOpen,
  Globe,
  Image as ImageIcon,
  Link2,
  Lock,
  Plus,
  Rocket,
  Send,
  Shield,
  ShieldCheck,
  StickyNote,
  Trash2,
  Unlock,
  X,
} from "lucide-react";
import {
  ORCA_AGENT_CHOICES,
  type FocusColor,
  type FocusRestrictionMode,
} from "../../shared/types";
import { FOCUS_COLOR_LIST, FOCUS_COLOR_THEMES } from "../canvas/focusColors";
import { useCanvasStore } from "../store/useCanvasStore";

interface FocusPanelProps {
  containerRef?: React.RefObject<HTMLDivElement | null>;
}

const RESTRICTION_OPTIONS: {
  id: FocusRestrictionMode;
  label: string;
  desc: string;
  icon: typeof Unlock;
}[] = [
  {
    id: "unrestricted",
    label: "Open",
    desc: "Named spotlight only; agent can read & edit anywhere (except locked items)",
    icon: Unlock,
  },
  {
    id: "write-scoped",
    label: "Write-Scoped",
    desc: "Read whole canvas for context; edits restricted to this session",
    icon: Shield,
  },
  {
    id: "isolated",
    label: "Isolated",
    desc: "Strict sandbox: agent can only read and edit items in this session",
    icon: EyeOff,
  },
];

export function FocusPanel({ containerRef }: FocusPanelProps) {
  const {
    document,
    runtimeMode,
    orcaContext,
    selectedNodeId,
    selectedNodeIds,
    selectedGroupId,
    focusSpotlightDim,
    focusDimMode,
    autoFollowFocus,
    panToNode,
    panToGroup,
    selectActiveFocusSession,
    createFocusSession,
    updateFocusSession,
    toggleFocusSessionItems,
    deleteFocusSession,
    focusCurrentSelection,
    clearFocus,
    toggleFocusSpotlightDim,
    setFocusDimMode,
    toggleAutoFollowFocus,
    launchOrcaAgent,
    sendToOrcaAgent,
  } = useCanvasStore();

  const inOrca = runtimeMode !== "standalone";
  const sessions = document?.focusSessions ?? [];
  const activeSession =
    sessions.find((s) => s.id === document?.activeFocusSessionId) ?? sessions[0] ?? null;

  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [newColor, setNewColor] = useState<FocusColor>("indigo");
  const [newRestriction, setNewRestriction] = useState<FocusRestrictionMode>("write-scoped");
  const [newLock, setNewLock] = useState(false);
  const [newAgent, setNewAgent] = useState("");

  type FocusDirtyField = "name" | "note" | "agent";
  const [nameDraft, setNameDraft] = useState("");
  const [noteDraft, setNoteDraft] = useState("");
  const [agentDraft, setAgentDraft] = useState("");
  const [fieldConflicts, setFieldConflicts] = useState<Partial<Record<FocusDirtyField, string>>>({});
  const sessionKey = activeSession ? `${document?.id ?? "default"}:${activeSession.id}` : null;
  const lastSessionKeyRef = useRef<string | null>(null);
  const dirtyFieldsRef = useRef<Set<FocusDirtyField>>(new Set());
  const editStartVersionRef = useRef<Partial<Record<FocusDirtyField, number>>>({});
  const fieldEditGenRef = useRef<Record<FocusDirtyField, number>>({
    name: 0,
    note: 0,
    agent: 0,
  });
  const inFlightGenRef = useRef<Partial<Record<FocusDirtyField, number>>>({});

  const clearFieldConflict = (field: FocusDirtyField) => {
    setFieldConflicts((prev) => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  };

  const markFieldDirty = (field: FocusDirtyField) => {
    if (!dirtyFieldsRef.current.has(field) && editStartVersionRef.current[field] === undefined) {
      if (document?.currentVersion !== undefined) {
        editStartVersionRef.current[field] = document.currentVersion;
      }
    }
    dirtyFieldsRef.current.add(field);
    fieldEditGenRef.current[field] += 1;
  };
  const [copiedMcp, setCopiedMcp] = useState(false);
  const [launchAgentKind, setLaunchAgentKind] = useState<string>(orcaContext?.defaultAgent || "claude");
  const [orcaInstruction, setOrcaInstruction] = useState("");
  const [orcaBusy, setOrcaBusy] = useState(false);
  const [orcaStatus, setOrcaStatus] = useState<string | null>(null);

  useEffect(() => {
    if (orcaContext?.defaultAgent) {
      setLaunchAgentKind(orcaContext.defaultAgent);
    }
  }, [orcaContext?.defaultAgent]);

  useEffect(() => {
    if (sessionKey !== lastSessionKeyRef.current) {
      lastSessionKeyRef.current = sessionKey;
      dirtyFieldsRef.current.clear();
      editStartVersionRef.current = {};
      inFlightGenRef.current = {};
      setFieldConflicts({});
      setNameDraft(activeSession?.name ?? "");
      setNoteDraft(activeSession?.note ?? "");
      setAgentDraft(activeSession?.assignedAgent ?? "");
      return;
    }
    if (!dirtyFieldsRef.current.has("name")) {
      setNameDraft(activeSession?.name ?? "");
    }
    if (!dirtyFieldsRef.current.has("note")) {
      setNoteDraft(activeSession?.note ?? "");
    }
    if (!dirtyFieldsRef.current.has("agent")) {
      setAgentDraft(activeSession?.assignedAgent ?? "");
    }
  }, [sessionKey, activeSession?.name, activeSession?.note, activeSession?.assignedAgent]);

  const focusedGroups = (activeSession?.groupIds ?? [])
    .map((id) => document?.groups.find((g) => g.id === id))
    .filter((g): g is NonNullable<typeof g> => Boolean(g));
  const focusedNodes = (activeSession?.nodeIds ?? [])
    .map((id) => document?.nodes.find((n) => n.id === id))
    .filter((n): n is NonNullable<typeof n> => Boolean(n));
  const focusedCount = focusedGroups.length + focusedNodes.length;
  const hasSelection = Boolean(selectedNodeId || selectedGroupId || selectedNodeIds.length > 0);
  const theme = FOCUS_COLOR_THEMES[activeSession?.color ?? "amber"];

  const handleCreateSession = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed) return;
    const created = await createFocusSession({
      name: trimmed,
      color: newColor,
      restrictionMode: newRestriction,
      exclusiveWriteLock: newLock,
      assignedAgent: newAgent.trim() || null,
      nodeIds: selectedNodeIds,
      groupIds: selectedGroupId ? [selectedGroupId] : [],
      setActive: true,
    });
    if (created) {
      setCreating(false);
      setNewName("");
      setNewAgent("");
      setNewLock(false);
    }
  };

  const reloadSessionField = (field: FocusDirtyField) => {
    dirtyFieldsRef.current.delete(field);
    delete editStartVersionRef.current[field];
    clearFieldConflict(field);
    if (field === "name") {
      setNameDraft(activeSession?.name ?? "");
    } else if (field === "note") {
      setNoteDraft(activeSession?.note ?? "");
    } else if (field === "agent") {
      setAgentDraft(activeSession?.assignedAgent ?? "");
    }
  };

  const commitSessionName = async (options?: { forceLatest?: boolean }) => {
    if (!activeSession) return;
    const targetSessionId = activeSession.id;
    const targetSessionKey = sessionKey;
    const gen = fieldEditGenRef.current.name;
    if (!options?.forceLatest && inFlightGenRef.current.name === gen) return;
    const trimmed = nameDraft.trim();
    if (!trimmed) {
      dirtyFieldsRef.current.delete("name");
      delete editStartVersionRef.current.name;
      clearFieldConflict("name");
      setNameDraft(activeSession.name);
      return;
    }
    if (trimmed === activeSession.name) {
      dirtyFieldsRef.current.delete("name");
      delete editStartVersionRef.current.name;
      clearFieldConflict("name");
      setNameDraft(trimmed);
      return;
    }

    const latestVersion =
      useCanvasStore.getState().document?.currentVersion ?? document?.currentVersion;
    const expectedVersion = options?.forceLatest
      ? latestVersion
      : (editStartVersionRef.current.name ?? latestVersion);

    inFlightGenRef.current.name = gen;
    let updated: Awaited<ReturnType<typeof updateFocusSession>> = null;
    try {
      updated = await updateFocusSession(targetSessionId, {
        name: trimmed,
        expectedVersion,
      });
    } finally {
      if (inFlightGenRef.current.name === gen) delete inFlightGenRef.current.name;
    }
    if (lastSessionKeyRef.current !== targetSessionKey) return;
    if (updated) {
      if (fieldEditGenRef.current.name === gen) {
        dirtyFieldsRef.current.delete("name");
        delete editStartVersionRef.current.name;
        clearFieldConflict("name");
        setNameDraft(updated.name);
      } else {
        editStartVersionRef.current.name =
          useCanvasStore.getState().document?.currentVersion ?? document?.currentVersion;
        clearFieldConflict("name");
      }
    } else {
      dirtyFieldsRef.current.add("name");
      const storeErr = useCanvasStore.getState().errorMessage;
      setFieldConflicts((prev) => ({
        ...prev,
        name: storeErr || "Session changed while editing — save anyway or reload latest.",
      }));
    }
  };

  const commitSessionNote = async (options?: { forceLatest?: boolean }) => {
    if (!activeSession) return;
    const targetSessionId = activeSession.id;
    const targetSessionKey = sessionKey;
    const gen = fieldEditGenRef.current.note;
    if (!options?.forceLatest && inFlightGenRef.current.note === gen) return;
    if (noteDraft === activeSession.note) {
      dirtyFieldsRef.current.delete("note");
      delete editStartVersionRef.current.note;
      clearFieldConflict("note");
      return;
    }

    const latestVersion =
      useCanvasStore.getState().document?.currentVersion ?? document?.currentVersion;
    const expectedVersion = options?.forceLatest
      ? latestVersion
      : (editStartVersionRef.current.note ?? latestVersion);

    inFlightGenRef.current.note = gen;
    let updated: Awaited<ReturnType<typeof updateFocusSession>> = null;
    try {
      updated = await updateFocusSession(targetSessionId, {
        note: noteDraft,
        expectedVersion,
      });
    } finally {
      if (inFlightGenRef.current.note === gen) delete inFlightGenRef.current.note;
    }
    if (lastSessionKeyRef.current !== targetSessionKey) return;
    if (updated) {
      if (fieldEditGenRef.current.note === gen) {
        dirtyFieldsRef.current.delete("note");
        delete editStartVersionRef.current.note;
        clearFieldConflict("note");
        setNoteDraft(updated.note);
      } else {
        editStartVersionRef.current.note =
          useCanvasStore.getState().document?.currentVersion ?? document?.currentVersion;
        clearFieldConflict("note");
      }
    } else {
      dirtyFieldsRef.current.add("note");
      const storeErr = useCanvasStore.getState().errorMessage;
      setFieldConflicts((prev) => ({
        ...prev,
        note: storeErr || "Session changed while editing — save anyway or reload latest.",
      }));
    }
  };

  const commitAssignedAgent = async (options?: { forceLatest?: boolean }) => {
    if (!activeSession) return;
    const targetSessionId = activeSession.id;
    const targetSessionKey = sessionKey;
    const gen = fieldEditGenRef.current.agent;
    if (!options?.forceLatest && inFlightGenRef.current.agent === gen) return;
    const trimmed = agentDraft.trim() || null;
    if (trimmed === (activeSession.assignedAgent ?? null)) {
      dirtyFieldsRef.current.delete("agent");
      delete editStartVersionRef.current.agent;
      clearFieldConflict("agent");
      setAgentDraft(trimmed ?? "");
      return;
    }

    const latestVersion =
      useCanvasStore.getState().document?.currentVersion ?? document?.currentVersion;
    const expectedVersion = options?.forceLatest
      ? latestVersion
      : (editStartVersionRef.current.agent ?? latestVersion);

    inFlightGenRef.current.agent = gen;
    let updated: Awaited<ReturnType<typeof updateFocusSession>> = null;
    try {
      updated = await updateFocusSession(targetSessionId, {
        assignedAgent: trimmed,
        expectedVersion,
      });
    } finally {
      if (inFlightGenRef.current.agent === gen) delete inFlightGenRef.current.agent;
    }
    if (lastSessionKeyRef.current !== targetSessionKey) return;
    if (updated) {
      if (fieldEditGenRef.current.agent === gen) {
        dirtyFieldsRef.current.delete("agent");
        delete editStartVersionRef.current.agent;
        clearFieldConflict("agent");
        setAgentDraft(updated.assignedAgent ?? "");
      } else {
        editStartVersionRef.current.agent =
          useCanvasStore.getState().document?.currentVersion ?? document?.currentVersion;
        clearFieldConflict("agent");
      }
    } else {
      dirtyFieldsRef.current.add("agent");
      const storeErr = useCanvasStore.getState().errorMessage;
      setFieldConflicts((prev) => ({
        ...prev,
        agent: storeErr || "Session changed while editing — save anyway or reload latest.",
      }));
    }
  };

  const renderFieldConflict = (field: FocusDirtyField, onSaveAnyway: () => void) => {
    const message = fieldConflicts[field];
    if (!message) return null;
    return (
      <div
        role="alert"
        data-focus-field-conflict={field}
        className="mt-1.5 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[10px] text-amber-900 dark:border-transparent dark:bg-[#272219] dark:text-[#f2d399]"
      >
        <div className="flex items-start gap-1.5">
          <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 text-amber-600 dark:text-amber-400" />
          <span className="min-w-0 flex-1 leading-snug">{message}</span>
        </div>
        <div className="mt-1.5 flex items-center justify-end gap-1.5">
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => reloadSessionField(field)}
            className="rounded-md border border-amber-300/80 bg-white px-2 py-0.5 text-[10px] font-semibold text-amber-900 hover:bg-amber-100/60 cursor-pointer dark:border-transparent dark:bg-[#352e22] dark:text-[#f5dba7] dark:hover:bg-[#413829]"
          >
            Reload Latest
          </button>
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={onSaveAnyway}
            className="rounded-md bg-amber-600 px-2 py-0.5 text-[10px] font-semibold text-white hover:bg-amber-700 cursor-pointer dark:bg-[#4c3f28] dark:text-[#fde68a] dark:hover:bg-[#5c4c30]"
          >
            Save Anyway
          </button>
        </div>
      </div>
    );
  };

  const copyScopedMcp = async () => {
    if (!activeSession) return;
    const params = new URLSearchParams({ focus: activeSession.name });
    if (document?.id && document.id !== "default") {
      params.set("board", document.id);
    }
    if (activeSession.assignedAgent) {
      params.set("agent", activeSession.assignedAgent);
    }
    const basePort = orcaContext?.serverPort ?? 4310;
    const origin =
      runtimeMode !== "standalone" || window.location.protocol === "orca-plugin-frame:"
        ? `http://127.0.0.1:${basePort}`
        : `${window.location.protocol}//${window.location.hostname}:${basePort}`;
    const url = `${origin}/mcp?${params.toString()}`;
    const snippet = JSON.stringify(
      {
        mcpServers: {
          [`design-canvas-${activeSession.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`]: {
            url,
          },
        },
      },
      null,
      2,
    );
    try {
      await navigator.clipboard.writeText(snippet);
      setCopiedMcp(true);
      setTimeout(() => setCopiedMcp(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  return (
    <div data-testid="focus-panel-content" className="flex flex-1 flex-col overflow-y-auto p-3.5 space-y-3.5">
      {/* Header + New Session Button */}
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-xs font-semibold text-slate-900">Focus Sessions</h3>
          <p className="mt-0.5 text-[11px] leading-relaxed text-slate-500">
            Create named collections &amp; sandboxes so multiple agents work cleanly in parallel.
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            setCreating((v) => !v);
            const used = new Set(sessions.map((s) => s.color));
            const nextColor = FOCUS_COLOR_LIST.find((c) => !used.has(c)) ?? "indigo";
            setNewColor(nextColor);
          }}
          className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-slate-900 px-2 py-1 text-[11px] font-semibold text-white hover:bg-slate-800 transition-colors cursor-pointer dark:bg-[#31343e] dark:text-[#f0f2f5] dark:hover:bg-[#3c404d]"
        >
          <Plus className="h-3 w-3" />
          <span>New</span>
        </button>
      </div>

      {/* Inline Create Focus Session Form */}
      {creating && (
        <form
          onSubmit={(e) => void handleCreateSession(e)}
          className="space-y-2.5 rounded-2xl border border-indigo-200 bg-indigo-50/50 p-3 dark:border-transparent dark:bg-[#23252b]"
        >
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-indigo-900 dark:text-[#eceef2]">New Focus Session</span>
            <button
              type="button"
              onClick={() => setCreating(false)}
              className="rounded p-0.5 text-slate-400 hover:text-slate-700 cursor-pointer dark:text-[#8e93a0] dark:hover:text-[#eceef2]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <input
            autoFocus
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="Session name (e.g. Hero Redesign, Auth Flow)"
            className="w-full rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-indigo-400 focus:outline-none dark:border-transparent dark:bg-[#191a1f] dark:text-[#eceef2]"
          />
          <input
            value={newAgent}
            onChange={(e) => setNewAgent(e.target.value)}
            placeholder="Optional agent name (e.g. claude-hero)"
            className="w-full rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-indigo-400 focus:outline-none dark:border-transparent dark:bg-[#191a1f] dark:text-[#eceef2]"
          />
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">Color</span>
            <div className="flex items-center gap-1.5">
              {FOCUS_COLOR_LIST.map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setNewColor(c)}
                  className={`h-4 w-4 rounded-full ${FOCUS_COLOR_THEMES[c].dot} cursor-pointer ${
                    newColor === c ? "ring-2 ring-slate-800 ring-offset-1 dark:ring-[#eceef2] dark:ring-offset-[#23252b]" : ""
                  }`}
                />
              ))}
            </div>
          </div>
          <div className="grid grid-cols-3 gap-1 rounded-xl dark:bg-[#15161a] dark:p-0.5">
            {RESTRICTION_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setNewRestriction(opt.id)}
                className={`rounded-lg px-2 py-1 text-[10px] font-semibold transition-colors cursor-pointer ${
                  newRestriction === opt.id
                    ? "bg-slate-900 text-white dark:bg-[#333640] dark:text-[#f5f6f8]"
                    : "bg-white text-slate-600 ring-1 ring-slate-200 hover:bg-slate-100 dark:bg-transparent dark:text-[#8e93a0] dark:ring-0 dark:hover:bg-[#25272e] dark:hover:text-[#eceef2]"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <label className="flex items-center gap-2 text-[11px] font-medium text-slate-700 cursor-pointer dark:text-[#d5d9e2]">
            <input
              type="checkbox"
              checked={newLock}
              onChange={(e) => setNewLock(e.target.checked)}
              className="rounded border-slate-300 accent-indigo-600 dark:accent-[#a8aebc]"
            />
            <span>Exclusive write-lock (block other agents)</span>
          </label>
          <button
            type="submit"
            disabled={!newName.trim()}
            className="w-full rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-45 cursor-pointer dark:bg-[#363a45] dark:text-[#f5f6f8] dark:hover:bg-[#434856]"
          >
            Create Session{hasSelection ? " with Selection" : ""}
          </button>
        </form>
      )}

      {/* Session Switcher Pills */}
      <div className="space-y-1.5">
        <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
          Sessions ({sessions.length})
        </div>
        <div className="space-y-1">
          {sessions.map((session) => {
            const isActive = session.id === activeSession?.id;
            const sTheme = FOCUS_COLOR_THEMES[session.color];
            const itemCount = session.nodeIds.length + session.groupIds.length;
            return (
              <button
                key={session.id}
                type="button"
                data-focus-session-id={session.id}
                onClick={() => void selectActiveFocusSession(session.id)}
                className={`flex w-full items-center justify-between gap-2 rounded-xl border px-2.5 py-2 text-left transition-all cursor-pointer ${
                  isActive
                    ? `${sTheme.cardBorder} ${sTheme.cardBg} shadow-2xs dark:shadow-none`
                    : "border-slate-200/80 bg-white hover:border-slate-300 hover:bg-slate-50/60 dark:border-transparent dark:bg-[#23252b] dark:hover:bg-[#2a2d35]"
                }`}
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${sTheme.dot}`} />
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-xs font-semibold text-slate-900">
                        {session.name}
                      </span>
                      {session.exclusiveWriteLock && (
                        <Lock className="h-3 w-3 shrink-0 text-amber-600" />
                      )}
                      {session.restrictionMode !== "unrestricted" && (
                        <span className="rounded bg-slate-900/8 px-1 py-0.2 text-[9px] font-semibold uppercase text-slate-600">
                          {session.restrictionMode === "isolated" ? "Iso" : "Write"}
                        </span>
                      )}
                    </div>
                    {session.assignedAgent && (
                      <div className="mt-0.5 flex items-center gap-1 text-[10px] text-slate-500">
                        <Bot className="h-2.5 w-2.5 text-emerald-600" />
                        <span className="truncate">{session.assignedAgent}</span>
                      </div>
                    )}
                  </div>
                </div>
                <span className="shrink-0 rounded-full bg-white/90 px-1.5 py-0.5 text-[10px] font-bold text-slate-600 ring-1 ring-slate-200/80 dark:bg-[#1c1e24] dark:text-[#cfd3dc] dark:ring-0">
                  {itemCount}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Active Session Configuration */}
      {activeSession && (
        <div className="space-y-3 border-t border-slate-100 pt-3 dark:border-white/[0.06]">
          {/* Name + Color + Delete */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                Active Session Settings
              </span>
              <div className="flex items-center gap-1">
                {focusedCount > 0 && (
                  <button
                    type="button"
                    onClick={() => void clearFocus()}
                    className="rounded-md px-1.5 py-0.5 text-[10px] font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-800 cursor-pointer"
                  >
                    Clear items
                  </button>
                )}
                {sessions.length > 1 && (
                  <button
                    type="button"
                    onClick={() => void deleteFocusSession(activeSession.id)}
                    title="Delete this focus session"
                    className="rounded-md p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600 cursor-pointer"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>

            <div>
              <input
                value={nameDraft}
                onChange={(e) => {
                  markFieldDirty("name");
                  setNameDraft(e.target.value);
                }}
                onBlur={() => void commitSessionName()}
                onKeyDown={(e) => e.key === "Enter" && void commitSessionName()}
                placeholder="Focus session name"
                className="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-2.5 py-1.5 text-xs font-semibold text-slate-800 focus:border-indigo-400 focus:bg-white focus:outline-none dark:border-transparent dark:bg-[#15161a] dark:text-[#eceef2] dark:focus:bg-[#111216]"
              />
              {renderFieldConflict("name", () => void commitSessionName({ forceLatest: true }))}
            </div>

            <div>
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  {FOCUS_COLOR_LIST.map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => void updateFocusSession(activeSession.id, { color: c })}
                      title={`Color: ${c}`}
                      className={`h-3.5 w-3.5 rounded-full ${FOCUS_COLOR_THEMES[c].dot} cursor-pointer ${
                        activeSession.color === c
                          ? "ring-2 ring-slate-700 ring-offset-1 dark:ring-white/80 dark:ring-offset-[#1c1d21]"
                          : ""
                      }`}
                    />
                  ))}
                </div>
                <div className="flex min-w-0 flex-1 items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 dark:border-transparent dark:bg-[#15161a]">
                  <Bot className="h-3 w-3 shrink-0 text-emerald-600 dark:text-emerald-400" />
                  <input
                    value={agentDraft}
                    onChange={(e) => {
                      markFieldDirty("agent");
                      setAgentDraft(e.target.value);
                    }}
                    onBlur={() => void commitAssignedAgent()}
                    onKeyDown={(e) => e.key === "Enter" && void commitAssignedAgent()}
                    placeholder="Assign agent…"
                    className="min-w-0 flex-1 bg-transparent text-[11px] text-slate-700 placeholder:text-slate-400 focus:outline-none dark:text-[#eceef2] dark:placeholder:text-[#6e737f]"
                  />
                </div>
              </div>
              {renderFieldConflict("agent", () => void commitAssignedAgent({ forceLatest: true }))}
            </div>
          </div>

          {/* Sandbox & Restrictions Card */}
          <div className="space-y-2.5 rounded-2xl border border-slate-200/90 bg-slate-50/70 p-2.5 dark:border-transparent dark:bg-[#23252b]">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-[#969ba6]">
                <ShieldCheck className="h-3 w-3 text-indigo-600 dark:text-[#b4bac6]" />
                Agent Sandbox
              </span>
              <button
                type="button"
                onClick={() => void copyScopedMcp()}
                title="Copy scoped MCP config bound to this focus session"
                className="inline-flex items-center gap-1 rounded-lg bg-white px-2 py-0.5 text-[10px] font-semibold text-slate-700 ring-1 ring-slate-200 hover:bg-slate-100 cursor-pointer dark:bg-[#2f323b] dark:text-[#e4e6eb] dark:ring-0 dark:hover:bg-[#3a3e4a]"
              >
                {copiedMcp ? (
                  <>
                    <Check className="h-2.5 w-2.5 text-emerald-600 dark:text-emerald-400" />
                    <span>Copied MCP</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-2.5 w-2.5" />
                    <span>Copy Scoped MCP</span>
                  </>
                )}
              </button>
            </div>

            <p className="text-[10px] leading-snug text-slate-500">
              Write &amp; isolation rules are enforced on scoped MCP and WebSocket agent connections; the human canvas UI remains unrestricted.
            </p>

            <div className="grid grid-cols-3 gap-1 rounded-xl dark:bg-[#15161a] dark:p-0.5">
              {RESTRICTION_OPTIONS.map((opt) => {
                const Icon = opt.icon;
                const active = activeSession.restrictionMode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    title={opt.desc}
                    onClick={() =>
                      void updateFocusSession(activeSession.id, { restrictionMode: opt.id })
                    }
                    className={`flex items-center justify-center gap-1 rounded-lg px-1.5 py-1.5 text-[10px] font-semibold transition-colors cursor-pointer ${
                      active
                        ? "bg-slate-900 text-white shadow-2xs dark:bg-[#333640] dark:text-[#f5f6f8] dark:shadow-none"
                        : "bg-white text-slate-600 ring-1 ring-slate-200/80 hover:bg-slate-100 dark:bg-transparent dark:text-[#8e93a0] dark:ring-0 dark:hover:bg-[#25272e] dark:hover:text-[#eceef2]"
                    }`}
                  >
                    <Icon className="h-3 w-3 shrink-0" />
                    <span className="truncate">{opt.label}</span>
                  </button>
                );
              })}
            </div>

            <p className="text-[10px] leading-relaxed text-slate-500">
              {RESTRICTION_OPTIONS.find((o) => o.id === activeSession.restrictionMode)?.desc}
            </p>

            <div className="space-y-1.5 pt-0.5">
              <button
                type="button"
                onClick={() =>
                  void updateFocusSession(activeSession.id, {
                    exclusiveWriteLock: !activeSession.exclusiveWriteLock,
                  })
                }
                className={`flex w-full items-center justify-between rounded-xl border px-2.5 py-1.5 text-left text-[11px] transition-colors cursor-pointer ${
                  activeSession.exclusiveWriteLock
                    ? "border-amber-300 bg-amber-50 text-amber-900 dark:border-transparent dark:bg-[#332a1d] dark:text-[#f2d096]"
                    : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-transparent dark:bg-[#1a1c21] dark:text-[#c7cbd4] dark:hover:bg-[#2b2e37]"
                }`}
              >
                <span className="inline-flex items-center gap-1.5 font-semibold">
                  {activeSession.exclusiveWriteLock ? (
                    <Lock className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
                  ) : (
                    <Unlock className="h-3.5 w-3.5 text-slate-400" />
                  )}
                  Exclusive Write-Lock
                </span>
                <span
                  className={`rounded-full px-1.5 py-0.2 text-[9px] font-bold ${
                    activeSession.exclusiveWriteLock
                      ? "bg-amber-500 text-white dark:bg-amber-400/90 dark:text-[#141518]"
                      : "bg-slate-100 text-slate-500 dark:bg-[#2c2f37] dark:text-[#969ba6]"
                  }`}
                >
                  {activeSession.exclusiveWriteLock ? "LOCKED" : "OFF"}
                </span>
              </button>

              {activeSession.restrictionMode !== "unrestricted" && (
                <button
                  type="button"
                  onClick={() =>
                    void updateFocusSession(activeSession.id, {
                      allowCreate: !activeSession.allowCreate,
                    })
                  }
                  className="flex w-full items-center justify-between rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-left text-[11px] text-slate-700 hover:bg-slate-50 cursor-pointer dark:border-transparent dark:bg-[#1a1c21] dark:text-[#c7cbd4] dark:hover:bg-[#2b2e37]"
                >
                  <span className="font-medium">Allow creating items (auto-join)</span>
                  <span
                    className={`rounded-full px-1.5 py-0.2 text-[9px] font-bold ${
                      activeSession.allowCreate
                        ? "bg-emerald-600 text-white dark:bg-[#234034] dark:text-emerald-300"
                        : "bg-slate-100 text-slate-500 dark:bg-[#2c2f37] dark:text-[#969ba6]"
                    }`}
                  >
                    {activeSession.allowCreate ? "ON" : "OFF"}
                  </span>
                </button>
              )}
            </div>
          </div>

          {/* Direct Orca Agent Launch / Dispatch for this Focus Session */}
          {inOrca && (
            <div className="space-y-2 rounded-2xl border border-emerald-200/80 bg-emerald-50/40 p-2.5 dark:border-transparent dark:bg-[#23252b]">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-emerald-700 dark:text-[#969ba6]">
                  <Bot className="h-3 w-3 dark:text-emerald-400" />
                  Orca Agent Handoff
                </span>
                {orcaStatus && (
                  <span className="text-[10px] font-semibold text-emerald-700 dark:text-emerald-400">
                    {orcaStatus}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1.5">
                <select
                  value={launchAgentKind}
                  onChange={(e) => setLaunchAgentKind(e.target.value)}
                  aria-label="Orca agent type"
                  className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 focus:border-indigo-400 focus:outline-none dark:border-transparent dark:bg-[#15161a] dark:text-[#e4e6eb]"
                >
                  {ORCA_AGENT_CHOICES.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.shortLabel}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={orcaBusy}
                  onClick={async () => {
                    setOrcaBusy(true);
                    setOrcaStatus(null);
                    try {
                      const launched = await launchOrcaAgent({
                        agent: launchAgentKind,
                        focusSessionRef: activeSession.name,
                        prompt: orcaInstruction.trim() || undefined,
                      });
                      if (launched) {
                        setOrcaInstruction("");
                        setOrcaStatus("Launched!");
                        setTimeout(() => setOrcaStatus(null), 2200);
                      }
                    } finally {
                      setOrcaBusy(false);
                    }
                  }}
                  className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg bg-slate-900 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer dark:bg-[#32353f] dark:text-[#f5f6f8] dark:hover:bg-[#3d414e]"
                >
                  <Rocket className="h-3 w-3 text-emerald-400" />
                  <span>Launch</span>
                </button>
              </div>

              <input
                value={orcaInstruction}
                onChange={(e) => setOrcaInstruction(e.target.value)}
                placeholder="Optional instruction for this focus…"
                className="w-full rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] text-slate-700 placeholder:text-slate-400 focus:border-indigo-400 focus:outline-none dark:border-transparent dark:bg-[#15161a] dark:text-[#eceef2] dark:placeholder:text-[#6e737f]"
              />

              {(() => {
                const terminalAgents = (orcaContext?.agents ?? []).filter(
                  (a): a is typeof a & { terminalId: string } => Boolean(a.terminalId),
                );
                if (terminalAgents.length === 0) return null;

                // Count open pins scoped to this focus session (or whole board if session is empty)
                const scopedNodeSet = new Set(activeSession.nodeIds);
                for (const n of document?.nodes ?? []) {
                  if (n.groupId && activeSession.groupIds.includes(n.groupId)) {
                    scopedNodeSet.add(n.id);
                  }
                }
                const hasScopedTargets = scopedNodeSet.size > 0 || activeSession.groupIds.length > 0;
                const openPinsCount = (document?.threads ?? []).filter((t) => {
                  if (t.status !== "open") return false;
                  if (!hasScopedTargets) return true;
                  return t.anchor.kind === "node-point"
                    ? scopedNodeSet.has(t.anchor.nodeId)
                    : t.focusSessionId === activeSession.id;
                }).length;

                return (
                  <div className="space-y-1.5 pt-0.5">
                    <div className="flex flex-wrap gap-1">
                      {terminalAgents.map((agent) => {
                        const label = agent.title || agent.agent || "Agent";
                        const isAssigned =
                          Boolean(activeSession.assignedAgent) &&
                          (label.toLowerCase().includes(activeSession.assignedAgent!.toLowerCase()) ||
                            activeSession.assignedAgent!.toLowerCase().includes((agent.agent || "").toLowerCase()));
                        return (
                          <button
                            key={agent.terminalId}
                            type="button"
                            disabled={orcaBusy}
                            onClick={async () => {
                              setOrcaBusy(true);
                              setOrcaStatus(null);
                              try {
                                const ok = await sendToOrcaAgent({
                                  terminalId: agent.terminalId,
                                  focusSessionRef: activeSession.name,
                                  text: orcaInstruction.trim() || undefined,
                                });
                                if (ok) {
                                  setOrcaInstruction("");
                                  setOrcaStatus(`Sent to ${label}`);
                                  setTimeout(() => setOrcaStatus(null), 2200);
                                }
                              } finally {
                                setOrcaBusy(false);
                              }
                            }}
                            title={`Send "${activeSession.name}" focus brief${orcaInstruction.trim() ? " + instruction" : ""} to ${label}`}
                            className={`inline-flex max-w-full items-center gap-1 rounded-lg px-2 py-1 text-[10px] font-semibold disabled:opacity-50 cursor-pointer ${
                              isAssigned
                                ? "bg-indigo-600 text-white hover:bg-indigo-700 dark:bg-[#353944] dark:text-[#f5f6f8] dark:hover:bg-[#414654]"
                                : "bg-white text-slate-700 ring-1 ring-slate-200 hover:bg-indigo-50 hover:text-indigo-700 dark:bg-[#2d3039] dark:text-[#dfe2e8] dark:ring-0 dark:hover:bg-[#383c48]"
                            }`}
                          >
                            <Send className={`h-2.5 w-2.5 shrink-0 ${isAssigned ? "text-emerald-300" : "text-indigo-600 dark:text-[#aeb3be]"}`} />
                            <span className="truncate">Send to {label}</span>
                          </button>
                        );
                      })}
                    </div>

                    {openPinsCount > 0 && (
                      <button
                        type="button"
                        disabled={orcaBusy}
                        onClick={async () => {
                          const target =
                            terminalAgents.find(
                              (a) =>
                                activeSession.assignedAgent &&
                                (a.title || a.agent || "")
                                  .toLowerCase()
                                  .includes(activeSession.assignedAgent.toLowerCase()),
                            ) ?? terminalAgents[0];
                          const label = target.title || target.agent || "Agent";
                          setOrcaBusy(true);
                          setOrcaStatus(null);
                          try {
                            const ok = await sendToOrcaAgent({
                              terminalId: target.terminalId,
                              focusSessionRef: activeSession.name,
                              allOpenPins: true,
                              text: orcaInstruction.trim() || undefined,
                            });
                            if (ok) {
                              setOrcaInstruction("");
                              setOrcaStatus(`Sent ${openPinsCount} pin${openPinsCount === 1 ? "" : "s"} to ${label}`);
                              setTimeout(() => setOrcaStatus(null), 2200);
                            }
                          } finally {
                            setOrcaBusy(false);
                          }
                        }}
                        className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-indigo-200/80 bg-white px-2.5 py-1 text-[10px] font-semibold text-indigo-700 hover:bg-indigo-50 disabled:opacity-50 cursor-pointer"
                      >
                        <Send className="h-2.5 w-2.5" />
                        <span>
                          Send {openPinsCount} Open Pin{openPinsCount === 1 ? "" : "s"} to Agent
                        </span>
                      </button>
                    )}
                  </div>
                );
              })()}
            </div>
          )}

          {/* Quick Action to Add Current Selection */}
          {hasSelection && (
            <button
              type="button"
              onClick={() => void focusCurrentSelection(true)}
              className={`flex w-full items-center justify-center gap-1.5 rounded-xl px-3 py-2 text-xs font-semibold shadow-xs transition-colors cursor-pointer ${theme.activeButton}`}
            >
              <Crosshair className="h-3.5 w-3.5" />
              <span>Toggle Selection in &ldquo;{activeSession.name}&rdquo; (F)</span>
            </button>
          )}

          {/* Focused Targets List */}
          <div>
            <div className="mb-1.5 flex items-center justify-between text-[10px]">
              <span className="font-semibold uppercase tracking-wider text-slate-400">
                Targets in &ldquo;{activeSession.name}&rdquo; ({focusedCount})
              </span>
            </div>

            {focusedCount === 0 ? (
              <div className="rounded-2xl border border-dashed border-slate-200 p-4 text-center">
                <Crosshair className="mx-auto h-4 w-4 text-slate-300" />
                <p className="mt-1.5 text-xs font-medium text-slate-600">No items in this session</p>
                <p className="mt-0.5 text-[11px] leading-relaxed text-slate-400">
                  Select cards or groups and press{" "}
                  <kbd className="rounded bg-slate-100 px-1 py-0.5 font-semibold text-slate-600">F</kbd>{" "}
                  or click their crosshair icon.
                </p>
              </div>
            ) : (
              <div className="space-y-1.5">
                {focusedGroups.map((group) => (
                  <div
                    key={group.id}
                    className={`flex items-center justify-between gap-2 rounded-xl border px-2.5 py-1.5 ${theme.cardBorder} ${theme.cardBg}`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        const el = containerRef?.current;
                        panToGroup(group.id, el?.clientWidth ?? 1200, el?.clientHeight ?? 800);
                      }}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer"
                    >
                      <FolderOpen className={`h-3.5 w-3.5 shrink-0 ${theme.textAccent}`} />
                      <div className="min-w-0">
                        <div className="truncate text-xs font-semibold text-slate-800">{group.title}</div>
                        <div className="text-[10px] text-slate-500">Group</div>
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void toggleFocusSessionItems(activeSession.id, {
                          groupIds: [group.id],
                          mode: "remove",
                        })
                      }
                      title="Remove from session"
                      className="rounded-lg p-1 text-slate-400 hover:bg-white/70 hover:text-slate-800 cursor-pointer"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}

                {focusedNodes.map((node) => (
                  <div
                    key={node.id}
                    className={`flex items-center justify-between gap-2 rounded-xl border px-2.5 py-1.5 ${theme.cardBorder} ${theme.cardBg}`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        const el = containerRef?.current;
                        panToNode(node.id, el?.clientWidth ?? 1200, el?.clientHeight ?? 800);
                      }}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer"
                    >
                      {node.type === "image" ? (
                        <ImageIcon className="h-3.5 w-3.5 shrink-0 text-indigo-600" />
                      ) : node.type === "video" ? (
                        <Film className="h-3.5 w-3.5 shrink-0 text-rose-600" />
                      ) : node.type === "web-preview" ? (
                        <Globe className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
                      ) : (
                        <StickyNote className="h-3.5 w-3.5 shrink-0 text-amber-600" />
                      )}
                      <div className="min-w-0">
                        <div className="truncate text-xs font-semibold text-slate-800">{node.title}</div>
                        <div className="text-[10px] capitalize text-slate-500">
                          {node.type.replace("-", " ")}
                        </div>
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void toggleFocusSessionItems(activeSession.id, {
                          nodeIds: [node.id],
                          mode: "remove",
                        })
                      }
                      title="Remove from session"
                      className="rounded-lg p-1 text-slate-400 hover:bg-white/70 hover:text-slate-800 cursor-pointer"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Focus Cue Note */}
          <div>
            <label className="text-[10px] font-semibold uppercase tracking-wider text-slate-400">
              Focus Cue for Agent
            </label>
            <textarea
              rows={3}
              value={noteDraft}
              onChange={(e) => {
                markFieldDirty("note");
                setNoteDraft(e.target.value);
              }}
              onBlur={() => void commitSessionNote()}
              placeholder="Optional instructions for agents working in this focus session…"
              className="mt-1 w-full resize-y rounded-xl border border-slate-200 bg-slate-50/70 px-2.5 py-2 text-xs leading-relaxed text-slate-700 placeholder:text-slate-400 focus:border-indigo-400 focus:bg-white focus:outline-none"
            />
            {renderFieldConflict("note", () => void commitSessionNote({ forceLatest: true }))}
          </div>

          {/* Spotlight & Auto-Follow Controls */}
          <div className="space-y-2 border-t border-slate-100 pt-2.5">
            <div className="rounded-xl border border-slate-200 bg-white p-2 space-y-2">
              <button
                type="button"
                onClick={toggleFocusSpotlightDim}
                className="flex w-full items-center justify-between text-left cursor-pointer"
              >
                <div className="flex items-center gap-2">
                  <Eye className="h-4 w-4 text-amber-600" />
                  <div>
                    <div className="text-xs font-semibold text-slate-800">Spotlight Dim</div>
                    <div className="text-[10px] text-slate-500">
                      Dim unfocused cards on the canvas
                    </div>
                  </div>
                </div>
                <span
                  className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                    focusSpotlightDim
                      ? "bg-amber-500 text-white dark:bg-[#4c3f28] dark:text-[#fde68a]"
                      : "bg-slate-100 text-slate-500 dark:bg-[#191a1f] dark:text-[#8e93a0]"
                  }`}
                >
                  {focusSpotlightDim ? "ON" : "OFF"}
                </span>
              </button>
              {focusSpotlightDim && (
                <div className="grid grid-cols-2 gap-1 rounded-lg bg-slate-100 p-0.5 text-[10px] font-semibold dark:bg-[#15161a]">
                  <button
                    type="button"
                    onClick={() => setFocusDimMode("active-session")}
                    className={`rounded-md py-1 cursor-pointer ${
                      focusDimMode === "active-session"
                        ? "bg-white text-slate-900 shadow-2xs dark:bg-[#333640] dark:text-[#f5f6f8] dark:shadow-none"
                        : "text-slate-500 dark:text-[#8e93a0]"
                    }`}
                  >
                    Active Session Only
                  </button>
                  <button
                    type="button"
                    onClick={() => setFocusDimMode("all-sessions")}
                    className={`rounded-md py-1 cursor-pointer ${
                      focusDimMode === "all-sessions"
                        ? "bg-white text-slate-900 shadow-2xs"
                        : "text-slate-500"
                    }`}
                  >
                    All Sessions
                  </button>
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={toggleAutoFollowFocus}
              className={`flex w-full items-center justify-between rounded-xl border px-3 py-2 text-left transition-colors cursor-pointer ${
                autoFollowFocus
                  ? "border-slate-900 bg-slate-900 text-white"
                  : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
              }`}
            >
              <div className="flex items-center gap-2">
                <Link2 className="h-4 w-4" />
                <div>
                  <div className="text-xs font-semibold">Auto-Follow Selection</div>
                  <div
                    className={`text-[10px] ${
                      autoFollowFocus ? "text-slate-300" : "text-slate-500"
                    }`}
                  >
                    Sync selections into &ldquo;{activeSession.name}&rdquo;
                  </div>
                </div>
              </div>
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                  autoFollowFocus ? "bg-white text-slate-900" : "bg-slate-100 text-slate-500"
                }`}
              >
                {autoFollowFocus ? "ON" : "OFF"}
              </span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
