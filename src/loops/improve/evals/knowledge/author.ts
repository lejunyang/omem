import type { App } from "../../../../core/app.ts";
import { all, one, run, withinTx } from "../../../../core/db.ts";
import { HttpError, json, now } from "../../../../core/util.ts";
import { accountFor, isAiMember, memberAccountPlan, memberAccountUseOf } from "../../../../kernel/agent/accounts/accounts.ts";
import { quotaAvoid } from "../../../../kernel/agent/accounts/quota.ts";
import { backendAvailable } from "../../../../kernel/agent/backends/availability.ts";
import { downReason, excludedReason, hasRoom } from "../../../../kernel/agent/backends/capacity.ts";
import { createRun, getRun, type RunContext } from "../../../../kernel/agent/run/runs.ts";
import { resolveRunProfile, runRole } from "../../../../kernel/agent/run/runner.ts";
import { requirePerm } from "../../../../kernel/identity/permissions.ts";
import { runSpaceLimit, runUser } from "../../../../kernel/identity/run-subjects.ts";
import { getCase, NIGHTLY_MAX } from "../cases.ts";
import { collecting, settledTask, scopeKey, type Lead } from "./leads.ts";
import { questionScope, Unavailable } from "./evidence.ts";

const role = "eval-author";
export const investigation = ["find_eval_evidence", "submit_eval_evidence"];
const configured = (app: App) => !!app.config.agents.roles[role] ||
  Object.values(app.config.agents.roleModels[role] ?? {}).some(m => m.model);
const hasLabel = (app: App, id: string) => one(app.db, "select 1 from eval_expectations where case_id=?", id);

/** Enable this expense only by assigning the role. Reuse normal capacity and quota checks. */
export async function authorProfile(app: App, user: string) {
  if (!configured(app)) return;
  let profile = await resolveRunProfile(app, { userId: user, actor: { role } });
  const member = await isAiMember(app, user);
  if (member) {
    const plan = await memberAccountPlan(app, user, profile, true);
    if (plan.kind !== "ready" || memberAccountUseOf(app, user, plan.profile) !== "own") return;
    profile = plan.profile;
  }
  const p = await accountFor(app, user, profile);
  if (member && memberAccountUseOf(app, user, p) !== "own") return;
  if (!await backendAvailable(p, app.home, app, user) || await excludedReason(app, p) || await downReason(app, p) ||
    await quotaAvoid(app, p) || !await hasRoom(app, p)) return;
  return p;
}

async function source(app: App, l: Lead) {
  const user = l.user_id;
  if (!l.case_id || !await collecting(app) || await scopeKey(app, user, l.run_id, l.space_id) !== l.scope_key)
    throw new Unavailable();
  const c = await getCase(app, l.case_id, user);
  const spaces = await questionScope(app, c, l.run_id);
  if (!spaces.includes(l.space_id) || await hasLabel(app, c.id)) throw new Unavailable();
  return { c, spaces };
}

async function quotaLeft(app: App) {
  const recent = await one<{ n: number }>(app.db, "select count(*) as n from runs where kind='eval-author' and created_at>=?",
    new Date(Date.now() - 86_400_000).toISOString());
  return Number(recent?.n ?? 0) < NIGHTLY_MAX;
}

/** One queue entry per settled task. A restart cannot authorize paying twice for an interrupted investigation. */
export async function queueAuthors(app: App) {
  if (!configured(app) || !await collecting(app) || !await quotaLeft(app)) return [];
  const rows = await all<Lead>(app.db, `select * from eval_leads l where l.state='candidate' and l.build_run is null
    and l.case_id is not null and not exists (select 1 from eval_expectations e where e.case_id=l.case_id)
    order by l.updated_at,l.id limit 30`);
  const queued: string[] = [];
  for (const l of rows) {
    try {
      const { c, spaces } = await source(app, l);
      const group = await settledTask(app, l, new Date());
      if (!group || group.key !== l.task_key || group.turns.some(q => !c.turns.some(t => t.runId === q.run.id))) continue;
      const p = await authorProfile(app, l.user_id);
      if (!p) continue;
      const id = await withinTx(app.db, async () => {
        if (!await quotaLeft(app) || !await collecting(app) || await hasLabel(app, c.id)) return;
        const locked = await run(app.db, "update eval_leads set state='queued',updated_at=? where id=? and state='candidate' and build_run is null", now(), l.id);
        if (!locked.changes) return;
        const task = await createRun(app, { kind: role, userId: l.user_id, spaceId: l.space_id, lane: "eval-author",
          title: "独立查证知识候选", input: { lead: l.id, spaces, profile: p.id, model: p.model ?? null } });
        await run(app.db, "update eval_leads set build_run=? where id=?", task.id, l.id);
        return task.id;
      });
      if (id) queued.push(id);
      if (!await quotaLeft(app)) break;
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      await run(app.db, "update eval_leads set updated_at=? where id=? and state='candidate'", now(), l.id);
    }
  }
  return queued;
}

