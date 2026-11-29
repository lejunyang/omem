import { describe, expect, it } from "vitest";
import { inflate, pickRegionCandidate, placeCallout, placeCorner, placeLabel, placeTag } from "./overlay-place";

const viewport = { width: 1000, height: 700 };

describe("浮层的摆放", () => {
  it("标签贴在元素上方，上面放不下放到下面，左右夹在视口里", () => {
    expect(placeLabel({ x: 100, y: 200, width: 60, height: 22 }, { width: 120, height: 18 }, viewport)).toEqual({ x: 100, y: 179 });
    expect(placeLabel({ x: 100, y: 5, width: 60, height: 22 }, { width: 120, height: 18 }, viewport)).toEqual({ x: 100, y: 30 });
    expect(placeLabel({ x: 950, y: 200, width: 60, height: 22 }, { width: 120, height: 18 }, viewport).x).toBe(876);
    expect(placeLabel({ x: -40, y: 200, width: 60, height: 22 }, { width: 120, height: 18 }, viewport).x).toBe(4);
  });

  it("角标的圆心压在右上角", () => {
    expect(placeCorner({ x: 100, y: 100, width: 80, height: 30 }, { width: 18, height: 18 }, viewport)).toEqual({ x: 171, y: 91 });
    expect(placeCorner({ x: 900, y: 0, width: 100, height: 30 }, { width: 18, height: 18 }, viewport)).toEqual({ x: 978, y: 4 });
  });

  it("气泡默认在下方、右对齐；下面放不下翻到上方，小三角指着元素中点", () => {
    const below = placeCallout({ x: 600, y: 100, width: 120, height: 32 }, { width: 300, height: 40 }, viewport);
    expect(below).toMatchObject({ x: 420, y: 142, placement: "below" });
    expect(below.arrowX).toBe(240);
    const above = placeCallout({ x: 600, y: 640, width: 120, height: 32 }, { width: 300, height: 40 }, viewport);
    expect(above).toMatchObject({ y: 590, placement: "above" });
    const start = placeCallout({ x: 50, y: 100, width: 120, height: 32 }, { width: 260, height: 120 }, viewport, { align: "start" });
    expect(start.x).toBe(50);
  });

  it("气泡太宽时夹在视口里，小三角不出气泡", () => {
    const placed = placeCallout({ x: 0, y: 100, width: 20, height: 20 }, { width: 300, height: 40 }, viewport);
    expect(placed.x).toBe(8);
    expect(placed.arrowX).toBe(14);
  });

  it("胶囊横跨框的上边，离右边 10px", () => {
    expect(placeTag({ x: 100, y: 100, width: 400, height: 120 }, { width: 200, height: 20 }, viewport)).toEqual({ x: 290, y: 90 });
  });

  it("框的区域落到包住它的最小元素上，太大的不要", () => {
    const region = { x: 100, y: 100, width: 200, height: 80 };
    const rects = [
      { x: 120, y: 110, width: 40, height: 20 }, // 区域里的一小块：没包住
      { x: 96, y: 96, width: 210, height: 90 }, // 卡片：包住了
      { x: 0, y: 0, width: 1000, height: 700 } // 整页
    ];
    expect(pickRegionCandidate(rects, region)).toBe(1);
    expect(pickRegionCandidate([rects[0], rects[2]], region)).toBe(-1);
    expect(pickRegionCandidate([], region)).toBe(-1);
  });

  it("框往外扩", () => {
    expect(inflate({ x: 10, y: 10, width: 20, height: 20 }, 3)).toEqual({ x: 7, y: 7, width: 26, height: 26 });
  });
});
