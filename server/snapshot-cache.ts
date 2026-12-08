import fs from "node:fs";
import path from "node:path";
import type { WebPreviewNode } from "../shared/types.js";
import { captureWebPreviewScreenshot } from "./screenshot.js";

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
  private activeCount = 0;
  private readonly waitQueue: Array<() => void> = [];
  private disposed = false;

  constructor(dataDir: string) {
    this.snapshotsDir = path.join(path.resolve(dataDir), "snapshots");
    fs.mkdirSync(this.snapshotsDir, { recursive: true });
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  public dispose(): void {
    this.disposed = true;
    this.inflight.clear();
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
    if (this.activeCount < MAX_CONCURRENT_BAKES) {
      this.activeCount++;
      return;
    }
    await new Promise<void>((resolve) => {
      this.waitQueue.push(() => {
        this.activeCount++;
        resolve();
      });
    });
  }

  private releaseSlot(): void {
    this.activeCount = Math.max(0, this.activeCount - 1);
    const next = this.waitQueue.shift();
    if (next) next();
  }

  private cleanupOlderForNode(nodeId: string, keepFilename?: string): void {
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
    this.cleanupOlderForNode(nodeId);
  }

  public async getOrBakeSnapshot(params: {
    node: WebPreviewNode;
    targetUrl: string;
    forceRefresh?: boolean;
    waitBudgetMs?: number;
  }): Promise<CachedSnapshotResult> {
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

        const shot = await captureWebPreviewScreenshot({
          targetUrl: params.targetUrl,
          width: safeW,
          height: safeH,
          waitBudgetMs: params.waitBudgetMs ?? 2000,
        });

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

    this.inflight.set(inflightKey, bakePromise);
    return bakePromise;
  }
}
