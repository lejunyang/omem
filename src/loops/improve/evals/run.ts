import { seqEach, seqMap } from "../../../core/seq.ts";
import { privateStudyUser, studyRunUser } from "../study-user.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { App } from "../../../core/app.ts";
import type { AgentProfile } from "../../../core/config.ts";
import { one, run, dbTurn, dbLater } from "../../../core/db.ts";
import { personalSpaceId } from "../../../core/users.ts";
import { HttpError, json, localStamp, newId, now, truncate } from "../../../core/util.ts";
import { canonicalSourceId } from "../../../context/sources/links/duplicates.ts";
import { armTask, checkArm, childRun, finishChild, removeLater, sameFamily, type ArmCheck, type Question } from "../replay.ts";
import type { RunView } from "../replay-view.ts";
import { runRole } from "../../../kernel/agent/run/runner.ts";
import { addRunEvent, createRun, type RunContext } from "../../../kernel/agent/run/runs.ts";
import { PAIR_TOOLS } from "../../chat/pair/pair-scout.ts";
import { quickRoleAI } from "../../../kernel/agent/backends/quick-role-ai.ts";
import { EvalPair, EvalSlots, costEvent, latestUsage, emptyUsage, sumUsage, type PairCost } from "./pairing.ts";
import { replyOf, type AgentEvent } from "../../../kernel/agent/types.ts";
import { caseHealth, getCase, loadFrozen, noteHealth, resolveSet, type EvalCase, type Health } from "./cases.ts";
import type { FrozenPack } from "./frozen.ts";
import { answerMessageIds, type EvalTurn } from "./turns.ts";
import { LIVE_TOOLS, TapeReplay, type TapeEntry, type TapeMiss } from "./tape.ts";
import { LiveCommandCache, replayIgnoreOptions } from "./live-command.ts";
import { type EvalConfig, ARM_MINUTES, MAX_CONFIGS, MAX_CASES, evalTools, resolveConfigs, configNote, EVAL_JUDGE_NOT_CHOSEN, evalJudge } from "./config.ts";
import { type PointVerdict, scoringPoints, type ArmTurn, type Arm, dialogue, resolvedThisTurn, scoreArm, compareArms } from "./scoring.ts";
import { type EvalRow, summarize, summaryLine } from "./results.ts";

export { type EvalAI, type EvalSkill, type EvalConfig, MAX_CONFIGS, MAX_CASES, NEVER, evalTools, parseConfig, resolveConfigs, EVAL_JUDGE_NOT_CHOSEN, evalJudge } from "./config.ts";
export { scoringPoints, originalResolution } from "./scoring.ts";
export {
  type ConfigSummary, type PairSummary, type EvalSummary, summarize, summaryLine, type EvalListItem, listEvals, type ResultView, type CaseRow, getEval,
  type CompareRow, compareConfigs, evalStatus,
} from "./results.ts";

/**
 * An evaluation (docs/v2/loops/evals.md): a set of cases answered again under one or more configurations,
 * side by side.
 *
 * Each arm is a replay arm (agents/replay.ts) with two additions. It reads today's library as of the
 * question's time — retrieval, vectors, reranking, the model, the instructions and the skills all take
 * part for real — and (1) everything that is not a library read is answered from the case's recording
 * unless a trusted plugin permits a fresh read-only command (other misses get “当时没有这份数据”), (2) a
 * piece of evidence that is gone or was rewritten since is read from the case's frozen copy.
 *
 * The configurations of one evaluation run on the same library at the same time (the arms of a case
 * start together), which is what makes their answers comparable. Scores of different evaluations are
 * not: the library moved in between. To compare with an older configuration, run it again as one of
 * the configurations.
 *
 * Scoring: the role eval-judge marks each rubric point met / partial / missed; with two or more
 * configurations it also compares the answers pairwise, blind, in both orders (agreeing or a tie).
 * A case that drifted (caseHealth) is not run; an answer citing something later than the question is void.
 */

