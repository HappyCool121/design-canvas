import { useEffect, useState } from "react";
import {
  Bot,
  Crosshair,
  Eye,
  EyeOff,
  Gauge,
  History,
  Layers,
  Maximize2,
  Minus,
  PanelRight,
  Plus,
  Snowflake,
  Undo2,
  Wifi,
  WifiOff,
  Zap,
} from "lucide-react";
import { FOCUS_COLOR_THEMES } from "../canvas/focusColors";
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
    historyConflicts,
    renameBoard,
    setViewport,
    setPerfMode,
    fitToContent,
    toggleShowPins,
    toggleInspector,
    openPanelTab,
    undoLastVersion,
    setAgentModalOpen,
  } = useCanvasStore();

  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState(document?.name ?? "Untitled Design Board");

  useEffect(() => {
    if (document?.name) setNameDraft(document.name);
  }, [document?.name]);

  const commitName = () => {
    setEditingName(false);
    const trimmed = nameDraft.trim();
    if (trimmed && trimmed !== document?.name) {
      void renameBoard(trimmed);
    } else if (document?.name) {
      setNameDraft(document.name);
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
  const latestUndoable = historyEntries.find(
    (e) => e.action !== "canvas:init" && e.action !== "checkpoint:created" && e.changeCount > 0,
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

  return (
    <header className="pointer-events-none fixed inset-x-0 top-0 z-30 flex items-center justify-between gap-3 px-4 py-3">
      {/* Left Pill: Brand, Board Name & Live Sync */}
      <div className="pointer-events-auto flex items-center gap-2.5 rounded-2xl border border-slate-200/90 bg-white/92 px-3.5 py-2 shadow-sm shadow-slate-900/5 backdrop-blur-md">
        <div className="flex h-7 w-7 items-center justify-center rounded-xl bg-indigo-600 text-white shadow-xs">
          <Layers className="h-4 w-4" />
        </div>

        {editingName ? (
          <input
            autoFocus
            value={nameDraft}
            onChange={(e) => setNameDraft(e.target.value)}
            onBlur={commitName}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitName();
              if (e.key === "Escape") {
                setNameDraft(document?.name ?? "Untitled Design Board");
                setEditingName(false);
              }
            }}
            className="w-48 rounded-lg border border-indigo-400 bg-white px-2 py-0.5 text-sm font-semibold text-slate-900 outline-none"
          />
        ) : (
          <button
            type="button"
            onClick={() => setEditingName(true)}
            title="Click to rename board"
            className="max-w-52 truncate rounded-lg px-1.5 py-0.5 text-sm font-semibold text-slate-800 hover:bg-slate-100 transition-colors cursor-pointer"
          >
            {document?.name ?? "Loading…"}
          </button>
        )}

        <div className="h-4 w-px bg-slate-200" />

        <div
          className="flex items-center gap-1.5 text-xs font-medium"
          title={
            connectionStatus === "connected"
              ? "Live synced with local server & MCP agents"
              : "Reconnecting to local canvas server…"
          }
        >
          {connectionStatus === "connected" ? (
            <>
              <span className="h-2 w-2 rounded-full bg-emerald-500" />
              <Wifi className="h-3.5 w-3.5 text-emerald-600" />
              <span className="hidden sm:inline text-slate-500">Live</span>
            </>
          ) : (
            <>
              <span className="h-2 w-2 animate-pulse rounded-full bg-amber-400" />
              <WifiOff className="h-3.5 w-3.5 text-amber-500" />
              <span className="hidden sm:inline text-amber-600">Syncing</span>
            </>
          )}
        </div>

        <div className="h-4 w-px bg-slate-200" />

        {/* Version History Pill + Quick Undo */}
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => openPanelTab("history")}
            title="Open Version History & Diffs"
            className={`inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] font-semibold transition-colors cursor-pointer ${
              historyConflicts.length > 0
                ? "bg-amber-100 text-amber-900 hover:bg-amber-200/80"
                : "bg-slate-100 text-slate-700 hover:bg-indigo-50 hover:text-indigo-700"
            }`}
          >
            <History className="h-3 w-3" />
            <span>v{document?.currentVersion ?? 1}</span>
            {historyConflicts.length > 0 && (
              <span className="rounded-full bg-amber-600 px-1 text-[9px] font-bold text-white">
                {historyConflicts.length}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => void undoLastVersion()}
            disabled={!latestUndoable}
            title={
              latestUndoable
                ? `Undo v${latestUndoable.version}: ${latestUndoable.summary} (⌘Z)`
                : "No recent change to undo"
            }
            className="rounded-lg p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
          >
            <Undo2 className="h-3.5 w-3.5" />
          </button>
        </div>

        {activeFocusSession && focusSessions.length > 1 && (
          <>
            <div className="hidden xl:block h-4 w-px bg-slate-200" />
            <button
              type="button"
              onClick={() => openPanelTab("focus")}
              title={`Active focus session: ${activeFocusSession.name} (click to switch)`}
              className="hidden xl:inline-flex items-center gap-1.5 rounded-lg bg-slate-100/90 px-2 py-0.5 text-[11px] font-semibold text-slate-700 hover:bg-slate-200/70 cursor-pointer"
            >
              <span
                className={`h-2 w-2 rounded-full ${FOCUS_COLOR_THEMES[activeFocusSession.color].dot}`}
              />
              <span className="max-w-28 truncate">{activeFocusSession.name}</span>
            </button>
          </>
        )}
      </div>

      {/* Center Live Agent Activity Toast */}
      {recentActivity && (
        <div className="pointer-events-auto flex items-center gap-2 rounded-full border border-emerald-200 bg-emerald-50/95 px-3.5 py-1.5 text-xs font-medium text-emerald-800 shadow-md backdrop-blur-md">
          <Bot className="h-3.5 w-3.5 text-emerald-600" />
          <span>{recentActivity.detail}</span>
        </div>
      )}

      {/* Right Controls: Perf Mode + Canvas Zoom Controls + View/Agent Controls */}
      <div className="pointer-events-auto flex items-center gap-2">
        {/* Render Performance Mode Switcher */}
        {totalWebPreviews > 0 && (
          <div
            data-testid="perf-mode-controls"
            className="flex items-center gap-1 rounded-2xl border border-slate-200/90 bg-white/92 p-1.5 shadow-sm shadow-slate-900/5 backdrop-blur-md"
          >
            <div className="flex items-center gap-1 pl-1 pr-0.5 text-[11px] font-medium text-slate-500">
              {perfMode === "eco" ? (
                <Snowflake className="h-3.5 w-3.5 text-sky-600" />
              ) : perfMode === "live" ? (
                <Zap className="h-3.5 w-3.5 text-emerald-600" />
              ) : (
                <Gauge className="h-3.5 w-3.5 text-indigo-600" />
              )}
              <span className="hidden xl:inline text-[10px] font-semibold text-slate-600">
                {livePreviewCount}/{totalWebPreviews} live
              </span>
            </div>
            <div className="flex items-center rounded-xl bg-slate-100 p-0.5">
              {perfOptions.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setPerfMode(opt.id)}
                  title={opt.title}
                  className={`rounded-lg px-2 py-0.5 text-[11px] font-semibold transition-colors cursor-pointer ${
                    perfMode === opt.id
                      ? "bg-white text-slate-900 shadow-2xs"
                      : "text-slate-500 hover:text-slate-800"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Canvas Scaling Controls (moved from bottom-left to top-right) */}
        <div
          data-testid="canvas-zoom-controls"
          className="hidden sm:flex items-center gap-0.5 rounded-2xl border border-slate-200/90 bg-white/92 p-1.5 shadow-sm shadow-slate-900/5 backdrop-blur-md"
        >
          <button
            type="button"
            onClick={() => zoomBy(0.8)}
            title="Zoom out"
            className="rounded-xl p-1.5 text-slate-600 hover:bg-slate-100 cursor-pointer"
          >
            <Minus className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={resetZoom}
            title="Reset zoom to 100%"
            className="min-w-11 rounded-xl px-1.5 py-1 text-center text-xs font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer"
          >
            {Math.round(viewport.zoom * 100)}%
          </button>
          <button
            type="button"
            onClick={() => zoomBy(1.25)}
            title="Zoom in"
            className="rounded-xl p-1.5 text-slate-600 hover:bg-slate-100 cursor-pointer"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
          <div className="mx-0.5 h-4 w-px bg-slate-200" />
          <button
            type="button"
            onClick={handleFit}
            title="Fit all items to screen (Shift+1)"
            className="rounded-xl p-1.5 text-slate-600 hover:bg-slate-100 cursor-pointer"
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* View, Panel & Agent Controls */}
        <div className="flex items-center gap-1.5 rounded-2xl border border-slate-200/90 bg-white/92 p-1.5 shadow-sm shadow-slate-900/5 backdrop-blur-md">
          <button
            type="button"
            onClick={toggleShowPins}
            title={showPins ? "Hide comment pins" : "Show comment pins"}
            className={`inline-flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
              showPins
                ? "bg-slate-100 text-slate-800 hover:bg-slate-200/70"
                : "text-slate-500 hover:bg-slate-100"
            }`}
          >
            {showPins ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
            <span className="hidden lg:inline">{showPins ? "Pins On" : "Pins Off"}</span>
          </button>

          <button
            type="button"
            onClick={toggleInspector}
            title={inspectorOpen ? "Collapse side panel" : "Expand side panel"}
            className={`inline-flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
              inspectorOpen
                ? "bg-indigo-50 text-indigo-700"
                : "text-slate-600 hover:bg-slate-100"
            }`}
          >
            <PanelRight className="h-3.5 w-3.5" />
            <span className="hidden md:inline">Panel</span>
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
              <span className="rounded-full bg-indigo-600 px-1.5 py-0.2 text-[10px] font-bold text-white">
                {openThreadCount}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setAgentModalOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-3 py-1.5 text-xs font-medium text-white shadow-xs hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <Bot className="h-3.5 w-3.5 text-emerald-400" />
            <span>Connect Agent</span>
          </button>
        </div>
      </div>
    </header>
  );
}
