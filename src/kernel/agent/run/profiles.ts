import { seqFilter, seqFind } from "../../../core/seq.ts";
import { withModelDefault } from "../credentials/member-models.ts";
import { memberSpend } from "../backends/member-spend.ts";
import { policyScope, roleGroupProfiles, scopedProfiles, type PolicyScope } from "../prompt/ai-policy.ts";
import { modelDisplayName } from "../ai/ai-keys.ts";
import { audit, delegationInSandbox } from "../../identity/permissions.ts";
import { mayUseCredential, selectedCredential } from "../credentials/credentials.ts";
import type { App } from "../../../core/app.ts";
import { allProfiles, type AgentProfile, type RoleName } from "../../../core/config.ts";
import { relatedSpaces } from "../../../core/spaces.ts";
import { all, one, run, withinTx, dbBegun, dbTurn } from "../../../core/db.ts";
import { HttpError, json, truncate } from "../../../core/util.ts";
import { resolveRoleProfile } from "../backends/models.ts";
import { backendAvailable } from "../backends/availability.ts";
import { NetworkUnavailableError } from "../egress/network-policy.ts";
import { choosableProfiles, sourceOf, excluded, isModelQuotaMessage, isQuotaMessage, markOutOfQuota, noteFailure, outOfQuotaUntil, pagesAtOnce } from "../backends/capacity.ts";
import { taskOrigin, type TaskOrigin } from "../ai/categories.ts";
import { candidateProfiles } from "../backends/choose-ai.ts";
import { quotaPressure } from "../accounts/quota.ts";
import { PluginBackendUnavailable, referencedPluginProfiles } from "../backends/catalog.ts";
import { isAgentRunError, type AgentEvent } from "../types.ts";
import { OWNER, scopeFor, userName } from "../../../core/users.ts";
import type { AgentSpec } from "../prompt/specs.ts";
import { ROLE_TOOLS } from "../../../agents/tool-help.ts";
import { accountPolicy, isAiMember, memberAccountPlan, MemberOwnerQuotaChanged, remindOwnAiLogin, selectedMemberAccount, unisolatedReason, withAccount } from "../accounts/accounts.ts";
import { isLent } from "../accounts/member.ts";
import { memberOrderCandidates, memberRunOrder, unavailableReason } from "../accounts/member-run-ai.ts";
import { payerOf } from "../accounts/run-account.ts";
import { ownerMayTakeSpaceWork, spaceWorkPayer } from "../accounts/space-payer.ts";
import { addRunEvent } from "./runs.ts";
export { recordRunAI } from "../accounts/run-account.ts";
import { SandboxStartError } from "../host/spawn.ts";
import { accountOf } from "../sandbox/sandbox.ts";
import type { RoleRunInput } from "./runner.ts";

export async function profileFor(app: App, role: RoleName | string, userId: string): Promise<AgentProfile> {
  const profiles = allProfiles(app.config);
  const wanted = app.config.agents.roles[role] ?? app.config.agents.default;
  if (wanted) {
    const p = profiles.find((x) => x.id === wanted);
    if (!p) throw new HttpError(400, `配置的 Agent ${wanted} 不存在`);
    return p;
  }
  const p = await seqFind(profiles, (p) => backendAvailable(p, app.home, app, userId));
  if (!p) throw new HttpError(503, "没有可用的 Agent。请安装任一支持 ACP 的 Agent（codex-acp、claude-agent-acp、gemini、copilot、qwen、opencode、cursor-agent…），运行 omem agents --all 查看安装方式。");
  return p;
}

/** Who is acting: a built-in role, or an agent spec the assistant (or the owner) created. */
export type Actor = { role: RoleName } | { spec: AgentSpec };

