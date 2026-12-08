import {
  Film,
  FolderPlus,
  Globe,
  Hand,
  ImagePlus,
  MessageSquarePlus,
  MousePointer2,
  StickyNote,
} from "lucide-react";
import { screenToWorld } from "../canvas/viewport";
import { useContainerWidth } from "../hooks/useContainerWidth";
import { useCanvasStore, type CanvasTool } from "../store/useCanvasStore";

interface ToolbarProps {
  onRequestFileUpload: () => void;
  onRequestVideoUpload: () => void;
  containerRef: React.RefObject<HTMLDivElement | null>;
}

const TOOL_ITEMS: { id: CanvasTool; label: string; shortcut: string; icon: typeof MousePointer2 }[] = [
  { id: "select", label: "Select & Move", shortcut: "V", icon: MousePointer2 },
  { id: "hand", label: "Pan Canvas", shortcut: "H", icon: Hand },
  { id: "comment", label: "Pin Comment", shortcut: "C", icon: MessageSquarePlus },
  { id: "note", label: "Add Note", shortcut: "N", icon: StickyNote },
];

export function Toolbar({
  onRequestFileUpload,
  onRequestVideoUpload,
  containerRef,
}: ToolbarProps) {
  const {
    tool,
    selectedNodeIds,
    isReadOnlyEditor,
    setTool,
    setWebPreviewModalOpen,
    createGroupFromSelection,
    createEmptyGroup,
  } = useCanvasStore();

  const containerWidth = useContainerWidth(containerRef);
  const showShortcuts = containerWidth >= 820;
  const showLabels = containerWidth >= 640;
  const isUltraNarrow = containerWidth < 380;
  const shouldWrap = containerWidth < 320;

  const btnPad = showShortcuts
    ? "px-3 py-2"
    : showLabels
      ? "px-2.5 py-2"
      : isUltraNarrow
        ? "p-2"
        : "px-2.5 py-2";

  const handleGroupClick = () => {
    if (isReadOnlyEditor) return;
    if (selectedNodeIds.length > 0) {
      void createGroupFromSelection();
      return;
    }
    const el = containerRef.current;
    const center = screenToWorld(
      (el?.clientWidth ?? 1200) / 2,
      (el?.clientHeight ?? 800) / 2,
      useCanvasStore.getState().viewport,
    );
    void createEmptyGroup(center);
  };

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-5 z-30 flex justify-center px-2">
      <div
        data-testid="canvas-toolbar"
        data-toolbar-density={showShortcuts ? "full" : showLabels ? "compact" : "icons"}
        className={`pointer-events-auto flex max-w-[calc(100%-16px)] items-center rounded-2xl border border-slate-200/90 bg-white/95 shadow-xl shadow-slate-900/8 backdrop-blur-md dark:border-transparent dark:bg-[#1e2025]/96 dark:shadow-[0_10px_30px_rgba(0,0,0,0.52)] ${
          shouldWrap ? "flex-wrap justify-center gap-0.5 p-1" : "overflow-x-auto no-scrollbar"
        } ${showLabels ? "gap-1 p-1.5" : shouldWrap ? "" : "gap-0.5 p-1"}`}
      >
        {TOOL_ITEMS.map((item) => {
          const Icon = item.icon;
          const active = tool === item.id;
          const isMutatingTool = item.id === "comment" || item.id === "note";
          const disabled = isReadOnlyEditor && isMutatingTool;
          return (
            <button
              key={item.id}
              type="button"
              disabled={disabled}
              onClick={() => {
                if (!disabled) setTool(item.id);
              }}
              title={disabled ? "Read-only canvas" : `${item.label} (${item.shortcut})`}
              aria-label={disabled ? `${item.label} (read-only)` : `${item.label} (${item.shortcut})`}
              className={`flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl text-xs font-medium transition-all disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer ${btnPad} ${
                active
                  ? "bg-indigo-600 text-white shadow-sm dark:bg-[#363a45] dark:text-[#f5f6f8] dark:shadow-none"
                  : "text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-[#a1a6b2] dark:hover:bg-[#292c34] dark:hover:text-[#eceef2]"
              }`}
            >
              <Icon className="h-4 w-4 shrink-0" />
              {showLabels && <span>{item.label.split(" ")[0]}</span>}
              {showShortcuts && (
                <kbd
                  className={`rounded px-1 py-0.2 text-[10px] font-semibold ${
                    active
                      ? "bg-indigo-500 text-indigo-100 dark:bg-white/12 dark:text-white/80"
                      : "bg-slate-100 text-slate-400 dark:bg-[#282b33] dark:text-[#868b97]"
                  }`}
                >
                  {item.shortcut}
                </kbd>
              )}
            </button>
          );
        })}

        {!shouldWrap && (
          <div className={`${showLabels ? "mx-1" : "mx-0.5"} h-6 w-px shrink-0 bg-slate-200 dark:bg-white/[0.08]`} />
        )}

        <button
          type="button"
          disabled={isReadOnlyEditor}
          onClick={handleGroupClick}
          title={
            isReadOnlyEditor
              ? "Read-only canvas"
              : selectedNodeIds.length > 0
                ? `Group ${selectedNodeIds.length} selected items (⌘G)`
                : "Add Group Bounding Box (G)"
          }
          aria-label="Group"
          className={`flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl bg-slate-100 text-xs font-medium text-slate-800 hover:bg-slate-200/80 transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer dark:bg-[#272a32] dark:text-[#dfe2e8] dark:hover:bg-[#323640] ${btnPad}`}
        >
          <FolderPlus className="h-4 w-4 shrink-0 text-violet-600 dark:text-[#b4bac6]" />
          {showLabels && <span>Group</span>}
          {showShortcuts && (
            <kbd className="rounded bg-white px-1 py-0.2 text-[10px] font-semibold text-slate-400 dark:bg-[#1c1e24] dark:text-[#868b97]">
              G
            </kbd>
          )}
        </button>

        <button
          type="button"
          disabled={isReadOnlyEditor}
          onClick={() => {
            if (!isReadOnlyEditor) onRequestFileUpload();
          }}
          title={isReadOnlyEditor ? "Read-only canvas" : "Upload Image (I) — or drag/paste anywhere"}
          aria-label="Upload Image (I)"
          className={`flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl bg-slate-100 text-xs font-medium text-slate-800 hover:bg-slate-200/80 transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer dark:bg-[#272a32] dark:text-[#dfe2e8] dark:hover:bg-[#323640] ${btnPad}`}
        >
          <ImagePlus className="h-4 w-4 shrink-0 text-indigo-600 dark:text-[#b4bac6]" />
          {showLabels && <span>Image</span>}
        </button>

        <button
          type="button"
          disabled={isReadOnlyEditor}
          onClick={() => {
            if (!isReadOnlyEditor) onRequestVideoUpload();
          }}
          title={
            isReadOnlyEditor
              ? "Read-only canvas"
              : "Upload Video — MP4, WebM, MOV (or drag & drop anywhere)"
          }
          aria-label="Upload Video"
          className={`flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl bg-slate-100 text-xs font-medium text-slate-800 hover:bg-slate-200/80 transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer dark:bg-[#272a32] dark:text-[#dfe2e8] dark:hover:bg-[#323640] ${btnPad}`}
        >
          <Film className="h-4 w-4 shrink-0 text-rose-600 dark:text-[#b4bac6]" />
          {showLabels && <span>Video</span>}
        </button>

        <button
          type="button"
          disabled={isReadOnlyEditor}
          onClick={() => {
            if (!isReadOnlyEditor) setWebPreviewModalOpen(true);
          }}
          title={
            isReadOnlyEditor
              ? "Read-only canvas"
              : "Add Website Preview (W) — live URL or HTML prototype"
          }
          aria-label="Add Website Preview (W)"
          className={`flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl bg-slate-100 text-xs font-medium text-slate-800 hover:bg-slate-200/80 transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer dark:bg-[#272a32] dark:text-[#dfe2e8] dark:hover:bg-[#323640] ${btnPad}`}
        >
          <Globe className="h-4 w-4 shrink-0 text-emerald-600 dark:text-[#b4bac6]" />
          {showLabels && <span>Preview</span>}
          {showShortcuts && (
            <kbd className="rounded bg-white px-1 py-0.2 text-[10px] font-semibold text-slate-400 dark:bg-[#1c1e24] dark:text-[#868b97]">
              W
            </kbd>
          )}
        </button>
      </div>
    </div>
  );
}
