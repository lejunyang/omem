import { seqMap, seqSome } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { modelTask } from "../modules/model-tasks.ts";
import { notifyHostRecurring } from "./notify.ts";
import { modelLabel } from "../agent/ai/model-names.ts";
import { classifyError, pauseFor } from "../agent/ai/ai-errors.ts";
import { forgetRelayErrors, noteProviderError } from "../agent/ai/ai-relay.ts";
import { clearOutOfQuota, keyPaused, markKeyPaused, resumeAt } from "../agent/backends/capacity.ts";
import { AI_MINUTE, AiRateLimitWaitExpired } from "../agent/ai/ai-rate-limit.ts";
import { estimatedAiTokens, MINUTE_LIMIT_EXHAUSTED, requestModelText } from "../agent/ai/ai-request.ts";
import type { Config } from "../../core/config.ts";
import type { DecisionScene } from "./decision-scenes.ts";
import { arkDecisionUrl, baseOf, categoryStatus, clefModel, decisionStatus, decisionStatuses, type CategoryStatus, type DecisionChoice, type DecisionMedia, keyOf } from "../agent/ai/ai-keys.ts";

/**
 * The decision model (docs/v2/kernel/ai-models.md): bounded judgments — one of a few options, or yes/no —
 * with a probability for each, from whichever API settings → AI → 决策 names. The three APIs differ
 * in shape; this sends named questions together and reads the answers back:
 *
 * - OpenAI Decisions (`POST {base}/decisions`): `input` + `questions: [{type, name, instructions,
 *   choices: [{value, description}]}]`, yes/no as `predicate`; answers is an array.
 * - Jev (TypeSafe and OpenRouter, `POST …/v1/systemone`): `state` + `questions: {id: {type,
 *   instructions, criteria: {option: description}}}`, yes/no as `noul`; answers keyed by id.
 * - Clef (Cloudflare Workers AI, `POST …/accounts/<账号>/ai/run/@cf/cloudflare/<模型>`): Jev's shape,
 *   `model` is the short selector (clef-flash / clef / clef-omni), the answer may come wrapped in
 *   Cloudflare's `{result, success}`. Clef and Clef-flash also read `images`; Clef-omni `audio` and
 *   `videos` too (data URLs, `DecisionInput.media`).
 * - Ark System One (beta): same text/JSON questions plus ordered scoring, at its own URL/header.
 * - StartLux-Decision (the local judge, same shape as Jev): yes/no asked as a two-way choice, which
 *   the evaluation found more reliable for it (docs/v2/context/judge-models.md).
 *
 * Decision models give no reasons: the "reason" a caller records is the choice and its probability.
 */
export type DecisionQuestion =
  | { type: "choice"; instructions: string; options: Record<string, string> }
  | { type: "yesno"; instructions: string; yes?: string; no?: string }
  | { type: "score"; instructions: string; levels: readonly string[] };
export type DecisionResult = { choice: string; probabilities: Record<string, number>; confidence: number | null; score?: number; by: string; id?: string };
export class DecisionRefused extends Error {}
/** Pictures, sound or video to judge along with the material: data URLs (`data:image/png;base64,…`). */
export type DecisionMediaInput = Partial<Record<DecisionMedia, string[]>>;

type Fetch = typeof fetch;
let fetcher: Fetch = (...a) => fetch(...a);
/** Tests replace the network. */
export function setDecisionFetchForTests(f: Fetch | null) {
  fetcher = f ?? ((...a) => fetch(...a));
}

/** Whether a decision model is configured and usable now. */
export async function decisionReady(app: App, task?: string, pick?: DecisionChoice) {
  if (pick) return (await decisionStatus(app.config, pick, app.home, true)).ready;
  const { tiers, routes } = app.config.ai.decision;
  const route = task && routes?.[task];
  if (route) return seqSome(route, name => seqSome(tiers![name].models, async c => (await decisionStatus(app.config, c, app.home, true)).ready));
  return (await categoryStatus(app.config, "decision", app.home)).ready;
}

const MEDIA_LABEL: Record<DecisionMedia, string> = { images: "图片", audio: "音频", videos: "视频" };
const yesNoOptions = (q: Extract<DecisionQuestion, { type: "yesno" }>) => ({ yes: q.yes || "是", no: q.no || "否" });

