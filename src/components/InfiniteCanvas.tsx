import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Crosshair,
  Film,
  FolderPlus,
  Globe,
  ImagePlus,
  MessageSquarePlus,
  StickyNote,
  Trash2,
  Upload,
} from "lucide-react";
import type { CanvasGroup, CanvasNode, CommentAnchor, CommentThread, WebPreviewNode } from "../../shared/types";
import type { FocusBadgeInfo } from "../canvas/focusColors";
import {
  computeGroupLayout,
  expandGroupBoundsToFitNode,
  type GroupLayoutResult,
  type GroupMemberRenderSlot,
} from "../canvas/groupLayout";
import { isSupportedMediaFile } from "../canvas/media";
import { useCanvasStore } from "../store/useCanvasStore";
import {
  computePinInverseScale,
  getVisibleWorldBounds,
  pointInRect,
  rectsIntersect,
  screenToWorld,
  worldToScreen,
  zoomAtPoint,
  type ViewportState,
} from "../canvas/viewport";
import { CanvasGroupBox } from "./CanvasGroupBox";
import { CanvasNodeCard } from "./CanvasNodeCard";
import { CommentPin } from "./CommentPin";
import { CommentPopover } from "./CommentPopover";

interface InfiniteCanvasProps {
  onRequestFileUpload: () => void;
  onRequestVideoUpload: () => void;
  containerRef: React.RefObject<HTMLDivElement | null>;
}

const MAX_AUTO_LIVE_PREVIEWS = 4;
const LOD_MIN_SCREEN_WIDTH = 220;

function findTopmostExpandedGroupAtPoint(
  groups: CanvasGroup[],
  x: number,
  y: number,
  excludeGroupId?: string | null,
): CanvasGroup | undefined {
  let winner: CanvasGroup | undefined;
  let winnerIndex = -1;
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    if (g.collapsed || g.id === excludeGroupId) continue;
    if (!pointInRect(x, y, g)) continue;
    if (
      !winner ||
      g.zIndex > winner.zIndex ||
      (g.zIndex === winner.zIndex && i > winnerIndex)
    ) {
      winner = g;
      winnerIndex = i;
    }
  }
  return winner;
}