/** Resolve defaults and one-run overrides without creating a tool token or session. */
export async function resolveRunProfile(app: App, input: { actor: Actor; profileId?: string; model?: string; effort?: string; userId: string }): Promise<AgentProfile> {
  const spec = "spec" in input.actor ? input.actor.spec : null;
  const roleName = spec ? "assistant" : (input.actor as { role: RoleName }).role;
  const role = !spec;
  // A role on an AI group (`agents.roleGroups`): the group's first usable item, its model and level as the group says.
  const grouped = role && !input.profileId ? (await roleGroupProfiles(app, roleName, input.userId))[0] : undefined;
  if (grouped) {
    const profile: AgentProfile = { ...grouped, model: input.model ?? grouped.model, effort: input.effort ?? grouped.effort };
    if (input.model && input.model !== grouped.model && input.effort === undefined) profile.effort = undefined;
    return withModelDefault(app, input.userId, profile);
  }
  const baseProfile = input.profileId
    ? allProfiles(app.config).find((p) => p.id === input.profileId)
    : spec?.agent
      ? allProfiles(app.config).find((p) => p.id === spec.agent) ?? referencedPluginProfiles(new Set([spec.agent]))[0]
      : await profileFor(app, roleName, input.userId);
  if (!baseProfile) throw new HttpError(400, `Agent ${input.profileId ?? spec?.agent} 不存在`);
  // Role -> per-profile model/effort overrides apply first; a per-thread override (the
  // /model command or the Feishu model card) wins. Agent specs still set their own model.
  const roleProfile = role ? resolveRoleProfile(app, baseProfile, roleName) : baseProfile;
  // A different backend must not inherit a model belonging to the spec's backend.
  const specBackend = spec ? (spec.agent || (await profileFor(app, "assistant", input.userId)).id) : undefined;
  const defaults = spec && (!input.profileId || input.profileId === specBackend)
    ? { ...roleProfile, model: spec.model ?? roleProfile.model, effort: spec.effort ?? (spec.model && spec.model !== roleProfile.model ? undefined : roleProfile.effort) }
    : roleProfile;
  const profile: AgentProfile = { ...defaults, model: input.model ?? defaults.model, effort: input.effort ?? defaults.effort };
  // Changing only the model does not carry a model-specific default effort across models.
  if (input.model && input.model !== defaults.model && input.effort === undefined) profile.effort = undefined;
  return withModelDefault(app, input.userId, profile);
}

/**
 * Resolve backend, working directory, tool token and the standing context for
 * a role or agent spec. The caller owns the token (revoke it when done).
 */
/**
 * What a run runs on (backend, model, effort, whose account: run-account.ts), shown with the run. The first preparation is its
 * main actor (a coder before its reviewers); falling back to another backend replaces it.
 */
/**
 * The spaces an owner's run may read, as prepareRun works them out (its space or the spec's, narrowed by
 * `readScope`, with related spaces and `alsoRead`); null: every space.
 */
export async function readableSpaces(app: App, input: Pick<RoleRunInput, "spaceId" | "spaces" | "role" | "readScope" | "alsoRead"> & { spec?: AgentSpec }): Promise<string[] | null> {
  const spaces = input.spaces !== undefined ? input.spaces : input.spec ? (input.spec.spaces.includes("*") ? null : [...new Set([input.spaceId, ...input.spec.spaces])]) : input.role === "assistant" ? null : [input.spaceId];
  const scoped = (await scopeFor(app, OWNER, spaces))?.filter(id => !input.readScope || input.readScope.includes(id)) ?? (input.readScope ?? null);
  if (!scoped) return null;
  const allowed = await scopeFor(app, OWNER, input.readScope ?? null);
  const open = (id: string) => !allowed || allowed.includes(id);
  return [...new Set([...scoped, ...(await relatedSpaces(app, input.spaceId)).map(r => r.space).filter(open), ...(input.alsoRead ?? []).filter(open)])];
}

export async function accountProfile(app: App, input: Parameters<typeof resolveRunProfile>[1]) {
  const resolved = await resolveRunProfile(app, input);
  return withAccount(app, input.userId, resolved, async () => (await failoverProfiles(app, input.actor, resolved, undefined, input.userId)).slice(1));
}

