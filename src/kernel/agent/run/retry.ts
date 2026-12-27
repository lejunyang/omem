import { remoteCompletionUnknown } from "./profiles.ts";
import { createCodeRound, longTaskForRun, workBudgetStop } from "../../../loops/supervise/supervisor-code.ts";
import type { App } from "../../../core/app.ts";
import { all, one, withinTx } from "../../../core/db.ts";
import { activeUser, findUser } from "../../../core/users.ts";
import { HttpError, truncate } from "../../../core/util.ts";
import { createRun, disabledModuleForRun, getRun, runUser, type Run } from "./runs.ts";

/**
 * Retry a run that failed or was stopped. Work with something to keep is continued rather than
 * redone: a coding run goes on in its worktrees and coding Agent session (the changes made so far
 * stay), and an agent run is told what the failed attempt already did (a message it already
 * posted is not posted again). Other runs are queued again with the same input.
 */
export async function retryRun(app: App, id: string, expectedUserId?: string): Promise<Run & { continued?: boolean }> {
  const r = await getRun(app, id);
  // A stop card can confirm who this run was for. It cannot reassign its workspace or session.
  const userId = await runUser(app, id);
  if (expectedUserId !== undefined && expectedUserId !== userId) throw new HttpError(403, "重试必须属于原运行的用户");
  if (!activeUser(await findUser(app, userId))) throw new HttpError(403, "原运行的用户已停用");
  if (r.kind === "ask" && typeof r.input.userId === "string" && r.input.userId !== userId)
    throw new HttpError(403, "提问与原运行必须属于同一用户");
  if (r.kind === "code" && typeof r.input.continueFrom === "string" && await runUser(app, r.input.continueFrom) !== userId)
    throw new HttpError(403, "编码续轮与原交办必须属于同一用户");
  if (r.input.itemStepApproval) throw new HttpError(409, "已确认的外部操作不能重试；请先只读核对结果");
  if (r.input.boardTaskId) throw new HttpError(409, "任务板子任务请用 work_review 退回重做，以便保留验收和尝试记录");
  const off = await disabledModuleForRun(app, { kind: r.kind, input: JSON.stringify(r.input) });
  if (off) throw new HttpError(404, `模块 ${off} 已关闭`);
  // A coding round waiting in the queue for a spent quota: going on means trying now (code-steer.ts).
  if (r.kind === "code" && r.status === "queued" && r.output.quotaWait && await (await import("../../../loops/coding/code-steer.ts")).endQuotaWait(app, r.id)) return { ...await getRun(app, r.id), continued: true };
  if (r.status === "queued" || r.status === "running") throw new HttpError(409, "这次运行还没结束");
  if (r.kind === "code") {
    if (r.output.verdict === "awaiting-design") throw new HttpError(409, "这次交办正在等方案确认，请先处理方案");
    if (r.output.checkoutPending) {
      const { retryCheckout } = await import("../../../loops/coding/tasks/code-chain.ts");
      return { ...await retryCheckout(app, r.id, userId), continued: true };
    }
    const continued = await continueCode(app, r, userId);
    if (continued) return { ...continued, continued: true };
    // A failure before checkout has no worktree to continue, but its retry still uses the same budget.
    const task = await longTaskForRun(app, r.id);
    const input = { ...r.input, executor: r.input.executor, ...(task ? { longTaskId: task.id, retryOf: r.id } : {}) };
    return createCodeRound(app, { kind: "code", spaceId: r.spaceId, title: r.title, input, parentId: r.parentId, lane: r.lane, userId });
  }
  if (r.kind === "agent") {
    // Only work rounds and silent investigations keep their session; others start a new one.
    const session = r.input.agentWorkId || r.input.silent ? await lastSession(app, r.id) : undefined;
    const input = { ...r.input, retryOf: r.id, ...(session ? { resumeSessionId: session } : {}) };
    return withinTx(app.db, async () => {
      const task = r.input.agentWorkId ? await longTaskForRun(app, r.id) : null;
      if (task) {
        if (userId !== task.userId) throw new HttpError(403, "工作运行与跟进必须属于同一用户");
        const stop = await workBudgetStop(app, task);
        if (stop) throw new HttpError(409, stop);
      }
      return { ...await createRun(app, { kind: r.kind, spaceId: r.spaceId, title: r.title, input, parentId: r.parentId, lane: r.lane, userId }), continued: true };
    });
  }
  // A chat question (Feishu, a group) is answered by the channel adapter that awaited the first run;
  // nobody awaits the retry, so it posts its answer itself, like a turn resumed after a restart.
  const chatAsk = r.kind === "ask" && typeof r.input.conversationId === "string" &&
    !!await one(app.db, "select 1 from conversations where id = ? and channel not in ('web','cli')", r.input.conversationId);
  const input = chatAsk ? { ...r.input, recoverReply: true } : r.input;
  return createRun(app, { kind: r.kind, spaceId: r.spaceId, title: r.title, input, parentId: r.parentId, lane: r.lane, userId });
}

