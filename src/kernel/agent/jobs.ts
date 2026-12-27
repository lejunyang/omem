import { seqFlatMap, seqMap } from "../../core/seq.ts";
import { batchScreenHandlers, guestPolicyHandlers, runBubbleHandlers, withinChannel } from "../channels/points.ts";
import { extensions } from "../modules/extension-points.ts";
import { channelList, channelOf, deliverTo } from "../channels/registry.ts";
import { restoreWorkFileLinks } from "../channels/citations.ts";
import { cardRunAccount, runBeneficiary } from "../identity/run-subjects.ts";
import { can } from "../identity/permissions.ts";
import { instanceOwner } from "../identity/member-management.ts";
// Side-effect imports and the registrations below keep their startup order.
import { pairAnswered, pairForRun, finishPairAnswer, pairMeta } from "../../loops/chat/pair/pair-scout.ts";
import "../../context/search/asks/asks-backfill.ts";
import "../runs/holidays.ts";
import "../peers/deploy-reset.ts";
import { mergeOrigins, summaryOrigins, watchSourceSpaces } from "../base/message-origins.ts";
import { labelReplies, replyLine } from "../../loops/chat/reply-outcomes.ts";
import { executionArgs, type Execution } from "./execution.ts";
import type { App } from "../../core/app.ts";
import type { RuleTrigger } from "../../loops/rules/actions.ts";
import { one, run, withinTx } from "../../core/db.ts";
import { canReadConversation, turnSpaceFor } from "../../core/users.ts";
import { notify } from "../asks/notify.ts";
import { ownReplyStop, ruleRunClaims } from "../runs/handling.ts";
import { sameJson, sha256, newId, truncate, localStamp } from "../../core/util.ts";
import { offerDeadlineChecks, queueDeadlineCheck } from "../../context/items/changes/deadline-check.ts";
import { ASSIGNED_SWEEP_RULE, isAssignedSweepRule, notifyAssignedSweep } from "../../context/items/members/assigned-sweep.ts";
import { deliverToThread, receive, replyAddress } from "./session/inbox.ts";
import { homeFor } from "./host/home.ts";
import { resolveRunProfile, runRole } from "./run/runner.ts";
import { delegatableRole, isBuiltinRole } from "./prompt/builtin-roles.ts";
import { replyOf } from "./types.ts";
import { recheckAnswer } from "../../loops/chat/awareness.ts";
import { reviseHollow } from "../../loops/chat/reply-check.ts";
import { stageResult } from "../../loops/coding/tasks/stage-results.ts";
import { retireRecordedSession } from "./session/session-cleanup.ts";
import { takeGuestSession } from "./session/guest.ts";
import { countedText } from "./session/history.ts";
import { maybeSummarize, threadTurn } from "./session/sessions.ts";
import { ruleAnswer } from "./answer/runs.ts";
import { answerPick, checkAnswer } from "./answer/check/answer.ts";
import { settleOutputs } from "./answer/check/calls.ts";
import { readAgentSpec } from "./prompt/specs.ts";
import { addMessage, getThread, handedReportAgent, summaryMessages, updateThread, messagesById, SUMMARY_BATCH, SUMMARY_BATCHES, type Thread, type ThreadMessage } from "./session/threads.ts";
import { addRunEvent, getRun, registerRequeueHook, ResumeAfterAiLogin, runUser, registerHandler, setRunOutput, type RunContext } from "./run/runs.ts";
import { aiLoginWait } from "./credentials/credential-wait.ts";
import { expireTemporaryRules } from "../../loops/supervise/wakes.ts";
import "../../loops/coding/tasks/req-split.ts";
import "../../loops/supervise/supervisor-report.ts";
import { foldQueuedIngest, runArchive, draftArchiveRule, runIngest, runIngestShadow } from "../../context/sources/jobs/ingest.ts";
// Work lines: the daily next-step card and the line proposals' card answer here (items/lines.ts).
import "../../context/items/work/lines.ts";
import { heartbeat, checkScheduledTask } from "./jobs/periodic.ts";
import "../../context/sources/quality/audit.ts";
// Also registers the mention handler (someone looking for the owner: triage, then maybe a handling).
import { handedToMentions, mentionTools, runMentionHandling, type MentionInfo } from "../../loops/mentions/mentions.ts";
// Review rounds after a confirmed plan, and the owner's answers to review asks.
import "../../loops/coding/review/review-chain.ts";
// Owner questions of task-driven delegations are answered through cards too.
import "../../loops/coding/code-loop.ts";
import { agent, quietReason } from "./jobs/role.ts";
import { reviewNotes } from "../../context/memory/jobs/review.ts";
// Syncing a directory space stays here; the Wiki's own runs are the wiki module's (src/context/wiki/module/data.ts).
import { syncSpace } from "../../context/wiki/jobs/pages.ts";

export { scheduleIngest, INGEST_BATCH, foldQueuedIngest } from "../../context/sources/jobs/ingest.ts";
export { scheduleMemoryReview, scheduleMemoryOrganize, scheduleNoteReview } from "../../context/memory/jobs/review.ts";
export { sweepItems, itemDigestDue, sendItemDigests, dreamSince, DREAM_STOCK_BATCH, dreamStockBatch } from "./jobs/periodic.ts";
export { stalePages, staleBrief, syncSubmodules, scheduleSpaceSync, type PageBrief } from "../../context/wiki/jobs/pages.ts";

registerHandler("tab-plan", async ctx => (await import("../../adapters/remote/browser/browser-tabs-plan.ts")).runTabPlan(ctx));


// ---------------------------------------------------------------- conversations

export { addMessage, conversationMessages, ensureConversation } from "./session/threads.ts";

/**
 * Ask the assistant (web, CLI, tests). Goes through the same inbox as chat
 * channels: commands, thread resolution, burst merging, per-thread lanes.
 */
export async function ask(app: App, input: {
  text: string; ownerText?: boolean; spaceId?: string; conversationId?: string; itemId?: string;
  channel?: string; externalId?: string; userId: string; meta?: Record<string, unknown>;
  editor?: { context: string; ai?: import("./prompt/ai-spec.ts").AiPick };
}) {
  const r = await receive(app, {
    userId: input.userId,
    text: input.text,
    ownerText: input.ownerText,
    ...(input.editor ? { context: input.editor.context, contextLabel: "编辑器里", requestedAi: input.editor.ai } : {}),
    itemId: input.itemId,
    ...(input.meta ? { meta: input.meta } : {}),
    spaceId: input.spaceId,
    conversationId: input.conversationId ?? (input.externalId ? undefined : newId("c")),
    channel: input.channel ?? "web",
    chatId: input.externalId,
  });
  return { conversationId: r.thread.id, messageId: r.messageId, runId: r.runId, reply: r.reply, merged: r.merged };
}

registerHandler("front", async (ctx) => (await import("../../loops/chat/front-desk.ts")).runFrontDesk(ctx));

