import type { App } from "../core/app.ts";
import { one } from "../core/db.ts";
import type { Notification } from "../kernel/asks/notify.ts";
import { canWrite } from "../core/users.ts";
import { getLongTask } from "../loops/supervise/long-tasks.ts";
import { wakesToday } from "../loops/supervise/supervisor.ts";
import { webLink } from "../core/util.ts";
import { resolveCitationsSync } from "./citations.ts";
import { buildCard, type CardButton } from "../adapters/channels/lark/messages/lark-send.ts";

/**
 * The owner's card of a long task (a notification with `view: "long-task"`, agents/supervisor-report.ts
 * tellOwner): what the task says now, and the buttons the owner would press on it — pause or resume, end (or
 * stop following), open its page. The buttons follow the task's state as it is when the card is drawn, so
 * every card ever sent for the task, and each edit of one, offers what can be done now.
 */
export function longTaskCard(app: App, n: Pick<Notification, "title" | "body" | "link" | "entityId" | "runId" | "tone">) {
  const task = one<{ id: string; status: string; auto: number; stalled: number }>(app.db,
    "select id, status, source_kind is not null auto, json_extract(state,'$.stalled') is not null stalled from long_tasks where item_id=?", n.entityId ?? "");
  const closed = !task || task.status === "ended" || task.status === "done";
  // The day's rounds are used up (agents/supervisor.ts wakesToday): only the owner starts one before midnight.
  const spent = !closed && task.status === "active" && !task.stalled && wakesToday(app, getLongTask(app, task.id)).spent;
  const controls: CardButton[] = closed ? [] : [
    ...(spent ? [{ text: "现在跟进一轮", value: `long-task:wake:${task.id}`, style: "primary" as const }] : []),
    // Its AI could not run and it stopped trying (agents/supervisor.ts waitForAi): the owner starts it again.
    ...(task.status !== "paused" && task.stalled ? [{ text: "再试一次", value: `long-task:resume:${task.id}`, style: "primary" as const }, { text: "换跟进的 AI", value: `long-task:ai:${task.id}` }] : []),
    task.status === "paused" ? { text: "继续", value: `long-task:resume:${task.id}`, style: "primary" } : { text: "暂停", value: `long-task:pause:${task.id}` },
    // A follow-up that attached itself to a study or a delegation hands the work back (its questions go to the
    // owner again); one the owner started is simply ended.
    task.auto ? { text: "不用跟进", value: `long-task:detach:${task.id}`, confirm: "不再跟进这件事？工作按原来的方式继续，之前的报告都保留。" }
      : { text: "结束", value: `long-task:end:${task.id}`, confirm: "确认结束这件长任务？之前的报告和工作都保留。" },
  ];
  let open: CardButton[] = [];
  try {
    const url = new URL(webLink(app, n.link ?? ""));
    if (url.protocol === "https:" || url.protocol === "http:") open = [{ text: "看完整进度", url: url.href }];
  } catch { /* No web address configured: the page cannot be opened from Feishu. */ }
  return buildCard({
    title: n.title,
    color: task?.status === "done" ? "green" : closed || task.status === "paused" ? "grey" : n.tone === "warning" ? "orange" : "blue",
    blocks: [
      { markdown: resolveCitationsSync(app, n.body, n.runId ? { runId: n.runId } : {}) || " " },
      ...(controls.length || open.length ? [{ buttons: [...controls, ...open] }] : []),
    ],
  });
}

type CardAction = { toast: { type: string; content: string }; card?: Record<string, unknown> };

/**
 * A button on a long task's card, or the “暂停这件长任务” beside one of its questions. `itemId` is the item the
 * card was sent for, `askId` the question the button sits beside: a button only acts on the task of that item or
 * question, and only for the person who started it. The card comes back as the task reads after the change.
 */
export async function longTaskCardAction(app: App, input: { taskId: string; op: "pause" | "resume" | "end" | "detach" | "ai" | "wake"; itemId?: string; askId?: string; userId: string | null }): Promise<CardAction> {
  const { changeLongTask, getLongTask } = await import("../loops/supervise/long-tasks.ts");
  const { ownerNotice } = await import("../loops/supervise/supervisor-report.ts");
  let task;
  try { task = getLongTask(app, input.taskId); }
  catch { return { toast: { type: "error", content: "没有这个长任务" } }; }
  const asked = input.askId ? one<{ task: string | null }>(app.db, "select json_extract(context,'$.longTaskId') task from asks where id=?", input.askId)?.task : null;
  if (input.askId ? asked !== task.id : task.itemId !== input.itemId) return { toast: { type: "error", content: "按钮与长任务不匹配" } };
  if (!input.userId || task.userId !== input.userId || !canWrite(app, task.userId, task.spaceId)) return { toast: { type: "error", content: "只有任务发起人可以操作" } };
  let toast: CardAction["toast"];
  try {
    if (input.op === "ai") {
      // Which AI is asked on a card of its own, in the task's conversation; this card changes when it is answered.
      if (task.status === "ended" || task.status === "done") throw new Error("这件长任务已结束");
      (await import("../loops/supervise/supervisor-report.ts")).askFollowAi(app, task);
      return { toast: { type: "info", content: "在这件任务的会话里选跟进的 AI" } };
    }
    await changeLongTask(app, task.id, { action: input.op });
    toast = { type: "success", content: { pause: "已暂停，不会再提醒", resume: "已继续跟进", end: "已结束", detach: "已退出跟进", wake: "已叫它现在跟进一轮" }[input.op] };
  } catch (error) {
    // Already ended, or not paused any more: the card below shows how it stands.
    toast = { type: "info", content: (error as Error).message.slice(0, 80) };
  }
  const now = getLongTask(app, task.id);
  const notice = ownerNotice(app, now);
  const { lastReport } = (await import("../loops/supervise/supervisor.ts")).supervisorState(app, now.id);
  return { toast, card: longTaskCard(app, { title: notice.title, body: notice.body, link: `#/items/${now.itemId}`, entityId: now.itemId, runId: lastReport, tone: notice.tone }) };
}
