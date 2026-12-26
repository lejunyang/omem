import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import type { Notification } from "../../kernel/asks/notify.ts";
import { canWrite } from "../../core/users.ts";
import { changeLongTask, followAiLabel, getLongTask, type LongTask } from "./long-tasks.ts";
import { HttpError } from "../../core/util.ts";
import { createAsk, registerAskHandler, type Ask } from "../../kernel/asks/asks.ts";
import { extensions } from "../../kernel/modules/extension-points.ts";
import { getThread } from "../../kernel/agent/session/threads.ts";
import { supervisorCommand } from "./supervisor-command.ts";
import { requireAnswerer } from "../../kernel/asks/recipients.ts";

// The channel's card adapter uses this boundary for task data and controls.
export { getLongTask };
export type { LongTask };
export { wakesToday, patchSupervisorState, supervisorState } from "./supervisor.ts";
export { ownerNotice } from "./supervisor-report.ts";

export type LongTaskNotice = Pick<Notification, "title" | "body" | "link" | "entityId" | "runId" | "tone">;

/** The notification carrier retains its existing entry; the channel owns its drawing. */
export async function longTaskCard(app: App, n: LongTaskNotice) {
  return await extensions("longTaskCards")[0]?.notice(app, n) ?? {};
}

export type LongTaskCardOp = "pause" | "resume" | "end" | "detach" | "ai" | "wake" | "budget" | "brief";

/** Progress controls are side actions: none answers or closes the task's card. */
export async function supervisorCardInput(app: App, task: LongTask, record: string): Promise<Parameters<typeof createAsk>[1]> {
  const closed = ["ended", "done"].includes(task.status);
  const actions = closed ? [] : [
    { text: task.status === "paused" ? "继续" : "暂停", action: `long-task:${task.status === "paused" ? "resume" : "pause"}:${task.id}` },
    { text: "加 3 小时", action: `long-task:budget:${task.id}` },
    { text: "换跟进的 AI", action: `long-task:ai:${task.id}` },
    { text: "结束", action: `long-task:end:${task.id}` },
    ...(task.sourceKind ? [{ text: "修改任务书", action: `long-task:brief:${task.id}` }, { text: "不用跟进", action: `long-task:detach:${task.id}` }] : []),
  ];
  return { userId: task.userId, decision: { action: "identity.use", ownerId: task.userId }, runId: null,
    conversationId: task.threadId, question: "长任务进度", allowText: false,
    ui: { head: { title: "长任务进度", subtitle: `由 ${await followAiLabel(task.ai)} 跟进` }, body: record, actions },
    context: { handler: "supervisor", longTaskId: task.id, notificationOnly: true } };
}

/** The channel's notification and progress drawings are optional while its module is disabled. */
declare module "../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints {
    longTaskCards?: {
      notice(app: App, n: LongTaskNotice): Record<string, unknown> | Promise<Record<string, unknown>>;
      progress(app: App, task: LongTask, ask: Ask): Promise<void>;
    };
  }
}

/** Direct notifications and progress questions share the same operations and permissions. */
export async function supervisorCardAction(app: App, taskId: string, op: LongTaskCardOp | undefined, userId: string | null) {
  const task = await getLongTask(app, taskId);
  if (task.userId !== userId || !await canWrite(app, task.userId, task.spaceId)) return { toast: { type: "error", content: "只有任务发起人可以操作" } };
  if (!op) return { toast: { type: "error", content: "未知的长任务操作" } };
  if (op === "detach") {
    await changeLongTask(app, task.id, { action: "detach" });
    return { toast: { type: "success", content: "已退出自动跟进" } };
  }
  if (op === "brief") {
    await (await import("./supervisor-report.ts")).editAutoBrief(app, task);
    return { toast: { type: "info", content: "在话题里的卡片上修改任务书" } };
  }
  if (op === "ai") {
    await (await import("./supervisor-report.ts")).askFollowAi(app, task);
    return { toast: { type: "info", content: "在话题里的卡片上选择跟进的 AI" } };
  }
  const args = { pause: "暂停", resume: "继续", end: "结束", budget: "加 3 小时", wake: "" }[op];
  if (op === "wake") return longTaskCardAction(app, { taskId, op, itemId: task.itemId, userId });
  const thread = await getThread(app, task.threadId);
  try {
    const reply = await supervisorCommand(app, thread, args, { userId: task.userId, channel: thread.channel, text: "/跟进 " + args });
    return { toast: { type: "info", content: String(reply).slice(0, 80) } };
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    return { toast: { type: "info", content: ("命令失败：" + error.message).slice(0, 80) } };
  }
}

