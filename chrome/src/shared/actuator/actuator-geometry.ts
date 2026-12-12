import type { ActuatorPoint, ActuatorStep } from "../bridge/bridge-protocol.ts";
/** 输入是视口 CSS 像素；DPR 只用于从截图换算，不参与页面坐标。 */
export function pointInViewport(point: ActuatorPoint, width: number, height: number): boolean {
  return Number.isFinite(point.x) && Number.isFinite(point.y) && point.x >= 0 && point.y >= 0 && point.x < width && point.y < height;
}
/** 包括 iframe 边框与 CSS 缩放；任意旋转/透视变换不在矩形换算的范围内。 */
export function pointInFrame(point: ActuatorPoint, box: { left: number; top: number; width: number; height: number }, size: { width: number; height: number; borderLeft: number; borderTop: number }): ActuatorPoint {
  return { x: (point.x - box.left) * size.width / box.width - size.borderLeft,
    y: (point.y - box.top) * size.height / box.height - size.borderTop };
}
export function dragPath(from: ActuatorPoint, to: ActuatorPoint, segments = 16): ActuatorPoint[] {
  return Array.from({ length: segments }, (_, i) => ({ x: from.x + (to.x - from.x) * (i + 1) / segments, y: from.y + (to.y - from.y) * (i + 1) / segments }));
}
export function dragMode(mode: ActuatorStep["mode"], draggable: boolean): "pointer" | "html5" {
  return !mode || mode === "auto" ? draggable ? "html5" : "pointer" : mode;
}
export function scrollDelta(value: string, width: number, height: number): ActuatorPoint | "top" | "bottom" {
  if (value === "top" || value === "bottom") return value;
  if (value === "up" || value === "down") return { x: 0, y: height * .8 * (value === "up" ? -1 : 1) };
  const [x, y] = value.split(",").map(Number);
  if (!/^\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)\s*,\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)\s*$/.test(value) || !Number.isFinite(x) || !Number.isFinite(y)) throw new Error("滚动 value 应为 up/down/top/bottom 或 x,y 像素增量");
  return { x: x!, y: y! };
}