type Usable = CategoryStatus & DecisionChoice;
type Material = string | Record<string, unknown>;
type Questions = [string, DecisionQuestion][];
type Answer = Omit<DecisionResult, "by">;
export type DecisionOptions = {
  task: string; timeoutMs?: number; signal?: AbortSignal; media?: DecisionMediaInput; only?: DecisionChoice; probe?: boolean;
  stop?: string | ((answer: DecisionResult) => boolean); threshold?: number; ref?: string;
  /** The one model someone chose for this: no other is asked instead. Its quotas and pauses hold, unlike with `only`. */
  pick?: DecisionChoice;
  /** 多选一方案只需主问题有结论，加题没答上也保留主问题的选择。 */
  main?: string;
  /** 和方案一起问的后续处理选项，独立于方案的八道题。有场景的按它自己的门槛，`userId` 是替谁判。 */
  alsoAsk?: Map<string, { question: DecisionQuestion; scene?: DecisionScene; userId?: string }>;
  planVotes?: { name: string; answer: DecisionResult; tier: number | null; shadow: boolean }[];
  scenes?: Record<string, { scene?: DecisionScene; ref?: string; sources?: string[]; userId?: string }>;
};
const MAX_QUESTIONS = 8;

/** A decision model that just failed is asked after the others for this long, not first on every call. */
const COOL_MS = 5 * 60_000;
const down = new Map<string, number>();
const choiceKey = (c: DecisionChoice) => `${c.provider}\n${c.model}`;
/** Every decision model that could answer is out of quota until `until`; none was asked. */
export class DecisionCooling extends Error {
  readonly until: number;
  constructor(until: number) {
    super("决策模型的额度都用完了，恢复前不再问");
    this.until = until;
  }
}
/** The lane this task is in reached its daily cap (ai/lane-admission.ts): no model is asked until then. */
export class DecisionBudgetHeld extends DecisionCooling {}
/** A successful key check clears the shared pause and the recent failures kept in this process. */
export async function clearProviderPause(app: App, provider: string) {
  await clearOutOfQuota(app, `key:${provider}`);
  forgetRelayErrors(app, provider);
  for (const k of down.keys()) if (k.startsWith(`${provider}\n`)) down.delete(k);
}
/** Tests start from a clean slate. */
export function resetDecisionCooldownForTests() {
  down.clear();
  failures.clear();
  told.clear();
}

/**
 * The usable decision models in the order a call asks them. Settings name one or several
 * (`ai.decision`): `fixed` keeps their order, `random` puts any one of them first. One that failed
 * in the last few minutes goes to the back whichever way.
 */
export async function decisionOrder(app: App, rand: () => number = Math.random, only?: DecisionChoice, tier = false) {
  const ready = (only ? [await decisionStatus(app.config, only, app.home, tier)] : await decisionStatuses(app.config, app.home)).filter((s) => s.ready);
  let order = ready;
  if (app.config.ai.decision.pick === "random" && ready.length > 1) {
    const first = ready[Math.min(ready.length - 1, Math.floor(rand() * ready.length))];
    order = [first, ...ready.filter((s) => s !== first)];
  }
  const t = Date.now();
  const choices = await seqMap(order, async s => {
    const pause = (!only || tier) && await keyPaused(app, s.provider, s.model);
    return { ...s, pausedUntil: pause ? Date.parse(pause.until) : 0 };
  });
  const isDown = (s: typeof choices[number]) => s.pausedUntil > t || (down.get(choiceKey(s)) ?? 0) > t;
  return [...choices.filter((s) => !isDown(s)), ...choices.filter(isDown)];
}

/**
 * Ask the decision model. `material` is what to judge (text, or an object of named parts); null when
 * no decision model is configured. With several configured, one that fails or refuses is passed over
 * and the next is asked; throws when none of them answers. `only`: ask this one and no other (trying
 * one out from settings, whether or not it is among the configured ones).
 */
export async function decide(app: App, material: Material, q: DecisionQuestion, opts: DecisionOptions): Promise<DecisionResult | null> {
  return (await askTask(app, material, [["q", q]], opts, true))?.q ?? null;
}

/** Ask every named question against the same material. In the original pool one model answers the whole batch. */
export async function decideMany(app: App, material: Material, questions: Record<string, DecisionQuestion>, opts: DecisionOptions): Promise<Record<string, DecisionResult> | null> {
  const entries = Object.entries(questions);
  if (entries.length > MAX_QUESTIONS) throw new Error(`一次最多问 ${MAX_QUESTIONS} 个决策问题`);
  for (const [name, { question }] of opts.alsoAsk ?? []) entries.push([name, question]);
  if (!entries.length) return {};
  return askTask(app, material, entries, opts, false);
}

