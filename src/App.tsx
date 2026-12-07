import { useEffect, useRef } from "react";
import { AlertCircle, X } from "lucide-react";
import { useCanvasStore } from "./store/useCanvasStore";
import { screenToWorld } from "./canvas/viewport";
import { InfiniteCanvas } from "./components/InfiniteCanvas";
import { TopBar } from "./components/TopBar";
import { Toolbar } from "./components/Toolbar";
import { InspectorDrawer } from "./components/InspectorDrawer";
import { AgentConnectModal } from "./components/AgentConnectModal";
import { AddWebPreviewModal } from "./components/AddWebPreviewModal";
import { ContextEditorModal } from "./components/ContextEditorModal";

export function App() {
  const { connect, uploadMedia, errorMessage, clearError } = useCanvasStore();
  const canvasContainerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const videoInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    return connect();
  }, [connect]);

  const handleRequestFileUpload = () => {
    fileInputRef.current?.click();
  };

  const handleRequestVideoUpload = () => {
    videoInputRef.current?.click();
  };

  const handleFilesSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (files.length === 0) return;

    const el = canvasContainerRef.current;
    const center = screenToWorld(
      (el?.clientWidth ?? 1100) / 2,
      (el?.clientHeight ?? 750) / 2,
      useCanvasStore.getState().viewport,
    );

    for (let i = 0; i < files.length; i++) {
      await uploadMedia(files[i], {
        x: Math.round(center.x - 240 + i * 48),
        y: Math.round(center.y - 160 + i * 48),
      });
    }
  };

  return (
    <div className="relative h-screen w-screen overflow-hidden bg-[#F5F6F8]">
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*,video/*,.mp4,.webm,.mov,.m4v,.ogv,.mkv"
        multiple
        onChange={handleFilesSelected}
        className="hidden"
      />

      <input
        ref={videoInputRef}
        type="file"
        accept="video/*,.mp4,.webm,.mov,.m4v,.ogv,.mkv"
        multiple
        onChange={handleFilesSelected}
        className="hidden"
      />

      <TopBar containerRef={canvasContainerRef} />

      <InfiniteCanvas
        containerRef={canvasContainerRef}
        onRequestFileUpload={handleRequestFileUpload}
        onRequestVideoUpload={handleRequestVideoUpload}
      />

      <Toolbar
        containerRef={canvasContainerRef}
        onRequestFileUpload={handleRequestFileUpload}
        onRequestVideoUpload={handleRequestVideoUpload}
      />

      <InspectorDrawer containerRef={canvasContainerRef} />

      <AgentConnectModal />

      <AddWebPreviewModal containerRef={canvasContainerRef} />

      <ContextEditorModal />

      {errorMessage && (
        <div className="fixed bottom-20 left-1/2 z-50 flex -translate-x-1/2 items-center gap-2 rounded-2xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs font-medium text-rose-800 shadow-lg">
          <AlertCircle className="h-4 w-4 shrink-0 text-rose-600" />
          <span>{errorMessage}</span>
          <button
            type="button"
            onClick={clearError}
            className="ml-1 rounded-md p-0.5 text-rose-500 hover:bg-rose-100 cursor-pointer"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}
