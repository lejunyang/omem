import type { ActuatorStep } from "./bridge-protocol.ts";
import type { ActuatorCandidate } from "./actuator.ts";
export type DomCommand =
  | { kind: "inspect" }
  | { kind: "scene" }
  | { kind: "read"; start: number; limit: number; selectors?: Record<string, string> }
  | { kind: "step"; step: ActuatorStep }
  | { kind: "locate"; step: ActuatorStep }
  | { kind: "capture-hide" } | { kind: "capture-restore" } | { kind: "clear" };
export interface DomReply {
  ok: boolean; error?: string; reason?: string; candidates?: ActuatorCandidate[];
  login?: { reason: string; css: string }; text?: string; nextStart?: number; textLength?: number; data?: unknown;
  rank?: number; viewport?: { width: number; height: number; devicePixelRatio: number };
}
/** 隔离世界回包也只当材料，只拣固定字段且整体限长。 */
export function parseDomReply(raw: unknown): DomReply {
  if (!raw || typeof raw !== "object" || JSON.stringify(raw).length > 1_000_000) throw new Error("页面返回的材料过大或格式不对");
  const v = raw as DomReply;
  if (typeof v.ok !== "boolean") throw new Error("页面没有返回有效执行结果");
  return { ok: v.ok, ...(typeof v.error === "string" && { error: v.error.slice(0, 2000) }),
    ...(typeof v.reason === "string" && { reason: v.reason.slice(0, 40) }),
    ...(typeof v.text === "string" && { text: v.text.slice(0, 200_000) }),
    ...(Number.isInteger(v.nextStart) && { nextStart: v.nextStart }),
    ...(Number.isInteger(v.textLength) && v.textLength! >= 0 && { textLength: v.textLength }),
    ...(Number.isInteger(v.rank) && v.rank! >= 0 && v.rank! <= 3 && { rank: v.rank }),
    ...(v.viewport && [v.viewport.width, v.viewport.height, v.viewport.devicePixelRatio].every(n => Number.isFinite(n) && n > 0 && n <= 100_000) && { viewport: { width: v.viewport.width, height: v.viewport.height, devicePixelRatio: v.viewport.devicePixelRatio } }),
    ...(v.data !== undefined && { data: v.data }),
    ...(v.login && typeof v.login.reason === "string" && typeof v.login.css === "string" && { login: { reason: v.login.reason.slice(0, 200), css: v.login.css.slice(0, 2048) } }),
    ...(Array.isArray(v.candidates) && { candidates: v.candidates.slice(0, 20).filter(c => c && [c.role, c.name, c.text, c.css].every(s => typeof s === "string")).map(c => ({ role: c.role.slice(0, 100), name: c.name.slice(0, 160), text: c.text.slice(0, 500), css: c.css.slice(0, 2048), ...(typeof c.frame === "string" && { frame: c.frame.slice(0, 2048) }) })) }) };
}
