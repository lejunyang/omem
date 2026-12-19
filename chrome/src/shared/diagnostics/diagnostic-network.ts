import { diagnosticBody, MAX_DIAGNOSTIC_BODY } from "../../../../src/context/sources/intake/diagnostic-network.ts";
export { diagnosticBody, diagnosticHeaders, MAX_DIAGNOSTIC_BODY, MAX_DIAGNOSTIC_REQUESTS, OPAQUE, REDACTED, redactUrl, sensitiveKey } from "../../../../src/context/sources/intake/diagnostic-network.ts";

/** 大 JSON 给每个字段留一点空间。数组保留前几项，长字符串留开头，不让第一个大字段淹没后面的信息。 */
function excerpt(value: unknown, budget: number, depth = 0): unknown {
  if (typeof value === "string") return value.length <= budget ? value : value.slice(0, budget) + "…";
  if (value === null || typeof value !== "object") return value;
  if (depth >= 12 || budget < 16) return "…";
  const count = Math.max(1, Math.min(100, Math.floor(budget / 40)));
  if (Array.isArray(value)) {
    const part = value.slice(0, count);
    return part.map(item => excerpt(item, Math.floor(budget / part.length), depth + 1));
  }
  const part = Object.entries(value).slice(0, count);
  return Object.fromEntries(part.map(([key, item]) => [key, excerpt(item, Math.floor(budget / part.length), depth + 1)]));
}

/** 原文必须先读完整、遮盖完，再缩到传输上限。服务端收到的摘要仍能按完整 JSON 再做一次遮盖。 */
export function bodyPreview(text: string, incomplete = false): { body: string; truncated: boolean } {
  if (incomplete) return { body: "", truncated: true };
  const body = diagnosticBody(text) ?? "";
  if (body.length <= MAX_DIAGNOSTIC_BODY) return { body, truncated: false };
  try {
    const data: unknown = JSON.parse(body);
    for (let budget = MAX_DIAGNOSTIC_BODY / 2; budget >= 256; budget /= 2) {
      const preview = JSON.stringify(excerpt(data, budget));
      if (preview.length <= MAX_DIAGNOSTIC_BODY) return { body: preview, truncated: true };
    }
  } catch { /* 表单超限时不切字段 */ }
  return { body: "", truncated: true };
}