registerHandler("ask", async ctx => {
  if (typeof ctx.run.input.cardTurnOf === "string") {
    const thread = await getThread(ctx.app, String(ctx.run.input.conversationId));
    const original = await cardRunAccount(ctx.app, ctx.run.input.cardTurnOf, thread);
    if (!original || original.userId !== await runUser(ctx.app, ctx.run.id) ||
        (ctx.run.input.userId && ctx.run.input.userId !== original.userId) ||
        (original.spaceId && original.spaceId !== ctx.run.spaceId)) throw new Error("卡片原会话的账号、空间或授权已变化");
  }
  if (ctx.run.input.itemStepApproval) return (await import("../../loops/flows/takeover.ts")).runApprovedItemStep(ctx, runAsk);
  if (!ctx.run.input.separated) return runAsk(ctx);
  const thread = await getThread(ctx.app, String(ctx.run.input.conversationId));
  const [chatId, topic] = (thread.key ?? "").split("#");
  if (!chatId || !topic || !thread.settings.lastMessageId) return runAsk(ctx);
  const own = await runUser(ctx.app, ctx.run.id) === "owner" && !(await messagesById(ctx.app, thread.id, ctx.run.input.messageIds)).some(m => m.meta.asker);
  // The whole turn speaks as the bot this topic belongs to, not only its progress.
  return withinChannel(thread.channel, async () => {
    const progress = await channelOf(ctx.app, thread.channel)?.progress?.({ channel: thread.channel, chatId,
      kind: thread.settings.group ? "group" : "p2p", topicId: topic, replyTo: thread.settings.lastMessageId }, ctx.run.id, { reply: { answersOwner: own } });
    let ok = false;
    try { const out = await runAsk(ctx); ok = true; return out; }
    finally { await progress?.close(ok); }
  });
});

async function runAsk(ctx: RunContext) {
  return stageResult(ctx, "conversation/turn", "对话轮次", () => answerTurn(ctx));
}

