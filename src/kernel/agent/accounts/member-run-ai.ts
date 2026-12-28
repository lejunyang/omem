import { dbBegun, dbTurn, dbAfter } from "../../../core/db.ts";
import { seqFilter, seqFind, seqFlatMap } from "../../../core/seq.ts";
import { memberSpend } from "../backends/member-spend.ts";
import type { App } from "../../../core/app.ts";
import { MEMBER_ACCOUNT_USES, allProfiles, type AgentProfile } from "../../../core/config.ts";
import { ACCOUNT_USE_LABEL } from "../../identity/member-assist.ts";
import { isLent, lentFor } from "./member.ts";
import { findThread, type ThreadMessage } from "../session/threads.ts";
import { backendAvailable } from "../backends/availability.ts";
import { MY_AI_ACCOUNTS, accountEntryFor, accountPolicy, claimAiLoginReminder, loginReminderOn, isAiMember, loggedIn, memberAccountChoice, memberAccountPlan, memberAccountUseOf, selectedMemberAccount, startLogin, type AccountEntry, type AccountLoginReply, type AccountPlan, type MemberAccountUse } from "./accounts.ts";
import { aiLoginWait, backendLoginReady, waitForBackendLogin } from "../credentials/credential-wait.ts";
import { ResumeAfterAiLogin, addRunEvent, setRunOutput, someoneWaitsOn } from "../run/runs.ts";
import { canStartLogin, renewOrLogin } from "../credentials/credentials.ts";
import { credentialKindsForBackend } from "../credentials/credential-registry.ts";
import { loginMethodsFor } from "./agent-logins.ts";
import { aiLoginChannel, type AiLoginWhere } from "./channel-points.ts";
import { disabledReason, downReason, excluded, excludedReason, hasRoom, limitOf, sourceOf } from "../backends/capacity.ts";
import { notify } from "../../asks/notify.ts";
import { homeOf } from "../host/home.ts";
import { groupItems, noMemberAI, policyReason, profilesFor, usedProfiles, type PolicyScope } from "../prompt/ai-policy.ts";
import { resolveRoleProfile } from "../backends/models.ts";
import { keyOf } from "../ai/ai-keys.ts";
import { quotaAvoid } from "./quota.ts";
import { aiLine, backendLabel } from "../ai/model-names.ts";
import { MemberLoginError } from "../types.ts";

type MemberRunOrder = { profile: AgentProfile; use: MemberAccountUse }[];

/**
 * Keep the configured order; availability is checked after resolving whose account it uses. Where the rule for this
 * class lends the owner's logins (`lend`), its AIs on those come first, in the rule's order. Doubao is never lent.
 */
export async function memberRunOrder(app: App, scope?: PolicyScope, accepts: (p: AgentProfile) => boolean | Promise<boolean> = () => true): Promise<MemberRunOrder> {
  const profiles = allProfiles(app.config);
  const lent: MemberRunOrder = !scope?.lend ? [] : usedProfiles(app, scope.use).filter(p => p.transport !== "doubao")
    .map(p => ({ profile: { ...p, [lentFor]: scope.classId }, use: accountEntryFor(app, p) ? "owner" : "shared" }));
  const listed: MemberRunOrder = app.config.agents.members.order.flatMap(item => {
    const base = profiles.find(p => p.id === item.profile);
    return base ? [{ use: item.use, profile: { ...base, model: item.model ?? base.model,
      effort: item.effort ?? (!item.model || item.model === base.model ? base.effort : undefined) } }] : [];
  });
  if (scope?.memberOwn) listed.sort((a, b) => Number(b.use === "own") - Number(a.use === "own"));
  return seqFilter([...lent, ...listed], async ({ profile, use }) => !await policyReason(scope, profile, use) && await accepts(profile));
}

export async function unavailableReason(app: App, p: AgentProfile) {
  return await excludedReason(app, p) ?? (!await hasRoom(app, p) ? "并发已满" : await downReason(app, p) ? "近期出错或排队，暂时避开" : null) ?? await quotaAvoid(app, p);
}

