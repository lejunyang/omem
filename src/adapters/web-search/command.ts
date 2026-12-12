import type { App } from "../../core/app.ts";
import { withinTx, run } from "../../core/db.ts";
import { HttpError, truncate } from "../../core/util.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { createRun } from "../../kernel/agent/run/runs.ts";
import { queueAgentRound, type AgentWork } from "../../context/work/agent-work.ts";
import { startLongTask } from "../../loops/supervise/long-tasks.ts";
import { getThread, type Thread } from "../../kernel/agent/session/threads.ts";

/** A direct command starts the specialist while the existing supervisor owns follow-up and delivery. */
export function startResearchLongTask(app: App, thread: Thread, userId: string, question: string) {
  if (!can(app, userId, "runs.operate", thread.spaceId)) throw new HttpError(403, "需要在当前空间交办 Agent 的权限");
  return withinTx(app.db, () => {
    const anchor = createRun(app, { kind: "ask", title: truncate(`调研：${question}`, 80), spaceId: thread.spaceId, userId,
      input: { conversationId: thread.id, command: "调研", spaces: [thread.spaceId], returnReportTo: thread.id } });
    run(app.db, "update runs set status='done',finished_at=created_at where id=?", anchor.id);
    const task = startLongTask(app, { userId, spaceId: thread.spaceId, threadId: thread.id, goal: question }, { kind: "agentWork", id: anchor.id });
    const workThread = getThread(app, task.threadId);
    const work: AgentWork = { askRunId: anchor.id, rootConversationId: thread.id, workConversationId: task.threadId,
      larkKey: workThread.key, larkMessageId: workThread.settings.lastMessageId ?? null, title: question, rounds: [], awaitingUser: false, runs: 0 };
    const runId = queueAgentRound(app, work, { agent: "researcher", task: question, spaceId: thread.spaceId, queuedBy: anchor.id,
      assistantScope: { userId, spaces: [thread.spaceId], readScope: [thread.spaceId], denyTools: [], lark: { chats: [] } } }, task.id);
    app.emit({ type: "run", runId: anchor.id, status: "done" });
    return { task, runId };
  });
}