async function answerTurn(ctx: RunContext) {
  if (ctx.run.input.workSupplement) return (await import("../../context/work/agent-work.ts")).coordinateWorkSupplement(ctx);
  let answerStage = "conversation/answer";
  if (ctx.run.input.coordinate) {
    const current = await (await import("../../context/work/agent-work.ts")).currentCoordinationInput(ctx.app, ctx.run);
    if (!current || ctx.run.output.workSupplementHandedTo) return { answer: "", quiet: true, skipped: "发起人已有新补充，旧尝试不再用于验收" };
    if (current !== ctx.run.input) {
      // A restart can leave a saved answer that included the obsolete report.
      answerStage += "/" + sha256(JSON.stringify(current.messageIds));
      ctx = { ...ctx, run: { ...ctx.run, input: current } };
    }
  }
  const input = ctx.run.input as { conversationId: string; messageIds?: string[]; messageId?: string; userId?: string };
  const ids = input.messageIds ?? (input.messageId ? [input.messageId] : []);
  const pending = await messagesById(ctx.app, input.conversationId, ids);
  const msgs = await extensions("watchContexts")[0]?.prepareWatchBatch(ctx.app, input.conversationId, pending) ?? pending;
  const instance = await (await import("../../loops/situations/instances.ts")).instanceOfThread(ctx.app, input.conversationId);
  if (instance?.status === "ended") return { answer: "", quiet: true, skipped: "这一次跟进已结束" };
  if (!msgs.length) return { answer: "", skipped: "消息已不存在" };
  const passed = ctx.run.input.passedOn as { frontRunId: string } | undefined;
  const passedIds = passed && await one<{ input: string }>(ctx.app.db, "select input from runs where id=? and kind='front'", passed.frontRunId);
  const originalIds = passedIds ? (JSON.parse(passedIds.input) as { messageIds: string[] }).messageIds : ids;
  const separated = ctx.run.input.separated === true;
  // Handed over from a page (a Feishu message action, inbox.ts postAnswer): nobody waits in the chat, the turn posts its answer.
  const posting = ctx.run.input.postAnswer === true;
  const passedAddress = passed || separated || posting ? { ...replyAddress(msgs.filter(m => originalIds.includes(m.id))), ...(ctx.run.input.recoverReply ? { recoverReply: true } : {}) } : {};
  const coordinate = (ctx.run.input as { coordinate?: { workId: string; sourceRunIds?: string[] } }).coordinate;
  // A coding round's result handed to the assistant, already told by a turn about the same work that
  // ended after it (a wake-up it set for the round): not a second report of the same result.
  const handedOff = (ctx.run.input as { handoff?: { kind: string; runId?: string; workId?: string } }).handoff;
  // A handoff queued before startup can belong to a work that was adopted during recovery.
  const queuedWork = coordinate?.workId ?? (handedOff?.kind === "code" || handedOff?.kind === "code-tasks" ? handedOff.workId : undefined);
  if (queuedWork && msgs.every(m => m.role === "assistant")) {
    const { autoFollowFor } = await import("../../loops/supervise/auto-follow.ts");
    const task = await autoFollowFor(ctx.app, coordinate ? "agentWork" : "code", queuedWork);
    if (task) {
      const { wakeSupervisor } = await import("../../loops/supervise/supervisor.ts");
      await wakeSupervisor(ctx.app, task.id, `接手此前排队的协调 ${ctx.run.id}：${ctx.run.title}。相关消息：${ids.join("、")}`);
      return { answer: "", quiet: true, supervisedBy: task.id };
    }
  }
  if (handedOff?.kind === "code" && msgs.every(m => m.role === "assistant")) {
    const { reportedSince } = await import("../../loops/coding/tasks/code-chain.ts");
    const by = await reportedSince(ctx.app, input.conversationId, handedOff, ctx.run.id);
    if (by) {
      ctx.event("status", { text: `这一轮的结果 ${by} 已经告诉本人了，不再汇报` });
      return { answer: "", quiet: true, skipped: `已由 ${by} 汇报` };
    }
  }
  // A watched group's batch: the decision model screens it first (channels/lark-watch.ts prefilterBatch).
  if (msgs.every((m) => typeof m.meta.speaker === "string")) {
    let skipped: string | null = null;
    for (const handler of batchScreenHandlers()) {
      skipped = await handler?.screen(ctx.app, input.conversationId, msgs, ctx.signal, { ref: ctx.run.id, reason: (text) => ctx.event("status", { text }) }) ?? null;
      if (skipped) break;
    }
    skipped ??= await extensions("watchContexts")[0]?.watchDeepLimit(ctx.app, input.conversationId, msgs) ?? null;
    if (skipped) {
      ctx.event("status", { text: `预筛：这一批不用看（${skipped}）` });
      // Kept in the conversation, so the next batch's handler knows these were seen.
      await addMessage(ctx.app, input.conversationId, "assistant", `（预筛跳过这 ${msgs.length} 条：${skipped}）`, ctx.run.id, { replyTo: ids, prefiltered: true });
      return { answer: "", quiet: true, prefiltered: skipped };
    }
  }
  let r;
  try {
    r = await stageResult(ctx, answerStage, "对话回答", async () => threadTurn(ctx, input.conversationId, msgs, input.userId ?? await runUser(ctx.app, ctx.run.id)));
    await pairAnswered(ctx.app, ctx.run.id, r.text);
  } catch (e) {
    // A restart cut it off: it continues after the restart, nothing to say.
    const { graceForInterrupt, isStopping } = await import("./run/runs.ts");
    await graceForInterrupt(e, ctx.signal);
    if (ctx.signal.aborted || isStopping()) throw e;
    // Nobody waits on a coordination turn: say it stopped, where the owner follows the work.
    if (coordinate) await deliverCoordination(ctx, coordinate, `协调这一轮时出错，工作停在这里：${(e as Error).message}\n\n回复这条话题可以让我接着做。`, { failed: true }).catch(() => {});
    // A card answer, handed-back result or front transfer posts its own answer, including failure.
    else if (handedOff || ctx.run.input.fromAsk || passed || separated || posting) {
      if (passed || separated || posting) await setRunOutput(ctx.app, ctx.run.id, { channelDelivered: true });
      await deliverToThread(ctx.app, input.conversationId, `这一轮没做完就停了：${truncate((e as Error).message.split("\n")[0], 300)}\n\n回复“重试”或接着说，我从这里继续。`, { runId: ctx.run.id, replyTo: ids, failed: true, ...passedAddress })
        .catch((err: Error) => console.warn(`[omem] 运行 ${ctx.run.id} 失败的消息没发出：${err.message}`));
    }
    throw e;
  }
  await run(ctx.app.db, "update runs set profile_id = ? where id = ?", r.profileId, ctx.run.id);
  let answer = r.text.trim() || "（Agent 没有给出文字回答）";
  if (instance && msgs.some(m => m.meta.situationClose)) {
    await (await import("../../loops/situations/instances.ts")).finishSituation(ctx.app, instance.userId, instance.id, undefined, ctx.run.id);
    await addMessage(ctx.app, input.conversationId, "assistant", answer, ctx.run.id, { replyTo: ids });
    return { answer, quiet: true, session: r.mode };
  }
  if (coordinate) {
    const id = await deliverCoordination(ctx, coordinate, answer, { agent: r.agent, session: r.mode, replyTo: ids });
    if (id === undefined) return { answer: "", quiet: true, skipped: "作答期间收到补充，原回答只留在工作记录里" };
    await maybeSummarize(ctx.app, input.conversationId);
    return { answer, messageId: id, session: r.mode };
  }
  // Nobody waits on it and the owner spoke in its scope meanwhile: one more turn with their words first (awareness.ts).
  if (!ctx.run.input.itemStepApproval) {
    answer = await recheckAnswer(ctx, answer, async (prompt) => (await threadTurn(ctx, input.conversationId, msgs, input.userId ?? await runUser(ctx.app, ctx.run.id), prompt, "conversation/recheck")).text);
    // A reply that says nothing (only what it is about to do, a bare “收到”, only ways out): back to it once (reply-check.ts).
    answer = await reviseHollow(ctx, answer, async (prompt) => (await threadTurn(ctx, input.conversationId, msgs, input.userId ?? await runUser(ctx.app, ctx.run.id), prompt, "conversation/revise")).text);
    // What it sent back for a correction and never sent again goes out first, then the answer is looked over the same way (answer/check/).
    await settleOutputs(ctx);
    // `/pair 改稿` looks the writing over itself, once the answer is settled.
    const style = pairForRun(ctx.app, ctx.run.id)?.rewriteSettings ? null : await answerPick(ctx);
    if (style) answer = await stageResult(ctx, "reply/style", "写法检查", () => checkAnswer(ctx, style, answer,
      async (prompt, signal) => (await threadTurn({ ...ctx, signal }, input.conversationId, msgs, input.userId ?? await runUser(ctx.app, ctx.run.id), prompt, "conversation/restyle")).text));
  }
  const pair = pairForRun(ctx.app, ctx.run.id);
  if (pair) answer = await finishPairAnswer(ctx, pair, answer);
  answer = await restoreWorkFileLinks(ctx.app, ctx.run.id, answer);
  // The first backend's safeguards declined the request and another answered: one line under the answer says so.
  if (r.refused) answer += `\n\n（${r.refused}。）`;
  const pairing = pair ? { pairing: await pairMeta(pair) } : {};
  if (pair) await ctx.output(pairing);
  // What the command noted (another backend that answers to the same name) is for whoever typed it, in the run's
  // steps, not in the answer the chat gets.
  const notes = ctx.run.input.commandNotes as string[] | undefined;
  for (const text of notes ?? []) await addRunEvent(ctx.app, ctx.run.id, "status", { text });
  // It said it has nothing to say (stay_quiet, only where nobody waits on the turn): nothing is posted.
  const quiet = await quietReason(ctx.app, ctx.run.id);
  // Woken by a wake-up it set: nobody waits on it either.
  if ((ctx.run.input as { wake?: unknown }).wake && msgs.every((m) => !!m.meta.wake)) {
    if (quiet) return { answer, quiet: true, session: r.mode };
    // Woken inside a multi-agent work and it only handed out the next round: like a coordination
    // turn, kept in the work conversation (settings → 过程消息).
    const { workInConversation, onlyMovedOn } = await import("../../context/work/agent-work.ts");
    const work = await workInConversation(ctx.app, input.conversationId);
    if (work && await onlyMovedOn(ctx.app, ctx.run.id, work.askRunId, ids)) {
      const id = await addMessage(ctx.app, input.conversationId, "assistant", answer, ctx.run.id, { ...pairing, agent: r.agent, session: r.mode, replyTo: ids, progressOnly: true });
      return { answer, messageId: id, session: r.mode };
    }
    await deliverToThread(ctx.app, input.conversationId, answer, { ...pairing, runId: ctx.run.id, agent: r.agent, session: r.mode, replyTo: ids });
    await maybeSummarize(ctx.app, input.conversationId);
    return { answer, session: r.mode };
  }
  // A first look's card said it was still looking (or the owner asked it to): the card hears how it ended.
  if (msgs.some((message) => message.meta.firstLookRequested || message.meta.firstLook)) {
    await (await import("../../loops/intake/listen-first-look.ts")).deliverRequestedLooks(ctx.app, ctx.run, msgs, quiet ? null : answer);
  }
  // A watched group's batch with nothing to do: kept in the conversation, out of the run list.
  if (msgs.every((m) => typeof m.meta.speaker === "string") && quiet) {
    const id = await addMessage(ctx.app, input.conversationId, "assistant", answer, ctx.run.id, { ...pairing, agent: r.agent, session: r.mode, replyTo: ids });
    return { answer, messageId: id, quiet: true, session: r.mode };
  }
  // Woken by a result (a coding delegation ended) or by tasks waiting on it: nobody waits on this turn, so it is posted.
  const handoff = (ctx.run.input as { handoff?: { kind: string; workId?: string } }).handoff;
  if (handoff || ctx.run.input.fromAsk || passed || separated || posting) {
    // What the turn left unsettled is said where the owner reads it, not left as a silent wait.
    const { listTasks, taskLabel } = await import("../../loops/coding/tasks/code-tasks.ts");
    const left = handoff?.workId ? (await listTasks(ctx.app, handoff.workId)).filter((t) => t.state === "assistant") : [];
    if ((handoff?.kind === "code-tasks" || handoff?.kind === "design" || handoff?.kind === "code") && quiet && !left.length) return { answer, quiet: true, session: r.mode };
    const note = left.length ? `\n\n（${left.map((t) => `${taskLabel(t.seq)}「${truncate(t.title, 40)}」`).join("、")} 交给了助手，这一轮还没处理，交办在这几项上停着。）` : "";
    answer = `${quiet ? "" : answer}${note}`.trim() || answer;
    await deliverToThread(ctx.app, input.conversationId, answer, { ...pairing, runId: ctx.run.id, agent: r.agent, session: r.mode, replyTo: ids, ...passedAddress });
    await maybeSummarize(ctx.app, input.conversationId);
    return { answer, session: r.mode, channelDelivered: true };
  }
  const login = await aiLoginWait(ctx.app, ctx.run.id);
  if ((ctx.run.input.recoverReply || login) && !ctx.signal.aborted) {
    await deliverToThread(ctx.app, input.conversationId, answer, { ...pairing, runId: ctx.run.id, agent: r.agent, session: r.mode, replyTo: ids, recoverReply: true, ...(login?.replyTo ? { larkReplyTo: login.replyTo, larkInThread: !!login.inThread } : {}) });
    await maybeSummarize(ctx.app, input.conversationId);
    return { answer, session: r.mode, channelDelivered: true };
  }
  const id = await addMessage(ctx.app, input.conversationId, "assistant", answer, ctx.run.id, { ...pairing, agent: r.agent, session: r.mode, replyTo: ids });
  await maybeSummarize(ctx.app, input.conversationId);
  return { answer, messageId: id, session: r.mode };
}

