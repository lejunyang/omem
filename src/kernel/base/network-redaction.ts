/** 录制和网页诊断共用的网络字段遮盖。扩展和 omem 都要能独立运行，避免依赖 Node 或 Chrome API。 */
export const REDACTED = "[REDACTED]";
export const OPAQUE = "[REDACTED OPAQUE BODY]";

/** 录制里的令牌可能只剩开头，执行器的输出预览也需要遮盖。 */
export function redactRecordedJwts(text: string) {
  return text.includes("eyJ") ? text.replace(/eyJ[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*){0,2}/g, REDACTED) : text;
}

// 登录校验和回跳地址按完整字段名遮盖。
const WHOLE = new Set(["code", "returnto", "returnurl", "redirecturi", "redirecturl", "callback"]);
// 这些词只要出现在字段名里就要遮盖。
const PARTS = ["authorization", "cookie", "setcookie", "password", "passwd", "pwd", "secret", "token", "ticket", "credential", "apikey", "otp", "verificationcode"];

export function sensitiveKey(key: string): boolean {
  const k = key.toLowerCase().replace(/[-_]/g, "");
  return WHOLE.has(k) || PARTS.some((p) => k.includes(p));
}

/** 去掉账号密码，遮盖查询中的凭据。片段只留前端路由，丢弃 OAuth 可能附带的令牌。 */
export function redactUrl(text: string): string {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return "[REDACTED URL]";
  }
  url.username = "";
  url.password = "";
  url.hash = /^#!?\//.test(url.hash) ? url.hash.split("?")[0] : "";
  if ([...url.searchParams.keys()].some(sensitiveKey)) {
    const pairs = [...url.searchParams].map(([k, v]) => [k, sensitiveKey(k) ? REDACTED : v]);
    url.search = new URLSearchParams(pairs).toString();
  }
  return url.toString();
}

/** 递归遮盖敏感字段和地址。用 fromEntries 避免把网页里的键当作对象原型。 */
export function redactJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactJson);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    if (sensitiveKey(key) || /^(location|referer)$/i.test(key)) return [key, REDACTED];
    if (/^(url|href|documentURL)$/.test(key) && typeof item === "string") return [key, redactUrl(item)];
    return [key, redactJson(item)];
  }));
}

/** 按字段名遮盖请求头和响应头。 */
export const redactHeaders = (h: Record<string, string> | undefined) => (h ? (redactJson(h) as Record<string, string>) : undefined);

/** JSON 和表单保留能逐字段处理的内容。无法确认格式时整份遮盖。 */
export function redactBody(text: string | undefined | null): string | undefined {
  if (text == null || text === "") return undefined;
  if (text === OPAQUE) return text;
  const trimmed = text.trim();
  if (/^[[{"]/.test(trimmed) || /^(true|false|null|-?\d)/.test(trimmed)) {
    try {
      return JSON.stringify(redactJson(JSON.parse(trimmed)));
    } catch { /* 可能是表单 */ }
  }
  // application/x-www-form-urlencoded: a=1&b=2
  if (/^[\w.%[\]-]+=[^&\s]*(&[\w.%[\]-]+=[^&\s]*)*$/.test(trimmed)) {
    const params = new URLSearchParams(trimmed);
    return [...params].map(([k, v]) => `${encodeURIComponent(k)}=${sensitiveKey(k) ? REDACTED : encodeURIComponent(v)}`).join("&");
  }
  return OPAQUE;
}
