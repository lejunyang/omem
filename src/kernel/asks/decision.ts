import type { App } from "../../core/app.ts";
import { DecisionCooling, decisionPause } from "./decision-pause.ts";
import { notifyHostRecurring } from "./notify.ts";
import { modelLabel } from "../agent/ai/model-names.ts";
import { classifyError, pauseFor } from "../agent/ai/ai-errors.ts";
import { noteProviderError, resumeAt } from "../agent/ai/ai-relay.ts";
import { AI_MINUTE, AiRateLimitWaitExpired } from "../agent/ai/ai-rate-limit.ts";
import { estimatedAiTokens, MINUTE_LIMIT_EXHAUSTED, requestWithAiLimit, settleAiUsage } from "../agent/ai/ai-request.ts";
import type { Config } from "../../core/config.ts";
import { DecisionPilotDenied, type DecisionPilot } from "../agent/ai/pilot-send.ts";
import type { PilotReadInput } from "../agent/ai/pilot-registry.ts";
import { decisionMeter, type DecisionCandidate, type DecisionMeterContext, type DecisionWire } from "./decision-meter.ts";
import { nativeDecisionTransport, singleHopDecisionTransport, type DecisionSent, type DecisionTransport } from "./decision-transport.ts";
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
export type DecisionResult = { choice: string; probabilities: Record<string, number>; confidence: number | null; score?: number; by: string };
export class DecisionRefused extends Error {}
/** Pictures, sound or video to judge along with the material: data URLs (`data:image/png;base64,…`). */
export type DecisionMediaInput = Partial<Record<DecisionMedia, string[]>>;

type Fetch = typeof fetch;
let syntheticTransport: DecisionTransport | null = null;
/** Tests replace the network. */
export function setDecisionFetchForTests(f: Fetch | null) {
  syntheticTransport = f ? (url, init) => f(url, init) : null;
}
/** Tests with a synthetic transport explicitly say when a body went out, not when a promise started. */
export function setDecisionTransportForTests(f: DecisionTransport | null) {
  syntheticTransport = f;
}

/** Whether a decision model is configured and usable now. */
export function decisionReady(app: App) {
  return categoryStatus(app.config, "decision", app.home).ready;
}

const MEDIA_LABEL: Record<DecisionMedia, string> = { images: "图片", audio: "音频", videos: "视频" };
const yesNoOptions = (q: Extract<DecisionQuestion, { type: "yesno" }>) => ({ yes: q.yes || "是", no: q.no || "否" });

type Usable = CategoryStatus & DecisionChoice;
type Material = string | Record<string, unknown>;
type Questions = [string, DecisionQuestion][];
type Answer = Omit<DecisionResult, "by">;
export type DecisionOptions = { timeoutMs?: number; signal?: AbortSignal; media?: DecisionMediaInput; only?: DecisionChoice; probe?: boolean; meter?: DecisionMeterContext };
const MAX_QUESTIONS = 8;

