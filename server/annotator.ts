import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CommentThread, ImageCrop, ImageNode } from "../shared/types.js";
import { getCroppedPixelRect, normalizeImageCrop } from "../shared/crop.js";
import { probeImageDimensions, sniffImageMimeType } from "./image-meta.js";

export interface AnnotatedImageResult {
  buffer: Buffer;
  mimeType: string;
  annotated: boolean;
  width: number;
  height: number;
  engine?: "sharp" | "resvg-wasm" | "passthrough";
}

const MAX_OUTPUT_DIMENSION = 1600;

type SharpFactory = (input: Buffer) => {
  metadata(): Promise<{ width?: number; height?: number }>;
  extract(rect: { left: number; top: number; width: number; height: number }): ReturnType<SharpFactory>;
  resize(width: number, height: number, options?: { fit?: "fill" }): ReturnType<SharpFactory>;
  composite(inputs: Array<{ input: Buffer; top: number; left: number }>): ReturnType<SharpFactory>;
  png(options?: { compressionLevel?: number }): { toBuffer(): Promise<Buffer> };
};

let sharpLoaderPromise: Promise<SharpFactory | null> | null = null;
let resvgReadyPromise: Promise<{ Resvg: typeof import("@resvg/resvg-wasm").Resvg } | null> | null = null;

async function loadSharp(): Promise<SharpFactory | null> {
  if (process.env.CANVAS_DISABLE_SHARP === "1") return null;
  if (!sharpLoaderPromise) {
    sharpLoaderPromise = (async () => {
      try {
        const modName = "sharp";
        const mod = (await import(/* @vite-ignore */ modName)) as { default?: SharpFactory };
        return typeof mod.default === "function" ? mod.default : null;
      } catch {
        return null;
      }
    })();
  }
  return sharpLoaderPromise;
}

