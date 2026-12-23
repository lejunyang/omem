import { consumeWorkSupplements, waitingWorkSupplements, workSupplementTask } from "./work-supplement.ts";
export { coordinateWorkSupplement, takeWorkTopicSupplement, supersededWorkReports } from "./work-supplement.ts";
import { consumerActive } from "../../kernel/modules/context-state.ts";
import type { Execution } from "../../kernel/agent/execution.ts";
import type { App } from "../../core/app.ts";
import { followAgentWork } from "../../loops/coding/code-auto-follow.ts";
import { recordedAutoFollow } from "../../loops/supervise/auto-follow.ts";
import { getLongTask } from "../../loops/supervise/long-tasks.ts";
import { wakeSupervisor } from "../../loops/supervise/supervisor.ts";
import { longTaskForRun, workBudgetStop } from "../../loops/supervise/supervisor-code.ts";
import { all, one, run, withinTx } from "../../core/db.ts";
import { now, truncate } from "../../core/util.ts";
import { addMessage, createThread, getThread } from "../../kernel/agent/session/threads.ts";
import { createRun, getRun, runUser, queuedInLane, updateQueuedRun, type Run } from "../../kernel/agent/run/runs.ts";

/**
 * Multi-agent work handed off by the main assistant. It is one conversation (a Feishu topic, or
 * a web conversation) where agents work and loop without flooding the original chat: progress
 * stays in the work conversation, only the digested result is delivered where it was asked.
 *
 * Shape:
 * - askRunId: the main-assistant turn that called run_agent / run_workflow
 * - rootConversationId: where the request came from (final result lands here)
 * - workConversationId: the topic/web conversation agents loop in
 * - rounds: [{ runId, agent, status }]
 * - awaitingUser: set in the work conversation; a reply there is treated as input to continue
 */

export type AgentWork = {
  askRunId: string;
  rootConversationId: string;
  workConversationId: string;
  /** Feishu thread key (chatId or chatId#topic) of the work conversation. */
  larkKey: string | null;
  /** Message that opened the topic (progress attaches under it). */
  larkMessageId: string | null;
  title: string;
  rounds: { runId: string; agent: string; status: "queued" | "done" | "failed"; waitingForUser?: boolean }[];
  awaitingUser: boolean;
  /** How many agent runs the main assistant has chained; a hard guard against loops. */
  runs: number;
  /** A newer work continues this one in another conversation (its askRunId points here). */
  supersededBy?: string;
};

export const MAX_AGENT_WORK_RUNS = 30;

export function workOfRun(app: App, run: Run): AgentWork | null {
  return (run.output as { agentWork?: AgentWork } | null)?.agentWork ?? null;
}

/** Work whose ask run is the parent (or ancestor) of `run`. */
export function workForChild(app: App, run: Run): AgentWork | null {
  let id = run.parentId;
  const seen = new Set<string>();
  while (id && !seen.has(id)) {
    seen.add(id);
    const r = one<{ output: string | null; parent_id: string | null }>(app.db, "select output, parent_id from runs where id = ?", id);
    const w = r?.output ? (JSON.parse(r.output) as { agentWork?: AgentWork }).agentWork : undefined;
    if (w) return runUser(app, w.askRunId) === runUser(app, run.id) ? w : null;
    id = r?.parent_id ?? null;
  }
  return null;
}

export function saveWork(app: App, work: AgentWork, runIds: string[]) {
  run(app.db, `update runs set output=json_set(coalesce(output,'{}'),'$.agentWork',json(?))
    where id in (select value from json_each(?))`, JSON.stringify(work), JSON.stringify(runIds));
}

/**
 * Start one piece of multi-agent work: open its work conversation and queue the first agent.
 * `startMessage` is posted into the work conversation as context.
 */
export function startAgentWork(app: App, input: {
  askRunId: string;
  rootConversationId: string;
  spaceId: string;
  title: string;
  agent: string;
  task: string;
  startMessage: string;
  assistantScope: AssistantScope;
  execution?: Execution;
  /** Open a new Feishu topic from this message (the ask), instead of another plain reply. */
  anchorLarkMessageId?: string;
  extraTools?: string[];
}): { work: AgentWork; runId: string; larkThreadMessageId?: string } {
  const work = createAgentWork(app, input);
  const runId = queueAgentRound(app, work, { agent: input.agent, task: input.task, execution: input.execution, assistantScope: input.assistantScope, queuedBy: input.askRunId, extraTools: input.extraTools });
  return { work, runId };
}

