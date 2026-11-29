import { redactBody, redactJson, redactUrl, REDACTED } from "./recording.ts";
import type { BrowserResult } from "./bridge-protocol.ts";

/** 页面正文保留可读文字；沿用录制的键规则，遮盖嵌在文字中的结构和值。 */
export function redactPageText(text: string): string {
  return text.replace(/https?:\/\/[^\s<>"']+/g, url => redactUrl(url))
    .replace(/\b(Bearer\s+)[\w.+/=-]+/gi, `$1${REDACTED}`)
    .replace(/((?:["']?)(?:password|passwd|secret|access[_-]?token|refresh[_-]?token|token|api[_-]?key|authorization|cookie|verification[_-]?code|otp)(?:["']?)\s*[:=：]\s*)("[^"\n]*"|'[^'\n]*'|[^\s,;&}\n]+)/gi, `$1${REDACTED}`);
}
export function utf8Prefix(text: string, limit: number): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= limit) return text;
  let end = limit;
  while ((bytes[end]! & 0xc0) === 0x80) end--;
  return new TextDecoder().decode(bytes.subarray(0, end));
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
    result.text = utf8Prefix(safe, 200_000);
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
