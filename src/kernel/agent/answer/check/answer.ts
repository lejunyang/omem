// 最后的回答也是一条途径：发给人之前先查，没过就请写它的那个会话重写一遍。docs/v2/kernel/output-check.md 第 5 节。
import { now, untilAbort } from "../../../../core/util.ts";
import type { RunContext } from "../../../runs/handlers.ts";
import { quietSet } from "../../run/profiles.ts";
import { stoppedMeanwhile } from "../../run/runs.ts";
import { MAX_RETURNS, factsProblem, problemList } from "./calls.ts";
import { extraFacts } from "./facts.ts";
import type { Problem } from "./judge.ts";
import { ANSWER, pickFor, review, type Picked } from "./outputs.ts";
import { addCheck, noteRevised, returnedCount, settleCheck } from "./store.ts";

/** 重写最多等这么久，到点就用原来的：有人在等。 */
const REWRITE_MS = 45_000;
/** 到点叫停以后，等它停下来的时间：同一个会话的下一轮要接得上。 */
const STOP_MS = 5000;
type Ctx = Pick<RunContext, "app" | "run" | "event" | "signal">;
/** 在原来的会话里再跑一轮，返回它写的回答。 */
type Rewrite = (prompt: string, signal: AbortSignal) => Promise<string>;

/** 这次的回答要不要查；Agent 选择不说的没有回答。 */
export const answerPick = async (ctx: Ctx) => await quietSet(ctx.app, ctx.run.id) ? null : await pickFor(ctx.app, ctx.run.id, ANSWER);

/** 返回要发出去的那一版：没有问题、只记不改、没改成的都是原来的。 */
export async function checkAnswer(ctx: Ctx, picked: Picked, answer: string, rewrite: Rewrite): Promise<string> {
  const { app, run: { id } } = ctx, at = now(), found = await review(app, answer, picked, id);
  if (!found) return answer;
  const { problems, answers } = found;
  const back = problems.length > 0 && picked.mode === "revise" && await returnedCount(app, id) < MAX_RETURNS;
  // 改完才记：中途重启的话，下一次启动从头再来。
  const record = async (outcome: "passed" | "noted" | "returned") => ({ at, id: await addCheck(app, {
    run_id: id, at, output: ANSWER.output, target: "", template: picked.template.id, audience: picked.audience?.id, mode: picked.mode, text: answer, problems, answers, outcome,
  }) });
  if (!back) {
    await record(problems.length ? "noted" : "passed");
    return answer;
  }
  ctx.event("status", { text: `回答先不发，退回改一次写法：${problems.map(p => p.text).join("；")}` });
  const revised = await inTime(ctx, signal => rewrite(rewriteNote(problems), signal));
  const extra = await extraFacts(app, [id], answer, revised), quiet = await quietSet(app, id);
  const after = revised ? await review(app, revised, picked, id) : null;
  const check = await record("returned");
  if (revised) await noteRevised(app, check.id, revised, [...after?.problems ?? [], ...factsProblem(extra)]);
  if (quiet) {
    await settleCheck(app, check, "dropped");
    return revised || answer;
  }
  const use = !!revised && !extra.length;
  if (extra.length) ctx.event("status", { text: `改后的多出了原来没有、也没查到过的内容（${extra.join("、")}），用原来的` });
  await settleCheck(app, check, use ? "revised" : "original");
  return use ? revised : answer;
}

/** 请写它的那个会话重写一遍。`sent`：原来那一版已经发出去了；`gaps`：前面还列了要补的内容，两样一起改。 */
export const rewriteNote = (problems: Problem[], { sent = false, gaps = false } = {}) => `你刚才的回答${sent ? "已经发出去了" : "还没有发出去"}，写法上这几条没做到：
${problemList(problems)}

${gaps ? "上面要补的内容和这几条一起改" : "按这几条改一遍"}，直接写出改好的完整回答${sent ? "，会作为新的一版接着发出去" : ""}。${gaps ? "除了要补的，" : ""}事实、数字、链接和引用照原来的，不要加新的；${gaps ? "" : "不用再查，也"}不用说改了什么。`;

/** 没改成（出错、到点）返回空的；运行被取消、服务要重启时照常抛出去。 */
async function inTime(ctx: Ctx, work: (signal: AbortSignal) => Promise<string>) {
  const late = new AbortController(), timer = setTimeout(() => late.abort(), REWRITE_MS);
  const signal = AbortSignal.any([ctx.signal, late.signal]);
  let turn!: Promise<string>;
  try {
    return (await untilAbort(signal, () => turn = work(signal))).trim();
  } catch (e) {
    if (ctx.signal.aborted || await stoppedMeanwhile(e, ctx.signal)) throw e;
    if (late.signal.aborted) await Promise.race([turn.catch(() => {}), new Promise(done => setTimeout(done, STOP_MS))]);
    ctx.event("status", { text: late.signal.aborted ? `重写超过 ${REWRITE_MS / 1000} 秒，用原来的回答` : `重写时出错（${(e as Error).message}），用原来的回答` });
    return "";
  } finally { clearTimeout(timer); }
}
