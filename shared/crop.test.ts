import { describe, expect, it } from "vitest";
import {
  computeCroppedNodeFrame,
  getCroppedPixelRect,
  normalizeImageCrop,
  remapPinForCropChange,
} from "./crop.js";

describe("shared/crop helpers", () => {
  it("normalizes full-image crops to null and clamps bounds cleanly", () => {
    expect(normalizeImageCrop(null)).toBeNull();
    expect(normalizeImageCrop({ x: 0, y: 0, width: 1, height: 1 })).toBeNull();
    expect(normalizeImageCrop({ x: 0.0005, y: 0.0005, width: 0.9995, height: 0.9995 })).toBeNull();

    expect(normalizeImageCrop({ x: -0.2, y: 0.25, width: 0.5, height: 0.9 })).toEqual({
      x: 0,
      y: 0.25,
      width: 0.5,
      height: 0.75,
    });
  });

  it("computes integer pixel extraction rects within image bounds", () => {
    expect(getCroppedPixelRect(1000, 500, { x: 0.2, y: 0.1, width: 0.5, height: 0.6 })).toEqual({
      left: 200,
      top: 50,
      width: 500,
      height: 300,
    });

    expect(getCroppedPixelRect(800, 600, null)).toEqual({
      left: 0,
      top: 0,
      width: 800,
      height: 600,
    });
  });

  it("remaps comment pin coordinates across crop changes and resets", () => {
    const crop = { x: 0.2, y: 0.2, width: 0.5, height: 0.5 };
    // Point at (0.45, 0.45) on full image is exactly center (0.5, 0.5) of [0.2..0.7]
    expect(remapPinForCropChange(0.45, 0.45, null, crop)).toEqual({ nx: 0.5, ny: 0.5 });
    // Resetting crop back to full image restores (0.45, 0.45)
    expect(remapPinForCropChange(0.5, 0.5, crop, null)).toEqual({ nx: 0.45, ny: 0.45 });
  });

  it("anchors canvas frame coordinates when cropping and resetting", () => {
    const croppedFrame = computeCroppedNodeFrame(
      { x: 100, y: 200, width: 400, height: 300, crop: null },
      { x: 0.25, y: 0.5, width: 0.5, height: 0.5 },
    );
    expect(croppedFrame).toEqual({
      x: 200,
      y: 350,
      width: 200,
      height: 150,
      crop: { x: 0.25, y: 0.5, width: 0.5, height: 0.5 },
    });

    // Resetting back to full image restores the original canvas rect without jumping
    const restoredFrame = computeCroppedNodeFrame(croppedFrame, null);
    expect(restoredFrame).toEqual({
      x: 100,
      y: 200,
      width: 400,
      height: 300,
      crop: null,
    });
  });
});
