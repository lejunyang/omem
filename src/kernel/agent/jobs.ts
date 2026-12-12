import { cardRunAccount, runBeneficiary } from "../identity/run-subjects.ts";
import { requireHostJob } from "../identity/space-jobs.ts";
import { personalContextSpaces } from "../identity/context-ownership.ts";
import { can } from "../identity/permissions.ts";
// Side-effect imports and the registrations below keep their startup order.
import { pairAnswered, pairForRun, finishPairAnswer, pairMeta } from "../../loops/chat/pair/pair-scout.ts";
import "../../context/search/asks/asks-backfill.ts";
import "../runs/holidays.ts";
import { mergeOrigins, summaryOrigins, watchSourceSpaces } from "../base/message-origins.ts";
import { labelReplies, replyLine } from "../../loops/chat/reply-outcomes.ts";
import { executionArgs, type Execution } from "./execution.ts";
import type { App } from "../../core/app.ts";
import type { RuleTrigger } from "../../loops/rules/actions.ts";
import { one, run } from "../../core/db.ts";
import { notify } from "../asks/notify.ts";
import { sameJson, sha256, newId, truncate, localStamp } from "../../core/util.ts";
import { offerDeadlineChecks, queueDeadlineCheck } from "../../context/items/changes/deadline-check.ts";
import { ASSIGNED_SWEEP_RULE, isAssignedSweepRule, notifyAssignedSweep } from "../../context/items/members/assigned-sweep.ts";
import { runCodeTask } from "../../loops/coding/code.ts";
import { deliverToThread, receive, replyAddress } from "./session/inbox.ts";
import { homeFor } from "./host/home.ts";
import { resolveRunProfile, runRole } from "./run/runner.ts";
import { delegatableRole, isBuiltinRole } from "./prompt/builtin-roles.ts";
import { replyOf } from "./types.ts";
import { recheckAnswer } from "../../loops/chat/awareness.ts";
import { reviseHollow } from "../../loops/chat/reply-check.ts";
import { stageResult } from "../../loops/coding/tasks/stage-results.ts";
import { retireRecordedSession } from "./session/session-cleanup.ts";
import { maybeSummarize, threadTurn } from "./session/sessions.ts";
import { readAgentSpec } from "./prompt/specs.ts";
import { addMessage, getThread, handedReportAgent, threadMessages, updateThread, messagesById } from "./session/threads.ts";
import { addRunEvent, getRun, registerRequeueHook, ResumeAfterAiLogin, runUser, registerHandler, setRunOutput, type RunContext } from "./run/runs.ts";
import { aiLoginWait } from "./credentials/credential-wait.ts";
import { expireTemporaryRules } from "../../loops/supervise/wakes.ts";
// Also registers the kb-scout handler (channels/lark-knowledge.ts).
import { readsSince } from "../../adapters/channels/lark/docs/lark-knowledge.ts";
import "../../context/profiles/profile-jobs.ts";
import "../../loops/coding/tasks/req-split.ts";
// Assessing someone else's technical design (designs/assess.ts).
import "../../loops/designs/assess.ts";
// A delegation's design: confirming it (the card's answer) and going on to code once it is (designs/work.ts).
import "../../loops/designs/work.ts";
// Wiki: investigating open questions (wiki-resolve) and the one-time move of old “还没查清” sections (wiki-migrate).
import "../../context/wiki/verify.ts";
import "../../context/wiki/migrate.ts";
import "../../loops/supervise/supervisor-report.ts";
import { foldQueuedIngest, runArchive, draftArchiveRule, runIngest, runIngestShadow } from "../../context/sources/jobs/ingest.ts";
// The nightly write-up of the owner's work state and person cards (agents/work-state-job.ts).
import "../../context/work/work-state-job.ts";
// Work lines: the daily next-step card and the line proposals' card answer here (items/lines.ts).
import "../../context/items/work/lines.ts";
import { reviewMemories, settleItems, heartbeat, dream, brief, checkScheduledTask } from "./jobs/periodic.ts";
import "../../context/sources/quality/audit.ts";
import "../../context/wiki/corrections.ts";
// Also registers the mention handler (someone looking for the owner: triage, then maybe a handling).
import { handedToMentions, mentionTools, runMentionHandling, type MentionInfo } from "../../loops/mentions/mentions.ts";
// The Feishu channel of 有人找你 (runs queued before a restart find it registered).
import "../../adapters/channels/lark/messages/lark-mentions.ts";
// Review rounds after a confirmed plan, and the owner's answers to review asks.
import "../../loops/coding/review/review-chain.ts";
// Owner questions of task-driven delegations are answered through cards too.
import "../../loops/coding/code-loop.ts";
import { agent, quietOf, quietReason } from "./jobs/role.ts";
import { reviewNotes, organizeMemories } from "../../context/memory/jobs/review.ts";
import { planWiki, writeWiki, lintWiki, organizeWiki, syncSpace } from "../../context/wiki/jobs/pages.ts";
import { organizeSkills } from "../../context/skills/jobs/organize.ts";
import { tutor, feedGoal } from "../../loops/learn/jobs/cards.ts";

