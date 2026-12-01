import type { App } from "../core/app.ts";
import { all, one, run } from "../core/db.ts";
import { json, localStamp, now, truncate } from "../core/util.ts";
import { accessibleSpaces } from "../core/users.ts";
import { parseLineRef, refsVisible, FINDING_KIND_LABELS, type FindingKind, type FindingPerson, type LineRef } from "../sources/findings.ts";
import { findItem } from "../items/store.ts";
import { descendantIds } from "../items/tree.ts";

/**
 * 事项跟进读整理结果 (docs/v2/source-findings.md, 第二期): what 整理 already read of an item's chats and
 * documents reaches the follow-up as the findings it wrote about the item, not as the lines again.
 * Here: which lines an ingest run finished reading (so the follow-up knows what is covered), whether
 * one is still on its way, and the item's new findings since its cursor.
 */

// ------------------------------------------------------------------ what 整理 has read

type Reads = { r: [number, number][]; v: string | null };
const readKey = (userId: string, sourceId: string) => `ingest_read:${userId}:${sourceId}`;

/**
 * An ingest run that finished: it read these lines of each source (a chat from where its new lines
 * began, a document whole) at that version. Kept per person and source as merged line ranges.
 */
export function noteIngestRead(app: App, userId: string, reads: { sourceId: string; from: number; to: number; version: string }[]) {
  for (const x of reads) {
    if (x.to < x.from) continue;
    const prev = ingestRead(app, userId, x.sourceId);
    const ranges = [...prev.r, [x.from, x.to] as [number, number]].sort((a, b) => a[0] - b[0]);
    const merged: [number, number][] = [];
    for (const [a, b] of ranges) {
      const last = merged.at(-1);
      if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
      else merged.push([a, b]);
    }
    run(app.db, "insert into kv(key, value) values(?, ?) on conflict(key) do update set value = excluded.value", readKey(userId, x.sourceId),
      JSON.stringify({ r: merged.slice(-20), v: x.version } satisfies Reads));
  }
}

export function ingestRead(app: App, userId: string, sourceId: string): Reads {
  const v = one<{ value: string }>(app.db, "select value from kv where key = ?", readKey(userId, sourceId))?.value;
  return json<Reads>(v ?? "", { r: [], v: null });
}

export const readCovers = (reads: Reads, line: number) => reads.r.some(([a, b]) => line >= a && line <= b);

/** An ingest run of this person that has this source and has not finished (queued, or running now). */
export function ingestPending(app: App, userId: string, sourceId: string) {
  return !!one(app.db, `select 1 from runs where kind = 'ingest' and status in ('queued','running') and coalesce(user_id,'owner') = ?
    and exists(select 1 from json_each(runs.input, '$.sourceIds') where value = ?) limit 1`, userId, sourceId);
}

/**
 * How long the follow-up waits for 整理 to finish lines it was handed before reading them itself: a
 * few lines of a chat wait `ingest.chatWaitMinutes` for more before 整理 starts, then the run takes a while.
 */
export const ingestWaitMs = (app: App) => (app.config.ingest.chatWaitMinutes + 45) * 60_000;

// ------------------------------------------------------------------ the item's findings since last time

/** The findings cursor sits in item_follow_cursors under this name: `source_updated_at` the last one's time, `seen` its id. */
export const FINDINGS_CURSOR = "~findings";
export type FindingsMark = { at: string; id: string };

/**
 * Findings are read from when the item began to be followed here, like its places from their current
 * end (an item followed since before this existed starts now, so its first batch repeats nothing).
 */
export function initFindingsCursor(app: App, itemId: string, startedAt: string) {
  run(app.db, `insert into item_follow_cursors(item_id,source_id,started_at,line,source_updated_at,seen,updated_at) values(?,?,?,0,?,'',?)
    on conflict(item_id,source_id) do nothing`, itemId, FINDINGS_CURSOR, startedAt, now(), now());
}

export function findingsMark(app: App, itemId: string, startedAt: string): FindingsMark | null {
  const c = one<{ source_updated_at: string; seen: string | null }>(app.db, "select source_updated_at,seen from item_follow_cursors where item_id=? and source_id=? and started_at=?", itemId, FINDINGS_CURSOR, startedAt);
  return c ? { at: c.source_updated_at, id: c.seen ?? "" } : null;
}

/** Moves only forward: a retried or late batch never takes the cursor back. */
export function commitFindings(app: App, itemId: string, startedAt: string, to: FindingsMark) {
  run(app.db, `update item_follow_cursors set source_updated_at=?,seen=?,updated_at=? where item_id=? and source_id=? and started_at=?
    and (source_updated_at < ? or (source_updated_at = ? and coalesce(seen,'') < ?))`, to.at, to.id, now(), itemId, FINDINGS_CURSOR, startedAt, to.at, to.at, to.id);
}

export type FollowFinding = {
  id: string; sourceId: string; kind: FindingKind; itemId: string; topic: string | null; summary: string; refs: string[];
  people: FindingPerson[]; createdAt: string; revises: string | null; at: number; lines: number;
};
type Row = { id: string; source_id: string; kind: string; item_id: string; topic: string | null; summary: string; refs: string; people: string; run_id: string | null; revises: string | null; created_at: string };

const MAX_FINDINGS = 60;

/**
 * The item's (and the items under it) current findings after the cursor, oldest first, as its person
 * may see them. Rows written in this very millisecond are left for next time, so one written a moment
 * later with the same time is never skipped. Ones a run of this item's own follow-up wrote (its own
 * corrections) are not handed back to it. A finding of an ingest run still running stops the batch just
 * before it (`waiting`), unless that run has gone on longer than the follow-up waits for 整理.
 */