/** Every slot is taken and nothing else is wrong with it: with nothing better the run waits for one, and says so there (capacity.ts acquire). */
const onlyBusy = async (app: App, p: AgentProfile) => !await excludedReason(app, p) && !await hasRoom(app, p) && !await downReason(app, p) && !await quotaAvoid(app, p);

/** What the rule for this class leaves out is no last resort either; without "only these" its list is a preference, its exclusions stand. */
const barred = async (scope: PolicyScope | undefined, p: AgentProfile, use?: MemberAccountUse) => !!scope && !!await policyReason(scope.strict ? scope : { ...scope, use: [] }, p, use);

async function available(app: App, p: AgentProfile, userId: string) {
  return await backendAvailable(p, app.home, app, userId) && !await unavailableReason(app, p);
}

/**
 * Whose AI a member's routine run may use, in order (`accountUses` on the run, items/member-routine.ts).
 * Runs queued before it carried `ownAccountOnly: true`, which is `["own"]`. Null: not such a run.
 */
export function routineUses(input: { accountUses?: unknown; ownAccountOnly?: unknown } | null | undefined): MemberAccountUse[] | null {
  const raw = input?.accountUses;
  if (Array.isArray(raw)) {
    const uses = [...new Set(raw.filter((u): u is MemberAccountUse => (MEMBER_ACCOUNT_USES as readonly unknown[]).includes(u)))];
    return uses.length ? uses : ["own"];
  }
  return input?.ownAccountOnly === true ? ["own"] : null;
}

/** Which backends can stand for this source at all: per-person login for own / owner, none for shared; Doubao is the member's own authorization. */
function ofUse(app: App, p: AgentProfile, use: MemberAccountUse) {
  if (p.transport === "doubao") return use === "own";
  return !!accountEntryFor(app, p) === (use !== "shared");
}

/**
 * The first of `list` the member's run can use through this source: ready, and (`busyOk` aside) with room
 * now; or the first reason one could not.
 */
async function firstOfUse(app: App, userId: string, use: MemberAccountUse, list: AgentProfile[], busyOk = false): Promise<{ profile: AgentProfile; reason?: string } | { reason: string }> {
  let why = "";
  for (const p of list) {
    if (!ofUse(app, p, use) || !await backendAvailable(p, app.home, app, userId)) continue;
    const plan = await memberAccountPlan(app, userId, p, false, false, use);
    if (plan.kind !== "ready") { why ||= plan.reason; continue; }
    if (busyOk ? await excluded(app, plan.profile) : !await available(app, plan.profile, userId)) { why ||= `${p.name ?? p.id} 现在没有可用的额度或空位`; continue; }
    return { profile: plan.profile, reason: plan.reason };
  }
  return { reason: why || (use === "shared" ? "没有不按人登录的后端可用" : "没有能用的后端") };
}

/**
 * Whether a source can take a member's routine run now, as the heartbeat checks before queuing one: the
 * owner's member AI order for this source, then every configured backend. Busy backends count (the run waits for them).
 */
export async function routineUseProblem(app: App, userId: string, use: MemberAccountUse): Promise<string | null> {
  const list = [...(await memberRunOrder(app)).filter(i => i.use === use).map(i => i.profile), ...allProfiles(app.config)];
  const r = await firstOfUse(app, userId, use, list, true);
  return "profile" in r ? null : r.reason;
}

/** A profile planned for a routine run: the first of its sources (in order) that can take it. */
export async function routinePlan<P extends AgentProfile>(app: App, userId: string, p: P, uses: MemberAccountUse[]): Promise<AccountPlan<P>> {
  const why: string[] = [];
  for (const use of uses) {
    if (!ofUse(app, p, use)) continue;
    const plan = await memberAccountPlan(app, userId, p, false, false, use);
    if (plan.kind === "ready") return plan;
    why.push(`${ACCOUNT_USE_LABEL[use]}：${plan.reason}`);
  }
  return { kind: "blocked", reason: why.join("；") || `例行推进不用这类后端（只用${uses.map(u => ACCOUNT_USE_LABEL[u]).join("、")}）` };
}

