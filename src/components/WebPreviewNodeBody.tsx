import { memo, useEffect, useRef, useState } from "react";
import { AlertTriangle, ExternalLink, Play, RefreshCw, Snowflake } from "lucide-react";
import type { WebPreviewNode } from "../../shared/types";
import { fetchPreviewSrcDoc, getNodeSnapshotUrl } from "../api/client";
import { openExternalOrSave, useResolvedAssetState, withBoardQuery } from "../api/assetCache";
import { isOrcaIsolatedFrame } from "../runtime/env";
import { useCanvasStore } from "../store/useCanvasStore";

export const MUR_READY_TIMEOUT_MS = 5_000;
export const CROSS_ORIGIN_URL_IFRAME_SANDBOX =
  "allow-scripts allow-forms allow-popups allow-downloads allow-same-origin allow-modals";
export const RESTRICTED_IFRAME_SANDBOX = "allow-scripts allow-forms allow-popups";

export function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.trim().toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1";
}

function getEffectivePort(parsed: URL): string {
  if (parsed.port) return parsed.port;
  return parsed.protocol === "https:" ? "443" : "80";
}

/**
 * Returns `true` (fail closed) if `rawUrl` is unparseable, uses a non-http(s) scheme,
 * matches the current canvas origin, or targets a loopback address on any known canvas server port.
 */
export function isCanvasOriginUrl(
  rawUrl: string,
  serverPort?: number | null,
  configuredPort?: number | null,
): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return true;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return true;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return true;
  }

  const canvasPorts = new Set<string>(["4310"]);
  if (typeof serverPort === "number" && Number.isInteger(serverPort) && serverPort > 0) {
    canvasPorts.add(String(serverPort));
  }
  if (typeof configuredPort === "number" && Number.isInteger(configuredPort) && configuredPort > 0) {
    canvasPorts.add(String(configuredPort));
  }

  if (typeof window !== "undefined" && window.location) {
    const locOrigin = window.location.origin;
    if (locOrigin && locOrigin !== "null" && parsed.origin === locOrigin) {
      return true;
    }
    const locProto = window.location.protocol;
    if (locProto === "http:" || locProto === "https:") {
      const locPort = window.location.port || (locProto === "https:" ? "443" : "80");
      if (locPort) canvasPorts.add(locPort);
    }
  }

  if (isLoopbackHostname(parsed.hostname)) {
    const targetPort = getEffectivePort(parsed);
    if (canvasPorts.has(targetPort)) {
      return true;
    }
  }

  return false;
}

export function isLoopbackCrossOriginUrl(
  rawUrl: string,
  serverPort?: number | null,
  configuredPort?: number | null,
): boolean {
  if (isCanvasOriginUrl(rawUrl, serverPort, configuredPort)) return false;
  try {
    const parsed = new URL(rawUrl);
    return isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
}

export function isMurEmbedUrl(
  rawUrl: string,
  serverPort?: number | null,
  configuredPort?: number | null,
): boolean {
  if (!isLoopbackCrossOriginUrl(rawUrl, serverPort, configuredPort)) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.pathname !== "/embed") return false;
    const sp = parsed.searchParams;
    return sp.get("source") === "ws" || sp.has("device") || sp.has("screen");
  } catch {
    return false;
  }
}

export function hasTransparentPreviewBg(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== "string") return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.searchParams.get("bg")?.toLowerCase() === "transparent";
  } catch {
    return false;
  }
}

export function attachMurReadyHandshake(params: {
  targetWindow: Pick<Window, "addEventListener" | "removeEventListener">;
  getIframeWindow: () => MessageEventSource | null | undefined;
  expectedOrigin: string | null;
  timeoutMs?: number;
  onReady: () => void;
  onTimeout: () => void;
}): () => void {
  let receivedReady = false;
  const timeoutId = setTimeout(() => {
    if (!receivedReady) {
      params.onTimeout();
    }
  }, params.timeoutMs ?? MUR_READY_TIMEOUT_MS);

  const onMessage = (event: MessageEvent) => {
    const iframeWin = params.getIframeWindow();
    if (!iframeWin || event.source !== iframeWin) return;
    if (params.expectedOrigin && event.origin && event.origin !== params.expectedOrigin) return;
    const data = event.data as { type?: unknown } | null | undefined;
    if (data && typeof data === "object" && data.type === "mur:ready") {
      receivedReady = true;
      clearTimeout(timeoutId);
      params.onReady();
    }
  };

  params.targetWindow.addEventListener("message", onMessage);
  return () => {
    clearTimeout(timeoutId);
    params.targetWindow.removeEventListener("message", onMessage);
  };
}

