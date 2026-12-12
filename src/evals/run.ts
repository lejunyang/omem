import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { App } from "../core/app.ts";
import { allProfiles, type AgentProfile } from "../core/config.ts";
import { all, one, run } from "../core/db.ts";
import { fileAt } from "../core/git.ts";
import { OWNER } from "../core/users.ts";
import { HttpError, json, localStamp, newId, now, truncate } from "../core/util.ts";
import { canonicalSourceId } from "../sources/duplicates.ts";
import { backendAvailable } from "../agents/availability.ts";
import { roleSourceText } from "../agents/builtin-roles.ts";
import { jsonIn } from "../agents/oneshot.ts";
import { armTask, checkArm, childRun, combine, finishChild, judgeCall, judgeChoice, REPLAY_TOOLS, removeLater, sameFamily, type ArmCheck, type Question } from "../agents/replay.ts";
import type { RunView } from "../agents/replay-view.ts";
import { resolveRunProfile, roleFromText, runRole } from "../agents/runner.ts";
import { addRunEvent, createRun, registerHandler, type RunContext } from "../agents/runs.ts";
import { readSkill } from "../agents/specs.ts";
import { toolList } from "../agents/tools.ts";
import { PAIR_TOOLS } from "../loops/chat/pair/pair-scout.ts";
import { quickRoleAI } from "../agents/quick-role-ai.ts";
import { EvalPair, EvalSlots, costEvent, evalPairingSchema, latestUsage, emptyUsage, sumUsage, pairingSummary, type EvalPairing, type PairCost, type EvalUsage } from "./pairing.ts";
import { replyOf, type AgentEvent } from "../agents/types.ts";
import { caseHealth, getCase, loadFrozen, noteHealth, resolveSet, type EvalCase, type Health, type RubricPoint } from "./cases.ts";
import type { FrozenPack } from "./frozen.ts";
import { answerMessageIds, type EvalTurn } from "./turns.ts";
import { LIVE_TOOLS, TapeReplay, type TapeEntry, type TapeLiveCall, type TapeMiss } from "./tape.ts";
import { LiveCommandCache, replayIgnoreOptions } from "./live-command.ts";

/**
 * An evaluation (docs/v2/evals.md): a set of cases answered again under one or more configurations,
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

export type EvalAI = { profile: string; model?: string; effort?: string };
export type EvalSkill = { name: string; mode: "add" | "off"; rev?: string; text?: string };
export type EvalConfig = {
  key: string;
  label: string;
  /** The backend, model and effort; the main assistant's current ones when left out. */
  ai?: EvalAI;
  /** Another version of the assistant's instructions: a commit of the owner's copy, the package's own, or a text. */
  role?: { rev?: string; source?: boolean; text?: string };
  /** `add`: its text (at `rev`, or as it is now) goes with the task; `off`: the arm runs without it. A version of a skill in use is both: `off` and `add` with `rev`. */
  skills?: EvalSkill[];
  /** A few lines added to the task. */
  note?: string;
  pairing?: EvalPairing;
};

const ARM_MINUTES = 30;
export const MAX_CONFIGS = 4;
export const MAX_CASES = 200;
const KEYS = ["A", "B", "C", "D"];

/**
 * Tools an arm is not offered. The first row reads runs and conversations (the original answer, the
 * owner's correction); the rest act or ask rather than look something up, and are not marked as
 * writes. Anything else that is not a library read is answered from the recording whatever it is,
 * so a name missing here is never carried out — it only shows up as a call with no data.
 */
export const NEVER = new Set([
  "list_runs", "read_run", "list_conversations", "read_conversation", "wait_answer",
  "ask_user", "suggest_next", "show", "stay_quiet", "act_as", "run_agent", "ask_agent", "save_agent", "save_skill",
]);

/** What an arm may call: the library reads (done live), and every other tool that only reads (answered from the recording). */
export function evalTools() {
  return [...REPLAY_TOOLS, ...toolList().filter((t) => !t.write && !NEVER.has(t.name) && !REPLAY_TOOLS.includes(t.name)).map((t) => t.name)];
}

// ------------------------------------------------------------------ configurations

/**
 * A configuration as the command line writes it: fields separated by `;`.
 * `ai=<后端>[,<模型>[,<档位>]]` · `role=source` | `role=@<提交>` | `role=file:<路径>` ·
 * `skill=+<名字>[@<提交>]`（随任务给它）| `skill=-<名字>`（不带它）| `skill=<名字>@<提交>`（换成那一版）·
 * `pairing=off|scout` · `pair-ai=<帮查后端>[,<模型>[,<档位>]]` · `note=<补充说明>` · `label=<名字>`.
 */