/** Keep the first pick and order the rest by the sources allowed for this routine run. */
export function orderRoutineAccounts(app: App, userId: string, uses: MemberAccountUse[], primary: AgentProfile, candidates: AgentProfile[], spare: AgentProfile[]) {
  const rank = (p: AgentProfile) => { const use = memberAccountUseOf(app, userId, p); return use ? uses.indexOf(use) : -1; };
  for (let k = candidates.length - 1; k >= 0; k--) if (rank(candidates[k]) < 0) candidates.splice(k, 1);
  const first = candidates[0] === primary ? candidates.splice(0, 1) : [];
  candidates.sort((a, b) => rank(a) - rank(b));
  candidates.unshift(...first);
  if (!candidates.length) throw new Error(`这是成员的例行推进，只用本人给的账号来源（${uses.map(u => ACCOUNT_USE_LABEL[u]).join(" → ")}）：都用不了`);
  return spare.filter(p => rank(p) >= 0);
}

export async function memberOrderCandidates(app: App, userId: string, order: MemberRunOrder) {
  return seqFlatMap(order, async item => {
    const plan = await memberAccountPlan(app, userId, item.profile, false, false, item.use);
    return plan.kind === "ready" && (await available(app, plan.profile, userId) || await waitsFor(app, plan.profile, userId)) ? [plan.profile] : [];
  });
}
/** A login of the owner's that was lent for this and only has every slot taken: the run waits for one, not spending the member's own. */
const waitsFor = async (app: App, p: AgentProfile, userId: string) => isLent(app, p) && await backendAvailable(p, app.home, app, userId) && await onlyBusy(app, p);

/**
 * A note where the login card would go; false without a channel that reaches the member. With the channel's
 * module off there is none: no card and no note, the member is sent to the account page (askOnAccountPage, remind).
 */
async function sendAiLoginStatus(app: App, where: AiLoginWhere, text: string) {
  const channel = aiLoginChannel();
  return channel ? channel.status(app, where, text) : false;
}
async function sendAiLoginCard(app: App, where: AiLoginWhere, name: string, text: string, reply: AccountLoginReply, meanwhile = false) {
  const channel = aiLoginChannel();
  if (!channel) throw new Error("没有能把授权卡片发给成员的渠道");
  await channel.card(app, where, name, text, reply, meanwhile);
}

async function beginBackendLogin(app: App, userId: string, entry: AccountEntry, where: AiLoginWhere) {
  const reachable = !!await aiLoginChannel()?.reachable(app, where);
  const credential = await seqFind(credentialKindsForBackend(entry.id), m => canStartLogin(app, userId, m));
  const plugin = loginMethodsFor(entry.id)[0];
  const native = entry.account.login;
  return {
    canSendCard: !!(reachable && (credential || plugin || (native && !native.input))),
    timeout: credential || plugin ? 660_000 : native?.timeoutMs ?? 600_000,
    start: () => credential ? renewOrLogin(app, userId, credential.kind, undefined, false)
      : startLogin(app, userId, entry.id, plugin?.key ?? "native", false),
  };
}

/** No run is registered as waiting: authorization only affects later turns. False: nothing was sent now. */
async function inviteMeanwhile(app: App, userId: string, entry: AccountEntry,
  where: AiLoginWhere, runId: string | null) {
  if (!loginReminderOn(app, entry.id) || !await someoneWaitsOn(app, runId) || !await claimAiLoginReminder(app, userId, entry.id)) return false;
  const remind = () => notify(app, { userId, title: "请登录 " + entry.name,
    body: "请在 " + MY_AI_ACCOUNTS + " 登录 " + entry.name + "。这次先尝试其他可用 AI，授权完成后下次就能用你自己的账号。",
    link: "#/account", ...(runId ? { runId } : {}) });
  const { canSendCard, start } = await beginBackendLogin(app, userId, entry, where);
  if (!canSendCard) { await remind(); return true; }
  // Starting a login may take up to a minute to return a link. The run continues during that time.
  void dbTurn(async () => {
    const reply = await start();
    if (!reply.done && !reply.renewing && !await loggedIn(app, userId, entry.id)) {
      await sendAiLoginCard(app, where, entry.name,
        "请用自己的账号授权。这次先尝试其他可用 AI，授权后下次就能用你自己的。", reply, true);
      // A missing receipt must not trigger a second reminder after a successful send.
      if (runId) await addRunEvent(app, runId, "status", { text: `已向成员发送 ${entry.name} 登录卡片` })
        .catch(() => console.warn(`[omem] 未能记录登录卡片发送结果（${runId}）`));
    }
  }).catch(() => dbAfter(async () => { await remind(); })); await dbBegun();
  return true;
}