async function askTask(app: App, material: Material, questions: Questions, opts: DecisionOptions, single: boolean) {
  const route = app.config.ai.decision.routes?.[modelTask(opts.task)?.replayOf ?? opts.task];
  if (!route || opts.only || opts.pick || opts.probe) return decideQuestions(app, material, questions, opts, single);
  const { decideByTier } = await import("./decision-tiers.ts");
  return decideByTier(app, material, questions, opts, route, (model, pending, timeoutMs, tier, shadow) =>
    decideQuestions(app, material, pending, { ...opts, timeoutMs }, single, { model, tier, shadow }));
}

/** 从什么时候起一次都没答上来：哪个模型答上一次就清，重启后重新算。`until`：模型都停用着时最早什么时候恢复。 */
type Outage = { since: number; last: number; n: number; why: string; until: number };
const outages = new WeakMap<App, Outage>();
export const decisionOutage = (app: App) => outages.get(app);
function unanswered(app: App, e: unknown) {
  const o = outages.get(app), at = Date.now();
  outages.set(app, { since: o?.since ?? at, last: at, n: (o?.n ?? 0) + 1, why: (e as Error).message, until: e instanceof DecisionCooling ? e.until : 0 });
  return e;
}

async function decideQuestions(app: App, material: Material, questions: Questions, opts: DecisionOptions, single: boolean,
  tierModel?: { model: DecisionChoice; tier: number; shadow: boolean }): Promise<Record<string, DecisionResult> | null> {
  const order = await decisionOrder(app, Math.random, tierModel?.model ?? opts.only ?? opts.pick, !!(tierModel ?? opts.pick));
  if (!order.length) return null;
  const media = Object.fromEntries(Object.entries(opts.media ?? {}).filter(([, v]) => v?.length)) as DecisionMediaInput;
  // Judging without the picture would answer a different question: only the ones that read it are asked.
  const wanted = Object.keys(media) as DecisionMedia[];
  const score = questions.some(([, q]) => q.type === "score");
  const capable = score ? order.filter((s) => app.config.ai.providers.some((p) => p.id === s.provider && p.kind === "ark")) : order;
  if (!capable.length) throw new Error("已配置的决策模型不支持档位评分");
  const able = capable.filter((s) => wanted.every((k) => s.media?.includes(k)));
  if (!able.length) throw new Error(`决策模型（${order.map((s) => s.detail).join("、")}）不读${wanted.filter((k) => !order.some((s) => s.media?.includes(k))).map((k) => MEDIA_LABEL[k]).join("、") || wanted.map((k) => MEDIA_LABEL[k]).join("、")}`);
  // Out of quota: not asked until it is back (trying one out from settings asks regardless).
  const trial = !!opts.only;
  const replay = modelTask(opts.task)?.replayOf;
  const asked = trial ? able : able.filter((s) => !s.pausedUntil);
  const counted = !trial && !replay && !opts.probe;
  if (!asked.length) {
    const cooling = new DecisionCooling(Math.min(...able.map((s) => s.pausedUntil)));
    throw counted ? unanswered(app, cooling) : cooling;
  }
  // With others to fall back on, a hung one is not waited out in full.
  const each = asked.length > 1 ? Math.min(opts.timeoutMs ?? 30_000, 15_000) : (opts.timeoutMs ?? 30_000);
  const passed: string[] = [];
  let last: unknown;
  for (const s of asked) {
    try {
      const deadline = Date.now() + each;
      const { answers, by } = await ask(app, s, material, questions, AbortSignal.any([AbortSignal.timeout(each), ...(opts.signal ? [opts.signal] : [])]), media, single, deadline, opts, trial);
      if (counted) outages.delete(app);
      if (!replay && !opts.probe) down.delete(choiceKey(s));
      if (!replay && await keyPaused(app, s.provider, s.model)) await clearOutOfQuota(app, `key:${s.provider}`, s.model);
      const via = passed.length ? `${by}；${passed.join("、")}没答上，换了一个` : by;
      // 场景门槛只看选中项的概率。把是非题当单选题回答的模型还会给独立的 confidence。
      if (opts.planVotes && opts.scenes) for (const answer of Object.values(answers)) answer.confidence = null;
      return Object.fromEntries(Object.entries(answers).map(([name, answer]) => [name, { ...answer, by: via }]));
    } catch (e) {
      if (e instanceof DecisionBudgetHeld) throw e;
      if (opts.signal?.aborted) throw e;
      if (e instanceof DecisionCooling) {
        last ??= e;
        continue;
      }
      passed.push(s.detail);
      if (e instanceof AiRateLimitWaitExpired) continue;
      last = e;
      if (!replay && !opts.probe && !(e instanceof DecisionRefused)) {
        const until = await pauseAfter(app, s, e);
        if (until !== null) down.set(choiceKey(s), until);
        await tellFailure(app, s, e, asked.length > 1);
      }
    }
  }
  if (!single && opts.planVotes && passed.length) {
    for (const [name] of questions) opts.planVotes.push({ name, tier: tierModel?.tier ?? null, shadow: tierModel?.shadow ?? false,
      answer: { choice: "", probabilities: {}, by: passed.at(-1)!, confidence: null } });
  }
  const failure = last ?? new AiRateLimitWaitExpired();
  // A refusal is an answer of a kind: the model is there.
  throw counted && !(failure instanceof DecisionRefused) ? unanswered(app, failure) : failure;
}

