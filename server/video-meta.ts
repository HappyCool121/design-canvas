import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const ALLOWED_VIDEO_EXTENSIONS = new Set([".mp4", ".webm", ".mov", ".m4v", ".ogv", ".avi"]);

export const VIDEO_MIME_TO_EXT: Record<string, string> = {
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
  "video/x-m4v": ".m4v",
  "video/ogg": ".ogv",
  "video/x-msvideo": ".avi",
  "video/avi": ".avi",
};

export const VIDEO_EXT_TO_MIME: Record<string, string> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".m4v": "video/mp4",
  ".ogv": "video/ogg",
  ".avi": "video/x-msvideo",
};

export function detectVideoContainer(buffer: Buffer): { mimeType: string; ext: string } | null {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  // ISO BMFF (MP4 / MOV / M4V): box type at bytes 4..8
  const boxType = buffer.subarray(4, 8).toString("ascii");
  if (boxType === "ftyp" || boxType === "moov" || boxType === "mdat" || boxType === "wide" || boxType === "free") {
    const brand = boxType === "ftyp" ? buffer.subarray(8, 12).toString("ascii").trim() : "";
    if (brand === "qt") {
      return { mimeType: "video/quicktime", ext: ".mov" };
    }
    if (brand === "M4V") {
      return { mimeType: "video/x-m4v", ext: ".m4v" };
    }
    return { mimeType: "video/mp4", ext: ".mp4" };
  }
  // EBML (WebM): 0x1A 0x45 0xDF 0xA3
  if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
    return { mimeType: "video/webm", ext: ".webm" };
  }
  // Ogg container (OGV)
  if (buffer.subarray(0, 4).toString("ascii") === "OggS") {
    return { mimeType: "video/ogg", ext: ".ogv" };
  }
  // AVI / RIFF
  if (buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "AVI ") {
    return { mimeType: "video/x-msvideo", ext: ".avi" };
  }
  return null;
}

export function hasValidVideoSignature(buffer: Buffer): boolean {
  return detectVideoContainer(buffer) !== null;
}

export function isVideoMimeOrExt(mimeType?: string, filename?: string): boolean {
  const normalizedMime = (mimeType || "").toLowerCase().split(";")[0].trim();
  if (normalizedMime in VIDEO_MIME_TO_EXT || normalizedMime.startsWith("video/")) return true;
  if (filename) {
    const ext = path.extname(filename).toLowerCase();
    if (ext in VIDEO_EXT_TO_MIME) return true;
  }
  return false;
}

export function resolveVideoMimeAndExt(
  mimeType?: string,
  filename?: string,
  headerBuffer?: Buffer,
): { mimeType: string; ext: string } {
  const origExt = filename ? path.extname(filename).toLowerCase() : "";
  const normalizedMime = (mimeType || "").toLowerCase().split(";")[0].trim();
  const detected = headerBuffer ? detectVideoContainer(headerBuffer) : null;

  // Prefer validated container signature; allow caller MIME/ext only within the strict allowlist
  const mimeMappedExt = VIDEO_MIME_TO_EXT[normalizedMime];
  const origAllowedExt = origExt && ALLOWED_VIDEO_EXTENSIONS.has(origExt) ? origExt : undefined;

  let resolvedExt: string;
  if (detected) {
    // Allow compatible ISO BMFF variants (.mp4/.mov/.m4v) when header is ISO BMFF
    const isoVariants = new Set([".mp4", ".mov", ".m4v"]);
    if (isoVariants.has(detected.ext) && mimeMappedExt && isoVariants.has(mimeMappedExt)) {
      resolvedExt = mimeMappedExt;
    } else if (isoVariants.has(detected.ext) && origAllowedExt && isoVariants.has(origAllowedExt)) {
      resolvedExt = origAllowedExt;
    } else {
      resolvedExt = detected.ext;
    }
  } else {
    resolvedExt = mimeMappedExt || origAllowedExt || ".mp4";
  }

  if (!ALLOWED_VIDEO_EXTENSIONS.has(resolvedExt)) {
    resolvedExt = ".mp4";
  }
  const resolvedMime = VIDEO_EXT_TO_MIME[resolvedExt] || detected?.mimeType || "video/mp4";
  return { mimeType: resolvedMime, ext: resolvedExt };
}

