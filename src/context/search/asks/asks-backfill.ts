import { seqFilter, seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run, tx } from "../../../core/db.ts";
import { HttpError, json, now, zonedParts, zoneMidnight } from "../../../core/util.ts";
import { can, requirePerm } from "../../../kernel/identity/permissions.ts";
import { requireSpaceJob, spaceJobUser } from "../../../kernel/identity/space-jobs.ts";
import { createRun, isStopping, registerHandler, ResumeRunAt, type RunContext } from "../../../kernel/agent/run/runs.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { z } from "zod";

export const asksBackfillConfig = z.object({ batchesPerDay: z.number().int().min(1).max(50).default(5) });
export type AskCandidate = { target: string; spaceId: string; title: string; updatedAt: string; opened: number; cited: number };

/** Counts missing metadata, independently of backfill eligibility or previous attempts. */
export async function pendingAsks(app: App, spaceIds: string[] | null) {
  const scope = spaceIds === null ? "" : " and space_id in (select value from json_each(?))";
  const params = spaceIds === null ? [] : [JSON.stringify(spaceIds)];
  const pages = (await one<{ n: number }>(app.db, `select count(*) n from pages where asks='[]' and visibility <> 'private'${scope}`, ...params))!.n;
  const at = now();
  const memories = (await one<{ n: number }>(app.db, `select count(*) n from memories where asks='[]' and status='active' and visibility <> 'private'
    and (valid_from is null or valid_from<=?) and (valid_to is null or valid_to>?)${scope}`, at, at, ...params))!.n;
  return { pages, memories };
}

/** Opening/citation counters already exist independently of search logging. */
export async function askCandidates(app: App, spaceId?: string, exclude: string[] = []): Promise<AskCandidate[]> {
  const since = new Date(Date.now() - 30 * 86400_000).toISOString().slice(0, 10);
  const candidates = await all<AskCandidate>(app.db, `with candidates as (
    select 'page:'||p.id target, p.space_id spaceId, p.title, p.updated_at updatedAt,
      coalesce((select sum(n) from page_reads where space_id=p.space_id and slug=p.slug and day >= ?),0) opened,
      0 cited
    from pages p where ?=1 and p.asks='[]' and p.visibility <> 'private'
    union all
    select 'mem:'||m.id, m.space_id, m.subject, m.updated_at,
      (select count(*) from memory_recalls where memory_id=m.id and purpose='answer' and at >= ?),
      (select count(*) from memory_recalls where memory_id=m.id and purpose='answer' and at >= ? and used=1)
    from memories m where ?=1 and m.asks='[]' and m.status='active' and m.visibility <> 'private' and m.kind in ('fact','experience')
      and (m.valid_to is null or m.valid_to > ?) and (m.valid_from is null or m.valid_from <= ?)
  ) select c.* from candidates c join spaces s on s.id=c.spaceId
    join users u on u.id=s.owner_id and u.status='active' and u.disabled_at is null
    left join kv k on k.key='asks_backfill:'||c.target
    where s.kind <> 'worktree' and (? is null or c.spaceId=?)
      and c.target not in (select value from json_each(?))
      and coalesce(json_extract(k.value,'$.attempts'),0)<2
      and not exists (select 1 from runs r where r.id=json_extract(k.value,'$.runId') and r.status in ('queued','running'))
    order by (case when c.target like 'page:%' then c.opened=0 else c.cited=0 end) desc, c.updatedAt desc, c.target limit 20`,
  // Pages and memories only while their kind is on (kernel/modules/context-state.ts: the wiki module off takes pages with it).
  since, contextActive("pages") ? 1 : 0, since, since, contextActive("memory") ? 1 : 0, now(), now(), spaceId ?? null, spaceId ?? null, JSON.stringify(exclude));
  return !spaceId && candidates.length ? await askCandidates(app, candidates[0].spaceId, exclude) : candidates;
}

type BackfillOptions = { spaceId?: string; limit?: number; at?: string };