/** Failures of each decision model in the last hour, and when the owner was last told of one (tellFailure). */
const failures = new Map<string, number[]>(), told = new Map<string, number>();
const HOUR = 3_600_000;

/**
 * The owner hears that a decision model is out: its day's quota spent at once, any other failure when it
 * keeps happening (three within an hour). One card a day per model (notifyRecurring: later ones edit it with
 * a count, no ping), and not edited more than hourly. A per-minute limit passes by itself; a spent balance or
 * a refused key is said by the key's own notice (ai-relay.ts noteProviderError).
 */
async function tellFailure(app: App, s: Usable, e: unknown, others: boolean) {
  const { status, body } = e as { status?: number; body?: string };
  const p = app.config.ai.providers.find((x) => x.id === s.provider);
  const kind = status && p ? classifyError(p.kind, status, body ?? "").kind : "other";
  if (kind === "rate" || kind === "quota" || kind === "auth") return;
  const key = choiceKey(s), now = Date.now();
  const recent = [...(failures.get(key) ?? []).filter((t) => now - t < HOUR), now];
  failures.set(key, recent);
  if ((kind !== "daily" && recent.length < 3) || now - (told.get(key) ?? 0) < HOUR) return;
  told.set(key, now);
  const back = kind === "daily" ? resumeAt(app, "daily", now).toLocaleString("zh-CN", { hour12: false, timeZone: app.config.timezone, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }) : "";
  const meanwhile = others ? "先换下一个决策模型；都答不上时" : "这期间";
  const fallback = app.config.ai.decision.fallback === "general" ? "改用通用模型判断（慢一些，花的是通用模型的额度）" : "按各处设置的兜底处理（不再用模型判断）";
  try {
    await notifyHostRecurring(app, `decision-model:${key}`, {
      title: `决策模型「${s.detail}」${kind === "daily" ? "今天的额度用完了" : "接连出错"}`,
      body: [`${(e as Error).message.slice(0, 200)}`, `${back ? `${back} 恢复。` : ""}${meanwhile}${fallback}。要换一个或加一个备用，到 设置 → 后端与模型 → 决策。`].join("\n\n"),
      link: "#/settings?tab=agents&section=decision", urgency: "normal",
    }, { hours: 24 });
  } catch (err) {
    console.warn(`[omem] 没能提醒决策模型出错：${(err as Error).message}`);
  }
}

async function pauseAfter(app: App, s: Usable, e: unknown) {
  const now = Date.now();
  const { status, body, minuteRetriesExhausted } = e as { status?: number; body?: string; minuteRetriesExhausted?: boolean };
  const p = app.config.ai.providers.find((x) => x.id === s.provider);
  if (!status || !p) return now + COOL_MS;
  const c = classifyError(p.kind, status, body ?? "");
  if (minuteRetriesExhausted) c.message = `${c.message} ${MINUTE_LIMIT_EXHAUSTED}`.trim();
  await noteProviderError(app, p.id, status, p.kind === "ark" ? { ...c, code: /^[A-Za-z0-9_.-]{1,80}$/.test(c.code ?? "") ? c.code : "", message: "方舟决策请求未成功" } : c);
  if (c.kind === "daily" || c.kind === "quota" || c.kind === "auth") {
    await markKeyPaused(app, s.provider, s.model, c.kind);
    return null;
  }
  return pauseFor(c.kind, now, (at) => resumeAt(app, "daily", at).getTime()) ?? now + COOL_MS;
}

