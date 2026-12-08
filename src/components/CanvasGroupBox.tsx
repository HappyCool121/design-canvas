import { memo, useEffect, useRef, useState } from "react";
import {
  Bot,
  ChevronDown,
  ChevronUp,
  Code2,
  Crosshair,
  Film,
  FolderOpen,
  Globe,
  Image as ImageIcon,
  Layers,
  Lock,
  Maximize2,
  Pencil,
  StickyNote,
  Ungroup,
} from "lucide-react";
import type { CanvasGroup, CanvasNode, GroupColor, ImageCrop } from "../../shared/types";
import { normalizeImageCrop } from "../../shared/crop";
import { FOCUS_COLOR_THEMES, type FocusBadgeInfo } from "../canvas/focusColors";
import { computeGroupLayout } from "../canvas/groupLayout";
import { useResolvedAssetUrl } from "../api/assetCache";
import type { AgentPresenceEntry, CanvasTool } from "../store/useCanvasStore";

function ResolvedThumbImg({
  src,
  alt,
  crop,
}: {
  src: string;
  alt: string;
  crop: ImageCrop | null;
}) {
  const resolved = useResolvedAssetUrl(src);
  return (
    <img
      src={resolved}
      alt={alt}
      style={
        crop
          ? {
              position: "absolute",
              width: `${100 / crop.width}%`,
              height: `${100 / crop.height}%`,
              left: `${-(crop.x / crop.width) * 100}%`,
              top: `${-(crop.y / crop.height) * 100}%`,
              maxWidth: "none",
              maxHeight: "none",
            }
          : undefined
      }
      className={crop ? "object-fill" : "h-full w-full object-cover"}
    />
  );
}

interface CanvasGroupBoxProps {
  group: CanvasGroup;
  members: CanvasNode[];
  openPinCount: number;
  zoom: number;
  tool: CanvasTool;
  selected: boolean;
  isFocused: boolean;
  focusBadges?: FocusBadgeInfo[];
  isActiveSessionFocused?: boolean;
  activeFocusSessionName?: string;
  isDimmed: boolean;
  isDropTarget: boolean;
  isDetachSource?: boolean;
  minWidth?: number;
  minHeight?: number;
  isStacked?: boolean;
  activeAgentPresence?: AgentPresenceEntry;
  onSelect: () => void;
  onBringToFront: () => void;
  onLocalMoveWithMembers: (nextX: number, nextY: number, dx: number, dy: number) => void;
  onLocalPatch: (patch: Partial<CanvasGroup>) => void;
  onPersistPatch: (patch: Record<string, unknown>) => void;
  onFitToMembers: () => void;
  onToggleCollapse: () => void;
  onToggleFocus: () => void;
  onUngroup: () => void;
  onOpenContextModal: () => void;
  onInteractionChange: (active: boolean) => void;
}

type ResizeHandle = "nw" | "ne" | "sw" | "se" | "n" | "s" | "e" | "w";

const GROUP_THEMES: Record<
  GroupColor,
  {
    fill: string;
    border: string;
    borderSelected: string;
    headerBg: string;
    headerText: string;
    dot: string;
    accentBar: string;
  }
