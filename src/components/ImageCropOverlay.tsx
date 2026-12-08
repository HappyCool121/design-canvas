import { useEffect, useMemo, useRef, useState } from "react";
import { Check, RotateCcw, X } from "lucide-react";
import type { ImageCrop, ImageNode } from "../../shared/types";
import { useResolvedAssetUrl } from "../api/assetCache";
import {
  FULL_IMAGE_CROP,
  MIN_CROP_FRACTION,
  getCroppedPixelRect,
  normalizeImageCrop,
} from "../../shared/crop";

interface ImageCropOverlayProps {
  node: ImageNode;
  zoom: number;
  onApply: (crop: ImageCrop | null) => void;
  onCancel: () => void;
  onInteractionChange: (active: boolean) => void;
}

type CropHandle = "nw" | "ne" | "sw" | "se" | "n" | "s" | "e" | "w" | "move";
type AspectPresetId = "free" | "orig" | "1:1" | "16:9" | "4:3" | "9:16";

const ASPECT_PRESETS: Array<{ id: AspectPresetId; label: string; ratio: number | null }> = [
  { id: "free", label: "Free", ratio: null },
  { id: "orig", label: "Orig", ratio: -1 },
  { id: "1:1", label: "1:1", ratio: 1 },
  { id: "16:9", label: "16:9", ratio: 16 / 9 },
  { id: "4:3", label: "4:3", ratio: 4 / 3 },
  { id: "9:16", label: "9:16", ratio: 9 / 16 },
];

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function round4(v: number): number {
  return Math.round(v * 10_000) / 10_000;
}

function fitCropToAspect(
  current: ImageCrop,
  targetPixelAspect: number,
  naturalWidth: number,
  naturalHeight: number,
): ImageCrop {
  // Normalized aspect ratio: width_norm / height_norm = targetPixelAspect * (naturalHeight / naturalWidth)
  const normRatio = targetPixelAspect * (naturalHeight / Math.max(1, naturalWidth));
  const cx = current.x + current.width / 2;
  const cy = current.y + current.height / 2;

  // Start from current crop bounds, shrinking the larger dimension to fit the ratio
  let nextW = current.width;
  let nextH = nextW / normRatio;
  if (nextH > current.height) {
    nextH = current.height;
    nextW = nextH * normRatio;
  }

  // Ensure it stays within [MIN, 1]
  if (nextW > 1) {
    nextW = 1;
    nextH = nextW / normRatio;
  }
  if (nextH > 1) {
    nextH = 1;
    nextW = nextH * normRatio;
  }

  nextW = clamp(nextW, MIN_CROP_FRACTION, 1);
  nextH = clamp(nextH, MIN_CROP_FRACTION, 1);

  const nextX = clamp(cx - nextW / 2, 0, 1 - nextW);
  const nextY = clamp(cy - nextH / 2, 0, 1 - nextH);

  return {
    x: round4(nextX),
    y: round4(nextY),
    width: round4(nextW),
    height: round4(nextH),
  };
}