/** Keep the run's principal separate from the member whose space pays for this step. */
export async function planSpaceWork(app: App, input: RoleRunInput & { userId: string; spec?: AgentSpec }, kind: string, namedBeforeChoice: boolean) {
  const current = async () => spaceWorkPayer(app, { kind, userId: input.userId, spaceId: input.spaceId }, await readableSpaces(app, input));
  const payer = await current();
  if (!payer) return null;
  const role = input.spec ? undefined : input.profileRole ?? input.role;
  const named = namedBeforeChoice || !!(role && (app.config.agents.roleGroups[role] || app.config.agents.roles[role] || app.config.agents.roleModels[role]));
  return { payer, current, named, requester: input.userId };
}

/** Called for the selected attempt, including a conversation reusing a live process. */
export async function recordIsolation(app: App, runId: string | null, userId: string, profile: AgentProfile, work?: Awaited<ReturnType<typeof planSpaceWork>>) {
  const choice = selectedMemberAccount(profile);
  if (work) {
    // Capacity waits may outlive a space reassignment, a grant, or the member's login.
    const member = await work.current();
    if (!choice || work.requester !== userId || !member || member.userId !== work.payer.userId) throw new Error("空间归属或成员权限已变化，请重新选择账号");
    if (choice.use === "own") {
      if (choice.holder !== member.userId || (await memberAccountPlan(app, member.userId, profile, true, false, "own")).kind !== "ready")
        throw new Error("空间成员的 AI 登录已变化，请重新选择账号");
    } else if (choice.use !== "owner" || choice.holder !== userId || !await ownerMayTakeSpaceWork(app, profile, work.named)) {
      throw new MemberOwnerQuotaChanged("这次空间任务不能再使用本人的 AI 账号");
    }
  } else if (choice) {
    if (!await isAiMember(app, userId)) throw new Error("成员已停用");
    if (choice.holder === OWNER && choice.use !== "shared" && (await outOfQuotaUntil(app, profile) || (await quotaPressure(app, profile)).plan || choice.use === "owner" && (await memberAccountPlan(app, userId, profile)).kind !== "ready"))
      throw new MemberOwnerQuotaChanged("本人额度刚变紧张，需要改用成员的 AI 账号");
  }
  if (choice) {
    if (runId) await addRunEvent(app, runId, "status", { text: choice.reason, account: { ...choice, profile: profile.id } });
  }
  const use = selectedCredential(profile);
  if (use) {
    // For background space work the selected login must be the payer's own.
    // A grant to borrow somebody else's credential cannot substitute for it.
    const matches = work ? use.requester === choice?.holder && use.holder === choice.holder
      : use.requester === userId && (use.holder === userId || isLent(app, profile) || accountPolicy(app, use.backend) === "owner");
    if (!matches || !await mayUseCredential(app, use))
      throw new Error("凭据或出借设置已变化，请重新选择账号");
    if (use.holder !== userId) {
      const detail = { ...use, runId, reason: choice?.reason ?? "发起人没有自己的后端登录" };
      await audit(app, userId, "credentials.borrow", use.kind, detail);
      if (runId) await addRunEvent(app, runId, "status", { ...detail, text: `借用 ${use.holder} 的 ${use.kind}：${detail.reason}` });
    }
  }
  // Said only when this run would have gone through the proxy here: a member's run, with egress isolation asked for.
  const egress = app.config.security.egress.mode;
  if (profile.peer && runId && userId !== OWNER && egress !== "off" && (egress === "all-sandboxed" || app.config.agents.accountIsolation === "require"))
    await addRunEvent(app, runId, "status", { text: "代跑的运行不经这台的出网代理" });
  const reason = await unisolatedReason(app, userId, profile);
  if (!reason) return;
  if (app.config.agents.accountIsolation === "require") throw new Error(`这台机器不能隔离成员的运行：${reason}`);
  if (runId) { void dbTurn(() => remindOwnAiLogin(app, userId, profile, runId)).catch(e => console.warn(`[omem] 提醒成员登录自己的 AI 账号失败：${(e as Error).message}`)); await dbBegun(); }
  if (runId) await addRunEvent(app, runId, "status", { text: app.config.agents.ownSandbox.mode === "off" && !await delegationInSandbox(app, runId) ? `这次运行没有隔离：${reason}` : `这次运行没有成员账号隔离：${reason}`, profile: profile.id });
}

