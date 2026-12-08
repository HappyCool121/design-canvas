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
  fileKey?: string;
  expired?: boolean;
}

export interface ResolvedAssetLease {
  url: string;
  ownedByConsumer: boolean;
  release: () => void;
}

type InflightOutcome =
  | { kind: "cached"; cacheKey: string; blobUrl: string }
  | { kind: "oversized"; bytes: Uint8Array; mimeType: string };

interface InflightAssetEntry {
  promise: Promise<InflightOutcome>;
  waiterCount: number;
}

class RetryableAssetTransferError extends Error {}

const MAX_CACHE_ENTRIES = 80;
const MAX_CACHE_BYTES = 120 * 1024 * 1024; // 120 MiB
const blobCache = new Map<string, CachedBlobEntry>();
const inflightMap = new Map<string, InflightAssetEntry>();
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

function evictUnusedCacheEntries(): void {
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
  evictUnusedCacheEntries();
}

function createCachedLease(cacheKey: string, blobUrl: string): ResolvedAssetLease {
  let released = false;
  return {
    url: blobUrl,
    ownedByConsumer: false,
    release: () => {
      if (released) return;
      released = true;
      releaseCacheEntry(cacheKey);
    },
  };
}

function createConsumerOwnedLease(bytes: Uint8Array, mimeType: string): ResolvedAssetLease {
  const blobPart =
    bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? (bytes.buffer as ArrayBuffer)
      : bytes.slice().buffer;
  const blob = new Blob([blobPart], { type: mimeType });
  const blobUrl = URL.createObjectURL(blob);
  let released = false;
  return {
    url: blobUrl,
    ownedByConsumer: true,
    release: () => {
      if (released) return;
      released = true;
      try {
        URL.revokeObjectURL(blobUrl);
      } catch {
        // Ignore
      }
    },
  };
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

  for (let attempt = 0; attempt <= 1; attempt++) {
    try {
      const first = (await orca.plugin.request(
        "canvas.asset.read",
        buildReq(0, params.refresh),
        { timeoutMs: 30_000 },
      )) as AssetChunkPayload;

      if (first?.expired === true) {
        throw new RetryableAssetTransferError("Asset transfer handle expired on initial chunk");
      }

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
      const totalBytes = first.totalBytes;
      const mimeType = first.mimeType;
      const transferId = first.transferId;
      const fileKey = first.fileKey;
      const docVersion = first.docVersion;
      const chunks: Uint8Array[] = [base64ToUint8Array(first.base64)];
      let totalLen = chunks[0].length;

      for (let i = 1; i < totalChunks; i++) {
        const next = (await orca.plugin.request(
          "canvas.asset.read",
          buildReq(i, false, transferId),
          { timeoutMs: 30_000 },
        )) as AssetChunkPayload;

        if (next?.expired === true) {
          throw new RetryableAssetTransferError(`Asset transfer expired at chunk ${i}`);
        }
        if (!next || typeof next.base64 !== "string") {
          throw new Error(`Invalid asset chunk payload at index ${i}`);
        }
        if (next.chunkIndex !== i) {
          throw new Error(`Asset chunk index mismatch: expected ${i}, got ${next.chunkIndex}`);
        }
        if (next.totalChunks !== totalChunks) {
          throw new RetryableAssetTransferError(
            `Asset chunk count mismatch: expected ${totalChunks}, got ${next.totalChunks}`,
          );
        }
        if (
          typeof totalBytes === "number" &&
          typeof next.totalBytes === "number" &&
          next.totalBytes !== totalBytes
        ) {
          throw new RetryableAssetTransferError(
            `Asset totalBytes changed mid-transfer: expected ${totalBytes}, got ${next.totalBytes}`,
          );
        }
        if (next.mimeType !== mimeType) {
          throw new RetryableAssetTransferError(
            `Asset MIME type changed mid-transfer: ${mimeType} -> ${next.mimeType}`,
          );
        }
        if (transferId && next.transferId && next.transferId !== transferId) {
          throw new RetryableAssetTransferError("Asset transfer ID mismatch across chunks");
        }
        if ((fileKey !== undefined || next.fileKey !== undefined) && next.fileKey !== fileKey) {
          throw new RetryableAssetTransferError(
            `Asset fileKey changed mid-transfer: ${fileKey ?? "none"} -> ${next.fileKey ?? "none"}`,
          );
        }
        // Raw static assets (`kind === "asset"`) are immutable files validated via fileKey/totalBytes/mimeType;
        // do not abort/retry them when unrelated board mutations bump docVersion.
        if (
          params.kind !== "asset" &&
          (docVersion !== undefined || next.docVersion !== undefined) &&
          next.docVersion !== docVersion
        ) {
          throw new RetryableAssetTransferError(
            `Asset docVersion changed mid-transfer: ${docVersion ?? "none"} -> ${next.docVersion ?? "none"}`,
          );
        }

        const part = base64ToUint8Array(next.base64);
        chunks.push(part);
        totalLen += part.length;
      }

      if (typeof totalBytes === "number" && totalBytes >= 0 && totalLen !== totalBytes) {
        throw new RetryableAssetTransferError(
          `Asset byte length mismatch: expected ${totalBytes} bytes, received ${totalLen}`,
        );
      }

      const combined = new Uint8Array(totalLen);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.length;
      }
      return { bytes: combined, mimeType };
    } catch (err) {
      if (err instanceof RetryableAssetTransferError && attempt === 0) {
        continue;
      }
      throw err;
    }
  }

  throw new Error("Asset transfer failed after retry");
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

