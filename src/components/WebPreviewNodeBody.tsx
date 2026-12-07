import { memo, useEffect, useRef, useState } from "react";
import { Play, Snowflake } from "lucide-react";
import type { WebPreviewNode } from "../../shared/types";
import { getNodeSnapshotUrl } from "../api/client";

interface WebPreviewNodeBodyProps {
  node: WebPreviewNode;
  interactive: boolean;
  shouldMountLive: boolean;
  isNavigating: boolean;
  snapshotReason: "frozen" | "eco" | "lod" | "budget" | "offscreen" | null;
  snapshotRefreshNonce?: number;
  onWakeLive?: () => void;
}

export const WebPreviewNodeBody = memo(function WebPreviewNodeBody({
  node,
  interactive,
  shouldMountLive,
  isNavigating,
  snapshotReason,
  snapshotRefreshNonce,
  onWakeLive,
}: WebPreviewNodeBodyProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [iframeLoaded, setIframeLoaded] = useState(false);
  const [snapshotLoaded, setSnapshotLoaded] = useState(false);
  const [snapshotFailed, setSnapshotFailed] = useState(false);

  const isResponsive = node.viewportPreset === "responsive";
  const virtualW = isResponsive ? Math.max(200, Math.round(node.width)) : Math.max(240, node.viewportWidth);
  const virtualH = isResponsive ? Math.max(160, Math.round(node.height)) : Math.max(200, node.viewportHeight);

  const scaleX = node.width / virtualW;
  const scaleY = node.height / virtualH;

  const iframeSrc =
    node.source.kind === "url"
      ? node.source.url
      : `/previews/${encodeURIComponent(node.id)}?rev=${node.revision}`;

  const snapshotUrl = getNodeSnapshotUrl(node, snapshotRefreshNonce);

  // Reset loaded state when source revision changes or iframe unmounts
  useEffect(() => {
    setIframeLoaded(false);
  }, [node.id, node.revision, iframeSrc, shouldMountLive]);

  useEffect(() => {
    setSnapshotLoaded(false);
    setSnapshotFailed(false);
  }, [snapshotUrl]);

  // Zero-reload pause/resume bridge for inline HTML/WebGL previews during pan/zoom gestures
  useEffect(() => {
    if (!shouldMountLive || !iframeLoaded) return;
    try {
      iframeRef.current?.contentWindow?.postMessage(
        { type: "design-canvas:set-active", active: !isNavigating },
        "*",
      );
    } catch {
      // Ignore cross-origin postMessage restrictions
    }
  }, [shouldMountLive, iframeLoaded, isNavigating]);

  const showSnapshotLayer = !shouldMountLive || !iframeLoaded;
  const shouldFetchSnapshot = !shouldMountLive || Boolean(snapshotRefreshNonce);

  return (
    <div
      data-preview-state={shouldMountLive ? "live" : "baked"}
      className="relative h-full w-full overflow-clip rounded-[11px] bg-white"
    >
      {/* Baked Static Snapshot Layer (zero GPU/WebGL cost when sleeping, frozen, zoomed out, or loading) */}
      {showSnapshotLayer && shouldFetchSnapshot && !snapshotFailed && (
        <img
          src={snapshotUrl}
          alt={`${node.title} snapshot`}
          draggable={false}
          decoding="async"
          onLoad={() => setSnapshotLoaded(true)}
          onError={() => setSnapshotFailed(true)}
          className={`absolute inset-0 h-full w-full object-fill pointer-events-none select-none transition-opacity duration-150 ${
            snapshotLoaded ? "opacity-100" : "opacity-0"
          }`}
        />
      )}

      {/* Subtle loading placeholder while first snapshot bakes */}
      {!shouldMountLive && !snapshotLoaded && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-gradient-to-br from-slate-50 to-slate-100 px-4 text-center">
          {snapshotFailed ? (
            <>
              <span className="text-xs font-medium text-slate-600">Preview paused</span>
              {onWakeLive && (
                <button
                  type="button"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    onWakeLive();
                  }}
                  className="pointer-events-auto inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white shadow-xs hover:bg-indigo-700 cursor-pointer"
                >
                  <Play className="h-3 w-3" />
                  <span>Wake Live</span>
                </button>
              )}
            </>
          ) : (
            <>
              <div className="h-5 w-5 animate-spin rounded-full border-2 border-slate-300 border-t-indigo-600" />
              <span className="text-[11px] font-medium text-slate-500">Baking snapshot…</span>
            </>
          )}
        </div>
      )}

      {/* Live Iframe Layer (unmounted completely when off-screen, frozen, eco-sleeping, or zoomed out) */}
      {shouldMountLive && (
        <iframe
          ref={iframeRef}
          key={`${node.id}-${node.revision}`}
          title={node.title}
          src={iframeSrc}
          onLoad={() => setIframeLoaded(true)}
          sandbox="allow-scripts allow-forms allow-popups allow-modals allow-same-origin"
          style={{
            width: virtualW,
            height: virtualH,
            transform: `scale(${scaleX}, ${scaleY})`,
            transformOrigin: "0 0",
          }}
          className={`absolute left-0 top-0 block border-0 bg-white ${
            interactive ? "pointer-events-auto" : "pointer-events-none"
          }`}
        />
      )}

      {/* Compact Baked Status Pill (subtle, bottom-right, clickable to wake) */}
      {!shouldMountLive && snapshotLoaded && snapshotReason && snapshotReason !== "offscreen" && (
        <div className="pointer-events-none absolute bottom-2 right-2 z-10 flex items-center gap-1 rounded-full bg-slate-900/75 px-2 py-0.5 text-[10px] font-semibold text-white shadow-sm backdrop-blur-xs">
          <Snowflake className="h-2.5 w-2.5 text-sky-300" />
          <span>
            {snapshotReason === "frozen"
              ? "Frozen"
              : snapshotReason === "eco"
                ? "Eco Baked"
                : snapshotReason === "lod"
                  ? "Zoomed Out"
                  : "Auto-Baked"}
          </span>
        </div>
      )}

      {/* Pointer shield in Annotate/Select mode so dragging, zooming & pin drops work seamlessly */}
      {!interactive && <div className="absolute inset-0 bg-transparent" />}
    </div>
  );
});