export function createAgentWork(app: App, input: { askRunId: string; rootConversationId: string; spaceId: string; title: string; startMessage: string; agent?: string }): AgentWork {
  const workThread = createWorkThread(app, { askRunId: input.askRunId, rootId: input.rootConversationId, userId: runUser(app, input.askRunId), spaceId: input.spaceId, title: input.title });
  const work: AgentWork = {
    askRunId: input.askRunId,
    rootConversationId: input.rootConversationId,
    workConversationId: workThread.id,
    larkKey: workThread.key,
    larkMessageId: null,
    title: input.title,
    rounds: [],
    awaitingUser: false,
    runs: 0,
  };
  saveWork(app, work, [input.askRunId]);

  // Record the request in the work conversation.
  addWorkMessage(app, work, { role: "user", text: input.startMessage, meta: { agentWork: true, spec: input.agent } });

  followAgentWork(app, work, input.startMessage);
  return work;
}

function createWorkThread(app: App, i: { askRunId: string; rootId: string; userId: string; spaceId: string; title: string }) {
  const root = getThread(app, i.rootId);
  const item = one<{ id: string | null }>(app.db, "select coalesce(json_extract(output,'$.turnContext.item.id'),json_extract(input,'$.itemId')) id from runs where id=?", i.askRunId);
  return createThread(app, {
    spaceId: i.spaceId,
    channel: root.channel,
    // A Feishu topic is created by the first reply-in-thread; the topic id is filled in afterwards.
    key: root.key,
    title: i.title,
    parentId: i.rootId,
    settings: { ...root.settings, itemId: item?.id ?? root.settings.itemId, spec: undefined, links: [i.rootId] },
    userId: i.userId,
  });
}

export function addWorkMessage(app: App, work: AgentWork, m: { role: "user" | "assistant"; text: string; runId?: string | null; meta?: Record<string, unknown> }) {
  return addMessage(app, work.workConversationId, m.role, m.text, m.runId ?? null, m.meta ?? {});
}

export type AssistantScope = { spaces: string[] | null; readScope?: string[]; denyTools: string[]; userId: string; lark: { chats: string[] | null; draft?: boolean; urgent?: boolean; private?: boolean } };

export type AgentRoundInput = {
  assistantScope: AssistantScope;
  execution?: Execution;
  agent: string;
  taskId?: string;
  boardDevice?: import("./work-device.ts").BoardDevice;
  task: string;
  spaceId?: string;
  /** The run that handed this round out (a coordination turn, the owner's turn in the topic). */
  queuedBy?: string | null;
  /** Tools lent for this round only, checked against the lender's own (tools.ts lendTools). */
  extraTools?: string[];
  /** A completed external operation continues this worker with the same permission ceiling. */
  resumeFromRun?: string;
  denyTools?: string[];
};

/** Keep a supervisor's handoffs in its confirmed work topic. Reports return through onWorkRunSettled. */
export function queueSupervisedAgent(app: App, runId: string, round: AgentRoundInput) {
  return withinTx(app.db, () => {
    const parent = getRun(app, runId);
    const task = getLongTask(app, String(parent.input.longTaskId));
    if (task.status !== "active" || parent.output.supervisorReport) throw new Error("本轮当前不能派活");
    if (task.sourceKind === "agentWork" && task.sourceId) {
      const adopted = refreshWork(app, task.sourceId)!;
      return queueAgentRound(app, adopted, { ...round, spaceId: task.spaceId, queuedBy: runId });
    }
    const thread = getThread(app, task.threadId);
    const work: AgentWork = workOfRun(app, parent) ?? {
      askRunId: runId, rootConversationId: thread.parentId ?? thread.id, workConversationId: thread.id,
      larkKey: thread.key, larkMessageId: thread.settings.lastMessageId ?? null, title: task.goal,
      rounds: [], awaitingUser: false, runs: 0,
    };
    return queueAgentRound(app, work, { ...round, spaceId: task.spaceId, queuedBy: runId }, task.id);
  });
}

/** A finished external result can still be received by this task's follow-up. */
export class AgentWorkBudgetError extends Error {
  readonly taskId: string;
  constructor(taskId: string, reason: string) {
    super(reason);
    this.taskId = taskId;
  }
}

