import type { BridgeRequest, BridgeWatch } from "./bridge-protocol.ts";
export const GATE_STATE = "omem:gate-state";
export const GATE_REQUEST = "omem:gate-request";
export const GATE_REPLY = "omem:gate-reply";
export const GATE_FAILURE = "omem:gate-failure";
export const GATE_COMPLETE = "omem:gate-complete";
export const GATE_SENDING = "omem:gate-sending";
export const GATE_SEND_REPLY = "omem:gate-send-reply";
export const GATE_OBSERVED = "omem:gate-observed";
export const GATE_SYNC = "omem-bridge:gate-sync";
export const GATE_HANDSHAKE = "omem:gate-handshake";
export const GATE_HANDSHAKE_FAILURE = "omem:gate-handshake-failure";
/** 只刷新页面常常没用：扩展从 dist 重新构建后没重新加载时，页面脚本是新的、后台还是旧的，认不出握手消息。 */
export const GATE_HANDSHAKE_TIMEOUT = "omem 扩展没响应，请到扩展管理页重新加载 omem 扩展，再刷新页面";
export type HandshakeStage = "hook-state" | "document" | "hook-ready" | "timeout";
/** 诊断事件也是页面材料：只接受固定阶段和有界错误，不执行其中的内容。 */
export function parseHandshakeFailure(raw: unknown): { stage: HandshakeStage; error: string } | null {
  if (typeof raw !== "string" || raw.length > 5000) return null;
  try {
    const v = JSON.parse(raw);
    return v && ["hook-state", "document", "hook-ready", "timeout"].includes(v.stage) && typeof v.error === "string" && v.error.length <= 2000
      ? { stage: v.stage, error: v.error } : null;
  } catch { return null; }
}
/** cdp：CDP 开着、后台在网络层（Fetch 请求阶段）兜住钩子挂不住的写，钩子不再拒 beacon、同步 XHR 和提交到别的窗口的表单。 */
export interface HookGateState { active: boolean; expiresAt: number; sites: string[]; watch: BridgeWatch; epoch: string; documentId?: string; cdp?: boolean }
export const inactiveGate = (): HookGateState => ({ active: false, expiresAt: 0, sites: [], watch: { revision: "", watch: [], siteWriteMethods: [] }, epoch: "" });
export interface HookGateRequest extends BridgeRequest { id: string; epoch: string }
export interface GateCompletion { id: string; epoch: string; ok: boolean; error?: string }
/** 发送入口只引用已获准的原请求，不接受页面另报地址或任务身份。 */
export function parseGateSending(raw: unknown): { id: string; epoch: string } | null {
  if (typeof raw !== "string" || raw.length > 1000) return null;
  let v: { id: string; epoch: string };
  try { v = JSON.parse(raw); } catch { return null; }
  return v && typeof v.id === "string" && v.id.length <= 128 && typeof v.epoch === "string" && v.epoch.length <= 128 ? { id: v.id, epoch: v.epoch } : null;
}
/** 完成事件只核对已登记请求，不接受页面传来的任务身份或动作。 */
export function parseGateCompletion(raw: unknown): GateCompletion | null {
  if (typeof raw !== "string" || raw.length > 5000) return null;
  let v: GateCompletion;
  try { v = JSON.parse(raw); } catch { return null; }
  if (!v || typeof v.id !== "string" || v.id.length > 128 || typeof v.epoch !== "string" || v.epoch.length > 128 ||
    typeof v.ok !== "boolean" || (v.error !== undefined && (typeof v.error !== "string" || v.error.length > 2000))) return null;
  return { id: v.id, epoch: v.epoch, ok: v.ok, ...(v.error !== undefined && { error: v.error }) };
}
export interface GateObservation { method: string; url: string; status: number; at: number }
/** MAIN world 的事件只含固定形状的材料，不收任务、标签页或审批指令。 */
export function parseGateRequest(raw: unknown): HookGateRequest | null {
  if (typeof raw !== "string" || raw.length > 90_000) return null;
  let v: HookGateRequest;
  try { v = JSON.parse(raw); } catch { return null; }
  if (!v || typeof v.id !== "string" || v.id.length > 128 || typeof v.epoch !== "string" || v.epoch.length > 128 ||
    typeof v.method !== "string" || !/^(GET|HEAD|POST|PUT|PATCH|DELETE)$/.test(v.method) || typeof v.url !== "string" || v.url.length > 8192 ||
    (v.redactedBodyPaths !== undefined && (!Array.isArray(v.redactedBodyPaths) || v.redactedBodyPaths.length > 256 || v.redactedBodyPaths.some(p => typeof p !== "string" || p.length > 512))) ||
    (v.body !== undefined && (typeof v.body !== "string" || v.body.length > 65536)) || (v.contentType !== undefined && (typeof v.contentType !== "string" || v.contentType.length > 256))) return null;
  try { if (!["http:", "https:"].includes(new URL(v.url).protocol)) return null; } catch { return null; }
  return { id: v.id, epoch: v.epoch, method: v.method, url: v.url, ...(v.body !== undefined && { body: v.body }),
    ...(v.redactedBodyPaths !== undefined && { redactedBodyPaths: v.redactedBodyPaths }),
    ...(v.contentType !== undefined && { contentType: v.contentType }), ...(v.bodyTruncated === true && { bodyTruncated: true }) };
}
export function parseGateObservation(raw: unknown): GateObservation | null {
  if (typeof raw !== "string" || raw.length > 10_000) return null;
  let v: GateObservation;
  try { v = JSON.parse(raw); } catch { return null; }
  if (!v || typeof v.method !== "string" || v.method.length > 16 || typeof v.url !== "string" || v.url.length > 8192 || !Number.isInteger(v.status) || v.status < 0 || v.status > 599 || !Number.isFinite(v.at)) return null;
  return { method: v.method, url: v.url, status: v.status, at: v.at };
}

/** 登记前的内部错误也要交回；页面只能报告当前文档的失败材料。 */
export function parseGateFailure(raw: unknown): { epoch: string; error: string } | null {
  if (typeof raw !== "string" || raw.length > 5000) return null;
  try {
    const v = JSON.parse(raw);
    return v && typeof v.epoch === "string" && v.epoch.length <= 128 && typeof v.error === "string" && v.error.length <= 2000
      ? { epoch: v.epoch, error: v.error } : null;
  } catch { return null; }
}