registerAskHandler("supervisor", async () => {}, undefined, undefined, undefined, async (app, _ask, context, by) => {
  await requireAnswerer(app, context, by);
  throw new HttpError(400, "请使用长任务卡上的操作按钮");
});

type CardAction = { toast: { type: string; content: string }; card?: Record<string, unknown> };

/**
 * A button on a long task's card, or the “暂停这件长任务” beside one of its questions. `itemId` is the item the
 * card was sent for, `askId` the question the button sits beside: a button only acts on the task of that item or
 * question, and only for the person who started it. The card comes back as the task reads after the change.
 */
export async function longTaskCardAction(app: App, input: { taskId: string; op: LongTaskCardOp; itemId?: string; askId?: string; userId: string | null }): Promise<CardAction> {
  const { changeLongTask, getLongTask } = await import("./long-tasks.ts");
  const { ownerNotice } = await import("./supervisor-report.ts");
  let task;
  try { task = await getLongTask(app, input.taskId); }
  catch { return { toast: { type: "error", content: "没有这个长任务" } }; }
  const asked = input.askId ? (await one<{ task: string | null }>(app.db, "select json_extract(context,'$.longTaskId') task from asks where id=?", input.askId))?.task : null;
  if (input.askId ? asked !== task.id : task.itemId !== input.itemId) return { toast: { type: "error", content: "按钮与长任务不匹配" } };
  if (!input.userId || task.userId !== input.userId || !await canWrite(app, task.userId, task.spaceId)) return { toast: { type: "error", content: "只有任务发起人可以操作" } };
  if (input.askId && (await one<{ handler: string }>(app.db, "select json_extract(context,'$.handler') handler from asks where id=?", input.askId))?.handler === "supervisor")
    return supervisorCardAction(app, task.id, input.op, input.userId);
  let toast: CardAction["toast"];
  try {
    if (input.op === "ai") {
      // Which AI is asked on a card of its own, in the task's conversation; this card changes when it is answered.
      if (task.status === "ended" || task.status === "done") throw new Error("这件长任务已结束");
      await (await import("./supervisor-report.ts")).askFollowAi(app, task);
      return { toast: { type: "info", content: "在这件任务的会话里选跟进的 AI" } };
    }
    if (input.op === "budget" || input.op === "brief") return { toast: { type: "error", content: "未知的长任务操作" } };
    await changeLongTask(app, task.id, { action: input.op });
    toast = { type: "success", content: { pause: "已暂停，不会再提醒", resume: "已继续跟进", end: "已结束", detach: "已退出跟进", wake: "已叫它现在跟进一轮" }[input.op] };
  } catch (error) {
    // Already ended, or not paused any more: the card below shows how it stands.
    toast = { type: "info", content: (error as Error).message.slice(0, 80) };
  }
  const now = await getLongTask(app, task.id);
  const notice = await ownerNotice(app, now);
  const { lastReport } = await (await import("./supervisor.ts")).supervisorState(app, now.id);
  return { toast, card: await longTaskCard(app, { title: notice.title, body: notice.body, link: `#/items/${now.itemId}`, entityId: now.itemId, runId: lastReport, tone: notice.tone }) };
}