// 未指定共享后端时，原先先找成员登录的任务继续找登录，其他任务仍按成员 AI 顺序选。
export const QUIET_MEMBER_KINDS = new Map<string, "own" | "order">([
  ["ingest", "own"], ["item-settle", "own"], ["item-deadline-check", "own"],
  ["archive", "order"], ["item-follow", "order"], ["memory-review", "order"],
  ["distill", "order"], ["distill-scout", "order"], ["file-scout", "order"], ["miss-scout", "order"],
]);

/** Only an explicit role choice can lead the member's order. Keep an unavailable group pick for the explanation. */
export async function backgroundShared(app: App, userId: string, role: string, scope: PolicyScope | undefined,
  supports: (p: AgentProfile) => boolean | Promise<boolean>): Promise<{ id: string; login?: AgentProfile; profile?: AgentProfile; why?: string } | undefined> {
  const a = app.config.agents;
  const group = a.roleGroups[role];
  const models = Object.entries(a.roleModels[role] ?? {}).filter(([, m]) => m.model || m.effort).map(([id]) => id);
  const id = a.roles[role] ?? (a.default && models.includes(a.default) ? a.default : models[0]);
  if (!a.members.backgroundShared || (!group && !id)) return;
  const profiles = allProfiles(app.config);
  const first = group ? (await profilesFor(app, groupItems(app, group), profiles, a.groups.find(g => g.id === group)?.spread, userId))[0] : undefined;
  const base = profiles.find(p => p.id === id);
  const p = first?.available || !base ? first?.p : resolveRoleProfile(app, base, role);
  if (!p || p.peer || memberAccountUseOf(app, userId, p) !== "shared") return;
  // Without a member order the role can mask the instance's default login.
  const fallback = !a.members.order.length && profiles.find(x => x.id === a.default && accountEntryFor(app, x));
  const login = fallback && resolveRoleProfile(app, fallback, role);
  const pick = { id: p.id, login: login && !await policyReason(scope, login) && await supports(login) ? login : undefined };
  const plan = await memberAccountPlan(app, userId, p, false, false, "shared");
  if (plan.kind !== "ready") return { ...pick, why: plan.reason };
  const why = await policyReason(scope, p) ?? (!await supports(p) ? "后端不支持本次任务" : null)
    ?? await unavailableReason(app, plan.profile);
  if (why) return { ...pick, why };
  if (!await backendAvailable(p, app.home, app, userId)) {
    return { ...pick, why: p.keyRef && !keyOf(p.keyRef, app.home) ? "没有配置 API key" : "后端未就绪" };
  }
  if (first?.p === p && !first.available) return { ...pick, why: "未满足 AI 组的额度要求" };
  const choice = selectedMemberAccount(plan.profile)!;
  const profile = { ...plan.profile, [memberAccountChoice]: { ...choice, backgroundShared: true, reason: "后台任务用角色配置的共享后端" } };
  return { ...pick, profile };
}