/**
 * A member's run that may only go on inside a sandbox (omem's own, or their account's) stops here, before its backend
 * starts, when this backend would run outside one; the run then moves on to one that can, if it has any. Asked for by
 * the caller (`requireSandbox`), or because the delegation it belongs to stays in the sandbox (delegationInSandbox).
 */
export async function requireIsolation(app: App, input: Pick<RoleRunInput, "requireSandbox" | "runId"> & { userId: string }, profile: AgentProfile, boxed: boolean) {
  if (boxed || accountOf(profile) || !(input.requireSandbox && input.userId !== OWNER || await delegationInSandbox(app, input.runId))) return;
  throw new HttpError(403, `${await userName(app, input.userId)}的这次运行没进沙箱（${await unisolatedReason(app, input.userId, profile) ?? "这台机器或这个后端不能隔离成员的运行"}），不能在工作区里改文件`);
}

/**
 * The role's other backends the owner configured a model for (roleModels), for when its default
 * model is full. CLI fallbacks of an installed ACP agent are left out (same account).
 */
async function roleAlternatives(app: App, role: RoleName, base: AgentProfile, userId: string): Promise<AgentProfile[]> {
  const own = app.config.agents.roleModels[role] ?? {};
  return (await choosableProfiles(app, userId)).filter((p) => p.id !== base.id && own[p.id]).map((p) => resolveRoleProfile(app, p, role));
}
export function distinctProfiles(list: AgentProfile[]) {
  return list.filter((p, i) => list.findIndex((q) => q.id === p.id && q.model === p.model && q.effort === p.effort) === i);
}

/**
 * The backend itself broke down (its process died, the connection dropped, it went silent past the
 * idle watchdog, the command is missing): another backend should take over, and this one is set
 * aside for a while (capacity.ts markDown).
 */
export function isBackendDown(e: unknown): boolean {
  return e instanceof NetworkUnavailableError || e instanceof PluginBackendUnavailable || breakdownKind(e) !== null;
}

/** The remote turn may still be running. Never resume or resubmit it on the same backend. */
export function remoteCompletionUnknown(e: unknown): boolean {
  return e instanceof Error && /Local wait timed out \(opened\)\. Remote task completion is not confirmed\./i.test(e.message);
}

/**
 * The provider's side broke off the model's answer (the stream was cut, came back empty, was reset)
 * or failed a step of its own on the way (TraeX could not upload an image a tool read, and says to
 * retry): the backend process is fine and another try, or another backend, usually works.
 */
export function isTransientUpstream(e: unknown): boolean {
  return e instanceof Error && /stream disconnected|image upload failed|failed to resolve image resource|Client network socket disconnected before secure TLS connection was established|empty (llm )?(response|stream)|llm response empty|RST_STREAM|stream (was )?(terminated|closed|reset)|upstream (error|connect|request timeout|timed out)|bad gateway|service unavailable|gateway time-?out|\b50[234] (bad gateway|service|gateway)|ECONNREFUSED|ETIMEDOUT|unexpected EOF/i.test(e.message);
}

/** Switching models cannot fix this profile's sandbox. A remote task of unknown status rules out the whole source. */
export function skipFailedBackend(chain: AgentProfile[], step: number, used: AgentProfile, error: unknown) {
  const sandbox = error instanceof SandboxStartError;
  if (!sandbox && !remoteCompletionUnknown(error)) return;
  for (let j = chain.length - 1; j > step; j--)
    if (sandbox ? chain[j].id === used.id : sourceOf(chain[j]) === sourceOf(used)) chain.splice(j, 1);
}

