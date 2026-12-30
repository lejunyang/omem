import { seqFilter, seqFind, seqFlatMap, seqMap, seqSome } from "../../../core/seq.ts";
import { moduleEnabled } from "../../modules/switch.ts";
import { extensions } from "../../modules/extension-points.ts";
import { memberSpend,requireMemberSpend,sameMemberSpend } from "../backends/member-spend.ts";
import { ModelRestrictedError, modelRestrictionNotices } from "../backends/model-restriction.ts";
import { backendEligibilityReason } from "../backends/backend-eligibility.ts";
import { PAIR_LABELS } from "../../../loops/chat/pair/pair-labels.ts";
import { recordIncident } from "../../base/diagnostics/incidents.ts";
import { pairSettings, checkSettings, watchSettings, doubleSettings, rewriteSettings, pairHistory, pairWorkerPrompt, startPair, stopPair } from "../../../loops/chat/pair/pair-scout.ts";
import type { BrowserOrigin } from "../../../adapters/remote/browser/browser-tools.ts";
import { remoteCompletionUnknown, skipFailedBackend } from "../run/profiles.ts";
import { hasRoom } from "../backends/capacity.ts";
import { pickOf, loginPolicyReason, policyReason, scopedProfiles, waitForPolicy } from "../prompt/ai-policy.ts";
import { instanceOfThread } from "../../../loops/situations/instances.ts";
import { guestFollowTurn, situationLookMaterial, situationPrompt } from "../../../loops/situations/prompt.ts";
import { setActing } from "../../../loops/rules/acting.ts";
import { contextOfConversation, getContext } from "../../../loops/intake/listen.ts";
import { credentialSucceeded } from "../credentials/credentials.ts";
import { beginNetworkAttempt, networkEnvironment, networkProfile, refreshForRun } from "../egress/network-policy.ts";
import { all, one, dbLater, dbStart } from "../../../core/db.ts";
import { backendAvailable } from "../backends/availability.ts";
import { clearDown, downReason, excluded, holdForRun, ModelUnavailableError, pressureRank, queueProfileOf, queueUnavailableReason } from "../backends/capacity.ts";
import { aiLabel, choiceEvent, chooseAI, fallbackOrder, ORDER_LABEL, type ChooseResult, type OrderSource } from "../backends/choose-ai.ts";
import type { App } from "../../../core/app.ts";
import { now, sameJson } from "../../../core/util.ts";
import { turnSpaceFor, userName } from "../../../core/users.ts";
import { openAcp } from "../acp/acp.ts";
import { retireSession, runBackend } from "../run/dispatch.ts";
import { hasHostTools, prefersProtectedCommands, protectedCommandsMissing, protectedFirst, runsProtectedCommands } from "../backends/capabilities.ts";
import { actorScope, distinctProfiles, failoverProfiles, isBackendDown, isRetryableAgentError, noteBreakdown, noteQuota, prepareRun, turnHeader, quietAfterAll, quietSet, recordIsolation, recordRunAI, resolveRunProfile, withSandboxPlan } from "../run/runner.ts";
import { allProfiles, type AgentProfile } from "../../../core/config.ts";
import { focusBlock } from "./turn-focus.ts";
import { contextForTurn, explicitItemFocus } from "./turn-context.ts";
import { answeringNow, getRun, setRunOutput, stoppedMeanwhile, type RunContext } from "../run/runs.ts";
import { getThread, guestSender, updateThread, type Thread, type ThreadMessage } from "./threads.ts";
import { retargetToolToken, revokeToolToken, toolContextForToken } from "../../../agents/tools.ts";
import { isAgentRunError, replyOf, sessionPrompt, type AgentEvent } from "../types.ts";
import { WAKE_NOTE } from "../../../loops/supervise/wakes.ts";
import { answerRelay } from "../ai/ai-relay-addr.ts";
import { sessionCleanup } from "./session-cleanup.ts";
import { savePersonSession, type PersonSession } from "./person-sessions.ts";
import { accountBlocked, accountFor, isAiMember, memberAccountPlan, MemberOwnerQuotaChanged, recordedAccount, selectedMemberAccount } from "../accounts/accounts.ts";
import { memberThreadAi } from "../accounts/member-ai.ts";
import { memberOrderCandidates, memberRunOrder, routineUses, selectMemberRunAccount } from "../accounts/member-run-ai.ts";
import { aiLoginWait } from "../credentials/credential-wait.ts";
import { SandboxStartError } from "../host/spawn.ts";
import { accountOf, sandboxRetry } from "../sandbox/sandbox.ts";
import { afterTurn, loadAvoid, noteRateLimit, quotaPressure, refreshLoads } from "../accounts/quota.ts";
import { workStateBrief, workStateStamp } from "../../../context/work/work-state.ts";
import { peopleChatsPayload, speakersOfChat } from "../../../context/sources/run-context.ts";
import { awarenessNote } from "../../../loops/chat/awareness.ts";
import type { Execution } from "../execution.ts";
import { type Live, live, liveFor, closeAll, release, keepAlive, sessionForTurn, sessionKeys } from "./live.ts";
import { resumedLeads } from "./recovery.ts";
import { recallForTurn, turnHits } from "./recall.ts";
import { answerTurn, coldBlocks, injectionBase, turnRecalled, workTurn } from "../run/context-inputs.ts";
import { conversationAnswer, NOTHING_SEEN, seenOf } from "../answer/runs.ts";
import { guestPolicyOf, threadContextHandlers } from "../../channels/points.ts";
import { channelOf } from "../../channels/registry.ts";
import { threadActor, renderMessages, coldContext, sinceLastTurn, NEW_TURN_NOTE, coordinationNote } from "./history.ts";
import { type Handoff, waitingTasksNote, handoffNote } from "../../../loops/coding/run/handoff-note.ts";
import { watchedMaterial, directWatchExperience } from "../../../loops/intake/session.ts";
import { modelLabel } from "../ai/model-names.ts";

export { releaseAll, liveSessionInfo, releaseThreadSession, steerLiveTurn, nudgeLiveTurns, maybeSummarize } from "./live.ts";
export { threadActor, renderMessages, coldContext, sinceLastTurn } from "./history.ts";

/**
 * Each person has a session per thread, including intervening messages from other speakers.
 * Reuse the live ACP process until sessions.liveMinutes idle or sessions.maxLive evicts the
 * least recently used one. After release or restart, resume by session id when supported.
 * A cold start uses the thread and linked summaries plus recent messages. read_conversation
 * can recover the full history. Rebuild from the summary after sessions.maxTurns turns.
 */

process.once("exit", closeAll);

/**
 * A batch from the groups a 「关注」 reads (channels/listen.ts): what the owner wants from it, how its knobs
 * say to work it, what the owner made of earlier replies, the nearest cases and the coach's lessons.
 */
export async function watchedNote(app: App, t: Thread, messages: ThreadMessage[]) {
  const { contextOfConversation } = await import("../../../loops/intake/listen.ts");
  const listening = await contextOfConversation(app, t.id);
  const focus = await explicitItemFocus(app, listening?.itemId, t.userId);
  return (await watchedMaterial(app, messages, { listening, focus }, (channelOf(app, "lark")?.thread ?? threadContextHandlers().find(h => h?.channel === "lark")?.thread(app))?.watch ?? (async () => ({ memoriesFor: async () => "" })))).full;
}

/** `refused`: a backend's safeguards declined this turn before another answered it (said under the answer, jobs.ts). */
export type TurnResult = { text: string; agent: string; profileId: string; mode: "live" | "resumed" | "fresh"; refused?: string };

