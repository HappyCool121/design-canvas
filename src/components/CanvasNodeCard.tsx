import { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  Code2,
  ExternalLink,
  Globe,
  Image as ImageIcon,
  Lock,
  Maximize2,
  MessageSquarePlus,
  Monitor,
  MousePointerClick,
  PenTool,
  RefreshCw,
  Smartphone,
  Sparkles,
  StickyNote,
  Tablet,
  Trash2,
  Unlock,
} from "lucide-react";
import {
  VIEWPORT_PRESET_SIZES,
  type CanvasNode,
  type CommentThread,
  type NoteColor,
  type ViewportPreset,
} from "../../shared/types";
import type { CanvasTool } from "../store/useCanvasStore";
import { CommentPin } from "./CommentPin";
import { WebPreviewNodeBody } from "./WebPreviewNodeBody";

interface CanvasNodeCardProps {
  node: CanvasNode;
  threads: CommentThread[];
  zoom: number;
  tool: CanvasTool;
  selected: boolean;
  showPins: boolean;
  activeThreadId: string | null;
  draftPoint: { nx: number; ny: number } | null;
  onSelect: () => void;
  onBringToFront: () => void;
  onLocalPatch: (patch: Partial<CanvasNode>) => void;
  onPersistPatch: (patch: Record<string, unknown>) => void;
  onDelete: () => void;
  onPinClick: (threadId: string) => void;
  onDropPin: (nx: number, ny: number) => void;
  onSwitchToComment: () => void;
  onOpenContextModal: () => void;
  onInteractionChange: (active: boolean) => void;
}

type ResizeHandle = "nw" | "ne" | "sw" | "se" | "n" | "s" | "e" | "w";

const NOTE_THEMES: Record<NoteColor, { card: string; border: string; header: string }> = {
  amber: {
    card: "bg-amber-50/95",
    border: "border-amber-200/90",
    header: "text-amber-900",
  },
  indigo: {
    card: "bg-indigo-50/95",
    border: "border-indigo-200/90",
    header: "text-indigo-900",
  },
  emerald: {
    card: "bg-emerald-50/95",
    border: "border-emerald-200/90",
    header: "text-emerald-900",
  },
  neutral: {
    card: "bg-white",
    border: "border-slate-200",
    header: "text-slate-800",
  },
};

const NOTE_SWATCHES: { color: NoteColor; dot: string }[] = [
  { color: "amber", dot: "bg-amber-400" },
  { color: "indigo", dot: "bg-indigo-400" },
  { color: "emerald", dot: "bg-emerald-400" },
  { color: "neutral", dot: "bg-slate-300" },
];

const QUICK_PRESETS: { id: ViewportPreset; label: string; icon: typeof Monitor }[] = [
  { id: "desktop", label: "Desktop (1440×900)", icon: Monitor },
  { id: "tablet", label: "Tablet (768×1024)", icon: Tablet },
  { id: "mobile", label: "Mobile (390×844)", icon: Smartphone },
];