/** How a backend broke down: its process or connection (`crash`), or the upstream model stream (`transient`); null when it did not. */
export function breakdownKind(e: unknown): "crash" | "transient" | null {
  if (!(e instanceof Error)) return null;
  if (isAgentRunError(e) && e.kind === "idle") return "crash";
  if (remoteCompletionUnknown(e) || isTransientUpstream(e)) return "transient";
  return /进程退出|进程已结束|connection closed|EPIPE|ECONNRESET|socket hang up|没有任何活动|长时间没有活动|退出码|找不到命令|spawn .*ENOENT/i.test(e.message) ? "crash" : null;
}

/**
 * Set a backend (or its model) aside after a failure that says it is not usable now — a crash, a
 * queue past the owner's limit, upstream errors in a row (capacity.ts noteFailure) — so the runs
 * after this one go elsewhere first instead of each meeting the same failure.
 */
export async function noteBreakdown(app: App, p: AgentProfile, e: unknown, emit: (e: AgentEvent) => void) {
  const kind = breakdownKind(e) ?? (isAgentRunError(e) && e.kind === "queue" ? "queue" : null);
  if (!kind) return;
  // Silent inside one tool call (acp.ts `inTool`): that command, or an approval the agent waits on by
  // itself, not the backend; another backend takes the run, but the others keep this one.
  if (isAgentRunError(e) && e.kind === "idle" && (e as { inTool?: string }).inTool) {
    emit({ type: "status", text: "这次是卡在一个工具调用上，不算后端故障，其他运行照常用它" });
    return;
  }
  const failedProfile = kind === "queue" && isAgentRunError(e) && e.model ? { ...p, model: e.model } : p;
  const said = await noteFailure(app, failedProfile, kind, (e as Error).message);
  if (said) emit({ type: "status", text: said });
}

/** Whether the run said it has nothing more to say (stay_quiet): set in its output by the tool. */
export async function quietSet(app: App, runId: string | null) {
  return !!runId && !!(await one<{ q: string | null }>(app.db, "select json_extract(output, '$.stayQuiet') q from runs where id = ?", runId))?.q;
}

/**
 * The attempt ended its work with stay_quiet (nothing to post) and the backend failed only while
 * closing the turn — some providers answer an empty final message with an error ("empty stream")
 * after waiting minutes. Nothing is lost: the run is done, not failed, and no other backend redoes it.
 */
export async function quietAfterAll(app: App, runId: string | null, quietBefore: boolean, e: unknown) {
  return !quietBefore && e instanceof Error && e.message !== "CANCELLED" && await quietSet(app, runId);
}

/**
 * Where a run may go when the AI it started on cannot finish: the run's own AI when another was
 * chosen for it, the role's other configured backends, the fallbacks, then the owner's routing
 * candidates. Duplicates and options left out (limit 0, quota spent) are dropped.
 */
/** The caller can distinguish turns with the same kind (for example, an unattended turn of a 关注). */
export function actorScope(app: App, actor: Actor, kind?: string, origin?: TaskOrigin) {
  if ("spec" in actor) return policyScope(app, kind ?? "agent", undefined, actor.spec, origin);
  return policyScope(app, kind, actor.role, undefined, origin);
}

export function runScope(app: App, actor: Actor, kind: string | undefined, input: Record<string, unknown>) {
  return actorScope(app, actor, kind, taskOrigin(kind, input));
}

export async function failoverProfiles(app: App, actor: Actor, first: AgentProfile, own: AgentProfile | undefined, userId: string, scope: PolicyScope | null = actorScope(app, actor) ?? null): Promise<AgentProfile[]> {
  if (memberSpend(first)) return [first];
  const role = "spec" in actor ? "assistant" : (actor as { role: RoleName }).role;
  const list = [first, ...(own ? [own] : []), ...("spec" in actor ? [] : await roleGroupProfiles(app, role, userId)), ...await roleAlternatives(app, role, first, userId), ...(await fallbackProfiles(app, actor, first.id, undefined, userId, null)).slice(1), ...(await candidateProfiles(app, undefined, userId)).map(({ when: _, ...p }) => p as AgentProfile)];
  return scopedProfiles(app, scope ?? undefined, await seqFilter(distinctProfiles(list), async (p, i) => i === 0 || userId !== OWNER || !await excluded(app, p)), false, userId);
}

