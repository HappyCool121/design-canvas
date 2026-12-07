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
    <div className="pointer-events-none fixed inset-x-0 bottom-5 z-30 flex justify-center px-4">
      <div className="pointer-events-auto flex items-center gap-1 rounded-2xl border border-slate-200/90 bg-white/95 p-1.5 shadow-xl shadow-slate-900/8 backdrop-blur-md">
        {TOOL_ITEMS.map((item) => {
          const Icon = item.icon;
          const active = tool === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setTool(item.id)}
              title={`${item.label} (${item.shortcut})`}
              className={`flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-medium transition-all cursor-pointer ${
                active
                  ? "bg-indigo-600 text-white shadow-sm"
                  : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
              }`}
            >
              <Icon className="h-4 w-4" />
              <span className="hidden sm:inline">{item.label.split(" ")[0]}</span>
              <kbd
                className={`hidden md:inline rounded px-1 py-0.2 text-[10px] font-semibold ${
                  active ? "bg-indigo-500 text-indigo-100" : "bg-slate-100 text-slate-400"
                }`}
              >
                {item.shortcut}
              </kbd>
            </button>
          );
        })}

        <div className="mx-1 h-6 w-px bg-slate-200" />

        <button
          type="button"
          onClick={handleGroupClick}
          title={
            selectedNodeIds.length > 0
              ? `Group ${selectedNodeIds.length} selected items (⌘G)`
              : "Add Group Bounding Box (G)"
          }
          className="flex items-center gap-1.5 rounded-xl bg-slate-100 px-3 py-2 text-xs font-medium text-slate-800 hover:bg-slate-200/80 transition-colors cursor-pointer"
        >
          <FolderPlus className="h-4 w-4 text-violet-600" />
          <span className="hidden sm:inline">Group</span>
          <kbd className="hidden md:inline rounded bg-white px-1 py-0.2 text-[10px] font-semibold text-slate-400">
            G
          </kbd>
        </button>

        <button
          type="button"
          onClick={onRequestFileUpload}
          title="Upload Image (I) — or drag/paste anywhere"
          className="flex items-center gap-1.5 rounded-xl bg-slate-100 px-3 py-2 text-xs font-medium text-slate-800 hover:bg-slate-200/80 transition-colors cursor-pointer"
        >
          <ImagePlus className="h-4 w-4 text-indigo-600" />
          <span>Image</span>
        </button>

        <button
          type="button"
          onClick={onRequestVideoUpload}
          title="Upload Video — MP4, WebM, MOV (or drag & drop anywhere)"
          className="flex items-center gap-1.5 rounded-xl bg-slate-100 px-3 py-2 text-xs font-medium text-slate-800 hover:bg-slate-200/80 transition-colors cursor-pointer"
        >
          <Film className="h-4 w-4 text-rose-600" />
          <span>Video</span>
        </button>

        <button
          type="button"
          onClick={() => setWebPreviewModalOpen(true)}
          title="Add Website Preview (W) — live URL or HTML prototype"
          className="flex items-center gap-1.5 rounded-xl bg-slate-100 px-3 py-2 text-xs font-medium text-slate-800 hover:bg-slate-200/80 transition-colors cursor-pointer"
        >
          <Globe className="h-4 w-4 text-emerald-600" />
          <span>Preview</span>
          <kbd className="hidden md:inline rounded bg-white px-1 py-0.2 text-[10px] font-semibold text-slate-400">
            W
          </kbd>
        </button>
      </div>
    </div>
  );
}
