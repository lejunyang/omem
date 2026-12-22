import type { App } from "../../../core/app.ts";
import { all, run } from "../../../core/db.ts";
import { json, newId, now } from "../../../core/util.ts";
import { parseLineRef } from "../findings.ts";

/** An exception to append-only chat citations: mark affected ranges, never retract an entire page
 * or rewrite a person's conclusion. Store neither the old passage nor a preview of it. */
export function invalidateRecalledLines(app: App, id: string, space: string, lines: number[], withdrawn: Set<number>) {
  const at = now(), hit = (from: number, to: number) => lines.some(l => l >= from && l <= to);
  const mark = (holder: string, from: number, to: number) => {
    if (!run(app.db, `update cite_anchors set quote='',quote_hash='',snapshot=null,cur_start=null,cur_end=null,
        state='changed',checked_at=?,origin='recalled' where holder=? and source_id=? and line_start=? and line_end=?`,
      at, holder, id, from, to).changes)
      run(app.db, `insert into cite_anchors(holder,source_id,line_start,line_end,space_id,quote,quote_hash,state,checked_at,created_at,origin)
        values(?,?,?,?,?,'','','changed',?,?,'recalled')`, holder, id, from, to, space, at, at);
  };
  for (const p of all<{ page_id: string; line_start: number; line_end: number }>(app.db,
    "select page_id,line_start,line_end from page_cites where source_id=? and line_start is not null", id)) {
    if (hit(p.line_start, p.line_end ?? p.line_start)) mark("page:" + p.page_id, p.line_start, p.line_end ?? p.line_start);
  }
  const needle = `%src:${id.replace(/[!_%]/g, "!$&")}#L%`;
  for (const r of all<{ id: string; refs: string; prefix: string }>(app.db, `
    select id, refs, 'sf:' prefix from source_findings where retracted=0 and superseded_at is null and cast(refs as text) like ? escape '!'
    union all select id, refs, 'pf:' prefix from profile_facts where retracted=0 and superseded_at is null and cast(refs as text) like ? escape '!'`, needle, needle)) {
    const refs = json<string[]>(r.refs, []).map(parseLineRef);
    for (const ref of refs) if (ref?.sourceId === id && hit(ref.from, ref.to)) {
      mark(r.prefix + r.id, ref.from, ref.to);
      if (r.prefix === "pf:") run(app.db, "update profile_facts set stale_at=?, updated_at=? where id=? and stale_at is null", at, at, r.id);
    }
    // The normal revision chain, not a destructive edit. Retire a finding for all consumers
    // only when every cited line is itself withdrawn (a changed quote in a reply isn't enough).
    if (r.prefix === "sf:" && refs.length && refs.every(ref => {
      if (!ref || ref.sourceId !== id || ref.to - ref.from + 1 > withdrawn.size) return false;
      for (let n = ref.from; n <= ref.to; n++) if (!withdrawn.has(n)) return false;
      return true;
    })) {
      const next = newId("sf"), why = "这条整理结果引用的原消息已撤回";
      run(app.db, `insert into source_findings(id,source_id,chat_id,thread_id,kind,item_id,topic,summary,refs,people,"by",reason,retracted,revises,created_at,updated_at)
        select ?,source_id,chat_id,thread_id,kind,item_id,topic,?,refs,'[]','host:source-recall',?,1,id,?,? from source_findings where id=?`,
        next, why, why, at, at, r.id);
      run(app.db, "update source_findings set superseded_at=?, superseded_by=?, updated_at=? where id=?", at, next, at, r.id);
    }
  }
  for (const line of lines) run(app.db, `update source_notes set stale_at=?, quote=null, quote_hash=null where source_id=?
    and line_start<=? and coalesce(line_end,line_start)>=?`, at, id, line, line);
}