export function parseConfig(text: string): Omit<EvalConfig, "key"> {
  const out: Omit<EvalConfig, "key"> = { label: "" };
  let scoutAI: EvalAI | undefined;
  for (const part of text.split(";").map((p) => p.trim()).filter(Boolean)) {
    const eq = part.indexOf("=");
    if (eq < 1) throw new HttpError(400, `配置写法不对：${part}（要写成 名字=值）`);
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k === "label") out.label = v;
    else if (k === "note") out.note = v;
    else if (k === "ai") {
      const [profile, model, effort] = v.split(",").map((x) => x.trim());
      if (!profile) throw new HttpError(400, "ai= 后面要写后端 id");
      out.ai = { profile, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
    } else if (k === "pairing") {
      if (v !== "off" && v !== "scout") throw new HttpError(400, "pairing= 后面写 off 或 scout");
      out.pairing = { mode: v };
    } else if (k === "pair-ai") {
      const [profile, model, effort] = v.split(",").map(x => x.trim());
      if (!profile) throw new HttpError(400, "pair-ai= 后面要写后端 id");
      scoutAI = { profile, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
    } else if (k === "role") {
      if (v === "source") out.role = { source: true };
      else if (v.startsWith("@")) out.role = { rev: v.slice(1) };
      else if (v.startsWith("file:")) out.role = { text: readFileSync(v.slice(5), "utf8") };
      else throw new HttpError(400, "role= 后面写 source、@<提交> 或 file:<路径>");
    } else if (k === "skill") {
      const m = /^([+-]?)([^@]+)(?:@(.+))?$/.exec(v);
      if (!m) throw new HttpError(400, `skill= 写法不对：${v}`);
      const [, sign, name, rev] = m;
      out.skills ??= [];
      if (sign === "-") out.skills.push({ name: name.trim(), mode: "off" });
      else {
        if (!sign && rev) out.skills.push({ name: name.trim(), mode: "off" });
        out.skills.push({ name: name.trim(), mode: "add", ...(rev ? { rev } : {}) });
      }
    } else throw new HttpError(400, `不认识的配置项：${k}（可用 ai、role、skill、note、label、pairing、pair-ai）`);
  }
  if (scoutAI) {
    if (out.pairing?.mode === "off") throw new HttpError(400, "pair-ai 只用于 pairing=scout");
    out.pairing = { mode: "scout", ai: scoutAI };
  }
  return out;
}

const aiLabel = (a: EvalAI) => [a.profile, a.model, a.effort].filter(Boolean).join(" · ");

/** The configurations as they will run: keys A, B…, the AI, role text and skill texts resolved now, so every case of the evaluation gets the same. */
export function resolveConfigs(app: App, input: Omit<EvalConfig, "key">[]): EvalConfig[] {
  if (!input.length) input = [{ label: "" }];
  if (input.length > MAX_CONFIGS) throw new HttpError(400, `一次评测最多 ${MAX_CONFIGS} 个配置`);
  return input.map((c, i) => {
    const parsedPair = c.pairing && evalPairingSchema.safeParse(c.pairing);
    if (parsedPair && !parsedPair.success) throw new HttpError(400, "pairing 要选 off 或 scout；scout 可另指定 ai");
    const pairing = parsedPair?.success ? parsedPair.data : undefined;
    if (pairing?.mode === "scout" && pairing.ai) {
      const p = allProfiles(app.config).find(x => x.id === pairing.ai!.profile);
      if (!p) throw new HttpError(400, `没有这个帮查后端：${pairing.ai.profile}`);
      if (!backendAvailable(p, app.home)) throw new HttpError(400, `帮查后端 ${pairing.ai.profile} 现在不可用`);
    }
    let ai = c.ai;
    if (ai) {
      const p = allProfiles(app.config).find((x) => x.id === ai!.profile);
      if (!p) throw new HttpError(400, `没有这个后端：${ai.profile}`);
      if (!backendAvailable(p, app.home)) throw new HttpError(400, `后端 ${ai.profile} 现在不可用`);
    } else {
      const p = resolveRunProfile(app, { actor: { role: "assistant" } });
      ai = { profile: p.id, ...(p.model ? { model: p.model } : {}), ...(p.effort ? { effort: p.effort } : {}) };
    }
    let role = c.role;
    if (role && !role.text) {
      const text = role.source ? roleSourceText("assistant") : role.rev ? fileAt(app.libraryDir, role.rev, "_roles/assistant.md") : null;
      if (!text) throw new HttpError(400, role.rev ? `提交 ${role.rev} 里没有主助手的自定义说明（library/_roles/assistant.md）` : "role 要给 source、提交或正文");
      role = { ...role, text };
    }
    if (role?.text) roleFromText("assistant", role.text, app);
    const skills = (c.skills ?? []).map((s) => {
      if (s.mode === "off" || s.text) return s;
      const text = s.rev ? fileAt(app.libraryDir, s.rev, `_skills/${s.name}/SKILL.md`)?.replace(/^---\n[\s\S]*?\n---\n/, "") : readSkill(app, s.name).body;
      if (!text) throw new HttpError(400, `提交 ${s.rev} 里没有技能 ${s.name}`);
      return { ...s, text };
    });
    const parts = [
      c.ai ? aiLabel(ai) : "",
      role ? (role.source ? "源码版说明" : role.rev ? `说明 @${role.rev.slice(0, 7)}` : "另一版说明") : "",
      ...skills.filter((s) => s.mode === "add").map((s) => `+${s.name}${s.rev ? `@${s.rev.slice(0, 7)}` : ""}`),
      ...skills.filter((s) => s.mode === "off" && !skills.some((x) => x.mode === "add" && x.name === s.name)).map((s) => `-${s.name}`),
      c.note ? "补充说明" : "",
      pairing ? pairing.mode === "off" ? "Pair 关闭" : `帮查${pairing.ai ? `（${aiLabel(pairing.ai)}）` : ""}` : "",
    ].filter(Boolean);
    return { ...(pairing ? { pairing } : {}), key: KEYS[i], label: c.label?.trim() || parts.join("，") || `现在的设置（${aiLabel(ai)}）`, ai, ...(role ? { role } : {}), ...(skills.length ? { skills } : {}), ...(c.note?.trim() ? { note: c.note.trim() } : {}) };
  });
}

/** What a configuration adds to the task: the skills given with it and its note. */
function configNote(cfg: EvalConfig) {
  return [
    "这次重答优先用外部查询的录像。“实时查询”可能查到提问之后的数据，引用时请说明。看到“当时没有这份数据”就不要重试，缺了什么如实说明。",
    ...(cfg.skills ?? []).filter((s) => s.mode === "add" && s.text).map((s) => `这次多给你一份做法（技能「${s.name}」）。适用就照着做，不适用就忽略：\n\n${s.text!.slice(0, 6000)}`),
    cfg.note ?? "",
  ].filter(Boolean).join("\n\n");
}

// ------------------------------------------------------------------ the judge

export const EVAL_JUDGE_NOT_CHOSEN = "先给评判选模型：在 Agent 页打开内置角色 eval-judge（或夜间复盘用的 replay-judge）设置默认 AI，评测用它来打分。";

/** Who scores: eval-judge's own AI when the owner chose one, else the one chosen for replay-judge. */
export function evalJudge(app: App): { profile?: AgentProfile; error?: string } {
  const own = judgeChoice(app, "eval-judge");
  const j = own.chosen ? own : judgeChoice(app);
  if (!j.chosen) return { error: EVAL_JUDGE_NOT_CHOSEN };
  return j.error || !j.profile ? { error: j.error ?? EVAL_JUDGE_NOT_CHOSEN } : { profile: j.profile };
}

type PointVerdict = { id: number; verdict: "met" | "partial" | "missed"; reason: string };
const POINT_SCORE = { met: 1, partial: 0.5, missed: 0 } as const;

/** The points an answer is scored on: the case's rubric, else one point from its reference answer or the owner's correction; none when there is neither. */
export function scoringPoints(c: Pick<EvalCase, "rubric" | "reference" | "original"> & { turns?: EvalTurn[] }): RubricPoint[] {
  if (c.rubric.length) return c.rubric;
  if (c.reference.trim()) return [{ id: 1, text: "结论和参考答案一致，没有和它矛盾的内容" }];
  if (c.original.said?.trim() || c.turns?.some((t) => t.original.said?.trim())) return [{ id: 1, text: "没有重复本人纠正过的错误，结论和本人的纠正一致" }];
  return [];
}

const localTime = (app: App, at: string) => new Intl.DateTimeFormat("zh-CN", { timeZone: app.config.timezone, dateStyle: "medium", timeStyle: "short" }).format(new Date(at));
const citesText = (c: ArmCheck) => (c.cites.length ? c.cites.map((x) => `- ${x.ref}：${x.ok ? (x.text ?? "").replace(/\n/g, " ⏎ ") : `（${x.problem}）`}`).join("\n") : "（没有引用）");
const missText = (misses: TapeMiss[]) => (misses.length ? `\n\n这次重答有 ${misses.length} 次外部查询当时没有数据（${[...new Set(misses.map((m) => m.name))].slice(0, 6).join("、")}）。` : "");

function caseHead(app: App, c: EvalCase, points: RubricPoint[]) {
  const originals = c.kind === "session" ? c.turns.map((t) => t.original) : [c.original];
  const reaction = originals.flatMap((original, i) => {
    const prefix = c.kind === "session" ? `第 ${i + 1} 轮：` : "";
    return [
      original.said ? `${prefix}本人随后说：${truncate(original.said, 600)}` : "",
      original.emoji?.length ? `${prefix}本人加的表情：${original.emoji.join("、")}（OK、DONE、+1 这类只表示收到）` : "",
    ].filter(Boolean);
  }).join("\n");
  return [
    `# 问题（${localTime(app, c.asOf)}）\n\n${c.question}`,
    c.context ? `# 提问前的会话\n\n${truncate(c.context, 4000)}` : "",
    `# 参考答案\n\n${c.reference.trim() ? truncate(c.reference, 6000) : "（没有）"}`,
    `# 本人当时对原答案的反应\n\n${reaction || "（没有）"}`,
    points.length ? `# 评分要点\n\n${points.map((p) => `${p.id}. ${p.text}`).join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
}

type ArmTurn = { runId: string; answer: string; error: string | null; ms: number; peak: number; calls: number; pairing?: PairCost; usage?: EvalUsage; check: ArmCheck };
type Arm = ArmTurn & { cfg: EvalConfig; turns: ArmTurn[]; resolvedAt: number | null; resolutionChecked: boolean; misses: TapeMiss[]; live: TapeLiveCall[]; frozenUsed: string[] };

function turnText(turn: EvalTurn, answer: string, number: number) {
  return `## 第 ${number} 轮\n\n提问时间：${turn.asOf}\n${turn.asker}：${turn.question}\n\n助理：${answer || "（没有回答）"}`;
}

function dialogue(turns: EvalTurn[], answers: string[], earlierAnswerLimit?: number) {
  return answers.map((answer, i) => turnText(turns[i], earlierAnswerLimit && i < answers.length - 1 ? truncate(answer, earlierAnswerLimit) : answer, i + 1)).join("\n\n");
}

function armText(c: EvalCase, a: Arm) {
  if (c.kind !== "session") return truncate(a.answer, 8000);
  const resolved = a.resolvedAt !== null ? `第 ${a.resolvedAt} 轮查到` : a.resolutionChecked ? "没有查到" : "没有查到轮次的判定";
  return `共答了 ${a.turns.length} 轮，${resolved}。以下是实际答过的轮次，最后一轮是这次的最终回答。\n\n${dialogue(c.turns, a.turns.map((t) => t.answer), 8000)}`;
}

/** Judge the whole original sequence once, without running the assistant again. */
export async function originalResolution(app: App, c: EvalCase): Promise<number | null | undefined> {
  const judge = evalJudge(app);
  if (!judge.profile) return undefined;
  const prompt = [
    c.context ? `# 提问前的会话\n\n${c.context}` : "",
    `# 参考答案\n\n${c.reference}`,
    `# 原问答\n\n${dialogue(c.turns, c.turns.map((t) => t.original.answer))}`,
    "# 这次做哪一种\n\n判原问答最早在哪一轮得出结论。",
  ].filter(Boolean).join("\n\n");
  const read = (text: string | null) => {
    if (text === "未查到") return null;
    const n = text && /^\d+$/.test(text) ? Number(text) : 0;
    return n >= 1 && n <= c.turns.length ? n : undefined;
  };
  const signal = AbortSignal.timeout(90_000);
  const result = await judgeCall(app, { signal }, { kind: "eval-judge", role: "eval-judge", title: `原问答查到的轮次：${c.title}`, spaceId: c.spaceId, input: { caseId: c.id, mode: "original-resolution" }, profile: judge.profile, prompt, output: (text) => ({ resolvedAt: read(text) }) })
    .catch((e) => { if (!signal.aborted) throw e; return null; });
  return read(result?.text ?? null);
}

async function resolvedThisTurn(app: App, ctx: RunContext, c: EvalCase, cfg: EvalConfig, turns: ArmTurn[], profile: AgentProfile) {
  const prompt = [
    `# 参考答案\n\n${c.reference}`,
    turns.length > 1 ? `# 最初的问题\n\n${c.question}` : "",
    turnText(c.turns[turns.length - 1], turns.at(-1)!.answer, turns.length),
    "# 这次做哪一种\n\n判最后一轮的回答是否已经得出参考答案的结论。",
  ].filter(Boolean).join("\n\n");
  const read = (text: string | null) => text === "已查到" ? true : text === "未查到" ? false : null;
  const result = await judgeCall(app, ctx, { kind: "eval-judge", role: "eval-judge", title: `评测判查到（${cfg.label} · 第 ${turns.length} 轮）：${c.title}`, spaceId: c.spaceId, input: { caseId: c.id, config: cfg.key, turn: turns.length, mode: "resolution" }, profile, prompt, output: (text) => ({ resolved: read(text) }) });
  return read(result.text);
}

async function scoreArm(app: App, ctx: RunContext, c: EvalCase, points: RubricPoint[], arm: Arm, profile: AgentProfile): Promise<{ points: PointVerdict[]; score: number | null; runId: string | null }> {
  if (!points.length) return { points: [], score: null, runId: null };
  const prompt = [caseHead(app, c, points), `# 要判的回答\n\n${armText(c, arm)}\n\n回答引用的原文：\n${citesText(arm.check)}${missText(arm.misses)}`, "# 这次做哪一种\n\n逐条判要点。"].join("\n\n");
  const read = (text: string): PointVerdict[] | null => {
    const v = jsonIn<{ points?: { id?: unknown; verdict?: unknown; reason?: unknown }[] }>(text);
    if (!Array.isArray(v?.points)) return null;
    const got = new Map<number, PointVerdict>();
    for (const p of v.points) {
      const id = Number(p.id);
      const verdict = String(p.verdict);
      if (points.some((x) => x.id === id) && (verdict === "met" || verdict === "partial" || verdict === "missed")) got.set(id, { id, verdict, reason: truncate(String(p.reason ?? ""), 300) });
    }
    // Every point must be judged: a partial reading would score a different rubric.
    return got.size === points.length ? points.map((p) => got.get(p.id)!) : null;
  };
  const r = await judgeCall(app, ctx, { kind: "eval-judge", role: "eval-judge", title: `评测评判（${arm.cfg.label}）：${c.title}`, spaceId: c.spaceId, input: { caseId: c.id, config: arm.cfg.key, mode: "points" }, profile, prompt, output: (text) => ({ points: read(text) }) });
  const verdicts = r.text === null ? null : read(r.text);
  if (!verdicts) return { points: [], score: null, runId: r.runId };
  return { points: verdicts, score: Math.round((verdicts.reduce((n, p) => n + POINT_SCORE[p.verdict], 0) / verdicts.length) * 1000) / 1000, runId: r.runId };
}

type Better = { better: "甲" | "乙" | "平"; reason: string; taskType: null };

async function compareArms(app: App, ctx: RunContext, c: EvalCase, points: RubricPoint[], a: Arm, b: Arm, profile: AgentProfile) {
  const prompt = (first: Arm, second: Arm) => [
    caseHead(app, c, points),
    `# 甲的回答\n\n${armText(c, first)}\n\n甲引用的原文：\n${citesText(first.check)}${missText(first.misses)}`,
    `# 乙的回答\n\n${armText(c, second)}\n\n乙引用的原文：\n${citesText(second.check)}${missText(second.misses)}`,
    "# 这次做哪一种\n\n两份比较。",
  ].join("\n\n");
  const read = (text: string | null): Better | null => {
    const v = jsonIn<{ better?: string; reason?: string }>(text);
    return v?.better === "甲" || v?.better === "乙" || v?.better === "平" ? { better: v.better, reason: truncate(String(v.reason ?? ""), 300), taskType: null } : null;
  };
  const once = async (first: Arm, second: Arm, order: string) => {
    const r = await judgeCall(app, ctx, { kind: "eval-judge", role: "eval-judge", title: `评测对比（${order}）：${c.title}`, spaceId: c.spaceId, input: { caseId: c.id, order, mode: "pair" }, profile, prompt: prompt(first, second), output: (text) => ({ verdict: read(text) }) });
    return { verdict: read(r.text), runId: r.runId };
  };
  // Order 1: 甲 = a, 乙 = b. Order 2: 甲 = b, 乙 = a. `combine` reads them from b's side.
  const ab = await once(a, b, `甲=${a.cfg.key}`);
  const ba = await once(b, a, `甲=${b.cfg.key}`);
  const combined = combine(ab.verdict, ba.verdict);
  const verdict = combined.verdict === "win" ? "b" : combined.verdict === "loss" ? "a" : "tie";
  const reason = combined.agree ? (ab.verdict?.reason ?? ba.verdict?.reason ?? "") : `两种顺序的结论不一致，记为持平${ab.verdict?.reason ? `（${ab.verdict.reason}）` : ""}`;
  return { verdict, agree: combined.agree, reason, runs: [ab.runId, ba.runId] };
}

// ------------------------------------------------------------------ arms

const questionOfCase = (c: EvalCase, turn?: EvalTurn): Question => ({
  run: { id: turn?.runId ?? c.baseRunId ?? c.id, kind: "ask", space_id: c.spaceId, status: "done", input: "{}", output: "{}", ai: null, error: null, created_at: turn?.asOf ?? c.asOf, started_at: null, finished_at: null },
  kind: "ask", spec: null, spaceId: c.spaceId, asOf: turn?.asOf ?? c.asOf, question: turn?.question ?? c.question, asker: turn?.asker, answer: "", context: c.context, conversationId: null,
  reaction: { emoji: [] },
});

/** The references of an answer resolved, a frozen copy standing in where today's source no longer has the lines. */
function checkAnswer(app: App, asOf: string, pack: FrozenPack, answer: string, error: string | null, hideMessages?: ReadonlySet<string>): ArmCheck {
  const chk = checkArm(app, asOf, answer, error, hideMessages);
  const fixed: string[] = [];
  for (const cite of chk.cites) {
    const m = /^src:([\w-]+)(?:#L(\d+)(?:-L?(\d+))?)?/.exec(cite.ref);
    if (!m) continue;
    const id = canonicalSourceId(app, m[1]);
    const from = m[2] ? Number(m[2]) : 1;
    const to = m[3] ? Number(m[3]) : m[2] ? from : from + 5;
    if (hideMessages && pack.sourceLater(id, from, to, asOf)) {
      if (!chk.leaks.some((p) => p.includes(cite.ref))) chk.leaks.push(`${cite.ref} 包含提问之后的材料`);
      cite.ok = false;
      cite.problem = "提问之后的内容";
      delete cite.text;
      continue;
    }
    if (pack.sourceStanding(app, id) !== "frozen") continue;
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
  const id = childRun(app, ctx.run.id, "eval-arm", `评测重答（${cfg.label}${turn ? ` · 第 ${turn} 轮` : ""}）：${c.title}`, c.spaceId, { evalId, caseId: c.id, config: cfg.key, asOf: q.asOf, model: ai, ...(turn ? { turn, baseRunId: q.run.id } : {}) });
  const cwd = mkdtempSync(join(tmpdir(), "omem-eval-"));
  const started = Date.now();
  let peak = 0;
  let calls = 0;
  const usages: EvalUsage[] = [];
  // Each turn restores recorded command files under its own working directory.
  const pair = cfg.pairing?.mode === "scout" && (!turn || turn === 1) ? new EvalPair(app.config.pairing.scout.maxNotes, c.spaceId) : undefined;
  let pairing: PairCost | undefined;
  let scout: Promise<PairCost> | undefined;
  const view = { ...base, commandReplay: { root: cwd, live }, ...(pair ? { evalTools: { result: (name: string, args: unknown, out: { text: string; isError: boolean }) => pair.read(name, args, out, false), delivery: () => pair.deliver() } } : {}) };
  const { tape, frozen: pack } = view;
  const missedBefore = tape.misses.length, liveBefore = tape.live.length;
  const deadline = AbortSignal.timeout(ARM_MINUTES * 60_000);
  const signal = AbortSignal.any([deadline, ctx.signal]);
  const done = (answer: string, error: string | null): ArmTurn => ({ runId: id, answer, error, ms: Date.now() - started, peak, calls, ...(pairing ? { pairing } : {}), ...(cfg.pairing ? { usage: sumUsage([...usages, ...(pairing ? [pairing.usage] : [])]) } : {}), check: checkAnswer(app, q.asOf, pack, answer, error, view.hideMessages) });
  try {
    const note = configNote(cfg) + (turn ? `\n\n这是第 ${turn} 轮。后续的用户原话是他们对当时原回答的反应，可能和你前面给的回答对不上。按实际情况理解；补充的时间、截图等材料照样用。` : "");
    const task = await armTask(app, q, view, null, null, undefined, note);
    scout = pair ? (async () => {
      const scoutId = childRun(app, id, "pair-scout", `评测帮查：${c.title}`, c.spaceId, { evalId, caseId: c.id, config: cfg.key, asOf: q.asOf });
      let scoutSignal = signal;
      const cost: PairCost = { runId: scoutId, status: "done", ms: 0, peak: 0, calls: 0, usage: emptyUsage(), notes: pair.notes, revised: false, changed: false };
      const scoutStarted = Date.now();
      try {
        const a = app.config.agents;
        const chosen = cfg.pairing?.mode === "scout" && cfg.pairing.ai ? { profileId: cfg.pairing.ai.profile, model: cfg.pairing.ai.model, effort: cfg.pairing.ai.effort }
          : a.roleGroups["pair-scout"] || a.policy.classes.pair?.use.length ? {} : await quickRoleAI(app, "pair-scout");
        const res = await slots.run(signal, () => {
          const scoutDeadline = AbortSignal.timeout(app.config.pairing.scout.budgetSeconds * 1000);
          scoutSignal = AbortSignal.any([signal, scoutDeadline]);
          return runRole(app, {
            role: "pair-scout", runId: scoutId, userId: OWNER, spaceId: c.spaceId,
            ...chosen, fullAccess: false, lark: { chats: [] }, reuseSession: false, cwd,
            investigationTools: PAIR_TOOLS, requiredTools: ["pair_progress", "pair_note"], shadow: { parentRunId: id },
            replay: { view: { ...view, tape: new TapeReplay(shared.tape, replayIgnoreOptions), frozen: pack.fork(), evalTools: { result: (name, args, out) => pair.read(name, args, out, true), pairTool: (name, args) => pair.tool(name, args) } }, tools: [...PAIR_TOOLS] },
            task: `# 帮查任务\n你是 Pair，不回答问题，只找干活的没看到的。先看 pair_progress。\n\n# 最近对话（材料）\n${truncate([q.context, q.dialogue].filter(Boolean).join("\n\n"), 4000)}\n\n# 这一轮的提问原文\n${q.question}`,
            signal: scoutSignal, onEvent: e => { costEvent(cost, e); addRunEvent(app, scoutId, e.type, e); },
          });
        });
        run(app.db, "update runs set ai = ?, profile_id = ? where id = ?", JSON.stringify(res.ai), res.profileId, scoutId);
      } catch (e) {
        cost.status = scoutSignal.aborted ? "timeout" : "failed";
        cost.error = scoutSignal.aborted ? "超过帮查或评测臂时限" : (e as Error).message;
        pair.notes.splice(0);
      } finally {
        cost.usage = latestUsage(app, scoutId).usage;
        cost.ms = Date.now() - scoutStarted;
        pair.closed = true;
        finishChild(app, scoutId, cost.error ?? null, { evalPairing: cost });
      }
      return cost;
    })() : undefined;
    const answerTurn = async (task: string, delivered?: () => void) => {
      const previous = cfg.pairing ? latestUsage(app, id).seq : 0;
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
            userId: OWNER,
            lark: { chats: [] },
            shadow: { parentRunId: id },
            replay: { view, tools: evalTools(), ...(cfg.role?.text ? { roleText: cfg.role.text } : {}) },
            onEvent: (e: AgentEvent) => {
              if (e.type === "usage") peak = Math.max(peak, e.used);
              if (e.type === "tool" && e.status !== "completed" && e.status !== "failed") calls++;
              addRunEvent(app, id, e.type, e);
            },
          });
        });
      } finally {
        if (cfg.pairing) {
          const latest = latestUsage(app, id);
          usages.push(latest.seq > previous ? latest.usage : { ...emptyUsage(), cached: null, missing: 1 });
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
    run(app.db, "update runs set ai = ?, profile_id = ? where id = ?", JSON.stringify(res.ai), res.profileId, id);
    finishChild(app, id, null, { answer, ai: res.ai, misses: tape.misses.length - missedBefore, live: tape.live.length - liveBefore, frozenUsed: [...pack.used] });
    return done(answer, null);
  } catch (e) {
    const msg = deadline.aborted && !ctx.signal.aborted ? `超过 ${ARM_MINUTES} 分钟，已停止` : (e as Error).message;
    if (scout) pairing = await scout;
    finishChild(app, id, msg, {});
    if (ctx.signal.aborted) throw e;
    return done("", msg);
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

// ------------------------------------------------------------------ one evaluation

type EvalRow = { id: string; user_id: string; title: string; set_spec: string; case_ids: string; configs: string; status: string; task_run_id: string | null; judge: string; summary: string; created_at: string; finished_at: string | null };
type ResultRow = { id: string; eval_run_id: string; case_id: string; config: string; run_id: string | null; status: string; health: string; health_note: string; answer: string; score: number | null; points: string; misses: string; frozen_used: string; cost: string; error: string | null; at: string; turns: number; resolved_at: number | null; resolution_checked: number };
type PairRow = { id: string; eval_run_id: string; case_id: string; a: string; b: string; verdict: string; agree: number; reason: string; judge: string; at: string };

function saveResult(app: App, evalId: string, caseId: string, config: string, r: { runId?: string | null; status: string; health: Health; answer?: string; score?: number | null; points?: PointVerdict[]; misses?: TapeMiss[]; frozenUsed?: string[]; cost?: Record<string, unknown>; error?: string | null; turns?: number; resolvedAt?: number | null; resolutionChecked?: boolean }) {
  run(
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
  const health = caseHealth(app, c, pack, tape);
  // A drifted case is not scored: its evidence or its outside data cannot be given back as it was. A pinned one runs anyway and is marked.
  if (health.health === "drifted" && !c.pinned) {
    for (const cfg of configs) saveResult(app, evalId, c.id, cfg.key, { status: "skipped", health });
    noteHealth(app, c, health.health);
    return;
  }
  const shared = { cache: new Map<string, unknown>(), slots: new EvalSlots(MAX_CONFIGS), pack, tape, live, hideMessages: c.kind === "session" ? answerMessageIds(app, c.turns.map((t) => t.runId)) : undefined };
  // The arms of a case start together: the same library, the same moment.
  const arms = await Promise.all(configs.map((cfg) => runConfig(app, ctx, evalId, c, cfg, shared, judge)));
  const points = scoringPoints(c);
  const usable = (a: Arm) => !a.error && !!a.answer.trim() && !a.check.leaks.length;
  const scores = await Promise.all(arms.map((a) => (usable(a) ? scoreArm(app, ctx, c, points, a, judge) : Promise.resolve({ points: [] as PointVerdict[], score: null, runId: null }))));
  arms.forEach((a, i) => {
    const frozenNote = a.frozenUsed.length && health.health === "stable" ? { health: "frozen" as const, notes: [...health.notes, "读到了冻结的副本"] } : health;
    saveResult(app, evalId, c.id, a.cfg.key, {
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
      run(
        app.db,
        `insert into eval_pairs(id, eval_run_id, case_id, a, b, verdict, agree, reason, judge, at) values(?,?,?,?,?,?,?,?,?,?)
         on conflict(eval_run_id, case_id, a, b) do update set verdict = excluded.verdict, agree = excluded.agree, reason = excluded.reason, judge = excluded.judge, at = excluded.at`,
        newId("ep"), evalId, c.id, arms[i].cfg.key, arms[k].cfg.key, p.verdict, p.agree ? 1 : 0, p.reason, JSON.stringify({ runs: p.runs }), now(),
      );
    }
  noteHealth(app, c, health.health);
}

registerHandler("eval", async (ctx) => {
  const app = ctx.app;
  const evalId = String((ctx.run.input as { evalId?: string }).evalId ?? "");
  const row = one<EvalRow>(app.db, "select * from eval_runs where id = ?", evalId);
  if (!row) throw new Error(`没有这次评测：${evalId}`);
  const judge = evalJudge(app);
  if (!judge.profile) {
    run(app.db, "update eval_runs set status = 'failed', summary = ?, finished_at = ? where id = ?", JSON.stringify({ error: judge.error }), now(), evalId);
    throw new Error(judge.error);
  }
  const configs = json<EvalConfig[]>(row.configs, []);
  const ids = json<string[]>(row.case_ids, []);
  const assistant = configs[0]?.ai;
  run(app.db, "update eval_runs set status = 'running', task_run_id = ?, judge = ? where id = ?", ctx.run.id, JSON.stringify({ profile: judge.profile.id, model: judge.profile.model, sameFamily: !!assistant && sameFamily(app, judge.profile, { id: assistant.profile, model: assistant.model }) }), evalId);
  try {
    let n = 0;
    const live = new LiveCommandCache(ctx.signal);
    for (const id of ids) {
      n++;
      if (ctx.signal.aborted) throw new Error("评测已停止");
      // Picked up again after a restart: the cases already answered under every configuration stay.
      const have = one<{ n: number }>(app.db, "select count(*) n from eval_results where eval_run_id = ? and case_id = ?", evalId, id)!.n;
      if (have >= configs.length) continue;
      let c: EvalCase;
      try { c = getCase(app, id, row.user_id); } catch { continue; }
      ctx.event("status", { text: `第 ${n}/${ids.length} 题：${c.title}` });
      await evalCase(app, ctx, evalId, c, configs, judge.profile, live);
    }
    const summary = summarize(app, evalId, configs);
    run(app.db, "update eval_runs set status = 'done', summary = ?, finished_at = ? where id = ?", JSON.stringify(summary), now(), evalId);
    return { evalId, summary: summaryLine(summary) };
  } catch (e) {
    run(app.db, "update eval_runs set status = 'failed', summary = ?, finished_at = ? where id = ?", JSON.stringify({ ...summarize(app, evalId, configs), error: (e as Error).message }), now(), evalId);
    throw e;
  }
});

// Arms and judge calls run inside their evaluation; one the worker picks up after a restart lost it.
registerHandler("eval-arm", async () => { throw new Error("评测在服务重启时中断"); });
registerHandler("eval-judge", async () => { throw new Error("评测在服务重启时中断"); });

export type StartInput = { set?: string; caseIds?: string[]; configs: Omit<EvalConfig, "key">[]; title?: string; userId?: string };

/** Starts an evaluation: the cases (a set, or the ones named) × the configurations. One evaluation runs at a time. */
export function startEval(app: App, input: StartInput) {
  const userId = input.userId ?? OWNER;
  const judge = evalJudge(app);
  if (!judge.profile) throw new HttpError(400, judge.error ?? EVAL_JUDGE_NOT_CHOSEN);
  const cases = input.caseIds?.length ? input.caseIds.map((id) => getCase(app, id, userId)) : resolveSet(app, input.set ?? "default", userId);
  if (!cases.length) throw new HttpError(400, "这个题集里没有题");
  if (cases.length > MAX_CASES) throw new HttpError(400, `一次评测最多 ${MAX_CASES} 题，这里有 ${cases.length} 题：用标签或筛选分几次跑`);
  const configs = resolveConfigs(app, input.configs);
  const id = newId("ev");
  const setSpec = input.caseIds?.length ? `${cases.length} 道选中的题` : input.set?.trim() || "default";
  const title = truncate(input.title?.trim() || `${configs.map((c) => c.label).join(" vs ")}`, 120);
  run(app.db, "insert into eval_runs(id, user_id, title, set_spec, case_ids, configs, status, created_at) values(?,?,?,?,?,?,?,?)", id, userId, title, setSpec, JSON.stringify(cases.map((c) => c.id)), JSON.stringify(configs), "queued", now());
  const task = createRun(app, { kind: "eval", spaceId: "personal", title: truncate(`评测：${title}`, 80), input: { evalId: id }, lane: "eval" });
  run(app.db, "update eval_runs set task_run_id = ? where id = ?", task.id, id);
  return { id, runId: task.id, cases: cases.length, configs };
}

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

export function summarize(app: App, evalId: string, configs: EvalConfig[]): EvalSummary {
  const results = all<ResultRow>(app.db, "select * from eval_results where eval_run_id = ?", evalId);
  const pairs = all<PairRow>(app.db, "select * from eval_pairs where eval_run_id = ?", evalId);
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
const toItem = (app: App, r: EvalRow): EvalListItem => {
  const configs = json<EvalConfig[]>(r.configs, []);
  const ids = json<string[]>(r.case_ids, []);
  const live = r.status === "running" || r.status === "queued";
  const summary = live ? summarize(app, r.id, configs) : json<EvalSummary | null>(r.summary, null);
  if (summary?.configs) summary.configs = summary.configs.map((c) => ({ ...resolutionSummary([]), ...c, live: c.live ?? 0 }));
  return {
    id: r.id, title: r.title, set: r.set_spec, status: r.status, createdAt: r.created_at, finishedAt: r.finished_at, runId: r.task_run_id, cases: ids.length, configs: configs.map((c) => ({ key: c.key, label: c.label })),
    judge: json(r.judge, {}), summary,
    progress: one<{ n: number }>(app.db, "select count(distinct case_id) n from eval_results where eval_run_id = ?", r.id)!.n,
  };
};

export function listEvals(app: App, opts: { userId?: string; limit?: number } = {}): EvalListItem[] {
  return all<EvalRow>(app.db, "select * from eval_runs where user_id = ? order by created_at desc limit ?", opts.userId ?? OWNER, Math.min(opts.limit ?? 50, 200)).map((r) => toItem(app, r));
}

export type ResultView = { config: string; status: string; health: string; healthNote: string; answer: string; score: number | null; turns: number; resolvedAt: number | null; resolutionChecked: boolean; points: (PointVerdict & { text: string })[]; misses: { t: string; name: string; args: string }[]; live: (Omit<TapeLiveCall, "args"> & { args: string })[]; frozenUsed: string[]; runId: string | null; ms: number; peak: number; calls: number; pairing?: PairCost[]; usage?: EvalUsage; error: string | null };
export type CaseRow = { caseId: string; title: string; question: string; reference: boolean; addedBy: string; deleted: boolean; results: Record<string, ResultView>; pairs: { a: string; b: string; verdict: string; agree: boolean; reason: string }[] };

/** One evaluation with every case's results under each configuration. */
export function getEval(app: App, id: string, userId = OWNER) {
  const r = one<EvalRow>(app.db, "select * from eval_runs where id = ? and user_id = ?", id, userId);
  if (!r) throw new HttpError(404, `没有这次评测：${id}`);
  const configs = json<EvalConfig[]>(r.configs, []);
  const results = all<ResultRow>(app.db, "select * from eval_results where eval_run_id = ?", id);
  const pairs = all<PairRow>(app.db, "select * from eval_pairs where eval_run_id = ?", id);
  const ids = json<string[]>(r.case_ids, []);
  const cases = new Map(all<{ id: string; title: string; question: string; reference: string; rubric: string; original: string; turns: string; added_by: string; status: string }>(app.db, "select id, title, question, reference, rubric, original, turns, added_by, status from eval_cases where id in (select value from json_each(?))", JSON.stringify(ids)).map((c) => [c.id, c]));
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
  return { ...toItem(app, r), configDetails: configs.map(({ role, skills, ...c }) => ({ ...c, ...(role ? { role: { rev: role.rev, source: role.source, custom: !role.rev && !role.source } } : {}), ...(skills ? { skills: skills.map(({ text: _t, ...s }) => s) } : {}) })), rows };
}

type CompareResult = Pick<ResultView, "status" | "score" | "turns" | "resolvedAt" | "resolutionChecked"> & { misses: number; live: number };
export type CompareRow = { caseId: string; title: string; better: "a" | "b" | "tie" | null; by: "pair" | "score" | null; reason: string; a: CompareResult | null; b: CompareResult | null; points: { id: number; text: string; a: string; b: string; aReason: string; bReason: string }[] };

/**
 * Two configurations of one evaluation, case by case: who answered better (the blind comparison when
 * there is one, else the scores), and the rubric points they differ on. Only within one evaluation:
 * across evaluations the library differs.
 */
export function compareConfigs(app: App, id: string, a: string, b: string, userId = OWNER) {
  const e = getEval(app, id, userId);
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
export function evalStatus(app: App) {
  const judge = evalJudge(app);
  const counts = all<{ status: string; added_by: string; n: number }>(app.db, "select status, added_by, count(*) n from eval_cases where user_id = 'owner' and status != 'deleted' group by status, added_by");
  const n = (f: (c: { status: string; added_by: string }) => boolean) => counts.filter(f).reduce((s, c) => s + c.n, 0);
  return {
    judge: judge.profile ? { profile: judge.profile.id, model: judge.profile.model ?? null } : null,
    notice: judge.error ?? null,
    cases: { active: n((c) => c.status === "active"), stale: n((c) => c.status === "stale"), retired: n((c) => c.status === "retired"), byAssistant: n((c) => c.added_by === "assistant" && c.status !== "retired") },
    running: one<{ id: string }>(app.db, "select id from eval_runs where status in ('queued', 'running') order by created_at desc limit 1")?.id ?? null,
  };
}

export { LIVE_TOOLS };
