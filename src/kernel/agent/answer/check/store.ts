// 每查一次记一行（表 output_checks，docs/v2/kernel/output-check.md 第 7 节）。只在这台设备上，留 90 天。
import type { App } from "../../../../core/app.ts";
import { all, one, run } from "../../../../core/db.ts";
import { json, newId } from "../../../../core/util.ts";
import type { CheckMode } from "../files.ts";
import type { Problem, Verdict } from "./judge.ts";

/**
 * 最后怎么处理的：
 * passed 没有问题；noted 有问题，照常写出去；returned 退回去了，还没写成；revised 写出去的是改后的；original 写出去的是原来的；
 * dropped 不写了（Agent 选择不说，或者运行取消了）；held 交给人批准；lost 没写出去。
 */
export type Outcome = "passed" | "noted" | "returned" | "revised" | "original" | "dropped" | "held" | "lost";
type Row = {
  id: string; run_id: string; at: string; output: string; target: string; template: string; audience: string | null; mode: Exclude<CheckMode, "off">;
  text: string; problems: string; answers: string; revised: string | null; revised_problems: string | null;
  outcome: Outcome; ms: number; preferred: "original" | "revised" | null;
};
export type Pending = Pick<Row, "id" | "at" | "output" | "target" | "text" | "revised">;

export async function addCheck(app: App, c: Pick<Row, "run_id" | "at" | "output" | "target" | "template" | "mode" | "text" | "outcome"> & { audience: string | undefined; problems: Problem[]; answers: Verdict[] }) {
  const id = newId("oc");
  await run(app.db, `insert into output_checks(id,run_id,at,output,target,template,audience,mode,text,problems,answers,outcome,ms) values(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, c.run_id, c.at, c.output, c.target, c.template, c.audience ?? null, c.mode, c.text, JSON.stringify(c.problems), JSON.stringify(c.answers), c.outcome, since(c.at));
  return id;
}
/** 从开始查到现在，这段文字多等了多久。 */
const since = (at: string) => Date.now() - Date.parse(at);

export async function noteRevised(app: App, id: string, revised: string, problems: Problem[]) {
  await run(app.db, "update output_checks set revised = ?, revised_problems = ? where id = ?", revised, JSON.stringify(problems), id);
}
export async function settleCheck(app: App, c: Pick<Pending, "id" | "at">, outcome: Outcome) {
  await run(app.db, "update output_checks set outcome = ?, ms = ? where id = ?", outcome, since(c.at), c.id);
}

/** 这次运行退回去还没写成的，先退的在前。 */
export const pendingChecks = (app: App, runId: string) =>
  all<Pending>(app.db, "select id, at, output, target, text, revised from output_checks where run_id = ? and outcome = 'returned' order by at, id", runId);
/** 退回去的哪一次在等这一次改好：写到同一处的；两次里有一次没写明目标时，只等着一条就是它。 */
export async function pendingCheck(app: App, runId: string, output: string, target: string) {
  const waiting = (await pendingChecks(app, runId)).filter(c => c.output === output);
  return waiting.find(c => c.target === target) ?? (waiting.length === 1 && (!target || !waiting[0].target) ? waiting[0] : undefined);
}
/** `/pair 改稿` 查的回答，`target` 记成它：和模板自己写的“退回改一次”分开数。 */
export const PAIR_REWRITE = "pair";
/** 发过新版的那一次改稿，本人能选哪版更好。 */
export const rewrittenCheck = (app: App, id: string) =>
  one<Pick<Row, "id" | "run_id" | "at">>(app.db, "select id, run_id, at from output_checks where id = ? and target = ? and outcome = 'revised'", id, PAIR_REWRITE);
export async function preferCheck(app: App, id: string, preferred: "original" | "revised") {
  await run(app.db, "update output_checks set preferred = ? where id = ?", preferred, id);
}
/** 数据页的改稿一块。`checkMs`：过了的回答为查多等的；`rewriteMs`：没过的，从开始查到新版发出去。 */
export async function rewriteStats(app: App, from: string, to: string) {
  const r = (await one<{ checked: number; triggered: number; revised: number; better: number; worse: number; check_ms: number | null; rewrite_ms: number | null }>(app.db, `select
      count(*) checked, count(case when outcome <> 'passed' then 1 end) triggered, count(case when outcome = 'revised' then 1 end) revised,
      count(case when preferred = 'revised' then 1 end) better, count(case when preferred = 'original' then 1 end) worse,
      avg(case when outcome = 'passed' then ms end) check_ms, avg(case when outcome = 'revised' then ms end) rewrite_ms
    from output_checks where at >= ? and at < ? and target = ?`, from, to, PAIR_REWRITE))!;
  return { checked: r.checked, triggered: r.triggered, revised: r.revised, preferred: { revised: r.better, original: r.worse },
    checkMs: r.check_ms === null ? null : Math.round(Number(r.check_ms)), rewriteMs: r.rewrite_ms === null ? null : Math.round(Number(r.rewrite_ms)) };
}

export const returnedCount = async (app: App, runId: string) =>
  (await one<{ n: number }>(app.db, "select count(*) n from output_checks where run_id = ? and outcome not in ('passed','noted')", runId))!.n;

/** 一次运行查过的全部，运行页对比两版用。 */
export async function runChecks(app: App, runId: string) {
  return (await all<Row>(app.db, "select * from output_checks where run_id = ? order by at, id", runId)).map(r => ({
    id: r.id, at: r.at, output: r.output, target: r.target, template: r.template, audience: r.audience, mode: r.mode, outcome: r.outcome, ms: r.ms, preferred: r.preferred,
    text: r.text, problems: json<Problem[]>(r.problems, []), answers: json<Verdict[]>(r.answers, []),
    revised: r.revised, revisedProblems: r.revised_problems === null ? null : json<Problem[]>(r.revised_problems, []),
  }));
}

/** 按途径和模板：查了多少、没过多少、退回后改好了多少、平均多等多久。改稿的在 `rewriteStats`，这里不算。 */
export async function checkStats(app: App, days: number) {
  return (await all<{ output: string; template: string; checked: number; failed: number; returned: number; fixed: number; original: number; lost: number; ms: number }>(app.db, `select output, template,
      count(*) checked, count(case when problems <> '[]' then 1 end) failed,
      count(case when outcome not in ('passed','noted') then 1 end) returned,
      count(case when outcome = 'revised' and revised_problems = '[]' then 1 end) fixed,
      count(case when outcome = 'original' then 1 end) original, count(case when outcome = 'lost' then 1 end) lost, avg(ms) ms
    from output_checks where at >= ? and target <> ? group by output, template order by output, template`, new Date(Date.now() - days * 86400_000).toISOString(), PAIR_REWRITE))
    .map(r => ({ ...r, ms: Math.round(Number(r.ms)) }));
}

export async function pruneOutputChecks(app: App) {
  await run(app.db, "delete from output_checks where id in (select id from output_checks where at < ? order by at limit 2000)", new Date(Date.now() - 90 * 86400_000).toISOString());
}