export { scheduleIngest, INGEST_BATCH, foldQueuedIngest } from "../../context/sources/jobs/ingest.ts";
export { scheduleMemoryReview, scheduleMemoryOrganize, scheduleNoteReview } from "../../context/memory/jobs/review.ts";
export { sweepItems, itemDigestDue, sendItemDigests, dreamSince, DREAM_STOCK_BATCH, dreamStockBatch } from "./jobs/periodic.ts";
export { stalePages, staleBrief, syncSubmodules, scheduleSpaceSync, type PageBrief } from "../../context/wiki/jobs/pages.ts";
export { learningTick } from "../../loops/learn/jobs/cards.ts";

registerHandler("tab-plan", async ctx => (await import("../../adapters/remote/browser/browser-tabs-plan.ts")).runTabPlan(ctx));

registerHandler("supervise", async ctx => (await import("../../loops/supervise/supervisor.ts")).runSupervisor(ctx));
registerHandler("lark-resource-parse", async ctx => (await import("../../adapters/channels/lark/docs/lark-resource-parse.ts")).parseLarkResource(ctx));

// ---------------------------------------------------------------- conversations

export { addMessage, conversationMessages, ensureConversation } from "./session/threads.ts";

/**
 * Ask the assistant (web, CLI, tests). Goes through the same inbox as chat
 * channels: commands, thread resolution, burst merging, per-thread lanes.
 */
export async function ask(app: App, input: { text: string; ownerText?: boolean; spaceId?: string; conversationId?: string; itemId?: string; channel?: string; externalId?: string; userId?: string; meta?: Record<string, unknown> }) {
  const r = await receive(app, {
    userId: input.userId,
    text: input.text,
    ownerText: input.ownerText,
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
    const thread = getThread(ctx.app, String(ctx.run.input.conversationId));
    const original = cardRunAccount(ctx.app, ctx.run.input.cardTurnOf, thread);
    if (!original || original.userId !== runUser(ctx.app, ctx.run.id) ||
        (ctx.run.input.userId && ctx.run.input.userId !== original.userId) ||
        (original.spaceId && original.spaceId !== ctx.run.spaceId)) throw new Error("卡片原会话的账号、空间或授权已变化");
  }
  if (ctx.run.input.itemStepApproval) return (await import("../../loops/flows/takeover.ts")).runApprovedItemStep(ctx, runAsk);
  if (!ctx.run.input.separated) return runAsk(ctx);
  const thread = getThread(ctx.app, String(ctx.run.input.conversationId));
  const [chatId, topic] = (thread.key ?? "").split("#");
  if (!chatId || !topic || !thread.settings.lastMessageId) return runAsk(ctx);
  const { startReplyProgress } = await import("../../adapters/channels/lark/cards/lark-progress.ts");
  const { botOfChannel, withBot } = await import("../../adapters/channels/lark/bot-context.ts");
  const { finishCot } = await import("../../adapters/channels/lark/cards/lark-cot.ts");
  const { showThinking } = await import("../../adapters/channels/lark/cards/lark-agent-cot.ts");
  const own = runUser(ctx.app, ctx.run.id) === "owner" && !messagesById(ctx.app, thread.id, ctx.run.input.messageIds).some(m => m.meta.asker);
  return withBot(botOfChannel(thread.channel), async () => {
    const progress = startReplyProgress(ctx.app, { chatId, messageId: thread.settings.lastMessageId!, inThread: true }, ctx.run.id,
      { bubble: showThinking(ctx.app, own), fallbackCard: false });
    let ok = false;
    try { const out = await runAsk(ctx); ok = true; return out; }
    finally { finishCot(ctx.app, ctx.run.id, ok); await progress.close(); }
  });
});

async function runAsk(ctx: RunContext) {
  return stageResult(ctx, "conversation/turn", "对话轮次", () => answerTurn(ctx));
}

