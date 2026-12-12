import { OPAQUE, REDACTED } from "../recording/recording.ts";

/** 已遮盖正文里的字段路径只作“不知道原值”的标记，不发送原值；扫描有界。 */
export function redactedBodyPaths(text: string | undefined, original?: string): string[] {
  if (!text) return [];
  if (text === OPAQUE) return ["$"];
  let value: unknown;
  try { value = JSON.parse(text); } catch { return []; }
  let before: unknown;
  try { before = original ? JSON.parse(original) : value; } catch { before = value; }
  const paths: string[] = []; let nodes = 0; let overflow = false;
  function walk(v: unknown, path: string, raw: unknown) {
    if (++nodes > 1024 || paths.length >= 256 || path.length > 512) { overflow = true; return; }
    if (typeof v === "string" && (v !== raw || v.includes(REDACTED) || v.includes(encodeURIComponent(REDACTED)))) { paths.push(path); return; }
    if (Array.isArray(v)) v.forEach((item, i) => walk(item, `${path}[${i}]`, Array.isArray(raw) ? raw[i] : undefined));
    // 点号、括号和其他特殊字符属于键本身，用 JSON 引号保留边界，不能拼成嵌套路径。
    else if (v && typeof v === "object") for (const [key, item] of Object.entries(v)) walk(item,
      /^[\w-]+$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`, raw && typeof raw === "object" ? (raw as Record<string, unknown>)[key] : undefined);
  }
  walk(value, "$", before);
  return overflow || paths.join("").length > 8192 ? ["$"] : paths;
}