> = {
  indigo: {
    fill: "bg-indigo-500/[0.045] dark:bg-white/[0.03]",
    border: "border-indigo-300/80 dark:border-transparent",
    borderSelected: "border-indigo-500 ring-2 ring-indigo-500/20 dark:border-[1.5px] dark:border-indigo-400/85 dark:ring-0",
    headerBg: "bg-indigo-600 text-white",
    headerText: "text-indigo-900 dark:text-[#eceef2]",
    dot: "bg-indigo-500",
    accentBar: "bg-indigo-500",
  },
  emerald: {
    fill: "bg-emerald-500/[0.045] dark:bg-white/[0.03]",
    border: "border-emerald-300/80 dark:border-transparent",
    borderSelected: "border-emerald-500 ring-2 ring-emerald-500/20 dark:border-[1.5px] dark:border-emerald-400/85 dark:ring-0",
    headerBg: "bg-emerald-600 text-white",
    headerText: "text-emerald-900 dark:text-[#eceef2]",
    dot: "bg-emerald-500",
    accentBar: "bg-emerald-500",
  },
  amber: {
    fill: "bg-amber-500/[0.05] dark:bg-white/[0.03]",
    border: "border-amber-300/85 dark:border-transparent",
    borderSelected: "border-amber-500 ring-2 ring-amber-500/20 dark:border-[1.5px] dark:border-amber-400/85 dark:ring-0",
    headerBg: "bg-amber-500 text-white",
    headerText: "text-amber-900 dark:text-[#eceef2]",
    dot: "bg-amber-400",
    accentBar: "bg-amber-400",
  },
  violet: {
    fill: "bg-violet-500/[0.045] dark:bg-white/[0.03]",
    border: "border-violet-300/80 dark:border-transparent",
    borderSelected: "border-violet-500 ring-2 ring-violet-500/20 dark:border-[1.5px] dark:border-violet-400/85 dark:ring-0",
    headerBg: "bg-violet-600 text-white",
    headerText: "text-violet-900 dark:text-[#eceef2]",
    dot: "bg-violet-500",
    accentBar: "bg-violet-500",
  },
  rose: {
    fill: "bg-rose-500/[0.045] dark:bg-white/[0.03]",
    border: "border-rose-300/80 dark:border-transparent",
    borderSelected: "border-rose-500 ring-2 ring-rose-500/20 dark:border-[1.5px] dark:border-rose-400/85 dark:ring-0",
    headerBg: "bg-rose-600 text-white",
    headerText: "text-rose-900 dark:text-[#eceef2]",
    dot: "bg-rose-500",
    accentBar: "bg-rose-500",
  },
  slate: {
    fill: "bg-slate-500/[0.045] dark:bg-white/[0.03]",
    border: "border-slate-300/90 dark:border-transparent",
    borderSelected: "border-slate-600 ring-2 ring-slate-500/20 dark:border-[1.5px] dark:border-[#8e95a5] dark:ring-0",
    headerBg: "bg-slate-700 text-white",
    headerText: "text-slate-800 dark:text-[#eceef2]",
    dot: "bg-slate-500",
    accentBar: "bg-slate-500",
  },
};

const COLOR_ORDER: GroupColor[] = ["indigo", "violet", "emerald", "amber", "rose", "slate"];

