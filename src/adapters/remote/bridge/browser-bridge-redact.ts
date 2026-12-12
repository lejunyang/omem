import { OPAQUE, REDACTED } from "../recording/redact.ts";

/** 已遮盖正文里的字段路径只作“不知道原值”的标记，不发送原值；扫描有界。 */
export function redactedBodyPaths(text: string | undefined, original?: string, reportedPaths: string[] = []): string[] {
  if (!text) return reportedPaths.length ? ["$"] : [];
  if (text === OPAQUE) return ["$"];
  let value: unknown;
  try { value = JSON.parse(text); } catch { return reportedPaths.length ? ["$"] : []; }
  let before: unknown;
  try { before = original ? JSON.parse(original) : value; } catch { before = value; }
  const paths = new Set<string>(); let nodes = 0; let overflow = false;
  const complete = new Set<string>(), aliases = new Map<string, string[]>();
  function walk(v: unknown, path: string, raw: unknown, legacy: string) {
    if (overflow) return;
    if (++nodes > 1024 || paths.size >= 256 || path.length > 512) { overflow = true; return; }
    // 先收集正文节点，避免字面键的旧别名按遍历顺序抢走真正嵌套字段的标记。
    complete.add(path);
    const candidates = aliases.get(legacy) ?? [];
    candidates.push(path); aliases.set(legacy, candidates);
    if (typeof v === "string" && (v !== raw || v.includes(REDACTED) || v.includes(encodeURIComponent(REDACTED)))) paths.add(path);
    if (Array.isArray(v)) v.forEach((item, i) => walk(item, `${path}[${i}]`, Array.isArray(raw) ? raw[i] : undefined, `${legacy}[${i}]`));
    else if (v && typeof v === "object") for (const [key, item] of Object.entries(v)) walk(item,
      /^[\w-]+$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`, raw && typeof raw === "object" ? (raw as Record<string, unknown>)[key] : undefined, `${legacy}.${key}`);
  }
  walk(value, "$", before, "$");
  for (const reported of new Set(reportedPaths)) {
    if (complete.has(reported)) paths.add(reported);
    else {
      // 完整路径优先；旧格式只有别名命中时才转换，歧义候选全部保留为未知。
      const candidates = aliases.get(reported);
      if (!candidates) { overflow = true; break; }
      for (const path of candidates) paths.add(path);
    }
    if (paths.size > 256) { overflow = true; break; }
  }
  // 正文缺失或截断而无法还原标记时仍要求批准，不能把未知路径当作不匹配。
  const result = [...paths];
  return overflow || result.join("").length > 8192 ? ["$"] : result;
}