/**
 * The main assistant's reply after agents reported: posted where the owner follows the work (its
 * Feishu topic, else the conversation it was asked from), with each agent's full report folded below.
 */
export async function deliverCoordination(ctx: RunContext, coordinate: { workId: string; sourceRunIds?: string[] }, answer: string, meta: Record<string, unknown> = {}) {
  const { refreshWork, workDeliveryTarget, onlyMovedOn, supersededWorkReports, returnCoordinationInputs } = await import("../../context/work/agent-work.ts");
  const work = await refreshWork(ctx.app, coordinate.workId);
  const workConv = (ctx.run.input as { conversationId: string }).conversationId;
  if (await supersededWorkReports(ctx.app, coordinate.sourceRunIds ?? [])) {
    if (work && !ctx.signal.aborted) await returnCoordinationInputs(ctx.app, work, ctx.run);
    await addMessage(ctx.app, workConv, "assistant", answer, ctx.run.id, { ...meta, progressOnly: true, supersededBySupplement: true });
    return;
  }
  const reports = (await seqMap(coordinate.sourceRunIds ?? [], async (id) => {
    const row = await one<{ input: string; output: string | null; status: string; error: string | null }>(ctx.app.db, "select input, output, status, error from runs where id = ?", id);
    if (!row) return "";
    const agent = String((JSON.parse(row.input) as { spec?: string }).spec ?? "Agent");
    const body = row.status === "done" ? String((JSON.parse(row.output ?? "{}") as { answer?: string }).answer ?? "") : `失败：${row.error ?? ""}`;
    return `**${agent}**（运行 ${id}）\n\n${body}`;
  })).filter(Boolean);
  const details = reports.length ? { details: reports.join("\n\n---\n\n"), detailsTitle: reports.length > 1 ? `${reports.length} 份完整报告` : `完整报告（${reports[0].slice(2, reports[0].indexOf("**", 2))}）` } : {};
  // Where the owner follows the work: its topic or where it was asked — or wherever they carried the
  // work on since it started (agents/home.ts).
  const planned = work ? await workDeliveryTarget(ctx.app, work) : workConv;
  const startedAt = (await one<{ created_at: string }>(ctx.app.db, "select created_at from conversations where id = ?", work?.workConversationId ?? workConv))?.created_at ?? "";
  const target = await homeFor(ctx.app, ctx.run.id, planned, startedAt);
  const full = { ...meta, runId: ctx.run.id, coordinate: coordinate.workId, ...details };
  // It only handed out the next round (settings → 过程消息: milestones): kept in the work
  // conversation, not posted; the topic's progress card shows the work moving on.
  const answered = (ctx.run.input as { messageIds?: string[] }).messageIds ?? [];
  if (!meta.failed && await onlyMovedOn(ctx.app, ctx.run.id, coordinate.workId, answered)) {
    return addMessage(ctx.app, workConv, "assistant", answer, ctx.run.id, { ...full, progressOnly: true });
  }
  // The work conversation keeps the reply either way (the assistant's next turn reads it there).
  const id = target === workConv ? null : await addMessage(ctx.app, workConv, "assistant", answer, ctx.run.id, full);
  await deliverToThread(ctx.app, target, answer, full);
  return id;
}

// Delegation to an agent spec ("/as name task", run_agent): answer goes back to the thread it came from.
registerHandler("peer-work", async ctx => (await import("../../context/work/peer-work.ts")).runIncomingWork(ctx));

registerHandler("agent", async (ctx) => {
  // A module's own turn, marked in the input (the design module's prototyper: its workspace, preview and session).
  for (const t of (await import("../modules/host.ts")).extensions("agentTurns")) if (ctx.run.input[t.inputKey]) return t.run(ctx);
  // Someone looking for the owner, handled (mentions/mentions.ts): its time limit and the short reminder when it fails.
  if (ctx.run.input.mention) return runMentionHandling(ctx, runAgentTask);
  try { return await runAgentTask(ctx); }
  catch (e) {
    if (ctx.run.input.rule && !ctx.signal.aborted && (e as Error).message !== "CANCELLED")
      await (await import("../../loops/rules/failure.ts")).reportRuleFailure(ctx.app, ctx.run.id, (e as Error).message);
    throw e;
  }
});