async function answerTurn(ctx: RunContext) {
  const input = ctx.run.input as { conversationId: string; messageIds?: string[]; messageId?: string; userId?: string };
  const ids = input.messageIds ?? (input.messageId ? [input.messageId] : []);
  const all = threadMessages(ctx.app, input.conversationId, { limit: 400 });
  const msgs = all.filter((m) => ids.includes(m.id));
  const instance = (await import("../../loops/situations/instances.ts")).instanceOfThread(ctx.app, input.conversationId);
  if (instance?.status === "ended") return { answer: "", quiet: true, skipped: "这一次跟进已结束" };
  if (!msgs.length) return { answer: "", skipped: "消息已不存在" };
  const passed = ctx.run.input.passedOn as { frontRunId: string } | undefined;
  const passedIds = passed && one<{ input: string }>(ctx.app.db, "select input from runs where id=? and kind='front'", passed.frontRunId);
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
    const task = autoFollowFor(ctx.app, coordinate ? "agentWork" : "code", queuedWork);
    if (task) {
      const { wakeSupervisor } = await import("../../loops/supervise/supervisor.ts");
      wakeSupervisor(ctx.app, task.id, `接手此前排队的协调 ${ctx.run.id}：${ctx.run.title}。相关消息：${ids.join("、")}`);
      return { answer: "", quiet: true, supervisedBy: task.id };
    }
  }
  if (handedOff?.kind === "code") {
    const { reportedSince } = await import("../../loops/coding/tasks/code-chain.ts");
    const by = reportedSince(ctx.app, input.conversationId, handedOff, ctx.run.id);
    if (by) {
      ctx.event("status", { text: `这一轮的结果 ${by} 已经告诉本人了，不再汇报` });
      return { answer: "", quiet: true, skipped: `已由 ${by} 汇报` };
    }
  }
  // A watched group's batch: the decision model screens it first (channels/lark-watch.ts prefilterBatch).
  if (msgs.every((m) => typeof m.meta.speaker === "string")) {
    const { prefilterBatch } = await import("../../adapters/channels/lark/messages/lark-watch.ts");
    const skipped = await prefilterBatch(ctx.app, input.conversationId, msgs, ctx.signal, { ref: ctx.run.id, reason: (text) => ctx.event("status", { text }) });
    if (skipped) {
      ctx.event("status", { text: `预筛：这一批不用看（${skipped}）` });
      // Kept in the conversation, so the next batch's handler knows these were seen.
      addMessage(ctx.app, input.conversationId, "assistant", `（预筛跳过这 ${msgs.length} 条：${skipped}）`, ctx.run.id, { replyTo: ids, prefiltered: true });
      return { answer: "", quiet: true, prefiltered: skipped };
    }
  }
  let r;
  try {
    r = await stageResult(ctx, "conversation/answer", "对话回答", () => threadTurn(ctx, input.conversationId, msgs, input.userId ?? runUser(ctx.app, ctx.run.id)));
    pairAnswered(ctx.app, ctx.run.id, r.text);
  } catch (e) {
    // A restart cut it off: it continues after the restart, nothing to say.
    const { graceForInterrupt, isStopping } = await import("./run/runs.ts");
    await graceForInterrupt(e, ctx.signal);
    if (ctx.signal.aborted || isStopping()) throw e;
    // Nobody waits on a coordination turn: say it stopped, where the owner follows the work.
    if (coordinate) await deliverCoordination(ctx, coordinate, `协调这一轮时出错，工作停在这里：${(e as Error).message}\n\n回复这条话题可以让我接着做。`, { failed: true }).catch(() => {});
    // A card answer, handed-back result or front transfer posts its own answer, including failure.
    else if (handedOff || ctx.run.input.fromAsk || passed || separated || posting) {
      if (passed || separated || posting) setRunOutput(ctx.app, ctx.run.id, { channelDelivered: true });
      await deliverToThread(ctx.app, input.conversationId, `这一轮没做完就停了：${truncate((e as Error).message.split("\n")[0], 300)}\n\n回复“重试”或接着说，我从这里继续。`, { runId: ctx.run.id, replyTo: ids, failed: true, ...passedAddress })
        .catch((err: Error) => console.warn(`[omem] 运行 ${ctx.run.id} 失败的消息没发出：${err.message}`));
    }
    throw e;
  }
  run(ctx.app.db, "update runs set profile_id = ? where id = ?", r.profileId, ctx.run.id);
  let answer = r.text.trim() || "（Agent 没有给出文字回答）";
  if (instance && msgs.some(m => m.meta.situationClose)) {
    (await import("../../loops/situations/instances.ts")).finishSituation(ctx.app, instance.userId, instance.id, undefined, ctx.run.id);
    addMessage(ctx.app, input.conversationId, "assistant", answer, ctx.run.id, { replyTo: ids });
    return { answer, quiet: true, session: r.mode };
  }
  if (coordinate) {
    const id = await deliverCoordination(ctx, coordinate, answer, { agent: r.agent, session: r.mode, replyTo: ids });
    maybeSummarize(ctx.app, input.conversationId);
    return { answer, messageId: id, session: r.mode };
  }
  // Nobody waits on it and the owner spoke in its scope meanwhile: one more turn with their words first (awareness.ts).
  if (!ctx.run.input.itemStepApproval) {
    answer = await recheckAnswer(ctx, answer, async (prompt) => (await threadTurn(ctx, input.conversationId, msgs, input.userId ?? runUser(ctx.app, ctx.run.id), prompt, "conversation/recheck")).text);
    // A reply that says nothing (only what it is about to do, a bare “收到”, only ways out): back to it once (reply-check.ts).
    answer = await reviseHollow(ctx, answer, async (prompt) => (await threadTurn(ctx, input.conversationId, msgs, input.userId ?? runUser(ctx.app, ctx.run.id), prompt, "conversation/revise")).text);
  }
  const pair = pairForRun(ctx.app, ctx.run.id);
  if (pair) answer = await finishPairAnswer(ctx, pair, answer);
  // The first backend's safeguards declined the request and another answered: one line under the answer says so.
  if (r.refused) answer += `\n\n（${r.refused}。）`;
  const pairing = pair ? { pairing: pairMeta(pair) } : {};
  if (pair) ctx.output(pairing);
  // What the command noted (another backend that answers to the same name) is for whoever typed it, in the run's
  // steps, not in the answer the chat gets.
  const notes = ctx.run.input.commandNotes as string[] | undefined;
  for (const text of notes ?? []) addRunEvent(ctx.app, ctx.run.id, "status", { text });
  // It said it has nothing to say (stay_quiet, only where nobody waits on the turn): nothing is posted.
  const quiet = quietReason(ctx.app, ctx.run.id);
  // Woken by a wake-up it set: nobody waits on it either.
  if ((ctx.run.input as { wake?: unknown }).wake && msgs.every((m) => !!m.meta.wake)) {
    if (quiet) return { answer, quiet: true, session: r.mode };
    // Woken inside a multi-agent work and it only handed out the next round: like a coordination
    // turn, kept in the work conversation (settings → 过程消息).
    const { workInConversation, onlyMovedOn } = await import("../../context/work/agent-work.ts");
    const work = workInConversation(ctx.app, input.conversationId);
    if (work && onlyMovedOn(ctx.app, ctx.run.id, work.askRunId, ids)) {
      const id = addMessage(ctx.app, input.conversationId, "assistant", answer, ctx.run.id, { ...pairing, agent: r.agent, session: r.mode, replyTo: ids, progressOnly: true });
      return { answer, messageId: id, session: r.mode };
    }
    await deliverToThread(ctx.app, input.conversationId, answer, { ...pairing, runId: ctx.run.id, agent: r.agent, session: r.mode, replyTo: ids });
    maybeSummarize(ctx.app, input.conversationId);
    return { answer, session: r.mode };
  }
  // A first look's card said it was still looking (or the owner asked it to): the card hears how it ended.
  if (msgs.some((message) => message.meta.firstLookRequested || message.meta.firstLook)) {
    await (await import("../../loops/intake/listen-first-look.ts")).deliverRequestedLooks(ctx.app, ctx.run, msgs, quiet ? null : answer);
  }
  // A watched group's batch with nothing to do: kept in the conversation, out of the run list.
  if (msgs.every((m) => typeof m.meta.speaker === "string") && quiet) {
    const id = addMessage(ctx.app, input.conversationId, "assistant", answer, ctx.run.id, { ...pairing, agent: r.agent, session: r.mode, replyTo: ids });
    return { answer, messageId: id, quiet: true, session: r.mode };
  }
  // Woken by a result (a coding delegation ended) or by tasks waiting on it: nobody waits on this turn, so it is posted.
  const handoff = (ctx.run.input as { handoff?: { kind: string; workId?: string } }).handoff;
  if (handoff || ctx.run.input.fromAsk || passed || separated || posting) {
    // What the turn left unsettled is said where the owner reads it, not left as a silent wait.
    const { listTasks, taskLabel } = await import("../../loops/coding/tasks/code-tasks.ts");
    const left = handoff?.workId ? listTasks(ctx.app, handoff.workId).filter((t) => t.state === "assistant") : [];
    if ((handoff?.kind === "code-tasks" || handoff?.kind === "design" || handoff?.kind === "code") && quiet && !left.length) return { answer, quiet: true, session: r.mode };
    const note = left.length ? `\n\n（${left.map((t) => `${taskLabel(t.seq)}「${truncate(t.title, 40)}」`).join("、")} 交给了助手，这一轮还没处理，交办在这几项上停着。）` : "";
    answer = `${quiet ? "" : answer}${note}`.trim() || answer;
    await deliverToThread(ctx.app, input.conversationId, answer, { ...pairing, runId: ctx.run.id, agent: r.agent, session: r.mode, replyTo: ids, ...passedAddress });
    maybeSummarize(ctx.app, input.conversationId);
    return { answer, session: r.mode, channelDelivered: true };
  }
  const login = aiLoginWait(ctx.app, ctx.run.id);
  if ((ctx.run.input.recoverReply || login) && !ctx.signal.aborted) {
    await deliverToThread(ctx.app, input.conversationId, answer, { ...pairing, runId: ctx.run.id, agent: r.agent, session: r.mode, replyTo: ids, recoverReply: true, ...(login?.replyTo ? { larkReplyTo: login.replyTo, larkInThread: !!login.inThread } : {}) });
    maybeSummarize(ctx.app, input.conversationId);
    return { answer, session: r.mode, channelDelivered: true };
  }
  const id = addMessage(ctx.app, input.conversationId, "assistant", answer, ctx.run.id, { ...pairing, agent: r.agent, session: r.mode, replyTo: ids });
  maybeSummarize(ctx.app, input.conversationId);
  return { answer, messageId: id, session: r.mode };
}

