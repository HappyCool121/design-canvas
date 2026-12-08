import fs from "node:fs";
import path from "node:path";
import type { WebPreviewNode } from "../shared/types.js";
import { cancelAllScreenshots, captureWebPreviewScreenshot } from "./screenshot.js";

const MAX_CONCURRENT_BAKES = 2;

export interface CachedSnapshotResult {
  buffer: Buffer;
  width: number;
  height: number;
  fromCache: boolean;
  cacheKey: string;
}

export class SnapshotCache {
  public readonly snapshotsDir: string;
  private readonly inflight = new Map<string, Promise<CachedSnapshotResult>>();
  private readonly activeBakes = new Set<Promise<unknown>>();
  private activeCount = 0;
  private readonly waitQueue: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  private disposed = false;
  private readonly abortController = new AbortController();
  private previewUrlSigner?: (targetUrl: string, node: WebPreviewNode) => string;

  constructor(dataDir: string) {
    this.snapshotsDir = path.join(path.resolve(dataDir), "snapshots");
    fs.mkdirSync(this.snapshotsDir, { recursive: true });
  }

  public setPreviewUrlSigner(signer: (targetUrl: string, node: WebPreviewNode) => string): void {
    this.previewUrlSigner = signer;
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  public dispose(): void {
    this.disposed = true;
    if (!this.abortController.signal.aborted) {
      this.abortController.abort();
    }
    const err = new Error("SnapshotCache disposed");
    while (this.waitQueue.length > 0) {
      const waiter = this.waitQueue.shift();
      waiter?.reject(err);
    }
    this.inflight.clear();
  }

  public async drain(timeoutMs = 2000): Promise<void> {
    if (!this.disposed) {
      this.dispose();
    }
    cancelAllScreenshots();
    if (this.activeBakes.size === 0) return;
    const settled = Promise.allSettled(Array.from(this.activeBakes)).then(() => {});
    if (timeoutMs <= 0) return;
    await Promise.race([
      settled,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  }

  private sanitizeId(id: string): string {
    return id.replace(/[^a-zA-Z0-9_-]/g, "_");
  }

  public getCacheKey(node: Pick<WebPreviewNode, "id" | "revision" | "viewportWidth" | "viewportHeight">): string {
    const safeId = this.sanitizeId(node.id);
    const w = Math.max(240, Math.min(2560, Math.round(node.viewportWidth)));
    const h = Math.max(200, Math.min(2560, Math.round(node.viewportHeight)));
    return `${safeId}-rev${node.revision || 1}-${w}x${h}`;
  }

  private getSnapshotPath(cacheKey: string): string {
    return path.join(this.snapshotsDir, `${cacheKey}.png`);
  }

  private async acquireSlot(): Promise<void> {
    if (this.disposed) {
      throw new Error("SnapshotCache disposed");
    }
    if (this.activeCount < MAX_CONCURRENT_BAKES) {
      this.activeCount++;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      this.waitQueue.push({
        resolve: () => {
          if (this.disposed) {
            reject(new Error("SnapshotCache disposed"));
            return;
          }
          this.activeCount++;
          resolve();
        },
        reject,
      });
    });
  }

  private releaseSlot(): void {
    this.activeCount = Math.max(0, this.activeCount - 1);
    if (this.disposed) return;
    const next = this.waitQueue.shift();
    if (next) next.resolve();
  }

  private cleanupOlderForNode(nodeId: string, keepFilename?: string): void {
    if (this.disposed) return;
    const prefix = `${this.sanitizeId(nodeId)}-rev`;
    try {
      const entries = fs.readdirSync(this.snapshotsDir);
      for (const entry of entries) {
        if (entry.startsWith(prefix) && entry !== keepFilename) {
          try {
            fs.unlinkSync(path.join(this.snapshotsDir, entry));
          } catch {
            // Best-effort cleanup
          }
        }
      }
    } catch {
      // Ignore missing dir
    }
  }

  public invalidateNode(nodeId: string): void {
    if (this.disposed) return;
    this.cleanupOlderForNode(nodeId);
  }

  public async getOrBakeSnapshot(params: {
    node: WebPreviewNode;
    targetUrl: string;
    forceRefresh?: boolean;
    waitBudgetMs?: number;
  }): Promise<CachedSnapshotResult> {
    if (this.disposed) {
      throw new Error("SnapshotCache disposed");
    }
    const cacheKey = this.getCacheKey(params.node);
    const filePath = this.getSnapshotPath(cacheKey);
    const safeW = Math.max(240, Math.min(2560, Math.round(params.node.viewportWidth)));
    const safeH = Math.max(200, Math.min(2560, Math.round(params.node.viewportHeight)));

    if (!params.forceRefresh && fs.existsSync(filePath)) {
      try {
        const buffer = fs.readFileSync(filePath);
        if (buffer.length > 0) {
          return {
            buffer,
            width: safeW,
            height: safeH,
            fromCache: true,
            cacheKey,
          };
        }
      } catch {
        // Fall through to re-bake
      }
    }

    const inflightKey = `${cacheKey}:${params.forceRefresh ? "refresh" : "cached"}`;
    const existing = this.inflight.get(inflightKey);
    if (existing) {
      return existing;
    }

    const bakePromise = (async (): Promise<CachedSnapshotResult> => {
      await this.acquireSlot();
      try {
        if (this.disposed) {
          throw new Error("SnapshotCache disposed");
        }
        // Double-check disk cache after waiting in semaphore queue
        if (!params.forceRefresh && fs.existsSync(filePath)) {
          const cached = fs.readFileSync(filePath);
          if (cached.length > 0) {
            return {
              buffer: cached,
              width: safeW,
              height: safeH,
              fromCache: true,
              cacheKey,
            };
          }
        }

        const signedTargetUrl = this.previewUrlSigner
          ? this.previewUrlSigner(params.targetUrl, params.node)
          : params.targetUrl;

        const shot = await captureWebPreviewScreenshot({
          targetUrl: signedTargetUrl,
          width: safeW,
          height: safeH,
          waitBudgetMs: params.waitBudgetMs ?? 2000,
          signal: this.abortController.signal,
        });

        // Fence disk writes: NEVER write PNGs or recreate snapshotsDir after dispose()
        if (this.disposed) {
          throw new Error("SnapshotCache disposed");
        }

        fs.mkdirSync(this.snapshotsDir, { recursive: true });
        const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmpPath, shot.buffer);
        fs.renameSync(tmpPath, filePath);
        this.cleanupOlderForNode(params.node.id, path.basename(filePath));

        return {
          buffer: shot.buffer,
          width: shot.width,
          height: shot.height,
          fromCache: false,
          cacheKey,
        };
      } finally {
        this.releaseSlot();
        this.inflight.delete(inflightKey);
      }
    })();

    this.activeBakes.add(bakePromise);
    bakePromise.finally(() => {
      this.activeBakes.delete(bakePromise);
    }).catch(() => {});

    this.inflight.set(inflightKey, bakePromise);
    return bakePromise;
  }
}