function findResvgWasmPath(): string | null {
  const candidates: string[] = [];
  if (process.env.CANVAS_RESVG_WASM_PATH) {
    candidates.push(process.env.CANVAS_RESVG_WASM_PATH);
  }
  try {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(
      path.join(currentDir, "resvg.wasm"),
      path.join(currentDir, "index_bg.wasm"),
      path.resolve(currentDir, "../node_modules/@resvg/resvg-wasm/index_bg.wasm"),
      path.resolve(currentDir, "../../node_modules/@resvg/resvg-wasm/index_bg.wasm"),
    );
  } catch {
    // Ignore import.meta.url issues in unusual runtimes
  }
  candidates.push(path.resolve(process.cwd(), "node_modules/@resvg/resvg-wasm/index_bg.wasm"));

  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

async function loadResvgWasm(): Promise<{ Resvg: typeof import("@resvg/resvg-wasm").Resvg } | null> {
  if (!resvgReadyPromise) {
    resvgReadyPromise = (async () => {
      try {
        const wasmPath = findResvgWasmPath();
        if (!wasmPath) return null;
        const mod = await import("@resvg/resvg-wasm");
        const wasmBytes = fs.readFileSync(wasmPath);
        try {
          await mod.initWasm(wasmBytes);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (!msg.toLowerCase().includes("already initialized")) {
            throw err;
          }
        }
        return { Resvg: mod.Resvg };
      } catch {
        return null;
      }
    })();
  }
  return resvgReadyPromise;
}

function pinFillColor(thread: CommentThread): string {
  if (thread.status === "resolved") return "#64748B";
  const firstAuthor = thread.messages[0]?.author;
  return firstAuthor === "agent" ? "#059669" : "#4F46E5";
}

/**
 * Clean geometric stroke paths for digits 0-9 in a 10x14 coordinate box.
 * Used in WASM rendering mode so numbered pin badges render crisply with zero OS font dependencies.
 */
const DIGIT_GLYPH_PATHS: Record<string, string> = {
  "0": "M2 3 C2 1.2 8 1.2 8 3 L8 11 C8 12.8 2 12.8 2 11 Z",
  "1": "M3 3.5 L5.5 1.5 L5.5 12.5 M3 12.5 L8 12.5",
  "2": "M2 4 C2 1.5 8 1.5 8 4 C8 6.5 2 9.5 2 12.5 L8.5 12.5",
  "3": "M2 3 C2 1.5 8 1.5 8 4 C8 5.8 6.4 6.8 4.5 6.8 C6.8 6.8 8.2 8 8.2 10 C8.2 12.5 2 12.8 2 10.8",
  "4": "M7 12.5 L7 1.5 L1.5 8.8 L8.8 8.8",
  "5": "M8 1.8 L2.5 1.8 L2.2 6.5 C3.5 5.4 8.2 5.6 8.2 9.2 C8.2 12.5 2.5 12.8 1.8 10.8",
  "6": "M7.8 3.2 C6.5 1.2 2 1.8 2 7 C2 11.8 3.5 12.6 5.2 12.6 C7.5 12.6 8.2 11 8.2 9.2 C8.2 7.2 6.8 6 5 6 C3.4 6 2.2 6.8 2 8",
  "7": "M1.8 1.8 L8.4 1.8 L4.2 12.5",
  "8": "M5 6.8 C2.6 6.8 2.2 5 2.2 3.8 C2.2 2.2 3.5 1.5 5 1.5 C6.5 1.5 7.8 2.2 7.8 3.8 C7.8 5 7.4 6.8 5 6.8 C2.4 6.8 1.8 8.2 1.8 9.8 C1.8 11.8 3.2 12.6 5 12.6 C6.8 12.6 8.2 11.8 8.2 9.8 C8.2 8.2 7.6 6.8 5 6.8",
  "9": "M2.2 10.8 C3.5 12.8 8 12.2 8 7 C8 2.2 6.5 1.4 4.8 1.4 C2.5 1.4 1.8 3 1.8 4.8 C1.8 6.8 3.2 8 5 8 C6.6 8 7.8 7.2 8 6",
};

function renderVectorPinDigits(text: string, cx: number, cy: number, fontSize: number): string {
  const chars = text.split("").filter((ch) => ch in DIGIT_GLYPH_PATHS);
  if (chars.length === 0) return "";
  const scale = (fontSize / 14) * (chars.length >= 3 ? 0.78 : chars.length === 2 ? 0.9 : 1);
  const advance = 10.5 * scale;
  const totalWidth = advance * chars.length - 1.5 * scale;
  const startX = cx - totalWidth / 2;
  const startY = cy - (14 * scale) / 2;
  const strokeWidth = Math.max(1.6, 2.2 / Math.max(scale, 0.5));

  return chars
    .map((ch, idx) => {
      const tx = startX + idx * advance;
      return `<g transform="translate(${tx.toFixed(2)},${startY.toFixed(2)}) scale(${scale.toFixed(3)})"><path d="${DIGIT_GLYPH_PATHS[ch]}" fill="none" stroke="#FFFFFF" stroke-width="${strokeWidth.toFixed(2)}" stroke-linecap="round" stroke-linejoin="round" /></g>`;
    })
    .join("");
}

function buildPinsSvgElements(
  width: number,
  height: number,
  threads: CommentThread[],
  useVectorDigits: boolean,
): string {
  const minSide = Math.max(120, Math.min(width, height));
  const radius = Math.max(14, Math.min(30, Math.round(minSide * 0.026)));
  const dotRadius = Math.max(4, Math.round(radius * 0.28));
  const fontSize = Math.round(radius * 1.05);
  const strokeWidth = Math.max(2, Math.round(radius * 0.14));

  const elements: string[] = [];

  for (const thread of threads) {
    if (thread.anchor.kind !== "node-point") continue;
    const cx = Math.round(thread.anchor.nx * width);
    const cy = Math.round(thread.anchor.ny * height);
    const fill = pinFillColor(thread);

    const offset = Math.round(radius * 1.35);
    const badgeX = Math.max(
      radius + 4,
      Math.min(width - radius - 4, cx + (cx > width * 0.85 ? -offset : offset)),
    );
    const badgeY = Math.max(
      radius + 4,
      Math.min(height - radius - 4, cy - (cy < height * 0.15 ? -offset : offset)),
    );

    const labelMarkup = useVectorDigits
      ? renderVectorPinDigits(String(thread.pinNumber), badgeX, badgeY, fontSize)
      : `<text
          x="${badgeX}"
          y="${badgeY}"
          fill="#FFFFFF"
          font-family="Inter, -apple-system, BlinkMacSystemFont, Helvetica, Arial, sans-serif"
          font-size="${fontSize}"
          font-weight="700"
          text-anchor="middle"
          dominant-baseline="central"
        >${thread.pinNumber}</text>`;

    elements.push(`
      <g>
        <line x1="${cx}" y1="${cy}" x2="${badgeX}" y2="${badgeY}" stroke="#FFFFFF" stroke-width="${strokeWidth + 2}" stroke-linecap="round" opacity="0.95" />
        <line x1="${cx}" y1="${cy}" x2="${badgeX}" y2="${badgeY}" stroke="${fill}" stroke-width="${strokeWidth}" stroke-linecap="round" />
        <circle cx="${cx}" cy="${cy}" r="${dotRadius + 2}" fill="#FFFFFF" />
        <circle cx="${cx}" cy="${cy}" r="${dotRadius}" fill="${fill}" />
        <circle cx="${badgeX}" cy="${badgeY}" r="${radius + strokeWidth}" fill="#FFFFFF" opacity="0.96" />
        <circle cx="${badgeX}" cy="${badgeY}" r="${radius}" fill="${fill}" />
        ${labelMarkup}
      </g>
    `);
  }

  return elements.join("");
}

function buildPinsSvgOverlay(
  width: number,
  height: number,
  threads: CommentThread[],
  useVectorDigits = false,
): string {
  const inner = buildPinsSvgElements(width, height, threads, useVectorDigits);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${inner}</svg>`;
}

async function renderWithResvgWasm(params: {
  rawBuffer: Buffer;
  origW: number;
  origH: number;
  mimeType: string;
  extractRect: { left: number; top: number; width: number; height: number } | null;
  targetW: number;
  targetH: number;
  nodeThreads: CommentThread[];
  includePins: boolean;
}): Promise<AnnotatedImageResult | null> {
  const resvgMod = await loadResvgWasm();
  if (!resvgMod) return null;

  const { origW, origH, extractRect, targetW, targetH, nodeThreads, includePins } = params;
  const srcX = extractRect ? extractRect.left : 0;
  const srcY = extractRect ? extractRect.top : 0;
  const srcW = extractRect ? extractRect.width : origW;
  const srcH = extractRect ? extractRect.height : origH;

  // Rasterize SVG inputs to PNG first so resvg-wasm can safely crop & composite pins
  // and always returns safe image/png bytes even when sharp is unavailable.
  let rasterSourceBuffer = params.rawBuffer;
  let effectiveOrigW = origW;
  let effectiveOrigH = origH;
  if (params.mimeType === "image/svg+xml") {
    const svgRenderer = new resvgMod.Resvg(params.rawBuffer, {
      fitTo: { mode: "width", value: Math.max(1, origW) },
      font: { loadSystemFonts: false },
    });
    try {
      const renderedSvg = svgRenderer.render();
      try {
        rasterSourceBuffer = Buffer.from(renderedSvg.asPng());
        effectiveOrigW = renderedSvg.width || origW;
        effectiveOrigH = renderedSvg.height || origH;
      } finally {
        renderedSvg.free();
      }
    } finally {
      svgRenderer.free();
    }
  }

  const scaleX = targetW / srcW;
  const scaleY = targetH / srcH;
  const imgX = -srcX * scaleX;
  const imgY = -srcY * scaleY;
  const imgW = effectiveOrigW * scaleX;
  const imgH = effectiveOrigH * scaleY;

  const pinsMarkup = includePins && nodeThreads.length > 0
    ? buildPinsSvgElements(targetW, targetH, nodeThreads, true)
    : "";

  const href = "canvas-source-image";
  const compositeSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${targetW}" height="${targetH}" viewBox="0 0 ${targetW} ${targetH}">
    <defs><clipPath id="dc-crop"><rect x="0" y="0" width="${targetW}" height="${targetH}" /></clipPath></defs>
    <g clip-path="url(#dc-crop)">
      <image href="${href}" x="${imgX.toFixed(2)}" y="${imgY.toFixed(2)}" width="${imgW.toFixed(2)}" height="${imgH.toFixed(2)}" preserveAspectRatio="none" />
    </g>
    ${pinsMarkup}
  </svg>`;

  const resvg = new resvgMod.Resvg(compositeSvg, {
    fitTo: { mode: "width", value: targetW },
    font: { loadSystemFonts: false },
  });
  try {
    resvg.resolveImage(href, new Uint8Array(rasterSourceBuffer));
    const rendered = resvg.render();
    try {
      const pngBytes = rendered.asPng();
      return {
        buffer: Buffer.from(pngBytes),
        mimeType: "image/png",
        annotated: includePins && nodeThreads.length > 0,
        width: rendered.width,
        height: rendered.height,
        engine: "resvg-wasm",
      };
    } finally {
      rendered.free();
    }
  } finally {
    resvg.free();
  }
}

export async function renderAnnotatedBuffer(params: {
  rawBuffer: Buffer;
  nodeId: string;
  fallbackWidth: number;
  fallbackHeight: number;
  fallbackMimeType?: string;
  threads: CommentThread[];
  includePins?: boolean;
  crop?: ImageCrop | null;
}): Promise<AnnotatedImageResult> {
  const includePins = params.includePins !== false;
  const nodeThreads = params.threads.filter(
    (t) => t.anchor.kind === "node-point" && t.anchor.nodeId === params.nodeId,
  );

  const sharp = await loadSharp();
  if (sharp) {
    try {
      const base = sharp(params.rawBuffer);
      const meta = await base.metadata();
      const origW = meta.width || params.fallbackWidth || 800;
      const origH = meta.height || params.fallbackHeight || 600;

      const activeCrop = normalizeImageCrop(params.crop);
      const extractRect = activeCrop ? getCroppedPixelRect(origW, origH, activeCrop) : null;
      const sourceW = extractRect ? extractRect.width : origW;
      const sourceH = extractRect ? extractRect.height : origH;

      const scale = Math.min(1, MAX_OUTPUT_DIMENSION / Math.max(sourceW, sourceH));
      const targetW = Math.max(1, Math.round(sourceW * scale));
      const targetH = Math.max(1, Math.round(sourceH * scale));

      let pipeline = sharp(params.rawBuffer);
      if (extractRect) {
        pipeline = pipeline.extract(extractRect);
      }
      pipeline = pipeline.resize(targetW, targetH, { fit: "fill" });

      if (includePins && nodeThreads.length > 0) {
        const svg = buildPinsSvgOverlay(targetW, targetH, nodeThreads, false);
        pipeline = pipeline.composite([{ input: Buffer.from(svg), top: 0, left: 0 }]);
      }

      const outBuffer = await pipeline.png({ compressionLevel: 7 }).toBuffer();
      return {
        buffer: outBuffer,
        mimeType: "image/png",
        annotated: includePins && nodeThreads.length > 0,
        width: targetW,
        height: targetH,
        engine: "sharp",
      };
    } catch {
      // Fall through to portable WASM renderer
    }
  }

  try {
    const probed = probeImageDimensions(params.rawBuffer);
    const origW = probed?.width || params.fallbackWidth || 800;
    const origH = probed?.height || params.fallbackHeight || 600;
    const activeCrop = normalizeImageCrop(params.crop);
    const extractRect = activeCrop ? getCroppedPixelRect(origW, origH, activeCrop) : null;
    const sourceW = extractRect ? extractRect.width : origW;
    const sourceH = extractRect ? extractRect.height : origH;
    const scale = Math.min(1, MAX_OUTPUT_DIMENSION / Math.max(sourceW, sourceH));
    const targetW = Math.max(1, Math.round(sourceW * scale));
    const targetH = Math.max(1, Math.round(sourceH * scale));
    const mimeType = sniffImageMimeType(params.rawBuffer, params.fallbackMimeType || "image/png");

    const wasmResult = await renderWithResvgWasm({
      rawBuffer: params.rawBuffer,
      origW,
      origH,
      mimeType,
      extractRect,
      targetW,
      targetH,
      nodeThreads,
      includePins,
    });
    if (wasmResult) return wasmResult;
  } catch {
    // Fall through to passthrough
  }

  return {
    buffer: params.rawBuffer,
    mimeType: params.fallbackMimeType || "image/png",
    annotated: false,
    width: params.fallbackWidth,
    height: params.fallbackHeight,
    engine: "passthrough",
  };
}

export async function renderAnnotatedImage(params: {
  rawBuffer?: Buffer;
  diskPath?: string;
  node: ImageNode;
  threads: CommentThread[];
  includePins?: boolean;
}): Promise<AnnotatedImageResult> {
  const rawBuffer = params.rawBuffer ?? (params.diskPath ? fs.readFileSync(params.diskPath) : null);
  if (!rawBuffer) {
    throw new Error("renderAnnotatedImage requires rawBuffer or diskPath");
  }
  return renderAnnotatedBuffer({
    rawBuffer,
    nodeId: params.node.id,
    fallbackWidth: params.node.naturalWidth,
    fallbackHeight: params.node.naturalHeight,
    fallbackMimeType: params.node.mimeType,
    threads: params.threads,
    includePins: params.includePins,
    crop: params.node.crop ?? null,
  });
}