export function formatVideoTimestamp(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const totalSec = Math.floor(seconds);
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad2 = (n: number) => String(n).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${pad2(mins)}:${pad2(secs)}` : `${mins}:${pad2(secs)}`;
}

export type VideoProbeStatus = "ok" | "tool_missing" | "invalid_media";

export interface ProbedVideoMeta {
  probeStatus: VideoProbeStatus;
  width?: number;
  height?: number;
  duration?: number;
}

/**
 * Probes video dimensions & duration via `ffprobe` if available on PATH.
 * Distinguishes missing `ffprobe` tooling (`tool_missing`) from unreadable or streamless media (`invalid_media`).
 */
export async function probeVideoMetadata(filePath: string): Promise<ProbedVideoMeta> {
  try {
    const { stdout } = await execFileAsync(
      "ffprobe",
      [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height:stream_tags=rotate:stream_side_data=rotation:format=duration",
        "-of",
        "json",
        filePath,
      ],
      { timeout: 8000, maxBuffer: 1024 * 1024 },
    );
    const parsed = JSON.parse(stdout) as {
      streams?: Array<{
        width?: number;
        height?: number;
        tags?: { rotate?: string };
        side_data_list?: Array<{ rotation?: number }>;
      }>;
      format?: { duration?: string };
    };
    const stream = parsed.streams?.[0];
    let width = typeof stream?.width === "number" && stream.width > 0 ? stream.width : undefined;
    let height = typeof stream?.height === "number" && stream.height > 0 ? stream.height : undefined;

    if (!width || !height || width <= 0 || height <= 0) {
      return { probeStatus: "invalid_media" };
    }

    // Account for 90° / 270° rotation metadata (common in mobile screen recordings)
    const tagRotate = stream?.tags?.rotate ? Math.abs(Number(stream.tags.rotate)) : 0;
    const sideRotate = stream?.side_data_list?.find((d) => typeof d.rotation === "number")?.rotation;
    const rotation = Math.abs(sideRotate ?? tagRotate) % 360;
    if (rotation === 90 || rotation === 270) {
      const tmp = width;
      width = height;
      height = tmp;
    }

    const rawDuration = parsed.format?.duration ? Number(parsed.format.duration) : undefined;
    const duration =
      rawDuration !== undefined && Number.isFinite(rawDuration) && rawDuration >= 0
        ? Number(rawDuration.toFixed(2))
        : undefined;

    return { probeStatus: "ok", width, height, duration };
  } catch (err) {
    const errCode =
      err && typeof err === "object" && "code" in err
        ? String((err as { code?: unknown }).code ?? "")
        : "";
    if (errCode === "ENOENT") {
      return { probeStatus: "tool_missing" };
    }
    return { probeStatus: "invalid_media" };
  }
}

/**
 * Extracts a PNG poster frame from `videoPath` to `posterPath` using `ffmpeg` if available.
 * Returns true if a non-empty PNG was written, false otherwise.
 */
export async function extractVideoPoster(
  videoPath: string,
  posterPath: string,
  timestampSec?: number,
): Promise<boolean> {
  const candidates =
    timestampSec !== undefined && Number.isFinite(timestampSec) && timestampSec > 0
      ? [timestampSec, 0]
      : [0.25, 0];

  for (const ts of candidates) {
    try {
      await execFileAsync(
        "ffmpeg",
        [
          "-y",
          "-loglevel",
          "error",
          "-ss",
          String(ts),
          "-i",
          videoPath,
          "-frames:v",
          "1",
          "-vf",
          "scale='min(1600,iw)':-2",
          posterPath,
        ],
        { timeout: 10000 },
      );
      if (fs.existsSync(posterPath) && fs.statSync(posterPath).size > 0) {
        return true;
      }
    } catch {
      // Try next candidate timestamp or gracefully give up if ffmpeg isn't installed
    }
  }
  return false;
}

/**
 * Extracts a single video frame as a PNG buffer at `timestampSec` using `ffmpeg`.
 * Returns null if extraction fails or ffmpeg is unavailable.
 */
export async function extractVideoFrameBuffer(
  videoPath: string,
  timestampSec = 0,
): Promise<Buffer | null> {
  const safeTs = Number.isFinite(timestampSec) && timestampSec >= 0 ? timestampSec : 0;
  try {
    const { stdout } = await execFileAsync(
      "ffmpeg",
      [
        "-loglevel",
        "error",
        "-ss",
        String(safeTs),
        "-i",
        videoPath,
        "-frames:v",
        "1",
        "-vf",
        "scale='min(1600,iw)':-2",
        "-f",
        "image2pipe",
        "-vcodec",
        "png",
        "pipe:1",
      ],
      { timeout: 10000, maxBuffer: 15 * 1024 * 1024, encoding: "buffer" },
    );
    if (Buffer.isBuffer(stdout) && stdout.length > 0) {
      return stdout;
    }
  } catch {
    // Fallback to null
  }
  return null;
}