export function getPreviewIframePolicy(
  source: WebPreviewNode["source"],
  serverPort?: number | null,
  configuredPort?: number | null,
): {
  sandbox: string;
  referrerPolicy: "origin" | "no-referrer";
  isCrossOriginUrl: boolean;
  isLoopbackUrl: boolean;
} {
  if (source.kind !== "url") {
    return {
      sandbox: RESTRICTED_IFRAME_SANDBOX,
      referrerPolicy: "no-referrer",
      isCrossOriginUrl: false,
      isLoopbackUrl: false,
    };
  }
  const isCanvasOrigin = isCanvasOriginUrl(source.url, serverPort, configuredPort);
  if (isCanvasOrigin) {
    return {
      sandbox: RESTRICTED_IFRAME_SANDBOX,
      referrerPolicy: "no-referrer",
      isCrossOriginUrl: false,
      isLoopbackUrl: false,
    };
  }
  const isLoopbackUrl = isLoopbackCrossOriginUrl(source.url, serverPort, configuredPort);
  return {
    sandbox: CROSS_ORIGIN_URL_IFRAME_SANDBOX,
    referrerPolicy: isLoopbackUrl ? "origin" : "no-referrer",
    isCrossOriginUrl: true,
    isLoopbackUrl,
  };
}

interface WebPreviewNodeBodyProps {
  node: WebPreviewNode;
  interactive: boolean;
  shouldMountLive: boolean;
  isNavigating: boolean;
  snapshotReason: "frozen" | "eco" | "lod" | "budget" | "offscreen" | null;
  snapshotRefreshNonce?: number;
  onWakeLive?: () => void;
  onUseBaked?: () => void;
}

