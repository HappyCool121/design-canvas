import { memo, useEffect, useRef, useState } from "react";
import {
  Bot,
  ChevronDown,
  ChevronUp,
  Code2,
  Crop,
  Crosshair,
  ExternalLink,
  Film,
  Globe,
  Image as ImageIcon,
  Lock,
  Maximize2,
  MessageSquarePlus,
  Monitor,
  MousePointerClick,
  Play,
  RefreshCw,
  Smartphone,
  Snowflake,
  StickyNote,
  Tablet,
  Trash2,
  Unlock,
  Zap,
} from "lucide-react";
import {
  VIEWPORT_PRESET_SIZES,
  type CanvasNode,
  type CommentThread,
  type ImageCrop,
  type NoteColor,
  type ViewportPreset,
} from "../../shared/types";
import {
  computeCroppedNodeFrame,
  getCroppedPixelRect,
  normalizeImageCrop,
} from "../../shared/crop";
import { FOCUS_COLOR_THEMES, type FocusBadgeInfo } from "../canvas/focusColors";
import { formatMediaTime } from "../canvas/media";
import { openExternalOrSave, useResolvedAssetUrl } from "../api/assetCache";
import type { AgentPresenceEntry, CanvasTool } from "../store/useCanvasStore";
import { CommentPin } from "./CommentPin";
import { ImageCropOverlay } from "./ImageCropOverlay";
import { VideoTransportBar } from "./VideoTransportBar";
import { hasTransparentPreviewBg, WebPreviewNodeBody } from "./WebPreviewNodeBody";