async function runAgentTask(ctx: RunContext) {
  const { spec: name, task, threadId, agentWorkId, consultOf, rule, lark, silent, meeting, replyAt, resumeSessionId: resumeRule, execution, assistantScope } = ctx.run.input as {
    execution?: Execution;
    assistantScope?: import("../../context/work/agent-work.ts").AssistantScope;
    spec: string;
    task: string;
    threadId?: string;
    agentWorkId?: string;
    consultOf?: string;
    rule?: { id: string; name: string; own?: boolean; runAs?: string[]; runAsAnyone?: boolean };
    lark?: { chats: string[] | null; draft?: boolean; urgent?: boolean; private?: boolean; bot?: string };
    /** A rule's silent investigation: nothing is delivered; the agent posts itself when it decides to. */
    silent?: { chatId: string; messageId: string; topicId: string | null };
    /** Listening to a meeting for the owner (lark-meetings.ts): like silent; it never speaks in the meeting (meeting-answers.ts does). */
    meeting?: { id: string; suggest?: boolean };
    /** A rule's agent answering in a topic under this message (its bubble or answer opens the topic). */
    replyAt?: { chatId: string; messageId: string; inThread?: boolean };
    /** A silent agent picking up a topic it follows continues its earlier session. */
    resumeSessionId?: string;
  };
  const assignedSweep = name === "assistant" && rule?.id === ASSIGNED_SWEEP_RULE;
  const claims = await ruleRunClaims(ctx.app, ctx.run);
  const takers = await seqMap(claims, c => c.reclaim());
  if (takers.length && takers.every(Boolean)) {
    const summary = `没有处理：触发的消息已由${takers[0]}接手`;
    ctx.event("status", { text: summary });
    return { quiet: true, summary };
  }
  if (assignedSweep && !await isAssignedSweepRule(ctx.app, rule?.id)) return { quiet: true };
  // Started while the rule's run for this chat was in progress (rules/actions.ts joinLane): the
  // triggers that joined since come with the task, and it continues that run's session.
  const { triggers, moreTriggers, resumeFromRun } = ctx.run.input as { triggers?: RuleTrigger[]; moreTriggers?: number; resumeFromRun?: string };
  // A consultation runs inside the asking tool call (consult.ts); one picked up here was cut off by a
  // restart, and the asker is gone.
  if (consultOf !== undefined) throw new Error("请教在服务重启时中断，提问的一方已经结束");
  if ((ctx.run.input as { helperOf?: string }).helperOf) return (await import("../../loops/coding/code-helpers.ts")).resumeHelper(ctx);
  if ((ctx.run.input as { secondLookOf?: string }).secondLookOf) return (await import("../../loops/coding/branch/code-overlap.ts")).resumeLook(ctx);
  if (isBuiltinRole(name) && !delegatableRole(name)) throw new Error("这个内置角色只用于宿主流程，不能作为独立任务运行");
  const role = delegatableRole(name) ? name : "assistant";
  const spec = isBuiltinRole(name) ? undefined : readAgentSpec(ctx.app, name);
  if (!spec && !assistantScope) throw new Error("临时助手任务缺少调用者权限范围");
  // A round of multi-agent work: the agent continues its own session from its last round in this
  // work, and is told what happened in the work since (the owner's words, other agents' reports).
  const handover = ctx.run.input.handover as { thread: "new" | "continue" } | undefined;
  const guest = handover?.thread === "continue" ? await takeGuestSession(ctx.app, ctx.run.lane!) : undefined;
  let resumeSessionId: string | undefined = resumeRule ?? guest?.resumeSessionId;
  let fullTask = task;
  if (triggers && (triggers.length + (moreTriggers ?? 0) > 1 || ctx.run.input.frontRuleContinuation)) {
    const { markRuleFrontHandled, triggerNote } = await import("../../loops/chat/steer.ts");
    const separate = !ctx.run.input.frontRuleContinuation && (rule as { mergeReply?: string } | undefined)?.mergeReply === "separate";
    await markRuleFrontHandled(ctx.app, triggers, ctx.run.id);
    if (ctx.run.input.frontRuleContinuation) fullTask = `下方原规则任务只作背景；这次只处理文末的追加事件，不要重做原事件的操作。\n\n${fullTask}`;
    fullTask = `${fullTask}\n\n---\n\n${triggerNote(ctx.run.input.frontRuleContinuation ? triggers : triggers.slice(1), moreTriggers ?? 0, !!lark?.chats?.length, separate ? "排队期间" : "上一轮处理期间", separate)}`;
  }
  if (resumeFromRun && !resumeSessionId) {
    const previous = await getRun(ctx.app, resumeFromRun);
    const same = previous.input.spec === name && previous.spaceId === ctx.run.spaceId
      && await runUser(ctx.app, previous.id) === await runUser(ctx.app, ctx.run.id)
      && sameJson(previous.input.execution, execution) && sameJson(previous.input.assistantScope, assistantScope);
    if (same && previous.status === "done") resumeSessionId = previous.output.sessionId as string | undefined;
  }
  if (agentWorkId && !ctx.run.input.boardTaskId) {
    const { refreshWork, workContext } = await import("../../context/work/agent-work.ts");
    const work = await refreshWork(ctx.app, agentWorkId);
    if (work) {
      const prev = [...work.rounds].reverse().find((x) => x.agent === name && x.runId !== ctx.run.id && x.status === "done");
      const previous = prev ? await getRun(ctx.app, prev.runId) : undefined;
      const expected = await resolveRunProfile(ctx.app, { userId: await runUser(ctx.app, ctx.run.id), actor: spec ? { spec } : { role }, ...executionArgs(execution) });
      const ai = { profile: expected.id, model: expected.model, effort: expected.effort };
      const compatible = previous?.output.ai ? sameJson(previous.output.ai, ai) : previous?.profileId === expected.id && !previous.input.execution && !execution;
      resumeSessionId = compatible && sameJson(previous?.input.assistantScope, assistantScope) ? previous?.output.sessionId as string | undefined : undefined;
      const context = await workContext(ctx.app, work, ctx.run.id);
      if (context) fullTask = `${context}\n\n---\n\n# 这一轮的任务\n\n${task}`;
    }
  }
  // Tools the one who handed this round out lent for it (tools.ts lendTools checked them against its
  // own); never one this run is denied. The person's permissions are applied again in prepareRun.
  const runDenied = new Set([...(assistantScope?.denyTools ?? []), ...(((ctx.run.input as { denyTools?: string[] }).denyTools) ?? [])]);
  const lent = (((ctx.run.input as { extraTools?: string[] }).extraTools) ?? []).filter((t) => !runDenied.has(t));
  if (lent.length) fullTask = `${fullTask}\n\n---\n\n这一轮交办方临时借给你的工具（只在这一轮可用）：${lent.join("、")}。做这件事要用到它们时直接用，不用再回头找交办方代做。`;
  // Retried: what the failed attempt already did comes first, so nothing is posted twice.
  const retryOf = (ctx.run.input as { retryOf?: string }).retryOf;
  if (retryOf) fullTask = `${await (await import("./run/retry.ts")).attemptNote(ctx.app, retryOf)}\n\n---\n\n${fullTask}`;
  const spaceId = ctx.run.spaceId ?? spec?.space ?? "personal";
  const spaces = spec && assistantScope && !spec.spaces.includes("*")
    ? [spaceId, ...spec.spaces].filter(id => !assistantScope.spaces || assistantScope.spaces.includes(id))
    : assistantScope?.spaces;
  const device = ctx.run.input.boardDevice as import("../../context/work/work-device.ts").BoardDevice | undefined;
  const scheduledScope = await checkScheduledTask(ctx);
  // 规则触发的（和它自己的唤醒）结论会给人看；run_agent 交办的报告是材料，写给交办它的助手。
  const answerStyle = rule ? await ruleAnswer(ctx, spec) : undefined;
  const go = async (resume?: string, turnTask = fullTask, stageKey = "agent/task", signal = ctx.signal) => {
    let readScope = scheduledScope ? await scheduledScope() : assistantScope?.readScope;
    if (ctx.run.input.resumeFromCard) {
      const prior = resumeFromRun && await cardRunAccount(ctx.app, resumeFromRun);
      const next = await cardRunAccount(ctx.app, ctx.run.id);
      if (!prior || !next || prior.userId !== next.userId || prior.spaceId !== next.spaceId ||
          (assistantScope && assistantScope.userId !== next.userId) || !sameJson(prior.spaces, next.spaces))
        throw new Error("卡片原任务的账号、空间或授权已变化");
      if (prior.spaces) readScope = prior.spaces.filter(s => !assistantScope?.readScope || assistantScope.readScope.includes(s));
    }
    return runRole(ctx.app, {
      role,
      spec,
      stageKey,
      ...(device?.mode === "borrow" ? { borrow: { device: device.device, backend: device.backend! }, boardAccess: "read", requiredTools: ["read_source"] } : {}),
      // With no AI named (by the rule, or the assistant handing it on), it is chosen per settings → AI → 任务选型.
      choose: rule ? "rules" : "tasks",
      answer: answerStyle,
      // Runs nobody waits on may end saying nothing (stay_quiet, quiet.ts); a rule's may report it could not do its job.
      addTools: [...(rule ? ["report_rule_failure"] : []), ...(assignedSweep ? ["sync_assigned_item"] : []), ...(rule?.runAs?.length || rule?.runAsAnyone ? ["act_as"] : []), ...(rule || silent || meeting || (ctx.run.input as { wake?: boolean }).wake ? ["stay_quiet"] : []),
        // A look at a line hands in what it found (items/lines.ts); it may also find nothing new.
        ...((ctx.run.input as { lineState?: string }).lineState ? ["submit_line_state", "stay_quiet"] : []), ...await mentionTools(ctx.app, await runUser(ctx.app, ctx.run.id), (ctx.run.input as { mention?: MentionInfo }).mention), ...(meeting?.suggest ? ["meeting_suggest"] : []),
        // A meeting's summary hands in what it decided for the items it is about (agents/meeting-outcomes.ts).
        ...(typeof (ctx.run.input as { meetingId?: unknown }).meetingId === "string" && !(ctx.run.input as { meetingWindow?: boolean }).meetingWindow ? ["meeting_outcomes"] : []), ...lent],
      ...(assignedSweep ? { investigationTools: ["read_page", "list_skills", "read_skill", "connect_list", "connect_request", "lark_read", "read_source", "search", "sync_assigned_item"] } : {}),
      execution,
      // A rule's switch turns it on for its runs; left off, they follow the agent's own setting (prepareRun),
      // like every other run of that agent. (Off used to mean off even with the assistant on full access:
      // network commands then failed in the sandbox first and the model waited on approvals omem had given.)
      fullAccess: rule && (ctx.run.input as { fullAccess?: boolean }).fullAccess ? true : undefined,
      spaces,
      readScope,
      // A run may also be denied tools of its own (a meeting's windows: nothing reaches the owner until it ends).
      denyTools: [...(assistantScope?.denyTools ?? []), ...(((ctx.run.input as { denyTools?: string[] }).denyTools) ?? [])],
      userId: assistantScope?.userId,
      spaceId,
      task: turnTask,
      runId: ctx.run.id,
      signal,
      onEvent: (e) => ctx.event(e.type, e),
      ...(resume && guest),
      resumeSessionId: resume,
      // A rule's run keeps its session for a trigger that joins after it ends (rules/actions.ts).
      persistSession: (!!agentWorkId && !ctx.run.input.boardTaskId) || !!silent || !!meeting || (!!triggers && !!ctx.run.lane),
      lark: assistantScope?.lark ?? lark,
    });
  };
  const previousSession = resumeSessionId ?? (await getRun(ctx.app, ctx.run.id)).output.sessionId;
  let r;
  try { r = await go(resumeSessionId); }
  catch (e) {
    if (e instanceof ResumeAfterAiLogin || !resumeSessionId || ctx.signal.aborted || (e as Error).message === "CANCELLED") throw e;
    ctx.event("status", { text: "无法接上上一轮的 Agent 会话，改用新会话（带这项工作的经过）" });
    r = await go(undefined);
  }
  if (typeof previousSession === "string" && r.sessionId && previousSession !== r.sessionId)
    await retireRecordedSession(ctx.app, previousSession, e => ctx.event(e.type, e));
  await run(ctx.app.db, "update runs set profile_id = ? where id = ?", r.profileId, ctx.run.id);
  // The report proper: what the agent wrote after its last tool call (its narration on the way is
  // in the run's events). Work rounds go to the main assistant, which writes the reply (agent-work.ts).
  let answer = replyOf(r).trim() || "（没有输出）";
  if (assignedSweep) {
    await notifyAssignedSweep(ctx.app, ctx.run.id);
    return { answer, ai: r.ai };
  }
  // A run nobody waits on whose answer is posted: when the owner spoke in its scope meanwhile, one more
  // turn with their words (awareness.ts). Silent and meeting runs post through tools, checked there.
  // A 有人找你 handling that handed its result in (mention_result, checked when it was called): what it
  // wrote after that only closes the turn and is not posted, so there is nothing to look over again.
  const handedIn = !!(await getRun(ctx.app, ctx.run.id)).output.mentionResult;
  if (!silent && !meeting && !handedIn) {
    const session = r.sessionId;
    answer = await recheckAnswer(ctx, answer, async (prompt) => {
      const again = await go(session, prompt, "agent/recheck").catch((e) => (session && !ctx.signal.aborted ? go(undefined, prompt, "agent/recheck") : Promise.reject(e)));
      return replyOf(again).trim();
    }, fullTask);
    // And one that says nothing goes back once (reply-check.ts).
    answer = await reviseHollow(ctx, answer, async (prompt) => {
      const again = await go(session, prompt, "agent/revise").catch((e) => (session && !ctx.signal.aborted ? go(undefined, prompt, "agent/revise") : Promise.reject(e)));
      return replyOf(again).trim();
    });
    // What it sent back for a correction and never sent again goes out first, then the answer itself is looked over
    // (answer/check/): a rule's, or one the owner asked this agent for. A report to another agent is not read by people.
    await settleOutputs(ctx);
    const style = rule || (!ctx.run.parentId && !agentWorkId) ? await answerPick(ctx) : null;
    if (style) answer = await stageResult(ctx, "reply/style", "写法检查", () => checkAnswer(ctx, style, answer,
      async (prompt, signal) => replyOf(await go(session, prompt, "agent/restyle", signal))));
    answer = await restoreWorkFileLinks(ctx.app, ctx.run.id, answer);
  }
  // A line's next step the owner said 就这么做 to: done, its conclusion goes to the line and the owner (items/lines.ts).
  const lineNext = (ctx.run.input as { lineNext?: string }).lineNext;
  if (lineNext) await (await import("../../context/items/work/lines.ts")).nextRunDone(ctx.app, lineNext, ctx.run.id, answer).catch((e: Error) => console.warn(`[omem] 下一步的结果没有记好：${e.message}`));
  // A meeting listened to for a 「关注」: what it noted, and the summary, go into that 关注's conversation too.
  const listenMeeting = (ctx.run.input as { listenMeeting?: import("../../loops/intake/listen-meetings.ts").ListenMeetingRun }).listenMeeting;
  if (listenMeeting && !await quietReason(ctx.app, ctx.run.id)) await (await import("../../loops/intake/listen-meetings.ts")).noteMeetingRun(ctx.app, listenMeeting, ctx.run.id, answer);
  // News of its own (a meeting's conclusion, which also carries the rule that brought the bot in):
  // posted in the chat itself, not in the topic the conversation last replied in (lark-bot.ts).
  const topLevel = (ctx.run.input as { topLevel?: boolean }).topLevel ? { topLevel: true } : {};
  if ((ctx.run.input as { wake?: boolean }).wake) {
    // A wake-up's process bubble is held until now: drop it when there is nothing to say, else
    // show it before the reply below.
    const quiet = !!await quietReason(ctx.app, ctx.run.id);
    for (const handler of runBubbleHandlers()) await handler?.end(ctx.app, ctx.run.id, { ok: true, quiet });
    if (quiet) return { answer, quiet: true, ai: r.ai, ...(r.sessionId ? { sessionId: r.sessionId } : {}) };
  }
  const taker = (await seqMap(claims, c => c.reclaim())).find(Boolean);
  if (taker) {
    ctx.event("status", { text: `结论没有发出：处理期间触发的消息已由${taker}接手` });
    return { answer, quiet: true, ai: r.ai };
  }
  if (silent || meeting || (await getRun(ctx.app, ctx.run.id)).output.ruleFailure) {
    // Whatever it had to say it already posted (or told the owner); the text stays in the run.
  } else if (rule && await quietReason(ctx.app, ctx.run.id)) {
    // A first look's deep run with nothing to add: its first message is told so (first-look/first-look.ts).
    if (ctx.run.input.firstLook) await (await import("./first-look/first-look.ts")).deliverDeep(ctx.app, await getRun(ctx.app, ctx.run.id), null);
    // Nothing more to say. When it already posted (lark_send, to @ someone) its bubble stays: it did
    // work; with nothing posted the bubble goes too.
    if (!await one(ctx.app.db, "select 1 from lark_sent where run_id = ? limit 1", ctx.run.id)) return { answer, quiet: true, ai: r.ai, ...(r.sessionId ? { sessionId: r.sessionId } : {}) };
  } else if (rule) {
    // Deliver to the rule's configured destination or notify the beneficiary privately.
    for (const claim of claims) await claim.finish();
    // Someone's own rule posts in the group only while they may still see it and nobody else took the message meanwhile.
    const held = replyAt && await ownReplyStop(ctx.app, ctx.run);
    if (ctx.run.input.firstLook) await (await import("./first-look/first-look.ts")).deliverDeep(ctx.app, await getRun(ctx.app, ctx.run.id), answer);
    else if (threadId) await deliverToThread(ctx.app, threadId, answer, { runId: ctx.run.id, agent: name, rule: rule.id, ...topLevel });
    else if (replyAt && !held) {
      // Reply under the trigger, in its topic unless inThread is false. Resolve @names as the bot
      // explicitly selected by the rule, or keep the caller's context for the default channel.
      const bot = lark?.bot && lark.bot !== "main" ? lark.bot : undefined;
      const { resolveCitations } = await import("../channels/common.ts");
      const text = await resolveCitations(ctx.app, answer, { runId: ctx.run.id, chatId: replyAt.chatId });
      await deliverTo(ctx.app, { channel: bot ? `lark:${bot}` : "lark", chatId: replyAt.chatId, kind: "group",
        replyTo: replyAt.messageId, underMessage: { inThread: replyAt.inThread } }, text, { runId: ctx.run.id, signed: true, ...(bot ? {} : { asCaller: true }) });
    }
    else await notify(ctx.app, { userId: await runBeneficiary(ctx.app, ctx.run.id), title: `${name}（规则「${rule.name}」）`, body: truncate(held ? `（${held}，没有在群里回）\n\n${answer}` : answer, 3000), runId: ctx.run.id, link: `#/runs/${ctx.run.id}`, agentInitiated: true, ...(rule.own ? { personal: true } : {}) });
  } else if (threadId && !agentWorkId && ctx.run.parentId && !(ctx.run.input as { wake?: boolean }).wake) {
    // A plain run_agent from an assistant turn: the report is material for that assistant, not a message (wakes.ts).
    // The owner's own "/as name task" has no parent turn and still answers in the thread.
    await (await import("../../loops/supervise/wakes.ts")).returnChildReport(ctx.app, { id: ctx.run.id, parentId: ctx.run.parentId ?? null }, threadId, name, task, answer);
  } else if (threadId && !agentWorkId) await deliverToThread(ctx.app, threadId, `**${name}** 完成了「${truncate(task, 40)}」：\n\n${answer}`, { runId: ctx.run.id, agent: name, ...topLevel });
  return { answer, ai: r.ai, ...(r.sessionId ? { sessionId: r.sessionId } : {}) };
}

