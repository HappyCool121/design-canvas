import { useEffect, useState } from "react";
import { getActiveBoardId, getOrcaFrame, isOrcaIsolatedFrame } from "../runtime/env";

interface CachedBlobEntry {
  blobUrl: string;
  mimeType: string;
  lastAccess: number;
}

interface AssetChunkPayload {
  mimeType: string;
  totalBytes: number;
  chunkIndex: number;
  totalChunks: number;
  base64: string;
}

const MAX_CACHE_ENTRIES = 120;
const blobCache = new Map<string, CachedBlobEntry>();
const inflightMap = new Map<string, Promise<string>>();

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function evictIfNeeded(): void {
  if (blobCache.size <= MAX_CACHE_ENTRIES) return;
  const entries = Array.from(blobCache.entries()).sort((a, b) => a[1].lastAccess - b[1].lastAccess);
  const toRemove = entries.slice(0, blobCache.size - MAX_CACHE_ENTRIES);
  for (const [key, entry] of toRemove) {
    blobCache.delete(key);
    try {
      URL.revokeObjectURL(entry.blobUrl);
    } catch {
      // Ignore
    }
  }
}

export function withBoardQuery(url: string): string {
  const boardId = getActiveBoardId();
  if (!boardId || !url.startsWith("/")) return url;
  if (url.includes("board=")) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}board=${encodeURIComponent(boardId)}`;
}

async function fetchChunkedAssetBytes(params: {
  kind: "asset" | "snapshot" | "annotated";
  ref: string;
  refresh?: boolean;
  pins?: boolean;
  timestamp?: number;
}): Promise<{ bytes: Uint8Array; mimeType: string }> {
  const orca = getOrcaFrame();
  if (!orca?.plugin) {
    throw new Error("Orca plugin bridge unavailable");
  }
  const boardId = getActiveBoardId() ?? undefined;
  const buildReq = (chunkIndex: number, refresh?: boolean) => {
    const payload: Record<string, unknown> = {
      kind: params.kind,
      ref: params.ref,
      chunkIndex,
    };
    if (boardId) payload.boardId = boardId;
    if (refresh !== undefined) payload.refresh = refresh;
    if (params.pins !== undefined) payload.pins = params.pins;
    if (params.timestamp !== undefined) payload.timestamp = params.timestamp;
    return payload;
  };
  const first = (await orca.plugin.request(
    "canvas.asset.read",
    buildReq(0, params.refresh),
    { timeoutMs: 30_000 },
  )) as AssetChunkPayload;

  const chunks: Uint8Array[] = [base64ToUint8Array(first.base64)];
  let totalLen = chunks[0].length;

  for (let i = 1; i < first.totalChunks; i++) {
    const next = (await orca.plugin.request(
      "canvas.asset.read",
      buildReq(i, false),
      { timeoutMs: 30_000 },
    )) as AssetChunkPayload;
    const part = base64ToUint8Array(next.base64);
    chunks.push(part);
    totalLen += part.length;
  }

  const combined = new Uint8Array(totalLen);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.length;
  }
  return { bytes: combined, mimeType: first.mimeType };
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

export async function resolveAssetUrlAsync(url: string): Promise<string> {
  if (!url || url.startsWith("blob:") || url.startsWith("data:")) return url;
  if (!isOrcaIsolatedFrame()) {
    return withBoardQuery(url);
  }

  const boardId = getActiveBoardId() ?? "default";
  const cacheKey = `${boardId}::${url}`;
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
      const { bytes, mimeType } = await fetchChunkedAssetBytes(desc);
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const blob = new Blob([copy.buffer], { type: mimeType });
      const blobUrl = URL.createObjectURL(blob);
      blobCache.set(cacheKey, { blobUrl, mimeType, lastAccess: Date.now() });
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
 * React hook resolving `/assets/*` and `/api/nodes/:id/snapshot` URLs with explicit loading/error/retry state.
 */
export function useResolvedAssetState(url: string | null | undefined): ResolvedAssetState {
  const isolated = isOrcaIsolatedFrame();
  const [nonce, setNonce] = useState(0);
  const [state, setState] = useState<{
    url: string | undefined;
    status: "idle" | "loading" | "ready" | "error";
    error: string | null;
  }>(() => {
    if (!url) return { url: undefined, status: "idle", error: null };
    if (!isolated || url.startsWith("blob:") || url.startsWith("data:")) {
      return { url: withBoardQuery(url), status: "ready", error: null };
    }
    const boardId = getActiveBoardId() ?? "default";
    const cached = blobCache.get(`${boardId}::${url}`)?.blobUrl;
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
      setState({ url: withBoardQuery(url), status: "ready", error: null });
      return;
    }

    let cancelled = false;
    setState((prev) => ({ url: prev.url, status: "loading", error: null }));
    resolveAssetUrlAsync(url)
      .then((blobUrl) => {
        if (!cancelled) setState({ url: blobUrl, status: "ready", error: null });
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
    };
  }, [url, isolated, nonce]);

  return {
    ...state,
    retry: () => setNonce((n) => n + 1),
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
      await orca.shell?.openExternal(url);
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
          await orca.shell.openExternal(`http://127.0.0.1:${port}/previews/${encodeURIComponent(nodeId)}${qs}`);
          return;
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