/** Queue the next agent round inside an existing work conversation. */
export function queueAgentRound(app: App, work: AgentWork, a: AgentRoundInput, longTaskId?: string): string {
  return withinTx(app.db, () => {
    work = refreshWork(app, work.askRunId) ?? work;
    if (work.runs >= MAX_AGENT_WORK_RUNS) throw new Error(`多 Agent 循环已达上限 ${MAX_AGENT_WORK_RUNS} 轮`);
    const task = longTaskId ? getLongTask(app, longTaskId) : recordedAutoFollow(app, "agentWork", work.askRunId);
    if (task) {
      const stop = workBudgetStop(app, task);
      if (stop) throw new AgentWorkBudgetError(task.id, stop);
    }
    const r = createRun(app, {
      kind: "agent",
      spaceId: a.spaceId ?? getThread(app, work.workConversationId).spaceId,
      title: truncate(`${a.agent}：${a.task.split("\n")[0]}`, 80),
      userId: a.assistantScope.userId,
      input: { ...(a.resumeFromRun ? { resumeFromRun: a.resumeFromRun, wake: true } : {}), ...(a.denyTools?.length ? { denyTools: a.denyTools } : {}), ...(longTaskId ? { longTaskId } : {}), ...(a.boardDevice ? { boardDevice: a.boardDevice } : {}), ...(a.taskId ? { boardTaskId: a.taskId } : {}), spaces: a.assistantScope.readScope ?? a.assistantScope.spaces, spec: a.agent, task: a.task, execution: a.execution, assistantScope: a.assistantScope, threadId: work.workConversationId, agentWorkId: work.askRunId, ...(a.queuedBy ? { queuedBy: a.queuedBy } : {}), ...(a.extraTools?.length ? { extraTools: a.extraTools } : {}) },
      parentId: work.askRunId,
    });
    recordAgentRound(app, work, r.id, a.agent);
    return r.id;
  });
}

function recordAgentRound(app: App, work: AgentWork, runId: string, agent: string) {
  const next: AgentWork = { ...work, runs: work.runs + 1, rounds: [...work.rounds, { runId, agent, status: "queued" }] };
  saveWork(app, next, [work.askRunId, ...next.rounds.map(r => r.runId)]);
}

/** An answer arrived after the worker ended. Consume it and reserve the next round in the same transaction. */
export function resumeAgentAfterSupervisorAnswer(app: App, worker: Run, answer: string) {
  const task = longTaskForRun(app, worker.id)!;
  const stop = workBudgetStop(app, task);
  if (stop) {
    wakeSupervisor(app, task.id, `工作运行 ${worker.id} 已收到回答。\n${answer}\n${stop}`, { immediate: true });
    return;
  }
  const next = createRun(app, { kind: "agent", title: "按助手的回答继续", spaceId: worker.spaceId,
    parentId: worker.parentId, userId: task.userId, lane: worker.lane, input: { ...worker.input,
      resumeFromRun: worker.id, task: `${worker.input.task ?? ""}\n\n${answer}` } });
  const work = workOfRun(app, worker);
  if (work) recordAgentRound(app, refreshWork(app, work.askRunId)!, next.id, String(worker.input.spec));
}

/**
 * The work a conversation belongs to: it is that work's own conversation (a Feishu topic or a web
 * child conversation). With includeRoot, also the latest work started from it.
 */
export function workInConversation(app: App, conversationId: string, opts: { includeRoot?: boolean } = {}): AgentWork | null {
  const own = one<{ output: string }>(
    app.db,
    "select output from runs where json_extract(output,'$.agentWork.workConversationId') = ? and json_extract(output,'$.agentWork.askRunId') = id order by created_at desc limit 1",
    conversationId,
  );
  if (own) return (JSON.parse(own.output) as { agentWork?: AgentWork }).agentWork ?? null;
  if (!opts.includeRoot) return null;
  const root = one<{ output: string }>(
    app.db,
    "select output from runs where json_extract(output,'$.agentWork.rootConversationId') = ? and json_extract(output,'$.agentWork.askRunId') = id order by created_at desc limit 1",
    conversationId,
  );
  return root ? (JSON.parse(root.output) as { agentWork?: AgentWork }).agentWork ?? null : null;
}

/**
 * Where a work's replies go: its own Feishu topic once it has one (the owner follows the work
 * there and replies in it), otherwise the conversation it was asked from (web, private chats
 * without topics). Never both: the same digest twice is noise.
 */
