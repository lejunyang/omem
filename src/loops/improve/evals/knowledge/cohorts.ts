import { z } from "zod";
import type { App } from "../../../../core/app.ts";
import { all, one, run, withinTx } from "../../../../core/db.ts";
import { seqMap } from "../../../../core/seq.ts";
import { HttpError, json, newId, now } from "../../../../core/util.ts";
import { requirePerm } from "../../../../kernel/identity/permissions.ts";
import { keyId, readLabel, stampOf, unpack, type Label } from "./expectations.ts";
import { Unavailable } from "./evidence.ts";

export const cohortId = z.string().regex(/^eg[0-9a-z]{6,40}$/);
export const cohortRequest = z.strictObject({
  name: z.string().trim().min(1).max(100), purpose: z.enum(["debug", "holdout"]), base: cohortId.nullable(),
  revisions: z.array(keyId).min(1).max(500),
});
type Row = { id: string; name: string; edition: number; purpose: "debug" | "holdout"; revisions: string; created_at: string };
const group = (r: Row) => ({ id: r.id, name: r.name, edition: r.edition, purpose: r.purpose,
  revisions: JSON.parse(r.revisions) as string[], at: r.created_at });
export type Cohort = ReturnType<typeof group>;

/** A label which was once used for tuning may not move to the holdout under a different question or name. */
async function disjoint(app: App, user: string, purpose: Cohort["purpose"], labels: Label[]) {
  const occupied = await all<{ revisions: string }>(app.db,
    "select revisions from eval_cohorts where user_id=? and purpose<>?", user, purpose);
  const ids = new Set(occupied.flatMap(r => JSON.parse(r.revisions) as string[]));
  if (!ids.size) return;
  const groups = new Map<string, string[]>();
  const link = (run: string, group: string) => groups.set(run, [...(groups.get(run) ?? []), group]);
  // A diagnostic can have its own case while sharing the original task or a multi-turn case.
  const cases = await all<{ id: string; turns: string }>(app.db,
    "select id,turns from eval_cases where user_id=? and kind in ('session','knowledge')", user);
  for (const c of cases) {
    const turns = json<{ runId: string }[]>(c.turns, []);
    if (turns.length > 1) for (const t of turns) link(t.runId, "case:" + c.id);
  }
  const tasks = await all<{ run_id: string; task_id: string }>(app.db, `select run_id,task_id from reply_outcomes
    where task_id is not null and run_id in (select run_id from eval_expectations where user_id=? and state='reviewed')`, user);
  for (const row of tasks) link(row.run_id, "task:" + row.task_id);
  const identities = (r: Label) => {
    const { key } = unpack(r), count = key.required.reduce((n, g) => n + g.anyOf.length, 0);
    return [...(groups.get(r.run_id) ?? []), `case:${r.case_id}`, `turn:${r.run_id}`, `family:${r.family.trim().normalize("NFKC").toLowerCase()}`,
      ...stampOf(r).slice(0, count || undefined).map(s => `object:${s.object}`)];
  };
  const proposed = new Set(labels.flatMap(identities));
  const used = await all<Label>(app.db, "select * from eval_expectations where user_id=? and state='reviewed'", user);
  if (used.some(r => ids.has(r.id) && identities(r).some(k => proposed.has(k))))
    throw new HttpError(409, "调试与保留题组不能共用同一任务、问题组或目标对象");
}

export async function saveCohort(app: App, user: string, input: z.infer<typeof cohortRequest>) {
  const { name, base, purpose, revisions } = cohortRequest.parse(input);
  return withinTx(app.db, async () => {
    await requirePerm(app, user, "improve.cases.edit");
    const prior = await one<Row>(app.db,
      "select * from eval_cohorts where user_id=? and name=? order by edition desc limit 1", user, name);
    if ((prior?.id ?? null) !== base) throw new HttpError(409, "同名题组已有新版本，请重读后合并");
    if (prior && prior.purpose !== purpose) throw new HttpError(409, "题组不能改换用途");
    const cases = new Set<string>();
    const labels = await seqMap(revisions, async id => {
      const label = await readLabel(app, user, id);
      if (cases.has(label.caseId)) throw new HttpError(400, "一组里每题只能选一个修订");
      cases.add(label.caseId);
      if (label.state !== "reviewed" || label.stale) throw new HttpError(409, "只可固定已核实且依据仍有效的修订");
      if (purpose === "holdout" && label.diagnostic) throw new HttpError(409, "已用于诊断的题只能进调试题组");
      return (await one<Label>(app.db, "select * from eval_expectations where user_id=? and id=?", user, id))!;
    });
    await disjoint(app, user, purpose, labels);
    const id = newId("eg"), edition = (prior?.edition ?? 0) + 1, at = now();
    await run(app.db, "insert into eval_cohorts (id,user_id,name,edition,purpose,revisions,created_at) values(?,?,?,?,?,?,?)",
      id, user, name, edition, purpose, JSON.stringify(revisions), at);
    return { id, name, edition, purpose, revisions, at };
  });
}

export async function readCohort(app: App, user: string, id: string) {
  await requirePerm(app, user, "improve.cases.edit");
  const r = await one<Row>(app.db, "select * from eval_cohorts where id=? and user_id=?", id, user);
  if (!r) throw new Unavailable();
  return group(r);
}

export async function listCohorts(app: App, user: string, offset = 0) {
  await requirePerm(app, user, "improve.cases.edit");
  const rows = await all<Row>(app.db, "select * from eval_cohorts where user_id=? order by created_at desc,id desc limit 51 offset ?", user, offset);
  return { items: rows.slice(0, 50).map(group), more: rows.length > 50 };
}
