import { seqFilter, seqMap } from "../../core/seq.ts";
import { z } from "zod";
import type { App } from "../../core/app.ts";
import { all, one, run, stmt } from "../../core/db.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { HttpError, json, now } from "../../core/util.ts";
import { getRun } from "../../kernel/agent/run/runs.ts";
import { missCandidates, missDayStart, insertMissLead, missReadAccess, skipUnreadableMissLeads, type MissCandidate, type MissContext } from "./miss-leads.ts";
import { roleBlocked, scheduleScout, settleScouts } from "./distill.ts";

export const missScoutConfig = z.object({ batchesPerDay: z.number().int().min(1).max(50).default(6) });
export async function missScoutBudget(app: App, at = now()) {
  const row = await one<{ enabled: number; config: string }>(app.db, "select enabled,config from schedules where id='miss-scout'");
  const cap = missScoutConfig.parse(json(row?.config, {})).batchesPerDay;
  const used = (await one<{ n: number }>(app.db, "select count(*) n from runs where kind='miss-scout' and created_at>=?", missDayStart(app, at)))!.n;
  const busy = (await one<{ n: number }>(app.db, "select count(*) n from runs where kind='miss-scout' and status in ('queued','running')"))!.n;
  return { enabled: !!row?.enabled, remaining: Math.max(0, cap - used), slots: Math.max(0, 2 - busy) };
}

type Options = { limit?: number; spaceId?: string; at?: string };
/** 同时计划可核查项和失权旧线索的结案；预览只读，执行时再应用结案。 */
async function missScoutPlan(app: App, opts: Options = {}) {
  const budget = await missScoutBudget(app, opts.at);
  const limit = Math.min(opts.limit ?? 10, Math.min(budget.remaining, budget.slots) * 10);
  const unreadable: string[] = [];
  if (!limit) return { selected: [], unreadable };
  const pending: (MissCandidate & { id: string })[] = [];
  const rows = stmt(app.db, `select l.id,l.ref_id runId,l.space_id spaceId,l.object,l.miss,
    (select scope from runs where id=l.ref_id) scope
    from distill_leads l left join runs r on r.id=l.run_id where l.kind='miss' and l.outcome is null
    and (:space is null or l.space_id=:space) and (l.run_id is null or (
      coalesce(r.status,'') not in ('queued','running') and l.tries+(coalesce(r.status,'') not in ('failed','cancelled'))<2
      and l.failures+(coalesce(r.status,'') in ('failed','cancelled'))<5))
    order by l.created_at,l.ref_id`).iterate({ space: opts.spaceId ?? null });
  // 先按同一读范围判断筛掉失权线索，再取六十条，避免旧线索挡住后面的可核查项。
  for await (const raw of rows) {
    const { miss, scope, ...row } = raw as { id: string; runId: string; spaceId: string; object: string; miss: string; scope: string | null };
    const context = json<MissContext>(miss, {} as MissContext);
    if ((await missReadAccess(app, context.userId, row.spaceId, scope)).readable) pending.push({ ...row, context });
    else unreadable.push(row.id);
    if (pending.length === 60) break;
  }
  const candidates = [...pending,
    ...(await missCandidates(app, { at: opts.at, spaceId: opts.spaceId })).map(c => ({ ...c, id: null }))];
  const selected: typeof candidates = [];
  const scopes = new Map((await all<{ id: string; scope: string | null }>(app.db,
    "select id,scope from runs where id in (select value from json_each(?))", JSON.stringify(candidates.map(c => c.runId)))).map(r => [r.id, r.scope]));
  const remaining = await seqFilter(candidates, async c => (await missReadAccess(app, c.context.userId, c.spaceId, scopes.get(c.runId)!)).readable);
  for (let i = 0; i < Math.min(budget.remaining, budget.slots) && selected.length < limit && remaining.length; i++) {
    const first = remaining[0];
    const batch = remaining.filter(c => c.spaceId === first.spaceId && c.context.userId === first.context.userId
      && scopes.get(c.runId) === scopes.get(first.runId)).slice(0, Math.min(10, limit - selected.length));
    selected.push(...batch);
    for (const c of batch) remaining.splice(remaining.indexOf(c), 1);
  }
  return { selected, unreadable };
}

/** Preview only; include leads that a completed/failed run will return to the queue. */
export async function planMissScout(app: App, opts: Options = {}) {
  return (await missScoutPlan(app, opts)).selected;
}

/** Manual scheduling bypasses only the timer switch; daily and parallel limits still apply. */
export async function scheduleMissScout(app: App, opts: Options = {}) {
  const blocked = await roleBlocked(app, "miss-scout");
  if (blocked) throw new HttpError(503, `miss-scout 的 AI 暂不可用：${blocked}`);
  const at = opts.at ?? now();
  await settleScouts(app);
  const { selected: plan, unreadable } = await missScoutPlan(app, { ...opts, at });
  await skipUnreadableMissLeads(app, unreadable);
  const ids = await seqMap(plan, async c => c.id ?? await insertMissLead(app, c, at));
  return scheduleScout(app, Date.parse(at), { only: "miss-scout", force: true, limit: opts.limit ?? 10, leadIds: ids });
}

/** A missing-search run must name a lead; validate the original asker's access at this boundary. */
export async function checkMissAskTarget(app: App, runId: string, lead: string | undefined, target: string, spaceId: string) {
  const job = await getRun(app, runId);
  if (job.kind !== "miss-scout") return null;
  const row = await one<{ space_id: string; miss: string }>(app.db,
    "select space_id,miss from distill_leads where id=? and kind='miss' and run_id=? and outcome is null", lead ?? "", runId);
  if (!row) throw new HttpError(403, "lead 必须是这批尚未交结论的没搜到线索");
  const context = json<MissContext>(row.miss, {} as MissContext);
  const capability = target.startsWith("page:") ? "wiki.view" : "memories.view";
  if (row.space_id !== spaceId || !await can(app, context.userId, capability, spaceId))
    throw new HttpError(403, "只能补到线索所在空间、原提问人读得到的对象");
  const calls = Number(job.input.missAsks ?? 0);
  if (calls >= 20) throw new HttpError(400, "一次核查运行最多调用 add_asks 20 次");
  await run(app.db, "update runs set input=json_set(input,'$.missAsks',?) where id=?", calls + 1, runId);
  return lead!;
}

export async function noteMissAsk(app: App, lead: string | null, target: string, changed: boolean) {
  if (lead && changed) await run(app.db, `update distill_leads set miss=json_set(miss,'$.asksAdded',coalesce(json_extract(miss,'$.asksAdded'),0)+1,'$.askTarget',?) where id=?`, target, lead);
}
