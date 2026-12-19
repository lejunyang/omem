// 扩展和 /api/clips 各执行一次。这里也会打包进网页钩子，只用浏览器能跑的纯函数。
import { OPAQUE, REDACTED, redactBody, redactRecordedJwts, redactUrl as recordingUrl, sensitiveKey as recordingSecret } from "../../../kernel/base/network-redaction.ts";

export { OPAQUE, REDACTED };
export const MAX_DIAGNOSTIC_REQUESTS = 100;
export const MAX_DIAGNOSTIC_BODY = 32 * 1024;

/** 接口里的会话标识、签名等也会出现在查询串里。保留重复参数和原有的顺序。 */
export function redactUrl(value: string): string {
  const clean = recordingUrl(value);
  if (!clean.includes("?")) return clean;
  const url = new URL(clean);
  const pairs = [...url.searchParams];
  const safe = pairs.map(([key, val]) => [key, sensitiveKey(key) ? REDACTED : redactRecordedJwts(val)]);
  if (safe.some((pair, index) => pair[1] !== pairs[index][1])) url.search = new URLSearchParams(safe).toString();
  return url.toString();
}

/** 登录凭据也可能藏在普通字段的值里，不能只看字段名。 */
function maskValue(value: string): string {
  if (/(?:^|[\s,;&])(?:password|pwd|cookie|api[-_]?key|[\w-]*token|authorization|secret)[ \t]*[:=]/i.test(value)) return REDACTED;
  return redactRecordedJwts(value)
    .replace(/\b(Bearer|Basic)\s+[\w+/.=~%-]+/gi, "$1 " + REDACTED)
    .replace(/https?:\/\/[^\s"'<>)]+/gi, redactUrl);
}

export function sensitiveKey(name: string): boolean {
  return recordingSecret(name) || /^(?:location|referer|www-authenticate|proxy-authenticate)$|(?:^|[-_])(?:auth|session(?:id)?|csrf|xsrf|signature|sid)(?:$|[-_])/i.test(name);
}

/** 先遮盖再限长。只收 HTTP 字段名，防止把换行、原型属性等带进材料。 */
export function diagnosticHeaders(entries: Iterable<[string, string]>): Record<string, string> | undefined {
  const result = new Map<string, string>();
  for (const [name, value] of entries) {
    if (!/^[a-z\d!#$%&'*+.^_`|~-]{1,128}$/i.test(name) || /^(?:__proto__|constructor|prototype)$/i.test(name)) continue;
    const safe = sensitiveKey(name) ? REDACTED : maskValue(value.replace(/[\r\n]/g, " "));
    result.set(name, (result.has(name) ? result.get(name) + ", " + safe : safe).slice(0, 400));
    if (result.size >= 40) break;
  }
  return result.size ? Object.fromEntries(result) : undefined;
}

/** 只接受能逐字段遮盖的 JSON 和表单。解析不完整、深度异常或不可识别时不保留原文。 */
export function diagnosticBody(text: string): string | undefined {
  if (!text) return;
  try {
    const safe = redactBody(text);
    if (!safe || safe === OPAQUE) return OPAQUE;
    if (/^[\w.%[\]-]+=/.test(safe)) {
      return [...new URLSearchParams(safe)].map(([k, v]) =>
        encodeURIComponent(k) + "=" + (sensitiveKey(k) ? REDACTED : encodeURIComponent(maskValue(v)))).join("&");
    }
    return JSON.stringify(JSON.parse(safe), (key, value) =>
      sensitiveKey(key) ? REDACTED : typeof value === "string" ? maskValue(value) : value);
  } catch {
    return OPAQUE;
  }
}