/** Preview and scheduling select the same bounded batches without counting a preview as an attempt. */
export async function planAsksBackfill(app: App, opts: BackfillOptions = {}): Promise<AskCandidate[][]> {
  const schedule = await one<{ config: string }>(app.db, "select config from schedules where id='asks-backfill'");
  const config = asksBackfillConfig.parse(json(schedule?.config, {}));
  const at = opts.at ?? now();
  const since = zoneMidnight(zonedParts(at, app.config.timezone).date, app.config.timezone).toISOString();
  const used = (await one<{ n: number }>(app.db, "select count(*) n from runs where kind='asks-backfill' and created_at>=?", since))!.n;
  const available = Math.max(0, config.batchesPerDay - used);
  const limit = Math.min(opts.limit ?? available * 20, available * 20);
  const batches: AskCandidate[][] = [];
  const selected: string[] = [];
  for (let i = 0; i < available && selected.length < limit; i++) {
    const candidates = (await askCandidates(app, opts.spaceId, selected)).slice(0, limit - selected.length);
    if (!candidates.length) break;
    const spaceId = candidates[0].spaceId;
    const userId = await spaceJobUser(app, spaceId);
    const writable = userId ? await seqFilter(candidates, c => can(app, userId, c.target.startsWith("page:") ? "wiki.write" : "memory.write", spaceId)) : [];
    if (writable.length) batches.push(writable);
    selected.push(...candidates.map(c => c.target));
  }
  return batches;
}

/** Each run stays in one writable space; attempts and the daily cap survive restarts. */
export async function scheduleAsksBackfill(app: App, opts: BackfillOptions = {}) {
  return tx(app.db, async () => seqMap(await planAsksBackfill(app, opts), async candidates => {
    const spaceId = candidates[0].spaceId;
    const userId = await spaceJobUser(app, spaceId);
    if (!userId) throw new HttpError(403, "找不到要补问法的空间主人");
    const job = await createRun(app, { kind: "asks-backfill", spaceId, title: `补写问法：${candidates.length} 个对象`, userId, input: { targets: candidates.map(c => c.target), spaces: [spaceId] } });
    for (const c of candidates) await run(app.db, `insert into kv(key,value) values(?,json_object('runId',?))
      on conflict(key) do update set value=json_set(kv.value,'$.runId',?)`, `asks_backfill:${c.target}`, job.id, job.id);
    return job;
  }));
}

export async function backfillAsks(ctx: RunContext) {
  const { userId, spaceId } = await requireSpaceJob(ctx.app, ctx.run);
  const queuedTargets = ctx.run.input.targets as string[];
  // A batch queued before restart may still contain pages.
  const targets = queuedTargets.filter(target => contextActive(target.startsWith("page:") ? "pages" : "memory"));
  if (!targets.length) return { quiet: true, written: 0, attempted: 0 };
  for (const target of targets) {
    const page = target.startsWith("page:");
    const row = page
      ? await one<{ space_id: string }>(ctx.app.db, "select space_id from pages where id=?", target.slice(5))
      : await one<{ space_id: string }>(ctx.app.db, "select space_id from memories where id=?", target.slice(4));
    if (!row || row.space_id !== spaceId) throw new HttpError(403, "要补问法的对象已不在任务空间");
    await requirePerm(ctx.app, userId, page ? "wiki.write" : "memory.write", spaceId);
  }
  const { runRole } = await import("../../../kernel/agent/run/runner.ts");
  let attempted = false;
  try {
    const result = await runRole(ctx.app, { role: "asks-writer", spaceId, spaces: [spaceId], readScope: [spaceId],
      task: `给以下对象补问法，先读原文，再用 add_asks 逐个提交。已有问法的跳过。\n${targets.join("\n")}`,
      runId: ctx.run.id, userId, signal: ctx.signal, onEvent: e => {
        if (e.type === "prompt" || e.type === "session") attempted = true;
        ctx.event(e.type, e);
      } });
    attempted = true;
    const written = (await one<{ n: number }>(ctx.app.db, `select count(*) n from (
      select 'page:'||id target from pages where asks<>'[]'
      union all select 'mem:'||id from memories where asks<>'[]'
    ) where target in (select value from json_each(?))`, JSON.stringify(targets)))!.n;
    return { quiet: true, written, attempted: targets.length, summary: result.text };
  } catch (error) {
    attempted = attempted && !(error instanceof ResumeRunAt) && !isStopping();
    throw error;
  } finally {
    if (attempted && !ctx.signal.aborted) await tx(ctx.app.db, async () => {
      for (const target of targets) await run(ctx.app.db, `update kv set value=json_set(value,'$.attempts',coalesce(json_extract(value,'$.attempts'),0)+1) where key=?`, `asks_backfill:${target}`);
    });
  }
}
registerHandler("asks-backfill", backfillAsks);
