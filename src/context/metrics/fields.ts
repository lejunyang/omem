import type { FieldValue } from "../../kernel/modules/context-objects.ts";
import { definitionKey } from "./identity.ts";
import { parseDefinition } from "./definitions.ts";

/** Line anchors refer to the unchanged Markdown. A code sample is not a declaration. */
export function definitionFields(id: string, path: string, text: string, includeOtherKinds = false): FieldValue[] {
  const head = parseDefinition(path, text);
  if (!head.table && !includeOtherKinds) return [];
  const ref = "src:" + id;
  const values: FieldValue[] = [];
  const lines = text.split(/\r?\n/);
  const put = (field: string, value: string | null, at: number, key?: string, state: FieldValue["state"] = "reported") => {
    const evidence = at >= 0 ? `${ref}#L${at + 1}-L${at + 1}` : ref;
    values.push({ field, value: value || undefined, key, state: value ? state : "unknown", evidence });
  };
  const title = lines.findIndex(s => /^#\s+/.test(s));
  const declared = lines.findIndex(s => /^\s*[-*]?\s*\**(?:完整)?表名\**\s*[:：]/.test(s));
  put("title", head.object, title);
  if (head.table) put("table", head.table.name, declared >= 0 ? declared : definitionKey(head.object) === head.table.name ? title : -1);
  const alias = lines.findIndex(s => /^\s*[-*]?\s*\**别名\**\s*[:：]/.test(s));
  for (const name of head.aliases) put("alias", name, alias);
  if (head.lastConfirmed && Number.isFinite(Date.parse(head.lastConfirmed)))
    put("confirmed", head.lastConfirmed, lines.findIndex(s => s.includes("最近确认") && s.includes(head.lastConfirmed!)));

  let section = "", fence = "", headers: string[] = [];
  for (const [i, raw] of lines.entries()) {
    const line = raw.trim();
    const code = /^(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (code?.startsWith(fence) && code === line) fence = "";
      continue;
    }
    if (code) { fence = code; continue; }
    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    if (heading) {
      const name = heading[1].replace(/[\s*#]/g, "");
      section = /^(?:字段|列名)/.test(name) ? "column"
        : includeOtherKinds && /^(?:是什么|定义|说明|简介)$/.test(name) ? "about"
        : /^(?:适用|场景|用途|使用场景)/.test(name) ? "usage"
        : /^(?:常见)?(?:问法|问题示例)/.test(name) ? "question"
        : /^(?:怎么查|筛选|去重|过滤)/.test(name) ? "filter"
        : /^(?:常见误用|易混|不适用|注意事项)/.test(name) ? "warning"
        : name === "待确认" ? "pending" : "";
      headers = [];
      continue;
    }
    if (!section || !line || line.startsWith("<!--")) { if (!line) headers = []; continue; }
    const body = line.replace(/^[-*+]\s+/, "").trim();
    if (section !== "column") {
      if (body) put(section, body, i, undefined, section === "pending" ? "conflict" : "reported");
      continue;
    }
    if (line.includes("|")) {
      const cells = line.replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map(s => s.trim().replace(/\\\|/g, "|"));
      if (cells.every(s => /^:?-+:?$/.test(s))) continue;
      if (lines[i + 1]?.trim().match(/^\|?\s*:?-+:?\s*\|/)) {
        headers = cells.map(h => h.replace(/[*\s`]/g, ""));
        continue;
      }
      const get = (pattern: RegExp) => cells[headers.findIndex(h => pattern.test(h))]?.trim();
      const key = get(/^(?:字段名?|列名|字段名称|column|name)$/i)?.replace(/[`*]/g, "").trim();
      if (!key) continue;
      put("column", key, i, key);
      const meaning = get(/^(?:含义|字段含义|说明|描述|释义|中文名|含义及取值|comment)$/i);
      const domain = get(/^(?:常见)?(?:取值|枚举|枚举值|取值范围|示例值)$/);
      const usage = get(/^(?:用途|适用场景|适用条件|使用场景)$/);
      if (meaning) put("meaning", meaning, i, key);
      if (domain) put("values", domain, i, key);
      if (usage) put("usage", usage, i, key);
    } else {
      const pair = /^[`*]*([\p{L}_$][\p{L}\p{N}_.\-$]*)[`*]*\s*[:：]\s*(.+)$/u.exec(body);
      if (pair) { put("column", pair[1], i, pair[1]); put("meaning", pair[2], i, pair[1]); }
      headers = [];
    }
  }
  const meanings = new Map<string, Set<string>>();
  for (const v of values) {
    if (v.field !== "meaning" || typeof v.value !== "string" || !v.key) continue;
    const key = definitionKey(v.key);
    if (!meanings.has(key)) meanings.set(key, new Set());
    meanings.get(key)!.add(v.value);
  }
  for (const v of values) {
    if (v.field === "meaning" && v.key && (meanings.get(definitionKey(v.key))?.size ?? 0) > 1) v.state = "conflict";
  }
  return values;
}
