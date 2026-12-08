import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import {
  getActiveBoardId,
  getOrcaFrame,
  isOrcaIsolatedFrame,
  subscribeActiveBoardId,
} from "../runtime/env";

interface CachedBlobEntry {
  blobUrl: string;
  mimeType: string;
  byteSize: number;
  refCount: number;
  lastAccess: number;
}

interface AssetChunkPayload {
  mimeType: string;
  totalBytes: number;
  chunkIndex: number;
  totalChunks: number;
  base64: string;
  transferId?: string;
  docVersion?: number;
}

const MAX_CACHE_ENTRIES = 80;
const MAX_CACHE_BYTES = 120 * 1024 * 1024; // 120 MiB
const blobCache = new Map<string, CachedBlobEntry>();
const inflightMap = new Map<string, Promise<string>>();
let totalCacheBytes = 0;

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function buildExternalUrlFallbackHtml(url: string): string {
  const safeUrl = escapeHtmlAttr(url);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="refresh" content="0;url=${safeUrl}" />
  <title>Open Link</title>
</head>
<body>
  <p>Opening <a href="${safeUrl}" rel="noopener noreferrer">${safeUrl}</a>…</p>
</body>
</html>
`;
}

function evictIfNeeded(): void {
  if (blobCache.size <= MAX_CACHE_ENTRIES && totalCacheBytes <= MAX_CACHE_BYTES) return;
  const unreferenced = Array.from(blobCache.entries())
    .filter(([, entry]) => entry.refCount <= 0)
    .sort((a, b) => a[1].lastAccess - b[1].lastAccess);

  for (const [key, entry] of unreferenced) {
    if (blobCache.size <= MAX_CACHE_ENTRIES && totalCacheBytes <= MAX_CACHE_BYTES) break;
    blobCache.delete(key);
    totalCacheBytes = Math.max(0, totalCacheBytes - entry.byteSize);
    try {
      URL.revokeObjectURL(entry.blobUrl);
    } catch {
      // Ignore
    }
  }
}

function acquireCacheEntry(cacheKey: string): CachedBlobEntry | null {
  const entry = blobCache.get(cacheKey);
  if (!entry) return null;
  entry.refCount += 1;
  entry.lastAccess = Date.now();
  return entry;
}

function releaseCacheEntry(cacheKey: string): void {
  const entry = blobCache.get(cacheKey);
  if (!entry) return;
  entry.refCount = Math.max(0, entry.refCount - 1);
  entry.lastAccess = Date.now();
  evictIfNeeded();
}

export function withBoardQuery(url: string, explicitBoardId?: string | null): string {
  const boardId = explicitBoardId ?? getActiveBoardId();
  if (!boardId || !url.startsWith("/")) return url;
  if (url.includes("board=")) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}board=${encodeURIComponent(boardId)}`;
}

