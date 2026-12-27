import { seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { HttpError, json } from "../../../core/util.ts";
import { sumUsage, pairingSummary, type PairCost, type EvalUsage } from "./pairing.ts";
import type { RubricPoint } from "./cases.ts";
import type { TapeLiveCall } from "./tape.ts";
import { type EvalConfig, evalJudge } from "./config.ts";
import { type PointVerdict, scoringPoints } from "./scoring.ts";

// ------------------------------------------------------------------ one evaluation
export type EvalRow = { id: string; user_id: string; title: string; set_spec: string; case_ids: string; configs: string; status: string; task_run_id: string | null; judge: string; summary: string; created_at: string; finished_at: string | null };
export const evalCaseIds = (r: EvalRow) => [...new Set(json<string[]>(r.case_ids, []))];
type ResultRow = { id: string; eval_run_id: string; case_id: string; config: string; run_id: string | null; status: string; health: string; health_note: string; answer: string; score: number | null; points: string; misses: string; frozen_used: string; cost: string; error: string | null; at: string; turns: number; resolved_at: number | null; resolution_checked: number };
type PairRow = { id: string; eval_run_id: string; case_id: string; a: string; b: string; verdict: string; agree: number; reason: string; judge: string; at: string };

// ------------------------------------------------------------------ reading the results
type ResolutionSummary = { meanResolvedAt: number | null; resolutionRate: number | null; resolutionCases: number };
function resolutionSummary(results: { resolvedAt: number | null; resolutionChecked: boolean }[]): ResolutionSummary {
  const judged = results.filter((r) => r.resolutionChecked);
  const resolved = judged.flatMap((r) => r.resolvedAt === null ? [] : [r.resolvedAt]);
  const round = (n: number) => Math.round(n * 1000) / 1000;
  return {
    meanResolvedAt: resolved.length ? round(resolved.reduce((a, b) => a + b, 0) / resolved.length) : null,
    resolutionRate: judged.length ? round(resolved.length / judged.length) : null,
    resolutionCases: judged.length,
  };
}

export type ConfigSummary = ResolutionSummary & { key: string; label: string; done: number; failed: number; skipped: number; void: number; scored: number; mean: number | null; misses: number; live: number; frozen: number; ms: number; peak: number; usage?: EvalUsage; pairing?: ReturnType<typeof pairingSummary> };
export type PairSummary = { a: string; b: string; aWins: number; bWins: number; ties: number; disagreed: number };
export type EvalSummary = { cases: number; drifted: number; configs: ConfigSummary[]; pairs: PairSummary[]; error?: string };

type EvalResults = { results: ResultRow[]; pairs: PairRow[] };
async function readResults(app: App, evalId: string): Promise<EvalResults> {
  const results = await all<ResultRow>(app.db, "select * from eval_results where eval_run_id = ?", evalId);
  const pairs = await all<PairRow>(app.db, "select * from eval_pairs where eval_run_id = ?", evalId);
  return { results, pairs };
}

export async function summarize(app: App, evalId: string, configs: EvalConfig[]): Promise<EvalSummary> {
  return summaryOf(configs, await readResults(app, evalId));
}

function summaryOf(configs: EvalConfig[], { results, pairs }: EvalResults): EvalSummary {
  const byConfig = configs.map((cfg) => {
    const mine = results.filter((r) => r.config === cfg.key);
    const scored = mine.filter((r) => r.status === "done" && r.score !== null);
    const cost = mine.map((r) => json<{ ms?: number; peak?: number; live?: unknown[]; usage?: EvalUsage; pairing?: PairCost[] }>(r.cost, {}));
    return {
      key: cfg.key, label: cfg.label,
      ...(cfg.pairing ? { usage: sumUsage(cost.flatMap(c => c.usage ? [c.usage] : [])) } : {}),
      ...(cfg.pairing?.mode === "scout" ? { pairing: pairingSummary(cost.flatMap(c => c.pairing ?? [])) } : {}),
      ...resolutionSummary(mine.map((r) => ({ resolvedAt: r.resolved_at, resolutionChecked: !!r.resolution_checked }))),
      done: mine.filter((r) => r.status === "done").length, failed: mine.filter((r) => r.status === "failed").length, skipped: mine.filter((r) => r.status === "skipped").length, void: mine.filter((r) => r.status === "void").length,
      scored: scored.length, mean: scored.length ? Math.round((scored.reduce((n, r) => n + r.score!, 0) / scored.length) * 1000) / 1000 : null,
      misses: mine.reduce((n, r) => n + json<unknown[]>(r.misses, []).length, 0), frozen: mine.filter((r) => json<unknown[]>(r.frozen_used, []).length).length,
      live: cost.reduce((n, x) => n + (x.live?.length ?? 0), 0),
      ms: cost.reduce((n, x) => n + (x.ms ?? 0), 0), peak: Math.max(0, ...cost.map((x) => x.peak ?? 0)),
    };
  });
  const groups = new Map<string, PairSummary>();
  for (const p of pairs) {
    const g = groups.get(`${p.a}|${p.b}`) ?? { a: p.a, b: p.b, aWins: 0, bWins: 0, ties: 0, disagreed: 0 };
    if (p.verdict === "a") g.aWins++;
    else if (p.verdict === "b") g.bWins++;
    else g.ties++;
    if (!p.agree) g.disagreed++;
    groups.set(`${p.a}|${p.b}`, g);
  }
  return { cases: new Set(results.map((r) => r.case_id)).size, drifted: new Set(results.filter((r) => r.status === "skipped").map((r) => r.case_id)).size, configs: byConfig, pairs: [...groups.values()] };
}

const pct = (x: number | null) => (x === null ? "—" : `${Math.round(x * 100)}%`);
export function summaryLine(s: EvalSummary) {
  return [
    `${s.cases} 题${s.drifted ? `（${s.drifted} 题已经漂了，没计分）` : ""}`,
    ...s.configs.map((c) => `${c.key} ${c.label}：${c.scored ? `要点达成 ${pct(c.mean)}（${c.scored} 题）` : "没有可打分的题"}${c.resolutionCases ? `，查到率 ${pct(c.resolutionRate)}${c.meanResolvedAt !== null ? `（平均第 ${c.meanResolvedAt} 轮）` : ""}` : ""}${c.failed ? `，${c.failed} 题没跑完` : ""}${c.misses ? `，${c.misses} 次查询当时没有数据` : ""}${c.live ? `，${c.live} 次实时查询` : ""}${c.pairing ? `，帮查 ${c.pairing.runs} 次、提醒 ${c.pairing.notes} 条（回答前 ${c.pairing.beforeAnswer}、打开或引用 ${c.pairing.adopted}），补答改动 ${c.pairing.changed} 次${c.pairing.failed + c.pairing.timeout ? `，失败/超时 ${c.pairing.failed + c.pairing.timeout} 次` : ""}` : ""}${c.usage ? `，总用量输入 ${c.usage.input} / 输出 ${c.usage.output}${c.usage.missing ? `（${c.usage.missing} 次缺报）` : ""}` : ""}`),
    ...s.pairs.map((p) => `${p.a} 对 ${p.b}：${p.aWins} 胜 ${p.ties} 平 ${p.bWins} 负`),
  ].join("；");
}

export type EvalListItem = { id: string; title: string; set: string; status: string; createdAt: string; finishedAt: string | null; runId: string | null; cases: number; configs: { key: string; label: string }[]; judge: { profile?: string; model?: string; sameFamily?: boolean }; summary: EvalSummary | null; progress: number };
const toItem = async (app: App, r: EvalRow, loaded?: EvalResults): Promise<EvalListItem> => {
  const configs = json<EvalConfig[]>(r.configs, []);
  const ids = evalCaseIds(r);
  const live = r.status === "running" || r.status === "queued";
  const summary = live ? summaryOf(configs, loaded ?? await readResults(app, r.id)) : json<EvalSummary | null>(r.summary, null);
  const progress = live ? summary!.cases : loaded ? new Set(loaded.results.map(x => x.case_id)).size
    : (await one<{ n: number }>(app.db, "select count(distinct case_id) n from eval_results where eval_run_id = ?", r.id))!.n;
  if (summary?.configs) summary.configs = summary.configs.map((c) => ({ ...resolutionSummary([]), ...c, live: c.live ?? 0 }));
  return {
    id: r.id, title: r.title, set: r.set_spec, status: r.status, createdAt: r.created_at, finishedAt: r.finished_at, runId: r.task_run_id, cases: ids.length, configs: configs.map((c) => ({ key: c.key, label: c.label })),
    judge: json(r.judge, {}), summary, progress,
  };
};

export async function listEvals(app: App, opts: { userId: string; limit?: number }): Promise<EvalListItem[]> {
  return seqMap(await all<EvalRow>(app.db, "select * from eval_runs where user_id = ? order by created_at desc limit ?", opts.userId, Math.min(opts.limit ?? 50, 200)), (r) => toItem(app, r));
}

export type ResultView = { config: string; status: string; health: string; healthNote: string; answer: string; score: number | null; turns: number; resolvedAt: number | null; resolutionChecked: boolean; points: (PointVerdict & { text: string })[]; misses: { t: string; name: string; args: string }[]; live: (Omit<TapeLiveCall, "args"> & { args: string })[]; frozenUsed: string[]; runId: string | null; ms: number; peak: number; calls: number; pairing?: PairCost[]; usage?: EvalUsage; error: string | null };
export type CaseRow = { caseId: string; title: string; question: string; reference: boolean; addedBy: string; deleted: boolean; results: Record<string, ResultView>; pairs: { a: string; b: string; verdict: string; agree: boolean; reason: string }[] };

/** One evaluation with every case's results under each configuration. */
export async function getEval(app: App, id: string, userId: string) {
  const r = await one<EvalRow>(app.db, "select * from eval_runs where id = ? and user_id = ?", id, userId);
  if (!r) throw new HttpError(404, `没有这次评测：${id}`);
  const configs = json<EvalConfig[]>(r.configs, []);
  const { results, pairs } = await readResults(app, id);
  const ids = evalCaseIds(r);
  const cases = new Map((await all<{ id: string; title: string; question: string; reference: string; rubric: string; original: string; turns: string; added_by: string; status: string }>(app.db, "select id, title, question, reference, rubric, original, turns, added_by, status from eval_cases where id in (select value from json_each(?))", JSON.stringify(ids))).map((c) => [c.id, c]));
  const rows: CaseRow[] = ids.map((caseId) => {
    const c = cases.get(caseId);
    const rubric = c ? scoringPoints({ rubric: json<RubricPoint[]>(c.rubric, []), reference: c.reference, original: json(c.original, { answer: "" }), turns: json(c.turns, []) }) : [];
    const mine: Record<string, ResultView> = {};
    for (const x of results.filter((x) => x.case_id === caseId)) {
      const cost = json<{ ms?: number; peak?: number; calls?: number; usage?: EvalUsage; pairing?: PairCost[]; live?: ResultView["live"] }>(x.cost, {});
      mine[x.config] = {
        ...(cost.pairing ? { pairing: cost.pairing } : {}), ...(cost.usage ? { usage: cost.usage } : {}), config: x.config, status: x.status, health: x.health, healthNote: x.health_note, answer: x.answer, score: x.score, turns: x.turns, resolvedAt: x.resolved_at, resolutionChecked: !!x.resolution_checked,
        points: json<PointVerdict[]>(x.points, []).map((p) => ({ ...p, text: rubric.find((q) => q.id === p.id)?.text ?? "" })),
        misses: json(x.misses, []), live: cost.live ?? [], frozenUsed: json(x.frozen_used, []), runId: x.run_id, ms: cost.ms ?? 0, peak: cost.peak ?? 0, calls: cost.calls ?? 0, error: x.error,
      };
    }
    return { caseId, title: c?.title ?? caseId, question: c?.question ?? "", reference: !!c && (!!c.reference.trim() || json<unknown[]>(c.rubric, []).length > 0), addedBy: c?.added_by ?? "owner", deleted: !c || c.status === "deleted", results: mine, pairs: pairs.filter((p) => p.case_id === caseId).map((p) => ({ a: p.a, b: p.b, verdict: p.verdict, agree: !!p.agree, reason: p.reason })) };
  });
  return { ...await toItem(app, r, { results, pairs }), configDetails: configs.map(({ role, skills, ...c }) => ({ ...c, ...(role ? { role: { rev: role.rev, source: role.source, custom: !role.rev && !role.source } } : {}), ...(skills ? { skills: skills.map(({ text: _t, ...s }) => s) } : {}) })), rows };
}

type CompareResult = Pick<ResultView, "status" | "score" | "turns" | "resolvedAt" | "resolutionChecked"> & { misses: number; live: number };
export type CompareRow = { caseId: string; title: string; better: "a" | "b" | "tie" | null; by: "pair" | "score" | null; reason: string; a: CompareResult | null; b: CompareResult | null; points: { id: number; text: string; a: string; b: string; aReason: string; bReason: string }[] };

/**
 * Two configurations of one evaluation, case by case: who answered better (the blind comparison when
 * there is one, else the scores), and the rubric points they differ on. Only within one evaluation:
 * across evaluations the library differs.
 */
export async function compareConfigs(app: App, id: string, a: string, b: string, userId: string) {
  const e = await getEval(app, id, userId);
  if (a === b || !e.configs.some((c) => c.key === a) || !e.configs.some((c) => c.key === b)) throw new HttpError(400, `要对照这次评测里的两个不同配置（${e.configs.map((c) => c.key).join("、")}）`);
  const rows: CompareRow[] = e.rows.map((row) => {
    const ra = row.results[a];
    const rb = row.results[b];
    const pair = row.pairs.find((p) => (p.a === a && p.b === b) || (p.a === b && p.b === a));
    let better: CompareRow["better"] = null;
    let by: CompareRow["by"] = null;
    if (pair) {
      by = "pair";
      better = pair.verdict === "tie" ? "tie" : (pair.verdict === "a") === (pair.a === a) ? "a" : "b";
    } else if (ra?.score != null && rb?.score != null) {
      by = "score";
      better = ra.score === rb.score ? "tie" : ra.score > rb.score ? "a" : "b";
    }
    const points = (ra?.points ?? []).flatMap((p) => {
      const q = rb?.points.find((x) => x.id === p.id);
      return q && q.verdict !== p.verdict ? [{ id: p.id, text: p.text, a: p.verdict, b: q.verdict, aReason: p.reason, bReason: q.reason }] : [];
    });
    const brief = (r?: ResultView) => (r ? { status: r.status, score: r.score, misses: r.misses.length, live: r.live.length, turns: r.turns, resolvedAt: r.resolvedAt, resolutionChecked: r.resolutionChecked } : null);
    return { caseId: row.caseId, title: row.title, better, by, reason: pair?.reason ?? "", a: brief(ra), b: brief(rb), points };
  });
  const count = (x: CompareRow["better"]) => rows.filter((r) => r.better === x).length;
  const config = (key: string) => ({ ...e.configs.find((c) => c.key === key)!, ...resolutionSummary(e.rows.flatMap((r) => r.results[key] ? [r.results[key]] : [])) });
  return { id, a: config(a), b: config(b), tally: { a: count("a"), b: count("b"), tie: count("tie"), none: count(null) }, rows };
}

/** For the page and `omem eval`: who judges, and what the assistant collected last night. */
export async function evalStatus(app: App) {
  const judge = await evalJudge(app);
  const counts = await all<{ status: string; added_by: string; n: number }>(app.db, "select status, added_by, count(*) n from eval_cases where user_id = 'owner' and status != 'deleted' group by status, added_by");
  const n = (f: (c: { status: string; added_by: string }) => boolean) => counts.filter(f).reduce((s, c) => s + c.n, 0);
  return {
    judge: judge.profile ? { profile: judge.profile.id, model: judge.profile.model ?? null } : null,
    notice: judge.error ?? null,
    cases: { active: n((c) => c.status === "active"), stale: n((c) => c.status === "stale"), retired: n((c) => c.status === "retired"), byAssistant: n((c) => c.added_by === "assistant" && c.status !== "retired") },
    running: (await one<{ id: string }>(app.db, "select id from eval_runs where status in ('queued', 'running') order by created_at desc limit 1"))?.id ?? null,
  };
}
