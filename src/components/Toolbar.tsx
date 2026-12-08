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
    setTool,
    setWebPreviewModalOpen,
    createGroupFromSelection,
    createEmptyGroup,
  } = useCanvasStore();

  const containerWidth = useContainerWidth(containerRef);
  const showShortcuts = containerWidth >= 820;
  const showLabels = containerWidth >= 640;
  const isUltraNarrow = containerWidth < 380;

  const btnPad = showShortcuts
    ? "px-3 py-2"
    : showLabels
      ? "px-2.5 py-2"
      : isUltraNarrow
        ? "p-2"
        : "px-2.5 py-2";

  const handleGroupClick = () => {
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
    <div className="pointer-events-none fixed inset-x-0 bottom-5 z-30 flex justify-center px-3">
      <div
        data-testid="canvas-toolbar"
        data-toolbar-density={showShortcuts ? "full" : showLabels ? "compact" : "icons"}
        className={`pointer-events-auto flex max-w-full items-center rounded-2xl border border-slate-200/90 bg-white/95 shadow-xl shadow-slate-900/8 backdrop-blur-md ${
          showLabels ? "gap-1 p-1.5" : "gap-0.5 p-1"
        }`}
      >
        {TOOL_ITEMS.map((item) => {
          const Icon = item.icon;
          const active = tool === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setTool(item.id)}
              title={`${item.label} (${item.shortcut})`}
              aria-label={`${item.label} (${item.shortcut})`}
              className={`flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl text-xs font-medium transition-all cursor-pointer ${btnPad} ${
                active
                  ? "bg-indigo-600 text-white shadow-sm"
                  : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
              }`}
            >
              <Icon className="h-4 w-4 shrink-0" />
              {showLabels && <span>{item.label.split(" ")[0]}</span>}
              {showShortcuts && (
                <kbd
                  className={`rounded px-1 py-0.2 text-[10px] font-semibold ${
                    active ? "bg-indigo-500 text-indigo-100" : "bg-slate-100 text-slate-400"
                  }`}
                >
                  {item.shortcut}
                </kbd>
              )}
            </button>
          );
        })}

        <div className={`${showLabels ? "mx-1" : "mx-0.5"} h-6 w-px shrink-0 bg-slate-200`} />

        <button
          type="button"
          onClick={handleGroupClick}
          title={
            selectedNodeIds.length > 0
              ? `Group ${selectedNodeIds.length} selected items (⌘G)`
              : "Add Group Bounding Box (G)"
          }
          aria-label="Group"
          className={`flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl bg-slate-100 text-xs font-medium text-slate-800 hover:bg-slate-200/80 transition-colors cursor-pointer ${btnPad}`}
        >
          <FolderPlus className="h-4 w-4 shrink-0 text-violet-600" />
          {showLabels && <span>Group</span>}
          {showShortcuts && (
            <kbd className="rounded bg-white px-1 py-0.2 text-[10px] font-semibold text-slate-400">
              G
            </kbd>
          )}
        </button>

        <button
          type="button"
          onClick={onRequestFileUpload}
          title="Upload Image (I) — or drag/paste anywhere"
          aria-label="Upload Image (I)"
          className={`flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl bg-slate-100 text-xs font-medium text-slate-800 hover:bg-slate-200/80 transition-colors cursor-pointer ${btnPad}`}
        >
          <ImagePlus className="h-4 w-4 shrink-0 text-indigo-600" />
          {showLabels && <span>Image</span>}
        </button>

        <button
          type="button"
          onClick={onRequestVideoUpload}
          title="Upload Video — MP4, WebM, MOV (or drag & drop anywhere)"
          aria-label="Upload Video"
          className={`flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl bg-slate-100 text-xs font-medium text-slate-800 hover:bg-slate-200/80 transition-colors cursor-pointer ${btnPad}`}
        >
          <Film className="h-4 w-4 shrink-0 text-rose-600" />
          {showLabels && <span>Video</span>}
        </button>

        <button
          type="button"
          onClick={() => setWebPreviewModalOpen(true)}
          title="Add Website Preview (W) — live URL or HTML prototype"
          aria-label="Add Website Preview (W)"
          className={`flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl bg-slate-100 text-xs font-medium text-slate-800 hover:bg-slate-200/80 transition-colors cursor-pointer ${btnPad}`}
        >
          <Globe className="h-4 w-4 shrink-0 text-emerald-600" />
          {showLabels && <span>Preview</span>}
          {showShortcuts && (
            <kbd className="rounded bg-white px-1 py-0.2 text-[10px] font-semibold text-slate-400">
              W
            </kbd>
          )}
        </button>
      </div>
    </div>
  );
}
