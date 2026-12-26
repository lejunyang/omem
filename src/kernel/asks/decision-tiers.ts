import { seqMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { tx, dbTurn } from "../../core/db.ts";
import { newId, now } from "../../core/util.ts";
import type { DecisionChoice } from "../agent/ai/ai-keys.ts";
import { AiRateLimitWaitExpired } from "../agent/ai/ai-rate-limit.ts";
import { capMaterial, DECISION_SCENES, recordDecision, sceneThreshold } from "./decision-log.ts";
import { DecisionCooling, type DecisionOptions, type DecisionQuestion, type DecisionResult } from "./decision.ts";

const BACKGROUND_TIMEOUT = 10 * 60_000;
type Questions = [string, DecisionQuestion][];
type Answers = Record<string, DecisionResult>;
type Answer = DecisionResult & { confidence: number };
type Vote = { answer: Answer; tier: number; shadow: boolean };

/** 同票时按配置顺序选。any 先看有没有人认为可以打住。 */
function agreeOn(answers: Answer[], count: number, agree: "all" | "majority" | "any", stop?: string) {
  const required = agree === "any" ? 1 : agree === "majority" ? Math.floor(answers.length / 2) + 1 : count;
  const groups = new Map<string, Answer[]>();
  for (const answer of answers) {
    const group = groups.get(answer.choice) ?? [];
    group.push(answer);
    groups.set(answer.choice, group);
  }
  const preferred = stop && agree === "any" ? groups.get(stop) : undefined;
  const votes = preferred ?? [...groups.values()].find(group => group.length >= required);
  return votes?.reduce((a, b) => b.confidence < a.confidence ? b : a);
}

/** 一次请求仍可带多道题。下一级只问还没定下来的题，每题用自己的场景和门槛。 */
export async function decideByTier(app: App, material: string | Record<string, unknown>, questions: Questions, opts: DecisionOptions,
  route: string[], ask: (model: DecisionChoice, pending: Questions, timeoutMs: number, tier: number, shadow: boolean) => Promise<Answers | null>): Promise<Answers | null> {
  const deadline = Date.now() + (opts.timeoutMs ?? BACKGROUND_TIMEOUT);
  const batch = await seqMap(questions, async ([name, question]) => {
    const extra = opts.alsoAsk?.get(name);
    const { scene, ref, sources, userId } = opts.scenes?.[name] ?? { scene: extra?.scene, ref: opts.ref, userId: extra?.userId };
    const preset = scene && (extra || !opts.planVotes);
    const stop = typeof opts.stop === "function" ? undefined : preset ? DECISION_SCENES[scene].risky
      : extra ? undefined : opts.main && name !== opts.main ? "no" : opts.stop;
    const threshold = preset ? await sceneThreshold(app, scene, userId ?? null) : opts.threshold ?? 0;
    return { name, question, scene, ref, sources, stop, threshold, votes: [] as Vote[] };
  });
  const results: Answers = Object.create(null);
  const shadows: Promise<unknown>[] = [];
  let cooling: DecisionCooling | undefined, failed: PromiseRejectedResult | undefined;
  for (const [index, name] of route.entries()) {
    if (opts.signal?.aborted) break;
    const timeout = deadline - Date.now();
    if (timeout <= 0) break;
    const { models, agree, shadow = [] } = app.config.ai.decision.tiers![name];
    const pending = batch.filter(q => !results[q.name]);
    const entries: Questions = pending.map(q => [q.name, q.question]);
    const poll = async (models: DecisionChoice[], shadow: boolean) => {
      const replies = await Promise.allSettled(models.map(model => dbTurn(() => ask(model, entries, timeout, index + 1, shadow))));
      for (const reply of replies) {
        if (reply.status !== "fulfilled" || !reply.value) continue;
        for (const q of pending) {
          const r = reply.value[q.name];
          // 场景的门槛一向看所选项的概率。是非题只返回概率，没有单独的 confidence。
          const confidence = q.scene ? r.probabilities[r.choice] : r.confidence ?? r.probabilities[r.choice];
          q.votes.push({ answer: { ...r, confidence }, tier: index + 1, shadow });
        }
      }
      return replies;
    };
    const voting = poll(models, false);
    if (shadow.length) shadows.push(poll(shadow, true));
    const replies = await voting;
    // 所有可用模型都暂停时，仍让调用方走原有的限流处理。
    if (replies.every(r => r.status === "rejected" ? r.reason instanceof DecisionCooling : !r.value)) {
      const pauses = replies.flatMap(r => r.status === "rejected" ? [r.reason as DecisionCooling] : []);
      cooling = pauses.sort((a, b) => a.until - b.until)[0];
      break;
    }
    const timedOut = replies.some(r => r.status === "rejected"
      && (r.reason instanceof AiRateLimitWaitExpired || r.reason.name === "TimeoutError"));
    for (const q of pending) {
      const answers = q.votes.filter(v => v.tier === index + 1 && !v.shadow && (!opts.planVotes || v.answer.choice)).map(v => v.answer);
      const answer = agreeOn(answers, models.length, agree, q.stop);
      if (!answer) continue;
      const stop = typeof opts.stop === "function" ? opts.stop(answer)
        : !q.stop || (answer.choice === q.stop && answer.confidence >= q.threshold);
      // 末级把握不足时，由场景或判断方案按自己的门槛处理。
      if (stop || (index === route.length - 1 && (q.scene || opts.planVotes || answer.choice !== q.stop))) results[q.name] = answer;
    }
    if (replies.every(r => r.status === "rejected" || !r.value)) failed = replies.find(r => r.status === "rejected");
    // 方案已经判完时，不为顺带问的处理选项单独再发请求。
    if (timedOut || replies.every(r => r.status === "rejected" || !r.value) || batch.every(q => results[q.name] || opts.alsoAsk?.has(q.name))) break;
  }

  // 同一题的原始回答一起落库。整批没能交给调用方时，保留答案但不标采用。
  await Promise.all(shadows);
  const complete = !opts.signal?.aborted && (opts.main ? !!results[opts.main] : batch.every(q => results[q.name]));
  // 方案要把所有题记到同一组，和原模型池共用记录逻辑。
  if (opts.planVotes) {
    for (const q of batch) for (const vote of q.votes) opts.planVotes.push({ name: q.name, ...vote });
    if (cooling && opts.scenes && (!opts.main || !complete)) throw cooling;
    // 没有场景的方案自己定模型都答不上时怎么办，要知道原因。
    if (!opts.scenes && !complete && (cooling || failed)) throw cooling ?? failed!.reason;
    return complete ? results : null;
  }
  const snapshot = capMaterial(material), at = now();
  await tx(app.db, async () => {
    for (const q of batch) {
      const group = newId("dg");
      for (const { answer, tier, shadow } of q.votes) {
        const adopted = complete && results[q.name] === answer;
        const row = await recordDecision(app, q.scene, q.question, snapshot, answer, q, undefined,
          { group, at, task: opts.task, name: opts.scenes ? q.name : opts.task, tier, shadow, adopted, stop: q.stop, threshold: q.threshold });
        if (adopted) answer.id = row.id;
      }
    }
  });
  opts.signal?.throwIfAborted();
  if (cooling) throw cooling;
  return complete ? results : null;
}
