import type { App } from "../../../../core/app.ts";
import { one } from "../../../../core/db.ts";
import { extend } from "../../../../kernel/modules/extension-points.ts";
import { type Ask } from "../../../../kernel/asks/asks.ts";
import { getThread } from "../../../../kernel/agent/session/threads.ts";
import { supervisorCardInput } from "../../../../loops/supervise/long-task-card.ts";
import { getLongTask, type LongTask } from "../../../../loops/supervise/long-tasks.ts";
import { patchSupervisorState, supervisorState } from "../../../../loops/supervise/supervisor.ts";
import { botOfChannel, withBot } from "../bot-context.ts";
import { recordInteraction, sendLark, updateLarkCard } from "../messages/lark-send.ts";
import { longTaskNoticeCard, supervisorCard } from "../cards/renderers/supervise.ts";
import { registerLegacyCard, type LegacyCard } from "../cards/legacy-cards.ts";

export const supervisorOperations = { "暂停": "pause", "继续": "resume", "结束": "end", "加 3 小时": "budget", "change-ai": "ai", "edit-brief": "brief", detach: "detach" } as const;

export const supervisorLegacyCard: LegacyCard = {
  purpose: "supervisor",
  convert(app, row) {
    if (typeof row.payload.longTaskId !== "string") return null;
    let task: LongTask;
    try { task = getLongTask(app, row.payload.longTaskId); } catch { return null; }
    if (row.allowedUsers?.length !== 1 || row.allowedUsers[0] !== task.userId || row.conversationId !== task.threadId) return null;
    const last = supervisorState(app, task.id).lastReport;
    const record = last ? one<{ text: string | null }>(app.db, "select json_extract(output,'$.progressText') text from runs where id=?", last)?.text : null;
    if (typeof record !== "string") return null;
    return { create: supervisorCardInput(app, task, record) };
  },
  click(row, action) {
    const value = action.value as { action?: string } | undefined;
    const op = supervisorOperations[value?.action as keyof typeof supervisorOperations];
    return op ? { value: { action: `long-task:${op}:${row.payload.longTaskId}` } } : action;
  },
};
registerLegacyCard(supervisorLegacyCard);

/** The progress card stays on its original bot, message and topic. */
async function showProgress(app: App, task: LongTask, ask: Ask) {
  const thread = getThread(app, task.threadId);
  const card = supervisorCard(app, ask, {});
  await withBot(botOfChannel(thread.channel), async () => {
    const saved = supervisorState(app, task.id).cardId;
    if (saved) return updateLarkCard(saved, card);
    const sent = await sendLark({ replyTo: thread.settings.lastMessageId!, inThread: true, purpose: "progress", conversationId: thread.id }, { card });
    recordInteraction(app, { messageId: sent.messageId, chatId: thread.key?.split("#")[0] ?? null, conversationId: thread.id, runId: null,
      purpose: "ask", allowed: [], payload: { askId: ask.id, longTaskId: task.id, legacyPurpose: "supervisor" } });
    patchSupervisorState(app, task.id, { cardId: sent.messageId });
  });
}

extend("lark", "longTaskCards", { notice: longTaskNoticeCard, progress: showProgress });
