import type { CanvasNode } from "../../shared/types";

export interface ViewportState {
  panX: number;
  panY: number;
  zoom: number;
}

export const MIN_ZOOM = 0.15;
export const MAX_ZOOM = 4.0;

export function clampZoom(zoom: number): number {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom));
}

export function screenToWorld(
  screenX: number,
  screenY: number,
  viewport: ViewportState,
): { x: number; y: number } {
  return {
    x: (screenX - viewport.panX) / viewport.zoom,
    y: (screenY - viewport.panY) / viewport.zoom,
  };
}

export function worldToScreen(
  worldX: number,
  worldY: number,
  viewport: ViewportState,
): { x: number; y: number } {
  return {
    x: worldX * viewport.zoom + viewport.panX,
    y: worldY * viewport.zoom + viewport.panY,
  };
}

export function zoomAtPoint(
  viewport: ViewportState,
  targetZoom: number,
  pivotScreenX: number,
  pivotScreenY: number,
): ViewportState {
  const nextZoom = clampZoom(targetZoom);
  const worldPivot = screenToWorld(pivotScreenX, pivotScreenY, viewport);
  return {
    zoom: nextZoom,
    panX: pivotScreenX - worldPivot.x * nextZoom,
    panY: pivotScreenY - worldPivot.y * nextZoom,
  };
}

export function centerOnWorldPoint(
  worldX: number,
  worldY: number,
  containerWidth: number,
  containerHeight: number,
  zoom: number,
): ViewportState {
  const safeZoom = clampZoom(zoom);
  return {
    zoom: safeZoom,
    panX: containerWidth / 2 - worldX * safeZoom,
    panY: containerHeight / 2 - worldY * safeZoom,
  };
}

export function computeFitViewport(
  nodes: Pick<CanvasNode, "x" | "y" | "width" | "height">[],
  containerWidth: number,
  containerHeight: number,
  padding = 96,
): ViewportState {
  if (nodes.length === 0 || containerWidth <= 0 || containerHeight <= 0) {
    return { panX: 0, panY: 0, zoom: 1 };
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const node of nodes) {
    minX = Math.min(minX, node.x);
    minY = Math.min(minY, node.y);
    maxX = Math.max(maxX, node.x + node.width);
    maxY = Math.max(maxY, node.y + node.height);
  }

  const boundsW = Math.max(1, maxX - minX);
  const boundsH = Math.max(1, maxY - minY);
  const availW = Math.max(120, containerWidth - padding * 2);
  const availH = Math.max(120, containerHeight - padding * 2);

  const zoom = clampZoom(Math.min(1, availW / boundsW, availH / boundsH));
  const centerX = minX + boundsW / 2;
  const centerY = minY + boundsH / 2;

  return centerOnWorldPoint(centerX, centerY, containerWidth, containerHeight, zoom);
}
