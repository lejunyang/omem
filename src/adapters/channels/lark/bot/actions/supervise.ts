import { findThread } from "../../../../../kernel/agent/session/threads.ts";
import { canWrite } from "../../../../../core/users.ts";
import type { CardActionContext, CardActionHandlers } from "./shared.ts";

export const actionHandlers = {
  "supervisor": handleSupervisor,
} satisfies CardActionHandlers;

async function handleSupervisor(context: CardActionContext) {
  const { app, inter, operatorUser, value } = context;
  const { getLongTask } = await import("../../../../../loops/supervise/long-tasks.ts");
  const task = getLongTask(app, String(inter.payload.longTaskId));
  if (task.userId !== operatorUser() || !canWrite(app, task.userId, task.spaceId)) return { toast: { type: "error", content: "只有任务发起人可以操作" } };
  const action = String(value?.action ?? "");
  if (action === "detach") {
    const { changeLongTask } = await import("../../../../../loops/supervise/long-tasks.ts");
    await changeLongTask(app, task.id, { action: "detach" });
    return { toast: { type: "success", content: "已退出自动跟进" } };
  }
  if (action === "edit-brief") {
    const { editAutoBrief } = await import("../../../../../loops/supervise/supervisor-report.ts");
    editAutoBrief(app, task);
    return { toast: { type: "info", content: "在话题里的卡片上修改任务书" } };
  }
  if (action === "change-ai") {
    (await import("../../../../../loops/supervise/supervisor-report.ts")).askFollowAi(app, task);
    return { toast: { type: "info", content: "在话题里的卡片上选择跟进的 AI" } };
  }
  if (!["暂停", "继续", "结束", "加 3 小时"].includes(action)) return { toast: { type: "error", content: "未知的长任务操作" } };
  const { runCommand } = await import("../../../../../loops/chat/commands.ts");
  const thread = findThread(app, task.threadId)!;
  const text = "/跟进 " + action;
  const reply = await runCommand(app, thread, text, { userId: task.userId, channel: thread.channel, text });
  return { toast: { type: "info", content: String(reply).slice(0, 80) } };
}
