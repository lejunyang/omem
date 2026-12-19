import { longTasksActive, requireLongTasks } from "./state.ts";
import type { App } from "../../core/app.ts";
import { all, one, run, withinTx } from "../../core/db.ts";
import { HttpError } from "../../core/util.ts";
import { addMessage, getThread, findThread } from "../../kernel/agent/session/threads.ts";
import { followAiLabel, getLongTask, startLongTask, type FollowKind, type LongTask } from "./long-tasks.ts";

/** `explicit`: the owner asked for it, so neither the auto switches nor an earlier "不用跟进" stop it, and errors surface. */
type Source = { sourceId: string; userId: string; spaceId: string; threadId?: string | null; goal: string; explicit?: boolean }
  & ({ kind: "study"; startingRound?: boolean } | { kind: Exclude<FollowKind, "study"> });

function sourceTask(app: App, kind: FollowKind, id: string) {
  const row = one<{ id: string }>(app.db, "select id from long_tasks where source_kind=? and source_id=? order by source_generation desc limit 1", kind, id);
  return row ? getLongTask(app, row.id) : null;
}

function open(task: LongTask | null) {
  return task && task.status !== "ended" && task.status !== "done" ? task : null;
}

export function autoFollowFor(app: App, kind: FollowKind, id: string) {
  return longTasksActive() ? recordedAutoFollow(app, kind, id) : null;
}

/** 工作预算和身份校验用原关联，不随是否向跟进助手转达而变化。 */
export function recordedAutoFollow(app: App, kind: FollowKind, id: string) {
  return open(sourceTask(app, kind, id));
}

export function ensureAutoFollow(app: App, source: Source): LongTask | null {
  if (!longTasksActive()) {
    if (source.explicit) requireLongTasks();
    return null;
  }
  return withinTx(app.db, () => {
    const existing = sourceTask(app, source.kind, source.sourceId);
    // A new research round can follow a completed one. An owner opt-out stays attached as "ended" until the owner asks again.
    if (source.explicit ? open(existing) : existing && !(source.kind === "study" && source.startingRound && existing.status === "done")) return open(existing);
    if (!source.explicit && !app.config.longTasks.auto[source.kind === "study" ? "studies" : source.kind]) return null;
    const threadId = source.threadId ?? (existing && getThread(app, existing.threadId).parentId);
    let task: LongTask;
    try {
      task = startLongTask(app, { userId: source.userId, spaceId: source.spaceId, threadId: threadId ?? undefined,
        goal: source.goal }, { kind: source.kind, id: source.sourceId, generation: (existing?.sourceGeneration ?? 0) + 1 });
    } catch (error) {
      // Invalid or missing AI settings must leave the original work available.
      if (!(error instanceof HttpError) || source.explicit) throw error;
      console.warn(`[omem] ${source.kind} ${source.sourceId} 沿用原方式：${error.message}`);
      return null;
    }
    const text = source.explicit ? `已按你的要求交给 ${followAiLabel(task.ai)} 跟进；说“不用跟进”就回到原来的方式。`
      : `这件事较长，由 ${followAiLabel(task.ai)} 跟进；说“不用跟进”就回到原来的方式。`;
    const thread = getThread(app, threadId ?? task.threadId);
    const notice = addMessage(app, thread.id, "assistant", text, null, { autoFollowId: task.id, command: true });
    app.emit({ type: "conversation", conversationId: thread.id });
    // Asked for by the owner, it starts with a message of its own; attached by itself (a long piece of work, or
    // work found running at start-up), it is first heard of in the day's list (supervisor-report.ts tellOwner).
    run(app.db, "update long_tasks set state=json_patch(state,?) where id=?", JSON.stringify({ notice, ...(source.explicit ? {} : { quietStart: true }) }), task.id);
    // Into the chat after the transaction, while the task still runs.
    if (thread.channel !== "web" && thread.channel !== "cli") queueMicrotask(() => void sendFollowNotice(app, task.id, thread.id, notice)
      .catch(error => console.warn("[omem] 跟进提示没有发出，留在原会话：", String(error))));
    return task;
  });
}

/** Only while the conversation and the task are still there to follow. */
async function sendFollowNotice(app: App, taskId: string, threadId: string, messageId: string) {
  if (!open(getLongTask(app, taskId)) || findThread(app, threadId)?.status !== "active") return;
  const { deliverSaved } = await import("../../kernel/agent/session/inbox.ts");
  await deliverSaved(app, threadId, messageId);
}

/** A bare opt-out in a parent conversation is only actionable when it identifies a single task. */
export function autoFollowInOrigin(app: App, threadId: string, userId: string) {
  const rows = all<{ id: string }>(app.db, `select t.id from conversations c
    join long_tasks t on t.thread_id=c.id where c.parent_id=? and t.user_id=?
    and t.source_kind is not null and t.status in ('active','paused','draft') limit 2`, threadId, userId);
  return rows.length === 1 ? getLongTask(app, rows[0].id) : null;
}

/** Adopt active work once at service start, before its ordinary handoff cards are reconciled. */
export async function backfillAutoFollow(app: App) {
  if (!longTasksActive()) return;
  const { backfillCodeFollow } = await import("../coding/code-auto-follow.ts");
  const { backfillStudyFollow } = await import("../studies/auto-follow.ts");
  backfillCodeFollow(app);
  await backfillStudyFollow(app);
}