interface CanvasNodeCardProps {
  node: CanvasNode;
  threads: CommentThread[];
  zoom: number;
  tool: CanvasTool;
  selected: boolean;
  isFocused: boolean;
  focusBadges?: FocusBadgeInfo[];
  isActiveSessionFocused?: boolean;
  activeFocusSessionName?: string;
  isDimmed: boolean;
  showPins: boolean;
  activeThreadId: string | null;
  draftPoint: { nx: number; ny: number } | null;
  shouldMountLive: boolean;
  isNavigating: boolean;
  snapshotReason: "frozen" | "eco" | "lod" | "budget" | "offscreen" | null;
  videoSeekRequest?: { timestamp: number; nonce: number } | null;
  isCropping?: boolean;
  renderPosition?: { x: number; y: number };
  stackDepth?: { index: number; count: number; factor: number };
  zIndexOverride?: number;
  activeAgentPresence?: AgentPresenceEntry;
  onStartCrop?: () => void;
  onExitCrop?: () => void;
  onSelect: (additive: boolean) => void;
  onBringToFront: () => void;
  onLocalPatch: (patch: Partial<CanvasNode>) => void;
  onPersistPatch: (patch: Record<string, unknown>) => void;
  onDragMove?: (nodeId: string, nextX: number, nextY: number, dx: number, dy: number) => void;
  onDragEnd?: (nodeId: string, finalX: number, finalY: number, dx: number, dy: number) => void;
  onDragCancel?: (nodeId: string, origX: number, origY: number) => void;
  onDelete: () => void;
  onToggleFocus: () => void;
  onInteractiveChange?: (nodeId: string, active: boolean) => void;
  onHoverChange?: (nodeId: string, hovered: boolean) => void;
  onPinClick: (threadId: string) => void;
  onDropPin: (nx: number, ny: number, timestamp?: number) => void;
  onSwitchToComment: () => void;
  onSwitchToSelect: () => void;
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

export const CanvasNodeCard = memo(function CanvasNodeCard({
  node,
  threads,
  zoom,
  tool,
  selected,
  isFocused,
  focusBadges = [],
  isActiveSessionFocused,
  activeFocusSessionName = "Default",
  isDimmed,
  showPins,
  activeThreadId,
  draftPoint,
  shouldMountLive,
  isNavigating,
  snapshotReason,
  videoSeekRequest,
  isCropping = false,
  renderPosition,
  stackDepth,
  zIndexOverride,
  activeAgentPresence,
  onStartCrop,
  onExitCrop,
  onSelect,
  onBringToFront,
  onLocalPatch,
  onPersistPatch,
  onDragMove,
  onDragEnd,
  onDragCancel,
  onDelete,
  onToggleFocus,
  onInteractiveChange,
  onHoverChange,
  onPinClick,
  onDropPin,
  onSwitchToComment,
  onSwitchToSelect,
  onOpenContextModal,
  onInteractionChange,
}: CanvasNodeCardProps) {
  const contentRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const activeGestureCleanupRef = useRef<(() => void) | null>(null);
  const [editingTitle, setEditingTitle] = useState(false);

  useEffect(() => {
    return () => {
      activeGestureCleanupRef.current?.();
    };
  }, []);
  const [titleDraft, setTitleDraft] = useState(node.title);
  const [descDraft, setDescDraft] = useState(node.description);
  const [noteDraft, setNoteDraft] = useState(node.type === "note" ? node.content : "");
  const [interactive, setInteractive] = useState(false);
  const [contextExpanded, setContextExpanded] = useState(false);
  const [snapshotNonce, setSnapshotNonce] = useState(0);
  const [videoPlaying, setVideoPlaying] = useState(false);
  const [videoCurrentTime, setVideoCurrentTime] = useState(0);
  const [videoDuration, setVideoDuration] = useState(node.type === "video" ? node.duration : 0);

  const resolvedMediaUrl = useResolvedAssetUrl(
    node.type === "image" || node.type === "video" ? node.assetUrl : null,
  );
  const resolvedPosterUrl = useResolvedAssetUrl(
    node.type === "video" ? node.posterUrl ?? null : null,
  );

  useEffect(() => {
    if (node.type === "video" && node.duration > 0 && videoDuration === 0) {
      setVideoDuration(node.duration);
    }
  }, [node, videoDuration]);

  useEffect(() => {
    if (node.type !== "video" || !videoSeekRequest || !videoRef.current) return;
    const vid = videoRef.current;
    vid.pause();
    const targetTime = Math.max(0, videoSeekRequest.timestamp);
    try {
      vid.currentTime = targetTime;
      setVideoCurrentTime(targetTime);
    } catch {
      // Ignore seek error before metadata loads
    }
  }, [node.type, videoSeekRequest]);

  const toggleVideoPlay = () => {
    const vid = videoRef.current;
    if (!vid) return;
    if (vid.paused) {
      void vid.play().catch(() => {});
    } else {
      vid.pause();
    }
  };

  const seekVideo = (nextTime: number) => {
    const vid = videoRef.current;
    if (!vid) return;
    const clamped = Math.max(0, nextTime);
    vid.currentTime = clamped;
    setVideoCurrentTime(clamped);
  };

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

  // Automatically leave interactive browsing mode when switching to Comment or Hand tools or deselecting
  useEffect(() => {
    if (tool === "comment" || tool === "hand" || !selected) {
      setInteractive(false);
    }
  }, [tool, selected]);

  const effectiveInteractive = node.type === "web-preview" && interactive && tool === "select";

  useEffect(() => {
    if (node.type === "web-preview") {
      onInteractiveChange?.(node.id, effectiveInteractive);
    }
  }, [node.id, node.type, effectiveInteractive, onInteractiveChange]);

  const isAspectLocked =
    node.type === "web-preview"
      ? Boolean(node.aspectLocked)
      : node.type === "image" || node.type === "video";

  const displayX = renderPosition?.x ?? node.x;
  const displayY = renderPosition?.y ?? node.y;
  const isStackedMember = Boolean(stackDepth && stackDepth.factor > 0.04);

  const startDrag = (e: React.PointerEvent) => {
    if (e.button !== 0 || tool === "hand" || tool === "comment") return;
    e.stopPropagation();
    const additive = e.shiftKey || e.metaKey || e.ctrlKey;
    if (additive || !selected) {
      onSelect(additive);
    }
    onBringToFront();
    if (additive) return;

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
    const origX = displayX;
    const origY = displayY;
    let moved = false;
    let latestX = origX;
    let latestY = origY;
    let totalDx = 0;
    let totalDy = 0;
    let finished = false;

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      const dx = (ev.clientX - startX) / zoom;
      const dy = (ev.clientY - startY) / zoom;
      if (!moved && Math.hypot(dx, dy) < 3) return;
      if (!moved) {
        moved = true;
        onInteractionChange(true);
      }
      totalDx = Math.round(dx);
      totalDy = Math.round(dy);
      latestX = Math.round(origX + dx);
      latestY = Math.round(origY + dy);
      if (onDragMove) {
        onDragMove(node.id, latestX, latestY, totalDx, totalDy);
      } else {
        onLocalPatch({ x: latestX, y: latestY });
      }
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
          if (onDragEnd) {
            onDragEnd(node.id, latestX, latestY, totalDx, totalDy);
          } else {
            onPersistPatch({ x: latestX, y: latestY, bringToFront: true });
          }
        } else if (onDragCancel) {
          onDragCancel(node.id, origX, origY);
        } else if (!isUnmount) {
          onLocalPatch({ x: origX, y: origY });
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
    onSelect(false);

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
    const origX = node.x;
    const origY = node.y;
    const origW = node.width;
    const origH = node.height;
    const origWebPreviewPatch: Partial<CanvasNode> =
      node.type === "web-preview"
        ? {
            viewportWidth: node.viewportWidth,
            viewportHeight: node.viewportHeight,
            viewportPreset: node.viewportPreset,
          }
        : {};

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

    const imageCropRect =
      node.type === "image"
        ? getCroppedPixelRect(node.naturalWidth, node.naturalHeight, node.crop)
        : null;
    const aspect =
      node.type === "image" && imageCropRect && imageCropRect.height > 0
        ? imageCropRect.width / imageCropRect.height
        : node.type === "video" && node.naturalHeight > 0
          ? node.naturalWidth / node.naturalHeight
          : node.type === "web-preview" && origVpH > 0
            ? origVpW / origVpH
            : origW / Math.max(1, origH);

    let latest: Record<string, unknown> = { x: origX, y: origY, width: origW, height: origH };
    let finished = false;
    onInteractionChange(true);

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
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
        node.type === "image" || node.type === "video"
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
        onPersistPatch(latest);
      } else if (!isUnmount) {
        onLocalPatch({
          x: origX,
          y: origY,
          width: origW,
          height: origH,
          ...origWebPreviewPatch,
        });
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

  const handleContentClick = (e: React.MouseEvent) => {
    if (tool !== "comment") return;
    e.stopPropagation();
    const rect = contentRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    let timestamp: number | undefined;
    if (node.type === "video" && videoRef.current) {
      videoRef.current.pause();
      if (Number.isFinite(videoRef.current.currentTime)) {
        timestamp = Number(videoRef.current.currentTime.toFixed(2));
      }
    }
    onDropPin(Number(nx.toFixed(4)), Number(ny.toFixed(4)), timestamp);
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

  const toggleFrozenRenderMode = () => {
    if (node.type !== "web-preview") return;
    const nextMode = node.renderMode === "baked" ? "auto" : "baked";
    if (nextMode === "baked") {
      setInteractive(false);
    }
    onLocalPatch({ renderMode: nextMode });
    onPersistPatch({ renderMode: nextMode });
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

  const activeImageCrop = node.type === "image" ? normalizeImageCrop(node.crop) : null;
  const effectiveImagePixels =
    node.type === "image"
      ? getCroppedPixelRect(node.naturalWidth, node.naturalHeight, activeImageCrop)
      : null;
  const effectiveCropping = node.type === "image" && isCropping;

  const handleApplyCrop = (nextCrop: ImageCrop | null) => {
    if (node.type !== "image") return;
    const nextFrame = computeCroppedNodeFrame(node, nextCrop);
    onLocalPatch(nextFrame as Partial<CanvasNode>);
    onPersistPatch(nextFrame);
    onExitCrop?.();
  };

  const showEdgeHandles =
    selected && tool === "select" && !effectiveCropping && (node.type === "web-preview" || node.type === "note");
  const isNarrowPreview = node.type === "web-preview" && node.width < 460;
  const sourceLabel =
    node.type === "web-preview"
      ? node.source.kind === "url"
        ? (() => {
            try {
              const u = new URL(node.source.url);
              return u.host + (u.pathname !== "/" ? u.pathname : "");
            } catch {
              return node.source.url;
            }
          })()
        : "HTML"
      : "";

  return (
    <div
      data-node-id={node.id}
      data-focused={isFocused ? "true" : "false"}
      onMouseEnter={node.type === "web-preview" ? () => onHoverChange?.(node.id, true) : undefined}
      onMouseLeave={node.type === "web-preview" ? () => onHoverChange?.(node.id, false) : undefined}
      style={{
        left: displayX,
        top: displayY,
        width: node.width,
        zIndex: effectiveCropping ? 950 : (zIndexOverride ?? 20 + node.zIndex),
      }}
      data-stacked-member={isStackedMember ? "true" : undefined}
      className={`${effectiveCropping ? "" : "canvas-node-contain "}group/node absolute select-none transition-opacity ${
        isDimmed ? "opacity-35" : "opacity-100"
      } ${isStackedMember ? "drop-shadow-[0_10px_22px_rgba(15,23,42,0.14)]" : ""}`}
    >
      {/* Floating Node Header */}
      <div
        onPointerDown={startDrag}
        className={`mb-1.5 flex items-center justify-between gap-2 rounded-lg px-1 py-0.5 text-xs ${
          tool === "hand" ? "cursor-grab" : "cursor-move"
        }`}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-white/90 text-slate-500 shadow-xs ring-1 ring-slate-200/80 dark:bg-[#262830] dark:text-[#b4bac6] dark:ring-0 dark:shadow-none">
            {node.type === "image" ? (
              <ImageIcon className="h-3 w-3" />
            ) : node.type === "video" ? (
              <Film className="h-3 w-3 text-rose-600" />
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

          {openThreadCount > 0 && (
            <span className="inline-flex shrink-0 items-center rounded-full bg-indigo-100 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700">
              {openThreadCount} {openThreadCount === 1 ? "pin" : "pins"}
            </span>
          )}

          {activeAgentPresence && (
            <span
              title={activeAgentPresence.detail}
              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-100 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-800"
            >
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
              <Bot className="h-2.5 w-2.5" />
              <span className="max-w-20 truncate">{activeAgentPresence.agentName}</span>
            </span>
          )}

          {isFocused && focusBadges.length > 0 ? (
            <span className="inline-flex shrink-0 items-center gap-1">
              {focusBadges.slice(0, 2).map((badge) => (
                <span
                  key={badge.id}
                  title={`Focus session: ${badge.name} (${badge.restrictionMode}${badge.locked ? ", exclusively write-locked" : ""})`}
                  className={`inline-flex shrink-0 items-center gap-0.5 rounded-full border px-1.5 py-0.5 text-[10px] font-semibold ${FOCUS_COLOR_THEMES[badge.color].pill}`}
                >
                  <Crosshair className="h-2.5 w-2.5" />
                  <span className="max-w-20 truncate">{badge.name}</span>
                  {badge.locked && <Lock className="h-2.5 w-2.5" />}
                </span>
              ))}
              {focusBadges.length > 2 && (
                <span className="rounded-full bg-slate-200 px-1.5 py-0.5 text-[9px] font-bold text-slate-700">
                  +{focusBadges.length - 2}
                </span>
              )}
            </span>
          ) : isFocused ? (
            <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
              <Crosshair className="h-2.5 w-2.5" />
              Focused
            </span>
          ) : null}
        </div>

        <div
          className={`flex shrink-0 items-center gap-1 transition-opacity ${
            selected || isFocused ? "opacity-100" : "opacity-0 group-hover/node:opacity-100"
          }`}
        >
          {node.type === "note" && (
            <div className="mr-1 flex items-center gap-1 rounded-full bg-white/90 px-1.5 py-1 ring-1 ring-slate-200/80 dark:bg-[#23252b] dark:ring-0">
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
                    node.color === swatch.color ? "ring-2 ring-slate-700 ring-offset-1 dark:ring-[#eceef2] dark:ring-offset-[#23252b]" : ""
                  }`}
                />
              ))}
            </div>
          )}

          {node.type === "image" && (
            <button
              type="button"
              data-node-crop-btn={node.id}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                if (effectiveCropping) {
                  onExitCrop?.();
                } else {
                  onSelect(false);
                  onSwitchToSelect();
                  onStartCrop?.();
                }
              }}
              title={
                effectiveCropping
                  ? "Exit crop mode (Esc)"
                  : activeImageCrop
                    ? "Adjust crop (or double-click image)"
                    : "Crop image (or double-click image)"
              }
              className={`rounded-md p-1 shadow-xs ring-1 transition-colors cursor-pointer ${
                effectiveCropping
                  ? "bg-indigo-600 text-white ring-indigo-600 dark:bg-[#3d424f] dark:text-[#f5f6f8] dark:ring-0"
                  : activeImageCrop
                    ? "bg-indigo-50 text-indigo-700 ring-indigo-200 hover:bg-indigo-100 dark:bg-[#31343e] dark:text-[#eceef2] dark:ring-0 dark:hover:bg-[#3c404d]"
                    : "bg-white/90 text-slate-500 ring-slate-200/80 hover:text-indigo-600 dark:bg-[#23252b] dark:text-[#a2a8b6] dark:ring-0 dark:hover:bg-[#2f323b] dark:hover:text-[#eceef2]"
              }`}
            >
              <Crop className="h-3.5 w-3.5" />
            </button>
          )}

          <button
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onToggleFocus();
            }}
            title={
              (isActiveSessionFocused ?? isFocused)
                ? `Remove from "${activeFocusSessionName}" focus session (F)`
                : `Add to "${activeFocusSessionName}" focus session (F)`
            }
            className={`rounded-md p-1 shadow-xs ring-1 transition-colors cursor-pointer ${
              (isActiveSessionFocused ?? isFocused)
                ? FOCUS_COLOR_THEMES[focusBadges[0]?.color ?? "amber"].activeButton
                : "bg-white/90 text-slate-500 ring-slate-200/80 hover:text-amber-600 dark:bg-[#23252b] dark:text-[#a2a8b6] dark:ring-0 dark:hover:bg-[#2f323b] dark:hover:text-amber-300"
            }`}
          >
            <Crosshair className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              setInteractive(false);
              onSelect(false);
              onSwitchToComment();
            }}
            title="Pin a comment on this item (C)"
            className="rounded-md bg-white/90 p-1 text-slate-500 shadow-xs ring-1 ring-slate-200/80 hover:text-indigo-600 cursor-pointer dark:bg-[#23252b] dark:text-[#a2a8b6] dark:ring-0 dark:hover:bg-[#2f323b] dark:hover:text-[#eceef2]"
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
            className="rounded-md bg-white/90 p-1 text-slate-500 shadow-xs ring-1 ring-slate-200/80 hover:text-rose-600 cursor-pointer dark:bg-[#23252b] dark:text-[#a2a8b6] dark:ring-0 dark:hover:bg-[#2f323b] dark:hover:text-rose-400"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Browser Chrome Strip for Website Preview Nodes (outside contentRef so 0..1 pins stay exact) */}
      {node.type === "web-preview" && (
        <div
          onPointerDown={startDrag}
          data-preview-chrome={isNarrowPreview ? "compact" : "wide"}
          className={`canvas-heavy-chrome mb-1.5 rounded-xl border border-slate-200/90 bg-white/95 shadow-xs backdrop-blur-xs dark:border-transparent dark:bg-[#1e2025]/96 dark:shadow-[0_4px_14px_rgba(0,0,0,0.35)] ${
            isNarrowPreview ? "flex flex-col gap-1.5 p-2" : "flex items-center justify-between gap-2 px-2 py-1.5"
          }`}
        >
          {/* Row 1 (or Left side on wide cards): Source + Viewport Info (+ Reload/Open on narrow cards) */}
          <div className="flex min-w-0 items-center justify-between gap-1.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <span
                title={node.source.kind === "url" ? node.source.url : "Inline HTML prototype"}
                className="max-w-[150px] truncate rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-600 dark:bg-[#292c34] dark:text-[#d5d9e2]"
              >
                {sourceLabel}
              </span>
              <span className="shrink-0 text-[10px] font-medium text-slate-400">
                {node.viewportWidth}×{node.viewportHeight} · {previewScalePct}%
              </span>
            </div>

            {isNarrowPreview && (
              <div
                onPointerDown={(e) => e.stopPropagation()}
                className="flex shrink-0 items-center gap-0.5"
              >
                <button
                  type="button"
                  onClick={() => {
                    setSnapshotNonce((n) => n + 1);
                    onPersistPatch({ bumpRevision: true });
                  }}
                  title="Reload preview & re-bake snapshot"
                  className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
                >
                  <RefreshCw className="h-3 w-3" />
                </button>
                {previewOpenHref && (
                  <button
                    type="button"
                    onClick={() => void openExternalOrSave(previewOpenHref, `${node.title}.html`)}
                    title="Open preview in browser"
                    className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
                  >
                    <ExternalLink className="h-3 w-3" />
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Row 2 (or Right side on wide cards): Controls Strip with safe horizontal scroll */}
          <div
            onPointerDown={(e) => e.stopPropagation()}
            onWheel={(e) => {
              if (isNarrowPreview && e.currentTarget.scrollWidth > e.currentTarget.clientWidth) {
                e.stopPropagation();
              }
            }}
            className={`no-scrollbar flex items-center gap-1 overflow-x-auto ${
              isNarrowPreview ? "justify-between border-t border-slate-100 pt-1.5" : "shrink-0"
            }`}
          >
            {/* Quick Device Presets */}
            <div className="flex shrink-0 items-center rounded-lg bg-slate-100 p-0.5 dark:bg-[#15161a]">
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
                        ? "bg-white text-indigo-600 shadow-2xs dark:bg-[#30333c] dark:text-[#f0f2f5] dark:shadow-none"
                        : "text-slate-400 hover:text-slate-700 dark:text-[#7e8390] dark:hover:text-[#eceef2]"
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
                    ? "bg-white text-indigo-600 shadow-2xs dark:bg-[#30333c] dark:text-[#f0f2f5] dark:shadow-none"
                    : "text-slate-400 hover:text-slate-700 dark:text-[#7e8390] dark:hover:text-[#eceef2]"
                }`}
              >
                1:1
              </button>
            </div>

            <div className="flex shrink-0 items-center gap-1">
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
                    ? "bg-indigo-100 text-indigo-700 dark:bg-[#31343e] dark:text-[#eceef2]"
                    : "bg-slate-100 text-slate-500 hover:bg-slate-200/80 hover:text-slate-800 dark:bg-[#262830] dark:text-[#8c919e] dark:hover:bg-[#31343e]"
                }`}
              >
                {isAspectLocked ? <Lock className="h-3 w-3" /> : <Unlock className="h-3 w-3" />}
              </button>

              {/* Freeze / Live Baking Toggle */}
              <button
                type="button"
                onClick={toggleFrozenRenderMode}
                data-render-mode={node.renderMode ?? "auto"}
                title={
                  node.renderMode === "baked"
                    ? "Frozen as static PNG snapshot (0% GPU) — click to resume dynamic Live rendering"
                    : shouldMountLive
                      ? "Running Live — click to freeze as baked PNG snapshot to save GPU"
                      : "Auto-Baked snapshot — click to toggle explicit Freeze"
                }
                className={`rounded-lg p-1 transition-colors cursor-pointer ${
                  node.renderMode === "baked"
                    ? "bg-sky-100 text-sky-700 dark:bg-[#22303c] dark:text-sky-300"
                    : shouldMountLive
                      ? "bg-emerald-50 text-emerald-700 hover:bg-emerald-100 dark:bg-[#1f312b] dark:text-emerald-300 dark:hover:bg-[#263d35]"
                      : "bg-slate-100 text-slate-500 hover:bg-slate-200/80 dark:bg-[#262830] dark:text-[#8c919e] dark:hover:bg-[#31343e]"
                }`}
              >
                {node.renderMode === "baked" ? (
                  <Snowflake className="h-3 w-3" />
                ) : (
                  <Zap className="h-3 w-3" />
                )}
              </button>

              {/* Interact Mode Toggle */}
              <button
                type="button"
                onClick={() => {
                  const next = !effectiveInteractive;
                  onSelect(false);
                  if (next) {
                    onSwitchToSelect();
                    if (node.renderMode === "baked") {
                      onLocalPatch({ renderMode: "auto" });
                      onPersistPatch({ renderMode: "auto" });
                    }
                  }
                  setInteractive(next);
                }}
                title={
                  effectiveInteractive
                    ? "Interacting inside live preview — click (or click outside) to exit"
                    : "Click to interact inside this preview (or double-click the preview)"
                }
                className={`inline-flex shrink-0 items-center gap-1 rounded-lg py-1 text-[11px] font-semibold transition-colors cursor-pointer ${
                  node.width >= 310 ? "px-2" : "px-1.5"
                } ${
                  effectiveInteractive
                    ? "bg-emerald-600 text-white shadow-xs dark:bg-[#244035] dark:text-emerald-200 dark:shadow-none"
                    : "bg-slate-100 text-slate-700 hover:bg-emerald-50 hover:text-emerald-700 dark:bg-[#292c34] dark:text-[#dfe2e8] dark:hover:bg-[#343843]"
                }`}
              >
                <MousePointerClick className="h-3 w-3" />
                {node.width >= 310 && <span>{effectiveInteractive ? "Interacting" : "Interact"}</span>}
              </button>

              {!isNarrowPreview && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setSnapshotNonce((n) => n + 1);
                      onPersistPatch({ bumpRevision: true });
                    }}
                    title="Reload preview & re-bake snapshot"
                    className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
                  >
                    <RefreshCw className="h-3 w-3" />
                  </button>

                  {previewOpenHref && (
                    <button
                      type="button"
                      onClick={() => void openExternalOrSave(previewOpenHref, `${node.title}.html`)}
                      title="Open preview in browser"
                      className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
                    >
                      <ExternalLink className="h-3 w-3" />
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Main Content Frame (Exact width x height box for normalized 0..1 comment pins) */}
      <div
        ref={contentRef}
        data-node-content-id={node.id}
        data-interactive-preview={effectiveInteractive ? "true" : "false"}
        style={{ width: node.width, height: node.height }}
        onPointerDown={effectiveInteractive || effectiveCropping ? (e) => e.stopPropagation() : startDrag}
        onDoubleClick={
          node.type === "web-preview" && tool !== "comment"
            ? (e) => {
                e.stopPropagation();
                onSelect(false);
                onSwitchToSelect();
                if (node.renderMode === "baked") {
                  onLocalPatch({ renderMode: "auto" });
                  onPersistPatch({ renderMode: "auto" });
                }
                setInteractive(true);
              }
            : node.type === "image" && tool === "select" && !effectiveCropping
              ? (e) => {
                  e.stopPropagation();
                  onSelect(false);
                  onStartCrop?.();
                }
              : node.type === "video" && tool === "select"
                ? (e) => {
                    e.stopPropagation();
                    toggleVideoPlay();
                  }
                : undefined
        }
        onClick={handleContentClick}
        className={`relative rounded-xl border transition-shadow ${
          effectiveInteractive
            ? "border-emerald-500 ring-2 ring-emerald-500/30 shadow-xl shadow-emerald-950/10 dark:border-[1.5px] dark:border-emerald-400/85 dark:ring-0 dark:shadow-[0_12px_32px_rgba(0,0,0,0.48)]"
            : isFocused
              ? `${FOCUS_COLOR_THEMES[focusBadges[0]?.color ?? "amber"].borderClass} ${FOCUS_COLOR_THEMES[focusBadges[0]?.color ?? "amber"].ringClass} dark:border-[1.5px]`
              : selected
                ? "border-indigo-500 ring-2 ring-indigo-500/25 shadow-xl shadow-indigo-950/8 dark:border-[1.5px] dark:border-indigo-400/90 dark:ring-0 dark:shadow-[0_12px_32px_rgba(0,0,0,0.5)]"
                : noteTheme
                  ? `${noteTheme.border} shadow-md shadow-slate-900/5 hover:border-slate-300 dark:border-transparent dark:hover:border-transparent dark:shadow-[0_10px_28px_rgba(0,0,0,0.4)]`
                  : "border-slate-200/90 shadow-lg shadow-slate-900/6 hover:border-slate-300 dark:border-transparent dark:hover:border-transparent dark:shadow-[0_10px_28px_rgba(0,0,0,0.4)]"
        } ${
          effectiveInteractive
            ? "cursor-auto"
            : tool === "comment"
              ? "cursor-crosshair"
              : tool === "hand"
                ? "cursor-grab"
                : "cursor-move"
        } ${
          noteTheme
            ? noteTheme.card
            : node.type === "web-preview" &&
                node.source.kind === "url" &&
                hasTransparentPreviewBg(node.source.url)
              ? "bg-transparent"
              : "bg-white"
        }`}
      >
        {/* Polymorphic Node Body */}
        {node.type === "image" ? (
          effectiveCropping ? (
            <ImageCropOverlay
              node={node}
              zoom={zoom}
              onApply={handleApplyCrop}
              onCancel={() => onExitCrop?.()}
              onInteractionChange={onInteractionChange}
            />
          ) : activeImageCrop ? (
            <div className="relative h-full w-full overflow-hidden rounded-[11px]">
              <img
                src={resolvedMediaUrl}
                alt={node.title}
                draggable={false}
                style={{
                  position: "absolute",
                  width: `${100 / activeImageCrop.width}%`,
                  height: `${100 / activeImageCrop.height}%`,
                  left: `${-(activeImageCrop.x / activeImageCrop.width) * 100}%`,
                  top: `${-(activeImageCrop.y / activeImageCrop.height) * 100}%`,
                  maxWidth: "none",
                  maxHeight: "none",
                }}
                className="pointer-events-none select-none object-fill"
              />
            </div>
          ) : (
            <img
              src={resolvedMediaUrl}
              alt={node.title}
              draggable={false}
              className="h-full w-full rounded-[11px] object-fill pointer-events-none select-none"
            />
          )
        ) : node.type === "video" ? (
          <div className="relative h-full w-full overflow-hidden rounded-[11px] bg-slate-950">
            <video
              ref={videoRef}
              src={resolvedMediaUrl}
              poster={resolvedPosterUrl}
              loop={node.loop ?? true}
              muted={node.muted ?? true}
              playsInline
              preload="metadata"
              onPlay={() => setVideoPlaying(true)}
              onPause={() => setVideoPlaying(false)}
              onEnded={() => setVideoPlaying(false)}
              onTimeUpdate={(e) => setVideoCurrentTime(e.currentTarget.currentTime)}
              onLoadedMetadata={(e) => {
                const vid = e.currentTarget;
                const dur = Number.isFinite(vid.duration) ? Number(vid.duration.toFixed(2)) : 0;
                if (dur > 0) setVideoDuration(dur);
                // Backfill metadata if server couldn't probe via ffprobe
                const patch: Record<string, unknown> = {};
                if (dur > 0 && node.duration === 0) patch.duration = dur;
                if (
                  vid.videoWidth > 0 &&
                  vid.videoHeight > 0 &&
                  (node.naturalWidth !== vid.videoWidth || node.naturalHeight !== vid.videoHeight)
                ) {
                  patch.naturalWidth = vid.videoWidth;
                  patch.naturalHeight = vid.videoHeight;
                  const expectedH = Math.max(
                    100,
                    Math.round(node.width * (vid.videoHeight / vid.videoWidth)),
                  );
                  if (Math.abs(expectedH - node.height) > 6) {
                    patch.height = expectedH;
                  }
                }
                if (Object.keys(patch).length > 0) {
                  onLocalPatch(patch as Partial<CanvasNode>);
                  onPersistPatch(patch);
                }
              }}
              className="h-full w-full object-fill pointer-events-none select-none"
            />
            {!videoPlaying && tool === "select" && (
              <button
                type="button"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelect(false);
                  toggleVideoPlay();
                }}
                title="Play video (or double-click frame)"
                className="absolute left-1/2 top-1/2 flex h-12 w-12 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-slate-950/70 text-white shadow-lg ring-2 ring-white/80 backdrop-blur-xs transition-transform hover:scale-105 hover:bg-indigo-600/90 cursor-pointer"
              >
                <Play className="h-5 w-5 translate-x-[1px] fill-current" />
              </button>
            )}
          </div>
        ) : node.type === "web-preview" ? (
          <WebPreviewNodeBody
            node={node}
            interactive={effectiveInteractive}
            shouldMountLive={shouldMountLive}
            isNavigating={isNavigating}
            snapshotReason={snapshotReason}
            snapshotRefreshNonce={snapshotNonce}
            onWakeLive={() => {
              onLocalPatch({ renderMode: "live" });
              onPersistPatch({ renderMode: "live" });
            }}
            onUseBaked={() => {
              onLocalPatch({ renderMode: "baked" });
              onPersistPatch({ renderMode: "baked" });
            }}
          />
        ) : (
          <div className="flex h-full w-full flex-col p-3.5">
            <textarea
              value={noteDraft}
              onChange={(e) => setNoteDraft(e.target.value)}
              onBlur={commitNoteContent}
              onPointerDown={(e) => {
                if (tool === "select") {
                  e.stopPropagation();
                  onSelect(false);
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
        {showPins && !effectiveCropping && (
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
                    onClick={(e) => {
                      e.stopPropagation();
                      if (
                        node.type === "video" &&
                        thread.anchor.kind === "node-point" &&
                        thread.anchor.timestamp !== undefined
                      ) {
                        videoRef.current?.pause();
                        seekVideo(thread.anchor.timestamp);
                      }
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
        {selected && tool === "select" && !effectiveCropping && (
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
                  className={`absolute z-20 h-3 w-3 rounded-full border-2 border-indigo-600 bg-white shadow-sm dark:border-[#93a0ff] dark:bg-[#1c1d21] ${posClass}`}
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
                  className="absolute -right-1.5 top-1/2 z-20 h-9 w-2.5 -translate-y-1/2 rounded-full border border-indigo-500 bg-white/95 shadow-xs hover:bg-indigo-50 cursor-ew-resize dark:border-[#93a0ff] dark:bg-[#1c1d21] dark:hover:bg-[#2a2d36]"
                />
                <div
                  data-resize-handle="w"
                  onPointerDown={(e) => startResize("w", e)}
                  title={isAspectLocked ? "Resize proportionally" : "Drag to resize width & reflow"}
                  className="absolute -left-1.5 top-1/2 z-20 h-9 w-2.5 -translate-y-1/2 rounded-full border border-indigo-500 bg-white/95 shadow-xs hover:bg-indigo-50 cursor-ew-resize dark:border-[#93a0ff] dark:bg-[#1c1d21] dark:hover:bg-[#2a2d36]"
                />
                <div
                  data-resize-handle="s"
                  onPointerDown={(e) => startResize("s", e)}
                  title={isAspectLocked ? "Resize proportionally" : "Drag to resize height"}
                  className="absolute -bottom-1.5 left-1/2 z-20 h-2.5 w-9 -translate-x-1/2 rounded-full border border-indigo-500 bg-white/95 shadow-xs hover:bg-indigo-50 cursor-ns-resize dark:border-[#93a0ff] dark:bg-[#1c1d21] dark:hover:bg-[#2a2d36]"
                />
                <div
                  data-resize-handle="n"
                  onPointerDown={(e) => startResize("n", e)}
                  title={isAspectLocked ? "Resize proportionally" : "Drag to resize height"}
                  className="absolute -top-1.5 left-1/2 z-20 h-2.5 w-9 -translate-x-1/2 rounded-full border border-indigo-500 bg-white/95 shadow-xs hover:bg-indigo-50 cursor-ns-resize dark:border-[#93a0ff] dark:bg-[#1c1d21] dark:hover:bg-[#2a2d36]"
                />
              </>
            )}
          </>
        )}
      </div>

      {/* Native Video Playback Transport Bar (outside contentRef so 0..1 pins stay pixel-exact) */}
      {node.type === "video" && (
        <VideoTransportBar
          node={node}
          threads={threads}
          isPlaying={videoPlaying}
          currentTime={videoCurrentTime}
          duration={videoDuration}
          onTogglePlay={toggleVideoPlay}
          onSeek={seekVideo}
          onToggleMute={() => {
            const nextMuted = !(node.muted ?? true);
            onLocalPatch({ muted: nextMuted });
            onPersistPatch({ muted: nextMuted });
          }}
          onToggleLoop={() => {
            const nextLoop = !(node.loop ?? true);
            onLocalPatch({ loop: nextLoop });
            onPersistPatch({ loop: nextLoop });
          }}
          onPinClick={onPinClick}
        />
      )}

      {/* Expandable "Context" Footer for Images, Videos & Website Previews */}
      {(node.type === "image" || node.type === "video" || node.type === "web-preview") &&
        !effectiveCropping &&
        (selected || node.description.trim().length > 0) && (
          <div
            onPointerDown={(e) => e.stopPropagation()}
            onWheel={(e) => {
              if (contextExpanded) e.stopPropagation();
            }}
            className={`canvas-heavy-chrome mt-2 rounded-xl border bg-white/95 px-3 py-2 shadow-sm backdrop-blur-sm transition-all dark:border-transparent dark:bg-[#1e2025]/96 dark:shadow-[0_6px_18px_rgba(0,0,0,0.38)] ${
              contextExpanded
                ? "border-indigo-300 shadow-md ring-2 ring-indigo-100 dark:bg-[#24272f] dark:ring-0"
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
                    ? activeImageCrop && effectiveImagePixels
                      ? `${effectiveImagePixels.width}×${effectiveImagePixels.height} (cropped)`
                      : `${node.naturalWidth}×${node.naturalHeight}`
                    : node.type === "video"
                      ? `${node.naturalWidth}×${node.naturalHeight}${
                          videoDuration > 0 ? ` · ${formatMediaTime(videoDuration)}` : ""
                        }`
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
                  : node.type === "video"
                    ? "Add context for this video… e.g. 'Match this spring transition and easing curve'"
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
});
