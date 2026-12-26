// Card-face reference captured from the pre-B11 implementation.
import type { App } from "../../../../../src/core/app.ts";
import { one } from "../../../../../src/core/db.ts";
import type { Notification } from "../../../../../src/kernel/asks/notify.ts";
import { getLongTask, followAiLabel, type LongTask } from "../../../../../src/loops/supervise/long-tasks.ts";
import { wakesToday } from "../../../../../src/loops/supervise/supervisor.ts";
import { webLink } from "../../../../../src/core/util.ts";
import { resolveCitationsSync } from "../../../../../src/kernel/channels/citations.ts";
import { buildCard, type CardButton } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";

export async function beforeLongTaskCard(app: App, n: Pick<Notification, "title" | "body" | "link" | "entityId" | "runId" | "tone">) {
  const task = await one<{ id: string; status: string; auto: number; stalled: number }>(app.db,
    "select id, status, source_kind is not null auto, json_extract(state,'$.stalled') is not null stalled from long_tasks where item_id=?", n.entityId ?? "");
  const closed = !task || task.status === "ended" || task.status === "done";
  // The day's rounds are used up (agents/supervisor.ts wakesToday): only the owner starts one before midnight.
  const spent = !closed && task.status === "active" && !task.stalled && (await wakesToday(app, await getLongTask(app, task.id))).spent;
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
      { markdown: await resolveCitationsSync(app, n.body, n.runId ? { runId: n.runId } : {}) || " " },
      ...(controls.length || open.length ? [{ buttons: [...controls, ...open] }] : []),
    ],
  });
}


import { ownerNotice } from "../../../../../src/loops/supervise/supervisor-report.ts";

export async function beforeSupervisorCard(app: App, task: LongTask, record: string) {
  const controls = ["ended", "done"].includes(task.status) ? [] : [{ buttons: [
    { text: task.status === "paused" ? "继续" : "暂停", value: task.status === "paused" ? "继续" : "暂停" },
    { text: "加 3 小时", value: "加 3 小时" }, { text: "换跟进的 AI", value: "change-ai" }, { text: "结束", value: "结束", confirm: "确认结束这件长任务？" },
  ] }, ...(task.sourceKind ? [{ buttons: [
    { text: "修改任务书", value: "edit-brief" }, { text: "不用跟进", value: "detach" },
  ] }] : [])];
  const notice = await ownerNotice(app, task);
  return buildCard({ title: "长任务进度", subtitle: `由 ${await followAiLabel(task.ai)} 跟进`, color: "wathet", blocks: [
    { markdown: `**${notice.headline}**\n\n${notice.body}` }, { fold: { title: "任务书和这一轮的完整记录", markdown: record } }, ...controls] });
}
