import { describe, expect, it } from "vitest";
import type { CanvasGroup, NoteNode, WebPreviewNode } from "../../shared/types";
import {
  computeGroupLayout,
  expandGroupBoundsToFitNode,
  getNodeVisualHeight,
  GROUP_PAD_BOTTOM,
  GROUP_PAD_TOP,
  GROUP_PAD_X,
  MIN_EMPTY_GROUP_HEIGHT,
  MIN_EMPTY_GROUP_WIDTH,
} from "./groupLayout";

function makeNote(overrides: Partial<NoteNode> & { id: string }): NoteNode {
  return {
    type: "note",
    title: overrides.id,
    description: "",
    content: "Hello",
    color: "indigo",
    x: 100,
    y: 120,
    width: 300,
    height: 200,
    zIndex: 1,
    createdBy: "human",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makePreview(overrides: Partial<WebPreviewNode> & { id: string }): WebPreviewNode {
  return {
    type: "web-preview",
    title: overrides.id,
    description: "",
    source: { kind: "html", html: "<div>Hi</div>" },
    viewportPreset: "mobile",
    viewportWidth: 390,
    viewportHeight: 300,
    revision: 1,
    x: 460,
    y: 120,
    width: 320,
    height: 240,
    zIndex: 2,
    createdBy: "human",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeGroup(overrides: Partial<CanvasGroup> = {}): CanvasGroup {
  return {
    id: "grp-1",
    title: "Group 1",
    description: "",
    color: "indigo",
    x: 50,
    y: 60,
    width: 800,
    height: 520,
    collapsed: false,
    zIndex: 1,
    createdBy: "human",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("computeGroupLayout (progressive card-stacking on resize)", () => {
  it("returns default empty minimum bounds when group has no members", () => {
    const layout = computeGroupLayout(makeGroup(), []);
    expect(layout.minWidth).toBe(MIN_EMPTY_GROUP_WIDTH);
    expect(layout.minHeight).toBe(MIN_EMPTY_GROUP_HEIGHT);
    expect(layout.isStacked).toBe(false);
    expect(layout.stackFactor).toBe(0);
    expect(layout.positions.size).toBe(0);
  });

  it("preserves exact original positions when group fits all members naturally", () => {
    const note = makeNote({ id: "n1", x: 100, y: 120, width: 300, height: 200, zIndex: 1 });
    const preview = makePreview({ id: "n2", x: 460, y: 120, width: 320, height: 240, zIndex: 2 });
    const group = makeGroup({ x: 50, y: 60, width: 820, height: 520 });

    const layout = computeGroupLayout(group, [note, preview]);
    expect(layout.stackFactor).toBe(0);
    expect(layout.isStacked).toBe(false);
    expect(layout.positions.get("n1")).toMatchObject({ x: 100, y: 120 });
    expect(layout.positions.get("n2")).toMatchObject({ x: 460, y: 120 });
  });

  it("smoothly tiles cards inside inner bounds as group shrinks and locks at stack footprint", () => {
    const note = makeNote({ id: "n1", x: 100, y: 120, width: 300, height: 200, zIndex: 1 });
    const preview = makePreview({ id: "n2", x: 460, y: 120, width: 320, height: 240, zIndex: 2 });
    const members = [note, preview];

    const fullLayout = computeGroupLayout(makeGroup({ x: 50, y: 60, width: 820, height: 520 }), members);
    const minW = fullLayout.minWidth;
    const minH = fullLayout.minHeight;

    // Halfway shrink horizontally: cards move closer and stay strictly within group inner bounds
    const midWidth = Math.round((820 + minW) / 2);
    const midGroup = makeGroup({ x: 50, y: 60, width: midWidth, height: 520 });
    const midLayout = computeGroupLayout(midGroup, members);
    expect(midLayout.isStacked).toBe(true);
    expect(midLayout.stackFactor).toBeGreaterThan(0.2);
    expect(midLayout.stackFactor).toBeLessThan(0.95);

    for (const node of members) {
      const slot = midLayout.positions.get(node.id)!;
      expect(slot.x).toBeGreaterThanOrEqual(midGroup.x + GROUP_PAD_X);
      expect(slot.x + node.width).toBeLessThanOrEqual(midGroup.x + midGroup.width - GROUP_PAD_X);
      expect(slot.y).toBeGreaterThanOrEqual(midGroup.y + GROUP_PAD_TOP);
      expect(slot.y + getNodeVisualHeight(node)).toBeLessThanOrEqual(
        midGroup.y + midGroup.height - GROUP_PAD_BOTTOM,
      );
    }

    // At minimum stack limit: full deck displacement (card 2 offset right & down from card 1)
    const minGroup = makeGroup({ x: 50, y: 60, width: minW, height: minH });
    const stackedLayout = computeGroupLayout(minGroup, members);
    expect(stackedLayout.stackFactor).toBe(1);
    expect(stackedLayout.isStacked).toBe(true);

    const p1 = stackedLayout.positions.get("n1")!;
    const p2 = stackedLayout.positions.get("n2")!;
    expect(p2.x - p1.x).toBe(22);
    expect(p2.y - p1.y).toBe(18);
    expect(p2.stackZIndex).toBeGreaterThan(p1.stackZIndex);

    // Expanding back restores exact original spaced-out coordinates
    const reExpanded = computeGroupLayout(makeGroup({ x: 50, y: 60, width: 820, height: 520 }), members);
    expect(reExpanded.stackFactor).toBe(0);
    expect(reExpanded.isStacked).toBe(false);
    expect(reExpanded.positions.get("n1")).toMatchObject({ x: 100, y: 120 });
    expect(reExpanded.positions.get("n2")).toMatchObject({ x: 460, y: 120 });
  });

  it("orders deck stack by zIndex so clicking a back card flips it to the top", () => {
    const cardA = makeNote({ id: "a", x: 100, y: 100, width: 280, height: 180, zIndex: 5 });
    const cardB = makeNote({ id: "b", x: 420, y: 100, width: 280, height: 180, zIndex: 2 });
    const base = computeGroupLayout(makeGroup({ width: 800, height: 480 }), [cardA, cardB]);
    const stacked = computeGroupLayout(
      makeGroup({ x: 50, y: 60, width: base.minWidth, height: base.minHeight }),
      [cardA, cardB],
    );

    const slotA = stacked.positions.get("a")!;
    const slotB = stacked.positions.get("b")!;
    expect(slotA.stackIndex).toBe(1);
    expect(slotB.stackIndex).toBe(0);
    expect(slotA.stackZIndex).toBeGreaterThan(slotB.stackZIndex);
    expect(slotA.x).toBeGreaterThan(slotB.x);
    expect(slotA.y).toBeGreaterThan(slotB.y);
  });

  it("clamps single-member groups to the card footprint without marking as stacked", () => {
    const solo = makeNote({ id: "solo", x: 100, y: 120, width: 340, height: 220, zIndex: 1 });
    const layout = computeGroupLayout(makeGroup({ x: 50, y: 60, width: 500, height: 450 }), [solo]);
    expect(layout.isStacked).toBe(false);
    expect(layout.stackFactor).toBe(0);
    expect(layout.minWidth).toBe(340 + GROUP_PAD_X * 2);
    expect(layout.minHeight).toBe(getNodeVisualHeight(solo) + GROUP_PAD_TOP + GROUP_PAD_BOTTOM);
  });

  it("expands only exceeded edges when a member is dropped near an expanded group border", () => {
    const group = makeGroup({ x: 100, y: 100, width: 600, height: 420 });
    const inside = makeNote({ id: "in", x: 150, y: 150, width: 260, height: 180 });
    expect(expandGroupBoundsToFitNode(group, inside)).toBeNull();

    // Pushed near the right & bottom borders: right and bottom grow, left & top stay fixed
    const nearEdge = makeNote({ id: "edge", x: 480, y: 310, width: 300, height: 200 });
    const expanded = expandGroupBoundsToFitNode(group, nearEdge);
    expect(expanded).not.toBeNull();
    expect(expanded!.x).toBe(100);
    expect(expanded!.y).toBe(100);
    expect(expanded!.x + expanded!.width).toBe(480 + 300 + GROUP_PAD_X);
    expect(expanded!.y + expanded!.height).toBe(310 + getNodeVisualHeight(nearEdge) + GROUP_PAD_BOTTOM);

    // Pushed past left border: left shifts left, right stays >= original right
    const nearLeft = makeNote({ id: "left", x: 90, y: 140, width: 260, height: 180 });
    const expandedLeft = expandGroupBoundsToFitNode(group, nearLeft);
    expect(expandedLeft).not.toBeNull();
    expect(expandedLeft!.x).toBe(90 - GROUP_PAD_X);
    expect(expandedLeft!.x + expandedLeft!.width).toBe(700);
  });
});
