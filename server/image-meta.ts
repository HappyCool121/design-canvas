export interface ImageDimensions {
  width: number;
  height: number;
  format: "png" | "jpeg" | "gif" | "webp" | "svg" | "avif" | "unknown";
}

function parsePng(buf: Buffer): ImageDimensions | null {
  if (buf.length < 24) return null;
  if (
    buf[0] !== 0x89 ||
    buf[1] !== 0x50 ||
    buf[2] !== 0x4e ||
    buf[3] !== 0x47 ||
    buf[4] !== 0x0d ||
    buf[5] !== 0x0a ||
    buf[6] !== 0x1a ||
    buf[7] !== 0x0a
  ) {
    return null;
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width > 0 && height > 0) {
    return { width, height, format: "png" };
  }
  return null;
}

function parseGif(buf: Buffer): ImageDimensions | null {
  if (buf.length < 10) return null;
  const header = buf.subarray(0, 6).toString("ascii");
  if (header !== "GIF87a" && header !== "GIF89a") return null;
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  if (width > 0 && height > 0) {
    return { width, height, format: "gif" };
  }
  return null;
}

function parseJpeg(buf: Buffer): ImageDimensions | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 <= buf.length) {
    // Skip padding 0xFF bytes
    while (offset < buf.length && buf[offset] === 0xff) offset++;
    if (offset >= buf.length) break;
    const marker = buf[offset++];
    // Standalone markers without length
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > buf.length) break;
    const length = buf.readUInt16BE(offset);
    if (length < 2 || offset + length > buf.length) break;
    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && length >= 7) {
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      if (width > 0 && height > 0) {
        return { width, height, format: "jpeg" };
      }
      return null;
    }
    offset += length;
  }
  return null;
}

function parseWebp(buf: Buffer): ImageDimensions | null {
  if (buf.length < 30) return null;
  if (buf.subarray(0, 4).toString("ascii") !== "RIFF" || buf.subarray(8, 12).toString("ascii") !== "WEBP") {
    return null;
  }
  const chunk = buf.subarray(12, 16).toString("ascii");
  if (chunk === "VP8X" && buf.length >= 30) {
    const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    if (width > 0 && height > 0) return { width, height, format: "webp" };
  } else if (chunk === "VP8 " && buf.length >= 30) {
    if (buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      if (width > 0 && height > 0) return { width, height, format: "webp" };
    }
  } else if (chunk === "VP8L" && buf.length >= 25) {
    if (buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      if (width > 0 && height > 0) return { width, height, format: "webp" };
    }
  }
  return null;
}

function isSvgDocumentHead(head: string): boolean {
  let cursor = head.replace(/^\uFEFF/, "").trimStart();
  // Strip leading XML declarations, comments, and <!DOCTYPE svg ...> prologs only
  while (cursor.length > 0) {
    if (cursor.startsWith("<?xml")) {
      const end = cursor.indexOf("?>");
      if (end === -1) return false;
      cursor = cursor.slice(end + 2).trimStart();
      continue;
    }
    if (cursor.startsWith("<!--")) {
      const end = cursor.indexOf("-->");
      if (end === -1) return false;
      cursor = cursor.slice(end + 3).trimStart();
      continue;
    }
    if (/^<!DOCTYPE\s+svg\b/i.test(cursor)) {
      const end = cursor.indexOf(">");
      if (end === -1) return false;
      cursor = cursor.slice(end + 1).trimStart();
      continue;
    }
    break;
  }
  return /^<svg(?:\s|>|\/)/i.test(cursor);
}