export function InfiniteCanvas({
  onRequestFileUpload,
  onRequestVideoUpload,
  containerRef,
}: InfiniteCanvasProps) {
  const {
    document,
    viewport,
    tool,
    perfMode,
    selectedNodeIds,
    selectedGroupId,
    activeThreadId,
    draftPin,
    showPins,
    croppingNodeId,
    videoSeekRequest,
    focusSpotlightDim,
    focusDimMode,
    activeAgentPresence,
    isReadOnlyEditor,
    setViewport,
    setLivePreviewCount,
    setTool,
    selectNode,
    setSelectedNodeIds,
    selectGroup,
    clearSelection,
    setActiveThread,
    setDraftPin,
    setWebPreviewModalOpen,
    setContextEditorTarget,
    setCroppingNodeId,
    uploadMedia,
    addNote,
    updateNodeLocal,
    moveNodesLocal,
    persistBatchMoveNodes,
    persistNodePatch,
    deleteNode,
    deleteSelectedNodes,
    createGroupFromSelection,
    createEmptyGroup,
    updateGroupLocal,
    moveGroupAndMembersLocal,
    persistGroupPatch,
    toggleGroupCollapse,
    deleteGroup,
    focusCurrentSelection,
    toggleFocusItems,
    undoLastVersion,
    redoLastVersion,
    submitDraftPin,
    replyThread,
    setThreadStatus,
    deleteThread,
  } = useCanvasStore();

  const stageRef = useRef<HTMLDivElement | null>(null);
  const liveViewportRef = useRef<ViewportState>(viewport);
  const rafIdRef = useRef<number | null>(null);
  const wheelSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [spacePressed, setSpacePressed] = useState(false);
  const [isPanning, setIsPanning] = useState(false);
  const [isNavigating, setIsNavigating] = useState(false);
  const [isInteracting, setIsInteracting] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const [containerSize, setContainerSize] = useState({ width: 1200, height: 800 });
  const [marqueeRect, setMarqueeRect] = useState<{
    startX: number;
    startY: number;
    endX: number;
    endY: number;
  } | null>(null);
  const [dropTargetGroupId, setDropTargetGroupId] = useState<string | null>(null);
  const [draggingMember, setDraggingMember] = useState<{
    id: string;
    groupId: string;
    x: number;
    y: number;
    detaching: boolean;
  } | null>(null);
  const [interactivePreviewIds, setInteractivePreviewIds] = useState<Set<string>>(() => new Set());
  const [hoveredPreviewId, setHoveredPreviewId] = useState<string | null>(null);

  const panStartRef = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const multiDragOriginsRef = useRef<Map<string, { x: number; y: number }>>(new Map());
  const activeGestureCleanupRef = useRef<(() => void) | null>(null);

  // Apply viewport transform directly to DOM for silky 60fps gestures without React tree diffing
  const applyDomTransform = useCallback(
    (vp: ViewportState) => {
      const stage = stageRef.current;
      const container = containerRef.current;
      if (stage) {
        stage.style.transform = `translate3d(${vp.panX}px, ${vp.panY}px, 0) scale(${vp.zoom})`;
        stage.style.setProperty("--canvas-pin-scale", String(computePinInverseScale(vp.zoom)));
      }
      if (container) {
        const gridSize = Math.max(12, 24 * vp.zoom);
        const bgPosX = ((vp.panX % gridSize) + gridSize) % gridSize;
        const bgPosY = ((vp.panY % gridSize) + gridSize) % gridSize;
        container.style.backgroundSize = `${gridSize}px ${gridSize}px`;
        container.style.backgroundPosition = `${bgPosX}px ${bgPosY}px`;
      }
    },
    [containerRef],
  );

  const scheduleDomTransform = useCallback(
    (vp: ViewportState) => {
      liveViewportRef.current = vp;
      if (rafIdRef.current !== null) return;
      rafIdRef.current = window.requestAnimationFrame(() => {
        rafIdRef.current = null;
        applyDomTransform(liveViewportRef.current);
      });
    },
    [applyDomTransform],
  );

  // Sync external Zustand viewport updates (Fit, Zoom buttons, Pan-to-item) to DOM ref
  useEffect(() => {
    liveViewportRef.current = viewport;
    applyDomTransform(viewport);
  }, [viewport, applyDomTransform]);

  useEffect(() => {
    return () => {
      activeGestureCleanupRef.current?.();
      if (rafIdRef.current !== null) window.cancelAnimationFrame(rafIdRef.current);
      if (wheelSettleTimerRef.current !== null) clearTimeout(wheelSettleTimerRef.current);
    };
  }, []);

  // Measure canvas container for screen-space popovers & viewport culling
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

  // Keyboard shortcuts (V, H, C, N, W, I, G, Cmd+G, Shift+Cmd+G, F, Delete, Escape, Shift+1)
  useEffect(() => {
    const isInteractiveOrModalTarget = (target: EventTarget | null): boolean => {
      const state = useCanvasStore.getState();
      if (state.agentModalOpen || state.webPreviewModalOpen || state.contextEditorTarget) {
        return true;
      }
      if (typeof window !== "undefined" && window.document.querySelector('[role="dialog"], [aria-modal="true"]')) {
        return true;
      }
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        tag === "BUTTON" ||
        tag === "A" ||
        tag === "SUMMARY" ||
        target.isContentEditable
      ) {
        return true;
      }
      return Boolean(
        target.closest(
          'button, a, select, summary, input, textarea, [contenteditable="true"], [role="button"], [role="menuitem"], [role="tab"], [role="dialog"], [aria-modal="true"]',
        ),
      );
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (isInteractiveOrModalTarget(e.target)) return;

      if (e.code === "Space") {
        e.preventDefault();
        setSpacePressed(true);
        return;
      }

      if (croppingNodeId) {
        if (e.key === "Escape") {
          e.preventDefault();
          setCroppingNodeId(null);
        }
        return;
      }

      if ((e.metaKey || e.ctrlKey) && (e.key === "z" || e.key === "Z")) {
        e.preventDefault();
        if (e.repeat || isReadOnlyEditor) return;
        if (e.shiftKey) {
          void redoLastVersion();
        } else {
          void undoLastVersion();
        }
        return;
      }

      if ((e.metaKey || e.ctrlKey) && (e.key === "y" || e.key === "Y") && !e.shiftKey) {
        e.preventDefault();
        if (e.repeat || isReadOnlyEditor) return;
        void redoLastVersion();
        return;
      }

      if ((e.metaKey || e.ctrlKey) && (e.key === "g" || e.key === "G")) {
        e.preventDefault();
        if (isReadOnlyEditor) return;
        if (e.shiftKey) {
          if (selectedGroupId) {
            void deleteGroup(selectedGroupId, false);
          }
        } else if (selectedNodeIds.length > 0) {
          void createGroupFromSelection();
        }
        return;
      }

      if (e.metaKey || e.ctrlKey) return;

      if (e.key === "v" || e.key === "V") {
        setTool("select");
      } else if (e.key === "h" || e.key === "H") {
        setTool("hand");
      } else if (e.key === "c" || e.key === "C") {
        if (!isReadOnlyEditor) setTool("comment");
      } else if (e.key === "n" || e.key === "N") {
        if (!isReadOnlyEditor) setTool("note");
      } else if (e.key === "w" || e.key === "W") {
        if (!isReadOnlyEditor) setWebPreviewModalOpen(true);
      } else if (e.key === "i" || e.key === "I") {
        if (!isReadOnlyEditor) onRequestFileUpload();
      } else if (e.key === "g" || e.key === "G") {
        if (isReadOnlyEditor) return;
        if (selectedNodeIds.length > 0) {
          void createGroupFromSelection();
        } else {
          const el = containerRef.current;
          const center = screenToWorld(
            (el?.clientWidth ?? 1200) / 2,
            (el?.clientHeight ?? 800) / 2,
            liveViewportRef.current,
          );
          void createEmptyGroup(center);
        }
      } else if (e.key === "f" || e.key === "F") {
        if (selectedNodeIds.length > 0 || selectedGroupId) {
          e.preventDefault();
          void focusCurrentSelection(e.shiftKey);
        }
      } else if (e.key === "Escape") {
        setDraftPin(null);
        setActiveThread(null);
        clearSelection();
        setTool("select");
      } else if (e.key === "Backspace" || e.key === "Delete") {
        if (isReadOnlyEditor) return;
        if (selectedNodeIds.length > 0) {
          e.preventDefault();
          void deleteSelectedNodes();
        } else if (selectedGroupId) {
          e.preventDefault();
          void deleteGroup(selectedGroupId, false);
        }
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

    const onWindowBlur = () => {
      setSpacePressed(false);
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [
    clearSelection,
    containerRef,
    createEmptyGroup,
    createGroupFromSelection,
    croppingNodeId,
    deleteGroup,
    deleteSelectedNodes,
    focusCurrentSelection,
    isReadOnlyEditor,
    onRequestFileUpload,
    selectedGroupId,
    selectedNodeIds,
    setActiveThread,
    setCroppingNodeId,
    setDraftPin,
    setTool,
    setWebPreviewModalOpen,
    undoLastVersion,
    redoLastVersion,
  ]);

  // Global Cmd/Ctrl+V image or video paste directly onto viewport center
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of items) {
        if (item.type.startsWith("image/") || item.type.startsWith("video/")) {
          const file = item.getAsFile();
          if (!file) continue;
          e.preventDefault();
          const el = containerRef.current;
          const centerScreenX = (el?.clientWidth ?? 1000) / 2;
          const centerScreenY = (el?.clientHeight ?? 700) / 2;
          const worldCenter = screenToWorld(centerScreenX, centerScreenY, liveViewportRef.current);
          const isVideo = item.type.startsWith("video/");
          const fallbackName = isVideo
            ? `pasted-video-${Date.now()}.mp4`
            : `pasted-screenshot-${Date.now()}.png`;
          const namedFile =
            file.name && file.name !== "image.png"
              ? file
              : new File([file], fallbackName, { type: file.type });
          void uploadMedia(namedFile, {
            x: Math.round(worldCenter.x - 220),
            y: Math.round(worldCenter.y - 160),
          });
          break;
        }
      }
    };

    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [containerRef, uploadMedia]);

  // Wheel pan & pinch/ctrl zoom driven via rAF + debounced React state commit for 60fps smoothness
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("[data-popover='comment']")) return;
      if (target?.closest("[data-interactive-preview='true']") && !e.ctrlKey && !e.metaKey) return;

      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      const prev = liveViewportRef.current;
      const next: ViewportState =
        e.ctrlKey || e.metaKey
          ? zoomAtPoint(prev, prev.zoom * Math.exp(-e.deltaY * 0.008), sx, sy)
          : {
              ...prev,
              panX: prev.panX - e.deltaX,
              panY: prev.panY - e.deltaY,
            };

      scheduleDomTransform(next);
      setIsNavigating(true);

      if (wheelSettleTimerRef.current) clearTimeout(wheelSettleTimerRef.current);
      wheelSettleTimerRef.current = setTimeout(() => {
        setViewport(liveViewportRef.current);
        setIsNavigating(false);
        wheelSettleTimerRef.current = null;
      }, 110);
    };

    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [containerRef, scheduleDomTransform, setViewport]);

  const effectiveHand = tool === "hand" || spacePressed;

  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const isMiddleMouse = e.button === 1;
    if (effectiveHand || isMiddleMouse) {
      e.preventDefault();
      activeGestureCleanupRef.current?.();

      const activePointerId = e.pointerId;
      const captureTarget = e.currentTarget as HTMLElement | null;
      try {
        captureTarget?.setPointerCapture?.(activePointerId);
      } catch {
        // Ignore synthetic/unsupported pointer capture
      }

      setIsPanning(true);
      setIsNavigating(true);
      const startVp = liveViewportRef.current;
      panStartRef.current = {
        x: e.clientX,
        y: e.clientY,
        panX: startVp.panX,
        panY: startVp.panY,
      };

      let finished = false;

      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== activePointerId || !panStartRef.current) return;
        const dx = ev.clientX - panStartRef.current.x;
        const dy = ev.clientY - panStartRef.current.y;
        scheduleDomTransform({
          ...liveViewportRef.current,
          panX: panStartRef.current.panX + dx,
          panY: panStartRef.current.panY + dy,
        });
      };

      const finishPan = (isUnmount = false) => {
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
        panStartRef.current = null;
        if (!isUnmount) {
          setIsPanning(false);
          setIsNavigating(false);
          setViewport(liveViewportRef.current);
        }
      };

      const onUp = (ev: PointerEvent) => {
        if (ev.pointerId !== activePointerId) return;
        finishPan();
      };

      const onCancel = (ev: PointerEvent) => {
        if (ev.pointerId !== activePointerId) return;
        finishPan();
      };

      const onLostCapture = (ev: PointerEvent) => {
        if (ev.pointerId !== activePointerId) return;
        finishPan();
      };

      const onBlur = () => {
        finishPan();
      };

      activeGestureCleanupRef.current = () => finishPan(true);

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onCancel);
      window.addEventListener("blur", onBlur);
      captureTarget?.addEventListener("lostpointercapture", onLostCapture);
      return;
    }

    if (e.button !== 0) return;

    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const startSx = e.clientX - rect.left;
    const startSy = e.clientY - rect.top;
    const worldPt = screenToWorld(startSx, startSy, liveViewportRef.current);

    if (tool === "note") {
      if (!isReadOnlyEditor) void addNote({ x: worldPt.x - 140, y: worldPt.y - 40 });
      return;
    }

    if (tool === "comment") {
      if (!isReadOnlyEditor) {
        setDraftPin({
          anchor: {
            kind: "canvas-point",
            x: Math.round(worldPt.x),
            y: Math.round(worldPt.y),
          },
        });
      }
      return;
    }

    // Select tool on empty canvas: start marquee rubber-band multi-select
    activeGestureCleanupRef.current?.();
    setActiveThread(null);
    setDraftPin(null);

    const activePointerId = e.pointerId;
    const captureTarget = e.currentTarget as HTMLElement | null;
    try {
      captureTarget?.setPointerCapture?.(activePointerId);
    } catch {
      // Ignore synthetic/unsupported pointer capture
    }

    let dragged = false;
    let finished = false;

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      const curSx = ev.clientX - rect.left;
      const curSy = ev.clientY - rect.top;
      if (!dragged && Math.hypot(curSx - startSx, curSy - startSy) < 5) return;
      dragged = true;
      setMarqueeRect({ startX: startSx, startY: startSy, endX: curSx, endY: curSy });
    };

    const cleanupMarquee = (isUnmount = false) => {
      if (finished) return false;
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
      if (!isUnmount) {
        setMarqueeRect(null);
      }
      return true;
    };

    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      if (!cleanupMarquee()) return;

      if (!dragged) {
        clearSelection();
        return;
      }

      const endSx = ev.clientX - rect.left;
      const endSy = ev.clientY - rect.top;
      const w1 = screenToWorld(Math.min(startSx, endSx), Math.min(startSy, endSy), liveViewportRef.current);
      const w2 = screenToWorld(Math.max(startSx, endSx), Math.max(startSy, endSy), liveViewportRef.current);
      const selBox = { x: w1.x, y: w1.y, width: w2.x - w1.x, height: w2.y - w1.y };

      const currentDoc = useCanvasStore.getState().document;
      if (!currentDoc) return;
      const collapsedIds = new Set(currentDoc.groups.filter((g) => g.collapsed).map((g) => g.id));
      const membersMap = new Map<string, CanvasNode[]>();
      for (const n of currentDoc.nodes) {
        if (!n.groupId) continue;
        const list = membersMap.get(n.groupId) ?? [];
        list.push(n);
        membersMap.set(n.groupId, list);
      }
      const renderPosMap = new Map<string, { x: number; y: number }>();
      for (const g of currentDoc.groups) {
        if (g.collapsed) continue;
        const layout = computeGroupLayout(g, membersMap.get(g.id) ?? []);
        for (const [id, slot] of layout.positions.entries()) {
          renderPosMap.set(id, { x: slot.x, y: slot.y });
        }
      }
      const hitNodeIds = currentDoc.nodes
        .filter((n) => {
          if (n.groupId && collapsedIds.has(n.groupId)) return false;
          const pos = renderPosMap.get(n.id);
          const rect = pos ? { x: pos.x, y: pos.y, width: n.width, height: n.height } : n;
          return rectsIntersect(selBox, rect);
        })
        .map((n) => n.id);

      if (hitNodeIds.length > 0) {
        setSelectedNodeIds(hitNodeIds);
      } else {
        clearSelection();
      }
    };

    const onCancel = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      cleanupMarquee();
    };

    const onLostCapture = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      cleanupMarquee();
    };

    const onBlur = () => {
      cleanupMarquee();
    };

    activeGestureCleanupRef.current = () => {
      cleanupMarquee(true);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", onBlur);
    captureTarget?.addEventListener("lostpointercapture", onLostCapture);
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
    const files = Array.from(e.dataTransfer.files).filter(isSupportedMediaFile);
    if (files.length === 0) return;
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const worldPt = screenToWorld(e.clientX - rect.left, e.clientY - rect.top, liveViewportRef.current);

    for (let i = 0; i < files.length; i++) {
      await uploadMedia(files[i], {
        x: Math.round(worldPt.x - 180 + i * 48),
        y: Math.round(worldPt.y - 120 + i * 48),
      });
    }
  };

  const handleInteractiveChange = useCallback((nodeId: string, active: boolean) => {
    setInteractivePreviewIds((prev) => {
      const has = prev.has(nodeId);
      if (has === active) return prev;
      const next = new Set(prev);
      if (active) next.add(nodeId);
      else next.delete(nodeId);
      return next;
    });
  }, []);

  const handleHoverChange = useCallback((nodeId: string, hovered: boolean) => {
    setHoveredPreviewId((prev) => (hovered ? nodeId : prev === nodeId ? null : prev));
  }, []);

  const nodes = document?.nodes ?? [];
  const groups = document?.groups ?? [];
  const focusSessions = document?.focusSessions ?? [];
  const activeFocusSession = useMemo(
    () => focusSessions.find((s) => s.id === document?.activeFocusSessionId) ?? focusSessions[0] ?? null,
    [focusSessions, document?.activeFocusSessionId],
  );
  const activeFocusNodeSet = useMemo(
    () => new Set(activeFocusSession?.nodeIds ?? document?.focus?.nodeIds ?? []),
    [activeFocusSession?.nodeIds, document?.focus?.nodeIds],
  );
  const activeFocusGroupSet = useMemo(
    () => new Set(activeFocusSession?.groupIds ?? document?.focus?.groupIds ?? []),
    [activeFocusSession?.groupIds, document?.focus?.groupIds],
  );
  const focusBadgesByGroup = useMemo(() => {
    const map = new Map<string, FocusBadgeInfo[]>();
    for (const session of focusSessions) {
      const isActiveSession = session.id === activeFocusSession?.id;
      for (const gid of session.groupIds) {
        const list = map.get(gid) ?? [];
        list.push({
          id: session.id,
          name: session.name,
          color: session.color,
          locked: session.exclusiveWriteLock,
          restrictionMode: session.restrictionMode,
          isActiveSession,
        });
        map.set(gid, list);
      }
    }
    for (const list of map.values()) {
      list.sort((a, b) => Number(b.isActiveSession) - Number(a.isActiveSession));
    }
    return map;
  }, [focusSessions, activeFocusSession?.id]);

  const focusBadgesByNode = useMemo(() => {
    const map = new Map<string, FocusBadgeInfo[]>();
    for (const node of nodes) {
      const badges: FocusBadgeInfo[] = [];
      for (const session of focusSessions) {
        const matched =
          session.nodeIds.includes(node.id) ||
          Boolean(node.groupId && session.groupIds.includes(node.groupId));
        if (!matched) continue;
        badges.push({
          id: session.id,
          name: session.name,
          color: session.color,
          locked: session.exclusiveWriteLock,
          restrictionMode: session.restrictionMode,
          isActiveSession: session.id === activeFocusSession?.id,
        });
      }
      if (badges.length > 0) {
        badges.sort((a, b) => Number(b.isActiveSession) - Number(a.isActiveSession));
        map.set(node.id, badges);
      }
    }
    return map;
  }, [nodes, focusSessions, activeFocusSession?.id]);

  const focusNodeSet = useMemo(
    () => (focusDimMode === "active-session" ? activeFocusNodeSet : new Set(focusBadgesByNode.keys())),
    [focusDimMode, activeFocusNodeSet, focusBadgesByNode],
  );
  const focusGroupSet = useMemo(
    () => (focusDimMode === "active-session" ? activeFocusGroupSet : new Set(focusBadgesByGroup.keys())),
    [focusDimMode, activeFocusGroupSet, focusBadgesByGroup],
  );
  const selectedNodeSet = useMemo(() => new Set(selectedNodeIds), [selectedNodeIds]);

  const hasAnyFocus = focusNodeSet.size > 0 || focusGroupSet.size > 0;
  const collapsedGroupIds = useMemo(
    () => new Set(groups.filter((g) => g.collapsed).map((g) => g.id)),
    [groups],
  );

  // Member lookup & open pin counts per group
  const membersByGroup = useMemo(() => {
    const map = new Map<string, CanvasNode[]>();
    for (const node of nodes) {
      if (!node.groupId) continue;
      const list = map.get(node.groupId) ?? [];
      list.push(node);
      map.set(node.groupId, list);
    }
    return map;
  }, [nodes]);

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

  const openPinsByGroup = useMemo(() => {
    const map = new Map<string, number>();
    for (const [groupId, members] of membersByGroup.entries()) {
      let count = 0;
      for (const m of members) {
        const list = threadsByNode.get(m.id) ?? [];
        count += list.filter((t) => t.status === "open").length;
      }
      map.set(groupId, count);
    }
    return map;
  }, [membersByGroup, threadsByNode]);

  // Progressive card-stacking layouts for expanded groups (non-destructive)
  const groupLayouts = useMemo(() => {
    const map = new Map<string, GroupLayoutResult>();
    for (const group of groups) {
      if (group.collapsed) continue;
      const members = membersByGroup.get(group.id) ?? [];
      map.set(group.id, computeGroupLayout(group, members));
    }
    return map;
  }, [groups, membersByGroup]);

  const memberRenderSlots = useMemo(() => {
    const map = new Map<string, { group: CanvasGroup; slot: GroupMemberRenderSlot }>();
    for (const group of groups) {
      if (group.collapsed) continue;
      const layout = groupLayouts.get(group.id);
      if (!layout) continue;
      for (const [nodeId, slot] of layout.positions.entries()) {
        map.set(nodeId, { group, slot });
      }
    }
    return map;
  }, [groups, groupLayouts]);

  // Visible nodes (exclude members hidden inside collapsed groups)
  const uncollapsedNodes = useMemo(
    () => nodes.filter((n) => !n.groupId || !collapsedGroupIds.has(n.groupId)),
    [nodes, collapsedGroupIds],
  );

  // Viewport frustum culling + Smart Live Iframe Budget
  const visibleWorldBounds = useMemo(
    () => getVisibleWorldBounds(viewport, containerSize.width, containerSize.height, 280),
    [viewport, containerSize.width, containerSize.height],
  );

  const viewportCenterWorld = useMemo(
    () => screenToWorld(containerSize.width / 2, containerSize.height / 2, viewport),
    [containerSize.width, containerSize.height, viewport],
  );

  const previewRenderPlan = useMemo(() => {
    const liveIds = new Set<string>();
    const reasonById = new Map<string, "frozen" | "eco" | "lod" | "budget" | "offscreen" | null>();
    const candidates: Array<{ node: WebPreviewNode; priority: number; dist: number }> = [];

    for (const node of uncollapsedNodes) {
      if (node.type !== "web-preview") continue;
      const isInteractiveNow = interactivePreviewIds.has(node.id);
      const isHoveredNow = hoveredPreviewId === node.id;
      const slot = memberRenderSlots.get(node.id)?.slot;
      const nodeX = slot?.x ?? node.x;
      const nodeY = slot?.y ?? node.y;
      const inView = rectsIntersect(visibleWorldBounds, {
        x: nodeX,
        y: nodeY,
        width: node.width,
        height: node.height + 80,
      });

      if (!inView && !isInteractiveNow) {
        reasonById.set(node.id, "offscreen");
        continue;
      }

      if (node.renderMode === "baked" && !isInteractiveNow) {
        reasonById.set(node.id, "frozen");
        continue;
      }

      const screenWidth = node.width * viewport.zoom;

      if (screenWidth < LOD_MIN_SCREEN_WIDTH && !isInteractiveNow && node.renderMode !== "live") {
        reasonById.set(node.id, "lod");
        continue;
      }

      if (perfMode === "eco") {
        if (isInteractiveNow || isHoveredNow || node.renderMode === "live") {
          liveIds.add(node.id);
          reasonById.set(node.id, null);
        } else {
          reasonById.set(node.id, "eco");
        }
        continue;
      }

      if (perfMode === "live") {
        liveIds.add(node.id);
        reasonById.set(node.id, null);
        continue;
      }

      // Auto mode: rank visible previews and keep up to MAX_AUTO_LIVE_PREVIEWS mounted live
      const cx = nodeX + node.width / 2;
      const cy = nodeY + node.height / 2;
      const dist = Math.hypot(cx - viewportCenterWorld.x, cy - viewportCenterWorld.y);
      let priority = 0;
      if (isInteractiveNow) priority += 1000;
      if (node.renderMode === "live") priority += 500;
      if (selectedNodeSet.has(node.id)) priority += 200;
      if (focusNodeSet.has(node.id) || (node.groupId && focusGroupSet.has(node.groupId))) priority += 150;
      if (isHoveredNow) priority += 100;

      candidates.push({ node, priority, dist });
    }

    if (perfMode === "auto" && candidates.length > 0) {
      candidates.sort((a, b) => b.priority - a.priority || a.dist - b.dist);
      for (let i = 0; i < candidates.length; i++) {
        const entry = candidates[i];
        if (i < MAX_AUTO_LIVE_PREVIEWS || entry.priority >= 500) {
          liveIds.add(entry.node.id);
          reasonById.set(entry.node.id, null);
        } else {
          reasonById.set(entry.node.id, "budget");
        }
      }
    }

    return { liveIds, reasonById };
  }, [
    uncollapsedNodes,
    memberRenderSlots,
    visibleWorldBounds,
    viewport.zoom,
    viewportCenterWorld.x,
    viewportCenterWorld.y,
    perfMode,
    interactivePreviewIds,
    hoveredPreviewId,
    selectedNodeSet,
    focusNodeSet,
    focusGroupSet,
  ]);

  useEffect(() => {
    setLivePreviewCount(previewRenderPlan.liveIds.size);
  }, [previewRenderPlan.liveIds.size, setLivePreviewCount]);

  // Multi-node drag & drag-into-group support
  const handleNodeDragMove = useCallback(
    (draggedId: string, nextX: number, nextY: number, dx: number, dy: number) => {
      const state = useCanvasStore.getState();
      const doc = state.document;
      if (!doc) return;

      const isMulti = state.selectedNodeIds.length > 1 && state.selectedNodeIds.includes(draggedId);
      if (isMulti) {
        if (multiDragOriginsRef.current.size === 0) {
          for (const id of state.selectedNodeIds) {
            const n = doc.nodes.find((item) => item.id === id);
            if (n) multiDragOriginsRef.current.set(id, { x: n.x, y: n.y });
          }
        }
        const moves: Array<{ id: string; x: number; y: number }> = [];
        for (const [id, orig] of multiDragOriginsRef.current.entries()) {
          moves.push({ id, x: Math.round(orig.x + dx), y: Math.round(orig.y + dy) });
        }
        moveNodesLocal(moves);
        return;
      }

      const draggedNode = doc.nodes.find((n) => n.id === draggedId);
      if (draggedNode?.groupId) {
        // Keep siblings & group layout completely stationary while dragging any group member;
        // allow dragging freely past the border to detach or move into another group.
        const parentGroup = doc.groups.find((g) => g.id === draggedNode.groupId);
        const cx = nextX + draggedNode.width / 2;
        const cy = nextY + draggedNode.height / 2;
        const stillInsideParent = parentGroup ? pointInRect(cx, cy, parentGroup) : false;
        if (!stillInsideParent) {
          const hitOtherGroup = findTopmostExpandedGroupAtPoint(
            doc.groups,
            cx,
            cy,
            draggedNode.groupId,
          );
          setDropTargetGroupId(hitOtherGroup?.id ?? null);
        } else {
          setDropTargetGroupId(null);
        }
        setDraggingMember({
          id: draggedId,
          groupId: draggedNode.groupId,
          x: nextX,
          y: nextY,
          detaching: !stillInsideParent,
        });
        return;
      }

      updateNodeLocal(draggedId, { x: nextX, y: nextY });

      // Check if an ungrouped node is hovering inside an expanded group
      if (draggedNode && !draggedNode.groupId) {
        const cx = nextX + draggedNode.width / 2;
        const cy = nextY + draggedNode.height / 2;
        const hitGroup = findTopmostExpandedGroupAtPoint(doc.groups, cx, cy);
        setDropTargetGroupId(hitGroup?.id ?? null);
      } else {
        setDropTargetGroupId(null);
      }
    },
    [moveNodesLocal, updateNodeLocal],
  );

  const handleNodeDragEnd = useCallback(
    (draggedId: string, finalX: number, finalY: number, dx: number, dy: number) => {
      const state = useCanvasStore.getState();
      const doc = state.document;
      setDropTargetGroupId(null);
      setDraggingMember(null);

      if (multiDragOriginsRef.current.size > 1) {
        const moves: Array<{ id: string; x: number; y: number }> = [];
        for (const [id, orig] of multiDragOriginsRef.current.entries()) {
          moves.push({ id, x: Math.round(orig.x + dx), y: Math.round(orig.y + dy) });
        }
        multiDragOriginsRef.current.clear();
        void persistBatchMoveNodes(moves);
        return;
      }
      multiDragOriginsRef.current.clear();

      const draggedNode = doc?.nodes.find((n) => n.id === draggedId);
      if (doc && draggedNode?.groupId) {
        const parentGroup = doc.groups.find((g) => g.id === draggedNode.groupId);
        const stackedEntry = memberRenderSlots.get(draggedId);
        const wasStacked = Boolean(stackedEntry && stackedEntry.slot.stackFactor > 0.04);
        const cx = finalX + draggedNode.width / 2;
        const cy = finalY + draggedNode.height / 2;
        const stillInsideParent = parentGroup ? pointInRect(cx, cy, parentGroup) : false;

        if (!stillInsideParent) {
          // Dragged past the group border: detach onto canvas or move into another group
          const targetGroup = findTopmostExpandedGroupAtPoint(
            doc.groups,
            cx,
            cy,
            draggedNode.groupId,
          );
          const nextGroupId = targetGroup?.id ?? null;
          updateNodeLocal(draggedId, { x: finalX, y: finalY, groupId: nextGroupId });
          void persistNodePatch(draggedId, {
            x: finalX,
            y: finalY,
            groupId: nextGroupId,
            bringToFront: true,
          });
          if (targetGroup && !groupLayouts.get(targetGroup.id)?.isStacked) {
            const expanded = expandGroupBoundsToFitNode(targetGroup, {
              ...draggedNode,
              x: finalX,
              y: finalY,
            });
            if (expanded) {
              updateGroupLocal(targetGroup.id, expanded);
              void persistGroupPatch(targetGroup.id, expanded);
            }
          }
          return;
        }

        if (wasStacked) {
          // Released inside stacked group: keep saved expanded layout intact, stay on top of stack
          void persistNodePatch(draggedId, { bringToFront: true });
          return;
        }

        // Released inside an expanded group: commit new coordinates and auto-expand the box
        // if dropped near an edge so siblings never shift and card stacking never triggers unexpectedly.
        updateNodeLocal(draggedId, { x: finalX, y: finalY });
        void persistNodePatch(draggedId, {
          x: finalX,
          y: finalY,
          bringToFront: true,
        });
        if (parentGroup) {
          const expanded = expandGroupBoundsToFitNode(parentGroup, {
            ...draggedNode,
            x: finalX,
            y: finalY,
          });
          if (expanded) {
            updateGroupLocal(parentGroup.id, expanded);
            void persistGroupPatch(parentGroup.id, expanded);
          }
        }
        return;
      }

      let adoptGroup: CanvasGroup | undefined;
      if (doc && draggedNode && !draggedNode.groupId) {
        const cx = finalX + draggedNode.width / 2;
        const cy = finalY + draggedNode.height / 2;
        adoptGroup = findTopmostExpandedGroupAtPoint(doc.groups, cx, cy);
      }

      void persistNodePatch(draggedId, {
        x: finalX,
        y: finalY,
        bringToFront: true,
        ...(adoptGroup ? { groupId: adoptGroup.id } : {}),
      });

      if (adoptGroup && draggedNode && !groupLayouts.get(adoptGroup.id)?.isStacked) {
        const expanded = expandGroupBoundsToFitNode(adoptGroup, {
          ...draggedNode,
          x: finalX,
          y: finalY,
        });
        if (expanded) {
          updateGroupLocal(adoptGroup.id, expanded);
          void persistGroupPatch(adoptGroup.id, expanded);
        }
      }
    },
    [
      groupLayouts,
      memberRenderSlots,
      persistBatchMoveNodes,
      persistGroupPatch,
      persistNodePatch,
      updateGroupLocal,
      updateNodeLocal,
    ],
  );

  const handleNodeDragCancel = useCallback(
    (draggedId: string, origX: number, origY: number) => {
      setDropTargetGroupId(null);
      setDraggingMember(null);
      if (multiDragOriginsRef.current.size > 0) {
        const restores: Array<{ id: string; x: number; y: number }> = [];
        for (const [id, orig] of multiDragOriginsRef.current.entries()) {
          restores.push({ id, x: orig.x, y: orig.y });
        }
        multiDragOriginsRef.current.clear();
        moveNodesLocal(restores);
        return;
      }
      const doc = useCanvasStore.getState().document;
      const draggedNode = doc?.nodes.find((n) => n.id === draggedId);
      if (draggedNode && !draggedNode.groupId) {
        updateNodeLocal(draggedId, { x: origX, y: origY });
      }
    },
    [moveNodesLocal, updateNodeLocal],
  );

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
    if (node.groupId && collapsedGroupIds.has(node.groupId)) return null;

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

    const slot = memberRenderSlots.get(node.id)?.slot;
    const headerOffset = node.type === "web-preview" ? 68 : 28;
    const worldX = (slot?.x ?? node.x) + anchor.nx * node.width;
    const worldY = (slot?.y ?? node.y) + headerOffset + anchor.ny * node.height;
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

  const boardKey = document?.id ?? "default";
  const isEmpty = nodes.length === 0 && groups.length === 0 && (document?.threads.length ?? 0) === 0;

  return (
    <div
      ref={containerRef}
      data-navigating={isNavigating ? "true" : "false"}
      onPointerDown={handleCanvasPointerDown}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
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
            Drop images or videos anywhere on the canvas
          </p>
          <p className="text-xs text-indigo-600">
            Pin comments directly onto them so the agent understands your exact design intent
          </p>
        </div>
      )}

      {/* Marquee Selection Rectangle (Screen-Space) */}
      {marqueeRect && (
        <div
          style={{
            left: Math.min(marqueeRect.startX, marqueeRect.endX),
            top: Math.min(marqueeRect.startY, marqueeRect.endY),
            width: Math.abs(marqueeRect.endX - marqueeRect.startX),
            height: Math.abs(marqueeRect.endY - marqueeRect.startY),
          }}
          className="pointer-events-none absolute z-35 rounded-lg border border-indigo-500 bg-indigo-500/12"
        />
      )}

      {/* Interaction Shield Overlay */}
      {(isPanning || isInteracting) && <div className="fixed inset-0 z-30 bg-transparent" />}

      {/* World Coordinate Stage */}
      <div
        ref={stageRef}
        style={{
          transform: `translate3d(${viewport.panX}px, ${viewport.panY}px, 0) scale(${viewport.zoom})`,
          transformOrigin: "0 0",
          ["--canvas-pin-scale" as string]: String(computePinInverseScale(viewport.zoom)),
        }}
        className="absolute left-0 top-0 will-change-transform"
      >
        {/* Collapsible Bounding-Box Groups */}
        {groups.map((group) => {
          const members = membersByGroup.get(group.id) ?? [];
          const layout = groupLayouts.get(group.id);
          const groupBadges = focusBadgesByGroup.get(group.id) ?? [];
          const isGroupInDimTarget =
            focusGroupSet.has(group.id) || members.some((m) => focusNodeSet.has(m.id));
          const isDimmed = focusSpotlightDim && hasAnyFocus && !isGroupInDimTarget;
          return (
            <CanvasGroupBox
              key={`${boardKey}:${group.id}`}
              group={group}
              members={members}
              openPinCount={openPinsByGroup.get(group.id) ?? 0}
              zoom={viewport.zoom}
              tool={effectiveHand ? "hand" : tool}
              selected={selectedGroupId === group.id}
              isFocused={groupBadges.length > 0}
              focusBadges={groupBadges}
              isActiveSessionFocused={activeFocusGroupSet.has(group.id)}
              activeFocusSessionName={activeFocusSession?.name ?? "Default"}
              isDimmed={isDimmed}
              isDropTarget={dropTargetGroupId === group.id}
              isDetachSource={Boolean(draggingMember?.detaching && draggingMember.groupId === group.id)}
              minWidth={layout?.minWidth}
              minHeight={layout?.minHeight}
              isStacked={layout?.isStacked ?? false}
              activeAgentPresence={activeAgentPresence[group.id]}
              onSelect={() => selectGroup(group.id)}
              onBringToFront={() => {
                if (isReadOnlyEditor) return;
                const maxZ = Math.max(0, ...groups.map((g) => g.zIndex));
                const isTiedAtTop = groups.some((g) => g.id !== group.id && g.zIndex === maxZ);
                if (group.zIndex < maxZ || (group.zIndex === maxZ && isTiedAtTop)) {
                  const nextZ = maxZ + 1;
                  if (nextZ > group.zIndex) {
                    updateGroupLocal(group.id, { zIndex: nextZ });
                    void persistGroupPatch(group.id, { bringToFront: true });
                  }
                }
              }}
              onLocalMoveWithMembers={(nextX, nextY, dx, dy) =>
                moveGroupAndMembersLocal(group.id, nextX, nextY, dx, dy)
              }
              onLocalPatch={(patch) => updateGroupLocal(group.id, patch)}
              onPersistPatch={(patch) => void persistGroupPatch(group.id, patch)}
              onFitToMembers={() => void persistGroupPatch(group.id, { fitToMembers: true })}
              onToggleCollapse={() => void toggleGroupCollapse(group.id)}
              onToggleFocus={() => void toggleFocusItems({ groupIds: [group.id], mode: "toggle" })}
              onUngroup={() => void deleteGroup(group.id, false)}
              onOpenContextModal={() => setContextEditorTarget({ kind: "group", id: group.id })}
              onInteractionChange={setIsInteracting}
            />
          );
        })}

        {/* Canvas Nodes (members of collapsed groups are completely unmounted for 0 GPU cost!) */}
        {uncollapsedNodes.map((node) => {
          const nodeBadges = focusBadgesByNode.get(node.id) ?? [];
          const isNodeInDimTarget =
            focusNodeSet.has(node.id) || Boolean(node.groupId && focusGroupSet.has(node.groupId));
          const isDimmed = focusSpotlightDim && hasAnyFocus && !isNodeInDimTarget;
          const isNodeInActiveSession =
            activeFocusNodeSet.has(node.id) || Boolean(node.groupId && activeFocusGroupSet.has(node.groupId));
          const shouldMountLive =
            node.type === "web-preview" ? previewRenderPlan.liveIds.has(node.id) : false;
          const snapshotReason =
            node.type === "web-preview" ? (previewRenderPlan.reasonById.get(node.id) ?? null) : null;
          const memberSlot = memberRenderSlots.get(node.id)?.slot;
          const isDraggingThisMember = draggingMember?.id === node.id;
          const renderPosition = isDraggingThisMember
            ? { x: draggingMember.x, y: draggingMember.y }
            : memberSlot
              ? { x: memberSlot.x, y: memberSlot.y }
              : undefined;
          const stackDepth =
            memberSlot && memberSlot.stackFactor > 0.04 && !isDraggingThisMember
              ? {
                  index: memberSlot.stackIndex,
                  count: memberSlot.stackCount,
                  factor: memberSlot.stackFactor,
                }
              : undefined;
          const zIndexOverride = isDraggingThisMember
            ? 900
            : memberSlot && memberSlot.stackFactor > 0.04
              ? memberSlot.stackZIndex
              : undefined;

          return (
            <CanvasNodeCard
              key={`${boardKey}:${node.id}`}
              node={node}
              threads={threadsByNode.get(node.id) ?? []}
              zoom={viewport.zoom}
              tool={effectiveHand ? "hand" : tool}
              selected={selectedNodeSet.has(node.id)}
              isFocused={nodeBadges.length > 0}
              focusBadges={nodeBadges}
              isActiveSessionFocused={isNodeInActiveSession}
              activeFocusSessionName={activeFocusSession?.name ?? "Default"}
              isDimmed={isDimmed}
              showPins={showPins}
              activeThreadId={activeThreadId}
              draftPoint={
                draftPin?.anchor.kind === "node-point" && draftPin.anchor.nodeId === node.id
                  ? { nx: draftPin.anchor.nx, ny: draftPin.anchor.ny }
                  : null
              }
              shouldMountLive={shouldMountLive}
              isNavigating={isNavigating}
              snapshotReason={snapshotReason}
              videoSeekRequest={
                node.type === "video" && videoSeekRequest?.nodeId === node.id
                  ? videoSeekRequest
                  : null
              }
              isCropping={node.type === "image" && croppingNodeId === node.id}
              renderPosition={renderPosition}
              stackDepth={stackDepth}
              zIndexOverride={zIndexOverride}
              activeAgentPresence={activeAgentPresence[node.id]}
              onStartCrop={() => setCroppingNodeId(node.id)}
              onExitCrop={() => setCroppingNodeId(null)}
              onSelect={(additive) => selectNode(node.id, additive)}
              onBringToFront={() => {
                const maxZ = Math.max(0, ...nodes.map((n) => n.zIndex));
                const isTiedAtTop = nodes.some((n) => n.id !== node.id && n.zIndex === maxZ);
                if (node.zIndex < maxZ || (node.zIndex === maxZ && isTiedAtTop)) {
                  updateNodeLocal(node.id, { zIndex: maxZ + 1 });
                  if (memberSlot && memberSlot.stackFactor > 0.04) {
                    void persistNodePatch(node.id, { bringToFront: true });
                  }
                }
              }}
              onLocalPatch={(patch) => updateNodeLocal(node.id, patch)}
              onPersistPatch={(patch) => {
                void persistNodePatch(node.id, patch);
                if (
                  node.groupId &&
                  (patch.width !== undefined ||
                    patch.height !== undefined ||
                    patch.x !== undefined ||
                    patch.y !== undefined)
                ) {
                  const parentGroup = groups.find((g) => g.id === node.groupId);
                  if (parentGroup && !parentGroup.collapsed && !groupLayouts.get(parentGroup.id)?.isStacked) {
                    const expanded = expandGroupBoundsToFitNode(parentGroup, {
                      ...node,
                      ...(typeof patch.x === "number" ? { x: patch.x } : {}),
                      ...(typeof patch.y === "number" ? { y: patch.y } : {}),
                      ...(typeof patch.width === "number" ? { width: patch.width } : {}),
                      ...(typeof patch.height === "number" ? { height: patch.height } : {}),
                    });
                    if (expanded) {
                      updateGroupLocal(parentGroup.id, expanded);
                      void persistGroupPatch(parentGroup.id, expanded);
                    }
                  }
                }
              }}
              onDragMove={handleNodeDragMove}
              onDragEnd={handleNodeDragEnd}
              onDragCancel={handleNodeDragCancel}
              onDelete={() => void deleteNode(node.id)}
              onToggleFocus={() => void toggleFocusItems({ nodeIds: [node.id], mode: "toggle" })}
              onInteractiveChange={handleInteractiveChange}
              onHoverChange={handleHoverChange}
              onPinClick={(threadId) => {
                selectNode(node.id);
                setActiveThread(threadId);
              }}
              onDropPin={(nx, ny, timestamp) => {
                selectNode(node.id);
                setDraftPin({
                  anchor: {
                    kind: "node-point",
                    nodeId: node.id,
                    nx,
                    ny,
                    ...(timestamp !== undefined ? { timestamp } : {}),
                  },
                });
              }}
              onSwitchToComment={() => setTool("comment")}
              onSwitchToSelect={() => setTool("select")}
              onOpenContextModal={() => setContextEditorTarget({ kind: "node", id: node.id })}
              onInteractionChange={setIsInteracting}
            />
          );
        })}

        {/* Freeform Canvas Pins */}
        {showPins &&
          canvasThreads.map((thread) => {
            if (thread.anchor.kind !== "canvas-point") return null;
            return (
              <div
                key={`${boardKey}:${thread.id}`}
                style={{ left: thread.anchor.x, top: thread.anchor.y, zIndex: 999 }}
                className="absolute"
              >
                <CommentPin
                  thread={thread}
                  active={activeThreadId === thread.id}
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

      {/* Floating Multi-Selection Action Pill (when 2+ items selected) */}
      {selectedNodeIds.length >= 2 && (
        <div
          data-testid="multi-select-bar"
          onPointerDown={(e) => e.stopPropagation()}
          className="fixed bottom-20 left-1/2 z-35 flex max-w-[calc(100%-16px)] -translate-x-1/2 flex-wrap items-center justify-center gap-1.5 rounded-2xl border border-slate-200/90 bg-slate-900/95 px-3 py-1.5 text-xs font-medium text-white shadow-xl backdrop-blur-md dark:border-transparent dark:bg-[#1e2025]/96 dark:shadow-[0_10px_30px_rgba(0,0,0,0.52)]"
        >
          <span className="px-1.5 text-[11px] font-semibold text-slate-300">
            {selectedNodeIds.length} selected
          </span>
          <div className="h-4 w-px bg-slate-700 dark:bg-white/[0.08]" />
          <button
            type="button"
            onClick={() => void createGroupFromSelection()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-indigo-500 transition-colors cursor-pointer dark:bg-[#32353f] dark:hover:bg-[#3c404d]"
          >
            <FolderPlus className="h-3.5 w-3.5" />
            <span>Group</span>
            <kbd className="rounded bg-indigo-500/80 px-1 text-[10px] dark:bg-white/12">⌘G</kbd>
          </button>
          <button
            type="button"
            onClick={() => void focusCurrentSelection(false)}
            className="inline-flex items-center gap-1.5 rounded-xl bg-amber-500 px-2.5 py-1 text-xs font-semibold text-white hover:bg-amber-400 transition-colors cursor-pointer dark:bg-[#32353f] dark:text-[#eceef2] dark:hover:bg-[#3c404d]"
          >
            <Crosshair className="h-3.5 w-3.5 dark:text-amber-400" />
            <span>Focus for Agent</span>
            <kbd className="rounded bg-amber-600/60 px-1 text-[10px] dark:bg-white/12">F</kbd>
          </button>
          <button
            type="button"
            onClick={() => void deleteSelectedNodes()}
            title="Delete selected items"
            className="rounded-xl p-1.5 text-slate-300 hover:bg-rose-600 hover:text-white transition-colors cursor-pointer"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Empty Canvas Onboarding Hint */}
      {isEmpty && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-6">
          <div className="pointer-events-auto max-w-md rounded-3xl border border-slate-200/90 bg-white/90 p-7 text-center shadow-xl shadow-slate-900/5 backdrop-blur-md dark:border-transparent dark:bg-[#1e2025]/96 dark:shadow-[0_14px_40px_rgba(0,0,0,0.5)]">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-50 text-indigo-600 dark:bg-[#2a2d36] dark:text-[#d8dce4]">
              <ImagePlus className="h-6 w-6" />
            </div>
            <h2 className="mt-4 text-lg font-semibold text-slate-900">
              Share visual design intent with your agent
            </h2>
            <p className="mt-1.5 text-sm leading-relaxed text-slate-500">
              Drop, upload, or paste (
              <kbd className="rounded bg-slate-100 px-1.5 py-0.5 text-xs font-medium text-slate-700 dark:bg-[#2a2d36] dark:text-[#eceef2]">
                ⌘V
              </kbd>
              ) reference images or videos onto the canvas, group related screens, or press{" "}
              <kbd className="rounded bg-slate-100 px-1.5 py-0.5 text-xs font-medium text-slate-700 dark:bg-[#2a2d36] dark:text-[#eceef2]">
                F
              </kbd>{" "}
              to spotlight items for the agent.
            </p>
            <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
              <button
                type="button"
                onClick={onRequestFileUpload}
                className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-medium text-white shadow-sm hover:bg-indigo-700 transition-colors cursor-pointer dark:bg-[#363a45] dark:text-[#f5f6f8] dark:hover:bg-[#414654] dark:shadow-none"
              >
                <ImagePlus className="h-4 w-4" />
                Add Image
              </button>
              <button
                type="button"
                onClick={onRequestVideoUpload}
                className="inline-flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50 transition-colors cursor-pointer dark:border-transparent dark:bg-[#272a32] dark:text-[#dfe2e8] dark:hover:bg-[#313540]"
              >
                <Film className="h-4 w-4 text-rose-600 dark:text-[#aeb3be]" />
                Add Video
              </button>
              <button
                type="button"
                onClick={() => setWebPreviewModalOpen(true)}
                className="inline-flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50 transition-colors cursor-pointer dark:border-transparent dark:bg-[#272a32] dark:text-[#dfe2e8] dark:hover:bg-[#313540]"
              >
                <Globe className="h-4 w-4 text-indigo-600 dark:text-[#aeb3be]" />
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
                className="inline-flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50 transition-colors cursor-pointer dark:border-transparent dark:bg-[#272a32] dark:text-[#dfe2e8] dark:hover:bg-[#313540]"
              >
                <StickyNote className="h-4 w-4 text-amber-500 dark:text-[#aeb3be]" />
                Add Note
              </button>
            </div>
            <div className="mt-4 flex items-center justify-center gap-4 text-[11px] text-slate-400">
              <span className="inline-flex items-center gap-1">
                <MessageSquarePlus className="h-3.5 w-3.5" /> Press C to pin comments
              </span>
              <span>⌘G to group · F to focus</span>
            </div>
          </div>
        </div>
      )}

      {/* Screen-Space Floating Comment Popover */}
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
          onSubmitNew={async (body) => Boolean(await submitDraftPin(body))}
          onReply={replyThread}
          onToggleStatus={setThreadStatus}
          onDelete={deleteThread}
        />
      )}
    </div>
  );
}
