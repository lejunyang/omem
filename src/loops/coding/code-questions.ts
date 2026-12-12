import type { App } from "../../core/app.ts";
import { all, one, withinTx } from "../../core/db.ts";
import { HttpError, truncate } from "../../core/util.ts";
import { answerAsk, createAsk, describeAnswer, getAsk, lapseAsk, registerAskHandler, type Ask } from "../../kernel/asks/asks.ts";
import { codeAssistantFor, wakeAssistantForCodeQuestions } from "./tasks/code-chain.ts";
import { getRun } from "../../kernel/agent/run/runs.ts";

/** Both the main coder and its delegated helpers ask through the same coding work. */
export function codeRoundForQuestion(app: App, runId: string | null) {
  if (!runId) return null;
  const r = getRun(app, runId);
  return r.kind === "code" ? r : typeof r.input.helperOf === "string" ? getRun(app, r.input.helperOf) : null;
}

export function routeCodeQuestion(app: App, input: Parameters<typeof createAsk>[1]) {
  if ((input.kind && input.kind !== "question") || input.context?.handler || input.context?.askedBy) return null;
  const round = codeRoundForQuestion(app, input.runId);
  const target = round && codeAssistantFor(app, round);
  if (!target || (input.userId && input.userId !== target.userId)) return null;
  return withinTx(app.db, () => {
    const ask = createAsk(app, {
      ...input, userId: target.userId, conversationId: null,
      context: { ...input.context, codeQuestionWorkId: target.rootId, notificationOnly: true },
    });
    wakeAssistantForCodeQuestions(app, target.rootId);
    return ask;
  });
}

export const codeQuestionWork = (app: App, id: string) => one<{ work: string | null }>(app.db,
  "select json_extract(context,'$.codeQuestionWorkId') work from asks where id=?", id)?.work;

export const originalCodeQuestion = (app: App, id: string) => one<{ id: string | null }>(app.db,
  "select json_extract(context,'$.codeQuestionId') id from asks where id=?", id)?.id;

function openRelays(app: App, id: string) {
  return all<{ id: string }>(app.db, "select id from asks where status='pending' and json_extract(context,'$.codeQuestionId')=?", id);
}

export function relayCodeQuestion(app: App, rootId: string, askId: string, conversationId: string, question: string, options: string[]) {
  return withinTx(app.db, () => {
    const original = workerQuestion(app, rootId, askId);
    const existing = openRelays(app, askId)[0];
    if (existing) return getAsk(app, existing.id);
    return createAsk(app, {
      runId: original.runId, userId: original.userId, conversationId, question,
      options: options.map(label => ({ label })), context: { handler: "code-question", codeQuestionId: askId, workId: rootId },
    });
  });
}

function workerQuestion(app: App, rootId: string, askId: string) {
  if (codeQuestionWork(app, askId) !== rootId) throw new HttpError(404, "这个提问不属于这次编码交办");
  const ask = getAsk(app, askId);
  if (ask.status !== "pending") throw new HttpError(409, "这个提问已经处理或撤回");
  return ask;
}

export async function answerCodeQuestion(app: App, rootId: string, askId: string, text: string, fromOwner = false) {
  const ask = workerQuestion(app, rootId, askId);
  const choice = ask.options.findIndex(option => option.label === text);
  await answerAsk(app, ask.id, { by: fromOwner ? "code-owner" : "code-assistant", ...(choice < 0 ? { text } : { choice }) });
  for (const { id } of openRelays(app, askId)) lapseAsk(app, id, "编码 Agent 已收到回答");
}

registerAskHandler("code-question", async (app, ask, ctx) => {
  await answerCodeQuestion(app, String(ctx.workId), String(ctx.codeQuestionId), ask.answer ?? "", true);
}, (app, ask, ctx, by) => {
  if (ask.userId !== by) throw new HttpError(403, "只有被问的人能回答");
  workerQuestion(app, String(ctx.workId), String(ctx.codeQuestionId));
});

/** Responses are stored on the original ask, including when no worker was still waiting. */
export function codeQuestionAnswers(app: App, rootId: string, currentRoundId: string) {
  const ids = all<{ id: string }>(app.db, `select id from asks where status='answered' and run_id != ?
    and json_extract(context,'$.codeQuestionWorkId')=? order by answered_at desc, rowid desc limit 12`, currentRoundId, rootId);
  return ids.length ? ["## 这次交办收到的回答", ...ids.reverse().map(({ id }) => `- ${id}：${truncate(describeAnswer(getAsk(app, id)), 1600)}`)].join("\n") : "";
}
