import { z } from "zod";
import type { App } from "../../../../core/app.ts";
import { all, one, run, withinTx } from "../../../../core/db.ts";
import { HttpError, newId, now, sha256, truncate } from "../../../../core/util.ts";
import { can, canReadRun, requirePerm } from "../../../../kernel/identity/permissions.ts";
import { runSpaceLimit, runSubjects, runUser } from "../../../../kernel/identity/run-subjects.ts";
import { moduleEnabled } from "../../../../kernel/modules/switch.ts";
import { conversationOfRun } from "../../../../kernel/asks/asks.ts";
import { getRun } from "../../../../kernel/agent/runs/read.ts";
import { defaultSchedule } from "../../../../kernel/runs/scheduler.ts";
import { listCases, getCase, removedCaseFor, type EvalCase } from "../cases.ts";
import { caseQuestions } from "../turns.ts";
import type { Question } from "../../replay/questions.ts";
import { Unavailable } from "./evidence.ts";

export const nomination = z.strictObject({
  reason: z.enum(["correction", "another-source", "reuse", "discovery", "success"]),
  question: z.string().trim().min(1).max(500), gap: z.string().trim().min(1).max(600),
});
export type Lead = {
  id: string; user_id: string; run_id: string; space_id: string; conversation_id: string;
  reason: string; question: string; gap: string; scope_key: string; task_key: string | null; case_id: string | null;
  state: "waiting" | "candidate" | "queued" | "checked" | "blocked" | "merged" | "dismissed";
  build_run: string | null; note: string; created_at: string; updated_at: string;
};
const HOUR = 3_600_000;
export async function collecting(app: App) {
  if (!moduleEnabled("improve")) return false;
  const row = await one<{ enabled: number }>(app.db, "select enabled from schedules where id=?", "eval-collect");
  return row ? !!row.enabled : !!defaultSchedule("eval-collect")?.enabled;
}

export async function scopeKey(app: App, user: string, runId: string, space: string) {
  const subjects = await runSubjects(app, runId);
  if (subjects.identityId !== user || subjects.beneficiaryId !== user || await runUser(app, runId) !== user ||
      !await canReadRun(app, user, runId) || !await can(app, user, "space.read", space)) throw new Unavailable();
  const spaces = await runSpaceLimit(app, runId);
  if (spaces && !spaces.includes(space)) throw new Unavailable();
  return sha256(JSON.stringify([user, space, spaces?.slice().sort() ?? null]));
}

/** One lead is a question and the difficulty, never a proposed answer or a grant. */
async function remember(app: App, user: string, id: string, hint: z.infer<typeof nomination> | null) {
  await requirePerm(app, user, "improve.cases.edit");
  const r = await getRun(app, id);
  const conversation = await conversationOfRun(app, id);
  if (!r.spaceId || !conversation || r.kind !== "ask" || (hint ? r.status !== "running" : r.status !== "done"))
    throw new HttpError(409, "只能为正在办理的本人问答留线索");
  const scope = await scopeKey(app, user, id, r.spaceId);
  const at = now();
  await withinTx(app.db, async () => {
    if (await one(app.db, "select 1 from eval_leads where user_id=? and run_id=?", user, id)) return;
    await run(app.db, `insert into eval_leads(id,user_id,run_id,space_id,conversation_id,reason,question,gap,scope_key,state,created_at,updated_at)
      values(?,?,?,?,?,?,?,?,?,'waiting',?,?)`, newId("el"), user, id, r.spaceId,
      conversation, hint?.reason ?? "followup", hint?.question ?? "", hint?.gap ?? "", scope, at, at);
  });
}

export async function nominate(app: App, user: string, runId: string, request: z.infer<typeof nomination>) {
  if (!await collecting(app)) throw new HttpError(409, "自动收题已关闭。仍可按用户明确确认的内容收录已结束的问答");
  await remember(app, user, runId, nomination.parse(request));
  return "已留下一条评测线索。整件事结束后再核实，不会把本轮答案当成标准。";
}

