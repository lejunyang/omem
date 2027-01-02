import type { App } from "../../../core/app.ts";
import { json } from "../../../core/util.ts";
import { definitionKey } from "../../metrics/identity.ts";
import { andNot, type SkipRule } from "../context-off.ts";
import { searchRows } from "../read-process.ts";
import type { RowPlace } from "./kinds.ts";

/** 标识符要整个对上，中文名直接在问题里找。 */
const WORD = /[a-z0-9_$.-]/;
/** 一次大约试这么多个，问题越长试的名字越短，几毫秒内查完。再长的问题只在后半截找标识符。 */
const PROBES = 3000, LONGEST = 32, SHORTEST = 8;
/** 这么多条内容都有的名字（id、date 一类的字段）什么也指不出来。 */
const COMMON = 60;

/** 整句当成一个名字时是什么，写法和 `name` 行一样。代码里调用的写法去掉后面的括号。 */
export const wholeName = (query: string) => definitionKey(query).replace(/\(\)$/, "");
export const isCalled = (title: string, whole: string) => !!whole && definitionKey(title) === whole;

/** 问题里每一段可能是名字的文字，写法和 `name` 行一样（definitionKey）。 */
export function nameProbes(query: string): string[] {
  const said = query.normalize("NFKC").toLowerCase().replace(/[`'"“”‘’「」《》]/g, "").replace(/\s*\.\s*/g, ".");
  const out = new Set<string>([definitionKey(query)]);
  for (const run of said.match(/[a-z0-9_$.-]+/g) ?? []) {
    let name = run.replace(/^[.-]+|[.-]+$/g, "");
    out.add(name);
    // 库.表.字段 的前半截是那张表。后半截不单拿出来：别的表也有叫这个的。
    while (name.split(".").length > 2) out.add(name = name.slice(0, name.lastIndexOf(".")));
  }
  const longest = Math.max(SHORTEST, Math.min(LONGEST, Math.floor(PROBES / (said.length || 1))));
  for (const part of said.slice(0, PROBES / SHORTEST).split(/[,?!;:。、…\n]+/)) {
    const chars: string[] = [], inside: boolean[] = [];
    let before = "";
    for (const c of part) {
      if (c.trim()) { chars.push(c); inside.push(WORD.test(c) && WORD.test(before)); }
      before = c;
    }
    for (let from = 0; from < chars.length; from++) {
      if (inside[from]) continue;
      for (let to = from, name = ""; to < chars.length && to - from < longest; to++) {
        name += chars[to];
        if (to > from && !inside[to + 1]) out.add(name);
      }
    }
  }
  // `src:` 打头的行记的是它引用了哪份材料（sources/links/cited-by.ts），不是名字。
  return [...out].filter(name => name.length > 1 && !name.startsWith("src:"));
}

export type NamedRow = { kind: string; item: string; part: "name"; at: string; text: string; place: RowPlace };
const inJson = "in (select value from json_each(?))";

/** 名字原样出现在问题里的那些行。 */
export async function namedRows(app: App, query: string, o: { kinds: readonly string[]; spaces?: readonly string[]; exclude?: readonly string[]; skip?: readonly SkipRule[]; history?: boolean }): Promise<NamedRow[]> {
  const skip = andNot(o.skip ?? [], { kind: "r.kind", at: "r.at" });
  const spaces = o.spaces ? { sql: ` and r.space_id ${inJson}`, params: [JSON.stringify(o.spaces)] } : o.exclude?.length ? { sql: ` and r.space_id not ${inJson}`, params: [JSON.stringify(o.exclude)] } : { sql: "", params: [] };
  return (await searchRows<Omit<NamedRow, "place"> & { place: string | null }>(app, "names",
    `select r.kind, r.item, r.part, r.at, r.text, r.place from search_rows r where r.part = 'name' and r.text in (
       select n.text from search_rows n where n.part = 'name' and n.text ${inJson} group by n.text having count(*) <= ${COMMON})
     and r.kind ${inJson}${o.history ? "" : " and r.live = 1"}${spaces.sql}${skip.sql} order by r.id`,
    JSON.stringify(nameProbes(query)), JSON.stringify(o.kinds), ...spaces.params, ...skip.params)).map(r => ({ ...r, place: json<RowPlace>(r.place, {}) }));
}

/**
 * 每条内容凭最长的那个名字排第几（从 0 起，一个汉字顶三个字母）。几条都叫这个名字时说不准指的是哪一条，
 * 条数越多越靠后，并列。
 */
export function namePlaces<T extends NamedRow>(rows: readonly T[]): (T & { rank: number })[] {
  const same = new Map<string, T[]>(), seen = new Set<string>(), out: (T & { rank: number })[] = [];
  for (const r of rows) { const all = same.get(r.text); if (all) all.push(r); else same.set(r.text, [r]); }
  for (const [, all] of [...same].sort(([a], [b]) => Buffer.byteLength(b) - Buffer.byteLength(a) || (a < b ? -1 : 1))) {
    const formal = all.filter(r => !r.place.heading), called = formal.length ? formal : all, rank = seen.size + called.length ** 2 - 1;
    for (const r of called) {
      const key = `${r.kind}:${r.item}`;
      if (!seen.has(key)) out.push({ ...r, rank });
      seen.add(key);
    }
  }
  return out;
}