export function newFindings(app: App, item: { id: string; userId: string }, mark: FindingsMark, at: Date): { findings: FollowFinding[]; waiting: boolean; through: FindingsMark | null } {
  const spaces = accessibleSpaces(app, item.userId);
  const tree = [item.id, ...descendantIds(app, item.id, spaces ?? undefined)];
  const before = new Date().toISOString();
  const rows = all<Row>(app.db, `select id,source_id,kind,item_id,topic,summary,refs,people,run_id,revises,created_at from source_findings
    where item_id in (select value from json_each(?)) and superseded_at is null and retracted = 0
      and (created_at > ? or (created_at = ? and id > ?)) and created_at < ?
    order by created_at, id limit ?`, JSON.stringify(tree), mark.at, mark.at, mark.id, before, MAX_FINDINGS * 2);
  const cache = new Map<string, boolean>();
  const runs = new Map<string, { kind: string; status: string; started: string; itemId: unknown }>();
  const runOf = (id: string) => {
    if (!runs.has(id)) {
      const r = one<{ kind: string; status: string; started: string; item: string | null }>(app.db, "select kind,status,coalesce(started_at,created_at) started,json_extract(input,'$.itemId') item from runs where id=?", id);
      runs.set(id, r ? { kind: r.kind, status: r.status, started: r.started, itemId: r.item } : { kind: "", status: "", started: "", itemId: null });
    }
    return runs.get(id)!;
  };
  const out: FollowFinding[] = [];
  let through: FindingsMark | null = null, waiting = false;
  for (const r of rows) {
    if (out.length >= MAX_FINDINGS) break;
    const by = r.run_id ? runOf(r.run_id) : null;
    if (by?.kind === "ingest" && by.status === "running" && at.getTime() - Date.parse(by.started) < ingestWaitMs(app)) { waiting = true; break; }
    through = { at: r.created_at, id: r.id };
    if (by?.kind === "item-follow" && by.itemId === item.id) continue;
    const refs = json<string[]>(r.refs, []);
    if (!refsVisible(app, item.userId, refs, spaces, cache)) continue;
    const parsed = refs.map(parseLineRef).filter((x): x is LineRef => !!x);
    out.push({ id: r.id, sourceId: r.source_id, kind: r.kind as FindingKind, itemId: r.item_id, topic: r.topic, summary: r.summary, refs,
      people: json<FindingPerson[]>(r.people, []), createdAt: r.created_at, revises: r.revises,
      at: citedTime(app, parsed) ?? Date.parse(r.created_at), lines: Math.max(1, parsed.reduce((n, p) => n + p.to - p.from + 1, 0)) });
  }
  return { findings: out, waiting, through };
}

/** When the newest message a finding cites was said (a chat's lines), for the batch's quiet time. */
function citedTime(app: App, refs: LineRef[]): number | null {
  let latest: number | null = null;
  for (const p of refs) {
    const t = one<{ at: number | null }>(app.db, `select max(at) at from (select m.create_ms at from lark_message_lines l join lark_messages m on m.message_id=l.message_id where l.source_id=? and l.line between ? and ?
      union all select create_ms from lark_messages where source_id=? and line between ? and ?)`, p.sourceId, p.from, p.to, p.sourceId, p.from, p.to)?.at;
    if (t != null) latest = Math.max(latest ?? 0, t);
  }
  return latest;
}

/** Whether any of these lines of a captured chat is the item's person's own message. */
export function ownerSaid(app: App, ref: LineRef) {
  return !!one(app.db, `select 1 from lark_message_lines l join lark_messages m on m.message_id=l.message_id where l.source_id=? and l.line between ? and ? and m.sender_kind='owner'
    union all select 1 from lark_messages where source_id=? and line between ? and ? and sender_kind='owner' limit 1`, ref.sourceId, ref.from, ref.to, ref.sourceId, ref.from, ref.to);
}

const ROLE_WORDS: Record<string, string> = { driver: "推进", asker: "提出", decider: "拍板", helper: "处理" };

/** The findings as the task lists them: one line each, with its references to the source lines. */
export function findingsBrief(app: App, itemId: string, findings: FollowFinding[]) {
  const titles = new Map<string, string>();
  const title = (id: string) => {
    if (!titles.has(id)) titles.set(id, one<{ title: string }>(app.db, "select title from sources where id=?", id)?.title ?? id);
    return titles.get(id)!;
  };
  const under = (id: string) => truncate(findItem(app, id)?.title ?? "", 40);
  return findings.map((f) => {
    const extra = [
      f.topic ? `话题「${truncate(f.topic, 40)}」` : "",
      f.people.length ? `人：${f.people.map((p) => `${p.name || p.id}（${ROLE_WORDS[p.role] ?? p.role}）`).join("、")}` : "",
      f.itemId !== itemId ? `下面的事项 ${f.itemId}「${under(f.itemId)}」` : "",
      f.revises ? `修订自 ${f.revises}` : "",
    ].filter(Boolean).join("；");
    return `- ${f.id} [${f.kind} ${FINDING_KIND_LABELS[f.kind] ?? ""}] ${f.summary}${extra ? `（${extra}）` : ""}\n  ${f.refs.join(" ")} · 《${truncate(title(f.sourceId), 40)}》 · ${localStamp(new Date(f.at).toISOString(), app.config.timezone)}`;
  }).join("\n");
}