export function workDeliveryTarget(app: App, work: AgentWork): string {
  const key = one<{ external_id: string | null }>(app.db, "select external_id from conversations where id = ?", work.workConversationId)?.external_id ?? "";
  return key.includes("#") ? work.workConversationId : work.rootConversationId;
}

/** Re-read fresh work from the ask run. */
export function refreshWork(app: App, askRunId: string): AgentWork | null {
  const out = one<{ output: string | null }>(app.db, "select output from runs where id = ?", askRunId);
  return out?.output ? (JSON.parse(out.output) as { agentWork?: AgentWork }).agentWork ?? null : null;
}


// ----------------------------------------------------------------- orchestration

/**
 * After this many coordination turns without the owner saying anything in the work, the main
 * assistant has to stop and report instead of handing out another round.
 */
/** How many times the main assistant may hand the work on by itself after the owner last spoke (config agents.autoAdvance.turns). */
export const maxAutoTurns = (app: App) => app.config.agents.autoAdvance.turns;

/** Coordination turns the main assistant took since the owner last spoke in the work conversation. */
export function autoTurnsSinceOwner(app: App, work: AgentWork): number {
  const lastOwner = one<{ at: string }>(
    app.db,
    "select max(created_at) at from messages where conversation_id = ? and role = 'user' and json_extract(meta, '$.command') is null",
    work.workConversationId,
  )?.at ?? "";
  return one<{ n: number }>(
    app.db,
    "select count(*) n from runs where lane = ? and kind = 'ask' and json_extract(input, '$.coordinate') is not null and created_at > ?",
    work.workConversationId,
    lastOwner,
  )!.n;
}

export function markRound(app: App, work: AgentWork, runId: string, status: "done" | "failed") {
  const round = work.rounds.find(r => r.runId === runId);
  if (round) round.status = status;
  saveWork(app, work, [work.askRunId, runId, ...work.rounds.map(r => r.runId)]);
}

/**
 * A specialist round finished (or failed): its report goes into the work conversation and the
 * main assistant takes a turn there as the one responsible for the work. It reads the report
 * against what the owner wants and either hands out the next round, reports a result, or asks
 * the owner — the loop runs without the owner pushing it, until it is done or stuck.
 */
/** A backend without reliable per-worker steering rechecks only the selected finished work. */
export function queueSettledWorkSupplement(app: App, worker: Run) {
  if (worker.input.boardTaskId || worker.status === "cancelled") return;
  return withinTx(app.db, () => {
    const additions = waitingWorkSupplements(app, worker);
    const scope = worker.input.assistantScope as AssistantScope | undefined;
    const w = additions[0] && refreshWork(app, additions[0].workId);
    if (!w || !scope) return;
    try {
      const id = queueAgentRound(app, w, { agent: String(worker.input.spec ?? "assistant"), task: workSupplementTask(worker, additions),
        assistantScope: scope, execution: worker.input.execution as Execution | undefined, queuedBy: additions.at(-1)!.coordinatorId, spaceId: worker.spaceId ?? undefined });
      consumeWorkSupplements(app, worker, additions);
      return id;
    } catch { return; } // Budget/authorization changed; keep history and the unapplied supplement.
  });
}

export function onWorkRunSettled(app: App, run: Run): { work: AgentWork; coordinateRunId?: string } | null {
  const workId = (run.input as { agentWorkId?: string }).agentWorkId;
  if (!workId) return null;
  const work = refreshWork(app, workId);
  if (!work) return null;
  const status = run.status === "done" ? "done" : "failed";
  markRound(app, work, run.id, status);
  // Rounds of an older version's digest step are bookkeeping only; cancelled rounds wait for the owner.
  if ((run.input as { role?: string }).role || run.status === "cancelled") return { work };
  if (queueSettledWorkSupplement(app, run)) return { work };
  const task = consumerActive("supervise.long-tasks") ? longTaskForRun(app, run.id) : null;
  if (task) {
    const note = `工作运行 ${run.id} ${status === "done" ? "已完成" : "失败"}：${truncate(String(run.output.answer ?? run.error ?? ""), 2000)}`;
    addWorkMessage(app, work, { role: "assistant", text: note, runId: run.id, meta: { record: true } });
    return { work, coordinateRunId: wakeSupervisor(app, task.id, note) };
  }
  return { work, coordinateRunId: queueCoordination(app, work, run) };
}

