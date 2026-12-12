import { expect, test } from "vitest";
import { dragMode, dragPath, pointInFrame, pointInViewport, scrollDelta } from "./actuator-geometry.ts";
test("坐标在视口内，边界、负值和非有限数值拒绝", () => {
  expect(pointInViewport({ x: 0, y: 0 }, 800, 600)).toBe(true);
  for (const point of [{ x: 800, y: 0 }, { x: -1, y: 0 }, { x: 0, y: 600 }, { x: NaN, y: 0 }]) expect(pointInViewport(point, 800, 600)).toBe(false);
});
test("iframe 坐标换算减边框并处理缩放", () => {
  expect(pointInFrame({ x: 124, y: 64 }, { left: 100, top: 40, width: 400, height: 200 }, { width: 200, height: 100, borderLeft: 2, borderTop: 2 })).toEqual({ x: 10, y: 10 });
});
test("拖拽路径十六段，线性插值到终点；auto 按 draggable 判断", () => {
  const points = dragPath({ x: 0, y: 0 }, { x: 160, y: 80 });
  expect(points).toHaveLength(16); expect(points[0]).toEqual({ x: 10, y: 5 }); expect(points.at(-1)).toEqual({ x: 160, y: 80 });
  expect(dragMode(undefined, true)).toBe("html5"); expect(dragMode("auto", false)).toBe("pointer");
  expect(dragMode("pointer", true)).toBe("pointer"); expect(dragMode("html5", false)).toBe("html5");
});
test("滚动支持方向、边界和像素增量", () => {
  expect(scrollDelta("down", 500, 1000)).toEqual({ x: 0, y: 800 });
  expect(scrollDelta("up", 500, 1000)).toEqual({ x: 0, y: -800 });
  expect(scrollDelta("top", 500, 1000)).toBe("top"); expect(scrollDelta("bottom", 500, 1000)).toBe("bottom");
  expect(scrollDelta("-10, 20.5", 500, 1000)).toEqual({ x: -10, y: 20.5 }); expect(() => scrollDelta("else", 500, 1000)).toThrow();
});
