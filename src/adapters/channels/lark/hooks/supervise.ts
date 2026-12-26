import type { App } from "../../../../core/app.ts";
import { extend } from "../../../../kernel/modules/extension-points.ts";
import { type Ask } from "../../../../kernel/asks/asks.ts";
import { getThread } from "../../../../kernel/agent/session/threads.ts";
import { patchSupervisorState, supervisorState, type LongTask } from "../../../../loops/supervise/long-task-card.ts";
import { botOfChannel, withBot } from "../bot-context.ts";
import { recordInteraction, sendLark, updateLarkCard } from "../messages/lark-send.ts";
import { longTaskNoticeCard, supervisorCard } from "../cards/renderers/supervise.ts";

export const supervisorOperations = { "暂停": "pause", "继续": "resume", "结束": "end", "加 3 小时": "budget", "change-ai": "ai", "edit-brief": "brief", detach: "detach" } as const;

/** The progress card stays on its original bot, message and topic. */
async function showProgress(app: App, task: LongTask, ask: Ask) {
  const thread = await getThread(app, task.threadId);
  const card = await supervisorCard(app, ask, {});
  await withBot(botOfChannel(thread.channel), async () => {
    const saved = (await supervisorState(app, task.id)).cardId;
    if (saved) return updateLarkCard(saved, card);
    const sent = await sendLark({ replyTo: thread.settings.lastMessageId!, inThread: true, purpose: "progress", conversationId: thread.id }, { card });
    await recordInteraction(app, { messageId: sent.messageId, chatId: thread.key?.split("#")[0] ?? null, conversationId: thread.id, runId: null,
      purpose: "ask", allowed: [], payload: { askId: ask.id, longTaskId: task.id } });
    await patchSupervisorState(app, task.id, { cardId: sent.messageId });
  });
}

extend("lark", "longTaskCards", { notice: longTaskNoticeCard, progress: showProgress });
