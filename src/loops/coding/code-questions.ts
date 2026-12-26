import { seqMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { all, one, withinTx } from "../../core/db.ts";
import { HttpError, truncate } from "../../core/util.ts";
import { answerAsk, createAsk, describeAnswer, getAsk, lapseAsk, registerAskHandler, type Ask } from "../../kernel/asks/asks.ts";
import { codeAssistantFor, wakeAssistantForCodeQuestions } from "./tasks/code-chain.ts";
import { getRun } from "../../kernel/agent/run/runs.ts";

/** Both the main coder and its delegated helpers ask through the same coding work. */
export async function codeRoundForQuestion(app: App, runId: string | null) {
  if (!runId) return null;
  const r = await getRun(app, runId);
  return r.kind === "code" ? r : typeof r.input.helperOf === "string" ? await getRun(app, r.input.helperOf) : null;
}

export async function routeCodeQuestion(app: App, input: Parameters<typeof createAsk>[1]) {
  if ((input.kind && input.kind !== "question") || input.context?.handler || input.context?.askedBy) return null;
  const round = await codeRoundForQuestion(app, input.runId);
  const target = round && await codeAssistantFor(app, round);
  if (!target || (input.userId && input.userId !== target.userId)) return null;
  return withinTx(app.db, async () => {
    const ask = await createAsk(app, {
      ...input, userId: target.userId, conversationId: null,
      context: { ...input.context, codeQuestionWorkId: target.rootId, notificationOnly: true },
    });
    await wakeAssistantForCodeQuestions(app, target.rootId);
    return ask;
  });
}

export const codeQuestionWork = async (app: App, id: string) => (await one<{ work: string | null }>(app.db,
  "select json_extract(context,'$.codeQuestionWorkId') work from asks where id=?", id))?.work;

export const originalCodeQuestion = async (app: App, id: string) => (await one<{ id: string | null }>(app.db,
  "select json_extract(context,'$.codeQuestionId') id from asks where id=?", id))?.id;

async function openRelays(app: App, id: string) {
  return all<{ id: string }>(app.db, "select id from asks where status='pending' and json_extract(context,'$.codeQuestionId')=?", id);
}

export async function relayCodeQuestion(app: App, rootId: string, askId: string, conversationId: string, question: string, options: string[]) {
  return withinTx(app.db, async () => {
    const original = await workerQuestion(app, rootId, askId);
    const existing = (await openRelays(app, askId))[0];
    if (existing) return getAsk(app, existing.id);
    return createAsk(app, {
      runId: original.runId, userId: original.userId, conversationId, question,
      options: options.map(label => ({ label })), context: { handler: "code-question", codeQuestionId: askId, workId: rootId },
    });
  });
}

async function workerQuestion(app: App, rootId: string, askId: string) {
  if (await codeQuestionWork(app, askId) !== rootId) throw new HttpError(404, "这个提问不属于这次编码交办");
  const ask = await getAsk(app, askId);
  if (ask.status !== "pending") throw new HttpError(409, "这个提问已经处理或撤回");
  return ask;
}

export async function answerCodeQuestion(app: App, rootId: string, askId: string, text: string, fromOwner = false) {
  const ask = await workerQuestion(app, rootId, askId);
  const choice = ask.options.findIndex(option => option.label === text);
  await answerAsk(app, ask.id, { by: fromOwner ? "code-owner" : "code-assistant", ...(choice < 0 ? { text } : { choice }) });
  for (const { id } of await openRelays(app, askId)) await lapseAsk(app, id, "编码 Agent 已收到回答");
}

registerAskHandler("code-question", async (app, ask, ctx) => {
  await answerCodeQuestion(app, String(ctx.workId), String(ctx.codeQuestionId), ask.answer ?? "", true);
}, async (app, ask, ctx, by) => {
  if (ask.userId !== by) throw new HttpError(403, "只有被问的人能回答");
  await workerQuestion(app, String(ctx.workId), String(ctx.codeQuestionId));
});

/** Responses are stored on the original ask, including when no worker was still waiting. */
export async function codeQuestionAnswers(app: App, rootId: string, currentRoundId: string) {
  const ids = await all<{ id: string }>(app.db, `select id from asks where status='answered' and run_id != ?
    and json_extract(context,'$.codeQuestionWorkId')=? order by answered_at desc, rowid desc limit 12`, currentRoundId, rootId);
  return ids.length ? ["## 这次交办收到的回答", ...await seqMap(ids.reverse(), async ({ id }) => `- ${id}：${truncate(describeAnswer(await getAsk(app, id)), 1600)}`)].join("\n") : "";
}