export const WebPreviewNodeBody = memo(function WebPreviewNodeBody({
  node,
  interactive,
  shouldMountLive,
  isNavigating,
  snapshotReason,
  snapshotRefreshNonce,
  onWakeLive,
  onUseBaked,
}: WebPreviewNodeBodyProps) {
  const openInOrcaBrowser = useCanvasStore((s) => s.openInOrcaBrowser);
  const updateNodeLocal = useCanvasStore((s) => s.updateNodeLocal);
  const persistNodePatch = useCanvasStore((s) => s.persistNodePatch);
  const isReadOnlyEditor = useCanvasStore((s) => s.isReadOnlyEditor);
  const serverPort = useCanvasStore((s) => s.orcaContext?.serverPort);
  const configuredPort = useCanvasStore((s) => s.orcaContext?.configuredPort);
  const storeSnapshotNonce = useCanvasStore((s) => s.snapshotRefreshNonces[node.id] ?? 0);
  const activeBoardId = useCanvasStore((s) => s.activeBoardId ?? s.document?.id ?? null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [iframeLoaded, setIframeLoaded] = useState(false);
  const [murReady, setMurReady] = useState(false);
  const [murTimedOut, setMurTimedOut] = useState(false);
  const [murRetryNonce, setMurRetryNonce] = useState(0);
  const [forceBakedLocally, setForceBakedLocally] = useState(false);
  const [snapshotLoaded, setSnapshotLoaded] = useState(false);
  const [snapshotFailed, setSnapshotFailed] = useState(false);
  const [localRefreshNonce, setLocalRefreshNonce] = useState(0);
  const [srcDocState, setSrcDocState] = useState<{
    key: string;
    html: string;
    omittedAssets: number;
  } | null>(null);
  const [srcDocErrorState, setSrcDocErrorState] = useState<{
    key: string;
    message: string;
  } | null>(null);
  const [srcDocRetryNonce, setSrcDocRetryNonce] = useState(0);
  const srcDocMismatchRetryRef = useRef<{ key: string; count: number }>({ key: "", count: 0 });

  const isolated = isOrcaIsolatedFrame();
  // In Orca's zero-network Custom Editor frame, external/localhost URLs cannot load in live iframes;
  // we display headless-Chrome baked PNG snapshots instead (with a 1-click Live Browser handoff).
  const isUrlInIsolatedFrame = isolated && node.source.kind === "url";
  const isHtmlInIsolatedFrame = isolated && node.source.kind === "html";
  const effectiveMountLive = shouldMountLive && !isUrlInIsolatedFrame && !forceBakedLocally;

  const isMurEmbed =
    node.source.kind === "url" && isMurEmbedUrl(node.source.url, serverPort, configuredPort);
  const isTransparentBg =
    node.source.kind === "url" && hasTransparentPreviewBg(node.source.url);
  const surfaceBgClass = isTransparentBg ? "bg-transparent" : "bg-white";
  const iframePolicy = getPreviewIframePolicy(node.source, serverPort, configuredPort);

  const isResponsive = node.viewportPreset === "responsive";
  const virtualW = isResponsive ? Math.max(200, Math.round(node.width)) : Math.max(240, node.viewportWidth);
  const virtualH = isResponsive ? Math.max(160, Math.round(node.height)) : Math.max(200, node.viewportHeight);

  const scaleX = node.width / virtualW;
  const scaleY = node.height / virtualH;

  const boardKey = activeBoardId ?? "default";
  const expectedSrcDocKey = `${boardKey}:${node.id}:${node.revision}`;
  const activeSrcDoc = srcDocState?.key === expectedSrcDocKey ? srcDocState.html : null;
  const activeSrcDocOmittedAssets =
    srcDocState?.key === expectedSrcDocKey ? srcDocState.omittedAssets : 0;
  const activeSrcDocError =
    srcDocErrorState?.key === expectedSrcDocKey ? srcDocErrorState.message : null;

  const iframeSrc =
    node.source.kind === "url"
      ? node.source.url
      : withBoardQuery(
          `/previews/${encodeURIComponent(node.id)}?rev=${node.revision}`,
          activeBoardId ?? undefined,
        );

  const manualRefreshNonce = (snapshotRefreshNonce ?? 0) + localRefreshNonce;
  const rawSnapshotUrl = getNodeSnapshotUrl(
    node,
    manualRefreshNonce || undefined,
    storeSnapshotNonce || undefined,
  );
  const needsSrcDocFallback =
    isHtmlInIsolatedFrame && effectiveMountLive && Boolean(activeSrcDocError);
  const shouldFetchSnapshot =
    !effectiveMountLive ||
    Boolean(manualRefreshNonce) ||
    Boolean(storeSnapshotNonce) ||
    needsSrcDocFallback ||
    (isMurEmbed && !murReady);
  const snapshotState = useResolvedAssetState(shouldFetchSnapshot ? rawSnapshotUrl : null);
  const resolvedSnapshotUrl = snapshotState.url;
  const isSnapshotError = snapshotFailed || snapshotState.status === "error";

  // Fetch inline HTML srcDoc with /assets/* inlined when running inside Orca's zero-network editor frame
  useEffect(() => {
    if (!isHtmlInIsolatedFrame || !effectiveMountLive) {
      setSrcDocState(null);
      setSrcDocErrorState(null);
      return;
    }
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const requestKey = expectedSrcDocKey;
    const requestBoardId = activeBoardId ?? undefined;
    const expectedRevision = node.revision;
    if (srcDocMismatchRetryRef.current.key !== requestKey) {
      srcDocMismatchRetryRef.current = { key: requestKey, count: 0 };
    }
    setSrcDocErrorState((prev) => (prev?.key === requestKey ? null : prev));
    fetchPreviewSrcDoc(node.id, requestBoardId, expectedRevision)
      .then((res) => {
        if (cancelled) return;
        if (res.revision !== expectedRevision) {
          // Never cache or render HTML for a mismatched revision under expectedSrcDocKey
          setSrcDocState((prev) => (prev?.key === requestKey ? null : prev));
          if (
            srcDocMismatchRetryRef.current.key === requestKey &&
            srcDocMismatchRetryRef.current.count < 1
          ) {
            srcDocMismatchRetryRef.current.count += 1;
            retryTimer = setTimeout(() => {
              if (!cancelled) {
                setSrcDocRetryNonce((n) => n + 1);
              }
            }, 350);
          } else {
            setSrcDocErrorState({
              key: requestKey,
              message: `Preview revision mismatch (expected r${expectedRevision}, got r${res.revision})`,
            });
          }
          return;
        }
        const omitted =
          typeof (res as { omittedAssets?: unknown }).omittedAssets === "number"
            ? ((res as { omittedAssets?: number }).omittedAssets ?? 0)
            : 0;
        setSrcDocState({ key: requestKey, html: res.html, omittedAssets: omitted });
        setSrcDocErrorState(null);
      })
      .catch((err) => {
        if (!cancelled) {
          setSrcDocState((prev) => (prev?.key === requestKey ? null : prev));
          setSrcDocErrorState({
            key: requestKey,
            message:
              err instanceof Error && err.message.trim()
                ? err.message
                : "Failed to load isolated HTML preview",
          });
        }
      });
    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [
    isHtmlInIsolatedFrame,
    effectiveMountLive,
    activeBoardId,
    expectedSrcDocKey,
    node.id,
    node.revision,
    srcDocRetryNonce,
  ]);

  // Reset local baked fallback when node source/board/live state changes
  useEffect(() => {
    setForceBakedLocally(false);
  }, [boardKey, node.id, node.revision, iframeSrc, shouldMountLive]);

  // Reset loaded state when board, source revision, or srcDoc changes or iframe unmounts
  useEffect(() => {
    setIframeLoaded(false);
  }, [boardKey, node.id, node.revision, iframeSrc, effectiveMountLive, activeSrcDoc, murRetryNonce]);

  // MUR embed readiness handshake: keep baked snapshot visible until `mur:ready` arrives,
  // and surface a non-blocking recovery pill if MUR does not become ready within 5 seconds.
  useEffect(() => {
    setMurReady(false);
    setMurTimedOut(false);
    if (!isMurEmbed || !effectiveMountLive) {
      return;
    }

    let expectedOrigin: string | null = null;
    try {
      expectedOrigin = new URL(iframeSrc).origin;
    } catch {
      expectedOrigin = null;
    }

    return attachMurReadyHandshake({
      targetWindow: window,
      getIframeWindow: () => iframeRef.current?.contentWindow,
      expectedOrigin,
      timeoutMs: MUR_READY_TIMEOUT_MS,
      onReady: () => {
        setMurReady(true);
        setMurTimedOut(false);
      },
      onTimeout: () => {
        setMurTimedOut(true);
      },
    });
  }, [boardKey, node.id, node.revision, iframeSrc, effectiveMountLive, isMurEmbed, murRetryNonce]);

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
    srcDocMismatchRetryRef.current = { key: expectedSrcDocKey, count: 0 };
    setSrcDocErrorState(null);
    setSrcDocRetryNonce((n) => n + 1);
  };

  const handleRetryMurLive = () => {
    setMurTimedOut(false);
    setMurReady(false);
    setMurRetryNonce((n) => n + 1);
  };

  const handleUseBaked = () => {
    if (onUseBaked && !isReadOnlyEditor) {
      onUseBaked();
      return;
    }
    if (!isReadOnlyEditor) {
      updateNodeLocal(node.id, { renderMode: "baked" });
      void persistNodePatch(node.id, { renderMode: "baked" });
      return;
    }
    setForceBakedLocally(true);
  };

  const previewReady = isMurEmbed ? murReady : iframeLoaded;

  // Zero-reload pause/resume bridge for inline HTML/WebGL previews during pan/zoom gestures
  useEffect(() => {
    if (!effectiveMountLive || !previewReady) return;
    try {
      iframeRef.current?.contentWindow?.postMessage(
        { type: "design-canvas:set-active", active: !isNavigating },
        "*",
      );
    } catch {
      // Ignore cross-origin postMessage restrictions
    }
  }, [effectiveMountLive, previewReady, isNavigating]);

  const showSnapshotLayer = !effectiveMountLive || !previewReady;

  return (
    <div
      data-preview-state={effectiveMountLive ? "live" : "baked"}
      className={`relative h-full w-full overflow-clip rounded-[11px] ${surfaceBgClass}`}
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
          className={`absolute inset-0 z-[5] h-full w-full object-fill pointer-events-none select-none transition-opacity duration-150 ${
            snapshotLoaded ? "opacity-100" : "opacity-0"
          }`}
        />
      )}

      {/* Subtle loading placeholder or recoverable error state while baked snapshot is active */}
      {!effectiveMountLive && !snapshotLoaded && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-gradient-to-br from-slate-50 to-slate-100 px-4 text-center dark:from-[#1b1c20] dark:to-[#17181c]">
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
                  className="pointer-events-auto inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 shadow-xs hover:bg-slate-50 cursor-pointer dark:border-transparent dark:bg-[#2a2d35] dark:text-[#eceef2] dark:shadow-none dark:hover:bg-[#353944]"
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
                  className="pointer-events-auto inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white shadow-xs hover:bg-indigo-700 cursor-pointer dark:bg-[#363a45] dark:text-[#f5f6f8] dark:shadow-none dark:hover:bg-[#434856]"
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
                    className="pointer-events-auto inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-[11px] font-semibold text-indigo-700 shadow-xs hover:bg-indigo-100 cursor-pointer dark:border-transparent dark:bg-[#2c2f38] dark:text-[#d5d9e2] dark:shadow-none dark:hover:bg-[#363a45]"
                  >
                    <Play className="h-3 w-3" />
                    <span>Wake Live</span>
                  </button>
                )}
              </div>
            </>
          ) : (
            <>
              <div className="h-5 w-5 animate-spin rounded-full border-2 border-slate-300 border-t-indigo-600 dark:border-[#363a45] dark:border-t-[#d5d9e2]" />
              <span className="text-[11px] font-medium text-slate-500">Baking snapshot…</span>
            </>
          )}
        </div>
      )}

      {/* Isolated HTML srcDoc loading / error fallback panel (when no baked fallback image is displayed) */}
      {isHtmlInIsolatedFrame && effectiveMountLive && activeSrcDoc === null && !snapshotLoaded && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-gradient-to-br from-slate-50 to-slate-100 px-4 text-center dark:from-[#1b1c20] dark:to-[#17181c]">
          {activeSrcDocError ? (
            <>
              <AlertTriangle className="h-4 w-4 text-amber-600" />
              <span className="text-xs font-medium text-slate-700">Preview failed to load</span>
              <span className="max-w-60 truncate text-[10px] text-slate-500" title={activeSrcDocError}>
                {activeSrcDocError}
              </span>
              <div className="flex flex-wrap items-center justify-center gap-1.5">
                <button
                  type="button"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleRetrySrcDoc();
                  }}
                  className="pointer-events-auto inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 shadow-xs hover:bg-slate-50 cursor-pointer dark:border-transparent dark:bg-[#2a2d35] dark:text-[#eceef2] dark:shadow-none dark:hover:bg-[#353944]"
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
                  className="pointer-events-auto inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white shadow-xs hover:bg-indigo-700 cursor-pointer dark:bg-[#363a45] dark:text-[#f5f6f8] dark:shadow-none dark:hover:bg-[#434856]"
                >
                  <ExternalLink className="h-3 w-3" />
                  <span>Open in Live Browser</span>
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="h-5 w-5 animate-spin rounded-full border-2 border-slate-300 border-t-indigo-600 dark:border-[#363a45] dark:border-t-[#d5d9e2]" />
              <span className="text-[11px] font-medium text-slate-500">Loading preview…</span>
            </>
          )}
        </div>
      )}

      {/* Live Iframe Layer (unmounted completely when off-screen, frozen, eco-sleeping, zoomed out, or URL in isolated frame) */}
      {effectiveMountLive && (!isHtmlInIsolatedFrame || activeSrcDoc !== null) && (
        <iframe
          ref={iframeRef}
          key={`${boardKey}-${node.id}-${node.revision}-${isHtmlInIsolatedFrame ? "srcdoc" : "src"}-${murRetryNonce}`}
          title={node.title}
          src={isHtmlInIsolatedFrame ? undefined : iframeSrc}
          srcDoc={isHtmlInIsolatedFrame ? (activeSrcDoc ?? undefined) : undefined}
          onLoad={() => setIframeLoaded(true)}
          sandbox={iframePolicy.sandbox}
          referrerPolicy={iframePolicy.referrerPolicy}
          style={{
            width: virtualW,
            height: virtualH,
            transform: `scale(${scaleX}, ${scaleY})`,
            transformOrigin: "0 0",
          }}
          className={`absolute left-0 top-0 block border-0 ${surfaceBgClass} transition-opacity duration-150 ${
            previewReady ? "opacity-100" : "opacity-0"
          } ${interactive && previewReady ? "pointer-events-auto" : "pointer-events-none"}`}
        />
      )}

      {/* Non-blocking recovery pill when a live MUR embed does not emit mur:ready within 5s */}
      {isMurEmbed && effectiveMountLive && murTimedOut && !murReady && (
        <div
          data-mur-fallback-pill="true"
          onPointerDown={(e) => e.stopPropagation()}
          className="pointer-events-auto absolute bottom-2 right-2 z-20 flex flex-wrap items-center gap-1 rounded-full bg-slate-900/85 px-2.5 py-1 text-[10px] font-semibold text-white shadow-md backdrop-blur-xs"
        >
          <AlertTriangle className="h-3 w-3 shrink-0 text-amber-300" />
          <span className="text-amber-200">Live MUR preview unavailable</span>
          <span className="text-white/30">·</span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              handleRetryMurLive();
            }}
            className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 hover:bg-white/15 cursor-pointer"
          >
            <RefreshCw className="h-2.5 w-2.5 text-sky-300" />
            <span>Retry Live</span>
          </button>
          <span className="text-white/30">·</span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              handleUseBaked();
            }}
            className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 hover:bg-white/15 cursor-pointer"
          >
            <Snowflake className="h-2.5 w-2.5 text-slate-300" />
            <span>Use Baked</span>
          </button>
          <span className="text-white/30">·</span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              if (node.source.kind === "url") {
                void openExternalOrSave(node.source.url);
              }
            }}
            className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-emerald-300 hover:bg-white/15 cursor-pointer"
          >
            <ExternalLink className="h-2.5 w-2.5" />
            <span>Open in Browser</span>
          </button>
        </div>
      )}

      {/* Subtle notice when large assets were omitted from isolated srcDoc preview */}
      {isHtmlInIsolatedFrame && effectiveMountLive && activeSrcDoc !== null && activeSrcDocOmittedAssets > 0 && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          title="Some large assets omitted in isolated view — open in Live Browser"
          className="pointer-events-auto absolute bottom-2 right-2 z-20 flex items-center gap-1 rounded-full bg-slate-900/80 px-2 py-0.5 text-[10px] font-semibold text-white shadow-sm backdrop-blur-xs"
        >
          <AlertTriangle className="h-2.5 w-2.5 text-amber-300" />
          <span className="text-amber-200">
            {activeSrcDocOmittedAssets === 1
              ? "1 asset omitted"
              : `${activeSrcDocOmittedAssets} assets omitted`}
          </span>
          <span className="text-white/30">·</span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              void openInOrcaBrowser();
            }}
            title="Some large assets omitted in isolated view — open in Live Browser"
            className="inline-flex items-center gap-1 rounded-full px-1 py-0.5 text-emerald-300 hover:bg-white/15 cursor-pointer"
          >
            <ExternalLink className="h-2.5 w-2.5" />
            <span>Live Browser</span>
          </button>
        </div>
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
            title={activeSrcDocError ?? "Retry loading isolated preview"}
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