async function summarySpace(ctx: RunContext, t: Thread, user: string) {
  if (t.userId !== user || !await canReadConversation(ctx.app, user, { user_id: t.userId, space_id: t.spaceId })) return null;
  // A member's execution workspace can differ from the conversation's space.
  const spaceId = await turnSpaceFor(ctx.app, user, t.spaceId);
  return await can(ctx.app, user, "space.read", spaceId) ? spaceId : null;
}

function summarySpeaker(t: Thread, m: ThreadMessage) {
  if (m.role !== "user") {
    const agent = handedReportAgent(m.meta);
    return agent ? `${agent} 交回的报告` : m.meta.interim === true ? "助理（中途消息）" : "助理";
  }
  const { speaker, asker, userId } = m.meta;
  if (typeof speaker === "string" && speaker.trim()) return speaker;
  if (typeof asker === "string" && asker.trim()) return asker;
  if (typeof userId === "string" && userId.trim()) return instanceOwner(userId) ? "本人" : "成员";
  // 普通私聊里本人的消息省略用户 ID。群消息、关注和旧成员会话缺少署名时不能这样推断。
  const personal = t.channel !== "listen" && !t.settings.group && instanceOwner(t.userId)
    && (t.channel === "web" || t.channel === "cli" || t.settings.group === false);
  return personal ? "本人" : "未署名";
}

