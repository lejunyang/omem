import type { ActuatorStep } from "../../shared/bridge/bridge-protocol.ts";
import type { DomReply } from "../../shared/actuator/actuator-messages.ts";
import { pointInFrame } from "../../shared/actuator/actuator-geometry.ts";
import { candidate, locate } from "./actuator-dom.ts";
import { center, click, doubleClick, drag, elementAtPoint, hover, rightClick, scroll } from "./actuator-events.ts";

/** 坐标路由只交框架地址和换算值；后台用真实 frameId/documentId 再核对。 */
export function pointTarget(step: ActuatorStep): { element?: Element; reply?: DomReply } {
  const element = elementAtPoint(step.point!);
  if (!element) return { reply: { ok: false, reason: "missing", error: "坐标处没有元素" } };
  if (element instanceof HTMLIFrameElement) {
    const point = pointInFrame(step.point!, element.getBoundingClientRect(), {
      width: element.offsetWidth, height: element.offsetHeight, borderLeft: element.clientLeft, borderTop: element.clientTop
    });
    let url = element.src;
    // 同源框架重定向或内部导航后 src 仍是旧地址；跨域读取被浏览器拒绝时保留 src。
    try { url = element.contentWindow!.location.href; } catch { /* 跨域框架由后台用真实文档地址核对。 */ }
    return { reply: { ok: true, frameTarget: { url, point, css: candidate(element).css } } };
  }
  return { element };
}
/** 拖拽终点：按 to 的定位或坐标（加偏移）找到落点元素；跨框架和不可操作的终点不支持。 */
export function dragEnds(step: ActuatorStep, el: Element): { end: Element; to: { x: number; y: number } } | { reply: DomReply } {
  const to = step.to!;
  const found = to.locator ? locate(document, to.locator) : undefined;
  if (found?.reason) return { reply: { ok: false, reason: found.reason, candidates: found.candidates, error: "找不到拖拽终点" } };
  let end = found?.element ?? (to.point ? elementAtPoint(to.point) : el);
  if (!end) return { reply: { ok: false, reason: "missing", error: "拖拽终点没有元素" } };
  if (end instanceof HTMLIFrameElement) return { reply: { ok: false, reason: "unsupported", error: "拖拽终点在别的框架里，当前不支持跨框架拖拽" } };
  if (end.matches(":disabled,[aria-disabled=true]")) return { reply: { ok: false, reason: "disabled", error: "拖拽终点不可操作" } };
  const endpoint = to.point ?? center(end);
  const final = { x: endpoint.x + (to.offset?.x ?? 0), y: endpoint.y + (to.offset?.y ?? 0) };
  end = elementAtPoint(final) ?? end;
  if (end instanceof HTMLIFrameElement) return { reply: { ok: false, reason: "unsupported", error: "拖拽终点在别的框架里，当前不支持跨框架拖拽" } };
  return { end, to: final };
}
/** 先定位两端再派发拖拽，终点缺失的重试不会重复按下起点。 */
export async function pointerAction(step: ActuatorStep, el: Element, expiresAt: number): Promise<DomReply | undefined> {
  const point = step.point ?? center(el);
  const data = step.point ? { hit: candidate(el) } : undefined;
  if (step.action === "click") click(el, point);
  else if (step.action === "hover") hover(el, point);
  else if (step.action === "double_click") doubleClick(el, point);
  else if (step.action === "right_click") rightClick(el, point);
  else if (step.action === "drag") {
    const ends = dragEnds(step, el);
    if ("reply" in ends) return ends.reply;
    await drag(el, point, ends.end, ends.to, step.mode, expiresAt);
    return { ok: true, data: { ...data, from: point, to: ends.to, target: candidate(ends.end) } };
  } else return;
  return { ok: true, ...(data && { data }) };
}
export function scrollAction(step: ActuatorStep, element?: HTMLElement): DomReply {
  return { ok: true, data: { scroll: scroll(element, step.value!) } };
}