/**
 * The main assistant's reply after agents reported: posted where the owner follows the work (its
 * Feishu topic, else the conversation it was asked from), with each agent's full report folded below.
 */
export async function deliverCoordination(ctx: RunContext, coordinate: { workId: string; sourceRunIds?: string[] }, answer: string, meta: Record<string, unknown> = {}) {
  const { refreshWork, workDeliveryTarget, onlyMovedOn } = await import("../../context/work/agent-work.ts");
  const work = refreshWork(ctx.app, coordinate.workId);
  const workConv = (ctx.run.input as { conversationId: string }).conversationId;
  const reports = (coordinate.sourceRunIds ?? []).map((id) => {
    const row = one<{ input: string; output: string | null; status: string; error: string | null }>(ctx.app.db, "select input, output, status, error from runs where id = ?", id);
    if (!row) return "";
    const agent = String((JSON.parse(row.input) as { spec?: string }).spec ?? "Agent");
    const body = row.status === "done" ? String((JSON.parse(row.output ?? "{}") as { answer?: string }).answer ?? "") : `失败：${row.error ?? ""}`;
    return `**${agent}**（运行 ${id}）\n\n${body}`;
  }).filter(Boolean);
  const details = reports.length ? { details: reports.join("\n\n---\n\n"), detailsTitle: reports.length > 1 ? `${reports.length} 份完整报告` : `完整报告（${reports[0].slice(2, reports[0].indexOf("**", 2))}）` } : {};
  // Where the owner follows the work: its topic or where it was asked — or wherever they carried the
  // work on since it started (agents/home.ts).
  const planned = work ? workDeliveryTarget(ctx.app, work) : workConv;
  const startedAt = one<{ created_at: string }>(ctx.app.db, "select created_at from conversations where id = ?", work?.workConversationId ?? workConv)?.created_at ?? "";
  const target = homeFor(ctx.app, ctx.run.id, planned, startedAt);
  const full = { ...meta, runId: ctx.run.id, coordinate: coordinate.workId, ...details };
  // It only handed out the next round (settings → 过程消息: milestones): kept in the work
  // conversation, not posted; the topic's progress card shows the work moving on.
  const answered = (ctx.run.input as { messageIds?: string[] }).messageIds ?? [];
  if (!meta.failed && onlyMovedOn(ctx.app, ctx.run.id, coordinate.workId, answered)) {
    return addMessage(ctx.app, workConv, "assistant", answer, ctx.run.id, { ...full, progressOnly: true });
  }
  // The work conversation keeps the reply either way (the assistant's next turn reads it there).
  const id = target === workConv ? null : addMessage(ctx.app, workConv, "assistant", answer, ctx.run.id, full);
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
    rule?: { id: string; name: string; runAs?: string[]; runAsAnyone?: boolean };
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
  if (assignedSweep && !isAssignedSweepRule(ctx.app, rule?.id)) return { quiet: true };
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
  let resumeSessionId: string | undefined = resumeRule;
  let fullTask = task;
  if (triggers && (triggers.length + (moreTriggers ?? 0) > 1 || ctx.run.input.frontRuleContinuation)) {
    const { markRuleFrontHandled, triggerNote } = await import("../../loops/chat/steer.ts");
    const separate = (rule as { mergeReply?: string } | undefined)?.mergeReply === "separate";
    markRuleFrontHandled(ctx.app, triggers, ctx.run.id);
    if (ctx.run.input.frontRuleContinuation) fullTask = `下方原规则任务只作背景；这次只处理文末的追加事件，不要重做原事件的操作。\n\n${fullTask}`;
    fullTask = `${fullTask}\n\n---\n\n${triggerNote(ctx.run.input.frontRuleContinuation ? triggers : triggers.slice(1), moreTriggers ?? 0, !!lark?.chats?.length, separate ? "排队期间" : "上一轮处理期间", separate)}`;
  }
  if (resumeFromRun && !resumeSessionId) {
    const previous = getRun(ctx.app, resumeFromRun);
    const same = previous.input.spec === name && previous.spaceId === ctx.run.spaceId
      && runUser(ctx.app, previous.id) === runUser(ctx.app, ctx.run.id)
      && sameJson(previous.input.execution, execution) && sameJson(previous.input.assistantScope, assistantScope);
    if (same && previous.status === "done") resumeSessionId = previous.output.sessionId as string | undefined;
  }
  if (agentWorkId && !ctx.run.input.boardTaskId) {
    const { refreshWork, workContext } = await import("../../context/work/agent-work.ts");
    const work = refreshWork(ctx.app, agentWorkId);
    if (work) {
      const prev = [...work.rounds].reverse().find((x) => x.agent === name && x.runId !== ctx.run.id && x.status === "done");
      const previous = prev ? getRun(ctx.app, prev.runId) : undefined;
      const expected = resolveRunProfile(ctx.app, { userId: runUser(ctx.app, ctx.run.id), actor: spec ? { spec } : { role }, ...executionArgs(execution) });
      const ai = { profile: expected.id, model: expected.model, effort: expected.effort };
      const compatible = previous?.output.ai ? sameJson(previous.output.ai, ai) : previous?.profileId === expected.id && !previous.input.execution && !execution;
      resumeSessionId = compatible && sameJson(previous?.input.assistantScope, assistantScope) ? previous?.output.sessionId as string | undefined : undefined;
      const context = workContext(ctx.app, work, ctx.run.id);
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
  if (retryOf) fullTask = `${(await import("./run/retry.ts")).attemptNote(ctx.app, retryOf)}\n\n---\n\n${fullTask}`;
  const spaceId = ctx.run.spaceId ?? spec?.space ?? "personal";
  const spaces = spec && assistantScope && !spec.spaces.includes("*")
    ? [spaceId, ...spec.spaces].filter(id => !assistantScope.spaces || assistantScope.spaces.includes(id))
    : assistantScope?.spaces;
  const device = ctx.run.input.boardDevice as import("../../context/work/work-device.ts").BoardDevice | undefined;
  const scheduledScope = await checkScheduledTask(ctx);
  const go = (resume?: string, turnTask = fullTask, stageKey = "agent/task") => {
    let readScope = scheduledScope ? scheduledScope() : assistantScope?.readScope;
    if (ctx.run.input.resumeFromCard) {
      const prior = resumeFromRun && cardRunAccount(ctx.app, resumeFromRun);
      const next = cardRunAccount(ctx.app, ctx.run.id);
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
      // Runs nobody waits on may end saying nothing (stay_quiet, quiet.ts); a rule's may report it could not do its job.
      addTools: [...(rule ? ["report_rule_failure"] : []), ...(assignedSweep ? ["sync_assigned_item"] : []), ...(rule?.runAs?.length || rule?.runAsAnyone ? ["act_as"] : []), ...(rule || silent || meeting || (ctx.run.input as { wake?: boolean }).wake ? ["stay_quiet"] : []),
        // A look at a line hands in what it found (items/lines.ts); it may also find nothing new.
        ...((ctx.run.input as { lineState?: string }).lineState ? ["submit_line_state", "stay_quiet"] : []), ...mentionTools((ctx.run.input as { mention?: MentionInfo }).mention), ...(meeting?.suggest ? ["meeting_suggest"] : []),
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
      signal: ctx.signal,
      onEvent: (e) => ctx.event(e.type, e),
      resumeSessionId: resume,
      // A rule's run keeps its session for a trigger that joins after it ends (rules/actions.ts).
      persistSession: (!!agentWorkId && !ctx.run.input.boardTaskId) || !!silent || !!meeting || (!!triggers && !!ctx.run.lane),
      lark: assistantScope?.lark ?? lark,
    });
  };
  const previousSession = resumeSessionId ?? getRun(ctx.app, ctx.run.id).output.sessionId;
  let r;
  try { r = await go(resumeSessionId); }
  catch (e) {
    if (e instanceof ResumeAfterAiLogin || !resumeSessionId || ctx.signal.aborted || (e as Error).message === "CANCELLED") throw e;
    ctx.event("status", { text: "无法接上上一轮的 Agent 会话，改用新会话（带这项工作的经过）" });
    r = await go(undefined);
  }
  if (typeof previousSession === "string" && r.sessionId && previousSession !== r.sessionId)
    await retireRecordedSession(ctx.app, previousSession, e => ctx.event(e.type, e));
  run(ctx.app.db, "update runs set profile_id = ? where id = ?", r.profileId, ctx.run.id);
  // The report proper: what the agent wrote after its last tool call (its narration on the way is
  // in the run's events). Work rounds go to the main assistant, which writes the reply (agent-work.ts).
  let answer = replyOf(r).trim() || "（没有输出）";
  if (assignedSweep) {
    notifyAssignedSweep(ctx.app, ctx.run.id);
    return { answer, ai: r.ai };
  }
  // A run nobody waits on whose answer is posted: when the owner spoke in its scope meanwhile, one more
  // turn with their words (awareness.ts). Silent and meeting runs post through tools, checked there.
  // A 有人找你 handling that handed its result in (mention_result, checked when it was called): what it
  // wrote after that only closes the turn and is not posted, so there is nothing to look over again.
  const handedIn = !!getRun(ctx.app, ctx.run.id).output.mentionResult;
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
  }
  // A line's next step the owner said 就这么做 to: done, its conclusion goes to the line and the owner (items/lines.ts).
  const lineNext = (ctx.run.input as { lineNext?: string }).lineNext;
  if (lineNext) await (await import("../../context/items/work/lines.ts")).nextRunDone(ctx.app, lineNext, ctx.run.id, answer).catch((e: Error) => console.warn(`[omem] 下一步的结果没有记好：${e.message}`));
  // A meeting listened to for a 「关注」: what it noted, and the summary, go into that 关注's conversation too.
  const listenMeeting = (ctx.run.input as { listenMeeting?: import("../../loops/intake/listen-meetings.ts").ListenMeetingRun }).listenMeeting;
  if (listenMeeting && !quietReason(ctx.app, ctx.run.id)) (await import("../../loops/intake/listen-meetings.ts")).noteMeetingRun(ctx.app, listenMeeting, ctx.run.id, answer);
  // News of its own (a meeting's conclusion, which also carries the rule that brought the bot in):
  // posted in the chat itself, not in the topic the conversation last replied in (lark-bot.ts).
  const topLevel = (ctx.run.input as { topLevel?: boolean }).topLevel ? { topLevel: true } : {};
  if ((ctx.run.input as { wake?: boolean }).wake) {
    // A wake-up's process bubble is held until now: drop it when there is nothing to say, else
    // show it before the reply below.
    const quiet = !!quietReason(ctx.app, ctx.run.id);
    await (await import("../../adapters/channels/lark/cards/lark-cot.ts")).endCot(ctx.app, ctx.run.id, { ok: true, quiet });
    if (quiet) return { answer, quiet: true, ai: r.ai, ...(r.sessionId ? { sessionId: r.sessionId } : {}) };
  }
  if (silent || meeting || getRun(ctx.app, ctx.run.id).output.ruleFailure) {
    // Whatever it had to say it already posted (or told the owner); the text stays in the run.
  } else if (rule && quietReason(ctx.app, ctx.run.id)) {
    // A first look's deep run with nothing to add: its first message is told so (rules/first-look.ts).
    if (ctx.run.input.firstLook) await (await import("../../loops/rules/listen/first-look.ts")).deliverDeep(ctx.app, getRun(ctx.app, ctx.run.id), null);
    // Nothing more to say. When it already posted (lark_send, to @ someone) its bubble stays: it did
    // work; with nothing posted the bubble goes too.
    if (!one(ctx.app.db, "select 1 from lark_sent where run_id = ? limit 1", ctx.run.id)) return { answer, quiet: true, ai: r.ai, ...(r.sessionId ? { sessionId: r.sessionId } : {}) };
  } else if (rule) {
    // Deliver to the rule's configured destination or notify the beneficiary privately.
    if (ctx.run.input.firstLook) await (await import("../../loops/rules/listen/first-look.ts")).deliverDeep(ctx.app, getRun(ctx.app, ctx.run.id), answer);
    else if (threadId) await deliverToThread(ctx.app, threadId, answer, { runId: ctx.run.id, agent: name, rule: rule.id, ...topLevel });
    else if (replyAt) {
      const { sendLark } = await import("../../adapters/channels/lark/messages/lark-send.ts");
      const { resolveCitations } = await import("../channels/common.ts");
      await sendLark({ replyTo: replyAt.messageId, inThread: replyAt.inThread !== false, bot: lark?.bot, runId: ctx.run.id }, { markdown: await resolveCitations(ctx.app, answer, { runId: ctx.run.id, chatId: replyAt.chatId }) });
    }
    else notify(ctx.app, { userId: runBeneficiary(ctx.app, ctx.run.id), title: `${name}（规则「${rule.name}」）`, body: truncate(answer, 3000), runId: ctx.run.id, link: `#/runs/${ctx.run.id}`, agentInitiated: true });
  } else if (threadId && !agentWorkId && ctx.run.parentId && !(ctx.run.input as { wake?: boolean }).wake) {
    // A plain run_agent from an assistant turn: the report is material for that assistant, not a message (wakes.ts).
    // The owner's own "/as name task" has no parent turn and still answers in the thread.
    (await import("../../loops/supervise/wakes.ts")).returnChildReport(ctx.app, { id: ctx.run.id, parentId: ctx.run.parentId ?? null }, threadId, name, task, answer);
  } else if (threadId && !agentWorkId) await deliverToThread(ctx.app, threadId, `**${name}** 完成了「${truncate(task, 40)}」：\n\n${answer}`, { runId: ctx.run.id, agent: name, ...topLevel });
  return { answer, ai: r.ai, ...(r.sessionId ? { sessionId: r.sessionId } : {}) };
}

registerHandler("thread-summary", async (ctx) => {
  const { threadId } = ctx.run.input as { threadId: string };
  const t = getThread(ctx.app, threadId);
  const fresh = threadMessages(ctx.app, threadId, { after: t.summaryAt, limit: 80 }).filter((m) => !m.meta.command);
  if (!fresh.length) return { quiet: true };
  // Group members in a 关注's conversation speak for themselves: only the owner's own words are “本人”.
  const who = (m: (typeof fresh)[number]) => (m.role === "user" ? (typeof m.meta.speaker === "string" ? m.meta.speaker : typeof m.meta.asker === "string" ? m.meta.asker : "本人") : handedReportAgent(m.meta) ? `${handedReportAgent(m.meta)} 交回的报告` : m.meta.interim === true ? "助理（中途消息）" : "助理");
  const transcript = fresh.map((m) => `${who(m)}（${localStamp(m.createdAt, ctx.app.config.timezone)}）：${truncate(m.text, 1200)}`).join("\n\n");
  const listening = t.channel === "listen"
    ? "\n\n这是助手替本人关注的群（一个或几个）的会话：写成三段，“在聊的话题”（谁在推进什么）、“没结的问题”（谁问了什么、还在等什么）、“已有结论”（定了什么、查清了什么，带人名）。只写群里的事，不写助手的处理过程。"
    : "";
  // Who the groups and people of the talk are, as on record (sources/run-context.ts), so the summary names them right.
  // A group's summary is read by whoever talks there later: only what is shared, never the owner's cards.
  const { peopleChatsContext, readerFor, speakersOfChat } = await import("../../context/sources/run-context.ts");
  const chats = [...new Set([...(t.channel.startsWith("lark") && t.key?.startsWith("oc_") ? [t.key.split("#")[0]] : []), ...fresh.map((m) => m.meta.chatId).filter((c): c is string => typeof c === "string")])];
  const known = peopleChatsContext(ctx.app, { chats, people: chats.flatMap((c) => speakersOfChat(ctx.app, c, { limit: 4 })) },
    readerFor(ctx.app, t.userId, [t.spaceId], t.channel === "listen" || !!t.settings.group), { heading: "## 涉及的群和人（整理记下的画像，供写对名字和角色；不是对话内容）", lines: false, maxChars: 1500 });
  const task = `${t.summary ? `## 之前的摘要\n\n${t.summary}\n\n` : ""}## 之后的新对话\n\n${transcript}${listening}${known ? `\n\n${known}` : ""}`;
  const origins = t.channel === "listen"
    ? mergeOrigins(summaryOrigins(t), watchSourceSpaces(ctx.app, t.spaceId, fresh.filter(m => m.role === "user")))
    : undefined;
  const r = await agent(ctx, "summarizer", t.spaceId, task, [t.spaceId]);
  const summary = r.text.trim();
  if (summary) updateThread(ctx.app, threadId, {
    summary, summaryAt: fresh[fresh.length - 1].createdAt,
    ...(origins !== undefined && { settings: { summaryOrigins: { hash: sha256(summary), spaces: origins } } }),
  });
  return { summary };
});

registerRequeueHook(foldQueuedIngest);
registerHandler("archive", runArchive);
registerHandler("ai-policy-draft", async ctx => (await import("./prompt/ai-policy-proposal.ts")).runPolicyDraft(ctx));
registerHandler("archive-rule-draft", draftArchiveRule);
registerHandler("ingest", ctx => runIngest(ctx, {
  handedToMentions, replyLine,
  guests: () => import("../../adapters/channels/lark/bot/lark-guest.ts"),
  findings: () => import("../../loops/flows/follow/findings.ts"),
  places: () => import("../../loops/flows/follow/places.ts"),
}));
registerHandler("ingest-shadow", runIngestShadow);
registerHandler("note-review", reviewNotes);
registerHandler("memory-review", reviewMemories);
registerHandler("memory-organize", organizeMemories);
registerHandler("skill-organize", organizeSkills);
registerHandler("item-settle", settleItems);
registerHandler("wiki-plan", planWiki);
registerHandler("wiki-write", writeWiki);
registerHandler("wiki-lint", lintWiki);
registerHandler("wiki-organize", organizeWiki);
registerHandler("sync", syncSpace);
registerHandler("heartbeat", ctx => heartbeat(ctx, {
  offerDeadlineChecks, queueDeadlineCheck, expireTemporaryRules, labelReplies,
  deferredAsks: () => import("../../adapters/channels/lark/cards/lark-asks.ts"),
}));
registerHandler("dream", dream);
registerHandler("brief", ctx => brief(ctx, readsSince));

// ------------------------------------------------------------------ curate

registerHandler("curate", async (ctx) => {
  const { userId, spaceId } = requireHostJob(ctx.app, ctx.run);
  const { direction } = ctx.run.input as { direction?: string };
  if (!direction?.trim()) return { quiet: true, summary: "还没有设置筛选方向" };
  const { previewUnsubscribed } = await import("../../adapters/channels/lark/lark-personal.ts");
  const chats = await previewUnsubscribed(ctx.app);
  if (!chats.length) return { quiet: true, summary: "没有新的候选群" };
  const task = [
    `筛选方向：${direction}`,
    `还没订阅的群（最近三天的消息预览）：\n${chats.map((c) => `### ${c.name}（${c.chatId}）\n${c.preview.map((p) => `- ${p}`).join("\n") || "（最近没有消息）"}`).join("\n\n")}`,
  ].join("\n\n");
  const spaces = personalContextSpaces(ctx.app, userId);
  const r = await agent(ctx, "curator", spaceId, task, spaces, spaces);
  return quietOf(ctx, r.text);
});

registerHandler("tutor", tutor);
registerHandler("learn-feed", feedGoal);

registerHandler("code", runCodeTask);

// A rule that waits to see whether anyone responds: its time is up (rules/engine.ts).
registerHandler("rule-fire", async (ctx) => {
  const { ruleId, key, event, actions, reason, discussion, outputs, wait, since } = ctx.run.input as { ruleId: string; key: string; event: import("../../loops/rules/types.ts").RuleEvent; actions?: import("../../loops/rules/types.ts").RuleAction[]; reason?: string; discussion?: string; outputs?: import("../../loops/rules/probes/probes.ts").StepOutput[]; wait?: Extract<import("../../loops/rules/types.ts").RuleAction, { type: "wait-message" }>; since?: number };
  // A “wait for a message” step: read that chat until the message comes, then the actions after it.
  if (wait) return (await import("../../loops/rules/fast.ts")).waitThenAct(ctx.app, { ruleId, key, event, wait, actions: actions ?? [], reason, since: since ?? Date.now() }, ctx.signal, ctx.run);
  const { fireAfterWait } = await import("../../loops/rules/engine.ts");
  // `actions`: what followed a delay in the rule (rules/actions.ts); otherwise a wait for a response.
  return fireAfterWait(ctx.app, ruleId, key, event, actions ? { actions, reason, discussion, outputs } : undefined, ctx.run);
});

// A rule's script (rules/script.ts): approved on its card, or not needing approval.
registerHandler("rule-script", async (ctx) => (await import("../../loops/rules/script.ts")).runScript(ctx.app, ctx.run, ctx.signal));

// 快速通道 (rules/first-look.ts): probes, the fast first look, and a deep run only when it asks for one.
registerHandler("first-look", async (ctx) => (await import("../../loops/rules/listen/first-look.ts")).firstLookRun(ctx));
// A probe runs inside its caller (rules/probes.ts); one a restart left queued just ends, its caller runs it again.
registerHandler("probe", async (ctx) => (await import("../../loops/rules/probes/probes.ts")).orphanProbe(ctx.run));

// An outside Agent's session run (peer-agent.ts) is open while it is used and closed by a timer; one
// left over from a restart is requeued by the worker and simply ends here.
registerHandler("peer-agent", async () => ({ ended: "服务重启，会话结束；同一会话再次调用会重新打开这条运行" }));

// Speaking practice moved into the English plugin (2026-11-11), which has its tutor assess it: a
// review queued by an older omem just ends.
registerHandler("speaking-review", async () => ({ ended: "口语练习已并入英语学习插件，由陪练评价；这条旧的评价运行不再执行" }));

registerHandler("guest", async (ctx) => (await import("../../adapters/channels/lark/bot/lark-guest.ts")).guestRun(ctx));

registerHandler("lark-command", async (ctx) => (await import("../../adapters/channels/lark/bot/lark-commands.ts")).commandRun(ctx));
