import { HttpError, sha256 } from "../../../core/util.ts";
import { proseMask } from "../../shared/addresses/markdown.ts";
import { definitionFields } from "../fields.ts";
import { parseDefinition } from "../definitions.ts";
import { entryLines, filled, rowKey } from "./markdown.ts";

export const checks = {
  usage: "写清适用场景和边界",
  question: "补一条不用表名也能问的业务问题",
  anchor: "给关键结论补原材料行号",
  column: "字段表没有可读取的字段名。用“字段”列逐行写一个原名，条件另列",
  meaning: "核对关键字段的业务含义",
  row: "把不同用途的条件、问法和依据放在同一行",
  conflict: "同一字段的含义有冲突，分清适用范围或留待确认",
} as const;
export type Issue = keyof typeof checks;
export type Coverage = {
  fields: number; questions: number; uses: number; anchored: number; rows: number; mapped: number; gaps: Issue[];
};
export type Citation = { id: string; line: number; from?: number; to?: number; malformed: boolean; prose?: boolean };
const references = /\bsrc:([\w-]+)(#[\w-]*)?/g;
export function citations(text: string) {
  const refs: Citation[] = [];
  if (!text.includes("src:")) return refs;
  const lines = proseMask(text).split(/\r?\n/);
  for (const { index, section } of entryLines(text, { includeProse: true })) {
    if (section === "pending") continue;
    for (const m of lines[index].matchAll(references)) {
      const pos = /^#L([1-9]\d*)(?:-L?([1-9]\d*))?$/.exec(m[2] ?? "");
      const from = pos ? Number(pos[1]) : undefined;
      const to = pos ? Number(pos[2] ?? pos[1]) : undefined;
      const malformed = !!m[2] && (!pos || to! < from! || !Number.isSafeInteger(to));
      refs.push({ id: m[1], line: index + 1, from, to, malformed, ...(!section && { prose: true }) });
    }
  }
  return refs;
}

function keyed(path: string, text: string) {
  const data = new Map<string, Set<string>>();
  const add = (name: string, value: string) => {
    if (!data.has(name)) data.set(name, new Set());
    data.get(name)!.add(value);
  };
  for (const v of definitionFields("local", path, text, true)) {
    if (v.value === undefined) continue;
    add(v.field, JSON.stringify([v.key, v.value]));
  }
  for (const row of entryLines(text)) if (row.section === "basis" || row.cells?.basis) add("basis", row.cells?.basis ?? row.text);
  return data;
}
const equal = (a?: Set<string>, b?: Set<string>) => a?.size === b?.size && (!a || [...a].every(v => b?.has(v)));

/** Only deterministic shape and location checks. They never certify the author's conclusion. */
export function coverage(path: string, text: string): Coverage {
  const values = definitionFields("local", path, text, true);
  const count = (field: string) => new Set(values.filter(v => v.field === field && v.value).map(v => v.value)).size;
  const fields = count("column"), questions = count("question"), uses = count("usage");
  const entries = [...entryLines(text, { includeProse: true })];
  const facts = new Set(entries.filter(r => r.section !== "question").map(r => r.index + 1));
  const anchored = citations(text).filter(c => c.from && !c.malformed && facts.has(c.line));
  const locations = new Set(anchored.map(c => c.line));
  const withMeaning = new Set(values.filter(v => v.field === "meaning" && v.key).map(v => v.key));
  const rows = entries.filter(r => (r.section === "column" || r.section === "usage") && r.cells &&
    (rowKey(r) || r.cells.usage) && (r.cells.usage || r.cells.question));
  const mapped = rows.filter(r => filled(r.cells?.usage) && filled(r.cells?.question) && locations.has(r.index + 1)).length;
  const gaps: Issue[] = [];
  if (values.some(v => v.field === "meaning" && v.state === "conflict")) gaps.push("conflict");
  if (!uses) gaps.push("usage");
  if (!questions) gaps.push("question");
  if (!anchored.length) gaps.push("anchor");
  if (!fields && values.some(v => v.field === "table") && entries.some(r => r.section === "column" && r.cells)) gaps.push("column");
  if (values.some(v => v.field === "column" && !withMeaning.has(v.key))) gaps.push("meaning");
  if (mapped < rows.length) gaps.push("row");
  return { fields, questions, uses, anchored: locations.size, rows: rows.length, mapped, gaps };
}

function facts(text: string) {
  const lines = text.split(/\r?\n/);
  const skip = new Set<number>();
  // Ignore a stand-alone question section, including its heading. Preserve every unrecognized paragraph.
  for (const row of entryLines(text)) {
    if (row.section === "question" && !row.cells) skip.add(row.index);
    if (row.cells?.question) lines[row.index] = lines[row.index].replace(row.cells.question, "");
  }
  const head = lines.findIndex(l => /^#{2,}\s+/.test(l));
  return lines.filter((l, i) => l.trim() && !skip.has(i) && !/^#{2,}\s*(?:常见|用户|常用|典型)?(?:问法|问题示例|提问示例)\s*$/.test(l) &&
    !(i < (head < 0 ? lines.length : head) && /^\s*[-*]?\s*\**(?:别名|最近确认)\**\s*[:：]/.test(l))).join("\n");
}

export function layoutDelta(path: string, before: string, after: string) {
  const left = before ? keyed(path, before) : new Map<string, Set<string>>();
  const right = keyed(path, after);
  const fields = [...new Set([...left.keys(), ...right.keys()])].filter(k => !equal(left.get(k), right.get(k))).sort();
  const old = before && parseDefinition(path, before);
  const next = parseDefinition(path, after);
  const discoveryOnly = !!before && fields.some(f => f === "question" || f === "alias") &&
    fields.every(f => ["question", "alias", "confirmed"].includes(f)) && facts(before) === facts(after);
  if (discoveryOnly && old && old.lastConfirmed !== next.lastConfirmed)
    throw new HttpError(400, "只改了问法或别名，请保留原来的最近确认日期。核实了事实再连同新依据一起更新");
  return { fields, discoveryOnly, revision: sha256(after), template: 1 as const };
}

/** The list shows a few discovery phrases, without the addresses, labels or ids of other sources. */
export function preview(path: string, text: string) {
  const examples = new Set<string>();
  const fields = definitionFields("local", path, text, true);
  for (const kind of ["question", "usage"]) {
    let count = 0;
    for (const v of fields) {
      if (v.field !== kind || typeof v.value !== "string") continue;
      const phrase = v.value.replace(/\[[^\]]*]\([^)]*\)|\[\[[^\]]*]]|(?:src|mem|page|item|run):[^\s）)]+|https?:\/\/[^\s]+/gi, "…")
        .replace(/[*`]/g, "").trim().slice(0, 140);
      if (phrase && phrase !== "…" && !examples.has(phrase)) {
        examples.add(phrase);
        if (++count === 4) break;
      }
    }
  }
  return { ...coverage(path, text), examples: [...examples] };
}