export function ImageCropOverlay({
  node,
  zoom,
  onApply,
  onCancel,
  onInteractionChange,
}: ImageCropOverlayProps) {
  const initialCrop = useMemo(
    () => normalizeImageCrop(node.crop) ?? { ...FULL_IMAGE_CROP },
    [node.crop],
  );
  const [draft, setDraft] = useState<ImageCrop>(initialCrop);
  const [aspectPreset, setAspectPreset] = useState<AspectPresetId>("free");
  const activeGestureCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      activeGestureCleanupRef.current?.();
    };
  }, []);

  // Full uncropped image world dimensions & offset relative to the current node frame (0, 0)
  const fullW = node.width / initialCrop.width;
  const fullH = node.height / initialCrop.height;
  const offsetX = -initialCrop.x * fullW;
  const offsetY = -initialCrop.y * fullH;

  const naturalW = Math.max(1, node.naturalWidth);
  const naturalH = Math.max(1, node.naturalHeight);

  const lockedPixelAspect = useMemo(() => {
    const preset = ASPECT_PRESETS.find((p) => p.id === aspectPreset);
    if (!preset || preset.ratio === null) return null;
    return preset.ratio === -1 ? naturalW / naturalH : preset.ratio;
  }, [aspectPreset, naturalW, naturalH]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        onApply(normalizeImageCrop(draft));
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [draft, onApply, onCancel]);

  const startHandleDrag = (handle: CropHandle, e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();

    activeGestureCleanupRef.current?.();

    const activePointerId = e.pointerId;
    const captureTarget = e.currentTarget as HTMLElement | null;
    try {
      captureTarget?.setPointerCapture?.(activePointerId);
    } catch {
      // Ignore synthetic/unsupported pointer capture
    }

    const startClientX = e.clientX;
    const startClientY = e.clientY;
    const orig = { ...draft };
    const minNormW = clamp(48 / Math.max(1, fullW), MIN_CROP_FRACTION, 0.5);
    const minNormH = clamp(48 / Math.max(1, fullH), MIN_CROP_FRACTION, 0.5);
    const origPixelAspect = (orig.width * naturalW) / Math.max(1, orig.height * naturalH);

    onInteractionChange(true);

    let finished = false;

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      const dxNorm = (ev.clientX - startClientX) / (zoom * fullW);
      const dyNorm = (ev.clientY - startClientY) / (zoom * fullH);

      if (handle === "move") {
        const nextX = clamp(orig.x + dxNorm, 0, 1 - orig.width);
        const nextY = clamp(orig.y + dyNorm, 0, 1 - orig.height);
        setDraft({
          x: round4(nextX),
          y: round4(nextY),
          width: orig.width,
          height: orig.height,
        });
        return;
      }

      const movesW = handle.includes("w");
      const movesE = handle.includes("e");
      const movesN = handle.includes("n");
      const movesS = handle.includes("s");

      let left = orig.x;
      let right = orig.x + orig.width;
      let top = orig.y;
      let bottom = orig.y + orig.height;

      if (movesW) left = clamp(orig.x + dxNorm, 0, right - minNormW);
      if (movesE) right = clamp(orig.x + orig.width + dxNorm, left + minNormW, 1);
      if (movesN) top = clamp(orig.y + dyNorm, 0, bottom - minNormH);
      if (movesS) bottom = clamp(orig.y + orig.height + dyNorm, top + minNormH, 1);

      const effectivePixelAspect = lockedPixelAspect ?? (ev.shiftKey ? origPixelAspect : null);

      if (effectivePixelAspect) {
        const normRatio = effectivePixelAspect * (naturalH / naturalW);
        let w = right - left;
        let h = bottom - top;

        if (movesE || movesW) {
          h = w / normRatio;
          if (movesN) {
            top = bottom - h;
            if (top < 0) {
              top = 0;
              h = bottom;
              w = h * normRatio;
              if (movesW) left = right - w;
              else right = left + w;
            }
          } else {
            bottom = top + h;
            if (bottom > 1) {
              bottom = 1;
              h = 1 - top;
              w = h * normRatio;
              if (movesW) left = right - w;
              else right = left + w;
            }
          }
        } else if (movesN || movesS) {
          w = h * normRatio;
          const cx = (left + right) / 2;
          left = cx - w / 2;
          right = cx + w / 2;
          if (left < 0) {
            left = 0;
            right = Math.min(1, w);
          }
          if (right > 1) {
            right = 1;
            left = Math.max(0, 1 - w);
          }
          w = right - left;
          h = w / normRatio;
          if (movesN) top = Math.max(0, bottom - h);
          else bottom = Math.min(1, top + h);
        }
      }

      const finalW = clamp(right - left, minNormW, 1);
      const finalH = clamp(bottom - top, minNormH, 1);
      const finalX = clamp(left, 0, 1 - finalW);
      const finalY = clamp(top, 0, 1 - finalH);

      setDraft({
        x: round4(finalX),
        y: round4(finalY),
        width: round4(finalW),
        height: round4(finalH),
      });
    };

    const finishGesture = (canceled: boolean, isUnmount = false) => {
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
      if (canceled && !isUnmount) {
        setDraft(orig);
      }
      onInteractionChange(false);
    };

    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      finishGesture(false);
    };

    const onCancel = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      finishGesture(true);
    };

    const onLostCapture = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      finishGesture(true);
    };

    const onBlur = () => {
      finishGesture(true);
    };

    activeGestureCleanupRef.current = () => finishGesture(true, true);

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", onBlur);
    captureTarget?.addEventListener("lostpointercapture", onLostCapture);
  };

  const handleSelectAspect = (presetId: AspectPresetId) => {
    setAspectPreset(presetId);
    const preset = ASPECT_PRESETS.find((p) => p.id === presetId);
    if (!preset || preset.ratio === null) return;
    const ratio = preset.ratio === -1 ? naturalW / naturalH : preset.ratio;
    setDraft((prev) => fitCropToAspect(prev, ratio, naturalW, naturalH));
  };

  const pixelRect = getCroppedPixelRect(naturalW, naturalH, draft);
  const cropLeftPx = draft.x * fullW;
  const cropTopPx = draft.y * fullH;
  const cropWidthPx = draft.width * fullW;
  const cropHeightPx = draft.height * fullH;
  const isDraftFull = normalizeImageCrop(draft) === null;
  const resolvedSrc = useResolvedAssetUrl(node.assetUrl);

  return (
    <div
      data-crop-overlay={node.id}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      style={{
        left: offsetX,
        top: offsetY,
        width: fullW,
        height: fullH,
      }}
      className="absolute z-40 select-none"
    >
      {/* Full uncropped original image behind the mask */}
      <div className="relative h-full w-full overflow-hidden rounded-[11px] bg-slate-900 shadow-2xl ring-1 ring-slate-900/20">
        <img
          src={resolvedSrc}
          alt={node.title}
          draggable={false}
          className="h-full w-full object-fill pointer-events-none select-none"
        />

        {/* 4 translucent scrims outside the active crop rectangle */}
        <div
          style={{ left: 0, top: 0, width: "100%", height: `${draft.y * 100}%` }}
          className="pointer-events-none absolute bg-slate-950/60"
        />
        <div
          style={{
            left: 0,
            top: `${(draft.y + draft.height) * 100}%`,
            width: "100%",
            height: `${Math.max(0, 1 - draft.y - draft.height) * 100}%`,
          }}
          className="pointer-events-none absolute bg-slate-950/60"
        />
        <div
          style={{
            left: 0,
            top: `${draft.y * 100}%`,
            width: `${draft.x * 100}%`,
            height: `${draft.height * 100}%`,
          }}
          className="pointer-events-none absolute bg-slate-950/60"
        />
        <div
          style={{
            left: `${(draft.x + draft.width) * 100}%`,
            top: `${draft.y * 100}%`,
            width: `${Math.max(0, 1 - draft.x - draft.width) * 100}%`,
            height: `${draft.height * 100}%`,
          }}
          className="pointer-events-none absolute bg-slate-950/60"
        />
      </div>

      {/* Interactive Crop Frame */}
      <div
        data-crop-frame={node.id}
        onPointerDown={(e) => startHandleDrag("move", e)}
        style={{
          left: cropLeftPx,
          top: cropTopPx,
          width: cropWidthPx,
          height: cropHeightPx,
        }}
        className="absolute cursor-move border-2 border-white shadow-[0_0_0_1px_rgba(79,70,229,0.9),0_8px_24px_rgba(15,23,42,0.35)]"
      >
        {/* Rule-of-thirds gridlines */}
        <div className="pointer-events-none absolute inset-0">
          <div className="absolute left-1/3 top-0 h-full w-px bg-white/45" />
          <div className="absolute left-2/3 top-0 h-full w-px bg-white/45" />
          <div className="absolute left-0 top-1/3 h-px w-full bg-white/45" />
          <div className="absolute left-0 top-2/3 h-px w-full bg-white/45" />
        </div>

        {/* Corner Handles */}
        {(["nw", "ne", "sw", "se"] as const).map((corner) => {
          const posClass =
            corner === "nw"
              ? "-left-2 -top-2 cursor-nwse-resize"
              : corner === "ne"
                ? "-right-2 -top-2 cursor-nesw-resize"
                : corner === "sw"
                  ? "-bottom-2 -left-2 cursor-nesw-resize"
                  : "-bottom-2 -right-2 cursor-nwse-resize";
          return (
            <div
              key={corner}
              data-crop-handle={corner}
              onPointerDown={(e) => startHandleDrag(corner, e)}
              className={`absolute z-20 h-4 w-4 rounded-sm border-2 border-indigo-600 bg-white shadow-md ${posClass}`}
            />
          );
        })}

        {/* Side Edge Handles */}
        <div
          data-crop-handle="n"
          onPointerDown={(e) => startHandleDrag("n", e)}
          className="absolute -top-1.5 left-1/2 z-20 h-2.5 w-10 -translate-x-1/2 rounded-full border border-indigo-600 bg-white shadow-sm cursor-ns-resize"
        />
        <div
          data-crop-handle="s"
          onPointerDown={(e) => startHandleDrag("s", e)}
          className="absolute -bottom-1.5 left-1/2 z-20 h-2.5 w-10 -translate-x-1/2 rounded-full border border-indigo-600 bg-white shadow-sm cursor-ns-resize"
        />
        <div
          data-crop-handle="w"
          onPointerDown={(e) => startHandleDrag("w", e)}
          className="absolute -left-1.5 top-1/2 z-20 h-10 w-2.5 -translate-y-1/2 rounded-full border border-indigo-600 bg-white shadow-sm cursor-ew-resize"
        />
        <div
          data-crop-handle="e"
          onPointerDown={(e) => startHandleDrag("e", e)}
          className="absolute -right-1.5 top-1/2 z-20 h-10 w-2.5 -translate-y-1/2 rounded-full border border-indigo-600 bg-white shadow-sm cursor-ew-resize"
        />
      </div>

      {/* Floating Crop Action Toolbar (anchored below the full image frame) */}
      <div
        data-crop-toolbar={node.id}
        onPointerDown={(e) => e.stopPropagation()}
        style={{
          left: Math.max(0, cropLeftPx + cropWidthPx / 2),
          top: Math.max(fullH, cropTopPx + cropHeightPx) + 12,
        }}
        className="absolute z-50 flex -translate-x-1/2 flex-wrap items-center justify-center gap-1.5 whitespace-nowrap rounded-2xl border border-slate-200/95 bg-white/98 px-2.5 py-1.5 shadow-xl shadow-slate-900/18 backdrop-blur-md"
      >
        {/* Aspect Ratio Presets */}
        <div className="flex items-center rounded-lg bg-slate-100 p-0.5">
          {ASPECT_PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              data-crop-aspect={p.id}
              onClick={() => handleSelectAspect(p.id)}
              className={`rounded-md px-1.5 py-0.5 text-[10px] font-semibold transition-colors cursor-pointer ${
                aspectPreset === p.id
                  ? "bg-white text-indigo-600 shadow-2xs"
                  : "text-slate-500 hover:text-slate-800"
              }`}
            >
              {p.label}
            </button>
          ))}
        </div>

        <span
          data-crop-dimensions
          className="rounded-md bg-slate-100/80 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-600"
        >
          {pixelRect.width}×{pixelRect.height}
        </span>

        <button
          type="button"
          data-crop-reset
          disabled={isDraftFull}
          onClick={() => {
            setAspectPreset("free");
            setDraft({ ...FULL_IMAGE_CROP });
          }}
          title="Reset to full original image"
          className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
        >
          <RotateCcw className="h-3 w-3" />
          <span>Reset</span>
        </button>

        <button
          type="button"
          data-crop-cancel
          onClick={onCancel}
          title="Cancel cropping (Esc)"
          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50 cursor-pointer dark:border-transparent dark:bg-[#2a2d35] dark:text-[#d5d9e2] dark:hover:bg-[#353944]"
        >
          <X className="h-3 w-3" />
          <span>Cancel</span>
        </button>

        <button
          type="button"
          data-crop-apply
          onClick={() => onApply(normalizeImageCrop(draft))}
          title="Apply crop (Enter)"
          className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white shadow-xs hover:bg-indigo-700 cursor-pointer dark:bg-[#363a45] dark:text-[#f5f6f8] dark:shadow-none dark:hover:bg-[#434856]"
        >
          <Check className="h-3 w-3" />
          <span>Apply</span>
        </button>
      </div>
    </div>
  );
}