async function ask(app: App, s: Usable, material: Material, questions: Questions, signal: AbortSignal, media: DecisionMediaInput, single: boolean, deadline: number, opts: DecisionOptions, trial: boolean) {
  const request = { app, deadline, task: opts.task, trial, partial: !single && !!opts.planVotes };
  if (s.provider === "startlux") return startlux({ ...request, provider: s.provider, model: s.model }, material, questions, signal, single);
  const p = app.config.ai.providers.find((x) => x.id === s.provider)!;
  const key = keyOf(p.id, app.home);
  const by = `${p.name || p.id} · ${await modelLabel(s.model)}`;
  const model = p.kind === "cloudflare" ? clefModel(s.model) : s.model;
  const rate = { ...request, provider: p, model };
  if (p.kind === "openai" || p.kind === "openai-compatible") return { answers: await openaiDecide(baseOf(p), key, model, material, questions, signal, single, rate), by };
  if (p.kind === "ark") {
    const url = arkDecisionUrl(p);
    if (!url) throw new Error("方舟决策接口地址无效");
    return { answers: await systemOne(url, { authorization: `Bearer ${key}`, "ark-beta-systemone-api": "true" },
      model, material, questions, signal, { single, rate, ark: true }), by };
  }
  const url = p.kind === "cloudflare" ? `${baseOf(p)}/run/@cf/cloudflare/${model}` : `${baseOf(p)}/v1/systemone`;
  return { answers: await systemOne(url, { authorization: `Bearer ${key}` }, model, material, questions, signal, { single, media, rate }), by };
}

type RateContext = { app: App; provider: Config["ai"]["providers"][number] | "startlux"; model: string; deadline: number; task: string; trial: boolean; partial: boolean };
async function post(url: string, headers: Record<string, string>, body: Record<string, unknown>, signal: AbortSignal, rate: RateContext, ark = false) {
  const encoded = JSON.stringify(body);
  const send = () => fetcher(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: encoded, signal, ...(ark ? { redirect: "error" as const } : {}) });
  const result = await requestModelText(rate.app, rate.provider, rate.model,
    () => estimatedAiTokens(encoded, body, 256), { site: "decision", task: rate.task, signal, deadline: rate.deadline, trial: rate.trial }, send);
  if ("pausedUntil" in result) throw new DecisionCooling(Date.parse(result.pausedUntil));
  const { response: r, text, payload, minuteRetriesExhausted } = result;
  // Refused for the minute with no minute left before the deadline: skipped like a wait that would not fit, not set aside.
  if (!r.ok && minuteRetriesExhausted && Date.now() + AI_MINUTE >= rate.deadline) throw new AiRateLimitWaitExpired();
  if (!r.ok) throw Object.assign(new Error(ark ? `方舟决策接口返回 ${r.status}` : `决策模型返回 ${r.status}：${text.slice(0, 300)}`), { status: r.status, body: text, minuteRetriesExhausted });
  if (payload === undefined) throw new Error(ark ? "方舟决策接口返回的不是 JSON" : `决策模型返回的不是 JSON：${text.slice(0, 200)}`);
  return payload;
}

const best = (probs: Record<string, number>) => Object.entries(probs).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";

function readAnswers<A extends { type?: string }>(questions: Questions, single: boolean, partial: boolean, find: (name: string) => A | undefined, read: (a: A, q: DecisionQuestion) => Answer): Record<string, Answer> {
  const matched = questions.map(([name, q]) => ({ name, q, answer: find(name) }));
  // The legacy single-question API treated an absent answer as a refusal. For a batch,
  // a missing answer is a model error, even if another question was explicitly refused.
  const missing = single || partial ? undefined : matched.find(({ answer }) => !answer);
  if (missing) throw new Error(`决策模型未返回问题「${missing.name}」的答案`);
  return Object.fromEntries(matched.map(({ name, q, answer }) => {
    // 方案里漏答一道题，保留其余原始答案供逐题查看。
    if (partial && (!answer || answer.type === "refusal")) return [name, { choice: "", probabilities: {}, confidence: null }];
    if (!answer || answer.type === "refusal") throw new DecisionRefused("决策模型拒绝回答这个问题");
    const result = read(answer, q);
    if (!single && !result.choice) throw new Error(`决策模型未返回问题「${name}」的答案`);
    return [name, result];
  }));
}

