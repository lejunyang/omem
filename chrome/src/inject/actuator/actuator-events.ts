import type { ActuatorPoint, ActuatorStep } from "../../shared/bridge/bridge-protocol.ts";
import { dragMode, dragPath, pointInViewport, scrollDelta } from "../../shared/actuator/actuator-geometry.ts";
import { composedParent, shadowOf, treeElements } from "./actuator-tree.ts";

export function center(element: Element): ActuatorPoint {
  const box = element.getBoundingClientRect(); return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
}
/** elementFromPoint 在宿主处停下时，继续下探 open/closed root。 */
export function elementAtPoint(point: ActuatorPoint): Element | null {
  if (!pointInViewport(point, innerWidth, innerHeight)) throw new Error("坐标在视口外，请使用视口 CSS 像素");
  let element = document.elementFromPoint(point.x, point.y);
  while (element) {
    const inner = shadowOf(element)?.elementFromPoint(point.x, point.y);
    if (!inner || inner === element) break;
    element = inner;
  }
  return element;
}
function mouse(element: Element, type: string, point: ActuatorPoint, button = 0, buttons = 0, detail = 0): boolean {
  const init = { bubbles: !["pointerenter", "mouseenter"].includes(type), composed: true, cancelable: true, clientX: point.x, clientY: point.y, button, buttons, detail, view: window };
  return element.dispatchEvent(type.startsWith("pointer") ? new PointerEvent(type, { ...init, pointerId: 1, pointerType: "mouse", isPrimary: true }) : new MouseEvent(type, init));
}
let hovered: Element | null = null;
/** 悬停保留到下一次指针动作，让菜单在后续点击前保持打开。 */
export function hover(element: Element, point: ActuatorPoint) {
  if (hovered && hovered !== element) {
    for (const type of ["pointerout", "pointerleave", "mouseout", "mouseleave"]) mouse(hovered, type, point);
  }
  hovered = element;
  for (const type of ["pointerover", "pointerenter", "pointermove", "mouseover", "mouseenter", "mousemove"]) mouse(element, type, point);
}
/** 下拉框、菜单常只监听 mousedown/pointerdown，必须先交完整按下序列。
 * dispatchEvent(click) 仍触发浏览器的链接、复选框和提交默认行为；不用再 el.click() 造成两次激活。 */
export function click(element: Element, point: ActuatorPoint, detail = 1) {
  for (const type of ["pointerover", "pointerenter", "mouseover"]) mouse(element, type, point);
  const pointer = mouse(element, "pointerdown", point, 0, 1, detail);
  const down = mouse(element, "mousedown", point, 0, 1, detail);
  if (pointer && down && element instanceof HTMLElement) element.focus();
  mouse(element, "pointerup", point, 0, 0, detail); mouse(element, "mouseup", point, 0, 0, detail);
  mouse(element, "click", point, 0, 0, detail);
}
export function rightClick(element: Element, point: ActuatorPoint) {
  for (const type of ["pointerdown", "mousedown"]) mouse(element, type, point, 2, 2);
  for (const type of ["pointerup", "mouseup", "contextmenu"]) mouse(element, type, point, 2, 0);
}
export function doubleClick(element: Element, point: ActuatorPoint) {
  click(element, point, 1); click(element, point, 2); mouse(element, "dblclick", point, 0, 0, 2);
}
function scrollable(element: Element): boolean {
  const style = getComputedStyle(element);
  return (/auto|scroll|overlay/.test(style.overflowY) && element.scrollHeight > element.clientHeight) || (/auto|scroll|overlay/.test(style.overflowX) && element.scrollWidth > element.clientWidth);
}
/** 无定位时优先当前焦点的滚动祖先，再选视口中最大的滚动容器。 */
export function scroll(element: HTMLElement | undefined, value: string) {
  if (element && !scrollable(element)) { element.scrollIntoView({ block: "nearest", inline: "nearest" }); return { x: scrollX, y: scrollY, intoView: true }; }
  let target: Element | null = element ?? document.activeElement;
  while (target && !scrollable(target)) target = composedParent(target);
  if (!target) {
    const containers = treeElements(document).filter(scrollable).map(el => ({ el, box: el.getBoundingClientRect() }))
      .filter(({ box }) => box.bottom > 0 && box.right > 0 && box.top < innerHeight && box.left < innerWidth);
    target = containers.sort((a, b) => b.box.width * b.box.height - a.box.width * a.box.height)[0]?.el ?? document.scrollingElement;
  }
  const delta = scrollDelta(value, target?.clientWidth || innerWidth, target?.clientHeight || innerHeight);
  if (target) {
    if (typeof delta === "string") target.scrollTo({ top: delta === "top" ? 0 : target.scrollHeight, behavior: "instant" });
    else target.scrollBy({ left: delta.x, top: delta.y, behavior: "instant" });
  }
  return { x: target?.scrollLeft ?? scrollX, y: target?.scrollTop ?? scrollY };
}
function dragEvent(element: Element, type: string, point: ActuatorPoint, dataTransfer: DataTransfer) {
  element.dispatchEvent(new DragEvent(type, { bubbles: true, composed: true, cancelable: true, clientX: point.x, clientY: point.y, dataTransfer }));
}
/** 文件拖放和 HTML5 拖拽使用同一份 DataTransfer，页面可在 drop 里读取文件。 */
export function dropFiles(element: Element, transfer: DataTransfer) {
  for (const type of ["dragenter", "dragover", "drop"]) dragEvent(element, type, center(element), transfer);
}
export async function drag(element: Element, from: ActuatorPoint, end: Element, to: ActuatorPoint, mode: ActuatorStep["mode"], expiresAt: number) {
  let source = element;
  for (let parent: Element | null = element; parent; parent = composedParent(parent)) if (parent instanceof HTMLElement && parent.draggable) { source = parent; break; }
  const html5 = dragMode(mode, source instanceof HTMLElement && source.draggable) === "html5";
  const transfer = new DataTransfer(); let previous: Element = element;
  if (html5) dragEvent(source, "dragstart", from, transfer);
  else { mouse(element, "pointerdown", from, 0, 1); mouse(element, "mousedown", from, 0, 1); }
  for (const point of dragPath(from, to)) {
    if (Date.now() >= expiresAt) throw new Error("拖拽步骤已超时");
    const hit = elementAtPoint(point) ?? end;
    if (html5) {
      dragEvent(source, "drag", point, transfer);
      if (hit !== previous) { dragEvent(previous, "dragleave", point, transfer); dragEvent(hit, "dragenter", point, transfer); }
      dragEvent(hit, "dragover", point, transfer);
    } else {
      // 鼠标按下后源组件通常在 document 监听 move；有 pointer capture 时遵循捕获目标。
      const target = element instanceof HTMLElement && element.hasPointerCapture(1) ? element : hit;
      mouse(target, "pointermove", point, 0, 1); mouse(target, "mousemove", point, 0, 1);
    }
    previous = hit; await new Promise(resolve => setTimeout(resolve, 16));
  }
  if (html5) { dragEvent(end, "drop", to, transfer); dragEvent(source, "dragend", to, transfer); }
  else { mouse(end, "pointerup", to); mouse(end, "mouseup", to); }
}
