import { memo, useEffect, useRef, useState } from "react";
import { AlertTriangle, ExternalLink, Play, RefreshCw, Snowflake } from "lucide-react";
import type { WebPreviewNode } from "../../shared/types";
import { fetchPreviewSrcDoc, getNodeSnapshotUrl } from "../api/client";
import { useResolvedAssetState, withBoardQuery } from "../api/assetCache";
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
  const serverPort = useCanvasStore((s) => s.orcaContext?.serverPort);
  const configuredPort = useCanvasStore((s) => s.orcaContext?.configuredPort);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [iframeLoaded, setIframeLoaded] = useState(false);
  const [snapshotLoaded, setSnapshotLoaded] = useState(false);
  const [snapshotFailed, setSnapshotFailed] = useState(false);
  const [localRefreshNonce, setLocalRefreshNonce] = useState(0);
  const [srcDocHtml, setSrcDocHtml] = useState<string | null>(null);
  const [srcDocError, setSrcDocError] = useState<string | null>(null);
  const [srcDocRetryNonce, setSrcDocRetryNonce] = useState(0);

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
  const needsSrcDocFallback = isHtmlInIsolatedFrame && effectiveMountLive && Boolean(srcDocError);
  const shouldFetchSnapshot =
    !effectiveMountLive || Boolean(effectiveRefreshNonce) || needsSrcDocFallback;
  const snapshotState = useResolvedAssetState(shouldFetchSnapshot ? rawSnapshotUrl : null);
  const resolvedSnapshotUrl = snapshotState.url;
  const isSnapshotError = snapshotFailed || snapshotState.status === "error";

  // Fetch inline HTML srcDoc with /assets/* inlined when running inside Orca's zero-network editor frame
  useEffect(() => {
    if (!isHtmlInIsolatedFrame || !effectiveMountLive) {
      setSrcDocHtml(null);
      setSrcDocError(null);
      return;
    }
    let cancelled = false;
    setSrcDocError(null);
    fetchPreviewSrcDoc(node.id)
      .then((res) => {
        if (!cancelled) {
          setSrcDocHtml(res.html);
          setSrcDocError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setSrcDocHtml(null);
          setSrcDocError(
            err instanceof Error && err.message.trim()
              ? err.message
              : "Failed to load isolated HTML preview",
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [isHtmlInIsolatedFrame, effectiveMountLive, node.id, node.revision, srcDocRetryNonce]);

  // Reset loaded state when source revision changes or iframe unmounts
  useEffect(() => {
    setIframeLoaded(false);
  }, [node.id, node.revision, iframeSrc, effectiveMountLive, srcDocHtml]);

  useEffect(() => {
    setSnapshotLoaded(false);
    setSnapshotFailed(false);
  }, [rawSnapshotUrl]);

  const handleRetryBake = () => {
    setSnapshotFailed(false);
    setLocalRefreshNonce((n) => n + 1);
    snapshotState.retry();
  };

  const handleRetrySrcDoc = () => {
    setSrcDocError(null);
    setSrcDocRetryNonce((n) => n + 1);
  };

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

  const isSameOrWorkerOriginUrl = (() => {
    if (node.source.kind !== "url" || typeof window === "undefined") return false;
    try {
      const parsed = new URL(node.source.url, window.location.href);
      if (parsed.origin === window.location.origin) return true;
      const host = parsed.hostname.toLowerCase();
      const isLoopback =
        host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
      if (isLoopback) {
        const workerPorts = new Set<string>();
        if (serverPort) workerPorts.add(String(serverPort));
        if (configuredPort) workerPorts.add(String(configuredPort));
        if (window.location.port) workerPorts.add(window.location.port);
        if (workerPorts.size === 0) workerPorts.add("4310");
        const effectivePort = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
        if (workerPorts.has(effectivePort)) return true;
      }
      return false;
    } catch {
      // Fail closed if URL cannot be parsed
      return true;
    }
  })();

  // Never grant allow-same-origin to inline HTML prototypes or URLs targeting the current origin
  // or loopback canvas worker port so embedded scripts cannot access window.parent or bridge state.
  const iframeSandbox =
    node.source.kind === "html" || isSameOrWorkerOriginUrl
      ? isHtmlInIsolatedFrame
        ? "allow-scripts allow-forms allow-modals"
        : "allow-scripts allow-forms allow-popups allow-modals"
      : "allow-scripts allow-forms allow-popups allow-modals allow-same-origin";

  return (
    <div
      data-preview-state={effectiveMountLive ? "live" : "baked"}
      className="relative h-full w-full overflow-clip rounded-[11px] bg-white"
    >
      {/* Baked Static Snapshot Layer (zero GPU/WebGL cost when sleeping, frozen, zoomed out, loading, or fallback) */}
      {showSnapshotLayer && shouldFetchSnapshot && resolvedSnapshotUrl && !isSnapshotError && (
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

      {/* Subtle loading placeholder or recoverable error state while baked snapshot is active */}
      {!effectiveMountLive && !snapshotLoaded && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-gradient-to-br from-slate-50 to-slate-100 px-4 text-center">
          {isSnapshotError ? (
            <>
              <AlertTriangle className="h-4 w-4 text-amber-600" />
              <span className="text-xs font-medium text-slate-700">
                {isUrlInIsolatedFrame ? "Live URL snapshot unavailable" : "Snapshot failed to load"}
              </span>
              {snapshotState.error && (
                <span className="max-w-60 truncate text-[10px] text-slate-500" title={snapshotState.error}>
                  {snapshotState.error}
                </span>
              )}
              <div className="flex flex-wrap items-center justify-center gap-1.5">
                <button
                  type="button"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleRetryBake();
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
                  <span>Open in Live Browser</span>
                </button>
                {!isUrlInIsolatedFrame && onWakeLive && (
                  <button
                    type="button"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      onWakeLive();
                    }}
                    className="pointer-events-auto inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-[11px] font-semibold text-indigo-700 shadow-xs hover:bg-indigo-100 cursor-pointer"
                  >
                    <Play className="h-3 w-3" />
                    <span>Wake Live</span>
                  </button>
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

      {/* Isolated HTML srcDoc loading / error fallback panel (when no baked fallback image is displayed) */}
      {isHtmlInIsolatedFrame && effectiveMountLive && srcDocHtml === null && !snapshotLoaded && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-gradient-to-br from-slate-50 to-slate-100 px-4 text-center">
          {srcDocError ? (
            <>
              <AlertTriangle className="h-4 w-4 text-amber-600" />
              <span className="text-xs font-medium text-slate-700">Preview failed to load</span>
              <span className="max-w-60 truncate text-[10px] text-slate-500" title={srcDocError}>
                {srcDocError}
              </span>
              <div className="flex flex-wrap items-center justify-center gap-1.5">
                <button
                  type="button"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleRetrySrcDoc();
                  }}
                  className="pointer-events-auto inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 shadow-xs hover:bg-slate-50 cursor-pointer"
                >
                  <RefreshCw className="h-3 w-3" />
                  <span>Retry</span>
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
                  <span>Open in Live Browser</span>
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="h-5 w-5 animate-spin rounded-full border-2 border-slate-300 border-t-indigo-600" />
              <span className="text-[11px] font-medium text-slate-500">Loading preview…</span>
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

      {/* When isolated inline HTML failed and fell back to a baked snapshot, offer 1-click Retry & Live Browser */}
      {needsSrcDocFallback && snapshotLoaded && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          className="pointer-events-auto absolute bottom-2 right-2 z-20 flex items-center gap-1 rounded-full bg-slate-900/85 px-2 py-0.5 text-[10px] font-semibold text-white shadow-sm backdrop-blur-xs"
        >
          <span className="text-amber-300">Fallback</span>
          <span className="text-white/30">·</span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              handleRetrySrcDoc();
            }}
            title={srcDocError ?? "Retry loading isolated preview"}
            className="inline-flex items-center gap-1 rounded-full px-1 py-0.5 hover:bg-white/15 cursor-pointer"
          >
            <RefreshCw className="h-2.5 w-2.5 text-sky-300" />
            <span>Retry</span>
          </button>
          <span className="text-white/30">·</span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              void openInOrcaBrowser();
            }}
            title="Open this board in Orca Embedded Browser"
            className="inline-flex items-center gap-1 rounded-full px-1 py-0.5 text-emerald-300 hover:bg-white/15 cursor-pointer"
          >
            <ExternalLink className="h-2.5 w-2.5" />
            <span>Live Browser</span>
          </button>
        </div>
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
              handleRetryBake();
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