async function summarizeBatch(ctx: RunContext, t: Thread, user: string, spaceId: string, fresh: ThreadMessage[]) {
  const transcript = fresh.map((m) => `${summarySpeaker(t, m)}（${localStamp(m.createdAt, ctx.app.config.timezone)}）：${truncate(countedText(m), 1200)}`).join("\n\n");
  const listening = t.channel === "listen"
    ? "\n\n这是助手替本人关注的群（一个或几个）的会话：写成三段，“在聊的话题”（谁在推进什么）、“没结的问题”（谁问了什么、还在等什么）、“已有结论”（定了什么、查清了什么，带人名）。只写群里的事，不写助手的处理过程。"
    : "";
  // Who the groups and people of the talk are, as on record (sources/run-context.ts), so the summary names them right.
  // A group's summary is read by whoever talks there later: only what is shared, never the owner's cards.
  const { peopleChatsContext, readerFor, speakersOfChat } = await import("../../context/sources/run-context.ts");
  const chats = [...new Set([...(t.channel.startsWith("lark") && t.key?.startsWith("oc_") ? [t.key.split("#")[0]] : []), ...fresh.map((m) => m.meta.chatId).filter((c): c is string => typeof c === "string")])];
  const known = await peopleChatsContext(ctx.app, { chats, people: await seqFlatMap(chats, (c) => speakersOfChat(ctx.app, c, { limit: 4 })) },
    await readerFor(ctx.app, user, [spaceId], t.channel === "listen" || !!t.settings.group), { heading: "## 涉及的群和人（整理记下的画像，供写对名字和角色；不是对话内容）", lines: false, maxChars: 1500 });
  const task = `${t.summary ? `## 之前的摘要\n\n${t.summary}\n\n` : ""}## 之后的新对话\n\n${transcript}${listening}${known ? `\n\n${known}` : ""}`;
  const origins = t.channel === "listen"
    ? mergeOrigins(summaryOrigins(t), await watchSourceSpaces(ctx.app, t.spaceId, fresh.filter(m => m.role === "user")))
    : undefined;
  // 同一运行恢复时，只有同一批原话和同一份旧摘要才能复用结果。
  const stageKey = `agent/summarizer/${sha256(JSON.stringify([t.id, user, spaceId, fresh.map(m => m.id), task]))}`;
  ctx.signal.throwIfAborted();
  const r = await agent(ctx, "summarizer", spaceId, task, [spaceId], undefined, undefined, { stageKey });
  return { summary: r.text.trim(), origins };
}