/** The latest agent session a run opened (ACP reports it as soon as it is open), coding phase first. */
export async function lastSession(app: App, runId: string, phase?: string): Promise<string | undefined> {
  const rows = await all<{ data: string }>(app.db, "select data from run_events where run_id = ? and type = 'session' order by seq desc", runId);
  for (const row of rows) {
    const d = JSON.parse(row.data) as { sessionId?: string; phase?: string };
    if (d.sessionId && (!phase || d.phase === phase)) return d.sessionId;
  }
  return undefined;
}

/**
 * What a failed attempt got done before it stopped, for the attempt that continues it: its error
 * and the writes it made (messages posted, files written, wake-ups set), so none is repeated.
 */
export async function attemptNote(app: App, runId: string) {
  const r = await getRun(app, runId);
  const writes = (await all<{ data: string }>(app.db, "select data from run_events where run_id = ? and type = 'tool-write' order by seq", runId)).map((row) => {
    const d = JSON.parse(row.data) as { name?: string; args?: unknown };
    return `- ${d.name ?? "?"} ${truncate(JSON.stringify(d.args ?? {}), 300)}`;
  });
  return [
    `# 上一次尝试（运行 ${r.id}）没有完成`,
    "",
    `结果：${r.status === "cancelled" ? "被停止" : `失败：${truncate(r.error ?? "", 600)}`}`,
    writes.length ? `\n它已经做过这些写入，不要重复（已发的消息不要再发，写过的文件接着用）：\n${writes.slice(-30).join("\n")}` : "\n它还没有做过任何写入。",
    "",
    "接着把任务做完，不要从头重做已经完成的部分。",
  ].join("\n");
}

/** A coding run continues in its worktrees: another round of the same chain, or of the same work. */
async function continueCode(app: App, r: Run, userId: string): Promise<Run | null> {
  const rootId = String(r.input.continueFrom ?? r.id);
  const root = await getRun(app, rootId);
  if (root.output.appliedAt || root.output.discardedAt) return null;
  const { worktreesOf } = await import("../../../loops/coding/code.ts");
  if (!(await worktreesOf(app, rootId)).length) return null;
  const session = (r.output.coderSessionId as string | undefined) ?? await lastSession(app, r.id, "coder");
  const extraInput = { retryOf: r.id };
  const chain = r.output.codeChain as import("../../../loops/coding/tasks/code-chain.ts").CodeChain | undefined;
  if (chain) {
    if (chain.lastCodeRunId !== r.id) throw new HttpError(409, "这一轮之后已经有新的一轮了：重试最新的那一轮");
    const { queueNextCodeRound } = await import("../../../loops/coding/tasks/code-chain.ts");
    return (await queueNextCodeRound(app, chain, String(r.input.task ?? ""), { resumeSessionId: session, manual: true, extraInput }))?.run ?? null;
  }
  // Not tied to a conversation (delegated from the web page): the same work, in its worktrees.
  return createCodeRound(app, {
    kind: "code",
    spaceId: r.spaceId,
    title: r.title,
    input: { ...r.input, ...extraInput, continueFrom: rootId, ...(session ? { resumeSessionId: session } : {}), sync: undefined, syncOnly: undefined, syncResume: undefined, moveToTarget: undefined },
    parentId: r.parentId,
    userId,
  });
}

/**
 * The same for another backend taking over inside one run (runner.ts): what the attempt that broke
 * down wrote after `skipWrites` earlier writes of the run, and how it failed.
 */
export async function partialAttemptNote(app: App, runId: string | null, skipWrites: number, e: unknown, by: string) {
  const writes = runId
    ? (await all<{ data: string }>(app.db, "select data from run_events where run_id = ? and type = 'tool-write' order by seq limit -1 offset ?", runId, skipWrites)).map((row) => {
        const d = JSON.parse(row.data) as { name?: string; args?: unknown };
        return `- ${d.name ?? "?"} ${truncate(JSON.stringify(d.args ?? {}), 300)}`;
      })
    : [];
  return [
    `# 上一个 AI（${by}）做到一半出错了，换你接着做`,
    "",
    `出错：${truncate(e instanceof Error ? e.message : String(e), 400)}`,
    writes.length ? `\n它已经做过这些写入，不要重复（已发的消息不要再发，写过的文件接着用）：\n${writes.slice(-30).join("\n")}` : remoteCompletionUnknown(e) ? "" : "\n它还没有做过写入，可能已经读过一些材料。",
    ...(remoteCompletionUnknown(e) ? ["上一个远端任务可能仍在运行。先核对结果，无法确认时不要重复发送消息或执行其他写操作。"] : []),
    "",
    "接着把任务做完，不要重复已经完成的部分。",
  ].join("\n");
}