function readYesNo(probability: unknown): Answer {
  const y = Number(probability);
  if (!Number.isFinite(y)) throw new Error("决策模型的回答里没有概率");
  return { choice: y >= 0.5 ? "yes" : "no", probabilities: { yes: y, no: 1 - y }, confidence: null };
}

type OpenAIAnswer = { name?: string; type?: string; probability?: number; choice?: string; probabilities?: { value: string; probability: number }[]; confidence?: number };
async function openaiDecide(base: string, key: string, model: string, material: Material, questions: Questions, signal: AbortSignal, single: boolean, rate: RateContext) {
  const input = typeof material === "string" ? material : [{ role: "user", content: [{ type: "input_json", data: material }] }];
  const items = questions.map(([name, q]) => {
    if (q.type === "score") throw new Error("该决策接口不支持档位评分");
    return q.type === "yesno"
    ? { type: "predicate", name, instructions: q.instructions }
    : { type: "choice", name, instructions: q.instructions, choices: Object.entries(q.options).map(([value, description]) => ({ value, description })) };
  });
  const body = await post(`${base}/decisions`, { authorization: `Bearer ${key}` }, { model, input, questions: items }, signal, rate);
  const answers = (body.answers ?? []) as OpenAIAnswer[];
  if (!Array.isArray(answers)) throw new Error("决策模型的答案不是数组");
  return readAnswers(questions, single, rate.partial, (name) => answers.find((a) => a?.name === name) ?? (single ? answers[0] : undefined), (a, q) => {
    if (q.type === "yesno") return readYesNo(a.probability);
    const probabilities = Object.fromEntries((a.probabilities ?? []).map((x) => [String(x.value), Number(x.probability)]));
    return { choice: String(a.choice ?? best(probabilities)), probabilities, confidence: typeof a.confidence === "number" ? a.confidence : null };
  });
}

type SystemOneAnswer = { type?: string; noul?: number; choice?: string; probabilities?: Record<string, number>; confidence?: number; score?: number };
const isProbability = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
function readArkAnswer(a: SystemOneAnswer, q: DecisionQuestion): Answer {
  const invalid = () => new Error("方舟决策返回无效的答案类型或概率分布");
  if (q.type === "yesno") {
    if (a.type !== "noul" || !isProbability(a.noul)) throw invalid();
    return readYesNo(a.noul);
  }
  if (a.type !== q.type || !a.probabilities || typeof a.probabilities !== "object") throw invalid();
  const options = q.type === "choice" ? Object.keys(q.options) : q.levels.map((_, i) => String(i));
  const probs = a.probabilities;
  if (Object.keys(probs).length !== options.length || options.some((k) => !Object.hasOwn(probs, k) || !isProbability(probs[k]))
      || Math.abs(Object.values(probs).reduce((sum, p) => sum + p, 0) - 1) > 0.01) throw invalid();
  const confidence = isProbability(a.confidence) ? a.confidence : null;
  if (q.type === "choice") {
    if (typeof a.choice !== "string" || !Object.hasOwn(probs, a.choice) || probs[best(probs)] - probs[a.choice] > 1e-6) throw invalid();
    return { choice: a.choice, probabilities: probs, confidence };
  }
  const expected = options.reduce((sum, k) => sum + Number(k) * probs[k], 0);
  if (typeof a.score !== "number" || !Number.isFinite(a.score) || a.score < 0 || a.score > options.length - 1 || Math.abs(a.score - expected) > 0.05) throw invalid();
  return { choice: best(probs), probabilities: probs, confidence, score: a.score };
}
/** Jev's System One shape (TypeSafe, OpenRouter, Clef, StartLux). `model` empty for StartLux. */
async function systemOne(url: string, headers: Record<string, string>, model: string, material: Material, questions: Questions, signal: AbortSignal,
  { single, yesNoAsChoice = false, media = {}, rate, ark = false }: { single: boolean; yesNoAsChoice?: boolean; media?: DecisionMediaInput; rate: RateContext; ark?: boolean }) {
  const items = Object.fromEntries(questions.map(([name, q]) => {
    if (q.type === "choice") return [name, { type: "choice", instructions: q.instructions, criteria: q.options }];
    if (q.type === "score") {
      if (!ark || q.levels.length < 2 || q.levels.length > 10 || q.levels.some((l) => !l.trim())) throw new Error("方舟档位评分需要 2–10 档非空说明");
      return [name, { type: "score", instructions: q.instructions, criteria: q.levels }];
    }
    const o = yesNoOptions(q);
    return [name, yesNoAsChoice
      ? { type: "choice", instructions: q.instructions, criteria: o }
      : { type: "noul", instructions: q.instructions, criteria: { true: o.yes, false: o.no } }];
  }));
  const raw = await post(url, headers, { ...(model ? { model } : {}), state: material, ...media, questions: items }, signal, rate, ark);
  // Cloudflare's REST API wraps the body in {result, success, errors}.
  const body = raw?.answers ? raw : (raw?.result ?? raw);
  const answers = (body?.answers ?? {}) as Record<string, SystemOneAnswer>;
  return readAnswers(questions, single, rate.partial, (name) => Object.hasOwn(answers, name) ? answers[name] : undefined, (a, q) => {
    if (ark) return readArkAnswer(a, q);
    if (a.type === "noul") return readYesNo(a.noul);
    const probabilities = Object.fromEntries(Object.entries(a.probabilities ?? {}).map(([k, v]) => [k, Number(v)]));
    return { choice: String(a.choice ?? best(probabilities)), probabilities, confidence: typeof a.confidence === "number" ? a.confidence : null };
  });
}