registerHandler("thread-summary", async (ctx) => {
  const { threadId } = ctx.run.input as { threadId: string };
  const user = await runUser(ctx.app, ctx.run.id);
  const saved = (await getRun(ctx.app, ctx.run.id)).output;
  let batches = typeof saved.summaryBatches === "number" ? Math.max(0, saved.summaryBatches) : 0;
  let more = !batches || saved.summaryPending === true;
  let summary = typeof saved.summary === "string" ? saved.summary : "";
  while (more && batches < SUMMARY_BATCHES) {
    ctx.signal.throwIfAborted();
    const t = await getThread(ctx.app, threadId);
    const spaceId = await summarySpace(ctx, t, user);
    if (!spaceId) return { quiet: true };
    const fresh = await summaryMessages(ctx.app, t, SUMMARY_BATCH + 1);
    if (!fresh.length) return batches ? { summary } : { quiet: true };
    more = fresh.length > SUMMARY_BATCH;
    if (more) fresh.pop();
    const result = await summarizeBatch(ctx, t, user, spaceId, fresh);
    ctx.signal.throwIfAborted();
    if (!result.summary) {
      ctx.event("status", { text: "本批没有生成摘要，进度已保留。可用 /summary refresh 继续。" });
      return { summary, summaryPending: true };
    }
    const last = fresh.at(-1)!;
    // 模型运行时其他会话操作仍可进行。旧结果不能覆盖刚更新的摘要，也不能带到另一个空间。
    const written = await withinTx(ctx.app.db, async () => {
      const current = await getThread(ctx.app, threadId);
      if (current.summary !== t.summary || current.summaryAt !== t.summaryAt || current.spaceId !== t.spaceId
        || current.channel !== t.channel || current.key !== t.key || current.settings.group !== t.settings.group
        || !sameJson(current.settings.summaryCursor, t.settings.summaryCursor)
        || !sameJson(current.settings.summaryOrigins, t.settings.summaryOrigins)
        || await summarySpace(ctx, current, user) !== spaceId) return false;
      // 末尾追加消息不影响本批。改选回答或更正发言人只会改元数据，原文没变也要核对模型读到的内容。
      const head = await summaryMessages(ctx.app, current, fresh.length);
      if (fresh.some((m, i) => head[i]?.id !== m.id || head[i].createdAt !== m.createdAt || head[i].text !== m.text
        || summarySpeaker(current, head[i]) !== summarySpeaker(t, m) || countedText(head[i]) !== countedText(m)
        || (t.channel === "listen" && !sameJson(head[i].meta, m.meta)))) return false;
      // 等待模型时可能新增或撤下归档副本，消息本身没有变化。两个时点的来源都要保留。
      const origins = result.origins ? mergeOrigins(result.origins,
        await watchSourceSpaces(ctx.app, current.spaceId, head.filter(m => m.role === "user"))) : result.origins;
      ctx.signal.throwIfAborted();
      await updateThread(ctx.app, threadId, {
        summary: result.summary, summaryAt: last.createdAt,
        settings: {
          summaryCursor: { messageId: last.id, pending: more },
          ...(origins !== undefined && { summaryOrigins: { hash: sha256(result.summary), spaces: origins } }),
        },
      });
      await setRunOutput(ctx.app, ctx.run.id, { summary: result.summary, summaryBatches: batches + 1, summaryPending: more });
      ctx.signal.throwIfAborted();
      return true;
    });
    if (!written) return { quiet: true };
    summary = result.summary;
    batches++;
    ctx.event("summary-written", { batch: batches, messages: fresh.length, more });
  }
  if (more) ctx.event("status", { text: "还有消息未整理。下次自动整理会接着处理，也可用 /summary refresh 继续。" });
  return { summary };
});

registerRequeueHook(foldQueuedIngest);
registerHandler("archive", runArchive);
registerHandler("ai-policy-draft", async ctx => (await import("./prompt/ai-policy-proposal.ts")).runPolicyDraft(ctx));
registerHandler("archive-rule-draft", draftArchiveRule);
registerHandler("ingest", ctx => runIngest(ctx, {
  handedToMentions, replyLine,
  guests: async () => ({
    ownerInChatKnown: async (app, chatId) => {
      for (const handler of guestPolicyHandlers()) {
        if (!handler.ownerInChat) continue;
        const known = await handler.ownerInChat(app, chatId);
        if (known !== null) return known;
      }
      return null;
    },
  }),
  places: () => import("../../loops/flows/follow/places.ts"),
}));
registerHandler("ingest-shadow", runIngestShadow);
registerHandler("note-review", reviewNotes);
registerHandler("sync", syncSpace);
registerHandler("heartbeat", ctx => heartbeat(ctx, {
  offerDeadlineChecks, queueDeadlineCheck, expireTemporaryRules, labelReplies,
  deferredAsks: channelList,
}));

// 快速通道 (first-look/first-look.ts): probes, the fast first look, and a deep run only when it asks for one.
registerHandler("first-look", async (ctx) => (await import("./first-look/first-look.ts")).firstLookRun(ctx));
// A probe runs inside its caller (rules/probes.ts); one a restart left queued just ends, its caller runs it again.
registerHandler("probe", async (ctx) => (await import("../../loops/rules/probes/probes.ts")).orphanProbe(ctx.run));

// An outside Agent's session run (peer-agent.ts) is open while it is used and closed by a timer; one
// left over from a restart is requeued by the worker and simply ends here.
registerHandler("peer-agent", async () => ({ ended: "服务重启，会话结束；同一会话再次调用会重新打开这条运行" }));

// Speaking practice moved into the English plugin (2026-11-11), which has its tutor assess it: a
// review queued by an older omem just ends.
registerHandler("speaking-review", async () => ({ ended: "口语练习已并入英语学习插件，由陪练评价；这条旧的评价运行不再执行" }));

