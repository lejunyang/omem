import { z } from "zod";
import { def, moduleDef } from "../../../kernel/tools/registry.ts";
import { reportSchema as supervisorReportSchema } from "../supervisor-schema.ts";
import { HttpError } from "../../../core/util.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { runThread, space, inScope, writeSpace } from "../../../kernel/tools/scope.ts";
import { getLongTask, longTaskInThread, startLongTaskSchema, startLongTask, changeLongTask } from "../long-tasks.ts";
import { canWrite } from "../../../core/users.ts";
import { readersFor } from "../../../kernel/identity/run-subjects.ts";
import { findItem } from "../../../context/items/store.ts";
import { itemAccess } from "../../../context/items/access.ts";
import { findThread } from "../../../kernel/agent/session/threads.ts";
import { longTaskText } from "../supervisor-command.ts";
import { ownTurn } from "../../../kernel/tools/turn.ts";

const superviseTool = moduleDef("supervise");

export function registerSuperviseReportTool() {
  superviseTool({
    name: "supervise_report", description: "长任务跟进每轮最后提交任务书建议、目标核对、决定及依据、进度和本人问题。",
    schema: supervisorReportSchema, write: true,
    handler: async (ctx, report) => {
      if (ctx.role !== "supervisor" || !ctx.runId) throw new HttpError(403, "只有跟进角色可以交本轮报告");
      return (await import("../supervisor-report.ts")).submitSupervisorReport(ctx.app, ctx.runId, report);
    },
  });
}

// A task can be addressed from a different conversation. Its id never grants access to it.
async function supervisorTask(ctx: ToolContext, id: string | undefined, write: boolean) {
  const thread = await runThread(ctx);
  const task = id ? await getLongTask(ctx.app, id) : thread ? await longTaskInThread(ctx.app, thread) : null;
  const user = ctx.userId;
  const missing = () => new HttpError(404, "找不到长任务；在其他会话请传 task_id");
  if (!task || !await itemAccess(ctx.app, user, task, "read")) throw missing();
  const member = readersFor(ctx)[1];
  if (!write && member) {
    // A task row carries the goal, but only the linked item carries its private flag.
    const item = await findItem(ctx.app, task.itemId);
    if (!item || !await itemAccess(ctx.app, member, task, "read") ||
        !await itemAccess(ctx.app, user, item, "read") || !await itemAccess(ctx.app, member, item, "read")) throw missing();
  }
  await space(ctx, task.spaceId);
  if (write) {
    if (task.userId !== user || !await canWrite(ctx.app, user, task.spaceId)) throw new HttpError(403, "需要任务发起人和所在空间的编辑权限");
    await inScope(ctx, task.spaceId, "长任务", "items.edit");
  }
  return task;
}

export function registerLongTaskTools() {
  superviseTool({
    name: "start_long_task", write: true,
    description: "本人要求持续跟进一件长任务时，按原话创建目标和工作话题。返回编号与话题，助手会起草任务书请本人确认。",
    schema: startLongTaskSchema.omit({ spaceId: true, threadId: true }).extend({ space: z.string().optional() }),
    handler: async (ctx, a) => {
      if (!await ownTurn(ctx)) throw new HttpError(403, "请在本人提出长任务的会话里创建");
      const { space: target, ...options } = a;
      const spaceId = await writeSpace(ctx, target, "items.edit");
      const thread = await runThread(ctx);
      const parent = thread ? await findThread(ctx.app, thread) : null;
      const task = await startLongTask(ctx.app, { ...options, userId: ctx.userId, spaceId,
        threadId: parent?.spaceId === spaceId ? parent.id : undefined });
      return longTaskText(ctx.app, task);
    },
  });

  superviseTool({
    name: "message_supervisor", write: true,
    description: "向指定长任务转达本人的补充原话，唤醒助手跟进。在任务自己的话题里可以省略 task_id。",
    schema: z.object({ task_id: z.string().optional(), text: z.string().min(1) }),
    handler: async (ctx, a) => {
      if (!await ownTurn(ctx)) throw new HttpError(403, "请在本人补充要求的会话里转达");
      const task = await supervisorTask(ctx, a.task_id, true);
      await changeLongTask(ctx.app, task.id, { action: "supplement", text: a.text });
      return `已将补充记入长任务 ${task.id}。`;
    },
  });

  def({
    name: "long_task_status",
    description: "读长任务的目标、状态、跟进的 AI、预算和最近一次进展。在任务自己的话题里可以省略 task_id。",
    schema: z.object({ task_id: z.string().optional() }),
    handler: async (ctx, a) => longTaskText(ctx.app, await supervisorTask(ctx, a.task_id, false)),
  });
}