/** A decision model that just failed is asked after the others for this long, not first on every call. */
const COOL_MS = 5 * 60_000;
const down = new Map<string, number>();
const choiceKey = (c: DecisionChoice) => `${c.provider}\n${c.model}`;
/** The owner checked a key and it works: its decision models are asked in their usual place again. */
export function clearDecisionPause(provider: string) {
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
export function decisionOrder(app: App, rand: () => number = Math.random): Usable[] {
  const ready = decisionStatuses(app.config, app.home).filter((s) => s.ready);
  let order = ready;
  if (app.config.ai.decision.pick === "random" && ready.length > 1) {
    const first = ready[Math.min(ready.length - 1, Math.floor(rand() * ready.length))];
    order = [first, ...ready.filter((s) => s !== first)];
  }
  const t = Date.now();
  const isDown = (s: Usable) => (down.get(choiceKey(s)) ?? 0) > t;
  return [...order.filter((s) => !isDown(s)), ...order.filter(isDown)];
}

/**
 * Ask the decision model. `material` is what to judge (text, or an object of named parts); null when
 * no decision model is configured. With several configured, one that fails or refuses is passed over
 * and the next is asked; throws when none of them answers. `only`: ask this one and no other (trying
 * one out from settings, whether or not it is among the configured ones).
 */
export async function decide(app: App, material: Material, q: DecisionQuestion, opts: DecisionOptions = {}): Promise<DecisionResult | null> {
  return (await decideQuestions(app, material, [["q", q]], opts, true))?.q ?? null;
}

/**
 * Opt-in trusted host entry. The approved packet and credential both come from that host, never
 * from caller material, the global decision defaults, or a historical run. No automatic fallback.
 */
export async function decideRegisteredArk(app: App, pilot: DecisionPilot, ref: PilotReadInput, signal?: AbortSignal): Promise<DecisionResult> {
  const ready = pilot.prepare(app, ref);
  const remaining = ready.deadline - Date.now();
  if (remaining <= 0) throw new DecisionPilotDenied();
  const combined = AbortSignal.any([ready.signal, AbortSignal.timeout(Math.min(remaining, 30_000)), ...(signal ? [signal] : [])]);
  const { key, model, material, question, provider } = ready.packet;
  const answers = await systemOne(ready.url, { authorization: `Bearer ${key}`, "ark-beta-systemone-api": "true" },
    model, material, [["q", question]], combined, { single: true, ark: true,
      rate: { app, model, provider, deadline: Math.min(ready.deadline, Date.now() + 30_000),
        pilot: { arm: ready.arm, registeredAccount: ready.registeredAccount } } });
  return { ...answers.q, by: modelLabel(model) };
}

/** Ask every named question against the same material. Never mix answers from different models. */
export async function decideMany(app: App, material: Material, questions: Record<string, DecisionQuestion>, opts: DecisionOptions = {}): Promise<Record<string, DecisionResult> | null> {
  const entries = Object.entries(questions);
  if (entries.length > MAX_QUESTIONS) throw new Error(`一次最多问 ${MAX_QUESTIONS} 个决策问题`);
  if (!entries.length) return {};
  return decideQuestions(app, material, entries, opts, false);
}

async function decideQuestions(app: App, material: Material, questions: Questions, opts: DecisionOptions, single: boolean): Promise<Record<string, DecisionResult> | null> {
  const order = opts.only ? [decisionStatus(app.config, opts.only, app.home)].filter((s) => s.ready) : decisionOrder(app);
  if (!order.length) return null;
  const media = Object.fromEntries(Object.entries(opts.media ?? {}).filter(([, v]) => v?.length)) as DecisionMediaInput;
  // Judging without the picture would answer a different question: only the ones that read it are asked.
  const wanted = Object.keys(media) as DecisionMedia[];
  const score = questions.some(([, q]) => q.type === "score");
  const capable = score ? order.filter((s) => app.config.ai.providers.some((p) => p.id === s.provider && p.kind === "ark")) : order;
  if (!capable.length) throw new Error("已配置的决策模型不支持档位评分");
  const able = capable.filter((s) => wanted.every((k) => s.media?.includes(k)));
  if (!able.length) throw new Error(`决策模型（${order.map((s) => s.detail).join("、")}）不读${wanted.filter((k) => !order.some((s) => s.media?.includes(k))).map((k) => MEDIA_LABEL[k]).join("、") || wanted.map((k) => MEDIA_LABEL[k]).join("、")}`);
  // With others to fall back on, a hung one is not waited out in full.
  const each = able.length > 1 ? Math.min(opts.timeoutMs ?? 30_000, 15_000) : (opts.timeoutMs ?? 30_000);
  const passed: string[] = [];
  let last: unknown;
  const cooling: DecisionCooling[] = [];
  const meter = decisionMeter(app, questions.length, opts.meter, opts.probe);
  for (const [index, s] of able.entries()) {
    let attempt: DecisionCandidate | undefined;
    const provider = app.config.ai.providers.find(p => p.id === s.provider);
    if (provider && s.provider !== "startlux") attempt = meter(provider.kind, index + 1);
    try {
      const deadline = Date.now() + each;
      const { answers, by } = await ask(app, s, material, questions, AbortSignal.any([AbortSignal.timeout(each), ...(opts.signal ? [opts.signal] : [])]), media, single, deadline, attempt);
      if (!opts.probe) down.delete(choiceKey(s));
      const via = passed.length ? `${by}；${passed.join("、")}没答上，换了一个` : by;
      return Object.fromEntries(Object.entries(answers).map(([name, answer]) => [name, { ...answer, by: via }]));
    } catch (e) {
      if (opts.signal?.aborted) throw e;
      attempt?.rejected(e instanceof DecisionRefused ? "refused" : "invalid-reply");
      passed.push(s.detail);
      if (e instanceof AiRateLimitWaitExpired) continue;
      if (e instanceof DecisionCooling) { cooling.push(e); continue; }
      last = e;
      // A refusal is about this question; anything else about the model: keep it out of the way for a
      // while, as long as the kind of error says (a per-minute limit a minute, a daily one till midnight,
      // spent credit a day or until the key is checked again; core/ai-errors.ts).
      if (!opts.probe && !(e instanceof DecisionRefused)) {
        down.set(choiceKey(s), pauseAfter(app, s, e));
        tellFailure(app, s, e, able.length > 1);
      }
    }
  }
  // Only this typed result proves *every* applicable candidate was held. A mixed failure stays unknown.
  if (cooling.length === able.length) throw new DecisionCooling(Math.min(...cooling.map(e => e.until)));
  throw last ?? new AiRateLimitWaitExpired();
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
function tellFailure(app: App, s: Usable, e: unknown, others: boolean) {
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
    notifyHostRecurring(app, `decision-model:${key}`, {
      title: `决策模型「${s.detail}」${kind === "daily" ? "今天的额度用完了" : "接连出错"}`,
      body: [`${(e as Error).message.slice(0, 200)}`, `${back ? `${back} 恢复。` : ""}${meanwhile}${fallback}。要换一个或加一个备用，到 设置 → 后端与模型 → 决策。`].join("\n\n"),
      link: "#/settings?tab=agents&section=decision", urgency: "normal",
    }, { hours: 24 });
  } catch (err) {
    console.warn(`[omem] 没能提醒决策模型出错：${(err as Error).message}`);
  }
}

function pauseAfter(app: App, s: Usable, e: unknown) {
  const now = Date.now();
  const { status, body, minuteRetriesExhausted } = e as { status?: number; body?: string; minuteRetriesExhausted?: boolean };
  const p = app.config.ai.providers.find((x) => x.id === s.provider);
  if (!status || !p) return now + COOL_MS;
  const c = classifyError(p.kind, status, body ?? "");
  if (minuteRetriesExhausted) c.message = `${c.message} ${MINUTE_LIMIT_EXHAUSTED}`.trim();
  noteProviderError(app, p.id, status, p.kind === "ark" ? { ...c, code: /^[A-Za-z0-9_.-]{1,80}$/.test(c.code ?? "") ? c.code : "", message: "方舟决策请求未成功" } : c);
  return pauseFor(c.kind, now, (at) => resumeAt(app, "daily", at).getTime()) ?? now + COOL_MS;
}

async function ask(app: App, s: Usable, material: Material, questions: Questions, signal: AbortSignal, media: DecisionMediaInput, single: boolean, deadline: number, meter?: DecisionCandidate) {
  if (s.provider === "startlux") return startlux(app, material, questions, signal, single);
  const p = app.config.ai.providers.find((x) => x.id === s.provider)!;
  const key = keyOf(p.id, app.home);
  const by = `${p.name || p.id} · ${modelLabel(s.model)}`;
  const model = p.kind === "cloudflare" ? clefModel(s.model) : s.model;
  const rate = { app, provider: p, model, deadline, meter };
  if (p.kind === "openai") return { answers: await openaiDecide(baseOf(p), key, model, material, questions, signal, single, rate), by };
  if (p.kind === "ark") {
    const url = arkDecisionUrl(p);
    if (!url) throw new Error("方舟决策接口地址无效");
    return { answers: await systemOne(url, { authorization: `Bearer ${key}`, "ark-beta-systemone-api": "true" },
      model, material, questions, signal, { single, rate, ark: true }), by };
  }
  const url = p.kind === "cloudflare" ? `${baseOf(p)}/run/@cf/cloudflare/${model}` : `${baseOf(p)}/v1/systemone`;
  return { answers: await systemOne(url, { authorization: `Bearer ${key}` }, model, material, questions, signal, { single, media, rate }), by };
}

type RateContext = { app: App; provider: Config["ai"]["providers"][number]; model: string; deadline: number; meter?: DecisionCandidate; pilot?: Pick<ReturnType<DecisionPilot["prepare"]>, "registeredAccount" | "arm"> };
async function post(url: string, headers: Record<string, string>, body: Record<string, unknown>, signal: AbortSignal, rate?: RateContext, ark = false) {
  const encoded = JSON.stringify(body);
  // Registered member pilots have their own authority and admission; never borrow the host key's cooldown.
  const pause = rate && !rate.pilot && headers.authorization ? decisionPause(rate.app, rate.provider.id, rate.provider.kind, url, rate.model, headers.authorization) : undefined;
  pause?.check(); // Before a potentially long minute queue; before() checks again on admission.
  let wire: DecisionWire | undefined;
  const currentWire = () => wire;
  let sentCalls = 0;
  const send = async () => {
    const retry = sentCalls++;
    wire = undefined;
    try {
      const init: RequestInit = { method: "POST", headers: { "content-type": "application/json", ...headers }, body: encoded, signal, ...(ark ? { redirect: "error" as const } : {}) };
      const sent: DecisionSent = () => wire = rate?.meter?.sent(retry, signal);
      if (rate?.pilot) {
        signal.throwIfAborted();
        if (Date.now() >= rate.deadline) throw new DecisionPilotDenied();
        rate.pilot.arm(signal); // Durable reserve + arm commit synchronously before touching the transport.
        if (Date.now() >= rate.deadline) throw new DecisionPilotDenied();
        signal.throwIfAborted();
      }
      const transport = syntheticTransport ?? (rate?.pilot ? singleHopDecisionTransport : nativeDecisionTransport);
      if (rate && pause) pause.before(rate.deadline);
      const response = await transport(url, init, sent);
      // A fake transport can omit headers; real Undici already reports them per request (including redirects).
      currentWire()?.headers(response.status);
      return response;
    } catch (e) { currentWire()?.failed(); throw e; }
  };
  try {
    const { response: r, errorText, settle, minuteRetriesExhausted } = rate
      ? await requestWithAiLimit(rate.app, rate.provider, rate.model, () => estimatedAiTokens(encoded, body, 256), { signal, deadline: rate.deadline, onRefused: pause?.refused, ...(rate.pilot ? { singleAttempt: true, registeredAccount: rate.pilot.registeredAccount } : {}) }, send)
      : { response: await send() };
    let text: string;
    try { text = errorText ?? await r.text(); }
    catch (e) { currentWire()?.failed(); if (!r.ok) pause?.refused(r, ""); throw e; }
    if (!r.ok && errorText === undefined) pause?.refused(r, text);
    // Refused for the minute with no minute left before the deadline: skipped like a wait that would not fit, not set aside.
    if (!r.ok && minuteRetriesExhausted && rate && Date.now() + AI_MINUTE >= rate.deadline) throw new AiRateLimitWaitExpired();
    if (!r.ok) throw Object.assign(new Error(ark ? `方舟决策接口返回 ${r.status}` : `决策模型返回 ${r.status}：${text.slice(0, 300)}`), { status: r.status, body: text, minuteRetriesExhausted });
    try {
      const payload = JSON.parse(text);
      settleAiUsage(settle, payload);
      currentWire()?.usage(payload);
      return payload;
    } catch {
      throw new Error(ark ? "方舟决策接口返回的不是 JSON" : `决策模型返回的不是 JSON：${text.slice(0, 200)}`);
    }
  } finally { pause?.finish(); }
}

const best = (probs: Record<string, number>) => Object.entries(probs).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";

function readAnswers<A extends { type?: string }>(questions: Questions, single: boolean, find: (name: string) => A | undefined, read: (a: A, q: DecisionQuestion) => Answer): Record<string, Answer> {
  const matched = questions.map(([name, q]) => ({ name, q, answer: find(name) }));
  // The legacy single-question API treated an absent answer as a refusal. For a batch,
  // a missing answer is a model error, even if another question was explicitly refused.
  const missing = single ? undefined : matched.find(({ answer }) => !answer);
  if (missing) throw new Error(`决策模型未返回问题「${missing.name}」的答案`);
  return Object.fromEntries(matched.map(({ name, q, answer }) => {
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
  return readAnswers(questions, single, (name) => answers.find((a) => a?.name === name) ?? (single ? answers[0] : undefined), (a, q) => {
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
  { single, yesNoAsChoice = false, media = {}, rate, ark = false }: { single: boolean; yesNoAsChoice?: boolean; media?: DecisionMediaInput; rate?: RateContext; ark?: boolean }) {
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
  return readAnswers(questions, single, (name) => Object.hasOwn(answers, name) ? answers[name] : undefined, (a, q) => {
    if (ark) return readArkAnswer(a, q);
    if (a.type === "noul") return readYesNo(a.noul);
    const probabilities = Object.fromEntries(Object.entries(a.probabilities ?? {}).map(([k, v]) => [k, Number(v)]));
    return { choice: String(a.choice ?? best(probabilities)), probabilities, confidence: typeof a.confidence === "number" ? a.confidence : null };
  });
}

async function startlux(app: App, material: Material, questions: Questions, signal: AbortSignal, single: boolean) {
  const { judgeDone, judgeUrl } = await import("../../context/sources/judge.ts");
  try {
    const url = await judgeUrl(app);
    // The local server reads `state` as an object of named parts.
    const state = typeof material === "string" ? { material } : material;
    const answers = await systemOne(`${url.replace(/\/$/, "")}/v1/systemone`, {}, "", state, questions, signal, { single, yesNoAsChoice: true });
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
  o: { preferDecision: boolean; instructions: string; material: string | Record<string, unknown>; yes?: string; no?: string; general: () => Promise<{ yes: boolean; reason: string } | null>; signal?: AbortSignal },
): Promise<YesNo | null> {
  const viaGeneral = async (prefix = "") => {
    const v = await o.general();
    return v ? { ...v, reason: prefix + v.reason, by: "general" as const } : null;
  };
  if (!o.preferDecision || !decisionReady(app)) return viaGeneral();
  try {
    const r = await decide(app, o.material, { type: "yesno", instructions: o.instructions, yes: o.yes, no: o.no }, { signal: o.signal });
    if (r) return { yes: r.choice === "yes", reason: describeDecision(r), by: "decision" };
  } catch (e) {
    const why = (e as Error).message.slice(0, 200);
    if (app.config.ai.decision.fallback === "general") return viaGeneral(`决策模型出错（${why}），改用通用模型：`);
    return { yes: false, reason: `决策模型出错（${why}），按否处理`, by: "decision" };
  }
  return viaGeneral();
}