export async function resolveAssetLeaseAsync(
  url: string,
  explicitBoardId?: string | null,
): Promise<ResolvedAssetLease> {
  if (!url || url.startsWith("blob:") || url.startsWith("data:")) {
    return { url, ownedByConsumer: false, release: () => {} };
  }
  const boardId = explicitBoardId ?? getActiveBoardId();
  if (!isOrcaIsolatedFrame()) {
    return { url: withBoardQuery(url, boardId), ownedByConsumer: false, release: () => {} };
  }

  const resolvedBoardKey = boardId ?? "default";
  const cacheKey = `${resolvedBoardKey}::${url}`;
  const existing = acquireCacheEntry(cacheKey);
  if (existing) {
    return createCachedLease(cacheKey, existing.blobUrl);
  }

  let inflight = inflightMap.get(cacheKey);
  if (inflight) {
    inflight.waiterCount += 1;
  } else {
    const entryRef: InflightAssetEntry = {
      waiterCount: 1,
      promise: Promise.resolve({ kind: "cached", cacheKey, blobUrl: "" }),
    };
    entryRef.promise = (async (): Promise<InflightOutcome> => {
      try {
        const desc = parseSnapshotDescriptor(url);
        const { bytes, mimeType } = await fetchChunkedAssetBytes(desc, boardId);
        // Remove from inflight map before reading waiterCount so no new waiters can join
        inflightMap.delete(cacheKey);

        const byteSize = bytes.byteLength;
        if (byteSize > MAX_CACHE_BYTES) {
          // Oversized blob: never place in shared cache where eviction would revoke it.
          // Each consumer receives its own uncached object URL and revokes it on unmount.
          return { kind: "oversized", bytes, mimeType };
        }

        const blobPart =
          bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
            ? (bytes.buffer as ArrayBuffer)
            : bytes.slice().buffer;
        const blob = new Blob([blobPart], { type: mimeType });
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
        // Acquire refCount for all awaiting consumers BEFORE evicting unused entries
        const acquiredRefs = Math.max(1, entryRef.waiterCount);
        blobCache.set(cacheKey, {
          blobUrl,
          mimeType,
          byteSize,
          refCount: (prev ? prev.refCount : 0) + acquiredRefs,
          lastAccess: Date.now(),
        });
        totalCacheBytes += byteSize;
        evictUnusedCacheEntries();
        return { kind: "cached", cacheKey, blobUrl };
      } catch (err) {
        inflightMap.delete(cacheKey);
        throw err;
      }
    })();
    inflight = entryRef;
    inflightMap.set(cacheKey, inflight);
  }

  const outcome = await inflight.promise;
  if (outcome.kind === "oversized") {
    return createConsumerOwnedLease(outcome.bytes, outcome.mimeType);
  }
  return createCachedLease(outcome.cacheKey, outcome.blobUrl);
}

export async function resolveAssetUrlAsync(
  url: string,
  explicitBoardId?: string | null,
): Promise<string> {
  const lease = await resolveAssetLeaseAsync(url, explicitBoardId);
  return lease.url;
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

  const boardKey = activeBoardId ?? "default";
  const currentKey = url ? `${boardKey}::${url}` : null;
  const isDirectUrl = Boolean(url && (!isolated || url.startsWith("blob:") || url.startsWith("data:")));

  const [state, setState] = useState<{
    key: string | null;
    url: string | undefined;
    status: "idle" | "loading" | "ready" | "error";
    error: string | null;
  }>(() => {
    if (!url || !currentKey) return { key: null, url: undefined, status: "idle", error: null };
    if (isDirectUrl) {
      return { key: currentKey, url: withBoardQuery(url, activeBoardId), status: "ready", error: null };
    }
    const cached = blobCache.get(currentKey)?.blobUrl;
    return cached
      ? { key: currentKey, url: cached, status: "ready", error: null }
      : { key: currentKey, url: undefined, status: "loading", error: null };
  });

  useEffect(() => {
    if (!url || !currentKey) {
      setState({ key: null, url: undefined, status: "idle", error: null });
      return;
    }
    if (isDirectUrl) {
      setState({ key: currentKey, url: withBoardQuery(url, activeBoardId), status: "ready", error: null });
      return;
    }

    let cancelled = false;
    let heldLease: ResolvedAssetLease | null = null;

    const cached = acquireCacheEntry(currentKey);
    if (cached) {
      heldLease = createCachedLease(currentKey, cached.blobUrl);
      setState({ key: currentKey, url: cached.blobUrl, status: "ready", error: null });
      return () => {
        cancelled = true;
        heldLease?.release();
        heldLease = null;
      };
    }

    setState({ key: currentKey, url: undefined, status: "loading", error: null });
    resolveAssetLeaseAsync(url, activeBoardId)
      .then((lease) => {
        if (cancelled) {
          lease.release();
          return;
        }
        heldLease = lease;
        setState({ key: currentKey, url: lease.url, status: "ready", error: null });
      })
      .catch((err) => {
        if (!cancelled) {
          setState({
            key: currentKey,
            url: undefined,
            status: "error",
            error: err instanceof Error ? err.message : "Failed to load asset",
          });
        }
      });

    return () => {
      cancelled = true;
      heldLease?.release();
      heldLease = null;
    };
  }, [url, currentKey, isDirectUrl, activeBoardId, nonce]);

  const retry = useCallback(() => setNonce((n) => n + 1), []);

  if (!url || !currentKey) {
    return { url: undefined, status: "idle", error: null, retry };
  }
  if (isDirectUrl) {
    return { url: withBoardQuery(url, activeBoardId), status: "ready", error: null, retry };
  }
  if (state.key !== currentKey) {
    return { url: undefined, status: "loading", error: null, retry };
  }

  return {
    url: state.url,
    status: state.status,
    error: state.error,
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
