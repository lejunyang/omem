import type { App } from "../../../core/app.ts";
import { all, one, run, stmt, withinTx } from "../../../core/db.ts";
import { seqEach } from "../../../core/seq.ts";
import { terms } from "../tokenize.ts";
import { textIndex, type TextRecord } from "../text-index.ts";
import { type IndexItem, type IndexRow, type RowKind, rowKind, rowKinds, wordedPart, writtenKinds } from "./kinds.ts";

/** 一行最多这么多字。算向量时标题也算在内。 */
export const ROW_CHARS = 2000;
/** 一个事务里改这么多条，别的写入不用等太久。 */
const BATCH = 200;

type Stored = { id: number; item: string; kind: string; part: string; space_id: string; section: string; live: number; at: string; version: string; title: string; also: string; text: string; place: string | null };
type Worded = Pick<Stored, "id" | "part" | "space_id" | "title" | "also" | "text">;

/** 一行怎样给关键词用。 */
export const wordsOf = (r: Worded): TextRecord => ({ id: String(r.id), spaceId: r.space_id, titleTerms: terms(`${r.title} ${r.also}`), bodyTerms: terms(r.text) });
/** 问法和旧问题按原话算向量，其余带上标题。 */
const titled = (part: string) => part !== "ask" && part !== "used";
/** 一行怎样给向量用。 */
export const meaningOf = (r: Pick<Stored, "part" | "title" | "text">) =>
  (!titled(r.part) || !r.title ? r.text : r.text ? `${r.title}\n${r.text}` : r.title).slice(0, ROW_CHARS);
/** 两行一样，向量就能接着用。 */
const sameRow = (part: string, title: string, text: string) => JSON.stringify(titled(part) ? [part, title, text] : [part, text]);

const inJson = "in (select value from json_each(?))";
const rowsOf = (app: App, def: RowKind, ids: readonly string[]) => all<Stored>(app.db,
  `select id,item,kind,part,space_id,section,live,at,version,title,also,text,place from search_rows where kind ${inJson} and item ${inJson} order by id`,
  JSON.stringify(writtenKinds(def)), JSON.stringify(ids));

/**
 * 把这些条目的行改成现在该有的样子，在调用方的事务里。文字没变的行留着，连同它的向量；新的行马上能按关键词搜到，
 * 向量由后台补（rows/embed.ts）。来源没有了的，行跟着删掉。
 */
export async function indexItems(app: App, kind: string, ids: readonly string[]) {
  const def = rowKind(kind), unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += BATCH) await indexBatch(app, def, unique.slice(i, i + BATCH));
}

async function indexBatch(app: App, def: RowKind, ids: string[]) {
  if (!ids.length) return;
  await withinTx(app.db, async () => {
    const wanted = new Map((await def.items(app, ids)).map(i => [i.id, i]));
    const versions = new Map((await all<{ id: string; version: string }>(app.db, `select v.id, v.version from (${def.versions}) v where v.id ${inJson}`, JSON.stringify(ids))).map(r => [r.id, r.version]));
    const had = new Map<string, Stored[]>();
    for (const r of await rowsOf(app, def, ids)) had.set(r.item, [...(had.get(r.item) ?? []), r]);
    const gone: number[] = [], worded: Worded[] = [];
    const change = stmt(app.db, "update search_rows set kind=?,space_id=?,section=?,live=?,at=?,version=?,title=?,also=?,place=? where id=?");
    const insert = stmt(app.db, "insert into search_rows(kind,item,part,space_id,section,live,at,version,title,also,text,place) values(?,?,?,?,?,?,?,?,?,?,?,?)");
    await seqEach(ids, async (id) => {
      const item = wanted.get(id), version = versions.get(id);
      const left = new Map<string, Stored[]>();
      for (const r of had.get(id) ?? []) { const key = sameRow(r.part, r.title, r.text); left.set(key, [...(left.get(key) ?? []), r]); }
      // 来源的版本查不到，就是不该收了。
      if (item && version !== undefined) for (const row of rowsFor(item)) {
        const next = { kind: item.kind, space_id: item.spaceId, section: item.section ?? "", live: item.live === false ? 0 : 1, at: item.at, version, title: item.title,
          also: row.also ?? "", place: row.place ? JSON.stringify(row.place) : null };
        const old = left.get(sameRow(row.part, item.title, row.text))?.shift();
        if (!old) {
          const made = await insert.run(next.kind, id, row.part, next.space_id, next.section, next.live, next.at, next.version, next.title, next.also, row.text, next.place);
          worded.push({ id: Number(made.lastInsertRowid), part: row.part, space_id: next.space_id, title: next.title, also: next.also, text: row.text });
          continue;
        }
        if ((Object.keys(next) as (keyof typeof next)[]).some(k => old[k] !== next[k]))
          await change.run(next.kind, next.space_id, next.section, next.live, next.at, next.version, next.title, next.also, next.place, old.id);
        // 空版本是迁移搬来的行，还没有切过词。
        if (old.title !== next.title || old.also !== next.also || old.space_id !== next.space_id || !old.version) worded.push({ ...old, title: next.title, also: next.also, space_id: next.space_id });
      }
      for (const rest of left.values()) gone.push(...rest.map(r => r.id));
    });
    await dropRows(app, gone);
    const searched = worded.filter(r => wordedPart(r.part));
    if (searched.length) await (await textIndex(app)).put("row", searched.map(wordsOf));
  });
}