type Options = {
  userId: string;
  /** Try the member's own login first, then the owner's. */
  quiet?: boolean;
  /** The role's shared backend is tried separately, ahead of the login choices. */
  skipShared?: string;
  runId: string | null;
  threadId?: string;
  messages?: ThreadMessage[];
  pinned?: boolean;
  /**
   * A member's routine run (items/member-routine.ts): only these sources, in this order, never a login
   * card or a wait (nobody is there to log in). `order` is then the owner's member AI order, read per source.
   */
  uses?: MemberAccountUse[] | null;
  waitForLogin?: boolean;
  signal?: AbortSignal;
  alternatives?: AgentProfile[];
  revising?: boolean;
  order?: MemberRunOrder;
  /** The rule the run is under: past the order, an AI it leaves out is not taken. */
  scope?: PolicyScope;
  /** For a named AI, consult the member order only if its account cannot be used. */
  fallbackOrder?: MemberRunOrder;
  accountUse?: MemberAccountUse;
};

export async function selectMemberRunAccount(app: App, raw: AgentProfile, o: Options): Promise<AgentProfile> {
  const { userId, runId } = o;
  if (!await isAiMember(app, userId)) return raw;
  o.signal?.throwIfAborted();
  if (memberSpend(raw)) {
    // No login prompt for an alternate account and no pre-emptive switch when this member's quota is low.
    if ((o.uses?.length && !o.uses.includes("own")) || (o.accountUse && o.accountUse!=="own"))
      throw new Error("成员模型来源只允许本人账号，不会借用其他账号");
    const plan=await memberAccountPlan(app,userId,raw,true,false,"own");
    if(plan.kind!=="ready") throw new Error(plan.reason);
    return plan.profile;
  }
  if (o.uses?.length) return routineMemberAccount(app, raw, o, o.uses);
  if (o.quiet) {
    const { profile, text } = await quietMemberChoice(app, raw, o);
    if (runId && text) await addRunEvent(app, runId, "status", { text, ...(profile && { account: { ...selectedMemberAccount(profile), profile: profile.id } }) });
    if (!profile) throw noMemberAI(text);
    return profile;
  }
  const waiting = await aiLoginWait(app, runId);
  const home = !o.messages ? await homeOf(app, runId) : null;
  const threadId = waiting?.threadId ?? o.threadId ?? home?.conversationId;
  const thread = threadId ? await findThread(app, threadId) ?? undefined : undefined;
  const anchor = o.messages?.findLast(m => m.role === "user" && m.meta.userId === userId && typeof m.meta.externalId === "string");
  const homeAnchor = home?.conversationId === threadId ? home?.anchor ?? undefined : undefined;
  const replyTo = waiting?.replyTo ?? (anchor?.meta.externalId as string | undefined) ?? homeAnchor;
  const inThread = waiting?.inThread ?? (anchor ? !!anchor.meta.larkInThread : !!thread?.key?.includes("#"));
  const senderId = typeof anchor?.meta.larkSenderId === "string" ? anchor.meta.larkSenderId : undefined;
  const where = { userId, thread, replyTo, inThread, senderId };
  const event = async (text: string, details: object) => { if (runId) await addRunEvent(app, runId, "status", { text, ...details }); };
  // Asking him to log in now (a card to wait on, a notice): only while he waits on this run, or its caller waits
  // for the login (the supervisor), and only for a backend whose reminders the owner left on.
  const mayAsk = async (entry: AccountEntry) => loginReminderOn(app, entry.id) && (!!o.waitForLogin || await someoneWaitsOn(app, runId));
  const loginFailure = async (error: Error, entry?: AccountEntry) =>
    entry && !o.revising && await mayAsk(entry) ? new MemberLoginError(error.message, userId, entry.id) : error;
  if (waiting && !waiting.ready && !await loggedIn(app, userId, waiting.backend)) {
    if (Date.parse(waiting.deadline) > Date.now()) throw new ResumeAfterAiLogin(Date.parse(waiting.deadline));
    const text = waiting.name + (o.waitForLogin ? " 登录等待已超时。在工作话题发一条补充即可重新跟进。" : " 登录等待已超时。这次运行已停止，重发请求可以重新登录。");
    await event(text, { account: { holder: userId, profile: raw.id, reason: "登录超时" } });
    if (o.waitForLogin && threadId) {
      await (await import("../session/inbox.ts")).deliverToThread(app, threadId, text, { runId });
    } else if (runId && await sendAiLoginStatus(app, where, text).catch(() => false)) await setRunOutput(app, runId, { channelDelivered: true });
    throw new Error(text);
  }
  if (o.order && !waiting) {
    const skipped = new Set<string>();
    const missing = new Map<string, AccountEntry>();
    const invited: string[] = [];
    // Several models may share one login. Record the account once, keeping model-specific failures separate.
    const summary = () => [
      ...skipped,
      ...(missing.size ? ["成员没登录 " + [...missing.values()].map(e => e.name).join("、")] : []),
      ...(invited.length ? ["已发起授权提醒（" + invited.join("、") + "）"] : []),
    ];
    let busy: AgentProfile | undefined;
    for (const item of o.order) {
      const p = item.profile;
      if (p.id === o.skipShared) continue;
      if (!await backendAvailable(p, app.home, app, userId)) { skipped.add(backendLabel(p.id) + " 后端不可用"); continue; }
      const plan = await memberAccountPlan(app, userId, p, false, false, item.use);
      if (plan.kind === "login") {
        if (disabledReason(app, p) || limitOf(app, p) <= 0) { skipped.add(backendLabel(p.id) + " 已停用"); continue; }
        if (missing.has(plan.entry.id)) continue;
        missing.set(plan.entry.id, plan.entry);
        if (app.config.agents.members.login === "wait" && await mayAsk(plan.entry))
          return selectMemberRunAccount(app, p, { ...o, order: undefined, accountUse: item.use, waitForLogin: true });
        if (!o.revising && await inviteMeanwhile(app, userId, plan.entry, where, runId)) invited.push(plan.entry.name);
        continue;
      }
      if (plan.kind === "blocked") { skipped.add((accountEntryFor(app, p)?.name ?? backendLabel(p.id)) + "：" + plan.reason); continue; }
      const unavailable = await waitsFor(app, plan.profile, userId) ? null : await unavailableReason(app, plan.profile);
      if (unavailable && await onlyBusy(app, plan.profile)) busy ??= plan.profile;
      if (unavailable) { skipped.add(await aiLine({ profile: p.id, model: p.model }) + "：" + unavailable); continue; }
      await event([...summary(), plan.reason].filter(Boolean).join("；"), { account: { ...selectedMemberAccount(plan.profile), profile: p.id } });
      return plan.profile;
    }
    const next = await afterMemberOrder(app, raw, o);
    if (next) {
      const p = next.profile;
      await event([...summary(), "成员 AI 顺序里的都用不了，改用 " + (p.name ?? p.id), next.reason].filter(Boolean).join("；"),
        { account: { ...selectedMemberAccount(p), profile: p.id } });
      return p;
    }
    if (busy) return busy;
    const reason = summary().join("；") || "成员 AI 顺序中没有符合本次 AI 规则的后端";
    await event(reason, {});
    throw await loginFailure(noMemberAI(reason), [...missing.values()].find(e => loginReminderOn(app, e.id)));
  }
  // Once asked to authorize, the original turn resumes on this member's login even if quota reset meanwhile.
  const plan = await memberAccountPlan(app, userId, raw, !!waiting || (o.scope?.memberOwn ? "prefer" : false), true, o.accountUse);
  if (plan.kind === "ready") {
    const choice = selectedMemberAccount(plan.profile);
    if (choice && o.pinned && choice.ownerPressure && !waiting && !o.revising) {
      await sendAiLoginStatus(app, where, `${choice.ownerPressure}，这次用你自己的账号。`).catch(() => {});
    }
    if (waiting && !o.revising) await event("成员已完成 " + waiting.name + " 登录，继续原运行", { account: { holder: userId, profile: raw.id, reason: "成员授权完成" } });
    return plan.profile;
  }
  if (waiting) throw new Error("成员登录已不可用，请重发请求");
  const meanwhile = app.config.agents.members.login === "meanwhile";
  if (plan.kind === "login" && meanwhile && !o.revising) await inviteMeanwhile(app, userId, plan.entry, where, runId);
  if (plan.kind === "login" && !meanwhile && runId && !o.revising && await mayAsk(plan.entry)) {
    const entry = plan.entry;
    const { canSendCard, start, timeout } = await beginBackendLogin(app, userId, entry, where);
    if (canSendCard || o.waitForLogin) {
      const deadline = Date.now() + timeout + 60_000;
      await waitForBackendLogin(app, runId, { userId, backend: entry.id, name: entry.name, pick: { profile: raw.id, model: raw.model, effort: raw.effort }, deadline: new Date(deadline).toISOString(), threadId, replyTo, inThread });
      await event(plan.reason, { account: { holder: userId, profile: raw.id, reason: plan.reason, waiting: true, pinned: !!o.pinned } });
      const askOnAccountPage = async () => {
        const text = "请在 " + MY_AI_ACCOUNTS + " 登录 " + entry.name + "，完成后会继续这次运行。";
        await notify(app, { userId, title: "等待登录 " + entry.name, body: text, link: "#/account", runId });
        if (threadId) await (await import("../session/inbox.ts")).deliverToThread(app, threadId, text, { runId });
      };
      if (canSendCard) {
        try {
          const reply = await start();
          o.signal?.throwIfAborted();
          if (reply.done || await loggedIn(app, userId, entry.id)) await backendLoginReady(app, userId, entry.id);
          // omem's own renewal continues the run when it succeeds; nobody has to log in.
          else if (reply.renewing) await event(entry.name + " 正在自动续签，续好后接着运行", {});
          else await sendAiLoginCard(app, where, entry.name, "请用自己的账号授权，完成后这次运行会继续。", reply);
        } catch {
          o.signal?.throwIfAborted();
          if (!o.waitForLogin) throw new Error("无法在飞书发起 " + entry.name + " 登录，请重发请求再试");
          await askOnAccountPage();
        }
      } else await askOnAccountPage();
      throw new ResumeAfterAiLogin(deadline);
    }
  }
  if (o.fallbackOrder) {
    const next = (await memberOrderCandidates(app, userId, o.fallbackOrder))[0];
    if (!next) throw await loginFailure(new Error(plan.reason + "，成员 AI 顺序中也没有可用后端"), plan.kind === "login" ? plan.entry : undefined);
    await event(raw.id + "：" + plan.reason + "，按成员 AI 顺序改用 " + next.id, { account: { ...selectedMemberAccount(next), profile: next.id } });
    return next;
  }
  if ((!o.pinned || meanwhile && plan.kind === "login") && (plan.kind === "login" || plan.ownerQuota || app.config.agents.accountIsolation === "require" || accountPolicy(app, sourceOf(raw)) === "own-or-other")) {
    for (const fallback of o.alternatives ?? []) {
      if (!await backendAvailable(fallback, app.home, app, userId)) continue;
      const next = await memberAccountPlan(app, userId, fallback, o.scope?.memberOwn ? "prefer" : false);
      if (next.kind === "ready" && await available(app, next.profile, userId)) {
        await event(plan.reason + "，尝试 " + fallback.id, { account: { profile: raw.id, reason: plan.reason } });
        return next.profile;
      }
    }
  }
  if (plan.kind === "login" && !meanwhile && !thread && await mayAsk(plan.entry))
    await notify(app, { userId, title: "请登录 " + plan.entry.name,
      body: `请在 ${MY_AI_ACCOUNTS} 登录你自己的 ${plan.entry.name} 账号，然后重发请求。`, link: "#/account" });
  throw await loginFailure(new Error(plan.reason), plan.kind === "login" ? plan.entry : undefined);
}

