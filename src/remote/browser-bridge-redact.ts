import { OPAQUE, REDACTED } from "./redact.ts";

/** 已遮盖正文里的字段路径只作“不知道原值”的标记，不发送原值；扫描有界。 */
export function redactedBodyPaths(text: string | undefined, original?: string, reportedPaths: string[] = []): string[] {
  if (!text) return reportedPaths.length ? ["$"] : [];
  if (text === OPAQUE) return ["$"];
  let value: unknown;
  try { value = JSON.parse(text); } catch { return reportedPaths.length ? ["$"] : []; }
  let before: unknown;
  try { before = original ? JSON.parse(original) : value; } catch { before = value; }
  const paths: string[] = []; let nodes = 0; let overflow = false;
  const reported = new Set(reportedPaths);
  function walk(v: unknown, path: string, raw: unknown, legacy: string) {
    if (++nodes > 1024 || paths.length >= 256 || path.length > 512) { overflow = true; return; }
    // 旧扩展直接拼接键名：按正文的实际结构认出它，再输出有键边界的路径，不把旧标记原样并入。
    const declared = reported.delete(path), legacyDeclared = reported.delete(legacy);
    if (declared || legacyDeclared || (typeof v === "string" && (v !== raw || v.includes(REDACTED) || v.includes(encodeURIComponent(REDACTED))))) { paths.push(path); return; }
    if (Array.isArray(v)) v.forEach((item, i) => walk(item, `${path}[${i}]`, Array.isArray(raw) ? raw[i] : undefined, `${legacy}[${i}]`));
    else if (v && typeof v === "object") for (const [key, item] of Object.entries(v)) walk(item,
      /^[\w-]+$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`, raw && typeof raw === "object" ? (raw as Record<string, unknown>)[key] : undefined, `${legacy}.${key}`);
  }
  walk(value, "$", before, "$");
  // 正文缺失或截断而无法还原标记时仍要求批准，不能把未知路径当作不匹配。
  return overflow || reported.size || paths.join("").length > 8192 ? ["$"] : paths;
}