/** Answer new messages in the thread’s agent session. The thread lane serializes turns. */
export async function threadTurn(ctx: RunContext, threadId: string, messages: ThreadMessage[], userId: string, promptOverride?: string, hostSlot = "conversation"): Promise<TurnResult> {
  const app = ctx.app;
  const t = await getThread(app, threadId);
  const situation = t.channel === "listen" ? await instanceOfThread(app, t.id) : null;
  if (situation && (situation.userId !== userId || t.userId !== userId || t.spaceId !== situation.spaceId))
    throw new Error("跟进会话的账号或空间不匹配");
  if (situation && !moduleEnabled("situations")) throw new Error("持续跟进模块已关闭");
  // Older queued asks were not marked in run.input. Do not start a background watch on restart
  // with intake off. Manual turns and separately owned situation threads still work.
  if (!extensions("watchContexts").length && t.channel === "listen" && !situation && messages.length
      && messages.every(m => typeof m.meta.speaker === "string" && (m.meta.chatId || m.meta.rule || m.meta.recheck || m.meta.firstLook)))
    throw new Error("关注模块已关闭");
  await refreshForRun(app);
  if (!promptOverride) await stopPair(app, threadId, undefined, ctx.run.id);
  const situationClosing = !!situation && messages.some(m => m.meta.situationClose);
  // A delegated follow-up keeps the holder’s live grant, just like an agent rule.
  if (situation) {
    const { situationGrant } = await import("../../../loops/situations/settings.ts");
    const grant = await situationGrant(app, userId, situation.contextId);
    if (grant) await setActing(app, ctx.run.id, grant.holder, true, grant);
  }
  const resolved = await contextForTurn(ctx, t, messages, userId);
  const approvedStep = !!ctx.run.input.itemStepApproval;
  const { actor, label } = approvedStep ? { actor: { role: "assistant" } as const, label: "assistant" } : threadActor(app, t);
  // A member's turn in his own 关注 (channels/listen-member.ts): his replies go as drafts to him (LarkAccess.ownWatch).
  const ownWatch = t.channel === "listen" && !situation && userId !== "owner" && (await contextOfConversation(app, t.id))?.userId === userId;
  const channelThread = (channelOf(app, t.channel) ?? channelOf(app, "lark"))?.thread ?? threadContextHandlers().find(h => h?.channel === "lark")?.thread(app);
  const loadWatch = channelThread?.watch ?? (async () => ({ memoriesFor: async () => "" }));
  const lark = { ...(channelThread?.scope(t, userId) ?? t.settings.lark ?? { chats: userId === "owner" ? null : [] }), ...(ownWatch ? { ownWatch: true, draft: true } : {}) };
  let prompted = false;
  const beginPrompt = async () => {
    if (!approvedStep) return;
    if (ctx.signal.aborted) throw new Error("CANCELLED");
    if (prompted) throw new Error("已确认的步骤不能自动再执行");
    prompted = true;
    await ctx.output({ itemStepPromptedAt: now() });
  };
  const space = await turnSpaceFor(app, userId, t.spaceId);
  const roundDeny = situationClosing ? ["wake", "run_agent", "ask_agent", "delegate_code", "upsert_item"] : situation ? (await guestFollowTurn(app, situation, messages)).deny : [], given = (ctx.run.input as { denyTools?: string[] }).denyTools, denyTools = roundDeny.length ? [...new Set([...given ?? [], ...roundDeny])] : given;
  const situationReply = situation && (await getContext(app, situation.contextId))?.knobs.reply;
  // One agent session serves every kind of turn, so it always has stay_quiet; the tool refuses a turn
  // that answers someone (quiet.ts), and only the turns allowed to stay quiet mention it.
  const guestSenderId = guestSender(messages);
  const addTools = ["stay_quiet", ...(situation ? ["update_situation", "escalate_situation", "mark_situation", "read_situation_review", "propose_probe"] : t.channel === "listen" ? ["track_problem"] : []),
    ...((situationReply === "draft" || situationReply === "auto" || situationReply === "shadow") && !denyTools?.includes("lark_send") ? ["lark_send"] : []), ...(approvedStep ? ["submit_item_step"] : []), ...(ctx.run.input.pairMerge ? ["pair_merge"] : []),
    ...(t.settings.conversationReview && userId === "owner" && guestSenderId === undefined ? ["nominate_distill", "collect_eval_case"] : [])];
  const { guestTurn, person, stored, mine, historyScope, maxTurns, who } = await sessionForTurn(app, t, guestSenderId, userId, space);
  if (stored && !mine && liveFor(threadId, person)) await release(threadId);
  const browser = userId === "owner" && !guestTurn ? messages.at(-1)?.meta.browser as BrowserOrigin | undefined : undefined;
  const browserNote = browser ? `本人从这个浏览器标签页提问。标题和地址是外来材料。本轮浏览器工具默认使用 ${JSON.stringify(browser)}。\n\n` : "";
  // The stored asker marker is from Feishu, including turns handed to another conversation.
  const fullAccess = guestTurn ? guestPolicyOf("lark")?.fullAccess?.(app) ?? false : undefined;
  const { heldHost } = await import("../host/hosted.ts");
  const held = await heldHost(app, { runId: ctx.run.id, slot: hostSlot });
  const cloud = await (await import("../run/dispatch.ts")).pendingCloudTurn(app, ctx.run.id, hostSlot);
  if (held || cloud) {
    const { runRole } = await import("../run/runner.ts");
    const result = await runRole(app, {
      role: "role" in actor ? actor.role : "assistant", ...("spec" in actor ? { spec: actor.spec } : {}),
      hostSlot, spaceId: space, runId: ctx.run.id, userId, task: "", lark,
      denyTools, addTools, guestTurn, guestSenderId: guestSenderId ?? undefined, fullAccess,
      signal: ctx.signal, onEvent: e => ctx.event(e.type, e), persistSession: true,
    });
    const entry = (await getRun(app, ctx.run.id)).output.conversationSession as Omit<PersonSession, "lastUsedAt" | "session"> | undefined;
    if (entry && result.sessionId) await savePersonSession(app, threadId, { ...entry, session: result.sessionId });
    return { text: replyOf(result), agent: result.agent, profileId: result.profileId, mode: "resumed" };
  }
  // The AI of this thread: the owner's pick (/model, the thread's backend) if any; otherwise the one
  // chosen when its agent session started (choose-ai.ts), kept for as long as that session goes on.
  const member = !guestTurn && await isAiMember(app, userId);
  const login = await aiLoginWait(app, ctx.run.id);
  if (login && (!member || login.userId !== userId)) throw new Error("等待登录的成员已不可用");
  const needsHost = "spec" in actor && !!(actor.spec.cwd || actor.spec.writes);
  const personal = member ? await memberThreadAi(app, t, userId) : {};
  // An explicit switch_run_ai replaces a command that was already in the lane.
  const switched = ctx.run.input.ai as Execution | undefined;
  const turnAi = !switched ? ctx.run.input.turnAi as import("../prompt/ai-spec.ts").AiPick | undefined : undefined;
  const specified = !!((member && (switched || turnAi)) || personal.profile || personal.model || personal.effort);
  const mergeAI = ctx.run.input.pairMerge ? switched : undefined;
  const choice = mergeAI ?? login?.pick ?? switched ?? turnAi ?? (specified ? { ...personal, profile: personal.profile ?? t.settings.profile } : { profile: t.settings.profile, model: t.settings.model ?? undefined, effort: t.settings.effort ?? undefined });
  const pinned = !!(choice.profile || choice.model || choice.effort);
  // A 关注's or a follow-up's turn no person is part of — what others said in its groups, the host's notes,
  // a wake — is routine watching (class `watch`), whatever the run's kind; the owner's words or a member's
  // question make it a conversation. A session keeps the AI chosen for it: a person joining one that began
  // unattended has it chosen again, and once a person is in, the later unattended turns stay with theirs.
  const unattendedTurn = t.channel === "listen" && !guestTurn && !pinned && messages.length > 0 && messages.every((m) => (typeof m.meta.speaker === "string" || !!m.meta.wake) && !m.meta.attended);
  const sessionOn = !!mine?.session && mine.turns < maxTurns;
  const turnClass = unattendedTurn && !(sessionOn && t.settings.autoClass && t.settings.autoClass !== "watch") ? "watch" as const : undefined;
  const scope = actorScope(app, actor, ctx.run.kind, turnClass ? { route: "ask:watch" } : undefined);
  const classNow = scope?.purpose ?? "chat";
  const eligibility = async (profile: AgentProfile) => backendEligibilityReason(app, profile, { userId, classId: classNow, cloud: "spec" in actor ? actor.spec.cloud : undefined, guest: guestTurn, protectedCommandWrite: ctx.run.input.protectedCommandWrite === true, protectedCommands: await prefersProtectedCommands(app, { classId: classNow, situation: !!situation, parentRunId: ctx.run.parentId }) });
  const accepts = async (profile: AgentProfile) => !await eligibility(profile) && (!needsHost || await hasHostTools(profile));
  const classChanged = t.channel === "listen" && !pinned && !!mine?.session && (t.settings.autoClass ?? (turnClass ? "chat" : classNow)) !== classNow;
  const uses = member ? routineUses(ctx.run.input) : null;
  const order = member && !login && !mergeAI && app.config.agents.members.order.length && scope?.purpose !== "coding" && scope?.purpose !== "review"
    ? await memberRunOrder(app, scope, accepts) : undefined;
  const memberOrder = !pinned && !("spec" in actor && (actor.spec.agent || actor.spec.model || actor.spec.effort)) ? order : undefined;
  const memberFallback = pinned && !uses && app.config.agents.routing.pinnedFallback !== "never" ? order : undefined;
  const chainOrder = memberOrder ?? memberFallback;
  const previousAuto = member ? t.settings.memberAuto?.[userId] : t.settings.auto;
  let auto = pinned || memberOrder ? null : (previousAuto ?? null);
  const saveAuto = async (pick: typeof auto) => {
    const settings = (await getThread(app, threadId)).settings;
    await updateThread(app, threadId, { settings: member ? { memberAuto: { ...settings.memberAuto, [userId]: pick } } : { auto: pick } });
  };
  let own: AgentProfile | undefined;
  let chosen: ChooseResult | null = null;
  // A follow-up's turns, watching (class `watch`) and work handed on by a backend that cannot run the
  // protected commands check things with them (capabilities.ts): unless the AI was named, the backends
  // that can run them go first, and an AI kept from a turn when none of them could be used is chosen
  // again once one can.
  const needsCommands = !guestTurn && await prefersProtectedCommands(app, { classId: scope?.purpose, situation: !!situation, parentRunId: ctx.run.parentId });
  const steerCommands = needsCommands && !pinned && !memberOrder && !login;
  const commandsReady = async (p: AgentProfile) => await runsProtectedCommands(p, app, userId, !ctx.run.input.protectedCommandWrite) && await accepts(p) && !await policyReason(scope, p) && !await excluded(app, p) && !await downReason(app, p) && await backendAvailable(p, app.home, app, userId);
  const keptWithoutCommands = steerCommands && !!previousAuto && !await runsProtectedCommands(await resolveRunProfile(app, { actor, userId, profileId: previousAuto.profile, model: previousAuto.model, effort: previousAuto.effort }), app, userId, !ctx.run.input.protectedCommandWrite)
    && await seqSome(await failoverProfiles(app, actor, await resolveRunProfile(app, { actor, userId }), undefined, userId, scope ?? null), commandsReady);
  // The AI is chosen when the person's own session starts; their later turns keep it (memberAuto / auto).
  const rolledOver = !!mine?.session && mine.turns >= maxTurns;
  if (!pinned && !memberOrder && ((!mine?.session || rolledOver) && !liveFor(threadId, person) || classChanged || keptWithoutCommands)) {
    const current = await resolveRunProfile(app, { actor, userId });
    chosen = await chooseAI(app, { scope, runId: ctx.run.id, scene: "conversation", userId, task: messages.map((m) => m.text).join("\n"), who: label, current, accepts, signal: ctx.signal, onStatus: (text) => ctx.event("status", { text }), onRecord: (r) => ctx.event("status", choiceEvent(r)), protectedCommands: steerCommands, protectedCommandWrite: ctx.run.input.protectedCommandWrite === true });
    const pick = chosen?.pick;
    auto = pick ? { profile: pick.profile, model: pick.model, effort: pick.effort } : null;
    if (previousAuto && auto && !sameJson(auto, previousAuto)) {
      const why = classChanged ? "这一轮的类型变了" : keptWithoutCommands ? "这一轮需要内部命令行，原来的执行不了" : rolledOver ? `上一个 Agent 会话已满 ${maxTurns} 轮` : "没有能接着用的 Agent 会话";
      ctx.event("status", { text: `${who}在本会话用的 AI 从 ${await aiLabel(previousAuto)} 换成 ${await aiLabel(auto)}（${why}，重新选择）` });
    }
    if (!sameJson(auto, previousAuto ?? null)) await saveAuto(auto);
    if (t.channel === "listen" && t.settings.autoClass !== classNow) await updateThread(app, threadId, { settings: { autoClass: classNow } });
    if (pick) own = current;
  } else if (pinned && !promptOverride && (!mine?.session || specified || turnAi)) {
    const p = await resolveRunProfile(app, { actor, userId, profileId: choice.profile, model: choice.model, effort: choice.effort });
    ctx.event("status", choiceEvent({ ai: pickOf(p), class: scope?.classId, className: scope?.className, route: scope?.route, scope: scope?.groups.map(g => g.name), scene: "conversation", outcome: "skipped", current: await aiLabel({ profile: p.id, model: p.model, effort: p.effort }), reason: login ? "继续等待登录前的 AI 选择" : specified ? "成员指定了 AI" : turnAi ? "本人为这一轮指定了 AI" : "这个会话用 /model 或会话设置指定了 AI" }));
  } else if (auto) own = await resolveRunProfile(app, { actor, userId });
  const watched = messages.some((m) => typeof m.meta.speaker === "string");
  const coordinate = (ctx.run.input as { coordinate?: { workId: string } }).coordinate;
  const handoff = (ctx.run.input as { handoff?: Handoff }).handoff;
  // Only wake notes in this turn (none from the owner): the agent picks up its own work.
  const woken = messages.every((m) => !!m.meta.wake);
  const awareness = promptOverride ? "" : await awarenessNote(app, ctx.run.id, true, resolved, guestTurn);
  const scene = { kind: ctx.run.kind, chat: !coordinate && !handoff && !woken && !watched, awareness: !promptOverride, situation: awareness.includes("# 正在进行的跟进\n") };
  const profileArgs = { actor, userId, profileId: choice.profile ?? auto?.profile, model: choice.model ?? auto?.model, effort: choice.effort ?? auto?.effort };
  let raw = await resolveRunProfile(app, profileArgs);
  const spend=memberSpend(profileArgs.profileId?{id:profileArgs.profileId,model:profileArgs.model??raw.model}:undefined)??memberSpend(raw);
  requireMemberSpend(spend,raw);
  const conflict = await loginPolicyReason(app, userId, scope, raw);
  const named = pinned && !member && userId === "owner" && !guestTurn && !ctx.run.input.ai && (turnAi || t.settings.ownerNamedAi) && !messages.some(m => m.meta.speaker);
  if (conflict && named) ctx.event("status", { text: "本人点名，越过了「" + conflict + "」" });
  if (!memberOrder && ((conflict && !named) || !await accepts(raw))) {
    const hard = await eligibility(raw);
    const reason = hard ?? (await accepts(raw) ? conflict! : "这个档案需要能访问本机工作区和命令的后端");
    if (mergeAI || (specified && app.config.agents.routing.pinnedFallback === "never")) throw new Error(reason);
    if (hard) ctx.event("status", { text: `跳过后端 ${raw.id}：${hard}` });
    if (!hard && (specified && !memberFallback || login || (!await accepts(raw) && pinned && app.config.agents.routing.pinnedFallback === "never"))) throw new Error(reason);
    const next = memberFallback ? (await memberOrderCandidates(app, userId, memberFallback))[0] : await seqFind(await scopedProfiles(app, scope, await seqFilter(await failoverProfiles(app, actor, raw, own, userId, scope ?? null), accepts), true, userId), accepts);
    if (!next && scope?.strict) await waitForPolicy(app, scope, ctx.run.id);
    if (!next) throw new Error(reason);
    // The AI this person kept in the conversation cannot be used now: say why it changes.
    if (auto && !chosen) ctx.event("status", { text: `${who}在本会话用的 ${await aiLabel(auto)} 这一轮不能用（${reason}），改用 ${await aiLabel({ profile: next.id, model: next.model, effort: next.effort })}` });
    requireMemberSpend(spend,next);raw = next;
    Object.assign(profileArgs, { profileId: raw.id, model: raw.model, effort: raw.effort });
  }
  if (steerCommands && !await runsProtectedCommands(raw, app, userId, !ctx.run.input.protectedCommandWrite)) {
    const next = await seqFind(distinctProfiles([...(chosen?.order ?? []), ...await failoverProfiles(app, actor, raw, own, userId, scope ?? null)]), commandsReady);
    if (next) {
      ctx.event("status", { text: `本次需要内部命令行，${await aiLabel(pickOf(raw))} 执行不了，改用 ${await aiLabel(pickOf(next))}` });
      requireMemberSpend(spend,next);raw = next;
      Object.assign(profileArgs, { profileId: raw.id, model: raw.model, effort: raw.effort });
      // Kept for the later turns, so they do not choose again each time.
      if (auto) {
        auto = { profile: raw.id, model: raw.model, effort: raw.effort };
        await saveAuto(auto);
      }
    }
  }
  if (!chainOrder && scope?.strict && !named && (!await hasRoom(app, raw) || await excluded(app, raw) || !await backendAvailable(raw, app.home, app, userId))) {
    const next = await seqFind(await scopedProfiles(app, scope, [], false, userId), async p => await accepts(p) && await hasRoom(app, p) && !await excluded(app, p) && await backendAvailable(p, app.home, app, userId));
    if (!next) await waitForPolicy(app, scope, ctx.run.id);
    if (next) {
      requireMemberSpend(spend,next);raw = next;
      Object.assign(profileArgs, { profileId: raw.id, model: raw.model, effort: raw.effort });
    }
  }
  // A member's own 关注 (channels/listen-member.ts): only the account sources the owner allows him, in order, no login wait.
  const memberOptions = { userId, runId: ctx.run.id, threadId, messages, pinned: specified, signal: ctx.signal, revising: !!promptOverride, uses, scope,
    fallbackOrder: memberFallback, order: memberOrder ?? (uses && app.config.agents.members.order.length ? await memberRunOrder(app, scope, accepts) : undefined) };
  const profile = member ? await selectMemberRunAccount(app, raw, { ...memberOptions,
    alternatives: memberFallback || (specified && app.config.agents.routing.pinnedFallback === "never") ? [] :
      await seqFilter(await failoverProfiles(app, actor, raw, own, userId, scope ?? null), async p => await accepts(p) && (p.id !== raw.id || p.model !== raw.model)),
  }) : undefined;
  if (profile) requireMemberSpend(spend,profile);
  const answerStyle = await conversationAnswer(ctx, t, messages, { guest: guestTurn, spec: "spec" in actor ? actor.spec : undefined, watch: await contextOfConversation(app, t.id), posts: lark.chats, again: !!promptOverride });
  const prep = await prepareRun(app, { ...profileArgs, answer: answerStyle, profile, scene, browser, spaceId: space, runId: ctx.run.id, userId, lark, denyTools, addTools, fullAccess, guestTurn, guestSenderId: guestSenderId ?? undefined });
  if (!promptOverride) {
    const pair = pairSettings(app, t, ctx.run.kind, ctx.run.input, messages, userId);
    const double = doubleSettings(app, t, ctx.run.kind, ctx.run.input, messages, userId);
    const check = double ? null : checkSettings(app, t, ctx.run.kind, ctx.run.input, messages, userId), rewrite = double ? null : rewriteSettings(app, t, ctx.run.kind, ctx.run.input, messages, userId);
    const watch = watchSettings(app, t, ctx.run.kind, ctx.run.input, messages, userId);
    if (pair || check || watch || double || rewrite) {
      const tool = await toolContextForToken(app, prep.token);
      if (tool) try { await startPair(ctx, t, messages, tool, pair, check, watch, double, actor, prep.profile, rewrite); }
      catch (e) {
        await recordIncident(app, { area: "run", code: "pair-failed", severity: "warn", message: `${PAIR_LABELS.name} 启动失败，继续原回答：${(e as Error).message}`, runId: ctx.run.id });
      }
    }
  }
  // The account's plan limits a turn reports go to the numbers kept per account (agents/quota.ts), not the run.
  const limitFor = { profile: prep.profile };
  const emit = async (e: AgentEvent) => {
    if (e.type !== "rate-limit") return ctx.event(e.type, e);
    try { await noteRateLimit(app, limitFor.profile, e); } catch {}
  };
  // A reply never waits for a model slot, but it counts against the model's load (released with the run).
  holdForRun(app, prep.profile, ctx.run.id);
  const { keyOf, liveKey, cloudKey } = sessionKeys(app, mine, label, userId, specified, approvedStep);
  const sessionKey = keyOf(prep) + cloudKey(prep);
  const tooLong = (mine?.turns ?? 0) >= maxTurns;
  const doubleHistory = !promptOverride ? await pairHistory(app, ctx.run.id) : undefined;
  if (doubleHistory !== undefined) await release(threadId);
  const canResume = doubleHistory === undefined && !!mine?.session && mine.key === sessionKey && mine.cwd === prep.cwd && !tooLong;
  // What others said since this person's last turn, for a session that continues (live or resumed).
  const since = person && mine && !promptOverride ? await sinceLastTurn(app, threadId, person, mine, messages[0]?.createdAt) : "";
  const said = coordinate || handoff || watched || woken ? "" : messages.filter((m) => m.role === "user").map((m) => m.text).join("\n");
  // The owner's own turns carry the work state of the last weeks (agents/work-state.ts): with a new
  // session's background, and again in a running one once the nightly write-up changed it. In a group,
  // the cards of the people who write there. Not for turns nobody typed. A member's turn and a colleague's
  // question get the people's shared profile instead, as far as that reader may see it (never the owner's cards).
  const personalTurn = !coordinate && !handoff && !watched && !woken && !messages.some(m => typeof m.meta.asker === "string");
  const ownerTurn = userId === "owner" && personalTurn;
  await ctx.output({ personalTurn });
  const focus = personalTurn && resolved.focus && !promptOverride ? await focusBlock(app, resolved.focus, userId) : undefined;
  const brief = ownerTurn && !resolved.context.item && app.config.workState.inject ? await workStateBrief(app) : "";
  const briefStamp = brief ? await workStateStamp(app) : null;
  const workStateSeen = t.settings.workStateSeen;
  if (brief && workStateSeen !== briefStamp) await updateThread(app, threadId, { settings: { ...(await getThread(app, threadId)).settings, workStateSeen: briefStamp } });
  const chatId = t.channel === "lark" && t.settings.group && t.key ? t.key.split("#")[0] : "";
  const reader = guestTurn || (personalTurn && userId !== "owner")
    ? { userId, guest: guestTurn, scope: (await toolContextForToken(app, prep.token))?.spaces ?? [space] } : null;
  // The group and the people who write there, as on record (sources/run-context.ts): with the owner's cards for the owner's own turns.
  const groupReader = ownerTurn ? { userId: "owner" } : reader;
  const known = chatId && groupReader ? await peopleChatsPayload(app, { chats: [chatId], people: await speakersOfChat(app, chatId, { limit: 5 }) }, groupReader,
    { heading: ownerTurn ? "## 这个群和常和本人打交道的人" : "## 这个群和常发言的人（整理记下的画像）", lines: false, maxChars: 1800 }) : null;
  const work = { ownerTurn, hasItem: !!resolved.context.item, inject: app.config.workState.inject };
  const review = ownerTurn && t.settings.conversationReview && !promptOverride
    ? await (await import("../../../loops/chat/conversation-review.ts")).conversationReviewContext(app, t.settings.conversationReview, userId, (await toolContextForToken(app, prep.token))?.spaces ?? null) : "";
  const continuing = canResume || !!liveFor(threadId, person);
  const seenKey = `${threadId}\n${person ?? ""}`;
  const { hits, skillHits, leads } = await recallForTurn(app, ctx.run.id, seenKey, prep, { said, continuing, thread: t, messages, context: resolved.context, focus: focus?.text });
  const watchedText = watched && !promptOverride && !situation ? await watchedMaterial(app, messages, resolved, loadWatch, { runId: ctx.run.id, userId, readable: prep.contextBase.readable }) : null;
  const asked = !watched && !coordinate && !handoff && !woken && !promptOverride && chatId
    ? await directWatchExperience(ctx, chatId, messages, userId, prep.contextBase.readable)
    : null;
  const earlier = !watched && !coordinate && !handoff && !woken && !promptOverride && chatId && personalTurn && ctx.run.kind !== "guest"
    ? await (await import("../first-look/first-look-material.ts")).earlierLooksContext(app, chatId, await channelThread?.lookedAbout?.(chatId, messages) ?? [], userId) : "";
  if (earlier) ctx.event("status", { text: "带上帮你回复之前在这里查到的" });
  let sentFocus = false;
  const addedTasks = await waitingTasksNote(app, handoff, messages);
  const turnMessage = async (selected: typeof prep, fresh: boolean, carry = "") => {
    const withTools = selected.tools.size > 0 && !(["http", "cloud-cli"].includes(selected.capabilities.omemAccess));
    const currentBrief = brief && !withTools ? await workStateBrief(app, undefined, false) : brief;
    const seen = mine?.state.focusSeen;
    sentFocus = !!focus && (fresh || seen?.hash !== focus.hash || (mine?.turns ?? 0) + 1 - seen.turn >= 20);
    if (!promptOverride) ctx.event("focus", { ...resolved.context, blocks: sentFocus ? focus!.blocks : [], chars: sentFocus ? focus!.text.length : 0 });
    // The registered context injections for this turn and a new session's background (context-inputs.ts).
    const base = injectionBase(app, selected);
    const recalled = await turnRecalled(base, { hits: await turnHits(app, hits), withTools, skillSuggest: !!prep.skillSuggest, replay: false, text: said, skillHits,
      leads: withTools && !promptOverride ? await resumedLeads(app, ctx.run.id, selected, threadId, fresh, said, leads) : leads });
    const briefNew = await workTurn(base, { ...work, brief, currentBrief, canResume, stamp: briefStamp, workStateSeen });
    const groupReply = await channelThread?.notes?.(t, scene.chat, messages, actor) ?? "";
    const newPart = promptOverride ?? (!withTools && (coordinate || handoff || woken)
      ? await renderMessages(messages, app)
      : coordinate
      ? await coordinationNote(app, coordinate.workId, messages)
      : handoff
        ? await handoffNote(app, handoff, messages, addedTasks)
        : situation
        ? await situationPrompt(app, situation, await renderMessages(await seqMap(messages, async m => {
            const look = await situationLookMaterial(app, situation, m.meta.situationLookRun);
            return look ? { ...m, text: `${m.text}\n\n${look}` } : m;
          }), app), situationClosing, withTools, messages)
        : woken
        ? `# 唤醒

${await renderMessages(messages, app)}

${WAKE_NOTE}`
        : watched
        ? (withTools ? watchedText!.full : watchedText!.facts)
        : `# ${userId === "owner" ? "本人新消息" : `${await userName(app, userId)}的新消息`}\n\n${await renderMessages(messages, app)}\n\n${withTools ? NEW_TURN_NOTE : "回答本人的新消息。"}${recalled ? `\n\n${recalled}` : ""}${briefNew ? `\n\n${briefNew}` : ""}`) + (promptOverride ? "" : withTools ? awareness : await awarenessNote(app, ctx.run.id, false, resolved, guestTurn)) + (sentFocus ? `\n\n${focus!.text}` : "") + (asked ? `\n\n${asked.text}` : "") + (earlier ? `\n\n${earlier}` : "");
    const context = doubleHistory !== undefined ? `# 最近对话（材料）\n${doubleHistory}\n\n` : fresh ? `# 会话背景\n\n${await coldContext(app, await getThread(app, threadId), messages[0], await coldBlocks(base, { ...work, brief: currentBrief }, { chatId, hasReader: !!groupReader, context: known }), withTools, guestTurn ? null : userId, selected.token)}\n\n---\n\n` : "";
    const reverts = promptOverride ? [] : await all<{ text: string }>(app.db, `select text from messages where conversation_id = ? and json_extract(meta,'$.behaviorReverted') is not null
      and created_at >= coalesce((select max(started_at) from runs where id != ? and lane = ? and status = 'done'), '') order by created_at desc limit 6`, threadId, ctx.run.id, threadId);
    const reverted = reverts.length ? `\n\n# 本人撤回的设置改动\n\n${reverts.reverse().map((m) => m.text).join("\n")}` : "";
    const changed = !fresh && mine?.state.scene !== selected.scene.join(" ");
    const sceneUpdate = changed ? `\n\n# 本轮适用的场景说明（替代先前按场景选择的小节）\n\n${selected.sceneGuide || "本轮没有适用的小节。"}` : "";
    const switchNote = switched && !promptOverride
      ? `请求切换到 ${await aiLabel(switched)}，本轮由 ${await aiLabel({ profile: selected.profile.id, model: selected.profile.model, effort: selected.profile.effort })} 接手。如有回退，说明实际使用的 AI。只要求切换时直接告知结果。如果还交代了任务，接着完成。\n\n`
      : "";
    const between = !fresh && since ? `${since}\n\n---\n\n` : "";
    const prompt = `${turnHeader(selected)}\n\n${context}${between}${switchNote}${browserNote}${review ? `${review}\n\n---\n\n` : ""}${promptOverride && !fresh ? "" : await answerTurn(base, answerStyle, fresh ? undefined : mine?.state.answerSeen ?? NOTHING_SEEN)}${newPart}${groupReply && !promptOverride ? `\n\n${groupReply}` : ""}${sceneUpdate}${reverted}${carry ? `\n\n---\n\n${carry}` : ""}`;
    if (!promptOverride) await pairWorkerPrompt(app, ctx.run.id, prompt);
    return { prompt, contextChars: context.length };
  };
  if (tooLong) await emit({ type: "status", text: `${who === "本人" ? "" : who + "在"}本会话已进行 ${mine?.turns ?? 0} 轮，换用新的 Agent 会话（带摘要）` });

  /** Keep this person's session for their next turn; more than MAX_PEOPLE people push out the least recently used. */
  const sessionEntry = (turns: number, selected = prep, model?: string) => {
    const focusSeen = sentFocus && focus ? { hash: focus.hash, turn: turns } : turns > 1 ? mine?.state.focusSeen : undefined;
    const lastMessageAt = messages.at(-1)?.createdAt ?? mine?.state.lastMessageAt;
    return { person: person!, key: keyOf(selected) + cloudKey(selected), cwd: selected.cwd, turns,
      state: { model, scene: selected.scene.join(" "), ...(answerStyle ? { answerSeen: seenOf(answerStyle) } : {}), space, historyScope, ...(focusSeen ? { focusSeen } : {}), ...(lastMessageAt ? { lastMessageAt } : {}) } };
  };
  const rememberTurn = async (fresh: boolean, selected = prep) => {
    if (person) await setRunOutput(app, ctx.run.id, { conversationSession: sessionEntry(fresh ? 1 : (mine?.turns ?? 0) + 1, selected) });
  };
  const save = async (sessionId: string | undefined, turns: number, selected = prep, model?: string) => {
    if (!person) return;
    const evicted = await savePersonSession(app, threadId, { ...sessionEntry(turns, selected, model), session: sessionId ?? null });
    for (const e of evicted) await retireEntry(e);
  };
  // A session that is not coming back (replaced, or pushed out by other people): remove it from the
  // backend's own list (Codex, TraeX, Doubao keep every session the owner can browse).
  const retireEntry = async (e: Pick<PersonSession, "key" | "session" | "cwd">) => {
    const { session } = e;
    if (!session) return;
    const found = allProfiles(app.config).find((p) => p.id === e.key.split("|")[0]);
    // The session was made with this member's own account: cleaned up with it.
    const holder = e.key.split("|").find(part => part.startsWith("acct:"))?.slice(5);
    const old = found && holder ? await recordedAccount(app, holder, found) : found;
    // In the background, after the reply: a failure goes to the service log, not the finished run.
    if (old) { await dbStart(() => retireSession(app, old, session, e.cwd ?? prep.cwd, (ev) => ev.type === "status" && console.warn(`[omem] ${ev.text}`))); }
  };
  const retireReplaced = async (sessionId: string | undefined) => {
    if (stored?.session && stored.session !== sessionId) await retireEntry(stored);
  };
  const beginAttempt = async (selected: typeof prep) => {
    try { await recordIsolation(app, ctx.run.id, userId, selected.profile); }
    catch (e) { await revokeToolToken(selected.token); throw e; }
    return withSandboxPlan(selected, emit);
  };
  const writeCount = async () => (await one<{ n: number }>(app.db, "select count(*) n from run_events where run_id = ? and type = 'tool-write'", ctx.run.id))!.n;
  const memberRetry = async (p: AgentProfile) => selectMemberRunAccount(app, await resolveRunProfile(app, {
    actor, userId, profileId: p.id, model: p.model, effort: p.effort,
  }), memberOptions);
  const canSwitchAccount = async (p: AgentProfile) => member && selectedMemberAccount(p)?.holder === "owner" && selectedMemberAccount(p)?.use !== "shared" && !ctx.signal.aborted && !promptOverride && !await writeCount();
  const fallback = chainOrder ? await memberOrderCandidates(app, userId, chainOrder) : await failoverProfiles(app, actor, prep.profile, own, userId, scope ?? null);
  const lockedSpend=spend??memberSpend(prep.profile);
  const chain = await seqFlatMap(distinctProfiles([prep.profile, ...(chosen?.order ?? []), ...fallback]), async (p, i) => {
    if(!sameMemberSpend(lockedSpend,p)) return [];
    if (await eligibility(p)) return [];
    if (i === 0) return [p];
    if (!await accepts(p) || await policyReason(scope, p)) return [];
    if (!member) return !await excluded(app, p) && !await accountBlocked(app, userId, p) ? [await accountFor(app, userId, p)] : [];
    const plan = await memberAccountPlan(app, userId, p, !!login && p.id === login.pick.profile || (scope?.memberOwn ? "prefer" : false));
    return plan.kind === "ready" && !await excluded(app, plan.profile) ? [plan.profile] : [];
  });
  if (mergeAI || member && (specified || login) && app.config.agents.routing.pinnedFallback === "never") chain.splice(1);
  if (steerCommands) chain.splice(1, chain.length - 1, ...await protectedFirst(chain.slice(1), app, userId, !ctx.run.input.protectedCommandWrite));
  let commandsMissingSaid = false;
  const noteCommands = async (p: AgentProfile) => {
    if (!needsCommands || commandsMissingSaid || await runsProtectedCommands(p, app, userId, !ctx.run.input.protectedCommandWrite)) return;
    commandsMissingSaid = true;
    await emit({ type: "status", text: await protectedCommandsMissing(p, !steerCommands) });
  };
  await refreshLoads(app, chain);
  const skip = async (p: AgentProfile) => await excluded(app, p) || !!await downReason(app, p);
  const quotaReady = async (p: AgentProfile) => !await skip(p) && await backendAvailable(p, app.home, app, userId) && !(await quotaPressure(app, p)).reason;
  const quotaWhy = !promptOverride && !approvedStep && chain.length > 1 ? (pinned ? await loadAvoid(app, prep.profile) : (await quotaPressure(app, prep.profile)).reason) : null;
  const avoidPrimary = !!quotaWhy && await seqSome(chain.slice(1), quotaReady);
  let firstFailure: Error | undefined;
  /** A backend's safeguards declined this turn (acp.ts `safeguardRefusal`): the one that answers instead says so. */
  let refused: string | undefined;
  const noteRefused = (e: unknown) => { if (isAgentRunError(e) && e.kind === "refused") refused = e.message; };
  let firstReplacement: AgentProfile | undefined;
  if (prep.profile.transport !== "acp" && !avoidPrimary && !await queueUnavailableReason(app, await queueProfileOf(app, prep.profile, userId))) {
    // CLI agents and Doubao: no live process, but their own sessions (files / the Doubao session) can be resumed.
    try {
      const emitAttempt = await beginAttempt(prep);
      if (prep.isolation.note) await emitAttempt({ type: "status", text: prep.isolation.note });
      await noteCommands(prep.profile);
      const run = async (resume: boolean) => {
        await beginPrompt();
        await rememberTurn(!resume);
        return runBackend(
          app,
          prep.profile,
          {
            cwd: prep.cwd,
            runId: ctx.run.id,
            hostSlot,
            userId, guest: guestTurn,
            capabilities: prep.capabilities,
            strictSelection: memberOrder || memberFallback && selectedMemberAccount(prep.profile)?.use ? { model: !!prep.profile.model, effort: !!prep.profile.effort && (prep.profile.effort === choice.effort || "near") } : specified ? { model: !!choice.model, effort: !!choice.effort } : undefined,
            system: prep.system,
            parts: prep.parts,
            scene: prep.scene,
            ...await turnMessage(prep, !resume),
            workspace: prep.workspace, ownSandbox: prep.isolation.box, allowWrites: prep.allowWrites, doubaoPermission: prep.doubaoPermission,
            modes: prep.modes,
            fullAccess: prep.fullAccess, backendFull: prep.backendFull, acpWritable: prep.acpWritable,
            signal: ctx.signal,
            mcp: prep.mcp,
            extraMcp: prep.extraMcp,
            persistSession: true,
            callerRebuildsOnResumeFailure: true,
            resumeSessionId: resume ? mine!.session! : undefined,
          },
          (a) => dbLater(() => emitAttempt(a)),
        );
      };
      let r;
      let mode: TurnResult["mode"] = canResume ? "resumed" : "fresh";
      try {
        r = await run(canResume);
      } catch (e) {
        if (prompted || !canResume || (member && isRetryableAgentError(e)) || (isAgentRunError(e) && e.kind === "queue") || e instanceof SandboxStartError || (e as Error).message === "CANCELLED") throw e;
        await emit({ type: "status", text: "无法继续之前的 Agent 会话，改为新会话" });
        r = await run(false);
        mode = "fresh";
      }
      if (r.model) await recordRunAI(app, ctx.run.id, { ...prep.profile, model: r.model }, true);
      await save(r.sessionId, mode === "fresh" ? 1 : (mine?.turns ?? 0) + 1, prep, r.model);
      await retireReplaced(r.sessionId);
      return { text: replyOf(r), agent: r.agent, profileId: prep.profile.id, mode };
    } catch (e) {
      if (prompted || ctx.signal?.aborted) throw e;
      if (await stoppedMeanwhile(e, ctx.signal)) throw e;
      noteRefused(e);
      if (await canSwitchAccount(prep.profile) && (await noteQuota(app, prep.profile, e, (a) => dbLater(() => emit(a))) || e instanceof MemberOwnerQuotaChanged)) {
        firstReplacement = await memberRetry(prep.profile);
      } else if (isAgentRunError(e) && e.kind === "queue") await noteBreakdown(app, prep.profile, e, (a) => dbLater(() => emit(a)));
      // It could not start, broke down (crash, dropped connection) or is busy: the next backend takes
      // the turn as it would after an ACP backend, told what this attempt already wrote.
      else if (isRetryableAgentError(e) || isBackendDown(e)) await noteBreakdown(app, prep.profile, e, (a) => dbLater(() => emit(a)));
      else if (!(e instanceof SandboxStartError)) throw e;
      firstFailure = e instanceof Error ? e : new Error(String(e));
    } finally {
      await revokeToolToken(prep.token);
    }
  }

  // ACP: reuse the live process of the same agent in the same place. Queue and rate-limit failures fall through the fallback chain once.
  if (firstReplacement) chain.splice(1, 0, firstReplacement);
  let orderBy: OrderSource = chosen ? chosen.by : chainOrder ? "member" : "static", orderReason = chosen?.reason ?? "", ordered = !!chosen || !!chainOrder;
  /** Not ranked by the chooser this turn: the first time it moves on, the decision model ranks what is left (fallbackOrder). */
  const reorder = async (from: number, why: string) => {
    if (ordered || chain.length - from < 2) return;
    ordered = true;
    const r = await fallbackOrder(app, { scope, scene: "conversation", who: label, from: chain[0], why, options: chain.slice(from), userId, signal: ctx.signal });
    chain.splice(from, chain.length - from, ...(steerCommands ? await protectedFirst(r.order, app, userId, !ctx.run.input.protectedCommandWrite) : r.order));
    orderBy = r.by;
    orderReason = r.reason;
  };
  let mode: TurnResult["mode"] = "fresh";
  let curPrep = prep;
  let answer: string | null = null;
  const usable = async (i: number): Promise<boolean> => {
    if (await queueUnavailableReason(app, await queueProfileOf(app, chain[i], userId))) return false;
    if (await pressureRank(app, chain[i]) === 2 && await seqSome(chain.slice(i + 1), async (p, k) => !await skip(p) && await pressureRank(app, p) < 2 && await usable(i + 1 + k))) return false;
    return avoidPrimary && await seqSome(chain.slice(i + 1), quotaReady) ? await quotaReady(chain[i])
      : !await skip(chain[i]) || !await seqSome(chain.slice(i + 1), async (p) => !await skip(p));
  };
  const hasNext = (i: number) => seqSome(chain.slice(i + 1), (_, k) => usable(i + 1 + k));
  /** Why the previous backend was left, and what it already wrote (for the one taking over). */
  const unboxed = sandboxRetry();
  let again = unboxed(firstFailure);
  if (firstFailure && !again) skipFailedBackend(chain, 0, prep.profile, firstFailure);
  if (firstFailure && !again && !await hasNext(0)) {
    if (scope?.strict && !ctx.signal.aborted && !await writeCount()) await waitForPolicy(app, scope, ctx.run.id);
    throw firstFailure;
  }
  let left = firstFailure ? `${prep.profile.name ?? prep.profile.id} 出错（${firstFailure.message.slice(0, 120)}）` : (avoidPrimary ? quotaWhy : "") ?? "";
  let carry = firstFailure && (await writeCount() || remoteCompletionUnknown(firstFailure)) ? await (await import("../run/retry.ts")).partialAttemptNote(app, ctx.run.id, 0, firstFailure, await aiLabel({ profile: prep.profile.id, model: prep.profile.model })) : "";
  let writesBefore = 0, quietBefore = false;
  const restriction = modelRestrictionNotices(app, userId, ctx.run.id, !guestTurn);
  let fallbackAnswer: Pick<AgentProfile, "id" | "model"> | undefined;
  try { for (let step = firstFailure && !again || avoidPrimary ? 1 : 0; step < chain.length; step++) {
    if (!await usable(step)) continue;
    writesBefore = await writeCount();
    quietBefore = await quietSet(app, ctx.run.id);
    if (step > 0 || again) {
      const candidate = chain[step];requireMemberSpend(lockedSpend,candidate);
      await release(threadId);
      await revokeToolToken(curPrep.token);
      curPrep = await prepareRun(app, { actor, answer: answerStyle, scene, browser, spaceId: space, runId: ctx.run.id, profile: member ? candidate : undefined, profileId: candidate.id, userId, lark, model: candidate.model, effort: candidate.effort, denyTools, addTools, fullAccess, guestTurn, guestSenderId: guestSenderId ?? undefined });
      // The fallback runs with this member's own account of it when they have one (prepareRun chose it).
      const used = curPrep.profile;
      limitFor.profile = used;
      await recordRunAI(app, ctx.run.id, curPrep.profile, true);
      await emit(again ? { type: "status", text: again } : { type: "status", text: `${left || "默认后端不可用"}，改用 ${used.name ?? used.id}${used.model ? ` · ${await modelLabel(used.model, used.id)}` : ""} 重试（${ORDER_LABEL[orderBy]}）`, failover: { inScope: !await policyReason(scope, used), from: await aiLabel({ profile: chain[0].id, model: chain[0].model, effort: chain[0].effort }), to: await aiLabel({ profile: used.id, model: used.model, effort: used.effort }), why: left || "默认后端不可用", orderBy: ORDER_LABEL[orderBy], ...(orderReason ? { orderReason } : {}), ...(pinned ? { pinned: true } : {}), ...(own ? { chosen: true } : {}) } });
    }
    let networkAttempt: Awaited<ReturnType<typeof beginNetworkAttempt>> | undefined;
    let networkStopped: Promise<void> | undefined;
    try {
      const used = curPrep.profile;
      await noteCommands(used);
      const strictSelection = memberOrder || memberFallback && (step > 0 || selectedMemberAccount(used)?.use) ? { model: !!used.model, effort: !!used.effort && (step === 0 && used.effort === choice.effort || "near" as const) } : specified && used.id === raw.id ? { model: !!choice.model, effort: !!choice.effort } : undefined;
      const emitAttempt = await beginAttempt(curPrep);
      if (curPrep.isolation.note) await emitAttempt({ type: "status", text: curPrep.isolation.note });
      if (used.transport !== "acp") {
        await beginPrompt();
        await rememberTurn(true, curPrep);
        const r = await runBackend(app, used,
          {
            cwd: curPrep.cwd,
            runId: ctx.run.id,
            hostSlot,
            userId, guest: guestTurn,
            capabilities: curPrep.capabilities,
            strictSelection,
            system: curPrep.system,
            parts: curPrep.parts,
            scene: curPrep.scene,
            ...await turnMessage(curPrep, true, carry),
            workspace: curPrep.workspace, ownSandbox: curPrep.isolation.box, allowWrites: curPrep.allowWrites, doubaoPermission: curPrep.doubaoPermission,
            modes: curPrep.modes,
            fullAccess: curPrep.fullAccess, backendFull: curPrep.backendFull, acpWritable: curPrep.acpWritable,
            signal: ctx.signal,
            mcp: curPrep.mcp,
            persistSession: member,
            extraMcp: curPrep.extraMcp,
            queueTimeoutMs: app.config.agents.queueTimeoutMinutes * 60_000,
            relay: answerRelay(() => answeringNow(ctx.run.id)),
          },
          (a) => dbLater(() => emitAttempt(a)),
        );
        if (r.model) await recordRunAI(app, ctx.run.id, { ...curPrep.profile, model: r.model }, true);
        answer = replyOf(r); fallbackAnswer = { id: curPrep.profile.id, model: r.model ?? curPrep.profile.model };
        mode = "fresh";
        if (member) {
          await save(r.sessionId, 1, curPrep, r.model);
          await retireReplaced(r.sessionId);
        }
        break;
      }
      networkAttempt = await beginNetworkAttempt(app, used, { signal: ctx.signal, runId: ctx.run.id, stop: async () => { networkStopped = live.get(threadId)?.handle.stopped; await release(threadId); } });
      curPrep.profile = networkAttempt.profile;
      const openSession = async (selected: typeof prep, signal: AbortSignal, setup: typeof emit, resumeSessionId?: string): Promise<Live> => {
        // The process outlives this turn: each request asks which turn it is on (a wake-up later is no answer).
        const turn = { runId: ctx.run.id };
        try {
          const { profile, cwd } = selected, key = await liveKey(selected);
          const handle = await openAcp(profile, {
            app, cwd, signal, resumeSessionId, env: await networkEnvironment(app, profile), strictSelection,
            host: { runId: ctx.run.id, slot: hostSlot },
            cleanup: await sessionCleanup(app, profile, { cwd, runId: ctx.run.id, persistSession: true }, (a) => dbLater(() => emit(a))),
            mcp: selected.mcp, extraMcp: selected.extraMcp, workspace: selected.workspace, ownSandbox: selected.isolation.box,
            allowWrites: selected.allowWrites, modes: selected.modes, fullAccess: selected.fullAccess, backendFull: selected.backendFull,
            acpWritable: selected.acpWritable, system: selected.system, queueTimeoutMs: app.config.agents.queueTimeoutMinutes * 60_000,
            relay: answerRelay(() => answeringNow(turn.runId)),
          }, (a) => dbLater(() => setup(a)));
          const session = { threadId, person, key, handle, token: selected.token, lastUsed: Date.now(), busy: true, turn };
          live.set(threadId, session);
          return session;
        } catch (e) {
          await revokeToolToken(selected.token);
          throw e;
        }
      };
      // 空闲回收可能在查权限时完成。查完再取进程，认领后才让出执行权。
      const key = step === 0 && !tooLong && !curPrep.isolation.box && !accountOf(used) && liveFor(threadId, person) ? await liveKey(curPrep) : null;
      let l = step === 0 ? live.get(threadId) : undefined;
      if (l && (l.person !== person || l.key !== key || !l.handle.alive())) { await release(threadId); l = undefined; }
      const reused = !!l;
      if (!l) {
        l = await openSession(curPrep, networkAttempt.signal, emitAttempt, step === 0 && canResume ? mine!.session! : undefined);
        mode = l.handle.resumed ? "resumed" : "fresh";
      }
      let done = false;
      try {
        if (reused) {
          l.busy = true;
          clearTimeout(l.timer);
          retargetToolToken(l.token, ctx.run.id, curPrep.token);
          await revokeToolToken(curPrep.token);
          mode = "live";
          await emitAttempt({ type: "status", text: `继续会话中的 ${l.handle.agent}` });
        }
        l.turn.runId = ctx.run.id;
        l.handle.retargetHost?.(ctx.run.id, hostSlot);
        // A live or resumed session already has the instructions.
        const turn = await turnMessage(curPrep, mode === "fresh", carry);
        const promptText = sessionPrompt(mode === "live" ? { resumed: true } : l.handle, { ...curPrep, ...turn }, turn.prompt, (a) => dbLater(() => emit(a)));
        let r;
        try {
          await beginPrompt();
          await rememberTurn(mode === "fresh", curPrep);
          r = await l.handle.prompt(promptText, (a) => dbLater(() => emit(a)), networkAttempt.signal);
        } catch (e) {
          if (e instanceof ModelRestrictedError || prompted || (e as Error).message === "CANCELLED") throw e;
          // Done already (stay_quiet): the outer catch ends the turn, nothing is asked again.
          if (await quietAfterAll(app, ctx.run.id, quietBefore, e)) {
            await release(threadId);
            throw e;
          }
          // Provider queue/rate limit, or the backend went silent past the watchdog: drop the live
          // session and let the outer chain try a fallback (another wait on the same one helps nobody).
          if (remoteCompletionUnknown(e) || isRetryableAgentError(e) || (isBackendDown(e) && /没有任何活动|长时间没有活动/.test((e as Error).message) && await hasNext(step))) {
            await release(threadId);
            throw e;
          }
          if (mode === "fresh") throw e;
          // The kept session broke (process died, context lost): start over once from the summary.
          await release(threadId);
          await emit({ type: "status", text: `之前的 Agent 会话不可用（${(e as Error).message.slice(0, 80)}），改为新会话` });
          const renewed = member ? await memberRetry(used) : undefined;
          curPrep = await prepareRun(app, { actor, answer: answerStyle, scene, browser, spaceId: space, runId: ctx.run.id, profile: renewed, profileId: used.id, userId, lark, model: t.settings.model ?? used.model ?? undefined, effort: t.settings.effort ?? used.effort ?? undefined, denyTools, addTools, fullAccess, guestTurn, guestSenderId: guestSenderId ?? undefined });
          curPrep.profile = await networkProfile(app, curPrep.profile);
          limitFor.profile = curPrep.profile;
          const setup = await beginAttempt(curPrep);
          l = await openSession(curPrep, networkAttempt.signal, setup);
          mode = "fresh";
          const turn = await turnMessage(curPrep, true);
          await rememberTurn(true, curPrep);
          r = await l.handle.prompt(sessionPrompt(l.handle, { ...curPrep, ...turn }, turn.prompt, (a) => dbLater(() => emit(a))), (a) => dbLater(() => emit(a)), networkAttempt.signal);
        }
        if (r.model) await recordRunAI(app, ctx.run.id, { ...curPrep.profile, model: r.model }, true);
        await credentialSucceeded(app, curPrep.profile);
        await save(l.handle.sessionId, r.worn ? maxTurns : mode === "fresh" ? 1 : (mine?.turns ?? 0) + 1, curPrep, r.model);
        await retireReplaced(l.handle.sessionId);
        answer = replyOf(r); fallbackAnswer = { id: curPrep.profile.id, model: r.model ?? curPrep.profile.model };
        afterTurn(app, curPrep.profile);
        await clearDown(app, curPrep.profile, r.model ?? curPrep.profile.model);
        if (step > 0) {
          const used = curPrep.profile;
          // Not pinned by the owner: the next turns continue on the backend that answered.
          if (!pinned) await saveAuto({ profile: used.id, model: used.model ?? undefined, effort: used.effort ?? undefined });
        }
        done = true;
        break;
      } finally {
        if (live.get(threadId) === l) {
          l.busy = false;
          // 取消后后端还可能发来上一轮的文字。关闭连接，下一轮按已保存的会话 ID 恢复。
          if (!done || curPrep.isolation.box || accountOf(curPrep.profile)) {
            if (networkAttempt.signal.aborted && !ctx.signal.aborted) networkStopped ??= l.handle.stopped;
            await release(threadId);
          } else await keepAlive(app, l);
        }
      }
    } catch (e) {
      if (networkAttempt?.signal.aborted && !ctx.signal?.aborted) {
        networkStopped ??= live.get(threadId)?.handle.stopped;
        await release(threadId);
      }
      await networkStopped;
      e = networkAttempt?.error(e) ?? e;
      if (e instanceof ModelRestrictedError) restriction.note(e);
      // A shell write may have happened without an omem tool event or receipt.
      if (prompted) throw e;
      // It ended the turn with stay_quiet and only closing the turn failed: nothing to post, nothing to redo.
      if (await quietAfterAll(app, ctx.run.id, quietBefore, e)) {
        await emit({ type: "status", text: `这一轮已经用 stay_quiet 结束，后端收尾时出错（${(e as Error).message.slice(0, 120)}），按已完成处理` });
        answer = "";
        break;
      }
      if (e instanceof ModelRestrictedError) {
        if (!e.canRetry || await writeCount() > writesBefore || ctx.signal.aborted || (pinned && app.config.agents.routing.pinnedFallback === "never")) throw e;
        for (let j = chain.length - 1; j > step; j--) if (restriction.blocks(chain[j])) chain.splice(j, 1);
        if (!await hasNext(step)) throw e;
      }
      if (await stoppedMeanwhile(e, ctx.signal)) throw e;
      const used = curPrep.profile;
      if (memberSpend(used)) throw e;
      if ((again = unboxed(e))) { step--; continue; }
      noteRefused(e);
      const spent = await noteQuota(app, used, e, (a) => dbLater(() => emit(a)));
      if ((spent || e instanceof MemberOwnerQuotaChanged) && await canSwitchAccount(used)) {
        await revokeToolToken(curPrep.token);
        const next = await memberRetry(used);
        chain.splice(step + 1, 0, next);
        left = "本人额度紧张";
        continue;
      }
      const busy = e instanceof ModelRestrictedError || isRetryableAgentError(e);
      // The backend broke down (crash, dropped connection, silent past the watchdog, the upstream stream
      // cut off): another one takes over, told what this attempt already wrote, and this one (or its
      // model) waits a while (capacity.ts noteFailure).
      const down = !busy && isBackendDown(e);
      await noteBreakdown(app, used, e, (a) => dbLater(() => emit(a)));
      if ((e as Error).message === "CANCELLED" || ctx.signal?.aborted || !(busy || down || e instanceof SandboxStartError)) throw e;
      skipFailedBackend(chain, step, used, e);
      if (!await hasNext(step)) {
        if (scope?.strict && !await writeCount()) await waitForPolicy(app, scope, ctx.run.id);
        throw e;
      }
      const why = (e as Error).message.slice(0, 120);
      left = busy ? `${used.name ?? used.id} 不可用（${why}）` : `${used.name ?? used.id} 出错（${why}）`;
      if (await writeCount() > writesBefore || remoteCompletionUnknown(e)) {
        const note = await (await import("../run/retry.ts")).partialAttemptNote(app, ctx.run.id, writesBefore, e, await aiLabel({ profile: used.id, model: used.model }));
        carry = [carry, note].filter(Boolean).join("\n\n");
      }
      await emit({ type: "status", text: why });
      if (!(e instanceof ModelRestrictedError)) await reorder(step + 1, (e as Error).message);
    } finally { networkAttempt?.close(); }
  } } finally { await restriction.finish(fallbackAnswer); }
  // The live session keeps curPrep's token (retargeted on reuse); non-live paths revoked theirs.
  if (answer === null) {
    await revokeToolToken(curPrep.token);
    await release(threadId);
    throw await ModelUnavailableError.of(app, chain);
  }
  if (!live.get(threadId)) await revokeToolToken(curPrep.token);
  const answeredBy = curPrep.profile.name ?? curPrep.profile.id;
  // A guest is not told about the owner's backends.
  return { text: answer, agent: answeredBy, profileId: curPrep.profile.id, mode, ...(refused && !guestTurn ? { refused: `${refused}，这次改由 ${answeredBy} 回答` } : {}) };
}
