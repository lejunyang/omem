import type { App } from "../../../core/app.ts";
import { all, run } from "../../../core/db.ts";
import { json, newId, now } from "../../../core/util.ts";
import { indexItems } from "../../search/rows/store.ts";
import { reindexFindings } from "../rows/findings.ts";
import { parseLineRef } from "../findings.ts";

/** An exception to append-only chat citations: mark affected ranges, never retract an entire page
 * or rewrite a person's conclusion. Store neither the old passage nor a preview of it. */
export async function invalidateRecalledLines(app: App, id: string, space: string, lines: number[], withdrawn: Set<number>) {
  const at = now(), hit = (from: number, to: number) => lines.some(l => l >= from && l <= to);
  // `recalled`: the range holds a withdrawn message itself; `recalled-quote`: only a reply's quoted preview changed.
  const originOf = (from: number, to: number) => [...withdrawn].some(l => l >= from && l <= to) ? "recalled" : "recalled-quote";
  const allWithdrawn = (refs: ReturnType<typeof parseLineRef>[]) => refs.length > 0 && refs.every(ref => {
    if (!ref || ref.sourceId !== id || ref.to - ref.from + 1 > withdrawn.size) return false;
    for (let n = ref.from; n <= ref.to; n++) if (!withdrawn.has(n)) return false;
    return true;
  });
  const mark = async (holder: string, from: number, to: number) => {
    if (!(await run(app.db, `update cite_anchors set quote='',quote_hash='',snapshot=null,cur_start=null,cur_end=null,
        state='changed',checked_at=?,origin=? where holder=? and source_id=? and line_start=? and line_end=?`,
      at, originOf(from, to), holder, id, from, to)).changes)
      await run(app.db, `insert into cite_anchors(holder,source_id,line_start,line_end,space_id,quote,quote_hash,state,checked_at,created_at,origin)
        values(?,?,?,?,?,'','','changed',?,?,?)`, holder, id, from, to, space, at, at, originOf(from, to));
  };
  // Every holder that already anchored a citation of these lines (memories, timeline events, messages,
  // designs): marked for review and its saved quote dropped, whatever kind of holder it is.
  for (const a of await all<{ holder: string; line_start: number; line_end: number }>(app.db,
    "select holder,line_start,line_end from cite_anchors where source_id=?", id)) {
    if (hit(a.line_start, a.line_end)) await mark(a.holder, a.line_start, a.line_end);
  }
  for (const p of await all<{ page_id: string; line_start: number; line_end: number }>(app.db,
    "select page_id,line_start,line_end from page_cites where source_id=? and line_start is not null", id)) {
    if (hit(p.line_start, p.line_end ?? p.line_start)) await mark("page:" + p.page_id, p.line_start, p.line_end ?? p.line_start);
  }
  const needle = `%src:${id.replace(/[!_%]/g, "!$&")}#L%`;
  const retired: string[] = [], staleFacts: string[] = [];
  for (const r of await all<{ id: string; refs: string; prefix: string }>(app.db, `
    select id, refs, 'sf:' prefix from source_findings where retracted=0 and superseded_at is null and cast(refs as text) like ? escape '!'
    union all select id, refs, 'pf:' prefix from profile_facts where retracted=0 and superseded_at is null and cast(refs as text) like ? escape '!'`, needle, needle)) {
    const refs = json<string[]>(r.refs, []).map(parseLineRef);
    for (const ref of refs) if (ref?.sourceId === id && hit(ref.from, ref.to)) {
      await mark(r.prefix + r.id, ref.from, ref.to);
      if (r.prefix === "pf:") {
        await run(app.db, "update profile_facts set stale_at=?, updated_at=? where id=? and stale_at is null", at, at, r.id);
        staleFacts.push(r.id);
      }
    }
    // The normal revision chain, not a destructive edit. Retire a finding for all consumers
    // only when every cited line is itself withdrawn (a changed quote in a reply isn't enough).
    if (r.prefix === "sf:" && allWithdrawn(refs)) {
      const next = newId("sf"), why = "这条整理结果引用的原消息已撤回";
      await run(app.db, `insert into source_findings(id,source_id,chat_id,thread_id,kind,item_id,topic,summary,refs,people,"by",reason,retracted,revises,created_at,updated_at)
        select ?,source_id,chat_id,thread_id,kind,item_id,topic,?,refs,'[]','host:source-recall',?,1,id,?,? from source_findings where id=?`,
        next, why, why, at, at, r.id);
      await run(app.db, "update source_findings set superseded_at=?, superseded_by=?, updated_at=? where id=?", at, next, at, r.id);
      retired.push(r.id);
    }
  }
  await reindexFindings(app, ...retired);
  // A memory written only from withdrawn messages is retracted (its version stays, as for findings);
  // one that also rests on other lines keeps standing, with its anchors marked above.
  const withdrawnMemories: string[] = [];
  for (const m of await all<{ id: string; source_refs: string }>(app.db,
    "select id, source_refs from memories where status='active' and cast(source_refs as text) like ? escape '!'", needle)) {
    const refs = json<string[]>(m.source_refs, []).map(parseLineRef);
    for (const ref of refs) if (ref?.sourceId === id && hit(ref.from, ref.to)) await mark("mem:" + m.id, ref.from, ref.to);
    if (!allWithdrawn(refs)) continue;
    await run(app.db, "update memories set status='retracted', valid_to=?, updated_at=?, content = content || ? where id=? and status='active'",
      at, at, "\n（撤回原因：引用的原消息已撤回）", m.id);
    withdrawnMemories.push(m.id);
  }
  await indexItems(app, "memory", withdrawnMemories);
  await indexItems(app, "profiles", staleFacts);
  // An item (task or line) citing these lines keeps its own words; its timeline says what to look at again.
  for (const it of await all<{ id: string; source_refs: string }>(app.db,
    "select id, source_refs from items where cast(source_refs as text) like ? escape '!'", needle)) {
    const hits = json<string[]>(it.source_refs, []).map(parseLineRef).filter(ref => ref?.sourceId === id && hit(ref.from, ref.to));
    if (!hits.length) continue;
    const text = `引用的聊天材料第 ${hits.map(r => r!.from === r!.to ? r!.from : `${r!.from}-${r!.to}`).join("、")} 行有消息已撤回，相关内容需要复核`;
    if (!(await all(app.db, "select 1 from item_events where item_id=? and actor='host:source-recall' and text=?", it.id, text)).length)
      await run(app.db, "insert into item_events(item_id,at,kind,text,source_refs,actor) values(?,?,'note',?,'[]','host:source-recall')", it.id, at, text);
  }
  // A nomination still waiting to be written from withdrawn messages alone is not written.
  for (const n of await all<{ id: string; refs: string }>(app.db,
    "select id, refs from distill_nominations where status in ('pending','owner') and cast(refs as text) like ? escape '!'", needle)) {
    if (allWithdrawn(json<string[]>(n.refs, []).map(parseLineRef)))
      await run(app.db, "update distill_nominations set status='insufficient', note=?, updated_at=? where id=?", "引用的原消息已撤回", at, n.id);
  }
  for (const line of lines) await run(app.db, `update source_notes set stale_at=?, quote=null, quote_hash=null where source_id=?
    and line_start<=? and coalesce(line_end,line_start)>=?`, at, id, line, line);
}
