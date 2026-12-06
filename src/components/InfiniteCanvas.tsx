import { useEffect, useMemo, useRef, useState } from "react";
import { Globe, ImagePlus, MessageSquarePlus, StickyNote, Upload } from "lucide-react";
import type { CommentAnchor, CommentThread } from "../../shared/types";
import { useCanvasStore } from "../store/useCanvasStore";
import { screenToWorld, worldToScreen, zoomAtPoint } from "../canvas/viewport";
import { CanvasNodeCard } from "./CanvasNodeCard";
import { CommentPin } from "./CommentPin";
import { CommentPopover } from "./CommentPopover";

interface InfiniteCanvasProps {
  onRequestFileUpload: () => void;
  containerRef: React.RefObject<HTMLDivElement | null>;
}

export function InfiniteCanvas({ onRequestFileUpload, containerRef }: InfiniteCanvasProps) {
  const {
    document,
    viewport,
    tool,
    selectedNodeId,
    activeThreadId,
    draftPin,
    showPins,
    setViewport,
    setTool,
    selectNode,
    setActiveThread,
    setDraftPin,
    setWebPreviewModalOpen,
    setContextEditorNodeId,
    uploadImage,
    addNote,
    updateNodeLocal,
    persistNodePatch,
    deleteNode,
    submitDraftPin,
    replyThread,
    setThreadStatus,
    deleteThread,
  } = useCanvasStore();

  const [spacePressed, setSpacePressed] = useState(false);
  const [isPanning, setIsPanning] = useState(false);
  const [isInteracting, setIsInteracting] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const [containerSize, setContainerSize] = useState({ width: 1200, height: 800 });

  const panStartRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);

  // Measure canvas container for screen-space popovers & viewport helpers
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const updateSize = () => {
      setContainerSize({ width: el.clientWidth, height: el.clientHeight });
    };
    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, [containerRef]);

  // Keyboard shortcuts (V, H, C, N, Space pan, Delete, Escape, Shift+1 fit)
  useEffect(() => {
    const isTypingTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      return tag === "INPUT" || tag === "TEXTAREA" || target.isContentEditable;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target)) return;

      if (e.code === "Space") {
        e.preventDefault();
        setSpacePressed(true);
        return;
      }

      if (e.key === "v" || e.key === "V") {
        setTool("select");
      } else if (e.key === "h" || e.key === "H") {
        setTool("hand");
      } else if (e.key === "c" || e.key === "C") {
        setTool("comment");
      } else if (e.key === "n" || e.key === "N") {
        setTool("note");
      } else if (e.key === "w" || e.key === "W") {
        setWebPreviewModalOpen(true);
      } else if (e.key === "i" || e.key === "I") {
        onRequestFileUpload();
      } else if (e.key === "Escape") {
        setDraftPin(null);
        setActiveThread(null);
        setTool("select");
      } else if ((e.key === "Backspace" || e.key === "Delete") && selectedNodeId) {
        e.preventDefault();
        void deleteNode(selectedNodeId);
      } else if (e.shiftKey && e.key === "!") {
        const el = containerRef.current;
        if (el) {
          useCanvasStore.getState().fitToContent(el.clientWidth, el.clientHeight);
        }
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") {
        setSpacePressed(false);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [
    containerRef,
    deleteNode,
    onRequestFileUpload,
    selectedNodeId,
    setActiveThread,
    setDraftPin,
    setTool,
    setWebPreviewModalOpen,
  ]);

  // Global Cmd/Ctrl+V image paste directly onto viewport center
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of items) {
        if (item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (!file) continue;
          e.preventDefault();
          const el = containerRef.current;
          const centerScreenX = (el?.clientWidth ?? 1000) / 2;
          const centerScreenY = (el?.clientHeight ?? 700) / 2;
          const worldCenter = screenToWorld(centerScreenX, centerScreenY, useCanvasStore.getState().viewport);
          const namedFile =
            file.name && file.name !== "image.png"
              ? file
              : new File([file], `pasted-screenshot-${Date.now()}.png`, { type: file.type });
          void uploadImage(namedFile, {
            x: Math.round(worldCenter.x - 220),
            y: Math.round(worldCenter.y - 160),
          });
          break;
        }
      }
    };

    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [containerRef, uploadImage]);

  // Wheel pan & pinch/ctrl zoom (non-passive so browser zoom is prevented)
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("[data-popover='comment']")) return;

      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      if (e.ctrlKey || e.metaKey) {
        const factor = Math.exp(-e.deltaY * 0.008);
        setViewport((prev) => zoomAtPoint(prev, prev.zoom * factor, sx, sy));
      } else {
        setViewport((prev) => ({
          ...prev,
          panX: prev.panX - e.deltaX,
          panY: prev.panY - e.deltaY,
        }));
      }
    };

    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [containerRef, setViewport]);

  const effectiveHand = tool === "hand" || spacePressed;

  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const isMiddleMouse = e.button === 1;
    if (effectiveHand || isMiddleMouse) {
      e.preventDefault();
      setIsPanning(true);
      panStartRef.current = {
        x: e.clientX,
        y: e.clientY,
        panX: viewport.panX,
        panY: viewport.panY,
      };

      const onMove = (ev: PointerEvent) => {
        if (!panStartRef.current) return;
        const dx = ev.clientX - panStartRef.current.x;
        const dy = ev.clientY - panStartRef.current.y;
        setViewport((prev) => ({
          ...prev,
          panX: panStartRef.current!.panX + dx,
          panY: panStartRef.current!.panY + dy,
        }));
      };

      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        setIsPanning(false);
        panStartRef.current = null;
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      return;
    }

    if (e.button !== 0) return;

    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const worldPt = screenToWorld(e.clientX - rect.left, e.clientY - rect.top, viewport);

    if (tool === "note") {
      void addNote({ x: worldPt.x - 140, y: worldPt.y - 40 });
      return;
    }

    if (tool === "comment") {
      setDraftPin({
        anchor: {
          kind: "canvas-point",
          x: Math.round(worldPt.x),
          y: Math.round(worldPt.y),
        },
      });
      return;
    }

    selectNode(null);
    setActiveThread(null);
    setDraftPin(null);
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    if (!isDragOver) setIsDragOver(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    if (e.currentTarget.contains(e.relatedTarget as Node)) return;
    setIsDragOver(false);
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
    const files = Array.from(e.dataTransfer.files).filter((f) => f.type.startsWith("image/"));
    if (files.length === 0) return;
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const worldPt = screenToWorld(e.clientX - rect.left, e.clientY - rect.top, viewport);

    for (let i = 0; i < files.length; i++) {
      await uploadImage(files[i], {
        x: Math.round(worldPt.x - 180 + i * 48),
        y: Math.round(worldPt.y - 120 + i * 48),
      });
    }
  };

  const threadsByNode = useMemo(() => {
    const map = new Map<string, CommentThread[]>();
    if (!document) return map;
    for (const thread of document.threads) {
      if (thread.anchor.kind !== "node-point") continue;
      const list = map.get(thread.anchor.nodeId) ?? [];
      list.push(thread);
      map.set(thread.anchor.nodeId, list);
    }
    return map;
  }, [document]);

  const canvasThreads = useMemo(
    () => (document?.threads ?? []).filter((t) => t.anchor.kind === "canvas-point"),
    [document],
  );

  // Resolve screen position for active thread popover or draft pin popover
  const resolveAnchorScreenPos = (anchor: CommentAnchor): { x: number; y: number } | null => {
    if (anchor.kind === "canvas-point") {
      return worldToScreen(anchor.x, anchor.y, viewport);
    }
    const node = document?.nodes.find((n) => n.id === anchor.nodeId);
    if (!node) return null;

    // Prefer measuring actual rendered content rect so popovers align cleanly for images, notes & web previews
    const containerEl = containerRef.current;
    const contentEl = containerEl?.querySelector<HTMLElement>(
      `[data-node-content-id="${CSS.escape(node.id)}"]`,
    );
    if (containerEl && contentEl) {
      const containerRect = containerEl.getBoundingClientRect();
      const contentRect = contentEl.getBoundingClientRect();
      return {
        x: contentRect.left - containerRect.left + anchor.nx * contentRect.width,
        y: contentRect.top - containerRect.top + anchor.ny * contentRect.height,
      };
    }

    const headerOffset = node.type === "web-preview" ? 68 : 28;
    const worldX = node.x + anchor.nx * node.width;
    const worldY = node.y + headerOffset + anchor.ny * node.height;
    return worldToScreen(worldX, worldY, viewport);
  };

  const activeThread = useMemo(
    () => (activeThreadId ? document?.threads.find((t) => t.id === activeThreadId) : undefined),
    [activeThreadId, document],
  );

  const popoverAnchor = activeThread?.anchor ?? draftPin?.anchor;
  const popoverScreenPos = popoverAnchor ? resolveAnchorScreenPos(popoverAnchor) : null;
  const popoverTargetNode =
    popoverAnchor?.kind === "node-point"
      ? document?.nodes.find((n) => n.id === popoverAnchor.nodeId)
      : undefined;

  const gridSize = Math.max(12, 24 * viewport.zoom);
  const bgPosX = ((viewport.panX % gridSize) + gridSize) % gridSize;
  const bgPosY = ((viewport.panY % gridSize) + gridSize) % gridSize;

  const nodes = document?.nodes ?? [];
  const isEmpty = nodes.length === 0 && (document?.threads.length ?? 0) === 0;

  return (
    <div
      ref={containerRef}
      onPointerDown={handleCanvasPointerDown}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      style={{
        backgroundSize: `${gridSize}px ${gridSize}px`,
        backgroundPosition: `${bgPosX}px ${bgPosY}px`,
      }}
      className={`canvas-dot-grid relative h-full w-full overflow-hidden select-none ${
        isPanning
          ? "cursor-grabbing"
          : effectiveHand
            ? "cursor-grab"
            : tool === "comment" || tool === "note"
              ? "cursor-crosshair"
              : "cursor-default"
      }`}
    >
      {/* Drag-and-Drop Overlay */}
      {isDragOver && (
        <div className="pointer-events-none absolute inset-4 z-50 flex flex-col items-center justify-center rounded-3xl border-2 border-dashed border-indigo-500 bg-indigo-50/80 backdrop-blur-xs">
          <Upload className="h-10 w-10 text-indigo-600" />
          <p className="mt-2 text-base font-semibold text-indigo-900">
            Drop images anywhere on the canvas
          </p>
          <p className="text-xs text-indigo-600">
            Pin comments directly onto them so the agent understands your exact design intent
          </p>
        </div>
      )}

      {/* Interaction Shield Overlay (prevents pointer loss & protects future Milestone 2 iframes during pan/drag/resize) */}
      {(isPanning || isInteracting) && <div className="fixed inset-0 z-30 bg-transparent" />}

      {/* World Coordinate Stage (DOM transform for crisp nodes & Milestone 2 live website iframes) */}
      <div
        style={{
          transform: `translate3d(${viewport.panX}px, ${viewport.panY}px, 0) scale(${viewport.zoom})`,
          transformOrigin: "0 0",
        }}
        className="absolute left-0 top-0 will-change-transform"
      >
        {nodes.map((node) => (
          <CanvasNodeCard
            key={node.id}
            node={node}
            threads={threadsByNode.get(node.id) ?? []}
            zoom={viewport.zoom}
            tool={effectiveHand ? "hand" : tool}
            selected={selectedNodeId === node.id}
            showPins={showPins}
            activeThreadId={activeThreadId}
            draftPoint={
              draftPin?.anchor.kind === "node-point" && draftPin.anchor.nodeId === node.id
                ? { nx: draftPin.anchor.nx, ny: draftPin.anchor.ny }
                : null
            }
            onSelect={() => selectNode(node.id)}
            onBringToFront={() => {
              const maxZ = Math.max(0, ...nodes.map((n) => n.zIndex));
              if (node.zIndex < maxZ) {
                updateNodeLocal(node.id, { zIndex: maxZ + 1 });
              }
            }}
            onLocalPatch={(patch) => updateNodeLocal(node.id, patch)}
            onPersistPatch={(patch) => void persistNodePatch(node.id, patch)}
            onDelete={() => void deleteNode(node.id)}
            onPinClick={(threadId) => {
              selectNode(node.id);
              setActiveThread(threadId);
            }}
            onDropPin={(nx, ny) => {
              selectNode(node.id);
              setDraftPin({
                anchor: { kind: "node-point", nodeId: node.id, nx, ny },
              });
            }}
            onSwitchToComment={() => setTool("comment")}
            onOpenContextModal={() => setContextEditorNodeId(node.id)}
            onInteractionChange={setIsInteracting}
          />
        ))}

        {/* Freeform Canvas Pins */}
        {showPins &&
          canvasThreads.map((thread) => {
            if (thread.anchor.kind !== "canvas-point") return null;
            return (
              <div
                key={thread.id}
                style={{ left: thread.anchor.x, top: thread.anchor.y, zIndex: 999 }}
                className="absolute"
              >
                <CommentPin
                  thread={thread}
                  active={activeThreadId === thread.id}
                  zoom={viewport.zoom}
                  onClick={(e) => {
                    e.stopPropagation();
                    setActiveThread(thread.id);
                  }}
                />
              </div>
            );
          })}

        {/* Draft Freeform Canvas Pin */}
        {draftPin?.anchor.kind === "canvas-point" && (
          <div
            style={{ left: draftPin.anchor.x, top: draftPin.anchor.y, zIndex: 1000 }}
            className="pointer-events-none absolute"
          >
            <div className="animate-pin-pop flex h-7 w-7 items-center justify-center rounded-full bg-indigo-600 text-xs font-bold text-white ring-4 ring-indigo-400/40 shadow-lg">
              +
            </div>
          </div>
        )}
      </div>

      {/* Empty Canvas Onboarding Hint */}
      {isEmpty && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6">
          <div className="pointer-events-auto max-w-md rounded-3xl border border-slate-200/90 bg-white/90 p-7 text-center shadow-xl shadow-slate-900/5 backdrop-blur-md">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600">
              <ImagePlus className="h-6 w-6" />
            </div>
            <h2 className="mt-4 text-lg font-semibold text-slate-900">
              Share visual design intent with your agent
            </h2>
            <p className="mt-1.5 text-sm leading-relaxed text-slate-500">
              Drop, upload, or paste (<kbd className="rounded bg-slate-100 px-1.5 py-0.5 text-xs font-medium text-slate-700">⌘V</kbd>) reference images onto the canvas, then pin comments directly on the parts you want the agent to notice.
            </p>
            <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
              <button
                type="button"
                onClick={onRequestFileUpload}
                className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-medium text-white shadow-sm hover:bg-indigo-700 transition-colors cursor-pointer"
              >
                <ImagePlus className="h-4 w-4" />
                Add Image
              </button>
              <button
                type="button"
                onClick={() => setWebPreviewModalOpen(true)}
                className="inline-flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50 transition-colors cursor-pointer"
              >
                <Globe className="h-4 w-4 text-indigo-600" />
                Web Preview
              </button>
              <button
                type="button"
                onClick={() => {
                  const center = screenToWorld(
                    containerSize.width / 2,
                    containerSize.height / 2,
                    viewport,
                  );
                  void addNote({ x: center.x - 140, y: center.y - 110 });
                }}
                className="inline-flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50 transition-colors cursor-pointer"
              >
                <StickyNote className="h-4 w-4 text-amber-500" />
                Add Note
              </button>
            </div>
            <div className="mt-4 flex items-center justify-center gap-4 text-[11px] text-slate-400">
              <span className="inline-flex items-center gap-1">
                <MessageSquarePlus className="h-3.5 w-3.5" /> Press C to pin comments
              </span>
              <span>Space + drag to pan</span>
            </div>
          </div>
        </div>
      )}

      {/* Screen-Space Floating Comment Popover (Always 100% crisp scale regardless of zoom) */}
      {popoverScreenPos && (activeThread || draftPin) && (
        <CommentPopover
          screenX={popoverScreenPos.x}
          screenY={popoverScreenPos.y}
          containerWidth={containerSize.width}
          containerHeight={containerSize.height}
          thread={activeThread}
          draftAnchor={draftPin?.anchor}
          targetNode={popoverTargetNode}
          onClose={() => {
            setActiveThread(null);
            setDraftPin(null);
          }}
          onSubmitNew={async (body) => {
            await submitDraftPin(body);
          }}
          onReply={replyThread}
          onToggleStatus={setThreadStatus}
          onDelete={deleteThread}
        />
      )}
    </div>
  );
}