/** Once the member order is exhausted, try the role's other candidates under the usual borrowing rules. */
async function afterMemberOrder(app: App, raw: AgentProfile, o: Options) {
  const tried = new Set(o.order!.map(item => item.profile.id + "|" + (item.profile.model ?? "")));
  for (const p of [raw, ...(o.alternatives ?? [])]) {
    const key = p.id + "|" + (p.model ?? "");
    if (p.id === o.skipShared || tried.has(key) || !await backendAvailable(p, app.home, app, o.userId)) continue;
    tried.add(key);
    const plan = await memberAccountPlan(app, o.userId, p, o.scope?.memberOwn ? "prefer" : false);
    if (plan.kind === "ready" && !await barred(o.scope, plan.profile) && await available(app, plan.profile, o.userId)) return plan;
  }
}

/** Prepare the same fallback for a failure at dispatch, without issuing a login prompt or recording a choice yet. */
export async function backgroundFallback(app: App, raw: AgentProfile, o: Options, ordered: AgentProfile[]) {
  if (o.quiet) return (await quietMemberChoice(app, raw, o)).profile;
  if (!ordered.some(p => p.id !== o.skipShared)) return (await afterMemberOrder(app, raw, o))?.profile;
}

async function quietMemberChoice(app: App, raw: AgentProfile, o: Options): Promise<{ profile?: AgentProfile; text: string }> {
  const { userId } = o;
  const seen = new Set<string>();
  const list = await seqFilter([...(o.order ?? []).map(i => ({ p: i.profile, use: i.use as MemberAccountUse | undefined })), ...[raw, ...(o.alternatives ?? [])].map(p => ({ p, use: undefined }))], async ({ p }) => { const k = p.id + "|" + (p.model ?? ""); if (p.id === o.skipShared || seen.has(k) || !await backendAvailable(p, app.home, app, userId)) return false; seen.add(k); return true; });
  for (const { p } of list) {
    const plan = await memberAccountPlan(app, userId, p, true, false);
    if (plan.kind !== "ready" || await barred(o.scope, plan.profile) || !await available(app, plan.profile, userId)) continue;
    return { profile: plan.profile, text: `后台运行先用成员自己的账号：${plan.reason}` };
  }
  const skipped = new Set<string>();
  let busy: AgentProfile | undefined;
  for (const { p, use } of list) {
    const plan = await memberAccountPlan(app, userId, p, false, false, use === "own" ? undefined : use);
    if (plan.kind === "ready" && await barred(o.scope, plan.profile)) continue;
    if (plan.kind === "ready" && await available(app, plan.profile, userId)) return { profile: plan.profile, text: `成员没有能用的自己的登录，${plan.reason}` };
    if (plan.kind === "ready" && await onlyBusy(app, plan.profile)) busy ??= plan.profile;
    skipped.add(`${backendLabel(p.id)}：${plan.kind === "ready" ? "当前无可用额度或空位" : plan.reason}`);
  }
  if (busy) return { profile: busy, text: "" };
  return { text: `成员自己的登录和借用的登录都用不了：${[...skipped].join("；") || "没有登录了的、能隔离的后端"}` };
}

