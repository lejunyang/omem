/**
 * 一栏的页面各写了哪些字段，用来筛和列（docs/v2/context/wiki-outline.md“字段”）。值直接从正文读，
 * 按页面哈希和栏目的字段记在进程里：页面改了、字段改了，下一次就是新的。
 */
import { setImmediate } from "node:timers/promises";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { HttpError, truncate } from "../../../core/util.ts";
import { fieldTypes } from "./field-list.ts";
import { applies, type FieldState, fieldsRevision, fieldValue, inspectFields, passages } from "./fields.ts";
import type { Section } from "./schema.ts";

export type PageField = { name: string; state: FieldState; value?: string | number };
type Row = { id: string; slug: string; kind: string; hash: string };

/** 文字字段只留开头这么多字，筛的时候也只看这一段。 */
const KEPT = 1000;
/** 连着解析这么多页就让一次路，免得别的请求等。 */
const STRETCH = 20;
const seen = new WeakMap<App, Map<string, { of: string; fields: PageField[] }>>();

/** 每页的字段，按路径。没有字段要求的页面（目录说明、案例等）不在里面。 */
export async function pageFields(app: App, spaceId: string, section: Section, pages: readonly Row[]): Promise<Map<string, PageField[]>> {
  const out = new Map<string, PageField[]>();
  if (!section.fields?.length) return out;
  const known = seen.get(app) ?? new Map<string, { of: string; fields: PageField[] }>(), rules = fieldsRevision(section);
  seen.set(app, known);
  const unread: Row[] = [];
  for (const p of pages) {
    if (!applies(spaceId, p.slug, p.kind)) continue;
    const had = known.get(p.id);
    if (had?.of === rules + p.hash) out.set(p.slug, had.fields);
    else unread.push(p);
  }
  for (let i = 0; i < unread.length; i += STRETCH) {
    if (i) await setImmediate();
    for (const p of await all<Row & { body: string }>(app.db, "select id, slug, kind, hash, body from pages where id in (select value from json_each(?))",
      JSON.stringify(unread.slice(i, i + STRETCH).map(p => p.id)))) {
      const fields = inspectFields(section.fields, passages(p.body)).map(({ rule, state, value }): PageField =>
        ({ name: rule.name, state, ...(value !== undefined && { value: typeof value === "string" ? value.slice(0, KEPT) : value }) }));
      known.set(p.id, { of: rules + p.hash, fields });
      out.set(p.slug, fields);
    }
  }
  return out;
}

const bound = z.string().trim().min(1).max(40);
export const fieldFilters = z.array(z.strictObject({
  name: z.string().trim().min(1).max(40).describe("字段名，照栏目里写的"),
  from: bound.optional().describe("日期或数字从多少起，含它本身，如 2026-12-01"),
  to: bound.optional().describe("日期或数字到多少为止，含它本身"),
  is: z.string().trim().min(1).max(100).optional().describe("是哪个选项，或者文字里有这几个字"),
  missing: z.literal(true).optional().describe("只看这一项没写好的页面"),
})).min(1).max(6);
export type FieldFilter = z.output<typeof fieldFilters>[number];

/** 按栏目的字段筛。给的条件对不上字段的类型时直接说清，不当成没有结果。 */
export function fieldMatcher(section: Section, filters: readonly FieldFilter[]) {
  const norm = (s: string) => s.normalize("NFKC").toLowerCase();
  const tests = filters.map(f => {
    const rule = section.fields?.find(r => norm(r.name) === norm(f.name));
    if (!rule) throw new HttpError(400, `栏目「${section.name}」没有字段「${f.name}」，${section.fields?.length ? `有 ${section.fields.map(r => r.name).join("、")}` : "它没有写 fields"}`);
    const { name, type } = rule, ranged = type === "date" || type === "number";
    if (!ranged && (f.from ?? f.to) !== undefined) throw new HttpError(400, `「${name}」是${fieldTypes[type]}，不能按范围筛，用 is`);
    const read = (text: string) => {
      const value = fieldValue(rule, text);
      if (value === undefined) throw new HttpError(400, `「${name}」要给${type === "choice" ? ` ${rule.options!.join("、")} 里的一个` : fieldTypes[type]}，收到的是「${text}」`);
      return value;
    };
    const from = f.from === undefined ? undefined : read(f.from), to = f.to === undefined ? undefined : type === "date" ? lastDay(f.to, read(f.to)) : read(f.to);
    const is = f.is === undefined ? undefined : type === "text" ? norm(f.is) : read(f.is);
    return (fields: readonly PageField[] | undefined) => {
      const had = fields?.find(x => x.name === name), value = had?.value;
      if (f.missing) return !!fields && had?.state !== "filled";
      if (value === undefined) return false;
      return (from === undefined || value >= from) && (to === undefined || value <= to)
        && (is === undefined || (type === "text" ? norm(String(value)).includes(String(is)) : value === is));
    };
  });
  return (fields: readonly PageField[] | undefined) => tests.every(t => t(fields));
}

/** “到 2026-12 为止”算到那个月的最后一天。 */
function lastDay(text: string, first: string | number) {
  const [y, m] = String(first).split("-").map(Number);
  return /\d{4}\D+\d{1,2}\D+\d{1,2}/.test(text.normalize("NFKC")) ? first : new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

/** 按条件留下的页面，按日期或数字筛时照那个字段从小到大排。`unsaid`：还没写好这些字段、没法按它筛的有几页。 */
export function filterPages<T extends { slug: string }>(section: Section, pages: readonly T[], values: Map<string, PageField[]>, filters: readonly FieldFilter[]) {
  const keep = fieldMatcher(section, filters), names = new Set(filters.filter(f => !f.missing).map(f => f.name));
  const by = filters.find(f => (f.from ?? f.to) !== undefined)?.name;
  const at = (p: T) => values.get(p.slug)?.find(f => f.name === by)?.value ?? "";
  const kept = pages.filter(p => keep(values.get(p.slug)));
  if (by) kept.sort((a, b) => at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0);
  return { pages: kept, unsaid: pages.filter(p => values.get(p.slug)?.some(f => names.has(f.name) && f.value === undefined)).length };
}

const gap: Record<Exclude<FieldState, "filled">, (f: PageField) => string> = {
  empty: f => `没写${f.name}`, conflict: f => `${f.name}写了几处`, mistyped: f => `${f.name}读不出来`, unproven: f => `${f.name}没引用原文`,
};
/** 列页面时跟在后面的一句：写了的值，再是缺的。 */
export const fieldsText = (fields: readonly PageField[]) => [
  fields.filter(f => f.value !== undefined).map(f => `${f.name} ${truncate(String(f.value).replace(/\s+/g, " "), 30)}`).join("，"),
  fields.flatMap(f => f.state === "filled" ? [] : [gap[f.state](f)]).join("，"),
].filter(Boolean).join("；");
