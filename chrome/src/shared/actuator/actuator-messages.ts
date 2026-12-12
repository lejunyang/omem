import type { ActuatorStep } from "../bridge/bridge-protocol.ts";
import type { ActuatorCandidate } from "./actuator.ts";
import type { FileChooser, UploadFileData } from "./upload-files.ts";
export type DomCommand =
  | { kind: "inspect" }
  | { kind: "scene" }
  | { kind: "read"; start: number; limit: number; selectors?: Record<string, string> }
  /** aim：CDP 可信输入时页面只定位、滚动、高亮、聚焦，回包给出坐标，不派合成事件（后台用 Input.* 发）。 */
  | { kind: "step"; step: ActuatorStep; taskId?: string; uploadFiles?: UploadFileData[]; aim?: boolean }
  | { kind: "locate"; step: ActuatorStep }
  | { kind: "capture-hide" } | { kind: "capture-restore" } | { kind: "clear" };
export interface DomReply {
  ok: boolean; error?: string; reason?: string; candidates?: ActuatorCandidate[];
  login?: { reason: string; css: string }; text?: string; nextStart?: number; textLength?: number; data?: unknown;
  rank?: number; viewport?: { width: number; height: number; devicePixelRatio: number };
  frameTarget?: { url: string; point: { x: number; y: number }; css: string };
  fileChooser?: FileChooser; message?: string;
  outsideFrames?: string[];
  /** aim 模式的回包：from 是动作点，to 是拖拽终点（都是这个框架的视口 CSS 像素）；focus 表示已聚焦、等后台发按键或插入文字。 */
  aim?: AimPoint;
}
export interface AimPoint { from?: { x: number; y: number }; to?: { x: number; y: number }; focus?: boolean }
const point = (p: unknown) => {
  const v = p as { x?: unknown; y?: unknown } | null;
  return v && typeof v.x === "number" && typeof v.y === "number" && Number.isFinite(v.x) && Number.isFinite(v.y) && Math.abs(v.x) < 100_000 && Math.abs(v.y) < 100_000 ? { x: v.x, y: v.y } : undefined;
};
/** aim 回包同样只当材料：只拣两个坐标和 focus。 */
function parseAim(raw: unknown): AimPoint | undefined {
  if (!raw || typeof raw !== "object") return;
  const v = raw as AimPoint; const from = point(v.from); const to = point(v.to);
  if (!from && !to && v.focus !== true) return;
  return { ...(from && { from }), ...(to && { to }), ...(v.focus === true && { focus: true }) };
}
/** 隔离世界回包也只当材料，只拣固定字段且整体限长。 */
export function parseDomReply(raw: unknown): DomReply {
  if (!raw || typeof raw !== "object" || JSON.stringify(raw).length > 1_000_000) throw new Error("页面返回的材料过大或格式不对");
  const v = raw as DomReply;
  if (typeof v.ok !== "boolean") throw new Error("页面没有返回有效执行结果");
  return { ok: v.ok, ...(typeof v.error === "string" && { error: v.error.slice(0, 2000) }),
    ...(typeof v.reason === "string" && { reason: v.reason.slice(0, 40) }),
    ...(typeof v.message === "string" && { message: v.message.slice(0, 2000) }),
    ...(Array.isArray(v.outsideFrames) && { outsideFrames: v.outsideFrames.filter(host => typeof host === "string").slice(0, 100).map(host => host.slice(0, 253)) }),
    ...(v.fileChooser && typeof v.fileChooser.id === "string" && v.fileChooser.id.length <= 128 && typeof v.fileChooser.multiple === "boolean" && typeof v.fileChooser.accept === "string" && { fileChooser: { id: v.fileChooser.id, multiple: v.fileChooser.multiple, accept: v.fileChooser.accept.slice(0, 1000) } }),
    ...(typeof v.text === "string" && { text: v.text.slice(0, 200_000) }),
    ...(Number.isInteger(v.nextStart) && { nextStart: v.nextStart }),
    ...(parseAim(v.aim) && { aim: parseAim(v.aim) }),
    ...(Number.isInteger(v.textLength) && v.textLength! >= 0 && { textLength: v.textLength }),
    ...(Number.isInteger(v.rank) && v.rank! >= 0 && v.rank! <= 3 && { rank: v.rank }),
    ...(v.frameTarget && typeof v.frameTarget.url === "string" && v.frameTarget.url.length <= 8192 && typeof v.frameTarget.css === "string" && v.frameTarget.css.length <= 2048 && v.frameTarget.point && [v.frameTarget.point.x, v.frameTarget.point.y].every(Number.isFinite) && { frameTarget: { url: v.frameTarget.url, css: v.frameTarget.css, point: { x: v.frameTarget.point.x, y: v.frameTarget.point.y } } }),
    ...(v.viewport && [v.viewport.width, v.viewport.height, v.viewport.devicePixelRatio].every(n => Number.isFinite(n) && n > 0 && n <= 100_000) && { viewport: { width: v.viewport.width, height: v.viewport.height, devicePixelRatio: v.viewport.devicePixelRatio } }),
    ...(v.data !== undefined && { data: v.data }),
    ...(v.login && typeof v.login.reason === "string" && typeof v.login.css === "string" && { login: { reason: v.login.reason.slice(0, 200), css: v.login.css.slice(0, 2048) } }),
    ...(Array.isArray(v.candidates) && { candidates: v.candidates.slice(0, 20).filter(c => c && [c.role, c.name, c.text, c.css].every(s => typeof s === "string")).map(c => ({ role: c.role.slice(0, 100), name: c.name.slice(0, 160), text: c.text.slice(0, 500), css: c.css.slice(0, 2048), ...(typeof c.frame === "string" && { frame: c.frame.slice(0, 2048) }) })) }) };
}
