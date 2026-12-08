import fs from "node:fs";
import sharp from "sharp";
import type { CommentThread, ImageCrop, ImageNode } from "../shared/types.js";
import { getCroppedPixelRect, normalizeImageCrop } from "../shared/crop.js";

export interface AnnotatedImageResult {
  buffer: Buffer;
  mimeType: string;
  annotated: boolean;
  width: number;
  height: number;
}

const MAX_OUTPUT_DIMENSION = 1600;

function pinFillColor(thread: CommentThread): string {
  if (thread.status === "resolved") return "#64748B";
  const firstAuthor = thread.messages[0]?.author;
  return firstAuthor === "agent" ? "#059669" : "#4F46E5";
}

function buildPinsSvgOverlay(
  width: number,
  height: number,
  threads: CommentThread[],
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

    elements.push(`
      <g>
        <line x1="${cx}" y1="${cy}" x2="${badgeX}" y2="${badgeY}" stroke="#FFFFFF" stroke-width="${strokeWidth + 2}" stroke-linecap="round" opacity="0.95" />
        <line x1="${cx}" y1="${cy}" x2="${badgeX}" y2="${badgeY}" stroke="${fill}" stroke-width="${strokeWidth}" stroke-linecap="round" />
        <circle cx="${cx}" cy="${cy}" r="${dotRadius + 2}" fill="#FFFFFF" />
        <circle cx="${cx}" cy="${cy}" r="${dotRadius}" fill="${fill}" />
        <circle cx="${badgeX}" cy="${badgeY}" r="${radius + strokeWidth}" fill="#FFFFFF" opacity="0.96" />
        <circle cx="${badgeX}" cy="${badgeY}" r="${radius}" fill="${fill}" />
        <text
          x="${badgeX}"
          y="${badgeY}"
          fill="#FFFFFF"
          font-family="Inter, -apple-system, BlinkMacSystemFont, Helvetica, Arial, sans-serif"
          font-size="${fontSize}"
          font-weight="700"
          text-anchor="middle"
          dominant-baseline="central"
        >${thread.pinNumber}</text>
      </g>
    `);
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${elements.join("")}</svg>`;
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
      const svg = buildPinsSvgOverlay(targetW, targetH, nodeThreads);
      pipeline = pipeline.composite([{ input: Buffer.from(svg), top: 0, left: 0 }]);
    }

    const outBuffer = await pipeline.png({ compressionLevel: 7 }).toBuffer();
    return {
      buffer: outBuffer,
      mimeType: "image/png",
      annotated: includePins && nodeThreads.length > 0,
      width: targetW,
      height: targetH,
    };
  } catch {
    return {
      buffer: params.rawBuffer,
      mimeType: params.fallbackMimeType || "image/png",
      annotated: false,
      width: params.fallbackWidth,
      height: params.fallbackHeight,
    };
  }
}

export async function renderAnnotatedImage(params: {
  diskPath: string;
  node: ImageNode;
  threads: CommentThread[];
  includePins?: boolean;
}): Promise<AnnotatedImageResult> {
  const rawBuffer = fs.readFileSync(params.diskPath);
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
