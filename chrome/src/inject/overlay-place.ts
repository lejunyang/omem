// 页面浮层的摆放：标签、角标、说明气泡、胶囊放在元素的哪里。纯函数，单元测试在 overlay-place.test.ts。
// 坐标都是视口坐标（getBoundingClientRect 的那一套），浮层用 position: fixed 画；放不下时翻到另一边，最后夹在视口里。

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Size {
  width: number;
  height: number;
}

/** 离视口边至少留这么多 */
const EDGE = 4;

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, Math.max(min, max)));

/** 元素上方的标签（`span.tag.p 58×22`）：贴在左上角上面；上面放不下就放到下面。 */
export function placeLabel(rect: Rect, size: Size, viewport: Size, gap = 3): { x: number; y: number } {
  const above = rect.y - size.height - gap;
  const y = above >= EDGE ? above : Math.min(viewport.height - size.height - EDGE, rect.y + rect.height + gap);
  return { x: clamp(rect.x, EDGE, viewport.width - size.width - EDGE), y: Math.max(EDGE, y) };
}

/** 右上角的小圆标（Shift 加选的序号）：圆心压在角上。 */
export function placeCorner(rect: Rect, size: Size, viewport: Size): { x: number; y: number } {
  return {
    x: clamp(rect.x + rect.width - size.width / 2, EDGE, viewport.width - size.width - EDGE),
    y: clamp(rect.y - size.height / 2, EDGE, viewport.height - size.height - EDGE)
  };
}

/**
 * 元素下方的气泡（助手正在点这里、加标记的小弹层）：默认在下方，align 为 end 时右边和元素对齐、start 时左边对齐；
 * 下面放不下就翻到上方。arrowX 是小三角离气泡左边的距离（指向元素的水平中点）。
 */
export function placeCallout(
  rect: Rect,
  size: Size,
  viewport: Size,
  options: { gap?: number; align?: "start" | "end" } = {}
): { x: number; y: number; placement: "below" | "above"; arrowX: number } {
  const gap = options.gap ?? 10;
  const preferred = options.align === "start" ? rect.x : rect.x + rect.width - size.width;
  const x = clamp(preferred, EDGE * 2, viewport.width - size.width - EDGE * 2);
  const below = rect.y + rect.height + gap;
  const above = rect.y - gap - size.height;
  let placement: "below" | "above" = "below";
  let y = below;
  if (below + size.height > viewport.height - EDGE * 2 && above >= EDGE * 2) {
    placement = "above";
    y = above;
  }
  y = clamp(y, EDGE * 2, viewport.height - size.height - EDGE * 2);
  const arrowX = clamp(rect.x + rect.width / 2 - x, 14, size.width - 14);
  return { x, y, placement, arrowX };
}

/** 虚线框右上方的小胶囊（观察 · 条件 · 间隔）：横跨框的上边，离右边 10px。 */
export function placeTag(rect: Rect, size: Size, viewport: Size): { x: number; y: number } {
  return {
    x: clamp(rect.x + rect.width - size.width - 10, EDGE, viewport.width - size.width - EDGE),
    y: clamp(rect.y - size.height / 2, EDGE, viewport.height - size.height - EDGE)
  };
}

/**
 * 框了一块区域、要观察它：从区域中心那一点往外的一串元素（elementsFromPoint 的顺序，从里到外）里，
 * 挑第一个把区域整个包住的（留 slack 像素的余量）。包住它的最小元素也比区域大太多（面积超过 maxRatio 倍）时
 * 返回 -1：那是整个页面、整列这种，观察它等于观察整页，让本人换一个更具体的元素。
 */
export function pickRegionCandidate(rects: readonly Rect[], region: Rect, slack = 6, maxRatio = 6): number {
  const area = Math.max(1, region.width * region.height);
  for (let index = 0; index < rects.length; index++) {
    const rect = rects[index];
    const covers = rect.x <= region.x + slack && rect.y <= region.y + slack &&
      rect.x + rect.width >= region.x + region.width - slack && rect.y + rect.height >= region.y + region.height - slack;
    if (!covers) continue;
    return rect.width * rect.height <= area * maxRatio ? index : -1;
  }
  return -1;
}

/** 框往外扩几像素（高亮框不压住元素自己的边）。 */
export function inflate(rect: Rect, by: number): Rect {
  return { x: rect.x - by, y: rect.y - by, width: rect.width + by * 2, height: rect.height + by * 2 };
}