/**
 * Whose quota a background run of this role, working for this account, would start on now (and how many pages that AI writes at a time), or why no AI can take it.
 * Judged on the AIs the run itself would take: a member's by the owner's order for members, else those the rule
 * for this kind of work names, or without such a rule the role's own (not its fallbacks). So a role bound to one
 * backend is not held up by it while the rule sends its runs to another.
 */
export async function startingAccount(app: App, role: RoleName, userId: string): Promise<{ payer: string; pages: number } | { problem: string }> {
  const actor = { role }, scope = actorScope(app, actor);
  const starts = async (p: AgentProfile) => ({ payer: await payerOf(app, p, userId) ?? userId, pages: pagesAtOnce(app, p) });
  const [first] = await isAiMember(app, userId) ? await memberOrderCandidates(app, userId, await memberRunOrder(app, scope)) : [];
  if (first) return starts(first);
  const list = await failoverProfiles(app, actor, await resolveRunProfile(app, { actor, userId }), undefined, userId, scope ?? null);
  let problem = "";
  for (const p of scope?.use.length ? list : list.slice(0, 1)) {
    const plan = await memberAccountPlan(app, userId, p);
    const why = plan.kind === "ready" ? await unavailableReason(app, plan.profile) : plan.reason;
    if (plan.kind === "ready" && !why) return starts(plan.profile);
    problem ||= why ?? "";
  }
  return { problem: problem || "规则里的 AI 现在都用不了" };
}

/** Whether a failure is worth retrying on a fallback backend/model. */
export function isRetryableAgentError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  if (isAgentRunError(e)) return e.kind === "queue" || e.kind === "unavailable" || e.kind === "rate-limit" || e.kind === "quota" || e.kind === "refused" || e.queued === true;
  return isQuotaMessage(e.message) || /rate.?limit|too many requests|429|capacity|overloaded|busy|try again later|resource.*(exhaust|unavailable)|排队/i.test(e.message);
}

/**
 * The account's usage quota is spent: leave its backends out until the reset time the provider
 * gave, so this run's fallback and later runs skip it instead of failing one by one.
 */
export async function noteQuota(app: App, profile: AgentProfile, e: unknown, emit: (e: AgentEvent) => void) {
  if (!(e instanceof Error) || !(isAgentRunError(e) ? e.kind === "quota" : isQuotaMessage(e.message))) return false;
  // A user's own account is set aside for that user's runs only (capacity.ts keeps it apart from the owner's).
  // An API key's relay says when (core/ai-relay.ts `relayFailure`), and that the whole key is spent.
  const known = (e as { resetAt?: Date }).resetAt;
  const until = known ? await markOutOfQuota(app, profile, e.message, new Date(), known, false) : await markOutOfQuota(app, profile, e.message);
  const one = !known && !!profile.model && isModelQuotaMessage(e.message, profile.model);
  emit({ type: "status", text: `${accountOf(profile) ? "你自己的 " : ""}${profile.name ?? profile.id}${accountOf(profile) ? " 账号" : ""}${one ? ` 的模型 ${await modelDisplayName(profile.model)}` : ""} 的额度用完了，${until.toLocaleString("zh-CN", { hour12: false, timeZone: app.config.timezone, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })} 前自动改用${one ? "其他模型和后端" : "其他后端"}` });
  return true;
}