/** 太长的一段拆成几行，行号不变。每条至少有一行，补漏才分得清“没有字”和“没建过”。 */
function rowsFor(item: IndexItem): IndexRow[] {
  const rows = item.rows.flatMap(row => pieces(row.text).map(text => ({ ...row, text })));
  return rows.length ? rows : [{ part: "title", text: "" }];
}
function pieces(text: string): string[] {
  const out: string[] = [];
  while (text.length > ROW_CHARS) {
    const cut = Math.max(...["\n", "。", " "].map(c => text.lastIndexOf(c, ROW_CHARS - 1)));
    const at = cut > ROW_CHARS / 2 ? cut + 1 : ROW_CHARS;
    out.push(text.slice(0, at));
    text = text.slice(at);
  }
  return [...out, text];
}

async function dropRows(app: App, ids: number[]) {
  if (!ids.length) return;
  await (await textIndex(app)).remove("row", ids.map(String));
  await run(app.db, `delete from search_rows where id ${inJson}`, JSON.stringify(ids));
}

/** 来源已经删掉的条目。 */
export async function dropItems(app: App, kind: string, ids: readonly string[]) {
  const def = rowKind(kind);
  await withinTx(app.db, async () => dropRows(app, (await rowsOf(app, def, ids)).map(r => r.id)));
}

/** 条目换了编号（页面换目录、合并空间）：行和向量跟着走。目标编号上留下的旧行先清掉。 */
export async function renameItem(app: App, kind: string, from: string, to: string) {
  const def = rowKind(kind);
  await withinTx(app.db, async () => {
    await dropRows(app, (await rowsOf(app, def, [to])).map(r => r.id));
    await run(app.db, `update search_rows set item=? where item=? and kind ${inJson}`, to, from, JSON.stringify(writtenKinds(def)));
  });
}

/**
 * 拿来源和索引对一遍：版本对不上的重建，来源没了的删掉。写入时漏登记、整库导入、恢复备份、切法改了，都由它补上。
 * 返回动了几条。`until`：到点就停，剩下的下次接着对。`kinds`：只对这几类。
 */
export async function reconcileRows(app: App, until = Infinity, kinds: readonly RowKind[] = rowKinds()): Promise<number> {
  let touched = 0;
  for (const def of kinds) {
    const mine = JSON.stringify(writtenKinds(def));
    for (const stale of [
      `select distinct v.id from (${def.versions}) v left join (select item, min(version) lo, max(version) hi from search_rows where kind ${inJson} group by item) r
        on r.item = v.id where r.item is null or r.lo <> v.version or r.hi <> v.version order by v.id desc`,
      `select distinct r.item id from search_rows r where r.kind ${inJson} and not exists (select 1 from (${def.versions}) v where v.id = r.item)`,
    ]) {
      const ids = (await all<{ id: string }>(app.db, stale, mine)).map(r => r.id);
      for (let i = 0; i < ids.length; i += BATCH) {
        if (Date.now() > until) return touched;
        await indexItems(app, def.kind, ids.slice(i, i + BATCH));
        touched += Math.min(BATCH, ids.length - i);
      }
    }
  }
  return touched;
}

/** 有没有任何一行，给“库是空的就别算查询向量”用。 */
export const anyRows = async (app: App, kinds: readonly string[], parts: readonly string[]) => !!await one(app.db,
  `select 1 from search_rows indexed by search_rows_embedded where embedding is not null and kind ${inJson} and part ${inJson} limit 1`, JSON.stringify(kinds), JSON.stringify(parts));
