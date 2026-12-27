import { seqFilter, seqMap, seqSome } from "../../core/seq.ts";
import { latestUsage } from "./evals/pairing.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";
import { exampleRun, replayEvidence, exampleReader, privateStudyUser, studyRunUser, type HistoryRow } from "./study-user.ts";
import { recordRunAI } from "../../kernel/agent/accounts/run-account.ts";
import { runAccess } from "../../kernel/agent/sandbox/own-sandbox.ts";
import { ownRun } from "../../kernel/agent/run/own-run.ts";
import { sandboxPlan, withSandboxPlan } from "../../kernel/agent/run/prepare.ts";
import { toolSections } from "../../kernel/agent/prompt/instruction-sections.ts";
import { backendCapabilities } from "../../kernel/agent/backends/capabilities.ts";
import { mkdtempSync } from "node:fs";
import { JUDGED_LABELS, OWNER_BY, REPLY_LABELS, replyOutcome, replyOutcomeText, reviseReply, type JudgedLabel } from "../chat/reply-outcomes.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { App } from "../../core/app.ts";
import { allProfiles, DEFAULT_REPLAY_PLAN, REPLAY_AXES, type AgentProfile, type ReplayAxis, type ReplaySignal } from "../../core/config.ts";
import { all, one, run, dbLater } from "../../core/db.ts";
import { relatedIds } from "../../core/spaces.ts";
import { scopeFor, personalSpaceId } from "../../core/users.ts";
import { HttpError, json, newId, now, truncate } from "../../core/util.ts";
import { CORRECTION, NOT_FOUND } from "../../context/memory/gaps.ts";
import { search } from "../../context/search/search.ts";
import { LEVELS, setAttention, type Level } from "../../context/sources/intake/attention.ts";
import { levelSql } from "../../context/sources/intake/level-sql.ts";
import { upsertItem } from "../../context/items/store.ts";
import { aliasTargets } from "../../context/sources/links/duplicates.ts";
import { backendAvailable } from "../../kernel/agent/backends/availability.ts";
import { runBackend } from "../../kernel/agent/run/dispatch.ts";
import { jsonIn } from "../../kernel/agent/backends/oneshot.ts";
import { cachedProbe, effortsFor } from "./probe.ts";
import { filterHits, type RunView } from "./replay-view.ts";
import { lessonIdsForTask, loadRole, resolveRunProfile } from "../../kernel/agent/run/runner.ts";
import { addRunEvent, createRun, type RunContext } from "../../kernel/agent/run/runs.ts";
import { findAgentSpec, listAgentSpecs, type AgentSpec } from "../../kernel/agent/prompt/specs.ts";
import { decideSkill, fittingSkills, skillCandidates, skillTried, type SkillCandidate } from "./replay-skills.ts";
import { replyOf } from "../../kernel/agent/types.ts";
import { REPLAY_TOOLS, type ArmCheck, checkArm, crossCheck, childRun, finishChild, removeLater, localTime, runArm } from "./replay/arms.ts";
import { AXIS_LABEL, VERDICT_LABEL, JUDGE_NOT_CHOSEN, judgeChoice, sameFamily, type RunRow, type Question, questionOf, p75, type AI } from "./replay/questions.ts";
import type { ReplayRow } from "./replay/views.ts";

export { REPLAY_TOOLS, type Cite, type ArmCheck, checkArm, crossCheck, childRun, finishChild, removeLater, armTask } from "./replay/arms.ts";
export { AXIS_LABEL, VERDICT_LABEL, JUDGE_NOT_CHOSEN, judgeChoice, sameFamily, type RunRow, type Question, questionOf } from "./replay/questions.ts";
export { type ReplayView, listReplays, replayStatus, replayModelEvidence, replayDigest, helpedCounts, replayDreamText, replayCoachText } from "./replay/views.ts";

/**
 * Nightly replay (docs/v2/loops/replay.md): a past question is answered again as of the time it was asked,
 * twice — a baseline re-run with the profile and settings unchanged, and a variant that changes one
 * axis (how information gets in: retrieval, source levels, memories, the Wiki; or the model). Both
 * arms are ordinary runs that only read (replay-view.ts decides what they see); deterministic checks
 * come first, then a blind judge (the built-in role replay-judge, on the AI the owner chose for it)
 * in both orders, agreeing or it is a tie. What a result says goes into replay_effects: memory
 * re-review, helped counts and wiki checks happen by themselves; source levels, rules and imports are
 * suggestions the owner adopts or ignores on the morning card. The host never switches models: the
 * A axis only adds evidence to list_ai_backends (`replay28d`).
 */

/** Times a night's replay waits for a running bulk digest before it gives up. */
const DEFER_TRIES = 6;
const DEFER_MINUTES = 20;
/** M2 (no memories at all) at most this often a week: it says little per run and costs a whole run. */
const M2_PER_WEEK = 2;
const TIMEOUT = /无活动|没有开始回答|没有任何进展|空闲超时|idle|timed? ?out|超时|no response|无响应/i;
export const SIGNAL_LABEL: Record<ReplaySignal | "manual", string> = {
  negative: "负面表情",
  correction: "本人纠正",
  notFound: "回答说没找到",
  timeout: "超时失败",
  slow: "慢",
  normal: "正常完成",
  positive: "正面表情（对照）",
  manual: "手动",
};
/** Which question matters more when there are more than `replay.max`. */
const SIGNAL_RANK: Record<ReplaySignal, number> = { negative: 0, correction: 1, notFound: 2, timeout: 3, positive: 4, slow: 5, normal: 6 };

/** The strongest signal a run shows, or null when there is nothing to replay (a failure that is a bug). */
export async function signalOf(app: App, q: Question, slowAfter: number | null): Promise<ReplaySignal | null> {
  const pol = (await all<{ polarity: string }>(app.db, "select polarity from feedback where run_id = ? and removed_at is null and on_bot = 1 and actor_kind != 'bot'", q.run.id)).map((x) => x.polarity);
  if (pol.includes("negative")) return "negative";
  // What was said after the answer, read by a model (reply-outcomes.ts), catches corrections the fixed phrases miss.
  if ((await replyOutcome(app, q.run.id))?.label === "corrected") return "correction";
  if (q.reaction.said && CORRECTION.test(q.reaction.said)) return "correction";
  if (q.run.status === "failed") return TIMEOUT.test(q.run.error ?? "") ? "timeout" : null;
  if (!q.answer.trim()) return null;
  if (NOT_FOUND.test(q.answer.slice(0, 600))) return "notFound";
  if (pol.includes("positive")) return "positive";
  const ms = q.run.started_at && q.run.finished_at ? Date.parse(q.run.finished_at) - Date.parse(q.run.started_at) : 0;
  if (slowAfter && ms > slowAfter) return "slow";
  return "normal";
}