function queueCoordination(app: App, work: AgentWork, run: Run): string {
  const agent = (run.input as { spec?: string }).spec ?? "Agent";
  const round = work.rounds.filter((r) => r.agent === agent).findIndex((r) => r.runId === run.id) + 1;
  const report = run.status === "done" ? String((run.output as { answer?: string }).answer ?? "").trim() || "（没有输出）" : `这一轮失败了：${run.error ?? "未知错误"}`;
  const messageId = addWorkMessage(app, work, {
    role: "assistant",
    text: report,
    runId: run.id,
    meta: { agentReport: { agent, runId: run.id, status: run.status, round }, record: true },
  });
  return enqueueCoordination(app, work, messageId, [run.id], `协调：${agent} 第 ${round} 轮${run.status === "done" ? "完成" : "失败"}`);
}

export function enqueueCoordination(app: App, work: AgentWork, messageId: string, sourceRunIds: string[], title: string): string {
  // The owner may have written in the topic meanwhile: one turn takes both.
  const userId = runUser(app, work.askRunId);
  const waiting = queuedInLane(app, work.workConversationId, "ask");
  if (waiting && runUser(app, waiting.id) === userId && !waiting.input.afterTurn) {
    const ids = [...((waiting.input.messageIds as string[] | undefined) ?? []), messageId];
    const coordinate = { workId: work.askRunId, sourceRunIds: [...(((waiting.input.coordinate as { sourceRunIds?: string[] } | undefined)?.sourceRunIds) ?? []), ...sourceRunIds] };
    if (updateQueuedRun(app, waiting.id, { input: { ...waiting.input, messageIds: ids, coordinate } })) return waiting.id;
  }
  const thread = getThread(app, work.workConversationId);
  const r = createRun(app, {
    kind: "ask",
    spaceId: thread.spaceId,
    userId,
    title: truncate(title, 60),
    input: { userId, conversationId: work.workConversationId, messageIds: [messageId], coordinate: { workId: work.askRunId, sourceRunIds } },
    lane: work.workConversationId,
    parentId: work.askRunId,
  });
  return r.id;
}

/**
 * What a specialist is told about the work so far, besides its own task: the owner's words in the
 * work conversation and the other rounds' results. It may be a fresh session that never saw them.
 */
export function workContext(app: App, work: AgentWork, forRunId: string): string {
  const msgs = all<{ role: string; text: string; meta: string; created_at: string; run_id: string | null }>(
    app.db,
    "select role, text, meta, created_at, run_id from messages where conversation_id = ? order by created_at desc limit 30",
    work.workConversationId,
  ).reverse();
  const lines = msgs
    .filter((m) => m.run_id !== forRunId)
    .map((m) => {
      const meta = JSON.parse(m.meta || "{}") as { agentReport?: { agent: string; round: number }; command?: boolean; workSupplement?: boolean };
      if (meta.command || meta.workSupplement) return "";
      const who = m.role === "user" ? "本人" : meta.agentReport ? `${meta.agentReport.agent}（第 ${meta.agentReport.round} 轮报告）` : "主助手";
      return `- ${who}（${m.created_at.slice(5, 16).replace("T", " ")}）：${truncate(m.text.replace(/\s+/g, " "), meta.agentReport ? 600 : 400)}`;
    })
    .filter(Boolean);
  return lines.length ? `# 这项工作到目前为止（工作会话 ${work.workConversationId}；全文用 read_conversation 读）\n\n目标：${work.title}\n\n${lines.join("\n")}` : "";
}

/** Open the work topic on Feishu on first use; updates work with the topic id and message id. */
export async function openWorkTopic(app: App, work: AgentWork, anchorMessageId: string) {
  if (work.larkKey?.includes("#")) return work;
  const root = getThread(app, work.rootConversationId);
  if (!(root.channel === "lark" || root.channel.startsWith("lark:")) || !root.key) return work;
  const { deliverToThread } = await import("../../kernel/agent/session/inbox.ts");
  await deliverToThread(
    app,
    work.workConversationId,
    `**${work.title}**\n\n这项工作在这个话题里推进：Agent 的结论和需要你决定的事都在这里，你也可以直接在话题里回复补充要求。`,
    { openTopicFrom: anchorMessageId, agentWorkTopic: work.askRunId },
  );
  return refreshWork(app, work.askRunId) ?? work;
}