/** Keep the question and which turns it came from. No command tape, original answer or generated key. */
export async function questionOnly(app: App, user: string, q: Question, turns: Question[], by: "owner" | "assistant",
  signal: string, reuse: "overlap" | "single" = "overlap") {
  await requirePerm(app, user, "improve.cases.edit");
  const key = await scopeKey(app, user, q.run.id, q.spaceId);
  for (const t of turns) {
    if (t.spaceId !== q.spaceId || await scopeKey(app, user, t.run.id, t.spaceId) !== key) throw new Unavailable();
    if (await removedCaseFor(app, user, t.run.id)) throw new HttpError(409, "这个问题已被移除");
  }
  for (const t of turns) {
    const matching = await listCases(app, { userId: user, runId: t.run.id, status: "all" });
    // Nightly collection follows an existing task. An explicit diagnostic is scoped to one original turn.
    const prior = reuse === "overlap" ? matching[0] : matching.find(c => c.kind === "knowledge" &&
      c.baseRunId === t.run.id && c.turns.length === 1 && c.turns[0].runId === t.run.id);
    if (prior) return prior;
  }
  const id = newId("ec"), at = now();
  const questions = turns.map(t => ({ runId: t.run.id, asOf: t.asOf, question: t.question, asker: t.asker ?? "", original: { answer: "" } }));
  await run(app.db, `insert into eval_cases
    (id,kind,user_id,space_id,title,question,as_of,base_run_id,turns,original,added_by,signal,tags,materials,created_at,updated_at)
    values(?,'knowledge',?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, user, q.spaceId, truncate(q.question, 100), q.question, q.asOf, q.run.id, JSON.stringify(questions),
    JSON.stringify({ answer: "" }), by, signal, JSON.stringify(["知识候选"]), JSON.stringify({ access: [] }), at, at);
  return getCase(app, id, user);
}

type Task = { id: string; outcome: string; last_at: string };
const taskOf = (app: App, runId: string) => one<Task>(app.db,
  "select t.id,t.outcome,t.last_at from reply_tasks t join reply_outcomes o on o.task_id=t.id where o.run_id=?", runId);

/** Reuse the answer review's task boundaries. Without a verdict, wait for a quiet conversation before collecting. */
export async function settledTask(app: App, l: Lead, at: Date) {
  if (await scopeKey(app, l.user_id, l.run_id, l.space_id) !== l.scope_key) throw new Unavailable();
  const active = await all<{ id: string }>(app.db, "select id from runs where kind='ask' and status in ('queued','running')");
  for (const r of active) if (await conversationOfRun(app, r.id) === l.conversation_id) return null;
  if ((await getRun(app, l.run_id)).status !== "done") throw new Unavailable();
  const ctx = await caseQuestions(app, l.run_id, {}, l.user_id);
  const task = await taskOf(app, l.run_id);
  if (task && task.outcome !== "done") return null;
  const since = Math.max(Date.parse(task?.last_at ?? "") || 0, ...ctx.questions.map(q => Date.parse(q.run.finished_at ?? q.asOf)));
  if (since + HOUR > at.getTime()) return null;
  const turns = [];
  if (task) {
    const runs = await all<{ run_id: string }>(app.db, "select run_id from reply_outcomes where task_id=? order by at,run_id", task.id);
    for (const t of runs) {
      const { anchor } = await caseQuestions(app, t.run_id, { scope: "turn" }, l.user_id);
      if (anchor.spaceId === l.space_id && await scopeKey(app, l.user_id, t.run_id, anchor.spaceId) === l.scope_key) turns.push(anchor);
    }
  } else {
    for (const q of ctx.questions) {
      if (!await taskOf(app, q.run.id) && await scopeKey(app, l.user_id, q.run.id, q.spaceId) === l.scope_key) turns.push(q);
    }
  }
  if (!turns.some(q => q.run.id === l.run_id)) throw new Unavailable();
  return { key: task ? "task:" + task.id : "turn:" + turns[0].run.id, anchor: ctx.anchor, turns };
}

async function attach(app: App, l: Lead, at: Date): Promise<EvalCase | null> {
  const group = await settledTask(app, l, at);
  if (!group) return null;
  return withinTx(app.db, async () => {
    if (!await collecting(app)) return null;
    const current = await one<Lead>(app.db, "select * from eval_leads where id=? and state='waiting'", l.id);
    if (!current) return null;
    const old = await one<Lead>(app.db, "select * from eval_leads where user_id=? and task_key=? and scope_key=? and state<>'merged' limit 1",
      l.user_id, group.key, l.scope_key);
    if (old) {
      await run(app.db, "update eval_leads set state='merged',task_key=?,case_id=?,updated_at=? where id=? and state='waiting'",
        group.key, old.case_id, now(), l.id);
      return null;
    }
    const c = await questionOnly(app, l.user_id, group.anchor, group.turns, "assistant", l.reason);
    const duplicate = await one(app.db, "select 1 from eval_leads where case_id=? and state<>'merged'", c.id);
    await run(app.db, "update eval_leads set state=?,task_key=?,case_id=?,updated_at=? where id=? and state='waiting'",
      duplicate ? "merged" : "candidate", group.key, c.id, now(), l.id);
    return duplicate || c.kind !== "knowledge" ? null : c;
  });
}

/** Include a bounded number of useful tasks the answering agent did not flag. */
async function discover(app: App, user: string, since: string) {
  const rows = await all<{ run_id: string }>(app.db, `select o.run_id from reply_tasks t join reply_outcomes o on o.task_id=t.id
    join runs r on r.id=o.run_id where t.last_at>=? and t.outcome='done' and (t.corrections>0 or t.supplements>0)
    and r.user_id=? and r.kind='ask' and r.status='done' and r.quiet=0
    and not exists (select 1 from eval_leads l where l.user_id=? and l.run_id=o.run_id)
    and not exists (select 1 from eval_cases c where c.user_id=? and c.base_run_id=o.run_id)
    order by t.last_at desc,o.at limit 30`, since, user, user, user);
  for (const r of rows) {
    try { await remember(app, user, r.run_id, null); }
    catch (e) { if (!(e instanceof HttpError)) throw e; }
  }
}

export async function collectLeads(app: App, user: string, since: string, at: Date, limit: number) {
  if (!await collecting(app) || limit <= 0) return [];
  await discover(app, user, since);
  const rows = await all<Lead>(app.db, "select * from eval_leads where state='waiting' order by updated_at,id limit 100");
  const result: EvalCase[] = [];
  for (const l of rows) {
    if (result.length >= limit) break;
    try {
      if (!await can(app, l.user_id, "improve.cases.edit")) throw new Unavailable();
      const c = await attach(app, l, at);
      if (c) result.push(c);
      else await run(app.db, "update eval_leads set updated_at=? where id=? and state='waiting'", now(), l.id);
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      await run(app.db, "update eval_leads set state='blocked',updated_at=?,note=? where id=? and state='waiting'",
        now(), "来源已移除、尚未完成或阅读范围变化", l.id);
    }
  }
  return result.filter(c => c.userId === user);
}
