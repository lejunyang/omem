import { longTasksActive, requireLongTasks } from "./state.ts";
import type { App } from "../../core/app.ts";
import { all, one, run, withinTx } from "../../core/db.ts";
import { HttpError, now, sha256, json } from "../../core/util.ts";
import { activeUser, canWrite, findUser } from "../../core/users.ts";
import { itemAccess } from "../../context/items/access.ts";
import { bindGroupNotice, type BoundGroupNotice } from "../../kernel/agent/session/thread-senders.ts";
import { addMessage, canReadThread, getThread, findThread } from "../../kernel/agent/session/threads.ts";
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
    const route = bindGroupNotice(app, thread);
    const notice = addMessage(app, thread.id, "assistant", text, null, { autoFollowId: task.id, command: true });
    app.emit({ type: "conversation", conversationId: thread.id });
    // Asked for by the owner, it starts with a message of its own; attached by itself (a long piece of work, or
    // work found running at start-up), it is first heard of in the day's list (supervisor-report.ts tellOwner).
    run(app.db, "update long_tasks set state=json_patch(state,?) where id=?", JSON.stringify({ notice, ...(route ? { noticeRoute: noticeRouteFingerprint(route) } : {}), ...(source.explicit ? {} : { quietStart: true }) }), task.id);
    if (route) queueMicrotask(() => void sendFollowNotice(app, task.id, thread.id, notice, route)
      .catch(error => console.warn("[omem] 跟进卡保留在原会话，未补发：", String(error))));
    return task;
  });
}

// The durable binding need not duplicate channel addresses or the bot/actor fingerprint.
const noticeRouteFingerprint = (route: BoundGroupNotice) => sha256(JSON.stringify(route));

/** A fresh host notice is not a recovered model reply. Unknown delivery stays in history. */
async function sendFollowNotice(app: App, taskId: string, threadId: string, messageId: string, route: BoundGroupNotice) {
  const routeFingerprint = noticeRouteFingerprint(route);
  const authority = () => {
    if (!longTasksActive()) return null;
    const row = one<{ user_id: string; space_id: string; state: string; status: LongTask["status"] }>(app.db,
      `select t.user_id,t.space_id,t.state,t.status from long_tasks t
       join conversations c on c.id=t.thread_id and c.user_id=t.user_id and c.space_id=t.space_id
       join conversations origin on origin.id=c.parent_id and origin.user_id=t.user_id and origin.space_id=t.space_id
       where t.id=? and origin.id=? and c.status='active' and origin.status='active'
         and t.source_kind in ('code','study','agentWork') and t.source_id is not null`,
      taskId, threadId);
    if (!row || row.status !== "active" || !activeUser(findUser(app, row.user_id))) return null;
    const state = json<{ notice?: string; noticeRoute?: unknown; noticeAttempted?: string }>(row.state, {});
    const origin = findThread(app, threadId);
    if (state.notice !== messageId || state.noticeRoute !== routeFingerprint || !origin || origin.userId !== row.user_id
      || origin.spaceId !== row.space_id || !canReadThread(app, row.user_id, origin) || !canWrite(app, row.user_id, row.space_id)
      || !itemAccess(app, row.user_id, { userId: row.user_id, spaceId: row.space_id }, "write")) return null;
    const record = one<{ meta: string }>(app.db,
      "select meta from messages where id=? and conversation_id=? and role='assistant' and run_id is null", messageId, threadId);
    const meta = record && json<Record<string, unknown>>(record.meta, {});
    return meta && meta.command === true && meta.autoFollowId === taskId && meta.deliveredAt == null
      && meta.larkMessageId == null && meta.recoverSuppressed == null ? { raw: row.state, state } : null;
  };
  const attempt = now();
  const claimed = withinTx(app.db, () => {
    const ready = authority();
    return !!ready && ready.state.noticeAttempted === undefined && Number(run(app.db,
      "update long_tasks set state=? where id=? and status='active' and state=?",
      JSON.stringify({ ...ready.state, noticeAttempted: attempt }), taskId, ready.raw).changes) === 1;
  });
  if (!claimed) return;
  const { sendBoundGroupNotice } = await import("../../kernel/agent/session/inbox.ts");
  let failure = "destination-not-authorized";
  try {
    if (await sendBoundGroupNotice(app, messageId, threadId, route, () => authority()?.state.noticeAttempted === attempt)) return;
  } catch (error) {
    if (!(error instanceof HttpError && error.status === 403)) failure = "host-notice-delivery-uncertain";
  }
  const record = one<{ meta: string }>(app.db, "select meta from messages where id=? and conversation_id=?", messageId, threadId);
  if (!record) return;
  const meta = json<Record<string, unknown>>(record.meta, {});
  if (meta.deliveredAt != null || meta.larkMessageId != null) return;
  run(app.db, "update messages set meta=? where id=? and conversation_id=? and meta=?",
    JSON.stringify({ ...meta, recoverSuppressed: failure }), messageId, threadId, record.meta);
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
