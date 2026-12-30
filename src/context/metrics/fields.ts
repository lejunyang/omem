import { entryLines, filled, rowKey } from "./definition/markdown.ts";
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

  for (const row of entryLines(text)) {
    const { index: i, section, cells, text: body } = row;
    if (!filled(body) || !section || section === "basis") continue;
    if (section === "pending") { put("pending", body, i, undefined, "conflict"); continue; }
    if (cells) {
      const key = rowKey(row);
      if (section === "warning") { put("warning", body, i, key); continue; }
      // A scenario table can describe the whole object. A row of an unrelated table is only a search hint.
      if (section === "column" && !key || cells.column && !key) { put("note", body, i); continue; }
      if (key) put("column", key, i, key);
      let recognized = false;
      for (const f of ["meaning", "values", "usage", "question", "filter", "warning"] as const) {
        const value = cells[f];
        if (!value || !key && (f === "meaning" || f === "values")) continue;
        put(f, value, i, key);
        recognized = true;
      }
      if (!recognized) put(section === "column" ? "note" : section, body, i, key);
      continue;
    }
    if (section !== "column") { put(section, body, i); continue; }
    const pair = /^[`*]*([\p{L}_$][\p{L}\p{N}_.\-$]*)[`*]*\s*[:：]\s*(.+)$/u.exec(body);
    if (pair && filled(pair[2]) && !/^src:[\w-]+#L/.test(body)) {
      put("column", pair[1], i, pair[1]);
      put("meaning", pair[2], i, pair[1]);
    } else put("note", body, i);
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