async function startlux(rate: RateContext, material: Material, questions: Questions, signal: AbortSignal, single: boolean) {
  const { app } = rate;
  const { judgeDone, judgeUrl } = await import("../../context/sources/judge.ts");
  try {
    const url = await judgeUrl(app, signal);
    // The local server reads `state` as an object of named parts.
    const state = typeof material === "string" ? { material } : material;
    const answers = await systemOne(`${url.replace(/\/$/, "")}/v1/systemone`, {}, "", state, questions, signal, { single, yesNoAsChoice: true, rate });
    return { answers, by: "StartLux-Decision（本机）" };
  } finally {
    judgeDone(app);
  }
}

/** One line for a run or a rule firing: "决策模型（Jev · jev-latest）：是 0.91". */
export function describeDecision(r: DecisionResult, labels: Record<string, string> = { yes: "是", no: "否" }) {
  const p = r.probabilities[r.choice];
  return `决策模型（${r.by}）：${labels[r.choice] ?? r.choice}${Number.isFinite(p) ? ` ${p.toFixed(2)}` : ""}`;
}

export type YesNo = { yes: boolean; reason: string; by: "decision" | "general" };

/**
 * A yes/no judgment that prefers the decision model: used when `preferDecision` and one is
 * configured; otherwise, or when it fails and settings say to fall back, the general model
 * (`general`, the caller's own prompt). With fallback "none" a failure counts as no.
 */
export async function judgeYesNo(
  app: App,
  o: { task: string; preferDecision: boolean; instructions: string; material: string | Record<string, unknown>; yes?: string; no?: string; general: () => Promise<{ yes: boolean; reason: string } | null>; signal?: AbortSignal },
): Promise<YesNo | null> {
  const viaGeneral = async (prefix = "") => {
    const v = await o.general();
    return v ? { ...v, reason: prefix + v.reason, by: "general" as const } : null;
  };
  const replayOf = modelTask(o.task)?.replayOf;
  if (!o.preferDecision || !await decisionReady(app, replayOf ?? o.task)) return viaGeneral();
  try {
    // 回放只在内存中收集分级投票，原任务的判断记录保持原样。
    const r = await decide(app, o.material, { type: "yesno", instructions: o.instructions, yes: o.yes, no: o.no },
      { task: o.task, signal: o.signal, ...(replayOf && { planVotes: [] }) });
    if (r) return { yes: r.choice === "yes", reason: describeDecision(r), by: "decision" };
  } catch (e) {
    const why = (e as Error).message.slice(0, 200);
    if (app.config.ai.decision.fallback === "general") return viaGeneral(`决策模型出错（${why}），改用通用模型：`);
    if (replayOf) return null;
    return { yes: false, reason: `决策模型出错（${why}），按否处理`, by: "decision" };
  }
  return viaGeneral();
}
