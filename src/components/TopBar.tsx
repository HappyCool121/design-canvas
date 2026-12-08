import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Bot,
  Crosshair,
  Eye,
  EyeOff,
  FileCode2,
  Gauge,
  Globe,
  History,
  Layers,
  Lock,
  Maximize2,
  Minus,
  PanelRight,
  Plus,
  Redo2,
  Snowflake,
  Undo2,
  Wifi,
  WifiOff,
  Zap,
} from "lucide-react";
import { FOCUS_COLOR_THEMES } from "../canvas/focusColors";
import { useContainerWidth } from "../hooks/useContainerWidth";
import { useCanvasStore, type CanvasPerfMode } from "../store/useCanvasStore";
import { zoomAtPoint } from "../canvas/viewport";

interface TopBarProps {
  containerRef: React.RefObject<HTMLDivElement | null>;
}

export function TopBar({ containerRef }: TopBarProps) {
  const {
    document,
    connectionStatus,
    viewport,
    perfMode,
    livePreviewCount,
    showPins,
    inspectorOpen,
    recentActivity,
    historyEntries,
    undoHistoryEntries,
    historyConflicts,
    undoneSourceVersions,
    redoStack,
    undoRedoInFlight,
    isReadOnlyEditor,
    runtimeMode,
    boards,
    orcaContext,
    renameBoard,
    switchBoard,
    createNewBoard,
    openInOrcaBrowser,
    openInOrcaEditor,
    setViewport,
    setPerfMode,
    fitToContent,
    toggleShowPins,
    toggleInspector,
    openPanelTab,
    undoLastVersion,
    redoLastVersion,
    setAgentModalOpen,
  } = useCanvasStore();

  const containerWidth = useContainerWidth(containerRef);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(document?.name ?? "Untitled Design Board");
  const [nameConflict, setNameConflict] = useState<string | null>(null);
  const nameDirtyRef = useRef(false);
  const editStartVersionRef = useRef<number | undefined>(undefined);
  const nameEditGenRef = useRef(0);
  const failedNameGenRef = useRef<number | null>(null);
  const renamingRef = useRef(false);
  const cancelledNameEditRef = useRef(false);
  const lastBoardIdRef = useRef<string | null>(document?.id ?? null);

  useEffect(() => {
    const nextBoardId = document?.id ?? null;
    if (nextBoardId !== lastBoardIdRef.current) {
      lastBoardIdRef.current = nextBoardId;
      nameDirtyRef.current = false;
      editStartVersionRef.current = undefined;
      failedNameGenRef.current = null;
      renamingRef.current = false;
      cancelledNameEditRef.current = false;
      setNameConflict(null);
      setEditingName(false);
      setNameDraft(document?.name ?? "Untitled Design Board");
      return;
    }
    if (!editingName && !nameDirtyRef.current && document?.name) {
      setNameDraft(document.name);
    }
  }, [document?.id, document?.name, editingName]);

  const discardNameEdit = () => {
    cancelledNameEditRef.current = true;
    nameDirtyRef.current = false;
    editStartVersionRef.current = undefined;
    failedNameGenRef.current = null;
    setNameConflict(null);
    setNameDraft(document?.name ?? "Untitled Design Board");
    setEditingName(false);
  };

  const commitName = async (options?: { forceLatest?: boolean }) => {
    if (cancelledNameEditRef.current) {
      cancelledNameEditRef.current = false;
      return;
    }
    if (renamingRef.current) return;
    if (isReadOnlyEditor) {
      nameDirtyRef.current = false;
      editStartVersionRef.current = undefined;
      failedNameGenRef.current = null;
      setNameConflict(null);
      setEditingName(false);
      if (document?.name) setNameDraft(document.name);
      return;
    }
    const trimmed = nameDraft.trim();
    if (!trimmed || trimmed === document?.name) {
      nameDirtyRef.current = false;
      editStartVersionRef.current = undefined;
      failedNameGenRef.current = null;
      setNameConflict(null);
      setEditingName(false);
      if (document?.name) setNameDraft(document.name);
      return;
    }

    const commitGen = nameEditGenRef.current;
    if (!options?.forceLatest && failedNameGenRef.current === commitGen) {
      return;
    }

    const targetBoardId = document?.id ?? null;
    const latestVersion =
      useCanvasStore.getState().document?.currentVersion ?? document?.currentVersion;
    const expectedVersion = options?.forceLatest
      ? latestVersion
      : (editStartVersionRef.current ?? latestVersion);

    renamingRef.current = true;
    let ok = false;
    try {
      ok = await renameBoard(trimmed, expectedVersion);
    } finally {
      renamingRef.current = false;
    }

    if (lastBoardIdRef.current !== targetBoardId) return;

    if (ok) {
      failedNameGenRef.current = null;
      setNameConflict(null);
      if (nameEditGenRef.current === commitGen) {
        nameDirtyRef.current = false;
        editStartVersionRef.current = undefined;
        setNameDraft(trimmed);
        setEditingName(false);
      } else {
        editStartVersionRef.current =
          useCanvasStore.getState().document?.currentVersion ?? document?.currentVersion;
      }
    } else {
      nameDirtyRef.current = true;
      failedNameGenRef.current = commitGen;
      setEditingName(true);
      const storeErr = useCanvasStore.getState().errorMessage;
      setNameConflict(
        storeErr || "Board changed while renaming — save anyway or reload latest.",
      );
    }
  };

  const zoomBy = (factor: number) => {
    const el = containerRef.current;
    const cx = (el?.clientWidth ?? 1200) / 2;
    const cy = (el?.clientHeight ?? 800) / 2;
    setViewport((prev) => zoomAtPoint(prev, prev.zoom * factor, cx, cy));
  };

  const resetZoom = () => {
    const el = containerRef.current;
    const cx = (el?.clientWidth ?? 1200) / 2;
    const cy = (el?.clientHeight ?? 800) / 2;
    setViewport((prev) => zoomAtPoint(prev, 1, cx, cy));
  };

  const handleFit = () => {
    const el = containerRef.current;
    if (!el) return;
    fitToContent(el.clientWidth, el.clientHeight);
  };

  const openThreadCount = (document?.threads ?? []).filter((t) => t.status === "open").length;
  const focusSessions = document?.focusSessions ?? [];
  const activeFocusSession =
    focusSessions.find((s) => s.id === document?.activeFocusSessionId) ?? focusSessions[0] ?? null;
  const focusedCount = focusSessions.reduce(
    (sum, s) => sum + s.nodeIds.length + s.groupIds.length,
    0,
  );
  const totalWebPreviews = (document?.nodes ?? []).filter((n) => n.type === "web-preview").length;
  const undoneSet = new Set(undoneSourceVersions);
  const undoSourceEntries = undoHistoryEntries.length > 0 ? undoHistoryEntries : historyEntries;
  const latestUndoable = undoSourceEntries.find(
    (e) =>
      e.actor.role === "human" &&
      e.action !== "canvas:init" &&
      e.action !== "checkpoint:created" &&
      e.action !== "change:reverted" &&
      e.action !== "version:reverted" &&
      e.changeCount > 0 &&
      !undoneSet.has(e.version),
  );
  const canRedo = redoStack.length > 0;
  const manifestMcpPort = orcaContext?.manifestMcpPort;
  const portConflict = Boolean(
    orcaContext?.portConflict ||
      (manifestMcpPort && orcaContext?.serverPort && orcaContext.serverPort !== manifestMcpPort),
  );

  const perfOptions: { id: CanvasPerfMode; label: string; title: string }[] = [
    {
      id: "auto",
      label: "Auto",
      title: "Auto: keeps up to 4 nearby previews live, bakes off-screen & zoomed-out previews",
    },
    {
      id: "eco",
      label: "Eco",
      title: "Eco: shows baked PNG snapshots for all previews until hovered or interacted (max FPS)",
    },
    {
      id: "live",
      label: "Live",
      title: "Live: runs all in-viewport previews live (still unmounts off-screen & collapsed)",
    },
  ];

  const cyclePerfMode = () => {
    const order: CanvasPerfMode[] = ["auto", "eco", "live"];
    const next = order[(order.indexOf(perfMode) + 1) % order.length];
    setPerfMode(next);
  };

  // Width-budgeted progressive culling calibrated to actual pill widths so left and right
  // chrome never collide or clip the board name/version pill on split Orca tabs.
  const hasPreviews = totalWebPreviews > 0;
  const isStandalone = runtimeMode === "standalone";
  const standaloneOffset = isStandalone ? 90 : 0;
  const showPerfFull = hasPreviews && containerWidth >= 1040 + standaloneOffset;
  const showPerfCompact = hasPreviews && !showPerfFull && containerWidth >= 400;
  const showPerfCounter = hasPreviews && containerWidth >= 1340 + standaloneOffset;
  const showFocusPill = containerWidth >= 1360 + standaloneOffset;
  const showPinsLabel = containerWidth >= 1240 + standaloneOffset;
  const showHandoffLabel = containerWidth >= 1220 + standaloneOffset;
  const showSyncLabel = containerWidth >= 1120 + standaloneOffset;
  const showSyncWifiIcon = containerWidth >= 480;
  const showBoardSwitcher =
    runtimeMode === "orca-browser" && boards.length > 0 && containerWidth >= 1080;
  const showAgentLabel = containerWidth >= (hasPreviews ? 800 : 720) + standaloneOffset;
  const showZoom = containerWidth >= (hasPreviews ? 680 : 600) + standaloneOffset;
  const showHandoffIcon = containerWidth >= 560;
  const showUndo = containerWidth >= 460;
  const showVersionPill = containerWidth >= 360;
  const showPanelLabel = isStandalone && containerWidth >= 860;

  return (
    <>
      <header className="pointer-events-none fixed inset-x-0 top-0 z-30 flex items-center justify-between gap-2 px-3 py-2.5">
        {/* Left Pill: Brand, Board Name & Live Sync */}
        <div className="pointer-events-auto flex min-w-0 flex-shrink items-center gap-2 overflow-hidden rounded-2xl border border-slate-200/90 bg-white/92 px-2.5 py-1.5 shadow-sm shadow-slate-900/5 backdrop-blur-md dark:border-transparent dark:bg-[#1e2025]/96 dark:shadow-[0_6px_22px_rgba(0,0,0,0.45)]">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-indigo-600 text-white shadow-xs dark:bg-[#2f323b] dark:text-[#eceef2] dark:shadow-none">
            <Layers className="h-4 w-4" />
          </div>

          {editingName && !isReadOnlyEditor ? (
            <input
              autoFocus
              value={nameDraft}
              title={nameConflict ?? undefined}
              onChange={(e) => {
                cancelledNameEditRef.current = false;
                nameDirtyRef.current = true;
                nameEditGenRef.current += 1;
                setNameDraft(e.target.value);
              }}
              onBlur={() => void commitName()}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void commitName(nameConflict ? { forceLatest: true } : undefined);
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  discardNameEdit();
                }
              }}
              className={`w-40 min-w-0 rounded-lg border bg-white px-2 py-0.5 text-sm font-semibold text-slate-900 outline-none ${
                nameConflict ? "border-amber-400 ring-1 ring-amber-200" : "border-indigo-400"
              }`}
            />
          ) : (
            <button
              type="button"
              disabled={isReadOnlyEditor}
              onClick={() => {
                if (!isReadOnlyEditor) {
                  cancelledNameEditRef.current = false;
                  nameDirtyRef.current = false;
                  editStartVersionRef.current = document?.currentVersion;
                  failedNameGenRef.current = null;
                  setNameConflict(null);
                  setNameDraft(document?.name ?? "Untitled Design Board");
                  setEditingName(true);
                }
              }}
              title={
                isReadOnlyEditor
                  ? `${document?.name ?? "Board"} (read-only)`
                  : `${document?.name ?? "Board"} — click to rename`
              }
              className="min-w-[84px] max-w-48 truncate rounded-lg px-1.5 py-0.5 text-left text-sm font-semibold text-slate-800 hover:bg-slate-100 disabled:hover:bg-transparent disabled:cursor-default transition-colors cursor-pointer dark:text-[#eceef2] dark:hover:bg-[#2a2d35]"
            >
              {document?.name ?? "Loading…"}
            </button>
          )}

          {isReadOnlyEditor && (
            <span
              data-testid="readonly-badge"
              title="This canvas tab is open in read-only mode"
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-800"
            >
              <Lock className="h-2.5 w-2.5" />
              <span>Read-only</span>
            </span>
          )}

          <div className="h-4 w-px shrink-0 bg-slate-200" />

          <div
            className="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs font-medium"
            title={
              portConflict
                ? `Port ${orcaContext?.configuredPort ?? 4310} was occupied, so Design Canvas bound :${orcaContext?.serverPort}. Auto-injected MCP expects :${orcaContext?.configuredPort ?? 4310}. Stop the other process and reload plugin.`
                : connectionStatus === "connected"
                  ? runtimeMode === "standalone"
                    ? "Live synced with local server & MCP agents"
                    : `Connected to Orca Design Canvas worker · Auto-MCP: ${orcaContext?.mcpUrl ?? "http://127.0.0.1:4310/mcp"}`
                  : "Reconnecting to local canvas server…"
            }
          >
            {portConflict ? (
              <>
                <span className="h-2 w-2 shrink-0 rounded-full bg-amber-500" />
                {showSyncWifiIcon && <WifiOff className="h-3.5 w-3.5 shrink-0 text-amber-500" />}
                {showSyncLabel && (
                  <span className="whitespace-nowrap font-semibold text-amber-600">
                    Port :{orcaContext?.serverPort}
                  </span>
                )}
              </>
            ) : connectionStatus === "connected" ? (
              <>
                <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-500" />
                {showSyncWifiIcon && <Wifi className="h-3.5 w-3.5 shrink-0 text-emerald-600" />}
                {showSyncLabel && (
                  <span className="whitespace-nowrap text-slate-500">
                    {runtimeMode === "standalone" ? "Live" : "Orca MCP"}
                  </span>
                )}
              </>
            ) : (
              <>
                <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-amber-400" />
                {showSyncWifiIcon && <WifiOff className="h-3.5 w-3.5 shrink-0 text-amber-500" />}
                {showSyncLabel && <span className="whitespace-nowrap text-amber-600">Syncing</span>}
              </>
            )}
          </div>

        {/* Multi-Board Switcher (shown in Orca Browser mode when wide enough) */}
        {showBoardSwitcher && (
          <>
            <div className="h-4 w-px shrink-0 bg-slate-200" />
            <div className="flex shrink-0 items-center gap-1">
              <select
                value={document?.id ?? ""}
                onChange={(e) => {
                  const val = e.target.value;
                  if (val === "__new__") {
                    void createNewBoard();
                  } else if (val && val !== document?.id) {
                    void switchBoard(val);
                  }
                }}
                title="Switch workspace board"
                className="max-w-36 truncate rounded-lg border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] font-medium text-slate-700 focus:border-indigo-400 focus:outline-none cursor-pointer dark:border-transparent dark:bg-[#272a32] dark:text-[#e4e6eb]"
              >
                {boards.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
                <option value="__new__">+ New Board…</option>
              </select>
            </div>
          </>
        )}

        {/* Quick Handoff between Custom Editor and Live Embedded Browser */}
        {runtimeMode === "orca-editor" && showHandoffIcon && (
          <>
            <div className="h-4 w-px shrink-0 bg-slate-200" />
            <button
              type="button"
              onClick={() => void openInOrcaBrowser()}
              title="Open this board in Orca Embedded Browser for live interactive localhost website previews"
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg bg-indigo-50 px-2 py-1 text-[11px] font-semibold text-indigo-700 hover:bg-indigo-100 transition-colors cursor-pointer dark:bg-[#2c2f38] dark:text-[#eceef2] dark:hover:bg-[#353944]"
            >
              <Globe className="h-3.5 w-3.5 shrink-0" />
              {showHandoffLabel && <span>Live Browser</span>}
            </button>
          </>
        )}
        {runtimeMode === "orca-browser" && orcaContext?.workspace && showHandoffIcon && (
          <button
            type="button"
            onClick={() => void openInOrcaEditor()}
            title="Open this workspace's .canvas.json file in Orca's native editor tab"
            className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg bg-slate-100 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-200/80 transition-colors cursor-pointer dark:bg-[#272a32] dark:text-[#d5d9e2] dark:hover:bg-[#323640]"
          >
            <FileCode2 className="h-3.5 w-3.5 shrink-0" />
            {showHandoffLabel && <span>Editor Tab</span>}
          </button>
        )}

        {/* Version History Pill + Quick Undo */}
        {showVersionPill && (
          <>
            <div className="h-4 w-px shrink-0 bg-slate-200" />
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => openPanelTab("history")}
                title="Open Version History & Diffs"
                className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg px-2 py-0.5 text-[11px] font-semibold transition-colors cursor-pointer ${
                  historyConflicts.length > 0
                    ? "bg-amber-100 text-amber-900 hover:bg-amber-200/80 dark:bg-[#31291d] dark:text-[#f0cf93] dark:hover:bg-[#3d3324]"
                    : "bg-slate-100 text-slate-700 hover:bg-indigo-50 hover:text-indigo-700 dark:bg-[#272a32] dark:text-[#dfe2e8] dark:hover:bg-[#323640]"
                }`}
              >
                <History className="h-3 w-3 shrink-0" />
                <span>v{document?.currentVersion ?? 1}</span>
                {historyConflicts.length > 0 && (
                  <span className="rounded-full bg-amber-600 px-1 text-[9px] font-bold text-white">
                    {historyConflicts.length}
                  </span>
                )}
              </button>

              {showUndo && (
                <>
                  <button
                    type="button"
                    onClick={() => void undoLastVersion()}
                    disabled={!latestUndoable || undoRedoInFlight || isReadOnlyEditor}
                    title={
                      isReadOnlyEditor
                        ? "Read-only canvas"
                        : undoRedoInFlight
                          ? "Undo/redo in progress…"
                          : latestUndoable
                            ? `Undo your v${latestUndoable.version}: ${latestUndoable.summary} (⌘Z)`
                            : "No recent change to undo"
                    }
                    className="rounded-lg p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
                  >
                    <Undo2 className="h-3.5 w-3.5" />
                  </button>
                  {canRedo && (
                    <button
                      type="button"
                      onClick={() => void redoLastVersion()}
                      disabled={undoRedoInFlight || isReadOnlyEditor}
                      title={
                        isReadOnlyEditor
                          ? "Read-only canvas"
                          : undoRedoInFlight
                            ? "Undo/redo in progress…"
                            : "Redo undone change (⌘⇧Z)"
                      }
                      className="rounded-lg p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
                    >
                      <Redo2 className="h-3.5 w-3.5" />
                    </button>
                  )}
                </>
              )}
            </div>
          </>
        )}

        {activeFocusSession && focusSessions.length > 1 && showFocusPill && (
          <>
            <div className="h-4 w-px shrink-0 bg-slate-200" />
            <button
              type="button"
              onClick={() => openPanelTab("focus")}
              title={`Active focus session: ${activeFocusSession.name} (click to switch)`}
              className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg bg-slate-100/90 px-2 py-0.5 text-[11px] font-semibold text-slate-700 hover:bg-slate-200/70 cursor-pointer"
            >
              <span
                className={`h-2 w-2 rounded-full ${FOCUS_COLOR_THEMES[activeFocusSession.color].dot}`}
              />
              <span className="max-w-28 truncate">{activeFocusSession.name}</span>
            </button>
          </>
        )}
      </div>

      {/* Right Controls: Perf Mode + Canvas Zoom Controls + View/Agent Controls */}
      <div className="pointer-events-auto flex shrink-0 items-center gap-1.5">
        {/* Render Performance Mode Switcher (Full on wide tabs, compact cycle icon on narrow tabs) */}
        {showPerfFull && (
          <div
            data-testid="perf-mode-controls"
            className="flex shrink-0 items-center gap-1 rounded-2xl border border-slate-200/90 bg-white/92 p-1.5 shadow-sm shadow-slate-900/5 backdrop-blur-md dark:border-transparent dark:bg-[#1e2025]/96 dark:shadow-[0_6px_22px_rgba(0,0,0,0.45)]"
          >
            <div className="flex items-center gap-1 pl-1 pr-0.5 text-[11px] font-medium text-slate-500">
              {perfMode === "eco" ? (
                <Snowflake className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
              ) : perfMode === "live" ? (
                <Zap className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
              ) : (
                <Gauge className="h-3.5 w-3.5 text-indigo-600 dark:text-[#b4bac6]" />
              )}
              {showPerfCounter && (
                <span className="whitespace-nowrap text-[10px] font-semibold text-slate-600 dark:text-[#9ea3ae]">
                  {livePreviewCount}/{totalWebPreviews} live
                </span>
              )}
            </div>
            <div className="flex items-center rounded-xl bg-slate-100 p-0.5 dark:bg-[#141519]">
              {perfOptions.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setPerfMode(opt.id)}
                  title={opt.title}
                  className={`rounded-lg px-2 py-0.5 text-[11px] font-semibold transition-colors cursor-pointer ${
                    perfMode === opt.id
                      ? "bg-white text-slate-900 shadow-2xs dark:bg-[#32353f] dark:text-[#f5f6f8] dark:shadow-none"
                      : "text-slate-500 hover:text-slate-800 dark:text-[#8e93a0] dark:hover:text-[#eceef2]"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {showPerfCompact && (
          <button
            type="button"
            data-testid="perf-mode-controls"
            onClick={cyclePerfMode}
            title={`Preview mode: ${perfMode.toUpperCase()} (${livePreviewCount}/${totalWebPreviews} live) — click to cycle Auto → Eco → Live`}
            className="flex shrink-0 items-center justify-center rounded-2xl border border-slate-200/90 bg-white/92 p-2 shadow-sm shadow-slate-900/5 backdrop-blur-md hover:bg-slate-50 transition-colors cursor-pointer dark:border-transparent dark:bg-[#1e2025]/96 dark:hover:bg-[#292c34] dark:shadow-[0_6px_22px_rgba(0,0,0,0.45)]"
          >
            {perfMode === "eco" ? (
              <Snowflake className="h-4 w-4 text-sky-600 dark:text-sky-400" />
            ) : perfMode === "live" ? (
              <Zap className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
            ) : (
              <Gauge className="h-4 w-4 text-indigo-600 dark:text-[#b4bac6]" />
            )}
          </button>
        )}

        {/* Canvas Scaling Controls */}
        {showZoom && (
          <div
            data-testid="canvas-zoom-controls"
            className="flex shrink-0 items-center gap-0.5 rounded-2xl border border-slate-200/90 bg-white/92 p-1.5 shadow-sm shadow-slate-900/5 backdrop-blur-md dark:border-transparent dark:bg-[#1e2025]/96 dark:shadow-[0_6px_22px_rgba(0,0,0,0.45)]"
          >
            <button
              type="button"
              onClick={() => zoomBy(0.8)}
              title="Zoom out"
              className="rounded-xl p-1.5 text-slate-600 hover:bg-slate-100 cursor-pointer dark:text-[#aeb3be] dark:hover:bg-[#2b2e36] dark:hover:text-[#eceef2]"
            >
              <Minus className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={resetZoom}
              title="Reset zoom to 100%"
              className="min-w-11 whitespace-nowrap rounded-xl px-1.5 py-1 text-center text-xs font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer dark:text-[#eceef2] dark:hover:bg-[#2b2e36]"
            >
              {Math.round(viewport.zoom * 100)}%
            </button>
            <button
              type="button"
              onClick={() => zoomBy(1.25)}
              title="Zoom in"
              className="rounded-xl p-1.5 text-slate-600 hover:bg-slate-100 cursor-pointer dark:text-[#aeb3be] dark:hover:bg-[#2b2e36] dark:hover:text-[#eceef2]"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
            <div className="mx-0.5 h-4 w-px bg-slate-200 dark:bg-white/[0.08]" />
            <button
              type="button"
              onClick={handleFit}
              title="Fit all items to screen (Shift+1)"
              className="rounded-xl p-1.5 text-slate-600 hover:bg-slate-100 cursor-pointer dark:text-[#aeb3be] dark:hover:bg-[#2b2e36] dark:hover:text-[#eceef2]"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* View, Panel (standalone only) & Agent Controls */}
        <div className="flex shrink-0 items-center gap-1 rounded-2xl border border-slate-200/90 bg-white/92 p-1.5 shadow-sm shadow-slate-900/5 backdrop-blur-md dark:border-transparent dark:bg-[#1e2025]/96 dark:shadow-[0_6px_22px_rgba(0,0,0,0.45)]">
          <button
            type="button"
            onClick={toggleShowPins}
            title={showPins ? "Hide comment pins" : "Show comment pins"}
            className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-2 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
              showPins
                ? "bg-slate-100 text-slate-800 hover:bg-slate-200/70 dark:bg-[#2c2f38] dark:text-[#eceef2] dark:hover:bg-[#353944]"
                : "text-slate-500 hover:bg-slate-100 dark:text-[#8e93a0] dark:hover:bg-[#292c34]"
            }`}
          >
            {showPins ? <Eye className="h-3.5 w-3.5 shrink-0" /> : <EyeOff className="h-3.5 w-3.5 shrink-0" />}
            {showPinsLabel && <span>{showPins ? "Pins On" : "Pins Off"}</span>}
          </button>

          {isStandalone && (
            <button
              type="button"
              onClick={toggleInspector}
              title={inspectorOpen ? "Collapse side panel" : "Expand side panel"}
              className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-2 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                inspectorOpen
                  ? "bg-indigo-50 text-indigo-700 dark:bg-[#2f323c] dark:text-[#eceef2]"
                  : "text-slate-600 hover:bg-slate-100 dark:text-[#8e93a0] dark:hover:bg-[#292c34]"
              }`}
            >
              <PanelRight className="h-3.5 w-3.5 shrink-0" />
              {showPanelLabel && <span>Panel</span>}
              {focusedCount > 0 && (
                <span
                  title={`${focusedCount} focused for agent`}
                  className="inline-flex items-center gap-0.5 rounded-full bg-amber-500 px-1.5 py-0.2 text-[10px] font-bold text-white"
                >
                  <Crosshair className="h-2.5 w-2.5" />
                  {focusedCount}
                </span>
              )}
              {openThreadCount > 0 && (
                <span className="rounded-full bg-indigo-600 px-1.5 py-0.2 text-[10px] font-bold text-white dark:bg-[#3e4250]">
                  {openThreadCount}
                </span>
              )}
            </button>
          )}

          <button
            type="button"
            onClick={() => setAgentModalOpen(true)}
            title={
              isStandalone
                ? "Connect Agent via MCP"
                : `Orca Agents${orcaContext?.agents.length ? ` (${orcaContext.agents.length} running)` : ""}`
            }
            className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-white shadow-xs hover:bg-slate-800 transition-colors cursor-pointer dark:bg-[#2c2f38] dark:text-[#eceef2] dark:hover:bg-[#373b46] dark:shadow-none"
          >
            <Bot className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
            {showAgentLabel ? (
              <span>
                {isStandalone
                  ? "Connect Agent"
                  : `Orca Agents${orcaContext?.agents.length ? ` (${orcaContext.agents.length})` : ""}`}
              </span>
            ) : !isStandalone && orcaContext?.agents.length ? (
              <span className="text-[11px] font-semibold">{orcaContext.agents.length}</span>
            ) : null}
          </button>
        </div>
        </div>
      </header>

      {/* Board Rename Conflict Recovery Banner (floats below TopBar left pill so it is never clipped) */}
      {editingName && !isReadOnlyEditor && nameConflict && (
        <div
          role="alert"
          data-testid="board-rename-conflict"
          className="fixed left-3 top-15 z-40 max-w-sm rounded-xl border border-amber-200 bg-amber-50/98 px-3 py-2 text-[11px] text-amber-900 shadow-md backdrop-blur-md dark:border-transparent dark:bg-[#272219]/98 dark:text-[#f2d399]"
        >
          <div className="flex items-start gap-1.5">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
            <span className="min-w-0 flex-1 leading-snug">{nameConflict}</span>
          </div>
          <div className="mt-1.5 flex items-center justify-end gap-1.5">
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={discardNameEdit}
              className="rounded-md border border-amber-300/80 bg-white px-2 py-0.5 text-[10px] font-semibold text-amber-900 hover:bg-amber-100/60 cursor-pointer dark:border-transparent dark:bg-[#352e22] dark:text-[#f5dba7] dark:hover:bg-[#413829]"
            >
              Reload Latest
            </button>
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void commitName({ forceLatest: true })}
              className="rounded-md bg-amber-600 px-2 py-0.5 text-[10px] font-semibold text-white hover:bg-amber-700 cursor-pointer dark:bg-[#4c3f28] dark:text-[#fde68a] dark:hover:bg-[#5c4c30]"
            >
              Save Anyway
            </button>
          </div>
        </div>
      )}

      {/* Live Agent Activity Toast (floats below TopBar so it never steals horizontal space or hides on narrow panes) */}
      {recentActivity && (
        <div className="pointer-events-none fixed inset-x-0 top-15 z-30 flex justify-center px-4">
          <div className="pointer-events-auto flex max-w-full items-center gap-2 rounded-full border border-emerald-200 bg-emerald-50/95 px-3.5 py-1 text-xs font-medium text-emerald-800 shadow-md backdrop-blur-md dark:border-transparent dark:bg-[#1e2623]/96 dark:text-[#d6ece2]">
            <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-emerald-500" />
            <Bot className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
            <span className="max-w-72 truncate">{recentActivity.detail}</span>
          </div>
        </div>
      )}
    </>
  );
}