/**
 * A member's routine run: the sources the owner allows for them, in that order; within a source the
 * owner's member AI order for it first, then this run's own AI and its failovers. Never a login card.
 */
async function routineMemberAccount(app: App, raw: AgentProfile, o: Options, uses: MemberAccountUse[]): Promise<AgentProfile> {
  const { userId, runId } = o;
  const why: string[] = [];
  for (const use of uses) {
    const seen = new Set<string>();
    const list = await seqFilter([...(o.order ?? []).filter(i => i.use === use).map(i => i.profile), raw, ...(o.alternatives ?? [])],
      async p => { const k = p.id + "|" + (p.model ?? ""); if (p.id === o.skipShared || seen.has(k) || await barred(o.scope, p, use)) return false; seen.add(k); return true; });
    const r = await firstOfUse(app, userId, use, list);
    if ("profile" in r) {
      if (runId) await addRunEvent(app, runId, "status", { text: [...why, `例行推进用${ACCOUNT_USE_LABEL[use]}${r.reason ? `：${r.reason}` : ""}`].join("；"), account: { ...selectedMemberAccount(r.profile), profile: r.profile.id } });
      return r.profile;
    }
    why.push(`${ACCOUNT_USE_LABEL[use]}用不了（${r.reason}）`);
  }
  const reason = `这是成员的例行推进，本人给的账号来源都用不了：${why.join("；")}`;
  if (runId) await addRunEvent(app, runId, "status", { text: reason });
  throw new Error(reason);
}
