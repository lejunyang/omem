import { seqFilter, seqFind, seqFlatMap, seqMap } from "../../../core/seq.ts";
import { memberSpend, requireMemberSpend, sameMemberSpend, usesMemberModels } from "../backends/member-spend.ts";
import { ModelRestrictedError, modelRestrictionNotices } from "../backends/model-restriction.ts";
import { loadRole } from "../load-role.ts";
import { workRepos, backendEligibilityReason } from "../backends/backend-eligibility.ts";
import { runGitWorktrees } from "../git/run-git.ts";
import { checkPolicyCapacity, waitForPolicy, groupPick, groupProfiles, loginPolicyReason, policyReason, scopedProfiles, pickOf } from "../prompt/ai-policy.ts";
import { credentialSucceeded } from "../credentials/credentials.ts";
import type { InstructionScene } from "../prompt/instruction-sections.ts";
import type { RunKind } from "./run-kinds.ts";
import { lentByOthers, localOnly } from "../../peers/mesh.ts";
import type { App } from "../../../core/app.ts";
import { peerProfile, allProfiles, type AgentProfile, type RoleName } from "../../../core/config.ts";
import { citedHits } from "../../../context/memory/passive.ts";
import { one, run, dbLater } from "../../../core/db.ts";
import { HttpError, json, now } from "../../../core/util.ts";
import { executionArgs, validateExecution, type Execution } from "../execution.ts";
import { reviewProfileAllowed } from "../backends/models.ts";
import { runBackend } from "./dispatch.ts";
import { agentSend } from "./agent-send.ts";
import { type LeftBecause, passOn, uncappedNext, whyMoved } from "./handover.ts";
import { SessionHandover } from "../acp/compaction.ts";
import { backgroundTurn } from "../session/background-sessions.ts";
import { recallForTask } from "../session/recall.ts";
import { backendAvailable } from "../backends/availability.ts";
import { networkReason, refreshForRun } from "../egress/network-policy.ts";
import { acquire, clearDown, dailyCapReached, downReason, excluded, ModelUnavailableError, outOfQuotaUntil } from "../backends/capacity.ts";
import { aiLabel, choiceEvent, chooseAI, fallbackOrder, ORDER_LABEL, type ChoiceRecord, type ChooseResult, type ChooseScene, type OrderSource } from "../backends/choose-ai.ts";
import { loadAvoid, quotaAvoid, refreshLoads } from "../accounts/quota.ts";
import { cloudAccess } from "../backends/cloud-probe.ts";
import { backendCapabilities, hasHostTools, prefersProtectedCommands, protectedCommandsMissing, protectedFirst, runsProtectedCommands } from "../backends/capabilities.ts";
import { revokeToolToken } from "../../../agents/tools.ts";
import { runSetupFault } from "../../runs/run-setup.ts";
import { agentRunError, type AgentEvent, type AgentRequest, type AgentResult } from "../types.ts";
import { OWNER } from "../../../core/users.ts";
import { DEFAULT_SPEC_TOOLS, type AgentSpec } from "../prompt/specs.ts";
import { expandTools } from "../../../agents/tool-help.ts";
import { answerRelay } from "../ai/ai-relay-addr.ts";
import { accountBlocked, accountFor, isAiMember, memberAccountPlan, MemberOwnerQuotaChanged, selectedMemberAccount } from "../accounts/accounts.ts";
import { memberAi } from "../accounts/member-ai.ts"; import { isLent } from "../accounts/member.ts";
import { backgroundFallback, backgroundShared, memberOrderCandidates, memberRunOrder, orderRoutineAccounts, QUIET_MEMBER_KINDS, routinePlan, routineUses, selectMemberRunAccount } from "../accounts/member-run-ai.ts";
import { payerCandidates } from "../accounts/space-payer.ts";
import { aiLoginWait } from "../credentials/credential-wait.ts";
import { addRunEvent, answeringNow, getRun, ResumeRunAt, runUser, someoneWaits, stoppedMeanwhile } from "./runs.ts";
import type { CodingRecovery } from "../../../loops/coding/code-recovery.ts";
import { SandboxStartError, sandboxRetry } from "../sandbox/sandbox.ts";
import type { WorktreeRef } from "../../../loops/coding/branch/worktree-index.ts";
import { type LessonSet, lessonsOfTask, type ReplayArm } from "./lessons.ts";
import { planSpaceWork, remoteCompletionUnknown, skipFailedBackend, type Actor, resolveRunProfile, readableSpaces, recordRunAI, accountProfile, recordIsolation, requireIsolation, distinctProfiles, isBackendDown, noteBreakdown, quietSet, quietAfterAll, runScope, failoverProfiles, isRetryableAgentError, noteQuota, handInTools, takeRestart, restartNote } from "./profiles.ts";
import { type LarkAccess, turnHeader, prepareRun, taskSkillHints, reportAiUsage, withSandboxPlan } from "./prepare.ts";
import { injectionBase, taskBlocks } from "./context-inputs.ts";
import { backendLabel, modelLabel } from "../ai/model-names.ts";

export { loadRole, roleFromText, type Role } from "../load-role.ts";
export { toolSections } from "../prompt/instruction-sections.ts";
export { type LessonSet, lessonIdsForTask, lessonsForTask, type ReplayArm } from "./lessons.ts";
export { profileFor, type Actor, resolveRunProfile, readableSpaces, recordRunAI, recordIsolation, distinctProfiles, isBackendDown, isTransientUpstream, breakdownKind, noteBreakdown, quietSet, quietAfterAll, actorScope, failoverProfiles, isRetryableAgentError, noteQuota, fallbackProfiles, handInTools } from "./profiles.ts";
export { commonGuide, listAgentProfiles, mcpBridge, type LarkAccess, type PreparedRun, turnHeader, cloudCommandsNote, protectedCommandsNote, sandboxKind, prepareRun, withSandboxPlan } from "./prepare.ts";

