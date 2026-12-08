export type CanvasRuntimeMode = "orca-editor" | "orca-sidebar" | "orca-browser" | "standalone";

export interface OrcaFrameBridge {
  api?: { major: number; minor: number };
  locale?: string;
  on?: (event: string, handler: (payload: unknown) => unknown) => { dispose(): void };
  plugin?: {
    request: (name: string, input?: unknown, options?: { timeoutMs?: number }) => Promise<unknown>;
    on: (event: string, handler: (payload: unknown) => void) => { dispose(): void };
  };
  shell?: {
    openExternal: (url: string) => Promise<{ opened: boolean; reason?: string }>;
  };
  files?: {
    saveAs: (options: {
      suggestedName?: string;
      mimeType?: string;
      data: string | ArrayBuffer | ArrayBufferView;
    }) => Promise<{ status: "saved" | "cancelled" }>;
  };
  document?: {
    get: () => Promise<{ version: number; readOnly: boolean; content: { kind: "text"; text: string } | { kind: "bytes"; bytes: ArrayBuffer } }>;
    onDidChange: (handler: (doc: unknown) => void) => { dispose(): void };
    session: <T = string>(options?: {
      decode?: (content: { kind: "text"; text: string } | { kind: "bytes"; bytes: ArrayBuffer }) => T;
      encode?: (value: T) => { kind: "text"; text: string } | { kind: "bytes"; bytes: ArrayBuffer };
      merge?: (base: T, outside: T, mine: T) => T;
      debounceMs?: number;
    }) => Promise<{
      readonly value: T;
      readonly readOnly: boolean;
      change: (next: T) => void;
      flush: () => Promise<void>;
      onReplace: (handler: (value: T) => void) => { dispose(): void };
      dispose: () => void;
    }>;
  };
}

declare global {
  interface Window {
    orca?: OrcaFrameBridge;
  }
}

let activeBoardIdOverride: string | null = null;
let cachedBridgeToken: string | null | undefined = undefined;
const activeBoardIdListeners = new Set<() => void>();

export function subscribeActiveBoardId(listener: () => void): () => void {
  activeBoardIdListeners.add(listener);
  return () => {
    activeBoardIdListeners.delete(listener);
  };
}

export function getOrcaFrame(): OrcaFrameBridge | null {
  if (typeof window === "undefined") return null;
  return window.orca ?? null;
}

export function getOrcaBridgeToken(): string | null {
  if (cachedBridgeToken !== undefined) return cachedBridgeToken;
  if (typeof document === "undefined") return null;
  const meta = document.querySelector('meta[name="orca-bridge-token"]');
  const content = meta?.getAttribute("content")?.trim();
  if (content) {
    cachedBridgeToken = content;
    // Purge bridge token from readable DOM after capturing in module-private memory
    meta?.remove();
    return cachedBridgeToken;
  }
  try {
    const params = new URLSearchParams(window.location.search);
    cachedBridgeToken = params.get("token")?.trim() || null;
    return cachedBridgeToken;
  } catch {
    cachedBridgeToken = null;
    return null;
  }
}

export function getRuntimeMode(): CanvasRuntimeMode {
  if (typeof window === "undefined") return "standalone";
  if (typeof document !== "undefined") {
    const metaMode = document.querySelector('meta[name="orca-canvas-mode"]')?.getAttribute("content");
    if (metaMode === "orca-sidebar") return "orca-sidebar";
    if (metaMode === "orca-browser") return "orca-browser";
  }
  if (window.orca?.plugin) {
    return window.orca.document ? "orca-editor" : "orca-sidebar";
  }
  if (getOrcaBridgeToken()) {
    return "orca-browser";
  }
  return "standalone";
}

export function isOrcaIsolatedFrame(): boolean {
  const mode = getRuntimeMode();
  return mode === "orca-editor" || mode === "orca-sidebar";
}

export function isOrcaSidebarMode(): boolean {
  return getRuntimeMode() === "orca-sidebar";
}

export function isOrcaRuntime(): boolean {
  const mode = getRuntimeMode();
  return mode === "orca-editor" || mode === "orca-sidebar" || mode === "orca-browser";
}

export function getActiveBoardId(): string | null {
  if (activeBoardIdOverride) return activeBoardIdOverride;
  if (typeof window === "undefined") return null;
  try {
    const params = new URLSearchParams(window.location.search);
    return params.get("board")?.trim() || null;
  } catch {
    return null;
  }
}

export function setActiveBoardId(boardId: string | null): void {
  const prev = getActiveBoardId();
  activeBoardIdOverride = boardId?.trim() || null;
  if (typeof window !== "undefined" && !isOrcaIsolatedFrame()) {
    try {
      const url = new URL(window.location.href);
      if (activeBoardIdOverride) {
        url.searchParams.set("board", activeBoardIdOverride);
      } else {
        url.searchParams.delete("board");
      }
      window.history.replaceState({}, "", url.toString());
    } catch {
      // Ignore history errors in restricted frames
    }
  }
  const next = getActiveBoardId();
  if (prev !== next) {
    for (const listener of activeBoardIdListeners) {
      try {
        listener();
      } catch {
        // Ignore subscriber errors
      }
    }
  }
}
