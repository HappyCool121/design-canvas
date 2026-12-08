import type { CanvasGroup, CanvasNode } from "../../shared/types";

export const GROUP_PAD_X = 28;
export const GROUP_PAD_TOP = 32;
export const GROUP_PAD_BOTTOM = 64;
export const MIN_EMPTY_GROUP_WIDTH = 260;
export const MIN_EMPTY_GROUP_HEIGHT = 180;

export interface GroupMemberRenderSlot {
  x: number;
  y: number;
  stackIndex: number;
  stackCount: number;
  stackFactor: number;
  /** Deterministic z-index inside the stack (ordered by node zIndex ascending) */
  stackZIndex: number;
}

export interface GroupLayoutResult {
  minWidth: number;
  minHeight: number;
  /** 0 = fully expanded natural spacing, 1 = fully stacked card deck */
  stackFactor: number;
  /** True when 2+ members are actively compressing/overlapping as a card stack */
  isStacked: boolean;
  /** Non-zero only when fully expanded (`stackFactor === 0`) and group bounds shifted past natural member origin */
  anchorDelta: { dx: number; dy: number };
  positions: Map<string, GroupMemberRenderSlot>;
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.max(min, Math.min(max, value));
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/**
 * Computes the visual vertical footprint of a canvas card including its floating
 * header, media controls, and bottom context strip (consistent with server bounds).
 */
export function getNodeVisualHeight(node: CanvasNode): number {
  const headerAllowance = node.type === "web-preview" ? 72 : node.type === "video" ? 76 : 34;
  const footerAllowance = node.type === "note" ? 12 : 42;
  return node.height + headerAllowance + footerAllowance;
}

/**
 * If a member node extends beyond an expanded group's inner padding, returns the
 * minimal expanded group bounding box that accommodates the node without shrinking
 * any existing edges. Returns `null` when the node already fits inside the group.
 */
export function expandGroupBoundsToFitNode(
  group: Pick<CanvasGroup, "x" | "y" | "width" | "height">,
  node: CanvasNode,
): { x: number; y: number; width: number; height: number } | null {
  const reqLeft = Math.round(node.x - GROUP_PAD_X);
  const reqTop = Math.round(node.y - GROUP_PAD_TOP);
  const reqRight = Math.round(node.x + node.width + GROUP_PAD_X);
  const reqBottom = Math.round(node.y + getNodeVisualHeight(node) + GROUP_PAD_BOTTOM);

  const curRight = group.x + group.width;
  const curBottom = group.y + group.height;

  const nextLeft = Math.min(group.x, reqLeft);
  const nextTop = Math.min(group.y, reqTop);
  const nextRight = Math.max(curRight, reqRight);
  const nextBottom = Math.max(curBottom, reqBottom);

  if (
    nextLeft === group.x &&
    nextTop === group.y &&
    nextRight === curRight &&
    nextBottom === curBottom
  ) {
    return null;
  }

  return {
    x: nextLeft,
    y: nextTop,
    width: Math.max(MIN_EMPTY_GROUP_WIDTH, nextRight - nextLeft),
    height: Math.max(MIN_EMPTY_GROUP_HEIGHT, nextBottom - nextTop),
  };
}

/**
 * Computes deterministic, non-destructive card positions and minimum bounding limits
 * for an expanded group.
 *
 * - When the group bounding box fits all members' natural bounding box (`stackFactor === 0`),
 *   cards render at their natural spaced-out coordinates.
 * - As the group shrinks smaller than its members' natural bounding box (`0 < stackFactor <= 1`),
 *   cards progressively converge into a displaced overlapping stack ordered by `zIndex`.
 * - `minWidth` / `minHeight` lock the group from shrinking smaller than the card stack footprint.
 * - Expanding the group again smoothly spreads the cards right back to their original spacing.
 */
export function computeGroupLayout(
  group: Pick<CanvasGroup, "x" | "y" | "width" | "height">,
  members: CanvasNode[],
): GroupLayoutResult {
  const positions = new Map<string, GroupMemberRenderSlot>();

  if (members.length === 0) {
    return {
      minWidth: MIN_EMPTY_GROUP_WIDTH,
      minHeight: MIN_EMPTY_GROUP_HEIGHT,
      stackFactor: 0,
      isStacked: false,
      anchorDelta: { dx: 0, dy: 0 },
      positions,
    };
  }

  // Deterministic deck order: lowest zIndex at the back, highest zIndex on top
  const ordered = [...members].sort(
    (a, b) => a.zIndex - b.zIndex || a.x - b.x || a.y - b.y || a.id.localeCompare(b.id),
  );
  const count = ordered.length;

  const stepX = count > 1 ? Math.min(22, Math.max(10, Math.floor(132 / (count - 1)))) : 0;
  const stepY = count > 1 ? Math.min(18, Math.max(8, Math.floor(108 / (count - 1)))) : 0;

  let natMinX = Infinity;
  let natMinY = Infinity;
  let natMaxX = -Infinity;
  let natMaxY = -Infinity;
  let maxCardW = 0;
  let maxCardH = 0;

  for (const node of ordered) {
    const visualH = getNodeVisualHeight(node);
    natMinX = Math.min(natMinX, node.x);
    natMinY = Math.min(natMinY, node.y);
    natMaxX = Math.max(natMaxX, node.x + node.width);
    natMaxY = Math.max(natMaxY, node.y + visualH);
    maxCardW = Math.max(maxCardW, node.width);
    maxCardH = Math.max(maxCardH, visualH);
  }

  const natW = Math.max(1, natMaxX - natMinX);
  const natH = Math.max(1, natMaxY - natMinY);

  const stackW = maxCardW + (count - 1) * stepX;
  const stackH = maxCardH + (count - 1) * stepY;

  const minWidth = Math.max(MIN_EMPTY_GROUP_WIDTH, Math.ceil(stackW + GROUP_PAD_X * 2));
  const minHeight = Math.max(
    MIN_EMPTY_GROUP_HEIGHT,
    Math.ceil(stackH + GROUP_PAD_TOP + GROUP_PAD_BOTTOM),
  );

  const innerLeft = group.x + GROUP_PAD_X;
  const innerTop = group.y + GROUP_PAD_TOP;
  const innerW = Math.max(stackW, group.width - GROUP_PAD_X * 2);
  const innerH = Math.max(stackH, group.height - GROUP_PAD_TOP - GROUP_PAD_BOTTOM);

  const alphaX = natW > stackW ? clamp01((natW - innerW) / (natW - stackW)) : 0;
  const alphaY = natH > stackH ? clamp01((natH - innerH) / (natH - stackH)) : 0;
  const stackFactor = count > 1 ? Math.max(alphaX, alphaY) : 0;
  const isStacked = count > 1 && stackFactor > 0.04;

  const anchorX =
    innerW >= natW ? clamp(natMinX, innerLeft, innerLeft + innerW - natW) : innerLeft;
  const anchorY =
    innerH >= natH ? clamp(natMinY, innerTop, innerTop + innerH - natH) : innerTop;

  const stackOriginX = clamp(anchorX, innerLeft, innerLeft + innerW - stackW);
  const stackOriginY = clamp(anchorY, innerTop, innerTop + innerH - stackH);

  const baseZ = Math.max(20, ...ordered.map((n) => 20 + n.zIndex)) - (count - 1);

  for (let idx = 0; idx < count; idx++) {
    const node = ordered[idx];
    const relX = node.x - natMinX;
    const relY = node.y - natMinY;

    const expandedX = anchorX + relX;
    const expandedY = anchorY + relY;
    const stackedX = stackOriginX + idx * stepX;
    const stackedY = stackOriginY + idx * stepY;

    const x = Math.round(lerp(expandedX, stackedX, stackFactor));
    const y = Math.round(lerp(expandedY, stackedY, stackFactor));

    positions.set(node.id, {
      x,
      y,
      stackIndex: idx,
      stackCount: count,
      stackFactor,
      stackZIndex: Math.max(20, baseZ + idx),
    });
  }

  return {
    minWidth,
    minHeight,
    stackFactor,
    isStacked,
    anchorDelta:
      stackFactor === 0
        ? { dx: Math.round(anchorX - natMinX), dy: Math.round(anchorY - natMinY) }
        : { dx: 0, dy: 0 },
    positions,
  };
}
