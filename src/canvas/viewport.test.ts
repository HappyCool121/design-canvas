import { describe, expect, it } from "vitest";
import {
  MAX_ZOOM,
  MIN_ZOOM,
  computeBoundingBox,
  computeFitViewport,
  computePinInverseScale,
  getVisibleWorldBounds,
  pointInRect,
  rectsIntersect,
  screenToWorld,
  worldToScreen,
  zoomAtPoint,
} from "./viewport";

describe("viewport coordinate math", () => {
  it("round-trips screen <-> world coordinates accurately", () => {
    const vp = { panX: 140, panY: -80, zoom: 1.5 };
    const world = screenToWorld(440, 220, vp);
    expect(world.x).toBeCloseTo(200, 6);
    expect(world.y).toBeCloseTo(200, 6);

    const screen = worldToScreen(world.x, world.y, vp);
    expect(screen.x).toBeCloseTo(440, 6);
    expect(screen.y).toBeCloseTo(220, 6);
  });

  it("keeps the world point under cursor stationary when zooming", () => {
    const vp = { panX: 50, panY: 30, zoom: 1 };
    const pivotX = 400;
    const pivotY = 300;
    const before = screenToWorld(pivotX, pivotY, vp);

    const next = zoomAtPoint(vp, 2.2, pivotX, pivotY);
    const after = screenToWorld(pivotX, pivotY, next);

    expect(next.zoom).toBeCloseTo(2.2, 6);
    expect(after.x).toBeCloseTo(before.x, 6);
    expect(after.y).toBeCloseTo(before.y, 6);
  });

  it("clamps zoom within MIN_ZOOM and MAX_ZOOM", () => {
    const vp = { panX: 0, panY: 0, zoom: 1 };
    expect(zoomAtPoint(vp, 0.01, 100, 100).zoom).toBe(MIN_ZOOM);
    expect(zoomAtPoint(vp, 50, 100, 100).zoom).toBe(MAX_ZOOM);
  });

  it("computes fit-to-content viewport centering all nodes", () => {
    const fit = computeFitViewport(
      [
        { x: 100, y: 100, width: 400, height: 300 },
        { x: 700, y: 200, width: 300, height: 300 },
      ],
      1000,
      800,
      100,
    );
    // Bounds span x: 100..1000 (w=900), y: 100..500 (h=400); available is 800x600 => zoom = 800/900
    expect(fit.zoom).toBeCloseTo(800 / 900, 4);
    const centerScreen = worldToScreen(550, 300, fit);
    expect(centerScreen.x).toBeCloseTo(500, 3);
    expect(centerScreen.y).toBeCloseTo(400, 3);
  });

  it("computes visible world culling bounds, intersections, and group bounding boxes", () => {
    const vp = { panX: -200, panY: -100, zoom: 1 };
    const bounds = getVisibleWorldBounds(vp, 1000, 600, 100);
    expect(bounds).toEqual({ x: 100, y: 0, width: 1200, height: 800 });

    expect(rectsIntersect(bounds, { x: 200, y: 100, width: 300, height: 200 })).toBe(true);
    expect(rectsIntersect(bounds, { x: 2000, y: 100, width: 300, height: 200 })).toBe(false);

    expect(pointInRect(250, 150, { x: 200, y: 100, width: 100, height: 100 })).toBe(true);
    expect(pointInRect(350, 150, { x: 200, y: 100, width: 100, height: 100 })).toBe(false);

    const box = computeBoundingBox(
      [
        { x: 100, y: 100, width: 200, height: 150 },
        { x: 400, y: 200, width: 100, height: 100 },
      ],
      { x: 40, top: 60, bottom: 50 },
    );
    expect(box).toEqual({ x: 60, y: 40, width: 480, height: 310 });
    expect(computePinInverseScale(0.25)).toBe(1.65);
    expect(computePinInverseScale(3)).toBe(0.65);
  });
});