/**
 * Start a continuation of an existing work in a different conversation (the owner opened a new
 * Feishu topic with new requirements instead of replying inside the old one). The rounds and the
 * Agent's own sessions stay on the old work's run chain; a new AgentWork with the same ask chain
 * makes every later report and coordination reply land in the new conversation. The old work is
 * left in place (its history stays readable) and marked so it is not picked up twice.
 */
export function forkAgentWorkTo(app: App, opts: { askRunId: string; rootConversationId: string; spaceId: string; title: string; agent: string; task: string; execution?: Execution; assistantScope: AssistantScope; queuedBy?: string | null; extraTools?: string[] }): { work: AgentWork; runId: string } {
  const prev = refreshWork(app, opts.askRunId);
  if (!prev) throw new Error("找不到要继续的工作");
  const workThread = createWorkThread(app, { askRunId: opts.askRunId, rootId: opts.rootConversationId, userId: opts.assistantScope.userId, spaceId: opts.spaceId, title: opts.title });
  const work: AgentWork = {
    ...prev,
    askRunId: opts.askRunId,
    rootConversationId: opts.rootConversationId,
    workConversationId: workThread.id,
    larkKey: workThread.key,
    larkMessageId: null,
    title: opts.title,
    rounds: [],
    awaitingUser: false,
    runs: 0,
  };
  const retired: AgentWork = { ...prev, awaitingUser: true, supersededBy: opts.askRunId };
  saveWork(app, retired, [prev.askRunId, ...prev.rounds.map((r) => r.runId)]);
  // Queued rounds in the old lane would still coordinate into the old topic: drop them.
  for (const r of all<{ id: string; status: string }>(app.db, "select id,status from runs where lane = ? and status = 'queued'", prev.workConversationId)) {
    run(app.db, "update runs set status='cancelled', finished_at=?, error=? where id=?", now(), `本人在新话题继续这项工作（${opts.title.slice(0, 40)}）`, r.id);
  }
  // The ask run the owner just sent lives in the new conversation and carries the fork; every
  // work lookup (reports, coordination, code-chain handoffs) follows it into the new conversation.
  saveWork(app, work, [opts.askRunId]);
  // Old ask runs keep the previous work so earlier rounds' reports still resolve where they ran.
  addWorkMessage(app, work, { role: "user", text: opts.task, meta: { agentWork: true, spec: opts.agent, movedFrom: prev.workConversationId } });
  followAgentWork(app, work, opts.task);
  const runId = queueAgentRound(app, work, { agent: opts.agent, task: opts.task, execution: opts.execution, assistantScope: opts.assistantScope, queuedBy: opts.queuedBy, extraTools: opts.extraTools });
  return { work, runId };
}

// ----------------------------------------------------------------- what reaches the chat

/** settings → AI → 过程消息: `milestones` (default) or `all`. */
export const progressMessages = (app: App) => app.config.agents.progress?.messages ?? "milestones";

/**
 * A turn in a work that only moved it on, so in `milestones` mode its reply stays in the work
 * conversation (the web shows it) and the topic's progress card says what is going on instead:
 * - it handed out a next round itself (run_agent queued one with its id),
 * - it asked the owner nothing (no ask_user, no approval held for the owner in this run),
 * - none of the messages it answered is the owner's (a reply to the owner always goes out),
 * - the work is not waiting for the owner.
 * Everything else is a milestone and is posted: the result (nothing handed on), a question, a
 * failure to hand on (the cap, an error), a turn that answered the owner.
 */
export function onlyMovedOn(app: App, turnRunId: string, workId: string, messageIds: string[] = []): boolean {
  if (progressMessages(app) !== "milestones") return false;
  const work = refreshWork(app, workId);
  if (!work || work.awaitingUser || work.supersededBy) return false;
  if (!one(app.db, "select 1 from runs where kind = 'agent' and json_extract(input, '$.queuedBy') = ? and json_extract(input, '$.agentWorkId') = ? limit 1", turnRunId, workId)) return false;
  if (one(app.db, "select 1 from asks where run_id = ? limit 1", turnRunId)) return false;
  for (const id of messageIds) {
    const m = one<{ role: string; meta: string }>(app.db, "select role, meta from messages where id = ?", id);
    if (!m || m.role !== "user") continue;
    const meta = JSON.parse(m.meta || "{}") as Record<string, unknown>;
    if (!meta.agentReport && !meta.wake && !meta.codeResult && !meta.command) return false;
  }
  return true;
}