/** Build the ordered profile list for one role run: primary then configured fallbacks. */
export async function fallbackProfiles(
  app: App,
  actor: Actor,
  baseId: string,
  thread: { model?: string | null; effort?: string | null } | undefined,
  userId: string,
  scope: PolicyScope | null = actorScope(app, actor) ?? null,
): Promise<AgentProfile[]> {
  const specs = allProfiles(app.config);
  const roleName = "spec" in actor ? null : (actor as { role: RoleName }).role;
  const make = (id: string, modelOverride?: string, effortOverride?: string): AgentProfile | null => {
    const p = specs.find((x) => x.id === id) ?? referencedPluginProfiles(new Set([id]))[0];
    if (!p) return null;
    // Role defaults first; explicit step overrides win over them.
    let out = roleName ? resolveRoleProfile(app, p, roleName) : p;
    out = { ...out, model: modelOverride ?? out.model, effort: effortOverride ?? out.effort };
    if (thread?.model !== undefined || thread?.effort !== undefined)
      out = { ...out, model: thread.model ?? out.model, effort: thread.effort ?? out.effort };
    return out;
  };
  const chain: AgentProfile[] = [];
  const primary = make(baseId);
  if (primary) chain.push(primary);
  for (const f of app.config.agents.fallback ?? []) {
    if (f.profile === baseId && f.model === undefined && f.effort === undefined) continue;
    const p = make(f.profile, f.model, f.effort);
    if (p && (userId !== OWNER || !await excluded(app, p)) && !chain.some((x) => x.id === p.id && x.model === p.model && x.effort === p.effort)) chain.push(p);
  }
  return scopedProfiles(app, scope ?? undefined, chain, false, userId);
}

/** Run a role-defined agent turn with omem tools attached. */
/**
 * A model swapped in for one run (generate_wiki's execution, switch_run_ai), kept as the run's
 * input.ai. Coding and review runs choose per role (coder / reviewer) instead.
 */
/**
 * The tools a run must end up holding: the hand-in tools among those selected for it. A run narrowed to
 * `investigationTools` or to a replay's tools has the others taken away on purpose, so they are not asked of it:
 * a role that declares a hand-in tool for its usual work (the Wiki writer's `settle_wiki_question`) would
 * otherwise fail every narrowed run with "缺少必需工具".
 */
export function handInTools(input: Pick<RoleRunInput, "reviewLead" | "reviewCheck" | "replay" | "investigationTools">, selected: readonly string[]): string[] {
  if (input.reviewLead) return ["rule_review"];
  if (input.reviewCheck) return ["submit_review"];
  return [...new Set(selected.filter(t => ROLE_TOOLS.includes(t)
    && (!input.replay || input.replay.tools.includes(t))
    && (!input.investigationTools || input.investigationTools.includes(t))))];
}

type Restarted = { at: string; writes: number; sessionId?: string; profileId?: string | null; cwd?: string; ready?: number };

/** The restart note of a run, once: later agent turns of the same run start as usual. */
export async function takeRestart(app: App, runId: string): Promise<Restarted | null> {
  return withinTx(app.db, async () => {
    const row = await one<{ r: string | null }>(app.db, "select json_extract(input, '$.restarted') r from runs where id = ? and json_extract(input, '$.restarted.used') is null", runId);
    if (!row?.r) return null;
    await run(app.db, "update runs set input = json_set(input, '$.restarted.used', json('true')) where id = ?", runId);
    return json<Restarted>(row.r, { at: "", writes: 0 });
  });
}

/** What the agent is told when it picks up a run a restart cut off: what it already wrote, by the run's own record. */
export async function restartNote(app: App, runId: string, r: Restarted) {
  const writes = (await all<{ data: string }>(app.db, "select data from run_events where run_id = ? and type = 'tool-write' order by seq limit ?", runId, r.writes)).map((row) => {
    const d = json<{ name?: string; args?: unknown }>(row.data, {});
    return `- ${d.name ?? "?"} ${truncate(JSON.stringify(d.args ?? {}), 300)}`;
  });
  return [
    "# omem 重启打断了这次任务，现在接着做",
    "",
    r.sessionId ? "如果你还记得之前的对话，就从断开的地方接着做；不记得就按下面的任务重新看一遍现状再做。" : "之前的对话没有保留，按下面的任务重新看一遍现状再做。",
    writes.length ? `\n重启前已经做过这些写入，不要重复（已发的消息不要再发，写过的文件接着用）：\n${writes.slice(-30).join("\n")}` : "\n重启前还没有做过写入，可能已经读过一些材料。",
  ].join("\n");
}