export type RoleRunInput = {
  /** Use the initiating conversation scene for an independent answer with the same role. */
  scene?: InstructionScene;
  /** Confine a comparison to omem tools, including when a profile has read-only extra servers. */
  noExtraMcp?: boolean;
  /** The task includes a command write that requires the host gate. */
  protectedCommandWrite?: boolean;
  borrow?: { device: string; backend: string };
  boardAccess?: "read" | "write";
  itemTakeoverRead?: boolean;
  /** Host-assigned trees for this invocation (helpers carry their own leases). */
  worktrees?: WorktreeRef[];
  /**
   * A member's run that may only go on inside a sandbox (omem's own, or their account's): an attempt that
   * would run outside one fails before the backend starts (a prototype a member started, loops/uidesign/protos/index.ts).
   */
  requireSandbox?: boolean;
  worktreeAccess?: "read" | "commit";
  /** This run needs the host's filesystem or commands, even without an assigned cwd. */
  requiresLocal?: boolean;
  /** Tools the caller needs for delivery. An empty list explicitly permits a text-only answer. */
  requiredTools?: string[];
  execution?: Execution;
  /** Deadline for acquiring the specified backend before an expensive task yields its slot. */
  queueUntil?: number;
  /** Optional observers skip a busy model instead of joining its queue. */
  noQueue?: boolean;
  /** An observer already resolved identity, AI policy and capacity without waiting. */
  selectedProfile?: AgentProfile;
  /** Require the backend to honor this turn's selected model and thinking level. */
  strictSelection?: AgentRequest["strictSelection"];
  /** Which choice setting applies when nothing pins the AI (choose-ai.ts): a rule's run, or any other task (the default). */
  choose?: ChooseScene;
  role: RoleName;
  spaceId: string;
  /** Spaces this run may touch; defaults to all for the assistant, the space otherwise. */
  spaces?: string[] | null;
  /** Extra spaces the run may read but never write (a delegation's indexed worktree changes). */
  alsoRead?: string[];
  /** Upper bound inherited from the initiating task, including related spaces. */
  readScope?: string[];
  task: string;
  runId: string | null;
  cwd?: string;
  signal?: AbortSignal;
  onEvent?: (e: AgentEvent) => void;
  profileId?: string;
  profileRole?: RoleName;
  model?: string;
  effort?: string;
  /** Continue this coding Agent's previous session (code delegation rounds reuse one session). */
  resumeSessionId?: string;
  codingRecovery?: CodingRecovery;
  /** Keep the agent session resumable afterwards (multi-agent work rounds continue it). */
  persistSession?: boolean;
  /** Reuse a measured, live ACP session for recurring background work. */
  reuseSession?: boolean;
  /** 回答方式：这次的回答或消息会给人看时由调用方选好（../answer/runs.ts）；别的运行不带，提示词不变。 */
  answer?: import("../answer/choose.ts").AnswerStyle;
  /** A second role inside someone else's run (a Wiki page's checker): its own role's AI, not the run's `ai` nor a chooser's pick. */
  ownAI?: boolean;
  /** Keep the same judge across sweeps. The caller retries later if that AI is unavailable. */
  fixedAI?: boolean;
  /** Comparison run: writes are recorded, not applied; no fallback. */
  shadow?: { parentRunId: string | null }; /** A second agent beside the run's own (a guest answer's lookup): the run's AI, and a turn a restart cut off, are not its. */ aside?: true;
  /** omem tools this run must not have (a consulted agent cannot hand work on). */
  denyTools?: string[];
  /** 完全访问 decided for this run (a rule's switch, the guest setting); undefined = the profile's or role's own (prepareRun). */
  guestTurn?: boolean;
  guestSenderId?: string;
  fullAccess?: boolean;
  /** Feishu chats it may post into (a rule's agent: only the chat that triggered it), and whether it may buzz people or post to some members only. */
  lark?: LarkAccess;
  /** Running as a review check of a delegation: read-only tools plus submit_review, no writes or extra MCP. */
  reviewCheck?: boolean;
  /** A pre-coding check shares the review model policy but hands in a different result. */
  preCheck?: boolean;
  /** The check's name when it is not the role's or spec's own: a second look by another model (`<check>@复看`, code-overlap.ts). */
  checkName?: string;
  /** The checks this one review session covers, when several share it (review/sessions.ts); `submit_review` then says which. */
  checks?: string[];
  /** A review session another device's AI may take: it reads the checkout here through `code_workspace`. */
  awayReview?: boolean;
  /** Distinct phases of one role must not claim each other's turns. */
  hostSlot?: string;
  stageKey?: string;
  /** Hand-in tools this run gets on top of its role's (and after a review run is cut to read-only): a task-driven delegation's plan_tasks, verify_tasks… */
  addTools?: string[];
  ingestItems?: { follow: string[]; watch: string[]; recent: string };
  /** Running as review-lead of a delegation round: read-only tools plus rule_review. */
  reviewLead?: boolean;
  /** A host investigation: the role’s tools intersect this allowlist, with no full access. */
  investigationTools?: readonly string[];
  independentEvidence?: boolean; // Omit previous lessons, task recall and suggested skills.
  /** A replay arm (agents/replay.ts): what it sees and the only tools it gets. */
  replay?: ReplayArm;
  /**
   * Hands in artifacts (agents/artifacts.ts): the agent's commands get OMEM_ARTIFACTS, a folder
   * whose contents become the run's artifacts when its turn ends (or a task is finished).
   */
  artifacts?: boolean;
};
export async function runRole(app: App, input: RoleRunInput & { spec?: AgentSpec; userId?: string }): Promise<AgentResult & { profileId: string; ai: { profile: string; model?: string; effort?: string } }> {
  if (!input.stageKey || !input.runId) return runRoleOnce(app, input);
  const { stageResult } = await import("../../../loops/coding/tasks/stage-results.ts");
  return stageResult({ app, run: await getRun(app, input.runId), signal: input.signal ?? new AbortController().signal,
    event: (type, data) => dbLater(async () => input.onEvent ? input.onEvent({ ...data as AgentEvent, type } as AgentEvent) : await addRunEvent(app, input.runId!, type, data)),
  }, input.stageKey, input.spec?.name ?? input.role, () => runRoleOnce(app, { ...input, hostSlot: input.hostSlot ?? input.stageKey }));
}
async function runRoleOnce(app: App, request: RoleRunInput & { spec?: AgentSpec; userId?: string }): Promise<AgentResult & { profileId: string; ai: { profile: string; model?: string; effort?: string } }> {
  let input = { ...request, userId: request.userId ?? await runUser(app, request.runId) };
  await refreshForRun(app);
  const row = input.runId ? await one<{ kind: RunKind; input: string; parent_id: string | null; ai: string | null }>(app.db, "select kind, input, parent_id, ai from runs where id = ?", input.runId) : undefined;
  const runKind = row?.kind;
  if (input.replay?.injection && runKind !== "replay-arm") throw new Error("只有重答臂可以对照注入");
  const needsHost = !!(input.requiresLocal || input.cwd || input.spec?.cwd || input.spec?.writes || input.worktrees ||
    input.worktreeAccess || input.reviewCheck || input.reviewLead || input.preCheck || input.role === "coder" ||
    runKind === "code" || runKind === "review" || runKind === "study-trial" || runKind === "peer-trial");
  const actor: Actor = input.spec ? { spec: input.spec } : { role: input.role };
  const emit = input.onEvent ?? (() => {});
  const inboxRun = input.artifacts && !input.shadow ? input.runId : undefined;
  // Collect only once the turn ends. A session handover continues writing to the same inbox.
  const finishInbox = async () => {
    if (!inboxRun) return;
    const { collectInbox, takenText } = await import("./artifacts.ts");
    const taken = await collectInbox(app, inboxRun, { source: "agent", by: input.spec?.name ?? input.checkName ?? input.role }).catch((e: Error) => ({ made: [], skipped: [e.message] }));
    if (taken.made.length || taken.skipped.length) emit({ type: "status", text: takenText(taken) });
  };
  /** The turn taken back after a restart filled its session: what it wrote for the next one. */
  let handed: SessionHandover | undefined;
  const work = async () => {
    const { artifactInbox } = await import("./artifacts.ts");
    const inbox = inboxRun ? artifactInbox(app, inboxRun) : undefined;
    let reviewTrees: WorktreeRef[] | undefined;
    if (!input.worktrees && input.runId && (input.reviewCheck || input.reviewLead)) {
      const { workRootOf } = await import("../../../loops/coding/tasks/code-tasks.ts");
      const { worktreesOf } = await import("../../../loops/coding/code.ts");
      reviewTrees = await worktreesOf(app, await workRootOf(app, input.runId));
    }
    return { inbox, reviewTrees };
  };
  const hostSlot = input.runId && !input.shadow && !input.replay ? { runId: input.runId, slot: input.hostSlot ?? input.checkName ?? input.spec?.name ?? input.role } : undefined;
  if (hostSlot) {
    const { pendingCloudTurn } = await import("./dispatch.ts");
    const cloud = await pendingCloudTurn(app, hostSlot.runId, hostSlot.slot);
    const cloudProfile = cloud && allProfiles(app.config).find(p => p.id === cloud.profileId);
    if (cloud) {
      // A stored cloud reply is read by ID. Never turn it into a new local
      // invocation if that backend was removed or its identifier was reused.
      if (!cloudProfile || cloudProfile.transport !== "doubao" || cloudProfile.peer)
        throw new HttpError(409, "原云端后端已移除或已改用其他执行方式，不能接回这次回复。请核对上轮结果后再重试。");
      await takeRestart(app, hostSlot.runId);
      const profile = { ...cloudProfile, model: cloud.model, effort: cloud.effort };
      // Only a turn that saved its tool grant needs the host bridge restored. Older replies
      // keep reading by their saved IDs, even if cloud tools were enabled after they started.
      const saved = (await getRun(app, hostSlot.runId)).output.cloudGrants as Record<string, string> | undefined;
      const prep = saved?.[hostSlot.slot] ? await prepareRun(app, { ...input, runKind, actor, profile }) : undefined;
      try {
        if (prep?.capabilities.omemAccess === "none") throw new HttpError(403, "恢复云端轮次的工具权限已结束");
        const result = await runBackend(app, prep?.profile ?? profile, { cwd: prep?.cwd ?? input.cwd ?? app.home, runId: input.runId, hostSlot: hostSlot.slot, prompt: "", mcp: prep?.mcp,
          capabilities: prep?.capabilities ?? await backendCapabilities(profile),
          signal: input.signal, persistSession: input.persistSession, codeReview: !!(input.reviewCheck || input.reviewLead || input.preCheck) }, emit);
        return { ...result, profileId: cloud.profileId, ai: { profile: cloud.profileId, model: cloud.model, effort: cloud.effort } };
      } finally { if (prep) await revokeToolToken(prep.mcp.token); }
    }
    const { heldHost, stopHost } = await import("../host/hosted.ts");
    const held = await heldHost(app, hostSlot);
    const profile = held && allProfiles(app.config).find(p => p.id === held.profile_id);
    if (held && (!profile || profile.peer || profile.transport === "doubao")) {
      await stopHost(app, held);
      throw new HttpError(409, "原本机后端已移除或已改用其他执行方式。请核对上轮结果后再重试。");
    }
    if (held && profile) {
      const { resumeHeldTurn } = await import("../host/held-turn.ts");
      const result = await resumeHeldTurn(app, held, profile, input, runKind, async p => prepareRun(app, {
        ...input, runKind, ...await work(), actor, profile: p, scene: input.scene ?? { kind: runKind, chat: runKind === "ask" || runKind === "guest" || runKind === "lark-command" },
      }));
      if (result instanceof SessionHandover) handed = result;
      else if (result) { await finishInbox(); return result; }
    }
  }
  const runInput = json<{ ai?: Execution; task?: unknown; turnContext?: unknown; conversationId?: string; threadId?: string; routine?: boolean; sharedLine?: boolean; accountUses?: unknown; ownAccountOnly?: boolean; protectedCommandWrite?: boolean }>(row?.input ?? "{}", {});
  const scope = runScope(app, actor, input.reviewCheck || input.reviewLead ? "review" : runKind, runInput);
  const ownAI = input.ownAI || runKind === "code" || runKind === "review";
  const member = input.role !== "guest" && input.role !== "gatekeeper" && !input.borrow && !input.shadow && !input.replay && await isAiMember(app, input.userId) ? input.userId : undefined;
  // Routine work on a member's line (items/member-routine.ts): only the account sources the owner allows for them, in order.
  const uses = member ? routineUses(runInput) : null;
  const login = await aiLoginWait(app, input.runId);
  if (login && (!member || login.userId !== member)) throw new Error("等待登录的成员已不可用");
  const personal = member && !ownAI && !input.borrow && !input.resumeSessionId && !input.profileId && !input.model && !input.effort ? await memberAi(app, member) : {};
  const specified = !!(personal.profile || personal.model || personal.effort);
  const requested = input.execution ?? (ownAI ? undefined : runInput.ai);
  const coding = input.codingRecovery;
  let execution: Execution | undefined, crossed: string | undefined;
  try {
    execution = input.borrow || login || (specified && requested?.source === "auto") ? undefined : await validateExecution(app, requested, input.userId, !!coding, scope ?? null, requested?.named);
    if (scope && execution?.named) {
      crossed = await policyReason(scope, { ...allProfiles(app.config).find(p => p.id === execution!.profile)!, model: execution.model, effort: execution.effort });
      scope.named = { profile: execution.profile, model: execution.model, effort: execution.effort };
    }
  } catch (e) {
    // Coding named for a group none of whose members can run, at least one of them for a spent quota: a
    // stop on that quota like any other (code-stops.ts), with when the first of them is due back.
    const back = coding && requested && e instanceof HttpError ? (await seqMap(groupProfiles(app, requested.profile), p => outOfQuotaUntil(app, p))).filter((t): t is string => !!t).sort()[0] : undefined;
    if (back) throw new (await import("../../../loops/coding/code-recovery.ts")).CodingStopped((e as Error).message, e, back);
    throw e;
  }
  input = { ...input, ...executionArgs(execution) };
  if (login) input = { ...input, profileId: login.pick.profile, model: login.pick.model, effort: login.pick.effort, resumeSessionId: undefined };
  else if (!execution && specified) input = { ...input, profileId: personal.profile, model: personal.model, effort: personal.effort };
  // Capture the named spending decision before any coding resume, quota avoidance or account selection can replace it.
  const named = input.selectedProfile ?? (input.profileId ? { id: input.profileId, model: input.model } : undefined);
  const requestedSpend = memberSpend(named && !named.model && !input.selectedProfile && usesMemberModels(named)
    ? await resolveRunProfile(app, { ...input, actor: input.profileRole ? { role: input.profileRole } : actor }) : named);
  const tiers = ["cheap", "standard", "strong"] as const;
  // Capability comes from every configured member, regardless of its current availability.
  const tierMembers = coding ? await seqMap(tiers, tier => seqFilter(groupProfiles(app, tier), async p => !await policyReason(scope, p))) : [];
  const recovery = coding ? await import("../../../loops/coding/code-recovery.ts") : null;
  const asked = coding ? await resolveRunProfile(app, { ...input, actor }) : undefined;
  const meetsFloor = recovery && asked ? recovery.codingCandidateFloor(asked, tierMembers) : (_profile: AgentProfile) => true;
  const tierProfiles = coding ? await seqMap(tiers, async tier => {
    const pick = await groupPick(app, tier, input.userId, scope, false, meetsFloor);
    if (!pick) return undefined;
    try { return await resolveRunProfile(app, { actor, userId: input.userId, profileId: pick.profile, model: pick.model, effort: pick.effort }); }
    catch { return undefined; }
  }) : [];
  if (coding?.resumeAI && input.resumeSessionId) {
    const { profile, model, effort } = coding.resumeAI;
    const resumed = { profileId: profile, model, effort };
    let usable = false;
    // A weaker model that took over for a spent quota (`quotaSwitch`, below) keeps its session while the quota is still out.
    const spent = !!asked && await outOfQuotaUntil(app, await accountFor(app, input.userId, asked)) !== null;
    // The AI the owner named for the coding takes the round back once it can: a backend that took over while it was
    // busy keeps its session only while the named one's quota is still out, even when it serves the same model.
    const named = execution?.source === "user" ? execution.profile : undefined;
    const elsewhere = !!named && profile !== named && !groupProfiles(app, named).some(p => p.id === profile);
    try { usable = (!elsewhere || spent) && (meetsFloor(await resolveRunProfile(app, { actor, userId: input.userId, ...resumed })) || (!!coding.quotaSwitch && spent)); } catch { /* The saved backend was removed. */ }
    if (!usable && elsewhere) {
      const back = { type: "status" as const, text: `上一轮的会话在 ${await aiLabel({ profile, model, effort })} 上（当时 ${await aiLabel(execution!)} 没空），这一轮回到本人指定的 AI，开新会话从工作分支接着做` };
      if (input.onEvent) input.onEvent(back); else if (input.runId) await addRunEvent(app, input.runId, "status", back);
    }
    if (requestedSpend && !sameMemberSpend(requestedSpend,{id:profile,model:model??undefined})) usable=false;
    input = usable ? { ...input, ...resumed } : { ...input, resumeSessionId: undefined };
  }
  const declared = input.spec ? (input.spec.tools.length ? expandTools(input.spec.tools) : DEFAULT_SPEC_TOOLS) : loadRole(input.role, app).tools;
  const selectedTools = [...declared.filter(t => !input.denyTools?.includes(t)), ...(input.addTools ?? [])];
  const required = input.requiredTools ?? handInTools(input, selectedTools);
  const textAnswer = (input.role === "assistant" || input.role === "guest") && !input.choose && !input.spec;
  const needsAccess = required.length > 0 || (input.requiredTools === undefined && declared.length > 0 && !textAnswer);
  const requirement = required.length ? required.join("、") : "omem 工具";
  // A cloud backend reaches omem's tools over HTTP (cloud-tools.ts) when its probe is confirmed: enough when
  // every tool this run must hand its result in with is among the tools the owner lets a cloud backend call.
  const overHttp = async (profile: AgentProfile) => required.length > 0 && !!input.runId && (await backendCapabilities(profile)).where === "cloud"
    && !!(await cloudAccess(app, profile, undefined, input.userId)).mode && required.every(t => app.config.agents.cloudTools.tools.some(name => name === t));
  const commandWrite = !!input.protectedCommandWrite || runInput.protectedCommandWrite === true || (!!await prefersProtectedCommands(app, { classId: scope?.purpose, parentRunId: row?.parent_id }) &&
    (input.spec ? input.spec.writes : loadRole(input.role, app).writes));
  const repositoryCount = input.worktrees?.length ?? (await workRepos(app, input.runId)).length;
  const cloudTrees = input.runId && ["coding", "review"].includes(scope?.purpose ?? "") ? await runGitWorktrees(app, input.runId) : [];
  const eligibility = async (profile: AgentProfile) => backendEligibilityReason(app, profile, { userId: input.userId, classId: scope?.purpose, cloud: input.spec?.cloud, guest: input.guestTurn || input.role === "guest" || input.role === "gatekeeper", repositoryCount, protectedCommandWrite: commandWrite, protectedCommands: await prefersProtectedCommands(app, { classId: scope?.purpose, parentRunId: row?.parent_id }) });
  const cloudWorkspace = async (profile: AgentProfile) => !input.requiresLocal && cloudTrees.length === 1 && profile.transport === "doubao" &&
    ["coding", "review"].includes(scope?.purpose ?? "") && (await cloudAccess(app, profile, undefined, input.userId)).level === 3 && app.config.agents.cloudTools.git;
  const workspaceBackend = async (profile: AgentProfile) => await hasHostTools(profile) || await cloudWorkspace(profile) || !!(input.awayReview && profile.peer) && (await backendCapabilities(profile)).omemAccess === "mcp";
  const supports = async (profile: AgentProfile) => !await eligibility(profile) && (!needsHost || await workspaceBackend(profile))
    && (!needsAccess || ["mcp", "shell-bridge", "cloud-cli"].includes((await backendCapabilities(profile, app, input.userId)).omemAccess) || await overHttp(profile));
  const told = input.independentEvidence || input.role === "front-desk" ? { text: "", ids: [] } as LessonSet : await lessonsOfTask(app, input);
  const lessons = told.text;
  // Nothing pins the AI (no execution, no caller's pick, not a session being continued, not a coding
  // or review run): choose among the owner's candidates (choose-ai.ts). The run's own AI then follows
  // the chosen one as a failover.
  let own: AgentProfile | undefined;
  let chosen: ChooseResult | null = null;
  // Checks, replays and comparisons run on what their caller set and are not choices of their own.
  const codeReview = !!(input.reviewCheck || input.reviewLead || input.preCheck);
  const internal = !scope || !!(input.borrow || input.shadow || input.replay || input.reviewCheck || input.reviewLead || input.checkName || input.ownAI);
  const scene = input.choose ?? "tasks";
  // Whether the AI was named before choosing (chooseAI writes its pick into input): space-payer.ts lets the owner's account take such work.
  const namedBeforeChoice = !!execution || !!input.profileId || !!input.model || !!input.spec?.agent || !!input.spec?.model;
  // A step on its role's own AI (a page check, a note review: `ownAI`) leaves the run's pick aside, not the owner's order for members.
  const ownStep = !!input.ownAI && !!scope && !(input.borrow || input.shadow || input.replay || input.reviewCheck || input.reviewLead || input.checkName);
  const order = member && !uses && !login && (app.config.agents.members.order.length || scope?.lend) && (ownStep || !ownAI && !internal) &&
    scope?.purpose !== "coding" && scope?.purpose !== "review" ? await memberRunOrder(app, scope, async p => await supports(p) && meetsFloor(p)) : undefined;
  const namedAI = !!(execution || specified || input.profileId || input.model || input.effort);
  const unnamed = !namedAI && !input.resumeSessionId && !input.spec?.agent && !input.spec?.model && !input.spec?.effort;
  const memberOrder = unnamed ? order : undefined;
  // The look at a shared line (items/member-routine.ts) is the team's: the role's shared backend first, whatever sources its 主人 may use.
  const quiet = runKind && (runInput.sharedLine ? "order" : QUIET_MEMBER_KINDS.get(runKind));
  const shared = member && quiet && unnamed && !input.spec && !input.selectedProfile && (!uses || runInput.sharedLine || runInput.routine && uses.includes("shared"))
    ? await backgroundShared(app, member, input.profileRole ?? input.role, scope, supports) : undefined;
  const sources = uses && runInput.sharedLine && shared?.profile ? [...new Set(["shared" as const, ...uses])] : uses;
  const supervising = input.role === "supervisor";
  const fixed = supervising || !!input.boardAccess || !!input.shadow || !!input.fixedAI || execution?.source === "flow" ||
    !!(execution || specified || login) && app.config.agents.routing.pinnedFallback === "never";
  // A named AI leads. Both a missing login and a later failure use the same ordered alternatives.
  const memberFallback = namedAI && !fixed && !coding && !input.selectedProfile && app.config.agents.routing.pinnedFallback !== "never" ? order : undefined;
  const chainOrder = memberOrder ?? memberFallback;
  // A routine run reads the owner's member AI order source by source (member-run-ai.ts routineMemberAccount).
  const routineOrder = uses && app.config.agents.members.order.length ? await memberRunOrder(app, scope, async p => await supports(p) && meetsFloor(p)) : undefined;
  // Watching and the like check live state with the protected commands (capabilities.ts): unless the
  // AI was named for this run, the backends that can run them go first and the others after them.
  const needsCommands = !internal && await prefersProtectedCommands(app, { classId: scope?.purpose, parentRunId: row?.parent_id });
  const steerCommands = needsCommands && !login && !execution && !specified && !memberOrder && !shared && !input.resumeSessionId && !input.profileId && !input.model && !input.effort;
  const say = async (text: string) => {
    const event = { type: "status" as const, text };
    if (input.onEvent) input.onEvent(event);
    else if (input.runId) await addRunEvent(app, input.runId, "status", event);
  };
  let choiceRecorded: ChoiceRecord | undefined;
  const recordChoice = (choice: ChoiceRecord) => { choiceRecorded = choice; };
  const emitChoice = async (choice: ChoiceRecord) => {
    const event = choiceEvent(choice);
    if (input.onEvent) input.onEvent(event);
    else if (input.runId) await addRunEvent(app, input.runId, "status", event);
  };
  const aiActor = input.profileRole ? { role: input.profileRole } : actor;
  const notChosen = async (reason: string, first?: AgentProfile) => {
    const current = first ?? await resolveRunProfile(app, { actor: aiActor, userId: input.userId, profileId: input.profileId, model: input.model, effort: input.effort });
    recordChoice({ scene, outcome: "skipped", current: await aiLabel({ profile: current.id, model: current.model, effort: current.effort }), reason });
  };
  if (internal) {
    // nothing to record
  } else if (login) await notChosen("继续等待登录前的 AI 选择");
  else if (execution) await notChosen(`${execution.source === "flow" ? "流程指定了" : execution.source === "user" ? member ? "成员指定了" : "本人指定了" : "助手交办时选了"} ${await aiLabel(execution)}（${execution.reason}）${crossed ? `，越过了「${crossed}」` : ""}`);
  else if (specified) await notChosen("成员指定了个人默认 AI");
  else if (shared) await notChosen("按后台角色的共享后端设置选择", shared.profile);
  else if (memberOrder) await notChosen("按成员 AI 顺序选择", memberOrder[0]?.profile);
  else if (scope?.purpose === "coding" || scope?.purpose === "review") await notChosen("编码和评审按各自角色的设置，不在运行前自动选");
  else if (input.resumeSessionId) await notChosen("接着之前的 Agent 会话，沿用它的 AI");
  else if (input.profileRole || input.profileId || input.model || input.effort) await notChosen("发起这次运行时已经定了 AI");
  else {
    const current = await resolveRunProfile(app, { actor, userId: input.userId });
    chosen = await chooseAI(app, { scene, scope, runId: input.runId ?? undefined, accepts: supports, task: input.task, who: input.spec?.name ?? input.role, current, userId: input.userId, signal: input.signal, onStatus: (a) => dbLater(() => say(a)), onRecord: recordChoice, protectedCommands: steerCommands, protectedCommandWrite: commandWrite });
    const pick = chosen?.pick;
    if (pick) {
      own = current;
      input = { ...input, profileId: pick.profile, model: pick.model, effort: pick.effort };
    }
  }
  const borrowed = input.borrow;
  if (!borrowed) {
    const current = await resolveRunProfile(app, { ...input, actor: aiActor });
    await refreshLoads(app, await seqMap(await seqFilter(await failoverProfiles(app, aiActor, current, own, input.userId, scope ?? null), p => backendAvailable(p, app.home, app, input.userId)), p => accountFor(app, input.userId, p)));
  }
  const raw = member && !input.selectedProfile ? await resolveRunProfile(app, { ...input, actor: aiActor }) : undefined;
  const memberAlternatives = memberFallback ? await memberOrderCandidates(app, input.userId, memberFallback)
    : member && raw && !supervising ? await seqFilter(await failoverProfiles(app, aiActor, raw, own, input.userId, scope ?? null), async p => p !== raw && await supports(p) && meetsFloor(p)) : [];
  if (shared?.login) memberAlternatives.push(shared.login);
  // A role's AI this run's AI policy leaves out is not one to ask a member to log in to: an allowed failover leads.
  const memberRaw = raw && await loginPolicyReason(app, input.userId, scope, raw) ? await seqFind(memberAlternatives, async p => !await policyReason(scope, p)) ?? raw : raw;
  if (memberRaw) requireMemberSpend(requestedSpend ?? memberSpend(raw),memberRaw);
  const memberOptions = { userId: input.userId, runId: input.runId, threadId: runInput.conversationId ?? runInput.threadId, pinned: specified || execution?.source === "user" || supervising,
    uses, waitForLogin: supervising, signal: input.signal, order: memberOrder ?? routineOrder, scope, fallbackOrder: memberFallback,
    quiet: quiet === "own" && !scope?.lend || !!shared && !memberOrder, skipShared: shared?.id };
  const selection = { ...memberOptions, alternatives: memberAlternatives.filter(p => p !== memberRaw) };
  const primary = input.selectedProfile ?? shared?.profile ?? (borrowed ? peerProfile({
    id: `peer:${borrowed.device}:${borrowed.backend}`, peer: { id: borrowed.device, agent: borrowed.backend },
    transport: "acp", command: "omem", args: [], env: { OMEM_HOME: app.home }, idleTimeoutMs: 600000,
    model: input.execution?.model, effort: input.execution?.effort,
  }) : member && memberRaw && (shared || !await eligibility(memberRaw)) ? await selectMemberRunAccount(app, memberRaw, selection)
    : await accountProfile(app, { ...input, actor: aiActor }));
  const { awarenessNote } = await import("../../../loops/chat/awareness.ts");
  const { inbox, reviewTrees } = await work();
  const prepare = async (profile: AgentProfile) => prepareRun(app, {
    ...input, runKind, actor, profile, reviewTrees, inbox, lessons, lessonIds: told.ids, recallNote: told.recallNote,
    scene: input.scene ?? { kind: runKind, chat: !internal && (runKind === "ask" || runKind === "guest" || runKind === "lark-command"), awareness: !internal && !!runInput.turnContext, itemWatch: !!input.ingestItems?.watch.length },
    awarenessNote: internal ? undefined : withTools => awarenessNote(app, input.runId, withTools),
  });
  if (execution && primary.id === execution.profile) await validateExecution(app, { ...execution, model: primary.model, effort: primary.effort }, input.userId, !!coding, scope ?? null, execution.named);
  // Named AIs wait for capacity. Fallbacks follow the member order, chooser ranking or static role order.
  const single = !await eligibility(primary) && fixed;
  if (await eligibility(primary)) await say(`跳过后端 ${primary.id}：${await eligibility(primary)}`);
  const fallbacks = memberFallback ? memberAlternatives : memberOrder ? await memberOrderCandidates(app, input.userId, memberOrder) : single ? [] : [
    ...(routineOrder ?? []).map(i => i.profile),
    ...(shared?.profile && memberRaw ? [memberRaw, ...selection.alternatives] : await failoverProfiles(app, aiActor, primary, own, input.userId, scope ?? null)),
    ...(await seqFilter(tierProfiles, async (p): Promise<boolean> => !!p && await backendAvailable(p, app.home, app, input.userId)) as AgentProfile[]),
  ];
  const spend = requestedSpend ?? memberSpend(raw) ?? memberSpend(primary);
  requireMemberSpend(spend,primary);
  const loginFallback = shared?.profile && memberRaw && !uses ? await backgroundFallback(app, memberRaw, selection, fallbacks) : undefined;
  const list = distinctProfiles([primary, ...(loginFallback ? [loginFallback] : []), ...(single ? [] : chosen?.order ?? []), ...fallbacks]).filter(p=>sameMemberSpend(spend,p));
  const hostable = needsHost && !single ? await seqFilter(list, workspaceBackend) : list;
  const allowed = memberOrder && !shared ? hostable : supervising || memberFallback || shared ? await seqFilter(hostable, async p => !await policyReason(scope, p)) : await scopedProfiles(app, scope, hostable, !single, input.userId);
  const options = input.selectedProfile ? allowed.filter(p => p.id === primary.id && p.model === primary.model && p.effort === primary.effort) : chosen && !single ? distinctProfiles([...await seqFilter(list, async p => !await policyReason(scope, p)), ...allowed]) : allowed;
  // An explicit choice (including the chooser's first group) leads the allowed alternatives.
  const primaryIndex = options.findIndex(p => p.id === primary.id && p.model === primary.model && p.effort === primary.effort);
  if (primaryIndex >= 0 && (single || execution || chosen || specified || chainOrder)) options.unshift(...options.splice(primaryIndex, 1));
  if (single) options.splice(1);
  // Coding with `quotaSwitch` (the owner's setting for a spent quota): what the floor leaves out is kept
  // aside for when spent quotas or full queues leave nothing of the coder's tier (takeSpare below).
  let spare: AgentProfile[] = [];
  /** Backends this run may use that are set aside for a spent quota now: when the first is due back is how long a stopped round waits. */
  const spentUntil: string[] = [];
  const candidates = await seqFlatMap(options, async p => {
    if (p === primary || p === loginFallback) return [p];
    if (p.id === shared?.id) return [];
    const low = !meetsFloor(p);
    if (low && !coding?.quotaSwitch) return [];
    const plan = member ? sources ? await routinePlan(app, member, p, sources) : await memberAccountPlan(app, member, p, scope?.memberOwn ? "prefer" : false) : null;
    const ready = plan ? (plan.kind === "ready" ? plan.profile : null) : await accountBlocked(app, input.userId, p) ? null : await accountFor(app, input.userId, p);
    if (!ready) return [];
    if (await excluded(app, ready)) {
      const until = coding ? await outOfQuotaUntil(app, ready) : null;
      if (until) spentUntil.push(until);
      return [];
    }
    if (!low) return [ready];
    spare.push(ready);
    return [];
  });
  if (member && sources) spare = orderRoutineAccounts(app, member, sources, primary, candidates, spare);
  // Member runs have already chosen the payer. Only the owner's work in a member's space uses space-payer.ts.
  const spaceWork = !member && runKind && !borrowed && !input.shadow && !input.replay && !input.selectedProfile
    ? await planSpaceWork(app, input, runKind, namedBeforeChoice) : null;
  if (spaceWork) {
    const { payer, named } = spaceWork;
    spare = (await payerCandidates(app, payer, spare, named)).list;
    const { list, note, skipped } = await payerCandidates(app, payer, candidates, named);
    if (!list.length) throw new Error(`这是 ${payer.name} 空间里的后台任务，先用他自己的 AI 账号：他没有能用的，本人的也不在可用条件里（${skipped.join("；") || "没有候选"}）`);
    candidates.splice(0, candidates.length, ...list);
    await say([note, skipped.length ? `不用本人的：${skipped.join("、")}` : ""].filter(Boolean).join("；"));
  }
  if (candidates.length && await localOnly(app, input.spaceId)) {
    if (await lentByOthers(app, candidates[0])) throw new HttpError(400, `这个空间设了“仅本机”，不能用别人的 omem 借出的 AI（${candidates[0].id}）：给这次运行或这个角色换一个本机的后端`);
    for (let k = candidates.length - 1; k > 0; k--) if (await lentByOthers(app, candidates[k])) candidates.splice(k, 1);
    spare = await seqFilter(spare, async p => !await lentByOthers(app, p));
  }
  const chain = await seqFilter(candidates, async p => {
    if (!sameMemberSpend(spend,p)) return false;
    if (codeReview && !reviewProfileAllowed(p, app.config.review.excludedModels)) {
      await say(`按编码评审的模型限制跳过 ${p.id} · ${await modelLabel(p.model, p.id) || "默认模型"}`);
      return false;
    }
    if (await supports(p)) return true;
    await say(await eligibility(p) ? `跳过后端 ${p.id}：${await eligibility(p)}` : needsHost && !await workspaceBackend(p) ? `跳过后端 ${p.id}：本次运行需要本机工作区或本机命令`
      : `跳过后端 ${p.id}：本次运行需要 ${requirement}，该后端没有 omem 工具通道`);
    return false;
  });
  if (steerCommands && !single) chain.splice(0, chain.length, ...await protectedFirst(chain, app, input.userId, !commandWrite));
  // The strongest tier first among what is kept aside (the order they came in within a tier; in no tier, last).
  spare = await seqFilter(spare, async p=>sameMemberSpend(spend,p) && await supports(p));
  if (recovery) spare.sort((a, b) => recovery.codingTierRank(b, tierMembers) - recovery.codingTierRank(a, tierMembers));
  const keptAside = [...spare];
  // The long task owns the queue deadline and reports timeouts in its work topic.
  if (supervising && !chain.length) throw agentRunError("指定的 AI 无法接手本轮，所需工具：" + requirement, "queue");
  // Nothing it may use can take it now: back to the queue. A run an AI already worked on that only lacks a slot waits for it here (acquire), and loses nothing.
  if (!supervising && scope?.strict) await checkPolicyCapacity(app, scope, chain, input.userId, input.runId, !!row?.ai);
  if (choiceRecorded || (scope && (scope.use.length || scope.deny.length))) {
    const reasons = await seqFlatMap(list, async p => { const why = await policyReason(scope, p); return why ? [await aiLabel(pickOf(p)) + "（" + why + "）"] : []; });
    const actual = chain[0];
    await emitChoice({
      scene, outcome: "skipped", current: await aiLabel(pickOf(primary)), reason: "按角色设置", ...choiceRecorded, ...(actual && { ai: pickOf(actual) }),
      ...(scope && { class: scope.classId, className: scope.className, route: scope.route, scope: scope.groups.map(g => g.name), deny: scope.deny.map(d => d.selector), said: scope.said, excluded: [...new Set([...(choiceRecorded?.excluded ?? []), ...reasons])] }),
      ...(actual && (scope?.use.length || scope?.deny.length) && { picked: await aiLabel(pickOf(actual)), order: await seqMap(chain, p => aiLabel(pickOf(p))) })
    });
  }
  // Neither is the agent's failure: the owner hears of a kind of task nothing may take (core/run-setup.ts).
  const setupAt = { runId: input.runId, role: input.spec?.name ?? input.role, kind: runKind ?? "" };
  if (!chain.length && scope?.deny.length) throw await runSetupFault(app, "no-backend", await policyReason(scope, primary) ?? "范围内没有可用后端", setupAt);
  if (!chain.length) throw await runSetupFault(app, "no-backend", `没有可交付这次任务的后端：需要 ${[needsHost && "能访问本机工作区或本机命令的后端", needsAccess && requirement].filter(Boolean).join("、")}${codeReview && app.config.review.excludedModels?.length ? "，且模型须符合编码评审的限制" : ""}`, setupAt);
  const primaryKept = primary === chain[0];
  const pinned = !!(execution || specified || login) && primaryKept;
  const base = await prepare(chain[0]);
  const missing = required.filter(name => !base.tools.has(name));
  if (missing.length) {
    await revokeToolToken(base.token);
    const reason = `本次运行缺少必需工具：${missing.join("、")}`;
    await say(reason);
    throw await runSetupFault(app, "missing-tools", reason, setupAt);
  }
  if (!primaryKept && !input.shadow && !input.aside) await recordRunAI(app, input.runId, base.profile, runKind !== "code" || !(input.reviewCheck || input.reviewLead));
  let orderBy: OrderSource = chosen ? chosen.by : chainOrder ? "member" : "static";
  let orderReason = chosen?.reason ?? "";
  // On first failover of an unranked run, ask the decision model to rank the remaining options.
  // fallbackOrder caches by run kind and options. Keep the static order if ranking is unavailable.
  let ordered = !!chosen || single || !!chainOrder || !!shared;
  const reorder = async (from: number, why: string) => {
    if (ordered || chain.length - from < 2) return;
    ordered = true;
    const r = await fallbackOrder(app, { scene, scope, who: input.spec?.name ?? input.role, from: chain[0], why, options: chain.slice(from), userId: input.userId, signal: input.signal });
    chain.splice(from, chain.length - from, ...(steerCommands ? await protectedFirst(r.order, app, input.userId, !commandWrite) : r.order));
    orderBy = r.by;
    orderReason = r.reason;
  };
  let lastError: unknown;
  let failed = false;
  /** Why the previous backend was left: busy (queue, rate limit, quota), it failed before doing anything, or it broke down midway. */
  let leftBecause: LeftBecause | null = null;
  /** What a backend that broke down midway already did, for the one taking over. */
  let carry = "";
  let acted = false;
  let writesBefore = 0;
  let retrySame: { index: number; sessionId?: string } | undefined;
  const sandboxAgain = sandboxRetry();
  /** A backend of this run was left because its quota is spent. */
  let quotaLeft = false;
  /** From this index on the chain holds what the coder's floor left out (`quotaSwitch`). */
  let belowFrom = Infinity;
  /** What made the coder's tier run out when the weaker models were taken. */
  let belowWhy: "quota" | "busy" = "quota";
  const takeSpare = async (why: "quota" | "busy") => {
    const usable = await seqFilter(spare.splice(0), async p => !await excluded(app, p));
    if (!usable.length) return false;
    belowFrom = chain.length;
    belowWhy = why;
    chain.push(...usable);
    emit({ type: "status", text: `${why === "quota" ? "额度用完后" : "排队太久，"}没有不低于原编码档位的后端可换，按设置改用其余可用的模型（可能比原来的弱）` });
    return true;
  };
  /** When the first of this run's backends is due back from a spent quota, by the host's records. */
  const quotaBackAt = async () => {
    const at = Date.now();
    return (await seqMap([...chain, ...keptAside], p => outOfQuotaUntil(app, p))).concat(spentUntil).filter((t): t is string => !!t && Date.parse(t) > at).sort()[0];
  };
  // The default account's plan limit is nearly used: acquire puts it after the others.
  const nearlySpent = chain.length > 1 ? await quotaAvoid(app, chain[0]) : null;
  const writes = async () => (input.runId ? (await one<{ n: number }>(app.db, "select count(*) n from run_events where run_id = ? and type = 'tool-write'", input.runId))!.n : 0);
  /** Who the first AI was, for the words when the run moves on. */
  const firstWho = pinned ? `原指定的 AI（${await aiLabel({ profile: chain[0].id, model: chain[0].model, effort: chain[0].effort })}）` : own ? `自动选中的 AI（${await aiLabel({ profile: chain[0].id, model: chain[0].model })}）` : "默认后端";
  // Memories and materials close to the task that its instructions did not carry (session/recall.ts),
  // and the skills close to it, whose descriptions they left out (skill-suggest.ts).
  const { hits, leads } = input.independentEvidence ? { hits: [], leads: [] } : await recallForTask(app, input, { kind: runKind, input: runInput }, base, told);
  const skillHits = base.skillSuggest && !input.independentEvidence ? await taskSkillHints(app, input, base.skillSuggest) : [];
  // A restart cut this run off (runs.ts markRestarted): the first agent turn it starts again
  // continues in the session it was in, when that is the same AI and folder, told what happened.
  const restarted = input.runId && !input.shadow && !input.replay && !input.aside ? await takeRestart(app, input.runId) : null;
  const sendTask = row && !someoneWaits(row) ? `${row.kind}:${input.role}` : runKind ?? input.role;
  let commandsMissingSaid = false; const restriction = modelRestrictionNotices(app, input.userId, input.runId, !input.shadow && !input.replay && !input.guestTurn);
  try {
    for (let i = 0; i < chain.length; i++) {
      requireMemberSpend(spend,chain[i]);
      const after = i === 0 && handed && await passOn(app, chain, 0, handed, input.userId, emit);
      if (after) { await revokeToolToken(base.token); ({ carry, leftBecause } = after); lastError = handed; failed = true; continue; }
      const retry = retrySame?.index === i ? retrySame : undefined;
      retrySame = undefined;
      // The named AI is out of quota or past the owner's daily cap: go straight to the next.
      if (!retry && pinned && i === 0 && chain.length === 1 && await outOfQuotaUntil(app, chain[0]) && !await networkReason(app, chain[0])) await takeSpare("quota");
      if (!retry && pinned && i === 0 && chain.length > 1) {
        const until = await outOfQuotaUntil(app, chain[0]);
        if (until && !await networkReason(app, chain[0])) quotaLeft = true;
        const why = await networkReason(app, chain[0]) ?? (until ? `额度用完（${new Date(until).toLocaleString("zh-CN", { hour12: false, timeZone: app.config.timezone, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })} 恢复）` : await dailyCapReached(app, chain[0]));
        if (why) {
          await revokeToolToken(base.token);
          leftBecause = { busy: true, untouched: true, why, first: true };
          failed = true;
          await reorder(1, why);
          continue;
        }
      }
      // The first AI will be set aside (nearly spent, just broke down): who goes instead follows the notes.
      if (i === 0 && !pinned) {
        const aside = await quotaAvoid(app, chain[0]) ?? await downReason(app, chain[0]);
        if (aside) await reorder(1, aside);
      }
      let slot;
      try {
        slot = await acquire(app, retry || (coding || pinned || isLent(app, chain[i])) && i === 0 && !await loadAvoid(app, chain[i]) ? [chain[i]] : chain.slice(i), { runId: input.runId, signal: input.signal, waitUntil: input.queueUntil, noWait: input.noQueue, onWait: (text) => emit({ type: "status", text }) });
      } catch (e) {
        if (i === 0) await revokeToolToken(base.token);
        if (coding && !input.signal?.aborted && (isBackendDown(e) || e instanceof ModelUnavailableError) && i < chain.length - 1) {
          leftBecause = { busy: e instanceof ModelUnavailableError, untouched: true, why: (e as Error).message, first: i === 0 };
          if (!(e instanceof ModelRestrictedError)) await reorder(i + 1, (e as Error).message);
          continue;
        }
        throw e;
      }
      if (i === 0 && slot.index > 0) await revokeToolToken(base.token);
      const moved = slot.index > 0;
      i += slot.index;
      const profile = chain[i];
      if (needsCommands && !commandsMissingSaid && !await runsProtectedCommands(profile, app, input.userId, !commandWrite)) {
        commandsMissingSaid = true;
        await say(await protectedCommandsMissing(profile, !steerCommands));
      }
      const prep = i === 0 && !retry ? base : await prepare(profile);
      const replayChild = input.replay && (runKind === "eval-arm" || runKind === "replay-arm" || runKind === "pair-scout");
      if (input.shadow ? replayChild : i > 0 && !input.aside) await recordRunAI(app, input.runId, prep.profile, runKind !== "code" || !(input.reviewCheck || input.reviewLead));
      acted = false;
      writesBefore = await writes();
      let attemptSession: string | undefined;
      let requestedSession: string | undefined;
      const send = agentSend(app, "agent", sendTask);
      try {
        await recordIsolation(app, input.runId, input.userId, prep.profile, spaceWork);
        await requireIsolation(app, input, prep.profile, !!prep.isolation.box);
        const emitAttempt = withSandboxPlan(prep, emit);
        if (prep.isolation.note) emitAttempt({ type: "status", text: prep.isolation.note });
        const task = [input.task, ...await taskBlocks(injectionBase(app, prep), { task: input.task, hits: await citedHits(app, hits), canRecall: prep.tools.has("recall"),
          suggest: !!base.skillSuggest, replay: !!input.replay, skillHits, leads, ingestItems: input.ingestItems, answer: input.answer })].filter(Boolean).join("\n\n");
        const workspace = prep.workspace;
        let resumeSessionId = retry ? retry.sessionId : primaryKept && i === 0 ? input.resumeSessionId ?? (!coding && restarted?.sessionId && restarted.profileId === prep.profile.id && restarted.cwd === prep.cwd ? restarted.sessionId : undefined) : undefined;
        if (member && resumeSessionId && prep.profile.transport === "acp") {
          const { sessionMatchesAccount } = await import("../session/session-cleanup.ts");
          if (!await sessionMatchesAccount(app, resumeSessionId, prep.profile)) {
            emit({ type: "status", text: "未能核对原会话所属的 AI 账号，带上任务上下文开始新会话" });
            resumeSessionId = undefined;
          }
        }
        requestedSession = resumeSessionId;
        const sceneUpdate = resumeSessionId && prep.sceneGuide ? `\n\n## 本轮适用的场景说明\n\n${prep.sceneGuide}` : "";
        const codingPrompt = coding && `${turnHeader(prep)}\n\n${carry ? carry + "\n\n" : ""}# 任务\n\n${await coding.freshTask()}${prep.awareness}`;
        const req = {
          runId: input.runId,
          userId: input.userId, guest: input.guestTurn || input.role === "guest" || input.role === "gatekeeper",
          selection: pinned && i === 0 ? execution : undefined,
          codeReview, reviewFallback: codeReview && i + 1 < chain.length && !input.strictSelection && !input.fixedAI && !execution?.named && (!execution || execution.source === "auto"),
          strictSelection: input.strictSelection ?? (memberOrder || memberFallback && (profile !== primary || selectedMemberAccount(profile)?.use) ? { model: !!profile.model, effort: !!profile.effort && (profile === primary && profile.effort === input.effort || "near") } : pinned && profile.id === primary.id ? { model: !!(login?.pick.model ?? execution?.model ?? personal.model), effort: !!(login?.pick.effort ?? execution?.effort ?? personal.effort) } : undefined),
          cwd: prep.cwd, workspace, ownSandbox: prep.isolation.box,
          // The instructions go once per session (see withInstructions); a resumed session gets the task alone.
          system: prep.system, capabilities: prep.capabilities, parts: prep.parts, scene: prep.scene,
          prompt: codingPrompt && (retry || !resumeSessionId) ? codingPrompt : `${turnHeader(prep)}\n\n${carry ? `${carry}\n\n---\n\n` : ""}${!coding && primaryKept && i === 0 && restarted ? `${await restartNote(app, input.runId!, restarted)}\n\n---\n\n` : ""}# 任务\n\n${task}${prep.awareness}${sceneUpdate}${workspace?.pointers?.length ? "\n\n成员沙箱中的 Git 目录属于本轮。请在分配的分支上直接提交，宿主按登记的分支接收提交。临时分支需要命名时用分支说明中指定的宿主工具。" : ""}`,
          freshPrompt: codingPrompt || undefined,
          allowWrites: prep.allowWrites, doubaoPermission: prep.doubaoPermission,
          modes: prep.modes,
          fullAccess: prep.fullAccess,
          backendFull: prep.backendFull,
          acpWritable: prep.acpWritable,
          signal: input.signal,
          mcp: prep.mcp,
          extraMcp: prep.extraMcp,
          resumeSessionId,
          persistSession: input.persistSession ?? !!input.resumeSessionId,
          // The turn may live on through a restart of omem; the re-run takes it back by run and role or check (hosted.ts).
          hostSlot: hostSlot?.slot,
          leaveFull: async () => await uncappedNext(app, chain, i, input.userId) > 0,
          cloudGit: await cloudWorkspace(profile) ? scope?.purpose === "coding" && !codeReview && (input.role === "coder" || prep.allowWrites) ? "write" as const : "read" as const : undefined,
          queueTimeoutMs: input.queueUntil === undefined ? app.config.agents.queueTimeoutMinutes * 60_000 : Math.max(1, input.queueUntil - Date.now()),
          // Someone is waiting on this run (an answer, a colleague's question): ahead of background work in an
          // API key's queue, and no minutes there (ai-relay.ts).
          relay: answerRelay(() => answeringNow(input.runId)),
        };
        if (shared?.why && !failed) await say(`角色配置的后端不可用，原因是${shared.why}，改用 ${await aiLabel(pickOf(profile))}`);
        if (i > 0 && !retry) {
          const why = await whyMoved(app, chain[0], { who: firstWho, left: leftBecause, moved, failed, shared: !!shared?.profile, nearlySpent });
          const to = await aiLabel({ profile: profile.id, model: profile.model, effort: profile.effort });
          if (shared && !input.onEvent) await say(`${why}，改用 ${to}`);
          emit({ type: "status", text: `${why}，改用 ${profile.name ?? backendLabel(profile.id)}${profile.model ? ` · ${await modelLabel(profile.model, profile.id)}` : ""}（${ORDER_LABEL[orderBy]}）`, failover: { inScope: !await policyReason(scope, profile), from: await aiLabel({ profile: chain[0].id, model: chain[0].model, effort: chain[0].effort }), to, why, orderBy: ORDER_LABEL[orderBy], ...(orderReason ? { orderReason } : {}), ...(pinned ? { pinned: true } : {}), ...(own ? { chosen: true } : {}), ...(i >= belowFrom ? { belowFloor: belowWhy } : {}) } });
        }
        await reportAiUsage(profile, prep, req.selection, emitAttempt);
        // Whether this attempt did anything (a tool call of its own, or a write through omem's tools).
        const quietBefore = await quietSet(app, input.runId);
        const ai = { profile: prep.profile.id, model: prep.profile.model, effort: prep.profile.effort };
        const watch = async (e: AgentEvent) => {
          await send.event(e);
          if (e.type === "tool") acted = true;
          if (coding && e.type === "session") {
            attemptSession = e.sessionId;
            await coding.onSession({ sessionId: e.sessionId, ai });
          }
          emitAttempt(e);
        };
        let result: AgentResult, quietRestriction = false;
        try {
          const reuse = input.reuseSession && !codeReview && !input.shadow && !input.persistSession && !req.resumeSessionId && prep.profile.transport === "acp";
          result = await send.run(prep.profile, () => reuse
            ? backgroundTurn(app, prep, req, `${task}${prep.awareness}`, input.runId, (a) => dbLater(() => watch(a)))
            : runBackend(app, prep.profile, req, (a) => dbLater(() => watch(a))));
          if (reuse) await credentialSucceeded(app, prep.profile);
        } catch (e) {
          if (!await quietAfterAll(app, input.runId, quietBefore, e)) throw e;
          if (e instanceof ModelRestrictedError) { restriction.note(e); quietRestriction = true; }
          emit({ type: "status", text: `这一轮已经用 stay_quiet 结束，后端收尾时出错（${(e as Error).message.slice(0, 120)}），按已完成处理` });
          await credentialSucceeded(app, prep.profile);
          result = { text: "", stopReason: "end_turn", agent: prep.profile.name ?? prep.profile.id };
        }
        await revokeToolToken(prep.token);
        if (result.model) {
          ai.model = result.model;
          if (!input.shadow && !input.aside) await recordRunAI(app, input.runId, { ...prep.profile, model: result.model }, runKind !== "code" || !(input.reviewCheck || input.reviewLead));
        }
        await clearDown(app, prep.profile, result.model ?? prep.profile.model);
        await restriction.finish(quietRestriction ? undefined : { id: prep.profile.id, model: result.model ?? prep.profile.model });
        return { ...result, profileId: prep.profile.id, ai };
      } catch (e) {
        await revokeToolToken(prep.token);
        if (memberSpend(prep.profile)) throw e;
        const passed = await passOn(app, chain, i, e, input.userId, emit);
        if (passed) { ({ carry, leftBecause } = passed); lastError = e; failed = true; continue; }
        if (e instanceof ModelRestrictedError) {
          restriction.note(e);
          if (!e.canRetry || acted || await writes() > writesBefore || input.signal?.aborted) throw e;
          for (let j = chain.length - 1; j > i; j--) if (restriction.blocks(chain[j])) chain.splice(j, 1);
          if (i === chain.length - 1) throw e;
        }
        if (await stoppedMeanwhile(e, input.signal)) throw e;
        const spent = await noteQuota(app, prep.profile, e, emit);
        // A backend that failed before doing anything (it could not start, prepare its environment, log
        // in) is left for the next one too: nothing was done, so nothing is done twice.
        const busy = e instanceof ModelRestrictedError || isRetryableAgentError(e);
        // The backend broke down (crash, dropped connection, silence, a cut stream): another one takes over even midway, told what this attempt already wrote.
        const down = !busy && isBackendDown(e);
        const resumeLost = !!requestedSession && !attemptSession && e instanceof Error && /(?:session|thread|会话).*(?:not found|does not exist|no rollout|missing|不存在|找不到)|no (?:session|thread|rollout)/i.test(e.message);
        const uncertain = remoteCompletionUnknown(e);
        skipFailedBackend(chain, i, prep.profile, e);
        skipFailedBackend(spare, -1, prep.profile, e);
        const unboxed = !uncertain && !retry && !acted && await writes() === writesBefore && !input.signal?.aborted && sandboxAgain(e);
        if (!uncertain && !retry && !input.signal?.aborted && (unboxed || !(e instanceof SandboxStartError) && coding && (down || resumeLost))) {
          retrySame = { index: i, sessionId: resumeLost ? undefined : attemptSession ?? requestedSession };
          emit({ type: "status", text: unboxed || (resumeLost ? "原编码会话已不在，先在同一后端带上已有进展开新会话" : "编码后端中途出错，先在同一后端重试一次，能恢复就沿用原会话") });
          i--;
          continue;
        }
        // Set it (or its model) aside for a while, so the next runs go elsewhere first.
        await noteBreakdown(app, prep.profile, e, emit);
        const untouched = !acted && await writes() === writesBefore;
        if ((spent || e instanceof MemberOwnerQuotaChanged) && member && selectedMemberAccount(prep.profile)?.holder === OWNER && selectedMemberAccount(prep.profile)?.use !== "shared" && untouched && !writesBefore && !input.signal?.aborted) {
          slot.release();
          const retry = await resolveRunProfile(app, { actor: aiActor, userId: input.userId, profileId: profile.id, model: profile.model, effort: profile.effort });
          const next = await selectMemberRunAccount(app, retry, memberOptions);
          chain.splice(i + 1, 0, next);
          leftBecause = { busy: true, untouched: true, why: "本人额度紧张", first: i === 0 };
          failed = true;
          continue;
        }
        // The AI named for the run moves on only when it cannot take it (busy or broke down).
        const movable = e instanceof SandboxStartError || (pinned && i === 0 ? busy || down || resumeLost : busy || untouched || down);
        if (e instanceof ResumeRunAt || (e as Error).message === "CANCELLED" || input.signal?.aborted || !movable) throw e;
        if (spent) quotaLeft = true;
        // Nothing of the coder's tier is left and a spent quota or a full queue is why: the models kept aside take over, when the owner's setting says so.
        if (i === chain.length - 1 && (quotaLeft || busy)) await takeSpare(quotaLeft ? "quota" : "busy");
        if (i === chain.length - 1) {
          if (!supervising && scope?.strict && untouched && (busy || down)) await waitForPolicy(app, scope, input.runId, { candidates: chain });
          if (recovery) throw new recovery.CodingStopped(`${belowFrom < Infinity ? "没有可用的后端可换（其余可用的模型也试过了），已停止" : "没有可用且确认不低于原编码档位的后端，已停止，不降档"}：${(e as Error).message}`, e, quotaLeft ? await quotaBackAt() ?? new Date(Date.now() + 3_600_000).toISOString() : undefined);
          throw e;
        }
        if (uncertain || !untouched && !coding) carry = await (await import("./retry.ts")).partialAttemptNote(app, input.runId, writesBefore, e, await aiLabel({ profile: prep.profile.id, model: prep.profile.model }));
        leftBecause = { busy, untouched, why: (e as Error).message.slice(0, 120), first: i === 0 };
        if (!(e instanceof ModelRestrictedError)) await reorder(i + 1, (e as Error).message);
        lastError = e;
        failed = true;
      } finally {
        slot.release();
        await send.record();
      }
    }
    throw lastError ?? new Error("没有可用的 Agent");
  } finally {
    await restriction.finish();
    // The kept session was disposable: once continued (or not used), it is cleaned up as before.
    if (restarted?.sessionId && (restarted.ready ?? 0) >= 0) await run(app.db, "update session_cleanup set ready = 1, retry_at = ? where session_id = ? and transport = 'acp' and ready = -1", now(), restarted.sessionId);
    await finishInbox();
  }
}
