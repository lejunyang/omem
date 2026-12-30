import type { App } from "../../../core/app.ts";
import { run } from "../../../core/db.ts";
import { answerAsk } from "../../../kernel/asks/asks.ts";
import type { GroupAnswer } from "../../../kernel/channels/reply-claims.ts";
import { isTeamAsk } from "./member-progress.ts";
import { DAY, progressQuestions } from "./team-line-results.ts";

/** 引用可以逐件作答，到提问作废为止（team-line-ask.ts，满 2 个工作日，遇上长假会久一些）。沿话题接话只取本人第一次发言，同一条群消息里的几件共享这一次机会。 */
export async function answerTeamLineReply(app: App, reply: GroupAnswer) {
  const questions = (await progressQuestions(app, reply.at - 30 * DAY, reply.at + 1, reply.userId))
    .filter(({ context: c }) => isTeamAsk(c) && c.group?.chatId === reply.chatId);
  const quoted = questions.find(q => q.context.group!.messageId === reply.parentId);
  const match = quoted ?? questions.find(({ context: { group }, created_at }) =>
    reply.at - Date.parse(created_at) <= DAY &&
    (group!.messageId === reply.rootId || (reply.topicId && reply.topicId === group!.topicId)));
  if (!match) return false;
  const batch = questions.filter(q => q.context.group!.messageId === match.context.group!.messageId);
  if (batch.some(q => q.context.replyId === reply.messageId)) return true;
  if (!quoted && batch.some(q => q.context.replyId)) return false;
  // 先拿完整的长标题，避免“对账接口”也替“对账”作答。
  let rest = reply.text;
  const titles = new Set<string>();
  for (const { context: { title } } of batch.sort((a, b) => b.context.title.length - a.context.title.length)) {
    if (!rest.includes(title)) continue;
    titles.add(title);
    rest = rest.replaceAll(title, "\n");
  }
  const named = batch.filter(q => titles.has(q.context.title));
  const together = (!named.length && batch.length > 1) || named.length > titles.size;
  const targets = (named.length ? named : batch).filter(q => q.status === "pending");
  for (const { id, context } of targets) {
    await run(app.db, "update asks set context = ? where id = ?", JSON.stringify({ ...context, replyId: reply.messageId, replyAt: new Date(reply.at).toISOString(), together }), id);
    await answerAsk(app, id, { text: reply.text, by: reply.userId, viaMessage: true });
  }
  return targets.length > 0;
}