async function fetchChunkedAssetBytes(
  params: {
    kind: "asset" | "snapshot" | "annotated";
    ref: string;
    refresh?: boolean;
    pins?: boolean;
    timestamp?: number;
  },
  explicitBoardId?: string | null,
): Promise<{ bytes: Uint8Array; mimeType: string }> {
  const orca = getOrcaFrame();
  if (!orca?.plugin) {
    throw new Error("Orca plugin bridge unavailable");
  }
  const boardId = explicitBoardId ?? getActiveBoardId() ?? undefined;
  const buildReq = (chunkIndex: number, refresh?: boolean, transferId?: string) => {
    const payload: Record<string, unknown> = {
      kind: params.kind,
      ref: params.ref,
      chunkIndex,
    };
    if (boardId) payload.boardId = boardId;
    if (refresh !== undefined) payload.refresh = refresh;
    if (params.pins !== undefined) payload.pins = params.pins;
    if (params.timestamp !== undefined) payload.timestamp = params.timestamp;
    if (transferId) payload.transferId = transferId;
    return payload;
  };

  const first = (await orca.plugin.request(
    "canvas.asset.read",
    buildReq(0, params.refresh),
    { timeoutMs: 30_000 },
  )) as AssetChunkPayload;

  if (
    !first ||
    first.chunkIndex !== 0 ||
    !Number.isInteger(first.totalChunks) ||
    first.totalChunks < 1 ||
    typeof first.base64 !== "string" ||
    typeof first.mimeType !== "string" ||
    !first.mimeType
  ) {
    throw new Error("Invalid initial asset chunk payload");
  }

  const totalChunks = first.totalChunks;
  const mimeType = first.mimeType;
  const transferId = first.transferId;
  const chunks: Uint8Array[] = [base64ToUint8Array(first.base64)];
  let totalLen = chunks[0].length;

  for (let i = 1; i < totalChunks; i++) {
    const next = (await orca.plugin.request(
      "canvas.asset.read",
      buildReq(i, false, transferId),
      { timeoutMs: 30_000 },
    )) as AssetChunkPayload;

    if (!next || typeof next.base64 !== "string") {
      throw new Error(`Invalid asset chunk payload at index ${i}`);
    }
    if (next.chunkIndex !== i) {
      throw new Error(`Asset chunk index mismatch: expected ${i}, got ${next.chunkIndex}`);
    }
    if (next.totalChunks !== totalChunks) {
      throw new Error(
        `Asset chunk count mismatch: expected ${totalChunks}, got ${next.totalChunks}`,
      );
    }
    if (next.mimeType !== mimeType) {
      throw new Error(`Asset MIME type changed mid-transfer: ${mimeType} -> ${next.mimeType}`);
    }
    if (transferId && next.transferId && next.transferId !== transferId) {
      throw new Error("Asset transfer ID mismatch across chunks");
    }

    const part = base64ToUint8Array(next.base64);
    chunks.push(part);
    totalLen += part.length;
  }

  if (typeof first.totalBytes === "number" && first.totalBytes >= 0 && totalLen !== first.totalBytes) {
    throw new Error(
      `Asset byte length mismatch: expected ${first.totalBytes} bytes, received ${totalLen}`,
    );
  }

  const combined = new Uint8Array(totalLen);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.length;
  }
  return { bytes: combined, mimeType };
}

function parseSnapshotDescriptor(url: string): {
  kind: "asset" | "snapshot" | "annotated";
  ref: string;
  refresh?: boolean;
  pins?: boolean;
  timestamp?: number;
} {
  const snapshotMatch = url.match(/^\/api\/nodes\/([^/]+)\/snapshot(?:\?(.*))?$/);
  if (snapshotMatch) {
    const qs = new URLSearchParams(snapshotMatch[2] || "");
    return {
      kind: "snapshot",
      ref: decodeURIComponent(snapshotMatch[1]),
      refresh: qs.get("refresh") === "1" || qs.get("refresh") === "true",
    };
  }
  const annotatedMatch = url.match(/^\/api\/nodes\/([^/]+)\/annotated(?:\?(.*))?$/);
  if (annotatedMatch) {
    const qs = new URLSearchParams(annotatedMatch[2] || "");
    const tRaw = qs.get("t");
    return {
      kind: "annotated",
      ref: decodeURIComponent(annotatedMatch[1]),
      pins: qs.get("pins") !== "false",
      timestamp: tRaw !== null && Number.isFinite(Number(tRaw)) ? Number(tRaw) : undefined,
    };
  }
  return {
    kind: "asset",
    ref: url,
  };
}

