import { useEffect, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  Check,
  ExternalLink,
  FileCode2,
  Globe,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import { openExternalOrSave } from "../api/assetCache";
import { InspectorPanelBody } from "../components/InspectorDrawer";
import { initOrcaThemeSync } from "../runtime/theme";
import { useCanvasStore } from "../store/useCanvasStore";

export function SidebarApp() {
  const {
    document,
    connectionStatus,
    boards,
    activeBoardId,
    orcaContext,
    errorMessage,
    connect,
    clearError,
    refreshOrcaContext,
    switchBoard,
    createNewBoard,
    deleteBoard,
    openInOrcaBrowser,
    openInOrcaEditor,
  } = useCanvasStore();

  const [creatingBoard, setCreatingBoard] = useState(false);
  const [newBoardName, setNewBoardName] = useState("");
  const [confirmDeleteBoard, setConfirmDeleteBoard] = useState(false);
  const [deletingBoard, setDeletingBoard] = useState(false);
  const [copiedMcp, setCopiedMcp] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [showBrowserHint, setShowBrowserHint] = useState(false);

  useEffect(() => {
    const disposeTheme = initOrcaThemeSync();
    const disposeConn = connect();
    return () => {
      disposeConn();
      disposeTheme();
    };
  }, [connect]);

  const currentBoardId = document?.id ?? activeBoardId ?? orcaContext?.activeBoardId ?? "";
  const currentBoardName =
    boards.find((b) => b.id === currentBoardId)?.name ?? document?.name ?? "this board";
  const canDeleteBoard = boards.length > 1 && Boolean(currentBoardId);
  const hasCurrentInList = boards.some((b) => b.id === currentBoardId);
  const mcpUrl = orcaContext?.mcpUrl ?? "http://127.0.0.1:4310/mcp";
  const serverPort = orcaContext?.serverPort ?? 4310;
  const manifestMcpPort = orcaContext?.manifestMcpPort;
  const portConflict = Boolean(
    orcaContext?.portConflict || (manifestMcpPort && serverPort !== manifestMcpPort),
  );
  const configuredPort = orcaContext?.configuredPort ?? serverPort;
  const webBoardUrl = currentBoardId
    ? `http://127.0.0.1:${serverPort}/?board=${encodeURIComponent(currentBoardId)}`
    : `http://127.0.0.1:${serverPort}/`;

  useEffect(() => {
    setConfirmDeleteBoard(false);
  }, [currentBoardId]);

  const handleOpenLiveBrowser = async () => {
    const res = await openInOrcaBrowser();
    if (res && !res.opened && res.reason === "browser_use_disabled") {
      clearError();
      setShowBrowserHint(true);
    }
  };

  const handleConfirmDeleteBoard = async () => {
    if (!currentBoardId) return;
    setDeletingBoard(true);
    try {
      await deleteBoard(currentBoardId);
      setConfirmDeleteBoard(false);
    } finally {
      setDeletingBoard(false);
    }
  };

  const handleCopyMcp = async () => {
    try {
      await navigator.clipboard.writeText(mcpUrl);
      setCopiedMcp(true);
      setTimeout(() => setCopiedMcp(false), 1800);
    } catch {
      // Ignore clipboard failures in restricted frames
    }
  };

  const handleCreateBoardSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newBoardName.trim();
    if (!trimmed) return;
    setCreatingBoard(false);
    setNewBoardName("");
    await createNewBoard(trimmed);
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await refreshOrcaContext();
    } finally {
      setTimeout(() => setRefreshing(false), 250);
    }
  };

  return (
    <div
      data-testid="orca-native-sidebar"
      className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--dc-surface)] text-[var(--dc-text)]"
    >
      {/* Compact Native Sidebar Header: Board Switcher + MCP Dot + Live/Editor Handoff */}
      <header className="shrink-0 border-b border-slate-100 bg-slate-50/70 px-2.5 py-2 dark:border-white/[0.06] dark:bg-[var(--dc-surface)]">
        <div className="flex min-w-0 items-center gap-1.5">
          <select
            value={currentBoardId}
            aria-label="Active Design Canvas board"
            onChange={(e) => {
              const val = e.target.value;
              if (val === "__new__") {
                setCreatingBoard(true);
              } else if (val && val !== currentBoardId) {
                void switchBoard(val);
              }
            }}
            className="min-w-0 flex-1 truncate rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs font-semibold text-slate-800 focus:border-indigo-400 focus:outline-none cursor-pointer dark:border-transparent dark:bg-[#26282f] dark:text-[#eceef2] dark:hover:bg-[#2e313a]"
          >
            {!hasCurrentInList && document && (
              <option value={document.id}>{document.name}</option>
            )}
            {boards.map((board) => (
              <option key={board.id} value={board.id}>
                {board.name}
                {board.nodeCount > 0 ? ` (${board.nodeCount})` : ""}
              </option>
            ))}
            {boards.length === 0 && !document && <option value="">Loading board…</option>}
            <option value="__new__">+ New Board…</option>
          </select>

          <button
            type="button"
            onClick={() => void handleCopyMcp()}
            title={
              portConflict
                ? orcaContext?.portConflict
                  ? `Configured port ${configuredPort} was busy; running on :${serverPort} (manifest expects :${manifestMcpPort ?? 4310}). MCP: ${mcpUrl} (click to copy)`
                  : `Static Orca manifest advertises :${manifestMcpPort}, while live worker is serving on :${serverPort}. MCP: ${mcpUrl} (click to copy)`
                : connectionStatus === "connected"
                  ? `Auto-wired MCP: ${mcpUrl} (click to copy)`
                  : "Reconnecting to Design Canvas worker…"
            }
            className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border px-1.5 py-1 text-[10px] font-semibold transition-colors cursor-pointer ${
              portConflict
                ? "border-amber-300 bg-amber-50 text-amber-800 hover:border-amber-400 dark:border-transparent dark:bg-[#332a1d] dark:text-[#f0cf93]"
                : "border-slate-200/80 bg-white text-slate-600 hover:border-indigo-300 hover:text-indigo-700 dark:border-transparent dark:bg-[#26282f] dark:text-[#cfd3dc] dark:hover:bg-[#30333c] dark:hover:text-[#eceef2]"
            }`}
          >
            {copiedMcp ? (
              <>
                <Check className="h-2.5 w-2.5 text-emerald-600" />
                <span className="text-emerald-600">MCP</span>
              </>
            ) : portConflict ? (
              <>
                <AlertTriangle className="h-2.5 w-2.5 text-amber-600" />
                <span>:{serverPort}</span>
              </>
            ) : (
              <>
                <span
                  className={`h-2 w-2 rounded-full ${
                    connectionStatus === "connected"
                      ? "bg-emerald-500"
                      : "animate-pulse bg-amber-400"
                  }`}
                />
                <span>MCP</span>
              </>
            )}
          </button>

          <div className="flex shrink-0 items-center gap-0.5">
            {canDeleteBoard && (
              <button
                type="button"
                onClick={() => {
                  setCreatingBoard(false);
                  setConfirmDeleteBoard((v) => !v);
                }}
                title={`Remove board "${currentBoardName}"`}
                className={`rounded-lg p-1.5 transition-colors cursor-pointer ${
                  confirmDeleteBoard
                    ? "bg-rose-50 text-rose-600 dark:bg-[#38232a] dark:text-rose-300"
                    : "text-slate-400 hover:bg-rose-50 hover:text-rose-600 dark:text-[#868b97] dark:hover:bg-[#332329] dark:hover:text-rose-300"
                }`}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleOpenLiveBrowser()}
              title="Open in Live Browser (interactive localhost previews)"
              className="rounded-lg p-1.5 text-slate-500 hover:bg-indigo-50 hover:text-indigo-600 transition-colors cursor-pointer dark:text-[#8e93a0] dark:hover:bg-[#2b2e37] dark:hover:text-[#eceef2]"
            >
              <Globe className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void openInOrcaEditor()}
              title="Open board .canvas.json in Orca Editor"
              className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-200/70 hover:text-slate-800 transition-colors cursor-pointer dark:text-[#8e93a0] dark:hover:bg-[#2b2e37] dark:hover:text-[#eceef2]"
            >
              <FileCode2 className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void handleRefresh()}
              title="Refresh boards & Orca agents"
              className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-200/70 hover:text-slate-800 transition-colors cursor-pointer dark:text-[#8e93a0] dark:hover:bg-[#2b2e37] dark:hover:text-[#eceef2]"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
            </button>
          </div>
        </div>

        {/* Inline New Board Input */}
        {creatingBoard && (
          <form
            onSubmit={(e) => void handleCreateBoardSubmit(e)}
            className="mt-2 flex items-center gap-1.5"
          >
            <input
              autoFocus
              value={newBoardName}
              onChange={(e) => setNewBoardName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setCreatingBoard(false);
                  setNewBoardName("");
                }
              }}
              placeholder="New board name…"
              className="min-w-0 flex-1 rounded-lg border border-indigo-300 bg-white px-2 py-1 text-xs text-slate-800 focus:border-indigo-500 focus:outline-none dark:border-transparent dark:bg-[#25272e] dark:text-[#eceef2]"
            />
            <button
              type="submit"
              disabled={!newBoardName.trim()}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg bg-indigo-600 px-2 py-1 text-[11px] font-semibold text-white hover:bg-indigo-700 disabled:opacity-45 cursor-pointer dark:bg-[#363a45] dark:text-[#f5f6f8] dark:hover:bg-[#434856]"
            >
              <Plus className="h-3 w-3" />
              <span>Create</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setCreatingBoard(false);
                setNewBoardName("");
              }}
              title="Cancel"
              className="shrink-0 rounded-lg p-1 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700 cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </form>
        )}
        {/* Inline Board Delete Confirmation */}
        {confirmDeleteBoard && canDeleteBoard && (
          <div className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50/70 px-2.5 py-1.5 text-[11px]">
            <span className="min-w-0 truncate font-medium text-rose-800">
              Remove &ldquo;{currentBoardName}&rdquo;?
            </span>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                disabled={deletingBoard}
                onClick={() => void handleConfirmDeleteBoard()}
                className="rounded-md bg-rose-600 px-2 py-0.5 text-[10px] font-semibold text-white hover:bg-rose-700 disabled:opacity-50 cursor-pointer"
              >
                {deletingBoard ? "Removing…" : "Remove"}
              </button>
              <button
                type="button"
                disabled={deletingBoard}
                onClick={() => setConfirmDeleteBoard(false)}
                className="rounded-md bg-white px-2 py-0.5 text-[10px] font-medium text-slate-600 ring-1 ring-slate-200 hover:bg-slate-100 cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </header>

      {/* Slim, On-Demand Browser-Use Hint (only shown if user clicked Live Browser while Agent Browser Use is off) */}
      {showBrowserHint && (
        <div
          title="Enable Settings → Browser → Agent Browser Use in Orca for 1-click Live Browser tabs, or open in your system browser."
          className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-100 bg-slate-50/70 px-2.5 py-1.5 text-[10px]"
        >
          <span className="min-w-0 truncate text-slate-500">
            Live tabs need Agent Browser Use
          </span>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => void openExternalOrSave(webBoardUrl)}
              className="inline-flex items-center gap-1 whitespace-nowrap rounded-md bg-white px-1.5 py-0.5 font-semibold text-indigo-600 ring-1 ring-slate-200/80 hover:bg-indigo-50 cursor-pointer"
            >
              <span>Web</span>
              <ExternalLink className="h-2.5 w-2.5" />
            </button>
            <button
              type="button"
              onClick={() => setShowBrowserHint(false)}
              title="Dismiss hint"
              className="rounded p-0.5 text-slate-400 hover:bg-slate-200/60 hover:text-slate-700 cursor-pointer"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        </div>
      )}

      {/* Compact Error Banner */}
      {errorMessage && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-rose-800 dark:border-rose-800/60 dark:bg-rose-950/60 dark:text-rose-200">
          <div className="flex min-w-0 items-center gap-1.5">
            <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-600 dark:text-rose-400" />
            <span className="truncate">{errorMessage}</span>
          </div>
          <button
            type="button"
            onClick={clearError}
            className="shrink-0 rounded p-0.5 text-rose-500 hover:bg-rose-100 dark:hover:bg-rose-900/60 cursor-pointer"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      {/* Unified 4-Tab Canvas Inspector / Pins / Focus / History Body */}
      <InspectorPanelBody mode="sidebar" />
    </div>
  );
}