// ------------------------------------------------------------------ what the original run touched

async function canonicalSources(app: App, ids: Iterable<string>) {
  const unique = [...new Set(ids)];
  if (!unique.length) return [];
  const aliases = await aliasTargets(app, unique);
  return [...new Set(unique.map(id => aliases.get(id) ?? id))];
}

export type Touched = { memories: string[]; sources: string[]; pages: string[] };
const toolName = (title: string) => title.replace(/^mcp__\w+?__/, "").replace(/^omem[._ ·:]+/i, "").split(/[\s(:：]/)[0];

/**
 * What a run touched, from what it left: memories recall and passive recall gave it (memory_recalls),
 * the memories, sources and pages its tool calls named (run_events tool events: name and arguments),
 * and the mem:/src: references of its answer. Axes that need one of these are not chosen without it.
 */
export async function touchedBy(app: App, runId: string, answer: string): Promise<Touched> {
  const memories = new Set((await all<{ memory_id: string }>(app.db, "select distinct memory_id from memory_recalls where run_id = ?", runId)).map((r) => r.memory_id));
  const sources = new Set<string>();
  const pages = new Set<string>();
  for (const e of await all<{ data: string }>(app.db, "select data from run_events where run_id = ? and type in ('tool', 'tool-write')", runId)) {
    const d = json<{ title?: string; name?: string; input?: Record<string, unknown>; args?: Record<string, unknown> }>(e.data, {});
    let name = d.name ?? toolName(d.title ?? "");
    let args = (d.input ?? d.args ?? {}) as Record<string, unknown>;
    if (name === "omem_call" && typeof args.tool === "string") [name, args] = [args.tool, (args.args ?? {}) as Record<string, unknown>];
    const src = typeof args.source === "string" ? args.source : null;
    if (name === "read_source" && src) {
      if (src.startsWith("mem:")) memories.add(src.slice(4));
      else if (!src.startsWith("msg:")) sources.add(src.replace(/^src:/, "").replace(/#.*$/, ""));
    }
    if (name === "read_page" && typeof args.page === "string") pages.add(args.space ? `${args.space}/${args.page}` : args.page);
  }
  for (const m of answer.matchAll(/mem:(m[0-9a-z]{8,})/g)) memories.add(m[1]);
  for (const m of answer.matchAll(/src:([\w-]+)/g)) sources.add(m[1]);
  const canonical = await canonicalSources(app, sources);
  const known = new Set(canonical.length ? (await all<{ id: string }>(app.db, "select id from sources where id in (select value from json_each(?))", JSON.stringify(canonical))).map((r) => r.id) : []);
  return { memories: [...memories], sources: canonical.filter((s) => known.has(s)), pages: [...pages] };
}

// ------------------------------------------------------------------ precheck and axis

/** Where the question's words land, as of its time (no model): the run's spaces, ignored sources, other spaces, pages. */
export type Precheck = { own: number; ignored: number; other: number; pages: number; skill?: SkillCandidate & { score: number } };

export async function precheck(app: App, q: Question, candidates?: SkillCandidate[]): Promise<Precheck> {
  const base = new Set([q.spaceId, ...await relatedIds(app, q.spaceId)]);
  const view: RunView = { asOf: q.asOf, sourceLevels: [...LEVELS] };
  const { userId } = await hostAccount(app);
  const hits = await filterHits(app, view, await search(app, q.question.slice(0, 500), { userId, spaces: await scopeFor(app, userId, null) ?? undefined, includeIgnored: true, routes: { uses: false, findings: false }, limit: 30 }).catch(() => []));
  const skill = (await fittingSkills(app, q, candidates))[0];
  const out: Precheck = { own: 0, ignored: 0, other: 0, pages: 0, ...(skill ? { skill } : {}) };
  for (const h of hits) {
    if (h.type === "page") {
      if (base.has(h.spaceId)) out.pages++;
      continue;
    }
    if (!base.has(h.spaceId)) out.other++;
    else if (h.attention === "ignore") out.ignored++;
    else out.own++;
  }
  return out;
}

/** The research profiles (frontmatter `traits: [research]`): the host goes by the trait, never by a name. */
export function researchProfiles(app: App): AgentSpec[] {
  return listAgentSpecs(app).filter((s) => s.traits?.includes("research"));
}

/** A source's effective level (its own or its folder's). */
const levelOf = async (app: App, id: string) => (await one<{ level: string | null }>(app.db, `select ${levelSql("s")} level from sources s where s.id = ?`, id))?.level ?? "normal";
const EFFORTS = ["minimal", "low", "medium", "high", "xhigh"];

/** One step down (-1) or up (+1) from `base`: the owner's ladder (replay.models) when it lists it, else the effort level on the same model. */
export async function modelStep(app: App, base: AI, dir: -1 | 1): Promise<AI | null> {
  const ladder = app.config.replay.models;
  const fit = (l: AI) => l.profile === base.profile && (!l.model || l.model === base.model) && (!l.effort || l.effort === base.effort);
  const i = ladder.reduce((best, l, k) => (fit(l) && (best < 0 || (l.model ? 1 : 0) + (l.effort ? 1 : 0) > (ladder[best].model ? 1 : 0) + (ladder[best].effort ? 1 : 0)) ? k : best), -1);
  if (i >= 0) {
    const next = ladder[i + dir];
    return next ? { profile: next.profile, model: next.model, effort: next.effort } : null;
  }
  if (!base.effort) return null;
  const offered = effortsFor(await cachedProbe(app, base.profile), base.model);
  const levels = offered.length ? offered : EFFORTS;
  const k = levels.indexOf(base.effort);
  const next = k >= 0 ? levels[k + dir] : undefined;
  return next ? { ...base, effort: next } : null;
}

/** The AI the original run used (what the baseline re-runs on). */
export async function baseAI(app: App, q: Question): Promise<AI> {
  const { userId } = await hostAccount(app);
  const ai = json<AI | null>(q.run.ai, null);
  if (ai?.profile && await seqSome(allProfiles(app.config), async (p) => p.id === ai.profile && await backendAvailable(p, app.home, app, userId))) return ai;
  const spec = q.spec ? findAgentSpec(app, q.spec) : null;
  const p = await resolveRunProfile(app, { userId, actor: spec ? { spec } : { role: "assistant" } });
  return { profile: p.id, model: p.model, effort: p.effort };
}

export type AxisContext = { q: Question; signal: ReplaySignal; touched: Touched; pre: Precheck; tried: Set<string> };

/** Whether an axis can say anything about this question. */
export async function axisApplies(app: App, axis: ReplayAxis, c: AxisContext): Promise<boolean> {
  const { pre, touched, signal } = c;
  const notFound = signal === "notFound";
  switch (axis) {
    case "I1": return true; // 候选要到基线渲染时才知道。
    case "K1": return !!pre.skill;
    case "R1": return !notFound || pre.own > 0;
    case "R2": return pre.other > 0 && (!notFound || (pre.own === 0 && pre.ignored === 0));
    case "R3": return researchProfiles(app).length > 0 && (!notFound || pre.own + pre.ignored + pre.other === 0);
    case "S1": return seqSome(touched.sources, async (s) => ["normal", "ignore"].includes(await levelOf(app, s)));
    case "S2": return pre.ignored > 0 && (!notFound || pre.own === 0);
    case "M1": return touched.memories.length > 0;
    case "M2": return !!await one(app.db, "select 1 from memories where status = 'active' limit 1") && ((await one<{ n: number }>(app.db, "select count(*) n from replays where axis = 'M2' and at > ?", new Date(Date.now() - 7 * 86400_000).toISOString()))?.n ?? 0) < M2_PER_WEEK;
    case "M3": return !!await one(app.db, "select 1 from memories m where m.status = 'active' and m.kind = 'experience' and m.run_id in (select id from runs where kind in ('digest', 'triage')) limit 1");
    case "W1": return touched.pages.length > 0;
    case "W2": return pre.pages > 0 && !touched.pages.length;
    case "A1": return !!await modelStep(app, await baseAI(app, c.q), -1);
    case "A2": return !!await modelStep(app, await baseAI(app, c.q), 1);
  }
}

/** The plan's first axis for the signal that applies and was not tried on this question; `random` picks any. */
export async function chooseAxis(app: App, c: AxisContext): Promise<ReplayAxis | null> {
  const plan = app.config.replay.plan[c.signal] ?? DEFAULT_REPLAY_PLAN[c.signal];
  for (const a of plan) {
    if (a === "random") {
      const open = await seqFilter(REPLAY_AXES, async (x) => x !== "I1" && (x === "K1" || !c.tried.has(x)) && await axisApplies(app, x, c)) as ("R1" | "R2" | "R3" | "S1" | "S2" | "M1" | "M2" | "M3" | "W1" | "W2" | "A1" | "A2" | "K1" | "I1")[];
      if (open.length) return open[Math.floor(Math.random() * open.length)];
      continue;
    }
    if ((a === "I1" || a === "K1" || !c.tried.has(a)) && await axisApplies(app, a, c)) return a;
  }
  return null;
}

// 同题没试过的优先，其次轮到全库最久没试的。
async function nextInjection(app: App, runId: string, rendered: Set<string>) {
  const tried = new Set<string>();
  const recent = new Map<string, string>();
  for (const row of await all<{ base_run_id: string; variant: string; at: string }>(app.db,
    "select base_run_id, variant, at from replays where axis = 'I1' and verdict in ('win','tie','loss') order by at")) {
    const { injection } = JSON.parse(row.variant);
    if (row.base_run_id === runId) tried.add(injection);
    recent.set(injection, row.at);
  }
  return [...rendered].sort((a, b) => Number(tried.has(a)) - Number(tried.has(b)) ||
    (recent.get(a) ?? "").localeCompare(recent.get(b) ?? ""))[0];
}

const triedOn = async (app: App, runId: string) => new Set((await all<{ axis: string }>(app.db, "select axis from replays where base_run_id = ? and status != 'failed'", runId)).map((r) => r.axis));

export type Pick = { runId: string; signal: ReplaySignal; axis: ReplayAxis; question: string; candidateId?: string };

/**
 * Tonight's questions (at most replay.max): asks and profile runs of the last `replay.days`, by the
 * strength of their signal (negative emoji, the owner correcting, "not found", timeouts, one positive
 * as a control, slow, normal), each with the plan's first applicable axis. With two or more a night,
 * one is kept for a model step down when any run allows it: that is where routing evidence comes from.
 */
export async function selectQuestions(app: App, opts: { max?: number; now?: Date; skillTurn?: boolean } = {}): Promise<Pick[]> {
  const max = opts.max ?? app.config.replay.max;
  const since = new Date((opts.now ?? new Date()).getTime() - app.config.replay.days * 86400_000).toISOString();
  const userId = (await hostAccount(app)).userId;
  const rows = await all<HistoryRow>(
    app.db,
    `select id, kind, user_id, beneficiary_id, space_id, status, input, output, ai, error, created_at, started_at, finished_at from runs
      where kind in ('ask', 'agent') and status in ('done', 'failed') and quiet = 0 and created_at > ? and coalesce(user_id, 'owner') = 'owner'
      order by created_at desc limit 300`,
    since,
  );
  const candidates = await skillCandidates(app);
  const slow = new Map<string, number | null>();
  const ranked: (AxisContext & { rank: number })[] = [];
  const readable = await exampleReader(app, userId);
  for (const r of rows) {
    if (!await readable(r)) continue;
    const q = await questionOf(app, r, userId);
    if (!q || (q.spec && !findAgentSpec(app, q.spec))) continue;
    if (!slow.has(r.kind)) slow.set(r.kind, await p75(app, r.kind));
    const signal = await signalOf(app, q, slow.get(r.kind) ?? null);
    if (!signal) continue;
    ranked.push({ q, signal, touched: await touchedBy(app, r.id, q.answer), pre: { own: 0, ignored: 0, other: 0, pages: 0 }, tried: await triedOn(app, r.id), rank: SIGNAL_RANK[signal] });
  }
  ranked.sort((a, b) => a.rank - b.rank || b.q.asOf.localeCompare(a.q.asOf));
  const picks: Pick[] = [];
  let positives = 0;
  const take = async (c: AxisContext) => {
    const pre = await precheck(app, c.q, candidates);
    c.pre = c.signal === "notFound" || c.signal === "positive" ? pre : { own: 0, ignored: 0, other: 0, pages: pre.pages, skill: pre.skill };
    const axis = await chooseAxis(app, c);
    return axis ? { runId: c.q.run.id, signal: c.signal, axis, question: truncate(c.q.question.replace(/\s+/g, " "), 200), ...(axis === "K1" ? { candidateId: c.pre.skill!.id } : {}) } : null;
  };
  for (const c of ranked) {
    if (picks.length >= max) break;
    if (c.signal === "positive" && positives >= 1) continue;
    const p = await take(c);
    if (!p) continue;
    if (p.signal === "positive") positives++;
    picks.push(p);
  }
  if (max >= 2 && picks.length && !picks.some((p) => p.axis === "A1")) {
    for (const c of ranked.filter((x) => (x.signal === "normal" || x.signal === "slow") && !picks.some((p) => p.runId === x.q.run.id))) {
      if (c.tried.has("A1") || !await axisApplies(app, "A1", c)) continue;
      const p = { runId: c.q.run.id, signal: c.signal, axis: "A1" as const, question: truncate(c.q.question.replace(/\s+/g, " "), 200) };
      if (picks.length >= max) {
        const slot = picks.findLastIndex((x) => x.signal !== "negative" && x.signal !== "correction");
        if (slot < 0) break;
        picks[slot] = p;
      }
      else picks.push(p);
      break;
    }
  }
  if (opts.skillTurn && picks.length && !picks.some((p) => p.axis === "K1")) {
    const untried = await seqFilter(candidates, async (s) => !await skillTried(app, s.id));
    let best: { c: AxisContext; skill: SkillCandidate & { score: number } } | undefined;
    // The strongest-signal questions are enough to find one that fits: not every question of the last days.
    for (const c of ranked.slice(0, 60)) {
      if (picks.some((p) => p.runId === c.q.run.id && (p.signal === "negative" || p.signal === "correction"))) continue;
      const skill = (await fittingSkills(app, c.q, untried))[0];
      if (skill && (!best || skill.score > best.skill.score)) best = { c, skill };
    }
    const slot = picks.reduce((i, p, k) => p.signal !== "negative" && p.signal !== "correction" && (i < 0 || SIGNAL_RANK[p.signal] >= SIGNAL_RANK[picks[i].signal]) ? k : i, -1);
    if (best && slot >= 0) {
      const { c, skill } = best;
      const existing = picks.findIndex((p) => p.runId === c.q.run.id);
      const target = existing >= 0 ? existing : slot;
      if (picks[target].signal !== "negative" && picks[target].signal !== "correction")
        picks[target] = { runId: c.q.run.id, signal: c.signal, axis: "K1", question: truncate(c.q.question.replace(/\s+/g, " "), 200), candidateId: skill.id };
    }
  }
  return picks;
}

// ------------------------------------------------------------------ judge

type Verdict = { better: "甲" | "乙" | "平"; reason: string; taskType: string | null; original?: JudgedLabel };

async function judgePrompt(app: App, q: Question, first: { answer: string; check: ArmCheck }, second: { answer: string; check: ArmCheck }) {
  const cites = (c: ArmCheck) => c.cites.length ? c.cites.map((x) => `- ${x.ref}：${x.ok ? (x.text ?? "").replace(/\n/g, " ⏎ ") : `（${x.problem}）`}`).join("\n") : "（没有引用）";
  const reaction = [q.reaction.said ? `本人随后说：${truncate(q.reaction.said, 600)}` : "", q.reaction.emoji.length ? `本人加的表情：${q.reaction.emoji.join("、")}（OK、DONE、+1 这类只表示收到）` : ""].filter(Boolean).join("\n");
  const outcome = await replyOutcome(app, q.run.id);
  return [
    `# 问题（${localTime(app, q.asOf)}）\n\n${q.question}`,
    q.context ? `# 提问前的会话\n\n${truncate(q.context, 4000)}` : "",
    `# 本人事后的反应（针对当时的原答案）\n\n${reaction || "（没有）"}`,
    outcome?.first ? `# 原答案发出后的结果标注\n\n${replyOutcomeText(outcome)}\n\n可选的标注：${JUDGED_LABELS.map((l) => `${l}（${REPLY_LABELS[l]}）`).join("、")}` : "",
    `# 甲的回答\n\n${truncate(first.answer, 8000)}\n\n甲引用的原文：\n${cites(first.check)}`,
    `# 乙的回答\n\n${truncate(second.answer, 8000)}\n\n乙引用的原文：\n${cites(second.check)}`,
    `# 题型清单\n\n${app.config.replay.taskTypes.join("、")}`,
  ].filter(Boolean).join("\n\n");
}

/**
 * One call of a judging role (replay-judge, eval-judge): no tools, read-only, in a directory of its
 * own, as a child run when a parent is provided. Returns what it said.
 */
export async function judgeCall(app: App, parent: ({ run: { id: string } } | { userId: string }) & { signal: AbortSignal }, o: { kind: "replay-judge" | "eval-judge"; role: "replay-judge" | "eval-judge"; title: string; spaceId: string; input: Record<string, unknown>; profile: AgentProfile; prompt: string; output?: (text: string) => Record<string, unknown> }): Promise<{ text: string | null; runId: string; ms: number }> {
  const id = await childRun(app, "run" in parent ? parent.run.id : parent, o.kind, o.title, o.spaceId, o.input);
  const profile = o.profile;
  await recordRunAI(app, id, profile, true);
  const cwd = mkdtempSync(join(tmpdir(), "omem-judge-"));
  const started = Date.now();
  try {
    const isolation = await ownRun(app, profile, cwd, true, id, { kind: o.kind });
    const capabilities = await backendCapabilities(profile);
    const record = withSandboxPlan({ sandboxPlan: sandboxPlan(o.kind, profile, capabilities.where, isolation, true) },
      e => addRunEvent(app, id, e.type, e));
    if (isolation.note) await record({ type: "status", text: isolation.note });
    const scene = ["background", o.kind];
    const system = toolSections(loadRole(o.role, app).body, new Set(), capabilities.localTools, scene);
    const access = runAccess(app.config.agents.fullAccess, { owner: true, box: isolation.box, allowWrites: false });
    const res = await runBackend(app, profile, { cwd, ownSandbox: isolation.box, ...access, scene, system, prompt: o.prompt, allowWrites: false, modes: ["read-only"], signal: parent.signal }, (e) => dbLater(() => record(e)));
    const text = replyOf(res).trim();
    await finishChild(app, id, null, { answer: text, ...o.output?.(text) });
    return { text, runId: id, ms: Date.now() - started };
  } catch (e) {
    await finishChild(app, id, (e as Error).message, {});
    if (parent.signal.aborted) throw e;
    return { text: null, runId: id, ms: Date.now() - started };
  } finally {
    removeLater(cwd);
  }
}

async function judgeOnce(app: App, parent: RunContext, q: Question, profile: AgentProfile, order: string, prompt: string): Promise<{ verdict: Verdict | null; runId: string; ms: number }> {
  const read = (text: string): Verdict | null => {
    const v = jsonIn<{ better?: string; reason?: string; taskType?: string; original?: string }>(text);
    const better = v?.better === "甲" || v?.better === "乙" || v?.better === "平" ? (v.better as Verdict["better"]) : null;
    return better ? { better, reason: truncate(String(v?.reason ?? ""), 300), taskType: app.config.replay.taskTypes.includes(String(v?.taskType)) ? String(v!.taskType) : null, ...((JUDGED_LABELS as readonly string[]).includes(String(v?.original)) ? { original: v!.original as JudgedLabel } : {}) } : null;
  };
  const r = await judgeCall(app, parent, { kind: "replay-judge", role: "replay-judge", title: `复盘评判（${order}）：${q.question.replace(/\s+/g, " ")}`, spaceId: q.spaceId, input: { baseRunId: q.run.id, order }, profile, prompt, output: (text) => ({ verdict: read(text) }) });
  return { verdict: r.text === null ? null : read(r.text), runId: r.runId, ms: r.ms };
}

/** Both orders agree → that arm wins; otherwise a tie. From the variant's side: win / loss / tie. */
export function combine(ab: Verdict | null, ba: Verdict | null): { verdict: "win" | "loss" | "tie"; agree: boolean } {
  // Order 1: 甲 = baseline, 乙 = variant. Order 2: 甲 = variant, 乙 = baseline.
  const one_ = ab ? (ab.better === "乙" ? "variant" : ab.better === "甲" ? "baseline" : "tie") : null;
  const two = ba ? (ba.better === "甲" ? "variant" : ba.better === "乙" ? "baseline" : "tie") : null;
  if (!one_ || !two || one_ !== two) return { verdict: "tie", agree: !!one_ && one_ === two };
  return { verdict: one_ === "variant" ? "win" : one_ === "baseline" ? "loss" : "tie", agree: true };
}

// ------------------------------------------------------------------ effects

async function addEffect(app: App, replayId: string, e: { targetKind: string; targetId: string | null; effect: string; note: string; status: "pending" | "applied" | "info" }) {
  const id = newId("re");
  await run(app.db, "insert into replay_effects(id, replay_id, target_kind, target_id, effect, note, status, at, resolved_at) values(?,?,?,?,?,?,?,?,?)", id, replayId, e.targetKind, e.targetId, e.effect, e.note, e.status, now(), e.status === "applied" ? now() : null);
  return id;
}

/**
 * What a decided replay changes (docs/v2/loops/replay.md §五). By themselves: memories that misled go back
 * to review, memories that helped are counted, pages that misled get a wiki check, related spaces
 * become candidates for the dreamer. Source levels, rules and imports wait for the owner.
 */
export async function applyEffects(app: App, replayId: string) {
  const r = await one<ReplayRow>(app.db, "select * from replays where id = ?", replayId);
  if (!r || !["win", "loss"].includes(r.verdict ?? "")) return [];
  const userId = (await hostAccount(app)).userId, { base: original } = await replayEvidence(app, r, userId);
  const variant = json<{ exclude?: string[]; spec?: string; question?: string; injection?: string; candidateId?: string }>(r.variant, {});
  const checks = json<{ baseline?: ArmCheck; variant?: ArmCheck }>(r.checks, {});
  const touched = json<Touched>(r.touched, { memories: [], sources: [], pages: [] });
  const win = r.verdict === "win";
  const out: string[] = [];
  const cited = (c?: ArmCheck) => canonicalSources(app, (c?.cites ?? []).flatMap(x => {
    const id = x.ok && /^src:([\w-]+)/.exec(x.ref);
    return id ? [id[1]] : [];
  }));
  if (r.axis === "I1") {
    out.push(await addEffect(app, r.id, { targetKind: "injection", targetId: variant.injection!, effect: win ? "hurt" : "helped", note: win ? "关掉后答得更好" : "关掉后答得更差", status: "applied" }));
  } else if (r.axis === "K1" && variant.candidateId) {
    if (await one(app.db, "select 1 from replay_effects where replay_id = ? and target_kind = 'skill'", r.id)) return [];
    const id = variant.candidateId;
    out.push(await addEffect(app, r.id, { targetKind: "skill", targetId: id, effect: win ? "helped" : "hurt", note: win ? "加上技能后答得更好" : "加上技能后答得更差", status: "applied" }));
    await decideSkill(app, id, r.id, async () => { out.push(await addEffect(app, r.id, { targetKind: "skill", targetId: id, effect: "adopt", note: "复盘后自动启用", status: "applied" })); });
  } else if (r.axis === "M1") {
    for (const id of variant.exclude ?? []) {
      const m = await one<{ created_by: string; status: string }>(app.db, "select created_by, status from memories where id = ?", id);
      if (!m) continue;
      if (win) {
        if (m.created_by === "agent" && m.status === "active") {
          await run(app.db, "update memories set reviewed_at = null, review_note = ? where id = ?", `复盘 ${r.id}：去掉后答对（${truncate(variant.question ?? "", 60)}）`, id);
          out.push(await addEffect(app, r.id, { targetKind: "memory", targetId: id, effect: "rereview", note: "去掉后答对，重新排进复核", status: "applied" }));
        } else out.push(await addEffect(app, r.id, { targetKind: "memory", targetId: id, effect: "rereview", note: m.created_by === "user" ? "本人写的记忆，去掉后答对：请本人看一眼" : "去掉后答对（已不是有效记忆）", status: "info" }));
      } else out.push(await addEffect(app, r.id, { targetKind: "memory", targetId: id, effect: "helped", note: "去掉后答得更差", status: "applied" }));
    }
  } else if (r.axis === "M3" && win) out.push(await addEffect(app, r.id, { targetKind: "dream", targetId: null, effect: "digest-noise", note: "去掉存量整理写的经验后答得更好", status: "info" }));
  else if (r.axis === "S1" && win) {
    const kept = new Set(await cited(checks.variant));
    for (const id of await seqFilter(await cited(checks.baseline), async (s) => !kept.has(s) && ["normal", "ignore"].includes(await levelOf(app, s))))
      out.push(await addEffect(app, r.id, { targetKind: "source", targetId: id, effect: "level", note: "只看重点和仅检索的材料时答得更好：建议把它降为“仅检索”", status: "pending" }));
  } else if (r.axis === "S2" && win) {
    for (const id of await seqFilter(await cited(checks.variant), async (s) => await levelOf(app, s) === "ignore")) {
      const by = (await one<{ attention_by: string | null }>(app.db, "select attention_by from sources where id = ?", id))?.attention_by;
      out.push(await addEffect(app, r.id, { targetKind: "source", targetId: id, effect: "rule", note: `答案在被忽略的材料里${by === "rule" ? "（是整理规则定的级，建议同时改那条规则）" : ""}：建议改回“一般关注”`, status: "pending" }));
    }
  } else if (r.axis === "R2" && win) {
    const base = original.space_id ?? personalSpaceId(userId);
    const home = new Set([base, ...await relatedIds(app, base)]);
    const others = new Set((await seqMap(await cited(checks.variant), async (s) => (await one<{ space_id: string }>(app.db, "select space_id from sources where id = ?", s))?.space_id)).filter((s): s is string => !!s && !home.has(s)));
    for (const s of others) out.push(await addEffect(app, r.id, { targetKind: "space", targetId: [base, s].sort().join("|"), effect: "relate", note: `加上空间 ${s} 后答得更好：列为关联候选，交给做梦`, status: "applied" }));
  } else if (r.axis === "R1" && win) out.push(await addEffect(app, r.id, { targetKind: "profile", targetId: variant.spec ?? "assistant", effect: "prompt", note: "先列说法、scan 穷举后答得更好：同题型反复出现时由复盘（coach）提提示词建议", status: "info" }));
  else if (r.axis === "R3" && win) out.push(await addEffect(app, r.id, { targetKind: "item", targetId: null, effect: "import", note: `本库缺材料：研究档案查到了答案，建议建事项把材料导入（${truncate(variant.question ?? "", 60)}）`, status: "pending" }));
  else if (r.axis === "W1" && win) {
    const bySpace = new Map<string, string[]>();
    for (const p of touched.pages) {
      const [sp, ...rest] = p.includes("/") ? p.split("/") : ["", p];
      const space = sp && await one(app.db, "select 1 from spaces where id = ?", sp) ? sp : original.space_id ?? personalSpaceId(userId);
      const slug = sp && space === sp ? rest.join("/") : p;
      bySpace.set(space, [...(bySpace.get(space) ?? []), slug]);
    }
    for (const [space, pages] of bySpace) {
      const lint = await createRun(app, { kind: "wiki-lint", spaceId: space, userId, title: `检查页面（复盘发现可能过时）`, input: { recheck: pages.map((page) => ({ page, note: `夜间复盘 ${r.id}：不看这页时答得更好，内容可能过时` })) } });
      for (const p of pages) out.push(await addEffect(app, r.id, { targetKind: "page", targetId: `${space}/${p}`, effect: "lint", note: `不看这页时答得更好：已排一次页面检查（${lint.id}）`, status: "applied" }));
    }
  }
  return out;
}

/** The owner adopts or ignores a suggestion (card button or the Agent page). */
export async function resolveEffect(app: App, id: string, action: "adopt" | "ignore", actor: string) {
  if (!moduleEnabled("improve")) throw new HttpError(404, "模块 improve 已关闭，不能处理复盘建议");
  const userId = privateStudyUser(actor);
  const e = await one<{ id: string; replay_id: string; target_kind: string; target_id: string | null; effect: string; note: string; status: string }>(app.db, "select * from replay_effects where id = ?", id);
  if (!e) throw new HttpError(404, `没有这条复盘建议：${id}`);
  if (e.status !== "pending") return { status: e.status, message: "已经处理过了" };
  let message = "已忽略";
  if (action === "adopt") {
    const r = await one<ReplayRow>(app.db, "select * from replays where id = ?", e.replay_id);
    if (!r) throw new HttpError(404, "原复盘记录已不存在");
    const { arm } = await replayEvidence(app, r, userId);
    if (e.effect === "level" && e.target_id) {
      await setAttention(app, [e.target_id], "reference" as Level, "owner");
      message = `已把 ${e.target_id} 设为“仅检索”`;
    } else if (e.effect === "rule" && e.target_id) {
      await setAttention(app, [e.target_id], "normal" as Level, "owner");
      message = `已把 ${e.target_id} 改回“一般关注”`;
    } else if (e.effect === "import") {
      const v = json<{ question?: string }>(r.variant, {});
      const answer = String(json<{ answer?: string }>(arm?.output, {}).answer ?? "");
      const item = await upsertItem(app, undefined, { spaceId: personalSpaceId(userId), kind: "todo", title: truncate(`导入材料：${v.question ?? "复盘发现的缺口"}`, 80), detail: `夜间复盘 ${e.replay_id}：本库没有回答这个问题需要的材料，研究档案在外面查到了。\n\n${truncate(answer, 1500)}`, userId }, "user");
      await run(app.db, "update replay_effects set target_id = ? where id = ?", item.id, id);
      message = `已建事项 ${item.id}：导入这份材料`;
    } else message = "已采纳";
  }
  await run(app.db, "update replay_effects set status = ?, resolved_at = ? where id = ?", action === "adopt" ? "adopted" : "ignored", now(), id);
  return { status: action === "adopt" ? "adopted" : "ignored", message };
}

// ------------------------------------------------------------------ one replay

/** Is the bulk digest busy? Replays wait for it (they share the models and the tool server). */
const digestBusy = async (app: App) => !!await one(app.db, "select 1 from runs where kind in ('digest', 'triage') and status in ('queued', 'running') limit 1");

/** One replay (run kind `replay`, registered by the module: module/data.ts). */
export async function runReplay(ctx: RunContext) {
  const app = ctx.app;
  const input = ctx.run.input as { baseRunId: string; signal: ReplaySignal | "manual"; axis?: ReplayAxis; candidateId?: string; tries?: number };
  const userId = await studyRunUser(app, ctx.run.id), base = await exampleRun(app, input.baseRunId, userId);
  if (await digestBusy(app)) {
    const tries = (input.tries ?? 0) + 1;
    if (tries > DEFER_TRIES) throw new Error(`存量整理一直在跑，等了 ${DEFER_TRIES} 次（每次 ${DEFER_MINUTES} 分钟）后放弃，今晚不复盘`);
    await createRun(app, { kind: "replay", userId, spaceId: ctx.run.spaceId, title: ctx.run.title, input: { ...input, tries }, lane: "replay", notBefore: new Date(Date.now() + DEFER_MINUTES * 60_000).toISOString() });
    return { quiet: true, deferred: true, summary: `存量整理在跑，${DEFER_MINUTES} 分钟后再试` };
  }
  const judge = await judgeChoice(app);
  if (!judge.chosen || judge.error || !judge.profile) {
    await noteLast(app, { skipped: judge.error ?? JUDGE_NOT_CHOSEN });
    return { quiet: true, skipped: judge.error ?? JUDGE_NOT_CHOSEN };
  }
  // A replay cut off by a restart left its row behind.
  await run(app.db, "update replays set status = 'failed', verdict = coalesce(verdict, 'failed'), finished_at = ? where task_run_id = ? and status = 'running'", now(), ctx.run.id);
  const q = await questionOf(app, base, userId);
  if (!q) throw new Error(`运行 ${input.baseRunId} 不是可以复盘的问答或档案运行`);
  const spec = q.spec ? findAgentSpec(app, q.spec) : null;
  if (q.spec && !spec) throw new Error(`档案 ${q.spec} 已不存在`);
  const touched = await touchedBy(app, q.run.id, q.answer);
  const signal = input.signal === "manual" ? (await signalOf(app, q, null) ?? "normal") : input.signal;
  const tried = await triedOn(app, q.run.id);
  const pre = await precheck(app, q);
  const axis = input.axis ?? await chooseAxis(app, { q, signal, touched, pre, tried });
  const skill = axis === "K1" ? (input.candidateId ? (await fittingSkills(app, q)).find((s) => s.id === input.candidateId) : pre.skill) : undefined;
  if (axis === "K1" && !skill) return { quiet: true, summary: "没有适合这题且尚未试过的候选技能" };
  if (!axis) return { quiet: true, summary: "这个问题没有能换的轴（都试过了，或缺少需要的信息）" };
  const ai = await baseAI(app, q);
  const cache = new Map<string, unknown>();
  const baseView: RunView = { asOf: q.asOf, cache };
  // The lessons the baseline gets count as touched: they are how memories reach most answers.
  const lessons = await lessonIdsForTask(app, { role: "assistant", spec: spec ?? undefined, spaceId: q.spaceId, userId, task: q.question, replay: { view: baseView, tools: REPLAY_TOOLS } }).catch(() => [] as string[]);
  const excluded = [...new Set([...touched.memories, ...lessons])];
  const research = axis === "R3" ? researchProfiles(app)[0] : null;
  const variantAI = axis === "A1" ? await modelStep(app, ai, -1) : axis === "A2" ? await modelStep(app, ai, 1) : research ? await (async () => { const p = await resolveRunProfile(app, { userId: userId, actor: { spec: research } }); return { profile: p.id, model: p.model, effort: p.effort }; })() : ai;
  if (!variantAI) throw new Error(`${axis} 没有可换的模型`);
  const view: RunView = {
    asOf: q.asOf,
    cache,
    ...(axis === "S1" ? { sourceLevels: ["focus", "reference"] as Level[] } : axis === "S2" ? { sourceLevels: [...LEVELS] } : {}),
    ...(axis === "M1" ? { memoryFilter: { exclude: excluded } } : axis === "M2" ? { memoryFilter: { all: true } } : axis === "M3" ? { memoryFilter: { digest: true } } : {}),
    ...(axis === "W1" ? { noPages: true } : {}),
  };
  const replayId = newId("rp");
  let axisTitle = `${AXIS_LABEL[axis]}${skill ? `「${skill.name}」` : ""}`;
  const variant = { ...(skill ? { candidateId: skill.id, skillName: skill.name } : {}), label: axisTitle, question: truncate(q.question.replace(/\s+/g, " "), 200), ...(axis === "M1" ? { exclude: excluded } : {}), ...(variantAI !== ai ? { ai: variantAI } : {}), ...(research ? { spec: research.name } : spec ? { spec: spec.name } : {}) };
  await run(
    app.db,
    "insert into replays(id, task_run_id, signal, axis, variant, as_of, base_run_id, touched, status, at) values(?,?,?,?,?,?,?,?,?,?)",
    replayId, ctx.run.id, signal, axis, JSON.stringify(variant), q.asOf, q.run.id, JSON.stringify({ ...touched, lessons }), "running", now(),
  );
  ctx.event("status", { text: `复盘 ${replayId}：${SIGNAL_LABEL[signal]} → ${axisTitle}` });
  try {
    const collect = axis === "I1" ? new Set<string>() : undefined;
    const b = await runArm(app, ctx, q, "复盘重答（基线）", { view: baseView, axis: null, ai, spec, injection: collect && { collect } });
    let omit: string | undefined;
    if (collect) {
      omit = await nextInjection(app, q.run.id, collect);
      if (!omit) {
        await run(app.db, "update replays set baseline_run_id = ?, status = 'failed', verdict = 'failed', finished_at = ? where id = ?", b.runId, now(), replayId);
        return { quiet: true, summary: b.error ?? "基线没有带上可供对照的注入" };
      }
      axisTitle += `「${omit}」`;
      await run(app.db, "update replays set variant = ? where id = ?", JSON.stringify({ ...variant, label: axisTitle, injection: omit }), replayId);
    }
    const v = await runArm(app, ctx, q, `复盘重答（${axis}）`, { view, axis, injection: omit ? { omit } : undefined, ai: variantAI, spec: research ?? spec, spaces: axis === "R2" ? null : undefined, skill });
    await run(app.db, "update replays set baseline_run_id = ?, arm_run_id = ? where id = ?", b.runId, v.runId, replayId);
    const bc = await checkArm(app, q.asOf, b.answer, b.error);
    const vc = await checkArm(app, q.asOf, v.answer, v.error);
    crossCheck(bc, vc);
    const baselineUsage = omit ? (await latestUsage(app, b.runId)).usage : undefined;
    const variantUsage = omit ? (await latestUsage(app, v.runId)).usage : undefined;
    const cost = {
      ...(baselineUsage?.reported && variantUsage?.reported ? { inputSaved: baselineUsage.input - variantUsage.input } : {}),
      baseline: { ms: b.ms, peak: b.peak }, variant: { ms: v.ms, peak: v.peak }, judge: { ms: 0 } };
    let verdict: string;
    let judged: Record<string, unknown> = { profile: judge.profile.id, model: judge.profile.model, sameFamily: sameFamily(app, judge.profile, { id: ai.profile, model: ai.model }) };
    let taskType: string | null = null;
    if (bc.leaks.length || vc.leaks.length) verdict = "void";
    else if (!bc.ok || !vc.ok) {
      verdict = bc.ok ? "loss" : vc.ok ? "win" : "tie";
      judged = { ...judged, by: "checks" };
    } else {
      const ab = await judgeOnce(app, ctx, q, judge.profile, "甲=基线", await judgePrompt(app, q, { answer: b.answer, check: bc }, { answer: v.answer, check: vc }));
      const ba = await judgeOnce(app, ctx, q, judge.profile, "甲=变体", await judgePrompt(app, q, { answer: v.answer, check: vc }, { answer: b.answer, check: bc }));
      const c = combine(ab.verdict, ba.verdict);
      verdict = c.verdict;
      taskType = ab.verdict?.taskType ?? ba.verdict?.taskType ?? null;
      cost.judge.ms = ab.ms + ba.ms;
      const reason = c.agree ? (ab.verdict?.reason ?? ba.verdict?.reason ?? "") : `两种顺序的结论不一致，记为持平${ab.verdict?.reason ? `（${ab.verdict.reason}）` : ""}`;
      judged = { ...judged, by: "judge", agree: c.agree, orders: [ab.verdict, ba.verdict], runs: [ab.runId, ba.runId], reason };
      // Both readings of the same follow-up say the first label was wrong: the stronger model's reading stands.
      const relabel = ab.verdict?.original && ab.verdict.original === ba.verdict?.original ? ab.verdict.original : null;
      // What the owner set on the run page stands.
      const was = await replyOutcome(app, q.run.id);
      if (relabel && was?.first && was.label !== relabel && was.revised?.by !== OWNER_BY) {
        await reviseReply(app, q.run.id, relabel, `复盘评判（${judge.profile.model ?? judge.profile.id}）`, "两种顺序的评判读了同样的后续消息，都认为该这样标");
        judged = { ...judged, relabelled: relabel };
      }
    }
    await run(app.db, "update replays set checks = ?, verdict = ?, judge = ?, task_type = ?, cost = ?, status = 'done', finished_at = ? where id = ?", JSON.stringify({ baseline: bc, variant: vc }), verdict, JSON.stringify(judged), taskType, JSON.stringify(cost), now(), replayId);
    const effects = await applyEffects(app, replayId);
    await noteLast(app, { replayId, verdict });
    return { replayId, axis, signal, verdict, effects: effects.length, summary: `${SIGNAL_LABEL[signal]} · ${axisTitle} · ${VERDICT_LABEL[verdict]}${judged.reason ? `：${judged.reason}` : ""}` };
  } catch (e) {
    await run(app.db, "update replays set status = 'failed', verdict = 'failed', finished_at = ? where id = ?", now(), replayId);
    throw e;
  }
}

async function noteLast(app: App, value: Record<string, unknown>) {
  await run(app.db, "insert into kv(key, value) values('replay_last', ?) on conflict(key) do update set value = excluded.value", JSON.stringify({ at: now(), ...value }));
}

// ------------------------------------------------------------------ scheduling

/** Managers can start the regular batch. Only the owner can select a specific private example. */
export async function scheduleReplays(app: App, opts: { runId?: string; axis?: ReplayAxis }, requester: string) {
  const userId = opts.runId ? privateStudyUser(requester) : (await hostAccount(app)).userId;
  const judge = await judgeChoice(app);
  if (!judge.chosen || judge.error) {
    const reason = judge.error ?? JUDGE_NOT_CHOSEN;
    await noteLast(app, { skipped: reason });
    return { skipped: reason, runs: [] as string[] };
  }
  if (opts.axis && !(REPLAY_AXES as readonly string[]).includes(opts.axis)) throw new HttpError(400, `没有这个轴：${opts.axis}`);
  if (opts.axis === "I1" && !Object.values(app.config.replay.plan).some(plan => plan.includes("I1")))
    throw new HttpError(400, "先在 replay.plan 里加上 I1");
  if (opts.runId) {
    const r = await exampleRun(app, opts.runId, userId), q = await questionOf(app, r, userId);
    if (!q) throw new HttpError(400, `运行 ${opts.runId} 不是可以复盘的问答或档案运行`);
    const created = await createRun(app, { kind: "replay", userId, spaceId: r.space_id ?? personalSpaceId(userId), title: truncate(`夜间复盘（手动）：${q.question.replace(/\s+/g, " ")}`, 80), input: { baseRunId: r.id, signal: "manual", axis: opts.axis }, lane: "replay" });
    await noteLast(app, { scheduled: 1, manual: true });
    return { skipped: null, runs: [created.id] };
  }
  const picks = await selectQuestions(app, { skillTurn: true });
  const runs = await seqMap(picks, async (p) => (await createRun(app, { kind: "replay", userId, spaceId: (await exampleRun(app, p.runId, userId)).space_id ?? personalSpaceId(userId), title: truncate(`夜间复盘：${p.question}`, 80), input: { baseRunId: p.runId, signal: p.signal, axis: p.axis, candidateId: p.candidateId }, lane: "replay" })).id);
  await noteLast(app, { scheduled: runs.length, ...(runs.length ? {} : { note: "最近没有可以复盘的问题" }) });
  return { skipped: null, runs };
}