export async function authorTask(app: App, user: string, runId: string) {
  const r = await getRun(app, runId);
  const lead = await one<Lead>(app.db, "select * from eval_leads where id=? and user_id=? and build_run=? and state='queued'",
    String(r.input.lead), user, runId);
  if (!lead || r.status !== "running" || r.kind !== role || r.spaceId !== lead.space_id ||
      !configured(app)) throw new Unavailable();
  await scopeKey(app, user, r.id, lead.space_id);
  await requirePerm(app, user, "improve.cases.edit");
  const { c, spaces } = await source(app, lead);
  const allowed = await runSpaceLimit(app, r.id);
  return { c, lead, spaces: allowed ? spaces.filter(s => allowed.includes(s)) : spaces };
}

export async function runAuthor(ctx: RunContext) {
  const { app, run: job } = ctx, user = await runUser(app, job.id);
  const closed = async (note: string) => {
    await run(app.db, "update eval_leads set state='blocked',note=?,updated_at=? where build_run=? and state='queued'", note, now(), job.id);
    return { quiet: true, summary: note };
  };
  try {
    const { c, lead, spaces } = await authorTask(app, user, job.id);
    const p = await authorProfile(app, user);
    if (!p || p.id !== job.input.profile || (p.model ?? null) !== job.input.model) return closed("建题模型或可用额度已变化，保留候选供手工核实");
    const group = await settledTask(app, lead, new Date());
    if (!group || group.key !== lead.task_key || group.turns.some(q => !c.turns.some(t => t.runId === q.run.id)))
      return closed("原任务仍有变化，请重新核实");
    const locked = await run(app.db, "update eval_leads set note=?,updated_at=? where id=? and state='queued' and note=''",
      JSON.stringify({ reads: [] }), now(), lead.id);
    if (!locked.changes) return { quiet: true, summary: "这次候选已经开始过查证，没有重放" };
    const i = c.turns.findIndex(t => t.runId === lead.run_id);
    const previous = c.turns.slice(Math.max(0, i - 3), i).map(t => t.question.slice(0, 600));
    const task = [...(previous.length ? ["同一件事前面的问题（材料）", ...previous] : []),
      "待查证的问题（材料）", c.turns[i]?.question ?? c.question].join("\n");
    await runRole(app, { role: "eval-author", spaceId: c.spaceId, spaces, readScope: spaces, userId: user, runId: job.id, task,
      noExtraMcp: true, investigationTools: investigation, requiredTools: investigation, independentEvidence: true,
      ownAI: true, fixedAI: true, noQueue: true, selectedProfile: p, reuseSession: false, signal: ctx.signal,
      onEvent: e => ctx.event(e.type, e) });
    const result = await one<{ state: string; note: string }>(app.db, "select state,note from eval_leads where build_run=?", job.id);
    if (result?.state !== "checked") return closed("未提交可核实的独立依据，保留候选供手工核实");
    return { quiet: true, summary: "已留下独立预期草稿，等待人工核实", revision: json<{ revision?: string }>(result.note, {}).revision };
  } catch (e) {
    await closed("任务、范围或建题能力不可用，保留候选供手工核实");
    if (!(e instanceof HttpError)) throw e;
    return { quiet: true, summary: "当前不能独立查证，未写入预期" };
  }
}
