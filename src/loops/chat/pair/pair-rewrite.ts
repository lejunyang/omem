// 改稿：回答定稿以后按这一轮的消息模板和“给谁看”查写法，没过就请写它的那个会话再写一版。怎么查、怎么记用输出检查那一套
// （src/kernel/agent/answer/check/，docs/v2/kernel/output-check.md 第 6 节）；什么时候起补答、怎么停在 pair-scout.ts。
import type { App } from "../../../core/app.ts";
import type { PairRewriteSettings } from "../../../core/config.ts";
import { all, run } from "../../../core/db.ts";
import { HttpError, json, now, untilAbort } from "../../../core/util.ts";
import { similarity } from "../../../context/shared/text-quality.ts";
import { factsProblem } from "../../../kernel/agent/answer/check/calls.ts";
import { extraFacts } from "../../../kernel/agent/answer/check/facts.ts";
import type { Problem } from "../../../kernel/agent/answer/check/inspect.ts";
import type { Verdict } from "../../../kernel/agent/answer/check/judge.ts";
import { ANSWER, pickFor, review, type Picked } from "../../../kernel/agent/answer/check/outputs.ts";
import { addCheck, noteRevised, PAIR_REWRITE, preferCheck, rewrittenCheck, settleCheck } from "../../../kernel/agent/answer/check/store.ts";
import { getRun, runUser, type RunContext } from "../../../kernel/agent/run/runs.ts";
import type { AnswerVersion } from "../../../kernel/channels/answer-versions.ts";
import { extend } from "../../../kernel/modules/extension-points.ts";
import { PAIR_LABELS } from "./pair-labels.ts";

/** 回答下面那一行和运行记录里写的。`show`：两版都发，还是只发最终那一版。 */
export type RewriteShown = { checkId: string; show: PairRewriteSettings["show"]; result: "running" | AnswerVersion; why: string };
/** 没过、要重写的那一次。 */
export type Rewrite = RewriteShown & { at: string; problems: Problem[]; picked: Picked };

/** 查一遍回答，不管模板的 `check` 写了什么。过了的只留记录；没有模板、太短的不查。 */
export async function checkWriting(ctx: RunContext, show: Rewrite["show"], answer: string): Promise<Rewrite | undefined> {
  const { app, run: { id } } = ctx, picked = pickFor(app, id, ANSWER, true);
  if (!picked) return;
  const at = now(), found = await untilAbort(ctx.signal, () => review(app, answer, picked, id));
  if (!found) return;
  const { problems, answers } = found;
  // 没过的先记成用了原来那一版，新版真的发出去再改：中途重启也对得上。
  const checkId = addCheck(app, { run_id: id, at, output: ANSWER.output, target: PAIR_REWRITE, template: picked.template.id, audience: picked.audience?.id,
    mode: picked.mode, text: answer, problems, answers, outcome: problems.length ? "original" : "passed" });
  return problems.length ? { checkId, at, show, result: "running", why: whyLine(problems, answers), problems, picked } : undefined;
}

/** 给人看的一句：没过的是什么。 */
const whyLine = (problems: Problem[], answers: Verdict[]) => [
  ...problems.filter(p => p.rule !== "question").map(p => p.rule === "code" ? `第一句带了 ${p.words!.length} 个代码名` : p.text),
  ...answers.filter(a => a.failed).map(a => `“${a.ask.replace(/[？?]$/, "")}”没做到`),
].join("；");

/** 改好的这一版能不能用，结果记下来。`runId` 是回答那一轮，`ctx` 是重写这一轮；`given` 是另外递给它的材料，空的就是只改写法。
 * 有材料时本来就要补内容，多出来的数字只记不拦：不然检查查出的缺口会跟着一起丢掉。 */
export async function acceptRewrite(ctx: RunContext, w: Rewrite, runId: string, before: string, after: string, given: string) {
  const { app } = ctx, extra = extraFacts(app, [runId, ctx.run.id], before, after, given), again = await review(app, after, w.picked, runId);
  noteRevised(app, w.checkId, after, [...again?.problems ?? [], ...factsProblem(extra)]);
  // 两版摆在一起才怕一样；只发一版、或者还补了内容时，改动小也算改好了。
  const why = !given && extra.length ? `多出了原来没有、也没查到过的内容（${extra.join("、")}）` : !given && w.show === "both" && nearlySame(before, after) ? "和原来几乎一样" : "";
  if (why) ctx.event("status", { text: `改好的一版没有用：${why}` });
  return !why;
}
/** 开头一样，用的字也几乎一样。只比用字的话，把结论提到前面也会算一样。 */
function nearlySame(a: string, b: string) {
  const start = (text: string) => text.replace(/[^\p{L}\p{N}]/gu, "").slice(0, 40);
  return start(a) === start(b) && similarity(a, b) > 0.95;
}

/** 有了结果。`sent` 为假：回答还没发就停了，一版也没有发出去。 */
export function endRewrite(app: App, w: Rewrite, result: AnswerVersion, sent = true) {
  w.result = result;
  settleCheck(app, { id: w.checkId, at: w.at }, sent ? result : "dropped");
}

type Version = { id: string; meta: { interim?: boolean; replacedBy?: string; pairing?: { rewrite?: RewriteShown }; pairRewrite?: { checkId: string; of: string; preferred?: string } } };
/** 这一次的两条消息，都在查完以后不久。 */
function versions(app: App, conversationId: string, { checkId, at }: Pick<Rewrite, "checkId" | "at">) {
  const said = all<{ id: string; meta: string }>(app.db, "select id, meta from messages where conversation_id = ? and role = 'assistant' and created_at >= ? order by created_at limit 20", conversationId, at)
    .map((m): Version => ({ id: m.id, meta: json(m.meta, {}) }));
  return {
    original: said.find(m => !m.meta.interim && !m.meta.pairRewrite && m.meta.pairing?.rewrite?.checkId === checkId),
    revised: said.find(m => m.meta.pairRewrite?.checkId === checkId),
  };
}
export const originalVersion = (app: App, conversationId: string, w: Rewrite) => versions(app, conversationId, w).original?.id;

/** 两版只算一次回答：换下的那条写明以哪条为准，给模型看的历史里只留一行（session/history.ts `countedText`）。 */
export function keepVersion(app: App, conversationId: string, at: Pick<Rewrite, "checkId" | "at">, keep: AnswerVersion, preferred?: AnswerVersion) {
  const { original, revised } = versions(app, conversationId, at);
  if (!original || !revised) return;
  const [kept, replaced] = keep === "revised" ? [revised, original] : [original, revised];
  delete kept.meta.replacedBy;
  replaced.meta.replacedBy = kept.id;
  if (preferred) revised.meta.pairRewrite!.preferred = preferred;
  for (const m of [original, revised]) run(app.db, "update messages set meta = ? where id = ?", JSON.stringify(m.meta), m.id);
  app.emit({ type: "conversation", conversationId });
}

/** 提问的人选哪版更好，可以改选；选了原来的，之后的历史也以原来的为准。 */
export function preferRewrite(app: App, userId: string | null, checkId: string, preferred: AnswerVersion) {
  const check = rewrittenCheck(app, checkId);
  if (!check) throw new HttpError(404, "找不到这一次改稿");
  if (runUser(app, check.run_id) !== userId) throw new HttpError(403, "只有提问的人能选");
  preferCheck(app, checkId, preferred);
  keepVersion(app, String(getRun(app, check.run_id).input.conversationId), { checkId, at: check.at }, preferred, preferred);
}
extend("agent", "answerVersions", { labels: PAIR_LABELS.rewriteChoices, prefer: preferRewrite });