export async function resolveAssetUrlAsync(
  url: string,
  explicitBoardId?: string | null,
): Promise<string> {
  if (!url || url.startsWith("blob:") || url.startsWith("data:")) return url;
  const boardId = explicitBoardId ?? getActiveBoardId();
  if (!isOrcaIsolatedFrame()) {
    return withBoardQuery(url, boardId);
  }

  const resolvedBoardKey = boardId ?? "default";
  const cacheKey = `${resolvedBoardKey}::${url}`;
  const existing = blobCache.get(cacheKey);
  if (existing) {
    existing.lastAccess = Date.now();
    return existing.blobUrl;
  }

  const inflight = inflightMap.get(cacheKey);
  if (inflight) return inflight;

  const promise = (async () => {
    try {
      const desc = parseSnapshotDescriptor(url);
      const { bytes, mimeType } = await fetchChunkedAssetBytes(desc, boardId);
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const blob = new Blob([copy.buffer], { type: mimeType });
      const blobUrl = URL.createObjectURL(blob);
      const prev = blobCache.get(cacheKey);
      if (prev) {
        totalCacheBytes = Math.max(0, totalCacheBytes - prev.byteSize);
        if (prev.refCount <= 0) {
          try {
            URL.revokeObjectURL(prev.blobUrl);
          } catch {
            // Ignore
          }
        }
      }
      const byteSize = copy.byteLength;
      blobCache.set(cacheKey, {
        blobUrl,
        mimeType,
        byteSize,
        refCount: prev ? prev.refCount : 0,
        lastAccess: Date.now(),
      });
      totalCacheBytes += byteSize;
      evictIfNeeded();
      return blobUrl;
    } finally {
      inflightMap.delete(cacheKey);
    }
  })();

  inflightMap.set(cacheKey, promise);
  return promise;
}

export interface ResolvedAssetState {
  url: string | undefined;
  status: "idle" | "loading" | "ready" | "error";
  error: string | null;
  retry: () => void;
}

/**
 * React hook resolving `/assets/*` and `/api/nodes/:id/snapshot` URLs with explicit loading/error/retry state,
 * board-aware cache keys, and mounted blob ref-counting.
 */
export function useResolvedAssetState(url: string | null | undefined): ResolvedAssetState {
  const isolated = isOrcaIsolatedFrame();
  const activeBoardId = useSyncExternalStore(subscribeActiveBoardId, getActiveBoardId, () => null);
  const [nonce, setNonce] = useState(0);
  const [state, setState] = useState<{
    url: string | undefined;
    status: "idle" | "loading" | "ready" | "error";
    error: string | null;
  }>(() => {
    if (!url) return { url: undefined, status: "idle", error: null };
    if (!isolated || url.startsWith("blob:") || url.startsWith("data:")) {
      return { url: withBoardQuery(url, activeBoardId), status: "ready", error: null };
    }
    const boardKey = activeBoardId ?? "default";
    const cached = blobCache.get(`${boardKey}::${url}`)?.blobUrl;
    return cached
      ? { url: cached, status: "ready", error: null }
      : { url: undefined, status: "loading", error: null };
  });

  useEffect(() => {
    if (!url) {
      setState({ url: undefined, status: "idle", error: null });
      return;
    }
    if (!isolated || url.startsWith("blob:") || url.startsWith("data:")) {
      setState({ url: withBoardQuery(url, activeBoardId), status: "ready", error: null });
      return;
    }

    const boardKey = activeBoardId ?? "default";
    const cacheKey = `${boardKey}::${url}`;
    let cancelled = false;
    let heldKey: string | null = null;

    const cached = acquireCacheEntry(cacheKey);
    if (cached) {
      heldKey = cacheKey;
      setState({ url: cached.blobUrl, status: "ready", error: null });
      return () => {
        cancelled = true;
        if (heldKey) {
          releaseCacheEntry(heldKey);
          heldKey = null;
        }
      };
    }

    setState({ url: undefined, status: "loading", error: null });
    resolveAssetUrlAsync(url, activeBoardId)
      .then((blobUrl) => {
        if (cancelled) {
          evictIfNeeded();
          return;
        }
        const entry = acquireCacheEntry(cacheKey);
        if (entry) {
          heldKey = cacheKey;
        }
        setState({ url: entry?.blobUrl ?? blobUrl, status: "ready", error: null });
      })
      .catch((err) => {
        if (!cancelled) {
          setState({
            url: undefined,
            status: "error",
            error: err instanceof Error ? err.message : "Failed to load asset",
          });
        }
      });

    return () => {
      cancelled = true;
      if (heldKey) {
        releaseCacheEntry(heldKey);
        heldKey = null;
      }
    };
  }, [url, isolated, activeBoardId, nonce]);

  const retry = useCallback(() => setNonce((n) => n + 1), []);

  return {
    ...state,
    retry,
  };
}