// ------------------------------------------------------------------ arms
const questionOfCase = (c: EvalCase, turn?: EvalTurn): Question => ({
  run: { id: turn?.runId ?? c.baseRunId ?? c.id, kind: "ask", space_id: c.spaceId, status: "done", input: "{}", output: "{}", ai: null, error: null, created_at: turn?.asOf ?? c.asOf, started_at: null, finished_at: null },
  kind: "ask", spec: null, spaceId: c.spaceId, asOf: turn?.asOf ?? c.asOf, question: turn?.question ?? c.question, asker: turn?.asker, answer: "", context: c.context, conversationId: null,
  reaction: { emoji: [] },
});

/** The references of an answer resolved, a frozen copy standing in where today's source no longer has the lines. */
async function checkAnswer(app: App, asOf: string, pack: FrozenPack, answer: string, error: string | null, hideMessages?: ReadonlySet<string>): Promise<ArmCheck> {
  const chk = await checkArm(app, asOf, answer, error, hideMessages);
  const fixed: string[] = [];
  for (const cite of chk.cites) {
    const m = /^src:([\w-]+)(?:#L(\d+)(?:-L?(\d+))?)?/.exec(cite.ref);
    if (!m) continue;
    const id = await canonicalSourceId(app, m[1]);
    const from = m[2] ? Number(m[2]) : 1;
    const to = m[3] ? Number(m[3]) : m[2] ? from : from + 5;
    if (hideMessages && pack.sourceLater(id, from, to, asOf)) {
      if (!chk.leaks.some((p) => p.includes(cite.ref))) chk.leaks.push(`${cite.ref} 包含提问之后的材料`);
      cite.ok = false;
      cite.problem = "提问之后的内容";
      delete cite.text;
      continue;
    }
    if (await pack.sourceStanding(app, id) !== "frozen") continue;
    const text = pack.excerpt(id, from, to);
    if (text === null) continue;
    cite.ok = true;
    cite.text = truncate(text, 400);
    delete cite.problem;
    fixed.push(cite.ref);
  }
  if (fixed.length) {
    chk.problems = chk.problems.filter((p) => !fixed.some((ref) => p.includes(ref)));
    chk.leaks = chk.leaks.filter((p) => !fixed.some((ref) => p.includes(ref)));
  }
  chk.ok = !chk.problems.length && !chk.leaks.length;
  return chk;
}

async function runArm(app: App, ctx: RunContext, evalId: string, c: EvalCase, cfg: EvalConfig, q: Question, base: RunView & { tape: TapeReplay; frozen: FrozenPack }, shared: Shared, turn?: number): Promise<ArmTurn> {
  const { live, slots } = shared;
  const ai = cfg.ai!;
  const id = await childRun(app, ctx.run.id, "eval-arm", `评测重答（${cfg.label}${turn ? ` · 第 ${turn} 轮` : ""}）：${c.title}`, c.spaceId, { evalId, caseId: c.id, config: cfg.key, asOf: q.asOf, model: ai, ...(turn ? { turn, baseRunId: q.run.id } : {}) });
  const cwd = mkdtempSync(join(tmpdir(), "omem-eval-"));
  const started = Date.now();
  let peak = 0;
  let calls = 0;
  let workerUsage = emptyUsage();
  let usageSeq = 0;
  // Each turn restores recorded command files under its own working directory.
  const pair = cfg.pairing?.mode === "scout" && (!turn || turn === 1) ? new EvalPair(app.config.pairing.scout.maxNotes, c.spaceId) : undefined;
  let pairing: PairCost | undefined;
  let scout: Promise<PairCost> | undefined;
  const view = { ...base, commandReplay: { root: cwd, live }, ...(pair ? { evalTools: { result: (name: string, args: unknown, out: { text: string; isError: boolean }) => pair.read(name, args, out, false), delivery: () => pair.deliver() } } : {}) };
  const { tape, frozen: pack } = view;
  const missedBefore = tape.misses.length, liveBefore = tape.live.length;
  const deadline = AbortSignal.timeout(ARM_MINUTES * 60_000);
  const signal = AbortSignal.any([deadline, ctx.signal]);
  const done = async (answer: string, error: string | null): Promise<ArmTurn> => ({ runId: id, answer, error, ms: Date.now() - started, peak, calls, ...(pairing ? { pairing } : {}), ...(cfg.pairing ? { usage: pairing ? sumUsage([workerUsage, pairing.usage]) : workerUsage } : {}), check: await checkAnswer(app, q.asOf, pack, answer, error, view.hideMessages) });
  try {
    const note = configNote(cfg) + (turn ? `\n\n这是第 ${turn} 轮。后续的用户原话是他们对当时原回答的反应，可能和你前面给的回答对不上。按实际情况理解；补充的时间、截图等材料照样用。` : "");
    const task = await armTask(app, q, view, null, null, undefined, note);
    scout = pair ? dbTurn(async () => {
      const scoutId = await childRun(app, id, "pair-scout", `评测帮查：${c.title}`, c.spaceId, { evalId, caseId: c.id, config: cfg.key, asOf: q.asOf });
      let scoutSignal = signal;
      const cost: PairCost = { runId: scoutId, status: "done", ms: 0, peak: 0, calls: 0, usage: emptyUsage(), notes: pair.notes, revised: false, changed: false };
      const scoutStarted = Date.now();
      try {
        const a = app.config.agents;
        const chosen = cfg.pairing?.mode === "scout" && cfg.pairing.ai ? { profileId: cfg.pairing.ai.profile, model: cfg.pairing.ai.model, effort: cfg.pairing.ai.effort }
          : a.roleGroups["pair-scout"] || a.policy.classes.pair?.use.length ? {} : await quickRoleAI(app, "pair-scout", c.userId);
        await slots.run(signal, () => {
          const scoutDeadline = AbortSignal.timeout(app.config.pairing.scout.budgetSeconds * 1000);
          scoutSignal = AbortSignal.any([signal, scoutDeadline]);
          return runRole(app, {
            role: "pair-scout", runId: scoutId, userId: c.userId, spaceId: c.spaceId,
            ...chosen, fullAccess: false, lark: { chats: [] }, reuseSession: false, cwd,
            investigationTools: PAIR_TOOLS, requiredTools: ["pair_progress", "pair_note"], shadow: { parentRunId: id },
            replay: { view: { ...view, tape: new TapeReplay(shared.tape, replayIgnoreOptions), frozen: pack.fork(), evalTools: { result: (name, args, out) => pair.read(name, args, out, true), pairTool: (name, args) => pair.tool(name, args) } }, tools: [...PAIR_TOOLS] },
            task: `# 帮查任务\n你是 Pair，不回答问题，只找干活的没看到的。先看 pair_progress。\n\n# 最近对话（材料）\n${truncate([q.context, q.dialogue].filter(Boolean).join("\n\n"), 4000)}\n\n# 这一轮的提问原文\n${q.question}`,
            signal: scoutSignal, onEvent: e => dbLater(async () => { costEvent(cost, e); await addRunEvent(app, scoutId, e.type, e); }),
          });
        });
      } catch (e) {
        cost.status = scoutSignal.aborted ? "timeout" : "failed";
        cost.error = scoutSignal.aborted ? "超过帮查或评测臂时限" : (e as Error).message;
        pair.notes.splice(0);
      } finally {
        cost.usage = (await latestUsage(app, scoutId)).usage;
        cost.ms = Date.now() - scoutStarted;
        pair.closed = true;
        await finishChild(app, scoutId, cost.error ?? null, { evalPairing: cost });
      }
      return cost;
    }) : undefined;
    const answerTurn = async (task: string, delivered?: () => void) => {
      try {
        return await slots.run(signal, () => {
          delivered?.();
          return runRole(app, {
            role: "assistant",
            spaceId: c.spaceId,
            task,
            runId: id,
            cwd,
            signal,
            profileId: ai.profile,
            model: ai.model,
            effort: ai.effort,
            userId: c.userId,
            lark: { chats: [] },
            shadow: { parentRunId: id },
            replay: { view, tools: evalTools(), ...(cfg.role?.text ? { roleText: cfg.role.text } : {}) },
            onEvent: (e: AgentEvent) => dbLater(async () => {
              if (e.type === "usage") peak = Math.max(peak, e.used);
              if (e.type === "tool" && e.status !== "completed" && e.status !== "failed") calls++;
              await addRunEvent(app, id, e.type, e);
            }),
          });
        });
      } finally {
        if (cfg.pairing) {
          const latest = await latestUsage(app, id);
          // 初答和补答共用一个运行，最后一次上报已包含初答。只有上报和缺报次数按轮累加。
          if (latest.seq > usageSeq) {
            usageSeq = latest.seq;
            workerUsage = { ...latest.usage, reported: workerUsage.reported + 1, missing: workerUsage.missing };
          } else workerUsage.missing++;
          if (workerUsage.missing) workerUsage.cached = null;
        }
      }
    };
    let res = await answerTurn(task);
    let answer = replyOf(res).trim();
    if (pair && scout) {
      pair.beforeAnswer = false;
      pair.cite(answer);
      pairing = await scout;
      const late = pair.pending();
      if (late && !signal.aborted) {
        pairing.revised = true;
        try {
          const revised = await answerTurn(`${task}\n\n# 原回答\n${answer}\n\n# Pair 晚到的提醒\n${late}\n\n结合提醒核对，给出完整最终回答；用不上时保留原回答。`, () => { pair.deliver(); });
          const final = replyOf(revised).trim();
          if (final) { pairing.changed = final !== answer; answer = final; res = revised; }
        } catch (e) { pairing.error = `补答失败，保留原回答：${(e as Error).message}`; }
      }
      pair.cite(answer);
    }
    if (res.contextUsage) peak = Math.max(peak, res.contextUsage.used);
    await finishChild(app, id, null, { answer, ai: res.ai, misses: tape.misses.length - missedBefore, live: tape.live.length - liveBefore, frozenUsed: [...pack.used] });
    return await done(answer, null);
  } catch (e) {
    const msg = deadline.aborted && !ctx.signal.aborted ? `超过 ${ARM_MINUTES} 分钟，已停止` : (e as Error).message;
    if (scout) pairing = await scout;
    await finishChild(app, id, msg, {});
    if (ctx.signal.aborted) throw e;
    return await done("", msg);
  } finally {
    removeLater(cwd);
  }
}

type Shared = { cache: Map<string, unknown>; pack: FrozenPack; tape: TapeEntry[]; live: LiveCommandCache; slots: EvalSlots; hideMessages?: ReadonlySet<string> };

async function runConfig(app: App, ctx: RunContext, evalId: string, c: EvalCase, cfg: EvalConfig, shared: Shared, judge: AgentProfile): Promise<Arm> {
  const pack = shared.pack.fork();
  const tape = new TapeReplay(shared.tape, replayIgnoreOptions);
  const hideSkills = (cfg.skills ?? []).filter((s) => s.mode === "off").map((s) => s.name);
  const session = c.kind === "session";
  const turns: ArmTurn[] = [];
  let resolvedAt: number | null = null;
  let resolutionChecked = session && !!c.reference.trim();
  for (const [i, original] of (session ? c.turns : [c.turns[0]]).entries()) {
    if (ctx.signal.aborted) throw new Error("评测已停止");
    const q = questionOfCase(c, original);
    if (i) q.dialogue = dialogue(c.turns, turns.map((t) => t.answer));
    const view = { asOf: q.asOf, cache: shared.cache, frozen: pack, tape, hideSkills, hideMessages: shared.hideMessages, ...(session ? { cutFrozen: true as const } : {}) };
    const turn = await runArm(app, ctx, evalId, c, cfg, q, view, shared, session ? i + 1 : undefined);
    turns.push(turn);
    if (turn.error || turn.check.leaks.length || !turn.answer) break;
    if (session && c.reference.trim()) {
      const resolved = await shared.slots.run(ctx.signal, () => resolvedThisTurn(app, ctx, c, cfg, turns, judge));
      if (resolved) { resolvedAt = i + 1; break; }
      if (resolved === null) resolutionChecked = false;
    }
  }
  const last = turns.at(-1)!;
  return {
    ...last, cfg, turns, resolvedAt, resolutionChecked: resolutionChecked || resolvedAt !== null, misses: tape.misses, live: [...tape.live], frozenUsed: [...pack.used],
    ms: turns.reduce((n, t) => n + t.ms, 0), peak: Math.max(...turns.map((t) => t.peak)), calls: turns.reduce((n, t) => n + t.calls, 0),
    check: { ...last.check, ok: turns.every((t) => t.check.ok), problems: turns.flatMap((t) => t.check.problems), cites: turns.flatMap((t) => t.check.cites) },
  };
}

async function saveResult(app: App, evalId: string, caseId: string, config: string, r: { runId?: string | null; status: string; health: Health; answer?: string; score?: number | null; points?: PointVerdict[]; misses?: TapeMiss[]; frozenUsed?: string[]; cost?: Record<string, unknown>; error?: string | null; turns?: number; resolvedAt?: number | null; resolutionChecked?: boolean }) {
  await run(
    app.db,
    `insert into eval_results(id, eval_run_id, case_id, config, run_id, status, health, health_note, answer, score, points, misses, frozen_used, cost, error, at, turns, resolved_at, resolution_checked) values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     on conflict(eval_run_id, case_id, config) do update set run_id = excluded.run_id, status = excluded.status, health = excluded.health, health_note = excluded.health_note, answer = excluded.answer, score = excluded.score,
       points = excluded.points, misses = excluded.misses, frozen_used = excluded.frozen_used, cost = excluded.cost, error = excluded.error, at = excluded.at, turns = excluded.turns, resolved_at = excluded.resolved_at, resolution_checked = excluded.resolution_checked`,
    newId("er"), evalId, caseId, config, r.runId ?? null, r.status, r.health.health, r.health.notes.join("；"), r.answer ?? "", r.score ?? null, JSON.stringify(r.points ?? []),
    JSON.stringify((r.misses ?? []).map((m) => ({ t: m.t, name: m.name, args: truncate(typeof m.args === "string" ? m.args : JSON.stringify(m.args ?? null), 300) }))), JSON.stringify(r.frozenUsed ?? []), JSON.stringify(r.cost ?? {}), r.error ?? null, now(), r.turns ?? 0, r.resolvedAt ?? null, r.resolutionChecked ? 1 : 0,
  );
}

async function evalCase(app: App, ctx: RunContext, evalId: string, c: EvalCase, configs: EvalConfig[], judge: AgentProfile, live: LiveCommandCache) {
  const { pack, tape } = loadFrozen(app, c.id);
  const health = await caseHealth(app, c, pack, tape);
  // A drifted case is not scored: its evidence or its outside data cannot be given back as it was. A pinned one runs anyway and is marked.
  if (health.health === "drifted" && !c.pinned) {
    for (const cfg of configs) await saveResult(app, evalId, c.id, cfg.key, { status: "skipped", health });
    await noteHealth(app, c, health.health);
    return;
  }
  const shared = { cache: new Map<string, unknown>(), slots: new EvalSlots(MAX_CONFIGS), pack, tape, live, hideMessages: c.kind === "session" ? await answerMessageIds(app, c.turns.map((t) => t.runId)) : undefined };
  // The arms of a case start together: the same library, the same moment.
  const arms = await Promise.all(configs.map((cfg) => dbTurn(() => runConfig(app, ctx, evalId, c, cfg, shared, judge))));
  const points = scoringPoints(c);
  const usable = (a: Arm) => !a.error && !!a.answer.trim() && !a.check.leaks.length;
  const scores = await Promise.all(arms.map((a) => dbTurn(() => (usable(a) ? scoreArm(app, ctx, c, points, a, judge) : Promise.resolve({ points: [] as PointVerdict[], score: null, runId: null })))));
  await seqEach(arms, async (a, i) => {
    const frozenNote = a.frozenUsed.length && health.health === "stable" ? { health: "frozen" as const, notes: [...health.notes, "读到了冻结的副本"] } : health;
    await saveResult(app, evalId, c.id, a.cfg.key, {
      runId: a.runId,
      status: a.error ? "failed" : a.check.leaks.length ? "void" : !a.answer.trim() ? "failed" : "done",
      health: frozenNote,
      answer: a.answer,
      turns: a.turns.length, resolvedAt: a.resolvedAt, resolutionChecked: usable(a) && a.resolutionChecked,
      score: scores[i].score,
      points: scores[i].points,
      misses: a.misses,
      frozenUsed: a.frozenUsed,
      cost: { ...(a.cfg.pairing ? { usage: sumUsage(a.turns.flatMap(t => t.usage ? [t.usage] : [])) } : {}), ...(a.cfg.pairing?.mode === "scout" ? { pairing: a.turns.flatMap(t => t.pairing ? [t.pairing] : []) } : {}), ms: a.ms, peak: Math.max(a.peak, ...a.turns.flatMap(t => t.pairing ? [t.pairing.peak] : [])), calls: a.calls + a.turns.reduce((n, t) => n + (t.pairing?.calls ?? 0), 0), live: a.live.map(x => ({ ...x, args: truncate(JSON.stringify(x.args), 300) })), judgeRun: scores[i].runId, ...(a.check.problems.length ? { problems: a.check.problems.slice(0, 5) } : {}), ...(a.check.leaks.length ? { leaks: a.check.leaks.slice(0, 5) } : {}) },
      error: a.error ?? (a.check.leaks.length ? `引用了提问之后的材料：${a.check.leaks[0]}` : !a.answer.trim() ? "没有给出回答" : null),
    });
  });
  for (let i = 0; i < arms.length; i++)
    for (let k = i + 1; k < arms.length; k++) {
      if (!usable(arms[i]) || !usable(arms[k])) continue;
      const p = await compareArms(app, ctx, c, points, arms[i], arms[k], judge);
      await run(
        app.db,
        `insert into eval_pairs(id, eval_run_id, case_id, a, b, verdict, agree, reason, judge, at) values(?,?,?,?,?,?,?,?,?,?)
         on conflict(eval_run_id, case_id, a, b) do update set verdict = excluded.verdict, agree = excluded.agree, reason = excluded.reason, judge = excluded.judge, at = excluded.at`,
        newId("ep"), evalId, c.id, arms[i].cfg.key, arms[k].cfg.key, p.verdict, p.agree ? 1 : 0, p.reason, JSON.stringify({ runs: p.runs }), now(),
      );
    }
  await noteHealth(app, c, health.health);
}

/** One evaluation (run kind `eval`, registered by the module: ../module/data.ts). */
export async function runEval(ctx: RunContext) {
  const app = ctx.app;
  const evalId = String((ctx.run.input as { evalId?: string }).evalId ?? "");
  const row = await one<EvalRow>(app.db, "select * from eval_runs where id = ?", evalId);
  if (!row) throw new Error(`没有这次评测：${evalId}`);
  if (row.user_id !== await studyRunUser(app, ctx.run.id)) throw new HttpError(403, "评测任务和题集不属于同一用户");
  const judge = await evalJudge(app);
  if (!judge.profile) {
    await run(app.db, "update eval_runs set status = 'failed', summary = ?, finished_at = ? where id = ?", JSON.stringify({ error: judge.error }), now(), evalId);
    throw new Error(judge.error);
  }
  const configs = json<EvalConfig[]>(row.configs, []);
  const ids = json<string[]>(row.case_ids, []);
  const assistant = configs[0]?.ai;
  await run(app.db, "update eval_runs set status = 'running', task_run_id = ?, judge = ? where id = ?", ctx.run.id, JSON.stringify({ profile: judge.profile.id, model: judge.profile.model, sameFamily: !!assistant && sameFamily(app, judge.profile, { id: assistant.profile, model: assistant.model }) }), evalId);
  try {
    let n = 0;
    const live = new LiveCommandCache(ctx.signal);
    for (const id of ids) {
      n++;
      if (ctx.signal.aborted) throw new Error("评测已停止");
      // Picked up again after a restart: the cases already answered under every configuration stay.
      const have = (await one<{ n: number }>(app.db, "select count(*) n from eval_results where eval_run_id = ? and case_id = ?", evalId, id))!.n;
      if (have >= configs.length) continue;
      let c: EvalCase;
      try { c = await getCase(app, id, row.user_id); } catch { continue; }
      ctx.event("status", { text: `第 ${n}/${ids.length} 题：${c.title}` });
      await evalCase(app, ctx, evalId, c, configs, judge.profile, live);
    }
    const summary = await summarize(app, evalId, configs);
    await run(app.db, "update eval_runs set status = 'done', summary = ?, finished_at = ? where id = ?", JSON.stringify(summary), now(), evalId);
    return { evalId, summary: summaryLine(summary) };
  } catch (e) {
    await run(app.db, "update eval_runs set status = 'failed', summary = ?, finished_at = ? where id = ?", JSON.stringify({ ...await summarize(app, evalId, configs), error: (e as Error).message }), now(), evalId);
    throw e;
  }
}

export type StartInput = { set?: string; caseIds?: string[]; configs: Omit<EvalConfig, "key">[]; title?: string; userId: string };

/** Starts an evaluation: the cases (a set, or the ones named) × the configurations. One evaluation runs at a time. */
export async function startEval(app: App, input: StartInput) {
  const userId = privateStudyUser(input.userId);
  const judge = await evalJudge(app);
  if (!judge.profile) throw new HttpError(400, judge.error ?? EVAL_JUDGE_NOT_CHOSEN);
  const cases = input.caseIds?.length ? await seqMap(input.caseIds, (id) => getCase(app, id, userId)) : await resolveSet(app, input.set ?? "default", userId);
  if (!cases.length) throw new HttpError(400, "这个题集里没有题");
  if (cases.length > MAX_CASES) throw new HttpError(400, `一次评测最多 ${MAX_CASES} 题，这里有 ${cases.length} 题：用标签或筛选分几次跑`);
  const configs = await resolveConfigs(app, input.configs, userId);
  const id = newId("ev");
  const setSpec = input.caseIds?.length ? `${cases.length} 道选中的题` : input.set?.trim() || "default";
  const title = truncate(input.title?.trim() || `${configs.map((c) => c.label).join(" vs ")}`, 120);
  await run(app.db, "insert into eval_runs(id, user_id, title, set_spec, case_ids, configs, status, created_at) values(?,?,?,?,?,?,?,?)", id, userId, title, setSpec, JSON.stringify(cases.map((c) => c.id)), JSON.stringify(configs), "queued", now());
  const task = await createRun(app, { kind: "eval", spaceId: personalSpaceId(userId), userId, title: truncate(`评测：${title}`, 80), input: { evalId: id }, lane: "eval" });
  await run(app.db, "update eval_runs set task_run_id = ? where id = ?", task.id, id);
  return { id, runId: task.id, cases: cases.length, configs };
}

export { LIVE_TOOLS };