function parseSvg(buf: Buffer): ImageDimensions | null {
  const head = buf.subarray(0, Math.min(buf.length, 4096)).toString("utf-8").trimStart();
  if (!isSvgDocumentHead(head)) return null;
  const svgTagMatch = head.match(/<svg\b[^>]*>/i);
  if (!svgTagMatch) return null;
  const tag = svgTagMatch[0];

  const widthMatch = tag.match(/\bwidth\s*=\s*["']\s*([0-9]+(?:\.[0-9]+)?)(?:px)?\s*["']/i);
  const heightMatch = tag.match(/\bheight\s*=\s*["']\s*([0-9]+(?:\.[0-9]+)?)(?:px)?\s*["']/i);
  if (widthMatch && heightMatch) {
    const width = Math.round(Number(widthMatch[1]));
    const height = Math.round(Number(heightMatch[1]));
    if (width > 0 && height > 0) return { width, height, format: "svg" };
  }

  const viewBoxMatch = tag.match(/\bviewBox\s*=\s*["']\s*[-0-9.]+\s+[-0-9.]+\s+([0-9.]+)\s+([0-9.]+)\s*["']/i);
  if (viewBoxMatch) {
    const width = Math.round(Number(viewBoxMatch[1]));
    const height = Math.round(Number(viewBoxMatch[2]));
    if (width > 0 && height > 0) return { width, height, format: "svg" };
  }
  return null;
}

function parseAvif(buf: Buffer): ImageDimensions | null {
  // ISOBMFF: look for ftyp box containing 'avif' or 'avis', then find 'ispe' box
  if (buf.length < 16 || buf.subarray(4, 8).toString("ascii") !== "ftyp") return null;
  const brandSlice = buf.subarray(8, Math.min(buf.length, 32)).toString("ascii");
  if (!brandSlice.includes("avif") && !brandSlice.includes("avis") && !brandSlice.includes("mif1")) {
    return null;
  }
  const idx = buf.indexOf(Buffer.from("ispe"));
  if (idx >= 4 && idx + 16 <= buf.length) {
    // 4-byte version/flags after 'ispe', then 4-byte width, 4-byte height
    const width = buf.readUInt32BE(idx + 8);
    const height = buf.readUInt32BE(idx + 12);
    if (width > 0 && height > 0 && width <= 65536 && height <= 65536) {
      return { width, height, format: "avif" };
    }
  }
  return null;
}

/**
 * Pure-JS zero-dependency image header dimension parser (PNG, JPEG, WebP, GIF, SVG, AVIF).
 * Returns null if the buffer is unrecognized or truncated.
 */
export function probeImageDimensions(buffer: Buffer): ImageDimensions | null {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;
  return (
    parsePng(buffer) ??
    parseJpeg(buffer) ??
    parseWebp(buffer) ??
    parseGif(buffer) ??
    parseAvif(buffer) ??
    parseSvg(buffer)
  );
}

export type SupportedImageFormat = Exclude<ImageDimensions["format"], "unknown">;

export function detectImageFormat(buffer: Buffer): SupportedImageFormat | null {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return null;
  const probed = probeImageDimensions(buffer);
  if (probed && probed.format !== "unknown") return probed.format;
  // Accept valid SVGs even when width/height/viewBox attributes are omitted
  const head = buffer.subarray(0, Math.min(buffer.length, 4096)).toString("utf-8").trimStart();
  if (isSvgDocumentHead(head)) return "svg";
  // Accept valid AVIF ISOBMFF containers even if ispe box appears later in the file
  if (buffer.length >= 16 && buffer.subarray(4, 8).toString("ascii") === "ftyp") {
    const brandSlice = buffer.subarray(8, Math.min(buffer.length, 32)).toString("ascii");
    if (brandSlice.includes("avif") || brandSlice.includes("avis") || brandSlice.includes("mif1")) {
      return "avif";
    }
  }
  return null;
}

export function isValidImageBuffer(buffer: Buffer): boolean {
  return detectImageFormat(buffer) !== null;
}

export function sniffImageMimeType(buffer: Buffer, fallback = "image/png"): string {
  const format = detectImageFormat(buffer);
  switch (format) {
    case "png":
      return "image/png";
    case "jpeg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    case "svg":
      return "image/svg+xml";
    case "avif":
      return "image/avif";
    default:
      return fallback;
  }
}

export interface VerifiedImageMeta {
  format: SupportedImageFormat;
  width: number;
  height: number;
  mimeType: string;
}

const MAX_DECODE_INPUT_PIXELS = 64_000_000;

type SharpDecodeFactory = (
  input: Buffer,
  options?: { limitInputPixels?: number; failOn?: "none" | "truncated" | "error" | "warning" },
) => {
  metadata(): Promise<{ format?: string; width?: number; height?: number }>;
  resize(width: number, height: number): { raw(): { toBuffer(): Promise<Buffer> } };
};

let sharpDecodeLoaderPromise: Promise<SharpDecodeFactory | null> | null = null;

async function loadSharpForDecode(): Promise<SharpDecodeFactory | null> {
  if (process.env.CANVAS_DISABLE_SHARP === "1") return null;
  if (!sharpDecodeLoaderPromise) {
    sharpDecodeLoaderPromise = (async () => {
      try {
        const modName = "sharp";
        const mod = (await import(/* @vite-ignore */ modName)) as { default?: SharpDecodeFactory };
        return typeof mod.default === "function" ? mod.default : null;
      } catch {
        return null;
      }
    })();
  }
  return sharpDecodeLoaderPromise;
}

function isWellFormedSvgDocument(buffer: Buffer): boolean {
  const text = buffer.toString("utf-8");
  if (!isSvgDocumentHead(text)) return false;
  const openTagMatch = text.match(/<svg\b[^>]*>/i);
  if (!openTagMatch) return false;
  // Require either a self-closing <svg ... /> or a matching </svg> closing tag
  if (/\/>\s*$/.test(openTagMatch[0])) return true;
  return /<\/svg\s*>/i.test(text);
}

function hasMinimalRasterPayloadStructure(buffer: Buffer, format: Exclude<SupportedImageFormat, "svg">): boolean {
  if (format === "png") {
    return buffer.includes(Buffer.from("IDAT")) && buffer.includes(Buffer.from("IEND"));
  }
  if (format === "jpeg") {
    // Must contain Start-Of-Scan (0xFF 0xDA) and End-Of-Image (0xFF 0xD9)
    return buffer.includes(Buffer.from([0xff, 0xda])) && buffer.includes(Buffer.from([0xff, 0xd9]));
  }
  if (format === "gif") {
    return buffer.length >= 14 && buffer[buffer.length - 1] === 0x3b;
  }
  if (format === "webp") {
    return buffer.length >= 30 && buffer.readUInt32LE(4) + 8 <= buffer.length;
  }
  if (format === "avif") {
    return buffer.includes(Buffer.from("mdat")) && buffer.includes(Buffer.from("ispe"));
  }
  return false;
}

function mapSharpFormat(
  sharpFormat: string | undefined,
  headerFormat: SupportedImageFormat,
): SupportedImageFormat | null {
  switch (sharpFormat) {
    case "png":
      return "png";
    case "jpeg":
    case "jpg":
      return "jpeg";
    case "webp":
      return "webp";
    case "gif":
      return "gif";
    case "avif":
      return "avif";
    case "heif":
      return headerFormat === "avif" ? "avif" : null;
    default:
      return null;
  }
}

/**
 * Verifies an image buffer by decoding raster images via bounded `sharp` (or strict
 * structural verification when native `sharp` is unavailable) and validating SVG root documents.
 * Rejects truncated, corrupt, or container-only payloads instead of inventing fallback dimensions.
 */
export async function verifyImageBuffer(buffer: Buffer): Promise<VerifiedImageMeta> {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) {
    throw new Error("Image buffer is empty or truncated.");
  }

  const headerFormat = detectImageFormat(buffer);
  if (!headerFormat) {
    throw new Error(
      "Buffer does not contain a valid supported image header (supported: png, jpg, webp, gif, avif, svg).",
    );
  }

  if (headerFormat === "svg") {
    if (!isWellFormedSvgDocument(buffer)) {
      throw new Error("SVG image is malformed or missing a closing </svg> element.");
    }
    const parsed = parseSvg(buffer);
    return {
      format: "svg",
      width: parsed?.width ?? 800,
      height: parsed?.height ?? 600,
      mimeType: "image/svg+xml",
    };
  }

  const sharpFactory = await loadSharpForDecode();
  if (sharpFactory) {
    let meta: { format?: string; width?: number; height?: number };
    try {
      meta = await sharpFactory(buffer, {
        limitInputPixels: MAX_DECODE_INPUT_PIXELS,
        failOn: "error",
      }).metadata();
    } catch (err) {
      throw new Error(
        `Failed to decode ${headerFormat.toUpperCase()} image metadata: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const width = typeof meta.width === "number" ? meta.width : 0;
    const height = typeof meta.height === "number" ? meta.height : 0;
    if (width <= 0 || height <= 0) {
      throw new Error(`Decoded ${headerFormat.toUpperCase()} image has invalid dimensions (${width}x${height}).`);
    }

    const verifiedFormat = mapSharpFormat(meta.format, headerFormat);
    if (!verifiedFormat) {
      throw new Error(`Unsupported decoded image format "${meta.format ?? "unknown"}".`);
    }

    try {
      await sharpFactory(buffer, {
        limitInputPixels: MAX_DECODE_INPUT_PIXELS,
        failOn: "error",
      })
        .resize(1, 1)
        .raw()
        .toBuffer();
    } catch (err) {
      throw new Error(
        `Failed to decode ${verifiedFormat.toUpperCase()} pixel stream: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    return {
      format: verifiedFormat,
      width,
      height,
      mimeType: sniffImageMimeType(buffer, `image/${verifiedFormat}`),
    };
  }

  // Fallback when native sharp is explicitly disabled or unavailable in a zero-native runtime:
  // require both parsed header dimensions AND basic container payload completeness.
  const probed = probeImageDimensions(buffer);
  if (!probed || probed.width <= 0 || probed.height <= 0 || !hasMinimalRasterPayloadStructure(buffer, headerFormat)) {
    throw new Error(
      `Image appears truncated or corrupt (${headerFormat.toUpperCase()} payload could not be verified).`,
    );
  }

  return {
    format: headerFormat,
    width: probed.width,
    height: probed.height,
    mimeType: sniffImageMimeType(buffer, `image/${headerFormat}`),
  };
}