export function CanvasNodeCard({
  node,
  threads,
  zoom,
  tool,
  selected,
  showPins,
  activeThreadId,
  draftPoint,
  onSelect,
  onBringToFront,
  onLocalPatch,
  onPersistPatch,
  onDelete,
  onPinClick,
  onDropPin,
  onSwitchToComment,
  onOpenContextModal,
  onInteractionChange,
}: CanvasNodeCardProps) {
  const contentRef = useRef<HTMLDivElement>(null);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(node.title);
  const [descDraft, setDescDraft] = useState(node.description);
  const [noteDraft, setNoteDraft] = useState(node.type === "note" ? node.content : "");
  const [interactive, setInteractive] = useState(false);
  const [contextExpanded, setContextExpanded] = useState(false);

  useEffect(() => {
    setTitleDraft(node.title);
  }, [node.title]);

  useEffect(() => {
    setDescDraft(node.description);
  }, [node.description]);

  useEffect(() => {
    if (node.type === "note") {
      setNoteDraft(node.content);
    }
  }, [node]);

  // Automatically leave interactive browsing mode when switching to Comment or Hand tools
  useEffect(() => {
    if (tool === "comment" || tool === "hand") {
      setInteractive(false);
    }
  }, [tool]);

  const effectiveInteractive = node.type === "web-preview" && interactive && tool === "select";
  const isAspectLocked = node.type === "web-preview" ? Boolean(node.aspectLocked) : node.type === "image";

  const startDrag = (e: React.PointerEvent) => {
    if (e.button !== 0 || tool === "hand" || tool === "comment") return;
    e.stopPropagation();
    onSelect();
    onBringToFront();

    const startX = e.clientX;
    const startY = e.clientY;
    const origX = node.x;
    const origY = node.y;
    let moved = false;
    let latestX = origX;
    let latestY = origY;

    onInteractionChange(true);

    const onMove = (ev: PointerEvent) => {
      const dx = (ev.clientX - startX) / zoom;
      const dy = (ev.clientY - startY) / zoom;
      if (!moved && Math.hypot(dx, dy) < 2) return;
      moved = true;
      latestX = Math.round(origX + dx);
      latestY = Math.round(origY + dy);
      onLocalPatch({ x: latestX, y: latestY });
    };

    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      onInteractionChange(false);
      if (moved) {
        onPersistPatch({ x: latestX, y: latestY, bringToFront: true });
      }
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const startResize = (handle: ResizeHandle, e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    onSelect();

    const startX = e.clientX;
    const startY = e.clientY;
    const origX = node.x;
    const origY = node.y;
    const origW = node.width;
    const origH = node.height;

    const isCorner = handle.length === 2;
    const isResponsivePreview = node.type === "web-preview" && node.viewportPreset === "responsive";
    const origVpW = node.type === "web-preview" ? Math.max(240, node.viewportWidth) : origW;
    const origVpH = node.type === "web-preview" ? Math.max(200, node.viewportHeight) : origH;
    const displayScale =
      node.type === "web-preview"
        ? isResponsivePreview
          ? 1
          : Math.max(0.15, origW / origVpW)
        : 1;

    const aspect =
      node.type === "image" && node.naturalHeight > 0
        ? node.naturalWidth / node.naturalHeight
        : node.type === "web-preview" && origVpH > 0
          ? origVpW / origVpH
          : origW / Math.max(1, origH);

    let latest: Record<string, unknown> = { x: origX, y: origY, width: origW, height: origH };
    onInteractionChange(true);

    const onMove = (ev: PointerEvent) => {
      const dx = (ev.clientX - startX) / zoom;
      const dy = (ev.clientY - startY) / zoom;

      const movesE = handle.includes("e");
      const movesW = handle.includes("w");
      const movesS = handle.includes("s");
      const movesN = handle.includes("n");

      let nextW = origW;
      let nextH = origH;

      if (movesE) nextW = origW + dx;
      if (movesW) nextW = origW - dx;
      if (movesS) nextH = origH + dy;
      if (movesN) nextH = origH - dy;

      const minW = node.type === "web-preview" ? Math.max(160, Math.round(240 * displayScale)) : 140;
      const minH = node.type === "web-preview" ? Math.max(140, Math.round(200 * displayScale)) : 100;
      nextW = Math.max(minW, nextW);
      nextH = Math.max(minH, nextH);

      const shouldLockAspect =
        node.type === "image"
          ? !ev.shiftKey
          : node.type === "web-preview"
            ? Boolean(node.aspectLocked) !== ev.shiftKey
            : ev.shiftKey;

      if (shouldLockAspect) {
        if (isCorner || movesE || movesW) {
          nextH = Math.max(minH, nextW / aspect);
        } else if (movesN || movesS) {
          nextW = Math.max(minW, nextH * aspect);
        }
      }

      const nextX = movesW ? origX + (origW - nextW) : origX;
      const nextY = movesN ? origY + (origH - nextH) : origY;
      const roundedW = Math.round(nextW);
      const roundedH = Math.round(nextH);

      if (node.type === "web-preview" && !shouldLockAspect) {
        // Free reflow: keep visual scale crisp & dynamically reflow the website's virtual viewport!
        const nextVpW = Math.max(240, Math.min(3840, Math.round(roundedW / displayScale)));
        const nextVpH = Math.max(200, Math.min(3840, Math.round(roundedH / displayScale)));
        latest = {
          x: Math.round(nextX),
          y: Math.round(nextY),
          width: roundedW,
          height: roundedH,
          viewportWidth: nextVpW,
          viewportHeight: nextVpH,
          ...(isResponsivePreview ? {} : { viewportPreset: "custom" }),
        };
      } else if (node.type === "web-preview" && isResponsivePreview) {
        latest = {
          x: Math.round(nextX),
          y: Math.round(nextY),
          width: roundedW,
          height: roundedH,
          viewportWidth: roundedW,
          viewportHeight: roundedH,
        };
      } else {
        // Proportional scaling (images, notes, or aspect-locked web previews)
        latest = {
          x: Math.round(nextX),
          y: Math.round(nextY),
          width: roundedW,
          height: roundedH,
        };
      }

      onLocalPatch(latest as Partial<CanvasNode>);
    };

    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      onInteractionChange(false);
      onPersistPatch(latest);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const handleContentClick = (e: React.MouseEvent) => {
    if (tool !== "comment") return;
    e.stopPropagation();
    const rect = contentRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    onDropPin(Number(nx.toFixed(4)), Number(ny.toFixed(4)));
  };

  const commitTitle = () => {
    setEditingTitle(false);
    const trimmed = titleDraft.trim();
    if (trimmed && trimmed !== node.title) {
      onLocalPatch({ title: trimmed });
      onPersistPatch({ title: trimmed });
    } else {
      setTitleDraft(node.title);
    }
  };

  const commitDescription = () => {
    if (descDraft !== node.description) {
      onLocalPatch({ description: descDraft });
      onPersistPatch({ description: descDraft });
    }
  };

  const commitNoteContent = () => {
    if (node.type === "note" && noteDraft !== node.content) {
      onLocalPatch({ content: noteDraft });
      onPersistPatch({ content: noteDraft });
    }
  };

  const applyQuickPreset = (preset: ViewportPreset) => {
    if (node.type !== "web-preview") return;
    if (preset === "responsive") {
      const patch = {
        viewportPreset: "responsive" as const,
        viewportWidth: Math.round(node.width),
        viewportHeight: Math.round(node.height),
      };
      onLocalPatch(patch);
      onPersistPatch(patch);
      return;
    }
    if (preset === "custom") return;
    const size = VIEWPORT_PRESET_SIZES[preset];
    const maxCardW = preset === "mobile" ? 320 : preset === "tablet" ? 440 : 680;
    const scale = Math.min(1, maxCardW / size.width);
    const nextW = Math.round(size.width * scale);
    const nextH = Math.round(size.height * scale);
    const patch = {
      viewportPreset: preset,
      viewportWidth: size.width,
      viewportHeight: size.height,
      width: nextW,
      height: nextH,
    };
    onLocalPatch(patch);
    onPersistPatch(patch);
  };

  const toggleAspectLock = () => {
    if (node.type !== "web-preview") return;
    const nextLocked = !Boolean(node.aspectLocked);
    onLocalPatch({ aspectLocked: nextLocked });
    onPersistPatch({ aspectLocked: nextLocked });
  };

  const openThreadCount = threads.filter((t) => t.status === "open").length;
  const noteTheme = node.type === "note" ? NOTE_THEMES[node.color] : null;
  const previewScalePct =
    node.type === "web-preview"
      ? node.viewportPreset === "responsive"
        ? 100
        : Math.round((node.width / Math.max(1, node.viewportWidth)) * 100)
      : null;

  const previewOpenHref =
    node.type === "web-preview"
      ? node.source.kind === "url"
        ? node.source.url
        : `/previews/${encodeURIComponent(node.id)}`
      : null;

  const showEdgeHandles =
    selected && tool === "select" && (node.type === "web-preview" || node.type === "note");

  return (
    <div
      data-node-id={node.id}
      style={{
        left: node.x,
        top: node.y,
        width: node.width,
        zIndex: node.zIndex,
      }}
      className="group/node absolute select-none"
    >
      {/* Floating Node Header */}
      <div
        onPointerDown={startDrag}
        className={`mb-1.5 flex items-center justify-between gap-2 rounded-lg px-1 py-0.5 text-xs ${
          tool === "hand" ? "cursor-grab" : "cursor-move"
        }`}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-white/90 text-slate-500 shadow-xs ring-1 ring-slate-200/80">
            {node.type === "image" ? (
              <ImageIcon className="h-3 w-3" />
            ) : node.type === "web-preview" ? (
              node.source.kind === "url" ? (
                <Globe className="h-3 w-3 text-indigo-600" />
              ) : (
                <Code2 className="h-3 w-3 text-emerald-600" />
              )
            ) : (
              <StickyNote className="h-3 w-3" />
            )}
          </span>

          {editingTitle ? (
            <input
              autoFocus
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={commitTitle}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitTitle();
                if (e.key === "Escape") {
                  setTitleDraft(node.title);
                  setEditingTitle(false);
                }
              }}
              onPointerDown={(e) => e.stopPropagation()}
              className="min-w-0 rounded border border-indigo-400 bg-white px-1.5 py-0.5 text-xs font-semibold text-slate-800 outline-none"
            />
          ) : (
            <span
              onDoubleClick={(e) => {
                e.stopPropagation();
                setEditingTitle(true);
              }}
              title="Double-click to rename"
              className="truncate font-semibold text-slate-700"
            >
              {node.title}
            </span>
          )}

          {node.createdBy === "agent" && (
            <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-emerald-100 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700">
              <Sparkles className="h-2.5 w-2.5" />
              Agent
            </span>
          )}

          {openThreadCount > 0 && (
            <span className="inline-flex shrink-0 items-center rounded-full bg-indigo-100 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700">
              {openThreadCount} {openThreadCount === 1 ? "pin" : "pins"}
            </span>
          )}
        </div>

        <div
          className={`flex shrink-0 items-center gap-1 transition-opacity ${
            selected ? "opacity-100" : "opacity-0 group-hover/node:opacity-100"
          }`}
        >
          {node.type === "note" && (
            <div className="mr-1 flex items-center gap-1 rounded-full bg-white/90 px-1.5 py-1 ring-1 ring-slate-200/80">
              {NOTE_SWATCHES.map((swatch) => (
                <button
                  key={swatch.color}
                  type="button"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    onLocalPatch({ color: swatch.color });
                    onPersistPatch({ color: swatch.color });
                  }}
                  title={`Note color: ${swatch.color}`}
                  className={`h-2.5 w-2.5 rounded-full ${swatch.dot} cursor-pointer ${
                    node.color === swatch.color ? "ring-2 ring-slate-700 ring-offset-1" : ""
                  }`}
                />
              ))}
            </div>
          )}

          <button
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              setInteractive(false);
              onSelect();
              onSwitchToComment();
            }}
            title="Pin a comment on this item (C)"
            className="rounded-md bg-white/90 p-1 text-slate-500 shadow-xs ring-1 ring-slate-200/80 hover:text-indigo-600 cursor-pointer"
          >
            <MessageSquarePlus className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onDelete();
            }}
            title="Delete item"
            className="rounded-md bg-white/90 p-1 text-slate-500 shadow-xs ring-1 ring-slate-200/80 hover:text-rose-600 cursor-pointer"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Browser Chrome Strip for Website Preview Nodes (outside contentRef so 0..1 pins stay exact) */}
      {node.type === "web-preview" && (
        <div
          onPointerDown={startDrag}
          className="mb-1.5 flex items-center justify-between gap-1.5 rounded-xl border border-slate-200/90 bg-white/95 px-2 py-1.5 shadow-xs backdrop-blur-xs"
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600">
              {node.source.kind === "url" ? node.source.url : "HTML"}
            </span>
            <span className="hidden sm:inline shrink-0 text-[10px] font-medium text-slate-400">
              {node.viewportWidth}×{node.viewportHeight} · {previewScalePct}%
            </span>
          </div>

          <div
            onPointerDown={(e) => e.stopPropagation()}
            className="flex shrink-0 items-center gap-1"
          >
            {/* Quick Device Presets */}
            <div className="flex items-center rounded-lg bg-slate-100 p-0.5">
              {QUICK_PRESETS.map((p) => {
                const Icon = p.icon;
                const active = node.viewportPreset === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => applyQuickPreset(p.id)}
                    title={p.label}
                    className={`rounded-md p-1 transition-colors cursor-pointer ${
                      active
                        ? "bg-white text-indigo-600 shadow-2xs"
                        : "text-slate-400 hover:text-slate-700"
                    }`}
                  >
                    <Icon className="h-3 w-3" />
                  </button>
                );
              })}
              <button
                type="button"
                onClick={() => applyQuickPreset("responsive")}
                title="Responsive (1:1 live viewport)"
                className={`rounded-md px-1 py-0.5 text-[10px] font-semibold transition-colors cursor-pointer ${
                  node.viewportPreset === "responsive"
                    ? "bg-white text-indigo-600 shadow-2xs"
                    : "text-slate-400 hover:text-slate-700"
                }`}
              >
                1:1
              </button>
            </div>

            {/* Aspect Ratio Lock / Unlock Toggle */}
            <button
              type="button"
              onClick={toggleAspectLock}
              data-aspect-lock={isAspectLocked ? "locked" : "unlocked"}
              title={
                isAspectLocked
                  ? "Aspect ratio locked (proportional scaling) — click to allow free reflow"
                  : "Aspect ratio unlocked (drag corners/edges to reflow viewport) — click to lock aspect ratio"
              }
              className={`rounded-lg p-1 transition-colors cursor-pointer ${
                isAspectLocked
                  ? "bg-indigo-100 text-indigo-700"
                  : "bg-slate-100 text-slate-500 hover:bg-slate-200/80 hover:text-slate-800"
              }`}
            >
              {isAspectLocked ? <Lock className="h-3 w-3" /> : <Unlock className="h-3 w-3" />}
            </button>

            {/* Interact vs Annotate Toggle */}
            <button
              type="button"
              onClick={() => {
                onSelect();
                setInteractive((v) => !v);
              }}
              title={
                effectiveInteractive
                  ? "Currently interacting inside the page — click to switch back to Annotate/Drag"
                  : "Switch to Interact mode to click & scroll inside the live website"
              }
              className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-semibold transition-colors cursor-pointer ${
                effectiveInteractive
                  ? "bg-emerald-600 text-white shadow-xs"
                  : "bg-slate-100 text-slate-600 hover:bg-slate-200/80"
              }`}
            >
              {effectiveInteractive ? (
                <>
                  <MousePointerClick className="h-3 w-3" />
                  <span className="hidden sm:inline">Interact</span>
                </>
              ) : (
                <>
                  <PenTool className="h-3 w-3" />
                  <span className="hidden sm:inline">Annotate</span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={() => onPersistPatch({ bumpRevision: true })}
              title="Reload preview"
              className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
            >
              <RefreshCw className="h-3 w-3" />
            </button>

            {previewOpenHref && (
              <a
                href={previewOpenHref}
                target="_blank"
                rel="noreferrer"
                title="Open preview in new tab"
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <ExternalLink className="h-3 w-3" />
              </a>
            )}
          </div>
        </div>
      )}

      {/* Main Content Frame (Exact width x height box for normalized 0..1 comment pins) */}
      <div
        ref={contentRef}
        data-node-content-id={node.id}
        style={{ width: node.width, height: node.height }}
        onPointerDown={effectiveInteractive ? (e) => e.stopPropagation() : startDrag}
        onClick={handleContentClick}
        className={`relative rounded-xl border transition-shadow ${
          effectiveInteractive
            ? "border-emerald-500 ring-2 ring-emerald-500/30 shadow-xl shadow-emerald-950/10"
            : selected
              ? "border-indigo-500 ring-2 ring-indigo-500/25 shadow-xl shadow-indigo-950/8"
              : noteTheme
                ? `${noteTheme.border} shadow-md shadow-slate-900/5 hover:border-slate-300`
                : "border-slate-200/90 shadow-lg shadow-slate-900/6 hover:border-slate-300"
        } ${
          effectiveInteractive
            ? "cursor-auto"
            : tool === "comment"
              ? "cursor-crosshair"
              : tool === "hand"
                ? "cursor-grab"
                : "cursor-move"
        } ${noteTheme ? noteTheme.card : "bg-white"}`}
      >
        {/* Polymorphic Node Body */}
        {node.type === "image" ? (
          <img
            src={node.assetUrl}
            alt={node.title}
            draggable={false}
            className="h-full w-full rounded-[11px] object-fill pointer-events-none select-none"
          />
        ) : node.type === "web-preview" ? (
          <WebPreviewNodeBody node={node} interactive={effectiveInteractive} />
        ) : (
          <div className="flex h-full w-full flex-col p-3.5">
            <textarea
              value={noteDraft}
              onChange={(e) => setNoteDraft(e.target.value)}
              onBlur={commitNoteContent}
              onPointerDown={(e) => {
                if (tool === "select") {
                  e.stopPropagation();
                  onSelect();
                }
              }}
              placeholder="Write design intent, requirements, or notes for the agent…"
              className={`h-full w-full resize-none bg-transparent text-sm leading-relaxed text-slate-800 placeholder:text-slate-400/90 focus:outline-none ${
                tool === "comment" || tool === "hand" ? "pointer-events-none" : "cursor-text"
              }`}
            />
          </div>
        )}

        {/* Spatial Comment Pin Overlay Layer */}
        {showPins && (
          <div className="pointer-events-none absolute inset-0 overflow-visible">
            {threads.map((thread) => {
              if (thread.anchor.kind !== "node-point") return null;
              return (
                <div
                  key={thread.id}
                  style={{
                    left: `${thread.anchor.nx * 100}%`,
                    top: `${thread.anchor.ny * 100}%`,
                  }}
                  className="pointer-events-auto absolute"
                >
                  <CommentPin
                    thread={thread}
                    active={activeThreadId === thread.id}
                    zoom={zoom}
                    onClick={(e) => {
                      e.stopPropagation();
                      onPinClick(thread.id);
                    }}
                  />
                </div>
              );
            })}

            {draftPoint && (
              <div
                style={{
                  left: `${draftPoint.nx * 100}%`,
                  top: `${draftPoint.ny * 100}%`,
                }}
                className="pointer-events-none absolute"
              >
                <div className="animate-pin-pop flex h-7 w-7 items-center justify-center rounded-full bg-indigo-600 text-xs font-bold text-white ring-4 ring-indigo-400/40 shadow-lg">
                  +
                </div>
              </div>
            )}
          </div>
        )}

        {/* Corner Resize Handles */}
        {selected && tool === "select" && (
          <>
            {(["nw", "ne", "sw", "se"] as const).map((corner) => {
              const posClass =
                corner === "nw"
                  ? "-left-1.5 -top-1.5 cursor-nwse-resize"
                  : corner === "ne"
                    ? "-right-1.5 -top-1.5 cursor-nesw-resize"
                    : corner === "sw"
                      ? "-bottom-1.5 -left-1.5 cursor-nesw-resize"
                      : "-bottom-1.5 -right-1.5 cursor-nwse-resize";
              return (
                <div
                  key={corner}
                  data-resize-handle={corner}
                  onPointerDown={(e) => startResize(corner, e)}
                  className={`absolute z-20 h-3 w-3 rounded-full border-2 border-indigo-600 bg-white shadow-sm ${posClass}`}
                />
              );
            })}

            {/* Side Edge Resize Handles for Squeezing/Stretching Width & Height Freely */}
            {showEdgeHandles && (
              <>
                <div
                  data-resize-handle="e"
                  onPointerDown={(e) => startResize("e", e)}
                  title={isAspectLocked ? "Resize proportionally" : "Drag to resize width & reflow"}
                  className="absolute -right-1.5 top-1/2 z-20 h-9 w-2.5 -translate-y-1/2 rounded-full border border-indigo-500 bg-white/95 shadow-xs hover:bg-indigo-50 cursor-ew-resize"
                />
                <div
                  data-resize-handle="w"
                  onPointerDown={(e) => startResize("w", e)}
                  title={isAspectLocked ? "Resize proportionally" : "Drag to resize width & reflow"}
                  className="absolute -left-1.5 top-1/2 z-20 h-9 w-2.5 -translate-y-1/2 rounded-full border border-indigo-500 bg-white/95 shadow-xs hover:bg-indigo-50 cursor-ew-resize"
                />
                <div
                  data-resize-handle="s"
                  onPointerDown={(e) => startResize("s", e)}
                  title={isAspectLocked ? "Resize proportionally" : "Drag to resize height"}
                  className="absolute -bottom-1.5 left-1/2 z-20 h-2.5 w-9 -translate-x-1/2 rounded-full border border-indigo-500 bg-white/95 shadow-xs hover:bg-indigo-50 cursor-ns-resize"
                />
                <div
                  data-resize-handle="n"
                  onPointerDown={(e) => startResize("n", e)}
                  title={isAspectLocked ? "Resize proportionally" : "Drag to resize height"}
                  className="absolute -top-1.5 left-1/2 z-20 h-2.5 w-9 -translate-x-1/2 rounded-full border border-indigo-500 bg-white/95 shadow-xs hover:bg-indigo-50 cursor-ns-resize"
                />
              </>
            )}
          </>
        )}
      </div>

      {/* Expandable "Context" Footer for Images & Website Previews */}
      {(node.type === "image" || node.type === "web-preview") &&
        (selected || node.description.trim().length > 0) && (
          <div
            onPointerDown={(e) => e.stopPropagation()}
            onWheel={(e) => {
              if (contextExpanded) e.stopPropagation();
            }}
            className={`mt-2 rounded-xl border bg-white/95 px-3 py-2 shadow-sm backdrop-blur-sm transition-all ${
              contextExpanded
                ? "border-indigo-300 shadow-md ring-2 ring-indigo-100"
                : "border-slate-200/90"
            }`}
          >
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] font-semibold tracking-wide text-slate-600">
                  Context
                </span>
                <span className="text-[10px] text-slate-400">
                  {node.type === "image"
                    ? `${node.naturalWidth}×${node.naturalHeight}`
                    : `${node.viewportWidth}×${node.viewportHeight} (${previewScalePct}%)`}
                </span>
              </div>

              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  onClick={() => setContextExpanded((v) => !v)}
                  title={contextExpanded ? "Collapse context box" : "Expand context inline"}
                  className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10px] font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-800 cursor-pointer"
                >
                  {contextExpanded ? (
                    <>
                      <ChevronUp className="h-3 w-3" />
                      <span>Collapse</span>
                    </>
                  ) : (
                    <>
                      <ChevronDown className="h-3 w-3" />
                      <span>Expand</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={onOpenContextModal}
                  title="Open in full editor modal"
                  className="rounded-md p-1 text-slate-400 hover:bg-indigo-50 hover:text-indigo-600 cursor-pointer"
                >
                  <Maximize2 className="h-3 w-3" />
                </button>
              </div>
            </div>

            <textarea
              rows={contextExpanded ? 7 : 2}
              value={descDraft}
              onChange={(e) => setDescDraft(e.target.value)}
              onBlur={commitDescription}
              placeholder={
                node.type === "image"
                  ? "Add context for this image… e.g. 'Use this icon style and spacing'"
                  : "Add context for this preview… e.g. 'Make this scrollable desktop landing page'"
              }
              className={`w-full bg-transparent leading-relaxed text-slate-700 placeholder:text-slate-400 focus:outline-none ${
                contextExpanded
                  ? "min-h-[150px] resize-y text-[13px] overflow-y-auto"
                  : "resize-none text-xs"
              }`}
            />
          </div>
        )}
    </div>
  );
}