/**
 * React hook resolving `/assets/*` and `/api/nodes/:id/snapshot` URLs.
 * - Standalone & Orca Browser: returns URL immediately (appending `?board=` if needed).
 * - Orca Isolated Custom Editor: loads via chunked `orca.plugin.request` into a cached `blob:` URL.
 */
export function useResolvedAssetUrl(url: string | null | undefined): string | undefined {
  return useResolvedAssetState(url).url;
}

/**
 * Handles external URL opens and asset downloads safely across all three runtimes:
 * - Isolated Orca Custom Editor: uses `orca.shell.openExternal` for http(s) URLs and `orca.files.saveAs` for local assets.
 * - Orca Embedded Browser & Standalone: opens in a new tab / downloads normally.
 */
export async function openExternalOrSave(url: string, suggestedName?: string): Promise<void> {
  if (!url) return;
  const orca = getOrcaFrame();

  if (isOrcaIsolatedFrame() && orca) {
    if (/^https?:\/\//i.test(url)) {
      if (orca.shell?.openExternal) {
        try {
          const res = await orca.shell.openExternal(url);
          if (!res || res.opened !== false) {
            return;
          }
        } catch {
          // Fall through to Save As HTML shortcut fallback
        }
      }
      if (orca.files?.saveAs) {
        await orca.files.saveAs({
          suggestedName: suggestedName || "link.html",
          mimeType: "text/html",
          data: buildExternalUrlFallbackHtml(url),
        });
        return;
      }
      return;
    }

    // Inline HTML preview routes (`/previews/<nodeId>`) open in the system browser against the
    // local worker server (falling back to saving the self-contained srcDoc HTML via Save As).
    const previewMatch = url.match(/^\/previews\/([^/?#]+)/);
    if (previewMatch) {
      const nodeId = decodeURIComponent(previewMatch[1]);
      const boardId = getActiveBoardId() ?? undefined;
      if (orca.shell?.openExternal && orca.plugin) {
        try {
          const summary = (await orca.plugin.request("orca.getSummary")) as { serverPort?: number };
          const port = summary?.serverPort ?? 4310;
          const qs = boardId ? `?board=${encodeURIComponent(boardId)}` : "";
          const res = await orca.shell.openExternal(
            `http://127.0.0.1:${port}/previews/${encodeURIComponent(nodeId)}${qs}`,
          );
          if (!res || res.opened !== false) {
            return;
          }
        } catch {
          // Fall through to Save As
        }
      }
      if (orca.files?.saveAs && orca.plugin) {
        const res = (await orca.plugin.request("canvas.preview.srcdoc", {
          ...(boardId ? { boardId } : {}),
          nodeId,
        })) as { html: string };
        await orca.files.saveAs({
          suggestedName: suggestedName || "preview.html",
          mimeType: "text/html",
          data: res.html,
        });
        return;
      }
    }

    if (orca.files?.saveAs) {
      const desc = parseSnapshotDescriptor(url);
      const { bytes, mimeType } = await fetchChunkedAssetBytes(desc);
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      await orca.files.saveAs({
        suggestedName: suggestedName || desc.ref.split("/").pop() || "canvas-export.png",
        mimeType,
        data: copy.buffer,
      });
      return;
    }
  }

  const finalUrl = /^https?:\/\//i.test(url) ? url : withBoardQuery(url);
  window.open(finalUrl, "_blank", "noopener,noreferrer");
}
