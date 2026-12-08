import type { ImageCrop, ImageNode } from "./types.js";

export const FULL_IMAGE_CROP: ImageCrop = {
  x: 0,
  y: 0,
  width: 1,
  height: 1,
};

export const MIN_CROP_FRACTION = 0.02;

function round4(val: number): number {
  return Math.round(val * 10_000) / 10_000;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

/**
 * Clamps and normalizes an image crop rectangle into [0, 1].
 * Returns `null` if the crop effectively covers the full image.
 */
export function normalizeImageCrop(crop: ImageCrop | null | undefined): ImageCrop | null {
  if (!crop) return null;
  if (
    !Number.isFinite(crop.x) ||
    !Number.isFinite(crop.y) ||
    !Number.isFinite(crop.width) ||
    !Number.isFinite(crop.height)
  ) {
    return null;
  }

  const x = clamp(crop.x, 0, 1 - MIN_CROP_FRACTION);
  const y = clamp(crop.y, 0, 1 - MIN_CROP_FRACTION);
  const width = clamp(crop.width, MIN_CROP_FRACTION, 1 - x);
  const height = clamp(crop.height, MIN_CROP_FRACTION, 1 - y);

  if (x <= 0.001 && y <= 0.001 && width >= 0.999 && height >= 0.999) {
    return null;
  }

  return {
    x: round4(x),
    y: round4(y),
    width: round4(width),
    height: round4(height),
  };
}

export function isImageCropped(crop: ImageCrop | null | undefined): crop is ImageCrop {
  return normalizeImageCrop(crop) !== null;
}

/**
 * Returns the integer pixel extract rectangle for a given source image dimensions and optional crop.
 */
export function getCroppedPixelRect(
  naturalWidth: number,
  naturalHeight: number,
  crop?: ImageCrop | null,
): { left: number; top: number; width: number; height: number } {
  const safeW = Math.max(1, Math.round(naturalWidth));
  const safeH = Math.max(1, Math.round(naturalHeight));
  const norm = normalizeImageCrop(crop);
  if (!norm) {
    return { left: 0, top: 0, width: safeW, height: safeH };
  }

  const left = clamp(Math.round(norm.x * safeW), 0, Math.max(0, safeW - 1));
  const top = clamp(Math.round(norm.y * safeH), 0, Math.max(0, safeH - 1));
  const width = clamp(Math.round(norm.width * safeW), 1, safeW - left);
  const height = clamp(Math.round(norm.height * safeH), 1, safeH - top);
  return { left, top, width, height };
}

/**
 * Remaps normalized pin coordinates (nx, ny) from an old crop frame into a new crop frame
 * so pins remain anchored to the same visual spot on the underlying image.
 */
export function remapPinForCropChange(
  nx: number,
  ny: number,
  oldCrop: ImageCrop | null | undefined,
  newCrop: ImageCrop | null | undefined,
): { nx: number; ny: number } {
  const from = normalizeImageCrop(oldCrop) ?? FULL_IMAGE_CROP;
  const to = normalizeImageCrop(newCrop) ?? FULL_IMAGE_CROP;

  const fullX = from.x + nx * from.width;
  const fullY = from.y + ny * from.height;

  const nextNx = clamp((fullX - to.x) / to.width, 0, 1);
  const nextNy = clamp((fullY - to.y) / to.height, 0, 1);

  return {
    nx: round4(nextNx),
    ny: round4(nextNy),
  };
}

/**
 * Computes the virtual full-image canvas rectangle (world coordinates) behind a possibly cropped image node.
 */
export function getFullImageWorldRect(
  node: Pick<ImageNode, "x" | "y" | "width" | "height" | "crop">,
): { x: number; y: number; width: number; height: number } {
  const current = normalizeImageCrop(node.crop) ?? FULL_IMAGE_CROP;
  const fullW = node.width / current.width;
  const fullH = node.height / current.height;
  return {
    x: node.x - current.x * fullW,
    y: node.y - current.y * fullH,
    width: fullW,
    height: fullH,
  };
}

/**
 * Computes the updated canvas frame { x, y, width, height } for an image node when changing its crop,
 * keeping the visible image pixels anchored at their exact world coordinates without jumping.
 */
export function computeCroppedNodeFrame(
  node: Pick<ImageNode, "x" | "y" | "width" | "height" | "crop">,
  nextCrop: ImageCrop | null | undefined,
): { x: number; y: number; width: number; height: number; crop: ImageCrop | null } {
  const full = getFullImageWorldRect(node);
  const normalized = normalizeImageCrop(nextCrop);
  const target = normalized ?? FULL_IMAGE_CROP;

  const nextW = Math.max(80, Math.round(target.width * full.width));
  const nextH = Math.max(60, Math.round(target.height * full.height));
  const nextX = Math.round(full.x + target.x * full.width);
  const nextY = Math.round(full.y + target.y * full.height);

  return {
    x: nextX,
    y: nextY,
    width: nextW,
    height: nextH,
    crop: normalized,
  };
}
