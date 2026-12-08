import { memo, useEffect, useRef, useState } from "react";
import { ExternalLink, Play, RefreshCw, Snowflake } from "lucide-react";
import type { WebPreviewNode } from "../../shared/types";
import { fetchPreviewSrcDoc, getNodeSnapshotUrl } from "../api/client";
import { useResolvedAssetUrl, withBoardQuery } from "../api/assetCache";
import { isOrcaIsolatedFrame } from "../runtime/env";
import { useCanvasStore } from "../store/useCanvasStore";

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
  const openInOrcaBrowser = useCanvasStore((s) => s.openInOrcaBrowser);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [iframeLoaded, setIframeLoaded] = useState(false);
  const [snapshotLoaded, setSnapshotLoaded] = useState(false);
  const [snapshotFailed, setSnapshotFailed] = useState(false);
  const [localRefreshNonce, setLocalRefreshNonce] = useState(0);
  const [srcDocHtml, setSrcDocHtml] = useState<string | null>(null);

  const isolated = isOrcaIsolatedFrame();
  // In Orca's zero-network Custom Editor frame, external/localhost URLs cannot load in live iframes;
  // we display headless-Chrome baked PNG snapshots instead (with a 1-click Live Browser handoff).
  const isUrlInIsolatedFrame = isolated && node.source.kind === "url";
  const isHtmlInIsolatedFrame = isolated && node.source.kind === "html";
  const effectiveMountLive = shouldMountLive && !isUrlInIsolatedFrame;

  const isResponsive = node.viewportPreset === "responsive";
  const virtualW = isResponsive ? Math.max(200, Math.round(node.width)) : Math.max(240, node.viewportWidth);
  const virtualH = isResponsive ? Math.max(160, Math.round(node.height)) : Math.max(200, node.viewportHeight);

  const scaleX = node.width / virtualW;
  const scaleY = node.height / virtualH;

  const iframeSrc =
    node.source.kind === "url"
      ? node.source.url
      : withBoardQuery(`/previews/${encodeURIComponent(node.id)}?rev=${node.revision}`);

  const effectiveRefreshNonce = (snapshotRefreshNonce ?? 0) + localRefreshNonce;
  const rawSnapshotUrl = getNodeSnapshotUrl(node, effectiveRefreshNonce || undefined);
  const shouldFetchSnapshot = !effectiveMountLive || Boolean(effectiveRefreshNonce);
  const resolvedSnapshotUrl = useResolvedAssetUrl(shouldFetchSnapshot ? rawSnapshotUrl : null);

  // Fetch inline HTML srcDoc with /assets/* inlined when running inside Orca's zero-network editor frame
  useEffect(() => {
    if (!isHtmlInIsolatedFrame || !effectiveMountLive) {
      setSrcDocHtml(null);
      return;
    }
    let cancelled = false;
    fetchPreviewSrcDoc(node.id)
      .then((res) => {
        if (!cancelled) setSrcDocHtml(res.html);
      })
      .catch(() => {
        if (!cancelled) setSrcDocHtml(null);
      });
    return () => {
      cancelled = true;
    };
  }, [isHtmlInIsolatedFrame, effectiveMountLive, node.id, node.revision]);

  // Reset loaded state when source revision changes or iframe unmounts
  useEffect(() => {
    setIframeLoaded(false);
  }, [node.id, node.revision, iframeSrc, effectiveMountLive, srcDocHtml]);

  useEffect(() => {
    setSnapshotLoaded(false);
    setSnapshotFailed(false);
  }, [rawSnapshotUrl]);

  // Zero-reload pause/resume bridge for inline HTML/WebGL previews during pan/zoom gestures
  useEffect(() => {
    if (!effectiveMountLive || !iframeLoaded) return;
    try {
      iframeRef.current?.contentWindow?.postMessage(
        { type: "design-canvas:set-active", active: !isNavigating },
        "*",
      );
    } catch {
      // Ignore cross-origin postMessage restrictions
    }
  }, [effectiveMountLive, iframeLoaded, isNavigating]);

  const showSnapshotLayer = !effectiveMountLive || !iframeLoaded;

  const isSameOriginUrl = (() => {
    if (node.source.kind !== "url" || typeof window === "undefined") return false;
    try {
      return new URL(node.source.url, window.location.href).origin === window.location.origin;
    } catch {
      return false;
    }
  })();

  // Never grant allow-same-origin to inline HTML prototypes or self-pointing URLs so embedded scripts
  // cannot access window.parent DOM or loopback Orca bridge credentials.
  const iframeSandbox =
    node.source.kind === "html" || isSameOriginUrl
      ? isHtmlInIsolatedFrame
        ? "allow-scripts allow-forms allow-modals"
        : "allow-scripts allow-forms allow-popups allow-modals"
      : "allow-scripts allow-forms allow-popups allow-modals allow-same-origin";

  return (
    <div
      data-preview-state={effectiveMountLive ? "live" : "baked"}
      className="relative h-full w-full overflow-clip rounded-[11px] bg-white"
    >
      {/* Baked Static Snapshot Layer (zero GPU/WebGL cost when sleeping, frozen, zoomed out, loading, or URL in isolated frame) */}
      {showSnapshotLayer && shouldFetchSnapshot && resolvedSnapshotUrl && !snapshotFailed && (
        <img
          src={resolvedSnapshotUrl}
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
      {!effectiveMountLive && !snapshotLoaded && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-gradient-to-br from-slate-50 to-slate-100 px-4 text-center">
          {snapshotFailed ? (
            <>
              <span className="text-xs font-medium text-slate-600">
                {isUrlInIsolatedFrame ? "Live URL snapshot unavailable" : "Preview paused"}
              </span>
              <div className="flex items-center gap-1.5">
                {isUrlInIsolatedFrame ? (
                  <>
                    <button
                      type="button"
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        setLocalRefreshNonce((n) => n + 1);
                      }}
                      className="pointer-events-auto inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 shadow-xs hover:bg-slate-50 cursor-pointer"
                    >
                      <RefreshCw className="h-3 w-3" />
                      <span>Retry Bake</span>
                    </button>
                    <button
                      type="button"
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        void openInOrcaBrowser();
                      }}
                      className="pointer-events-auto inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white shadow-xs hover:bg-indigo-700 cursor-pointer"
                    >
                      <ExternalLink className="h-3 w-3" />
                      <span>Open Live Browser</span>
                    </button>
                  </>
                ) : (
                  onWakeLive && (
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
                  )
                )}
              </div>
            </>
          ) : (
            <>
              <div className="h-5 w-5 animate-spin rounded-full border-2 border-slate-300 border-t-indigo-600" />
              <span className="text-[11px] font-medium text-slate-500">Baking snapshot…</span>
            </>
          )}
        </div>
      )}

      {/* Live Iframe Layer (unmounted completely when off-screen, frozen, eco-sleeping, zoomed out, or URL in isolated frame) */}
      {effectiveMountLive && (!isHtmlInIsolatedFrame || srcDocHtml !== null) && (
        <iframe
          ref={iframeRef}
          key={`${node.id}-${node.revision}-${isHtmlInIsolatedFrame ? "srcdoc" : "src"}`}
          title={node.title}
          src={isHtmlInIsolatedFrame ? undefined : iframeSrc}
          srcDoc={isHtmlInIsolatedFrame ? (srcDocHtml ?? undefined) : undefined}
          onLoad={() => setIframeLoaded(true)}
          sandbox={iframeSandbox}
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

      {/* In Isolated Custom Editor, URL previews offer 1-click refresh & handoff to Orca Live Browser */}
      {isUrlInIsolatedFrame && snapshotLoaded && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          className="pointer-events-auto absolute bottom-2 right-2 z-20 flex items-center gap-1 rounded-full bg-slate-900/80 px-2 py-0.5 text-[10px] font-semibold text-white shadow-sm backdrop-blur-xs"
        >
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setLocalRefreshNonce((n) => n + 1);
            }}
            title="Refresh headless-Chrome snapshot"
            className="inline-flex items-center gap-1 rounded-full px-1 py-0.5 hover:bg-white/15 cursor-pointer"
          >
            <RefreshCw className="h-2.5 w-2.5 text-sky-300" />
            <span>Refresh</span>
          </button>
          <span className="text-white/30">·</span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              void openInOrcaBrowser();
            }}
            title="Open this board in Orca Embedded Browser for live clicking & scrolling"
            className="inline-flex items-center gap-1 rounded-full px-1 py-0.5 text-emerald-300 hover:bg-white/15 cursor-pointer"
          >
            <ExternalLink className="h-2.5 w-2.5" />
            <span>Interact Live</span>
          </button>
        </div>
      )}

      {/* Compact Baked Status Pill (subtle, bottom-right) */}
      {!effectiveMountLive && !isUrlInIsolatedFrame && snapshotLoaded && snapshotReason && snapshotReason !== "offscreen" && (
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