export const CanvasGroupBox = memo(function CanvasGroupBox({
  group,
  members,
  openPinCount,
  zoom,
  tool,
  selected,
  isFocused,
  focusBadges = [],
  isActiveSessionFocused,
  activeFocusSessionName = "Default",
  isDimmed,
  isDropTarget,
  isDetachSource = false,
  minWidth = 260,
  minHeight = 180,
  isStacked = false,
  activeAgentPresence,
  onSelect,
  onBringToFront,
  onLocalMoveWithMembers,
  onLocalPatch,
  onPersistPatch,
  onFitToMembers,
  onToggleCollapse,
  onToggleFocus,
  onUngroup,
  onOpenContextModal,
  onInteractionChange,
}: CanvasGroupBoxProps) {
  const titleInputRef = useRef<HTMLInputElement>(null);
  const activeGestureCleanupRef = useRef<(() => void) | null>(null);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(group.title);
  const [descDraft, setDescDraft] = useState(group.description);
  const [contextExpanded, setContextExpanded] = useState(false);

  useEffect(() => {
    return () => {
      activeGestureCleanupRef.current?.();
    };
  }, []);

  const startEditingTitle = () => {
    setTitleDraft(group.title);
    setEditingTitle(true);
    window.requestAnimationFrame(() => {
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    });
  };

  useEffect(() => {
    setTitleDraft(group.title);
  }, [group.title]);

  useEffect(() => {
    setDescDraft(group.description);
  }, [group.description]);

  const theme = GROUP_THEMES[group.color] ?? GROUP_THEMES.indigo;

  const commitTitle = () => {
    setEditingTitle(false);
    const trimmed = titleDraft.trim();
    if (trimmed && trimmed !== group.title) {
      onLocalPatch({ title: trimmed });
      onPersistPatch({ title: trimmed });
    } else {
      setTitleDraft(group.title);
    }
  };

  const commitDescription = () => {
    if (descDraft !== group.description) {
      onLocalPatch({ description: descDraft });
      onPersistPatch({ description: descDraft });
    }
  };

  const startDrag = (e: React.PointerEvent) => {
    if (e.button !== 0 || tool === "hand" || tool === "comment") return;
    e.stopPropagation();
    onSelect();
    onBringToFront();

    activeGestureCleanupRef.current?.();

    const activePointerId = e.pointerId;
    const captureTarget = e.currentTarget as HTMLElement | null;
    try {
      captureTarget?.setPointerCapture?.(activePointerId);
    } catch {
      // Ignore synthetic/unsupported pointer capture
    }

    const startX = e.clientX;
    const startY = e.clientY;
    const origX = group.x;
    const origY = group.y;
    let prevDx = 0;
    let prevDy = 0;
    let totalDx = 0;
    let totalDy = 0;
    let moved = false;
    let finished = false;

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      const dx = Math.round((ev.clientX - startX) / zoom);
      const dy = Math.round((ev.clientY - startY) / zoom);
      if (!moved && Math.hypot(dx, dy) < 2) return;
      if (!moved) {
        moved = true;
        onInteractionChange(true);
      }
      const stepDx = dx - prevDx;
      const stepDy = dy - prevDy;
      if (stepDx === 0 && stepDy === 0) return;
      prevDx = dx;
      prevDy = dy;
      totalDx = dx;
      totalDy = dy;
      onLocalMoveWithMembers(origX + dx, origY + dy, stepDx, stepDy);
    };

    const finishGesture = (commit: boolean, isUnmount = false) => {
      if (finished) return;
      finished = true;
      activeGestureCleanupRef.current = null;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", onBlur);
      captureTarget?.removeEventListener("lostpointercapture", onLostCapture);
      try {
        if (captureTarget?.hasPointerCapture?.(activePointerId)) {
          captureTarget.releasePointerCapture(activePointerId);
        }
      } catch {
        // Ignore
      }
      if (moved) {
        onInteractionChange(false);
        if (commit) {
          onPersistPatch({
            x: origX + totalDx,
            y: origY + totalDy,
            moveMembersDelta: { dx: totalDx, dy: totalDy },
            bringToFront: true,
          });
        } else if (!isUnmount && (totalDx !== 0 || totalDy !== 0)) {
          onLocalMoveWithMembers(origX, origY, -totalDx, -totalDy);
        }
      }
    };

    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      finishGesture(true);
    };

    const onCancel = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      finishGesture(false);
    };

    const onLostCapture = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      finishGesture(false);
    };

    const onBlur = () => {
      finishGesture(false);
    };

    activeGestureCleanupRef.current = () => finishGesture(false, true);

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", onBlur);
    captureTarget?.addEventListener("lostpointercapture", onLostCapture);
  };

  const startResize = (handle: ResizeHandle, e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    onSelect();

    activeGestureCleanupRef.current?.();

    const activePointerId = e.pointerId;
    const captureTarget = e.currentTarget as HTMLElement | null;
    try {
      captureTarget?.setPointerCapture?.(activePointerId);
    } catch {
      // Ignore synthetic/unsupported pointer capture
    }

    const startX = e.clientX;
    const startY = e.clientY;
    const origX = group.x;
    const origY = group.y;
    const origW = group.width;
    const origH = group.height;
    const clampMinW = Math.max(260, minWidth);
    const clampMinH = Math.max(180, minHeight);
    let latest = { x: origX, y: origY, width: origW, height: origH };
    let finished = false;

    onInteractionChange(true);

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      const dx = (ev.clientX - startX) / zoom;
      const dy = (ev.clientY - startY) / zoom;
      let nextW = origW;
      let nextH = origH;
      if (handle.includes("e")) nextW = origW + dx;
      if (handle.includes("w")) nextW = origW - dx;
      if (handle.includes("s")) nextH = origH + dy;
      if (handle.includes("n")) nextH = origH - dy;

      nextW = Math.max(clampMinW, nextW);
      nextH = Math.max(clampMinH, nextH);

      const nextX = handle.includes("w") ? origX + (origW - nextW) : origX;
      const nextY = handle.includes("n") ? origY + (origH - nextH) : origY;
      latest = {
        x: Math.round(nextX),
        y: Math.round(nextY),
        width: Math.round(nextW),
        height: Math.round(nextH),
      };
      onLocalPatch(latest);
    };

    const finishGesture = (commit: boolean, isUnmount = false) => {
      if (finished) return;
      finished = true;
      activeGestureCleanupRef.current = null;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", onBlur);
      captureTarget?.removeEventListener("lostpointercapture", onLostCapture);
      try {
        if (captureTarget?.hasPointerCapture?.(activePointerId)) {
          captureTarget.releasePointerCapture(activePointerId);
        }
      } catch {
        // Ignore
      }
      onInteractionChange(false);
      if (commit) {
        const finalLayout = computeGroupLayout(latest, members);
        const delta = finalLayout.anchorDelta;
        if (finalLayout.stackFactor === 0 && (delta.dx !== 0 || delta.dy !== 0)) {
          onPersistPatch({ ...latest, moveMembersDelta: delta });
        } else {
          onPersistPatch(latest);
        }
      } else if (!isUnmount) {
        onLocalPatch({ x: origX, y: origY, width: origW, height: origH });
      }
    };

    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      finishGesture(true);
    };

    const onCancel = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      finishGesture(false);
    };

    const onLostCapture = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      finishGesture(false);
    };

    const onBlur = () => {
      finishGesture(false);
    };

    activeGestureCleanupRef.current = () => finishGesture(false, true);

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", onBlur);
    captureTarget?.addEventListener("lostpointercapture", onLostCapture);
  };

  const imageCount = members.filter((m) => m.type === "image").length;
  const videoCount = members.filter((m) => m.type === "video").length;
  const previewCount = members.filter((m) => m.type === "web-preview").length;
  const noteCount = members.filter((m) => m.type === "note").length;
  const previewThumbnails = members
    .map((m) =>
      m.type === "image"
        ? { id: m.id, src: m.assetUrl, title: m.title, crop: normalizeImageCrop(m.crop) }
        : m.type === "video" && m.posterUrl
          ? { id: m.id, src: m.posterUrl, title: m.title, crop: null as ImageCrop | null }
          : null,
    )
    .filter((t): t is { id: string; src: string; title: string; crop: ImageCrop | null } => Boolean(t))
    .slice(0, 3);

  // Collapsed Compact Card View (unmounts all heavy child nodes & iframes!)
  if (group.collapsed) {
    return (
      <div
        data-group-id={group.id}
        data-group-collapsed="true"
        style={{
          left: group.x,
          top: group.y,
          width: 320,
          zIndex: 40 + group.zIndex,
        }}
        className={`canvas-node-contain absolute select-none transition-opacity ${
          isDimmed ? "opacity-35" : "opacity-100"
        }`}
      >
        <div
          onPointerDown={startDrag}
          className={`overflow-hidden rounded-2xl border bg-white shadow-lg shadow-slate-900/8 transition-shadow dark:bg-[#1e2025] dark:shadow-[0_12px_32px_rgba(0,0,0,0.48)] ${
            isFocused
              ? `${FOCUS_COLOR_THEMES[focusBadges[0]?.color ?? "amber"].borderClass} ${FOCUS_COLOR_THEMES[focusBadges[0]?.color ?? "amber"].ringClass} dark:border-[1.5px]`
              : selected
                ? `${theme.borderSelected} dark:border-[1.5px] dark:ring-0`
                : "border-slate-200/90 hover:border-slate-300 dark:border-transparent dark:hover:border-transparent"
          } ${tool === "hand" ? "cursor-grab" : "cursor-move"}`}
        >
          {/* Colored Top Accent */}
          <div className={`h-1.5 w-full ${theme.accentBar}`} />

          <div className="p-3.5">
            {/* Header Row */}
            <div className="flex items-start justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-xl ${theme.headerBg} shadow-xs`}>
                  <FolderOpen className="h-3.5 w-3.5" />
                </span>
                <div className="min-w-0">
                  {editingTitle ? (
                    <input
                      ref={titleInputRef}
                      autoFocus
                      value={titleDraft}
                      onChange={(e) => setTitleDraft(e.target.value)}
                      onFocus={(e) => e.currentTarget.select()}
                      onBlur={commitTitle}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") commitTitle();
                        if (e.key === "Escape") {
                          setTitleDraft(group.title);
                          setEditingTitle(false);
                        }
                      }}
                      onPointerDown={(e) => e.stopPropagation()}
                      className="w-full rounded border border-indigo-400 bg-white px-1.5 py-0.5 text-xs font-semibold text-slate-900 outline-none"
                    />
                  ) : (
                    <div className="group/gtitle flex items-center gap-1">
                      <span
                        onDoubleClick={(e) => {
                          e.stopPropagation();
                          startEditingTitle();
                        }}
                        title="Double-click to rename group"
                        className="truncate rounded px-1 -mx-1 text-sm font-semibold text-slate-900 hover:bg-slate-100 cursor-text"
                      >
                        {group.title}
                      </span>
                      <button
                        type="button"
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelect();
                          startEditingTitle();
                        }}
                        title="Rename group"
                        aria-label="Rename group"
                        className="shrink-0 rounded p-0.5 text-slate-400 opacity-70 hover:bg-slate-100 hover:text-indigo-600 hover:opacity-100 transition-colors cursor-pointer"
                      >
                        <Pencil className="h-3 w-3" />
                      </button>
                    </div>
                  )}
                  <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px] font-medium text-slate-500">
                    <span>
                      {members.length} {members.length === 1 ? "item" : "items"} collapsed
                    </span>
                    {openPinCount > 0 && (
                      <span className="rounded-full bg-indigo-100 px-1.5 py-0.2 font-semibold text-indigo-700">
                        {openPinCount} {openPinCount === 1 ? "pin" : "pins"}
                      </span>
                    )}
                    {activeAgentPresence && (
                      <span
                        title={activeAgentPresence.detail}
                        className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-1.5 py-0.2 font-semibold text-emerald-800"
                      >
                        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
                        <Bot className="h-2.5 w-2.5" />
                        <span className="max-w-16 truncate">{activeAgentPresence.agentName}</span>
                      </span>
                    )}
                    {isFocused && focusBadges.length > 0 ? (
                      focusBadges.slice(0, 2).map((badge) => (
                        <span
                          key={badge.id}
                          className={`inline-flex items-center gap-0.5 rounded-full border px-1.5 py-0.2 font-semibold ${FOCUS_COLOR_THEMES[badge.color].pill}`}
                        >
                          <Crosshair className="h-2.5 w-2.5" />
                          <span className="max-w-20 truncate">{badge.name}</span>
                          {badge.locked && <Lock className="h-2.5 w-2.5" />}
                        </span>
                      ))
                    ) : isFocused ? (
                      <span className="inline-flex items-center gap-0.5 rounded-full bg-amber-100 px-1.5 py-0.2 font-semibold text-amber-800">
                        <Crosshair className="h-2.5 w-2.5" />
                        Focused
                      </span>
                    ) : null}
                  </div>
                </div>
              </div>

              <div
                onPointerDown={(e) => e.stopPropagation()}
                className="flex shrink-0 items-center gap-1"
              >
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleFocus();
                  }}
                  title={isFocused ? "Remove group from Agent Focus" : "Highlight group for Agent Focus (F)"}
                  className={`rounded-lg p-1.5 transition-colors cursor-pointer ${
                    isFocused
                      ? "bg-amber-100 text-amber-700 dark:bg-[#352e22] dark:text-amber-300"
                      : "bg-slate-100 text-slate-500 hover:bg-amber-50 hover:text-amber-700 dark:bg-[#292c34] dark:text-[#9ea4b2] dark:hover:bg-[#333640] dark:hover:text-amber-300"
                  }`}
                >
                  <Crosshair className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleCollapse();
                  }}
                  title="Expand group"
                  className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1.5 text-[11px] font-semibold text-white shadow-xs hover:bg-indigo-700 transition-colors cursor-pointer dark:bg-[#363a45] dark:text-[#f5f6f8] dark:shadow-none dark:hover:bg-[#434856]"
                >
                  <ChevronDown className="h-3.5 w-3.5" />
                  <span>Expand</span>
                </button>
              </div>
            </div>

            {/* Member Summary Pills & Mini Thumbnails */}
            {members.length > 0 && (
              <div className="mt-3 flex items-center justify-between gap-2 rounded-xl bg-slate-50 px-2.5 py-2 dark:bg-[#262830]">
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-medium text-slate-600 dark:text-[#d5d9e2]">
                  {previewCount > 0 && (
                    <span className="inline-flex items-center gap-1 rounded-md bg-white px-1.5 py-0.5 ring-1 ring-slate-200/80 dark:bg-[#1e2025] dark:ring-0">
                      <Globe className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                      {previewCount}
                    </span>
                  )}
                  {imageCount > 0 && (
                    <span className="inline-flex items-center gap-1 rounded-md bg-white px-1.5 py-0.5 ring-1 ring-slate-200/80 dark:bg-[#1e2025] dark:ring-0">
                      <ImageIcon className="h-3 w-3 text-indigo-600 dark:text-[#a8aebc]" />
                      {imageCount}
                    </span>
                  )}
                  {videoCount > 0 && (
                    <span className="inline-flex items-center gap-1 rounded-md bg-white px-1.5 py-0.5 ring-1 ring-slate-200/80 dark:bg-[#1e2025] dark:ring-0">
                      <Film className="h-3 w-3 text-rose-600 dark:text-rose-400" />
                      {videoCount}
                    </span>
                  )}
                  {noteCount > 0 && (
                    <span className="inline-flex items-center gap-1 rounded-md bg-white px-1.5 py-0.5 ring-1 ring-slate-200/80 dark:bg-[#1e2025] dark:ring-0">
                      <StickyNote className="h-3 w-3 text-amber-500 dark:text-amber-400" />
                      {noteCount}
                    </span>
                  )}
                </div>

                {previewThumbnails.length > 0 && (
                  <div className="flex -space-x-1.5">
                    {previewThumbnails.map((thumb) => (
                      <div
                        key={thumb.id}
                        className="relative h-6 w-6 overflow-hidden rounded-md bg-slate-100 ring-2 ring-white dark:bg-[#1c1d21] dark:ring-[#262830]"
                      >
                        <ResolvedThumbImg src={thumb.src} alt={thumb.title} crop={thumb.crop} />
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Shared Group Context Snippet */}
            <div
              onPointerDown={(e) => e.stopPropagation()}
              className="mt-2.5 flex items-start justify-between gap-2 rounded-xl border border-slate-200/80 bg-slate-50/70 px-2.5 py-2 dark:border-transparent dark:bg-[#262830]"
            >
              <button
                type="button"
                onClick={onOpenContextModal}
                className="min-w-0 flex-1 text-left text-[11px] leading-relaxed text-slate-600 hover:text-slate-900 cursor-pointer"
              >
                <span className="font-semibold text-slate-400">Group Context: </span>
                {group.description.trim() ? (
                  <span className="line-clamp-2">{group.description}</span>
                ) : (
                  <span className="italic text-slate-400">Add shared instructions for the agent…</span>
                )}
              </button>
              <button
                type="button"
                onClick={onOpenContextModal}
                title="Edit shared group context"
                className="shrink-0 rounded-md p-1 text-slate-400 hover:bg-white hover:text-indigo-600 cursor-pointer"
              >
                <Maximize2 className="h-3 w-3" />
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // Expanded Bounding Box View
  return (
    <div
      data-group-id={group.id}
      data-group-collapsed="false"
      style={{
        left: group.x,
        top: group.y,
        width: group.width,
        height: group.height,
        zIndex: group.zIndex,
      }}
      onPointerDown={startDrag}
      className={`canvas-node-contain group/groupbox absolute rounded-3xl border-2 transition-shadow select-none dark:border-[1.5px] ${
        theme.fill
      } ${
        isDropTarget
          ? "border-indigo-500 border-dashed bg-indigo-500/10 ring-4 ring-indigo-400/25 dark:ring-0"
          : isDetachSource
            ? "border-amber-400 border-dashed bg-amber-500/[0.06] ring-2 ring-amber-400/25 dark:ring-0"
            : isFocused
              ? "border-amber-500 focus-spotlight-ring dark:border-amber-400/85"
              : selected
                ? `${theme.borderSelected} dark:ring-0`
                : `${theme.border} border-dashed hover:border-solid dark:border-transparent dark:hover:border-transparent`
      } ${isDimmed ? "opacity-35" : "opacity-100"} ${
        tool === "hand" ? "cursor-grab" : "cursor-move"
      }`}
    >
      {/* Floating Group Header Bar */}
      <div
        onPointerDown={startDrag}
        className="absolute -top-10 left-0 right-0 flex items-center justify-between gap-2 px-1"
      >
        <div className="flex min-w-0 items-center gap-1.5 rounded-xl border border-slate-200/90 bg-white/95 px-2.5 py-1 shadow-xs dark:border-transparent dark:bg-[#1e2025]/96 dark:shadow-[0_4px_14px_rgba(0,0,0,0.38)]">
          <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${theme.dot}`} />
          {editingTitle ? (
            <input
              ref={titleInputRef}
              autoFocus
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              onFocus={(e) => e.currentTarget.select()}
              onBlur={commitTitle}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitTitle();
                if (e.key === "Escape") {
                  setTitleDraft(group.title);
                  setEditingTitle(false);
                }
              }}
              onPointerDown={(e) => e.stopPropagation()}
              className="w-40 rounded border border-indigo-400 bg-white px-1.5 py-0.5 text-xs font-semibold text-slate-900 outline-none"
            />
          ) : (
            <div className="flex min-w-0 items-center gap-1">
              <span
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  startEditingTitle();
                }}
                title="Double-click to rename group"
                className={`max-w-52 truncate rounded px-1 -mx-1 text-xs font-semibold hover:bg-slate-100/90 cursor-text ${theme.headerText}`}
              >
                {group.title}
              </span>
              <button
                type="button"
                data-group-rename-btn={group.id}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelect();
                  startEditingTitle();
                }}
                title="Rename group"
                aria-label="Rename group"
                className={`shrink-0 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-indigo-600 transition-opacity cursor-pointer ${
                  selected ? "opacity-100" : "opacity-60 group-hover/groupbox:opacity-100"
                }`}
              >
                <Pencil className="h-3 w-3" />
              </button>
            </div>
          )}
          <span className="shrink-0 whitespace-nowrap rounded-full bg-slate-100 px-1.5 py-0.2 text-[10px] font-semibold text-slate-500">
            {members.length} {members.length === 1 ? "item" : "items"}
          </span>
          {isStacked && (
            <button
              type="button"
              data-group-stacked-badge={group.id}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                onFitToMembers();
              }}
              title="Cards are stacked to fit — click to expand group back to full spacing"
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-violet-100 px-1.5 py-0.2 text-[10px] font-semibold text-violet-700 hover:bg-violet-200/80 transition-colors cursor-pointer"
            >
              <Layers className="h-2.5 w-2.5" />
              <span>Stacked</span>
            </button>
          )}
          {openPinCount > 0 && (
            <span className="shrink-0 whitespace-nowrap rounded-full bg-indigo-100 px-1.5 py-0.2 text-[10px] font-semibold text-indigo-700">
              {openPinCount} {openPinCount === 1 ? "pin" : "pins"}
            </span>
          )}
          {activeAgentPresence && (
            <span
              title={activeAgentPresence.detail}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-emerald-100 px-1.5 py-0.2 text-[10px] font-semibold text-emerald-800"
            >
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
              <Bot className="h-2.5 w-2.5" />
              <span className="max-w-20 truncate">{activeAgentPresence.agentName}</span>
            </span>
          )}
          {isFocused && focusBadges.length > 0 ? (
            focusBadges.slice(0, 2).map((badge) => (
              <span
                key={badge.id}
                title={`Focus session: ${badge.name} (${badge.restrictionMode}${badge.locked ? ", exclusively write-locked" : ""})`}
                className={`inline-flex items-center gap-0.5 rounded-full border px-1.5 py-0.2 text-[10px] font-semibold ${FOCUS_COLOR_THEMES[badge.color].pill}`}
              >
                <Crosshair className="h-2.5 w-2.5" />
                <span className="max-w-24 truncate">{badge.name}</span>
                {badge.locked && <Lock className="h-2.5 w-2.5" />}
              </span>
            ))
          ) : isFocused ? (
            <span className="inline-flex items-center gap-0.5 rounded-full bg-amber-100 px-1.5 py-0.2 text-[10px] font-semibold text-amber-800">
              <Crosshair className="h-2.5 w-2.5" />
              Focused
            </span>
          ) : null}
        </div>

        {/* Group Actions */}
        <div
          onPointerDown={(e) => e.stopPropagation()}
          className="flex shrink-0 items-center gap-1 rounded-xl border border-slate-200/90 bg-white/95 p-1 shadow-xs dark:border-transparent dark:bg-[#1e2025]/96 dark:shadow-[0_4px_14px_rgba(0,0,0,0.38)]"
        >
          {/* Color Swatches when selected */}
          {selected && (
            <div className="mr-1 flex items-center gap-1 px-1">
              {COLOR_ORDER.map((color) => (
                <button
                  key={color}
                  type="button"
                  onClick={() => {
                    onLocalPatch({ color });
                    onPersistPatch({ color });
                  }}
                  title={`Group color: ${color}`}
                  className={`h-2.5 w-2.5 rounded-full ${GROUP_THEMES[color].dot} cursor-pointer ${
                    group.color === color ? "ring-2 ring-slate-700 ring-offset-1" : ""
                  }`}
                />
              ))}
            </div>
          )}

          <button
            type="button"
            onClick={onToggleFocus}
            title={
              (isActiveSessionFocused ?? isFocused)
                ? `Remove group from "${activeFocusSessionName}"`
                : `Add group to "${activeFocusSessionName}" (F)`
            }
            className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-semibold transition-colors cursor-pointer ${
              (isActiveSessionFocused ?? isFocused)
                ? FOCUS_COLOR_THEMES[focusBadges[0]?.color ?? "amber"].activeButton
                : "text-slate-600 hover:bg-amber-50 hover:text-amber-700"
            }`}
          >
            <Crosshair className="h-3 w-3" />
            <span className="hidden sm:inline">
              {(isActiveSessionFocused ?? isFocused) ? "Focused" : "Focus"}
            </span>
          </button>

          <button
            type="button"
            onClick={onToggleCollapse}
            title="Collapse group (also unmounts heavy previews inside)"
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-100 hover:text-slate-900 transition-colors cursor-pointer"
          >
            <ChevronUp className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Collapse</span>
          </button>

          <button
            type="button"
            onClick={onUngroup}
            title="Ungroup items (keeps all items inside)"
            className="rounded-lg p-1 text-slate-400 hover:bg-rose-50 hover:text-rose-600 transition-colors cursor-pointer"
          >
            <Ungroup className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Drop Target / Detach Hint */}
      {isDropTarget && (
        <div className="pointer-events-none absolute inset-x-0 top-3 flex justify-center">
          <span className="rounded-full bg-indigo-600 px-3 py-1 text-[11px] font-semibold text-white shadow-md">
            Drop to add into &ldquo;{group.title}&rdquo;
          </span>
        </div>
      )}
      {isDetachSource && !isDropTarget && (
        <div className="pointer-events-none absolute inset-x-0 top-3 flex justify-center">
          <span className="rounded-full bg-amber-500 px-3 py-1 text-[11px] font-semibold text-white shadow-md">
            Release to remove from &ldquo;{group.title}&rdquo;
          </span>
        </div>
      )}

      {/* Empty Group Hint */}
      {members.length === 0 && !isDropTarget && (
        <div className="pointer-events-none flex h-full w-full flex-col items-center justify-center px-6 text-center">
          <Code2 className="h-5 w-5 text-slate-400/70" />
          <p className="mt-1.5 text-xs font-medium text-slate-500">
            Drag items into this group or select items and press ⌘G
          </p>
        </div>
      )}

      {/* Shared Group Context Bar (bottom edge of bounding box) */}
      <div
        onPointerDown={(e) => e.stopPropagation()}
        className="absolute bottom-2.5 left-3 right-3 rounded-xl border border-slate-200/90 bg-white/92 px-2.5 py-1.5 shadow-xs dark:border-transparent dark:bg-[#1e2025]/96 dark:shadow-[0_4px_14px_rgba(0,0,0,0.38)]"
      >
        <div className="flex items-start gap-2">
          <span className="mt-0.5 shrink-0 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
            Group Context
          </span>
          {contextExpanded ? (
            <textarea
              rows={3}
              value={descDraft}
              onChange={(e) => setDescDraft(e.target.value)}
              onBlur={commitDescription}
              onFocus={onSelect}
              placeholder="Shared context for the agent covering all items in this group…"
              className="min-w-0 flex-1 resize-y rounded-lg border border-slate-200 bg-slate-50/70 px-2 py-1 text-xs leading-relaxed text-slate-700 placeholder:text-slate-400 focus:border-indigo-400 focus:bg-white focus:outline-none"
            />
          ) : (
            <input
              value={descDraft}
              onChange={(e) => setDescDraft(e.target.value)}
              onBlur={commitDescription}
              onFocus={onSelect}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.currentTarget.blur();
                }
              }}
              placeholder="Attach shared context so the agent interprets everything in this box together…"
              className="min-w-0 flex-1 bg-transparent text-xs text-slate-700 placeholder:text-slate-400 focus:outline-none"
            />
          )}
          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              onClick={() => setContextExpanded((v) => !v)}
              title={contextExpanded ? "Collapse group context" : "Expand group context"}
              className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
            >
              {contextExpanded ? (
                <ChevronUp className="h-3 w-3" />
              ) : (
                <ChevronDown className="h-3 w-3" />
              )}
            </button>
            <button
              type="button"
              onClick={onOpenContextModal}
              title="Open spacious Group Context editor"
              className="rounded-md p-1 text-slate-400 hover:bg-indigo-50 hover:text-indigo-600 cursor-pointer"
            >
              <Maximize2 className="h-3 w-3" />
            </button>
          </div>
        </div>
      </div>

      {/* Resize Handles when selected */}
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
                onPointerDown={(e) => startResize(corner, e)}
                className={`absolute z-20 h-3 w-3 rounded-full border-2 border-indigo-600 bg-white shadow-sm dark:border-[#93a0ff] dark:bg-[#1c1d21] ${posClass}`}
              />
            );
          })}
          <div
            onPointerDown={(e) => startResize("e", e)}
            className="absolute -right-1.5 top-1/2 z-20 h-10 w-2.5 -translate-y-1/2 rounded-full border border-indigo-500 bg-white shadow-xs cursor-ew-resize dark:border-[#93a0ff] dark:bg-[#1c1d21]"
          />
          <div
            onPointerDown={(e) => startResize("w", e)}
            className="absolute -left-1.5 top-1/2 z-20 h-10 w-2.5 -translate-y-1/2 rounded-full border border-indigo-500 bg-white shadow-xs cursor-ew-resize dark:border-[#93a0ff] dark:bg-[#1c1d21]"
          />
          <div
            onPointerDown={(e) => startResize("s", e)}
            className="absolute -bottom-1.5 left-1/2 z-20 h-2.5 w-10 -translate-x-1/2 rounded-full border border-indigo-500 bg-white shadow-xs cursor-ns-resize dark:border-[#93a0ff] dark:bg-[#1c1d21]"
          />
          <div
            onPointerDown={(e) => startResize("n", e)}
            className="absolute -top-1.5 left-1/2 z-20 h-2.5 w-10 -translate-x-1/2 rounded-full border border-indigo-500 bg-white shadow-xs cursor-ns-resize dark:border-[#93a0ff] dark:bg-[#1c1d21]"
          />
        </>
      )}
    </div>
  );
});
