import { redactBody, redactJson, redactUrl, sensitiveKey, REDACTED } from "./recording.ts";
import type { BrowserResult } from "./bridge-protocol.ts";

const RESULT_TEXT_BYTES = 200_000;

/** 完整 JSON 配置按录制的结构规则遮盖，凭据为对象或数组时整个值一起隐藏。 */
export function redactJsonText(text: string): string | undefined {
  if (!/^\s*[[{]/.test(text)) return undefined;
  try { return JSON.stringify(redactJson(JSON.parse(text))); }
  catch { return undefined; }
}

/** 页面正文保留可读文字；沿用录制的键规则，遮盖嵌在文字中的结构和值。 */
export function redactPageText(text: string): string {
  const json = redactJsonText(text);
  if (json !== undefined) return json;
  return text.replace(/https?:\/\/[^\s<>"']+/g, url => redactUrl(url))
    .replace(/\b(Bearer\s+)[\w.+/=-]+/gi, `$1${REDACTED}`)
    .replace(/((["']?)(\b[a-z][\w-]*)\2\s*[:=：]\s*)("[^"\n]*"|'[^'\n]*'|[^\s,;&}\n]+)/gi,
      (raw, prefix: string, _quote: string, key: string) => sensitiveKey(key) || /^(location|referer)$/i.test(key) ? prefix + REDACTED : raw);
}
/** encodeInto 返回用掉的 UTF-16 单位数，从原字符串切片可保留原样。 */
export function utf8Prefix(text: string, limit: number): string {
  if (text.length * 3 <= limit) return text;
  const { read } = new TextEncoder().encodeInto(text, new Uint8Array(limit));
  return text.slice(0, read);
}

/** 先按 UTF-16 单位取片，再按结果字节预算缩短。游标指向下一段正文的起点。 */
export function paginateBrowserText(text: string, start: number, limit: number): { text: string; nextStart?: number } {
  let end = Math.min(text.length, start + limit);
  // 按单位取片时先避开代理对，否则 encodeInto 会把半个字符当作替换字符计数。
  if (end < text.length && text.codePointAt(end - 1)! > 0xffff) end--;
  if (end === start && start < text.length) {
    throw new RangeError("下一个字符占两个 UTF-16 单位，请保留当前 start，将 limit 调到至少 2 后重读");
  }
  const page = utf8Prefix(text.slice(start, end), RESULT_TEXT_BYTES);
  const nextStart = start + page.length;
  return { text: page, ...(nextStart < text.length && { nextStart }) };
}
function clean(value: unknown): unknown {
  if (typeof value === "string") return redactPageText(value);
  if (Array.isArray(value)) return value.map(clean);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(redactJson(value) as Record<string, unknown>).map(([k, v]) => [k, clean(v)]));
}
/** 先遮盖再按 UTF-8 分预算；不能返回截断图片，结构化字段退为 jsonPrefix。 */
export function limitBrowserResult(input: BrowserResult): BrowserResult {
  const { text, screenshot, ...rest } = input.result ?? {};
  const truncated = [...(input.truncated ?? [])];
  const fields = clean(rest) as Record<string, unknown>;
  const json = JSON.stringify(fields);
  const prefix = utf8Prefix(json, 200_000);
  const result: Record<string, unknown> = prefix === json ? fields : { jsonPrefix: prefix };
  if (prefix !== json) truncated.push("data");
  if (typeof text === "string") {
    const safe = input.result?.contentType !== undefined ? redactBody(text) ?? "" : redactPageText(text);
    result.text = utf8Prefix(safe, RESULT_TEXT_BYTES);
    if (result.text !== safe) truncated.push("text");
  }
  if (typeof screenshot === "string") {
    const base64 = screenshot.replace(/^data:image\/png;base64,/, "");
    if (base64.length <= 4 * 1024 * 1024 && /^[\w+/]*={0,2}$/.test(base64)) result.screenshot = base64;
    else truncated.push("screenshot");
  }
  const error = input.error && utf8Prefix(redactPageText(input.error), 200_000);
  return { ok: input.ok, ...(input.result && { result }), ...(error && { error }), ...(truncated.length && { truncated: [...new Set(truncated)].slice(0, 8) }) };
}
