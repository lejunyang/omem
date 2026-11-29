import type { MockGroup, MockRule } from "./mock-rules";
import type { InitiatorStackFrame, RequestInitiator } from "./network";

// 页面钩子（MAIN world）与桥（ISOLATED world）之间用 document 上的 CustomEvent 通信，detail 一律是 JSON 字符串：
// 对象跨 world 传递时可能拿不到属性，字符串最稳。页面自己的脚本也能发这些事件，所以桥只转发规则 id，
// 后台按 id 从 storage 读脚本执行，页面伪造的事件最多影响它自己。

export const PAGE_HOOK_GLOBAL = "__omemPageHook";
export const HOOK_EVENT_BODY = "omem:hook-body";
export const HOOK_EVENT_RECORDING = "omem:hook-recording";
export const HOOK_RECORDING_SYNC = "omem-record:hook-sync";

export const HOOK_EVENT_READY = "omem:hook-ready";
export const HOOK_EVENT_RULES = "omem:hook-rules";
export const HOOK_EVENT_MOCKED = "omem:hook-mocked";
export const HOOK_EVENT_SCRIPT = "omem:hook-script";
export const HOOK_EVENT_SCRIPT_RESULT = "omem:hook-script-result";

export interface HookRecordingState {
  tapBodies: boolean;
  sessionId: string | null;
  /** 当前连续录制区间的起点；接着录时更新，避免补入暂停期间发出的请求。 */
  since: number | null;
}

export interface HookBodyPayload {
  sessionId: string;
  method: string;
  url: string;
  status: number;
  type: "Fetch" | "XHR";
  mimeType: string;
  body: string;
  truncated: boolean;
  mocked: boolean;
  at: number;
}

// JSON 转义最坏会把一个字符变成六个字符；解析前限制字符串，解析后再逐字段限长。
export const HOOK_BODY_JSON_LIMIT = 32 * 1024 * 6 + 10_000;
const BODY_KEYS = ["sessionId", "method", "url", "status", "type", "mimeType", "body", "truncated", "mocked", "at"];

/** 页面能伪造事件：它只是一份录制材料，不能借此执行脚本、请求或修改扩展设置。 */
export function parseHookBody(json: unknown): HookBodyPayload | null {
  if (typeof json !== "string" || json.length > HOOK_BODY_JSON_LIMIT) return null;
  try {
    const value = JSON.parse(json);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const keys = Object.keys(value);
    if (keys.length !== BODY_KEYS.length || keys.some((key) => !BODY_KEYS.includes(key))) return null;
    if (typeof value.sessionId !== "string" || !value.sessionId || value.sessionId.length > 100) return null;
    if (typeof value.method !== "string" || !/^[A-Z-]{1,32}$/.test(value.method)) return null;
    if (typeof value.url !== "string" || value.url.length > 8192 || !["http:", "https:"].includes(new URL(value.url).protocol)) return null;
    if (!Number.isInteger(value.status) || value.status < 0 || value.status > 599) return null;
    if (value.type !== "Fetch" && value.type !== "XHR") return null;
    if (typeof value.mimeType !== "string" || value.mimeType.length > 256) return null;
    if (typeof value.body !== "string" || value.body.length > 32 * 1024) return null;
    if (typeof value.truncated !== "boolean" || typeof value.mocked !== "boolean") return null;
    if (!Number.isFinite(value.at) || value.at < 0) return null;
    return value as HookBodyPayload;
  } catch {
    return null;
  }
}

export interface HookRulesPayload {
  engine?: import("./mock-hook-wire.ts").MockEnginePayload;
  rules: MockRule[];
  groups: MockGroup[];
  /** 桥能把「JS 修改响应」送去后台沙箱；面板 eval 注入时没有桥，这类规则只能放行。 */
  scriptBridge: boolean;
}

/** 面板通过 inspectedWindow.eval 读写的页面钩子接口。 */
export interface PageHookApi {
  version: number;
  setRules(json: string): void;
  initiator(key: string): RequestInitiator | null;
  mocked(key: string): boolean;
}

export function hookRequestKey(method: string, url: string): string {
  return `${method.toUpperCase()} ${url}`;
}

const V8_FRAME = /^\s*at\s+(?:(.*?)\s+\()?(.+?):(\d+):(\d+)\)?\s*$/;

/**
 * 把 V8 的 `new Error().stack` 解析成和 CDP initiator 一样的结构。
 * 行列号转成 0 起（和 CDP 一致，界面统一 +1 显示）；跳过前 skip 帧（钩子自己的包装函数）。
 */
export function parseV8Stack(stack: string | undefined, skip = 0): InitiatorStackFrame[] {
  if (!stack) return [];
  const frames: InitiatorStackFrame[] = [];
  for (const line of stack.split("\n")) {
    const match = V8_FRAME.exec(line);
    if (!match) continue;
    const [, fn, url, lineNumber, columnNumber] = match;
    if (!url || url === "<anonymous>" || url.startsWith("native")) continue;
    frames.push({
      functionName: fn?.replace(/^async\s+/, "") || "(anonymous)",
      url,
      lineNumber: Number(lineNumber) - 1,
      columnNumber: Number(columnNumber) - 1
    });
  }
  return frames.slice(skip);
}

export function initiatorFromStack(frames: InitiatorStackFrame[]): RequestInitiator {
  const top = frames[0];
  return {
    type: "script",
    url: top?.url ?? "",
    lineNumber: top?.lineNumber ?? null,
    columnNumber: top?.columnNumber ?? null,
    stack: frames
  };
}

/** 采样可带请求文本。与录制共用响应校验，录制的正文事件仍只接受原有十个字段。 */
export function parseSampleBody(raw: unknown) {
  if (typeof raw !== "string" || raw.length > HOOK_BODY_JSON_LIMIT * 2) return null;
  try {
    const { requestBody, requestBodyTruncated, ...rest } = JSON.parse(raw);
    if (requestBody !== undefined && (typeof requestBody !== "string" || requestBody.length > 32768)) return null;
    if (requestBodyTruncated !== undefined && typeof requestBodyTruncated !== "boolean") return null;
    const body = parseHookBody(JSON.stringify(rest));
    return body && { ...body, requestBody, requestBodyTruncated };
  } catch { return null; }
}
