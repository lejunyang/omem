import { seqFind, seqMap } from "../../core/seq.ts";
import { rulesEnabled } from "./module/activation.ts";
import { can, audit } from "../../kernel/identity/permissions.ts";
import { cancelAsk, createAsk, registerAskHandler } from "../../kernel/asks/asks.ts";
import { getThread } from "../../kernel/agent/session/threads.ts";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { notify } from "../../kernel/asks/notify.ts";
import { activeUser, findUser, identityOwner, listUsers, nameForOthers, OWNER, userName } from "../../core/users.ts";
import { channelDirectId } from "../../kernel/identity/channel-ids/channel-points.ts";
import { actingAs, endActing, setActing } from "./acting.ts";
import { revokeAssignments, runUser } from "../../kernel/identity/run-subjects.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { HttpError, json, now, sha256, stableJson } from "../../core/util.ts";
import type { Rule } from "./types.ts";

/**
 * A rule's agent working as members (docs/v2/loops/rules.md, “以成员身份运行”): the owner lists people on an
 * agent action (`runAs`); each is asked once — on a card in the group the rule was set up from, else in
 * their private chat with the bot — and only those who agreed can be switched to. In one run the agent
 * goes through them in turn with `act_as`: the commands a plugin declares (credential-registry.ts) then
 * run on that person's login in their own account sandbox, and personal Feishu tools use their connection. A person can
 * withdraw on their account page; the owner sees each one's state on the rules page. With `runAsAnyone`
 * nobody is listed: a member is asked the first time the run wants to act as them (in their private chat).
 */
export type RunAsStatus = "pending" | "granted" | "declined" | "revoked" | "unavailable";
export type RunAsEntry = { userId: string; name: string; status: RunAsStatus; reason: string | null; updatedAt: string | null };
type Row = { rule_id: string; user_id: string; status: RunAsStatus; reason: string | null; ask_id: string | null; updated_at: string };

export const MAX_RUN_AS = 20;
const VALID_MS = 30 * 86400_000;
const expired = (r: Row) => !(Date.parse(r.updated_at) + VALID_MS > Date.now());

/** Editing the work or its destination requires fresh consent. Hit counts and enabling do not change the purpose. */
export const rulePurpose = (r: Rule) => sha256(stableJson([r.id, r.userId, r.name, r.description, r.trigger, r.conditions,
  r.judge, r.judgeWith, r.actions, r.spaceId, r.conversationId]));

/** Why this person cannot be asked (null: they can). */
export async function runAsBlocker(app: App, userId: string): Promise<string | null> {
  if (userId === OWNER) return "本人的身份不用另外同意";
  const u = await findUser(app, userId);
  if (!activeUser(u)) return "没有可用的 omem 账号";
  if (!await can(app, userId, "ask.send")) return "没有使用助手（机器人）的权限";
  if (!await channelDirectId(app, "lark", userId)) return "没有关联飞书账号，机器人联系不到他";
  return null;
}

export const runAsMembers = (rule: Pick<Rule, "actions">) =>
  [...new Set(rule.actions.flatMap((a) => (a.type === "agent" ? a.runAs ?? [] : [])))];
/** An action that may act as any member who agrees (types.ts runAsAnyone). */
export const runAsAnyone = (rule: Pick<Rule, "actions">) => rule.actions.some((a) => a.type === "agent" && !!a.runAsAnyone);

const rowOf = (app: App, ruleId: string, userId: string) =>
  one<Row>(app.db, "select * from rule_run_as where rule_id = ? and user_id = ?", ruleId, userId);

async function put(app: App, ruleId: string, userId: string, status: RunAsStatus, reason: string | null, askId: string | null = null) {
  revokeAssignments(ruleId, userId);
  await run(app.db, `insert into rule_run_as(rule_id,user_id,status,reason,ask_id,updated_at) values(?,?,?,?,?,?)
    on conflict(rule_id,user_id) do update set status=excluded.status, reason=excluded.reason, ask_id=excluded.ask_id, updated_at=excluded.updated_at`,
    ruleId, userId, status, reason, askId, now());
}

/** Each listed person's state, in the rule's order. */
export async function runAsOf(app: App, rule: Pick<Rule, "id" | "actions">): Promise<RunAsEntry[]> {
  // Anyone: those listed, then everyone this rule has asked so far.
  const personal = !!(await one(app.db, "select 1 from rules where id=? and user_id is not null", rule.id));
  const asked = runAsAnyone(rule) ? (await all<{ user_id: string }>(app.db, "select user_id from rule_run_as where rule_id = ? order by updated_at", rule.id)).map((r) => r.user_id) : [];
  return seqMap([...new Set([...runAsMembers(rule), ...asked])], async (userId) => {
    const r = await rowOf(app, rule.id, userId);
    const blocked = r?.status === "granted" ? personal && expired(r) ? "授权已满 30 天，需要重新同意" : await runAsBlocker(app, userId) : null;
    // The card lapsed unanswered (ask-expiry.ts): still waiting, and the owner can ask again.
    const lapsed = r?.status === "pending" && r.ask_id && await one(app.db, "select 1 from asks where id = ? and status != 'pending'", r.ask_id) ? "提问已失效，可以再问一次" : null;
    return { userId, name: await userName(app, userId), status: blocked ? "unavailable" : r?.status ?? "pending", reason: blocked ?? lapsed ?? r?.reason ?? null, updatedAt: r?.updated_at ?? null };
  });
}

/** Agreed and still able to: the only people a run may switch to. */
export async function consented(app: App, ruleId: string, userId: string) {
  const r = await rowOf(app, ruleId, userId);
  if (r?.status !== "granted" || await runAsBlocker(app, userId)) return false;
  const row = await one<{ user_id: string | null }>(app.db, "select user_id from rules where id=?", ruleId);
  if (!row) return false;
  if (!row.user_id) return true;
  return !expired(r) && await can(app, row.user_id, "rules.delegation.use") && await can(app, row.user_id, "rules.own") &&
    await can(app, row.user_id, "rules.own.ai");
}

/** The group the rule was set up from (its 发到 conversation, when that is a Feishu group of the owner's). */
async function askIn(app: App, rule: Pick<Rule, "conversationId">) {
  if (!rule.conversationId) return null;
  try {
    const t = await getThread(app, rule.conversationId);
    return (t.channel === "lark" || t.channel.startsWith("lark:")) && t.settings.group ? t.id : null;
  } catch {
    return null;
  }
}

async function ask(app: App, rule: Rule, userId: string, privately = false, note?: string) {
  const blocked = await runAsBlocker(app, userId);
  if (blocked) return put(app, rule.id, userId, "unavailable", blocked);
  const task = note || rule.actions.flatMap((a) => (a.type === "agent" && (a.runAs?.includes(userId) || a.runAsAnyone) && a.task ? [a.task] : [])).join("\n");
  const q = await createAsk(app, {
    runId: null,
    // Asked when first needed (runAsAnyone): the owner's group is not theirs, so in their private chat.
    conversationId: privately || rule.userId ? null : await askIn(app, rule),
    userId,
    question: [
      `${await nameForOthers(app, rule.userId ?? (await hostAccount(app)).userId)}的规则「${rule.name}」想在运行时用你的身份做事：${rule.description}`,
      task ? `要做的：${rule.userId ? task : task.slice(0, 500)}` : "",
      rule.userId ? "仅授权这条个人规则。有效期 30 天，任务或范围变化后要重新同意。" : "",
      "同意后，这条规则的助手轮到你时，会用你的登录运行插件登记过的命令（比如研发平台的命令行）、用你的飞书连接读写。你自己的飞书文件可直接写，其他文件和任务由机器人私聊请你批准。助手用机器人发消息。以你的身份写入会留下审计和运行记录。你随时可以在 omem 的“账号”页撤回。",
    ].filter(Boolean).join("\n\n"),
    options: [{ label: "同意" }, { label: "不同意" }],
    allowText: false,
    context: { handler: "rule-run-as", ruleId: rule.id, userId },
  });
  await put(app, rule.id, userId, "pending", null, q.id);
}

/**
 * After a rule is saved: ask the people newly listed (and those who could not be asked before), forget
 * the ones taken off. Someone who said no or withdrew is not asked again until the owner asks (reask).
 */
export async function syncRunAs(app: App, rule: Rule, prior?: Rule | null) {
  const changed = prior && rulePurpose(prior) !== rulePurpose(rule);
  if (changed || !rule.enabled) revokeAssignments(rule.id);
  const listed = runAsMembers(rule), anyone = runAsAnyone(rule);
  for (const r of await all<Row>(app.db, "select * from rule_run_as where rule_id = ?", rule.id)) {
    if ((listed.includes(r.user_id) || anyone) && !(changed && ["granted", "pending"].includes(r.status))) continue;
    if (r.status === "pending" && r.ask_id) await cancelAsk(app, r.ask_id, "规则不再以他的身份运行");
    await run(app.db, "delete from rule_run_as where rule_id = ? and user_id = ?", rule.id, r.user_id);
  }
  if (!rulesEnabled()) return;
  for (const userId of listed) {
    const r = await rowOf(app, rule.id, userId);
    if (!r || r.status === "unavailable" || rule.userId && r.status === "granted" && expired(r)) await ask(app, rule, userId);
  }
}

/** The owner asks someone again (after a no, a withdrawal, or once they can be reached). */
export async function reaskRunAs(app: App, rule: Rule, userId: string) {
  const r = await rowOf(app, rule.id, userId);
  if (!runAsMembers(rule).includes(userId) && !(runAsAnyone(rule) && r)) throw new HttpError(400, "这条规则没有列这个人");
  if (r?.status === "granted" && await consented(app, rule.id, userId)) throw new HttpError(409, "他已经同意了");
  if (r?.status === "pending" && r.ask_id) await cancelAsk(app, r.ask_id, "重新问了一次");
  await ask(app, rule, userId, !runAsMembers(rule).includes(userId));
  return runAsOf(app, rule);
}

/**
 * A 持续跟进 rule that works for one member (its knobs.forMember, situations/settings.ts): the member is
 * asked once, privately, like a rule's `runAsAnyone`; anyone asked before for this rule is let go. Its
 * rounds switch to them only after they agreed (situationMember).
 */
export async function syncSituationMember(app: App, ruleId: string, member: string | null, note?: string) {
  for (const r of await all<Row>(app.db, "select * from rule_run_as where rule_id = ?", ruleId)) {
    if (r.user_id === member) continue;
    revokeAssignments(ruleId, r.user_id);
    if (r.status === "pending" && r.ask_id) await cancelAsk(app, r.ask_id, "规则不再为他做");
    await run(app.db, "delete from rule_run_as where rule_id = ? and user_id = ?", ruleId, r.user_id);
  }
  if (!member) return;
  const r = await rowOf(app, ruleId, member);
  if (!r || r.status === "unavailable") await ask(app, await storedRule(app, ruleId), member, true, note);
}

export async function forgetRunAs(app: App, ruleId: string) {
  revokeAssignments(ruleId);
  for (const r of await all<Row>(app.db, "select * from rule_run_as where rule_id = ? and status = 'pending'", ruleId)) if (r.ask_id) await cancelAsk(app, r.ask_id, "规则已删除");
  await run(app.db, "delete from rule_run_as where rule_id = ?", ruleId);
}

/** The rules that asked to use this person's identity, for their account page. */
export async function myRunAs(app: App, userId: string) {
  return (await all<Row & { name: string; description: string; requester: string | null }>(app.db,
    "select r.*, rules.name, rules.description, rules.user_id requester from rule_run_as r join rules on rules.id = r.rule_id where r.user_id = ? order by r.updated_at desc", userId))
    .map((r) => ({ ruleId: r.rule_id, name: r.name, description: r.description, status: r.requester && r.status === "granted" && expired(r) ? "unavailable" as const : r.status, updatedAt: r.updated_at, askId: r.status === "pending" ? r.ask_id : null }));
}

/** The person themselves withdraws (or, with grant, agrees from the account page to a pending ask). */
export async function decideRunAs(app: App, ruleId: string, userId: string, grant: boolean, by: string) {
  if (by !== userId) throw new HttpError(403, "只有本人能决定自己的身份给不给用");
  if (grant && !rulesEnabled()) throw new HttpError(409, "规则模块已关闭，只能撤回同意");
  const r = await rowOf(app, ruleId, userId);
  if (!r) throw new HttpError(404, "这条规则没有请你同意");
  if (r.status === "pending" && r.ask_id) await cancelAsk(app, r.ask_id, grant ? "已在账号页同意" : "已在账号页拒绝");
  await record(app, ruleId, userId, grant ? "granted" : r.status === "granted" ? "revoked" : "declined");
}

async function record(app: App, ruleId: string, userId: string, status: "granted" | "declined" | "revoked") {
  await put(app, ruleId, userId, status, null);
  await audit(app, userId, `rule.run-as.${status === "granted" ? "grant" : status === "declined" ? "decline" : "revoke"}`, ruleId);
  const rule = await one<{ name: string; user_id: string | null }>(app.db, "select name,user_id from rules where id = ?", ruleId);
  const verb = status === "granted" ? "同意" : status === "declined" ? "不同意" : "撤回了同意，不再允许";
  await notify(app, { userId: rule?.user_id ?? (await hostAccount(app)).userId, title: `${await userName(app, userId)}${verb}规则「${rule?.name ?? ruleId}」以他的身份运行`, link: `#/rules/${ruleId}`, urgency: "later" });
}

registerAskHandler("rule-run-as", async (app, q, context) => {
  const ruleId = String(context.ruleId), userId = String(context.userId);
  const r = await rowOf(app, ruleId, userId);
  if (!r || r.ask_id !== q.id || r.status !== "pending") return;
  await record(app, ruleId, userId, q.choice === 0 ? "granted" : "declined");
}, (_app, q, context, by, answer) => {
  if (by !== context.userId || by !== q.userId) throw new HttpError(403, "只有被问的人能回答");
  if (answer?.choice === 0 && !rulesEnabled()) throw new HttpError(409, "规则模块已关闭，只能撤回同意");
});

// ---- Who a running rule acts as ------------------------------------------------------------

export { actingAs, endActing };
type RunRule = { id: string; purpose?: string; runAs?: string[]; runAsAnyone?: boolean; runAsFor?: "member" };

/** A person the run names: an id, a Feishu open_id of theirs, or a name only one active member has. */
async function resolvePerson(app: App, rule: RunRule, to: string): Promise<string | null> {
  const listed = await seqFind(rule.runAs ?? [], async (id) => id === to || await userName(app, id) === to);
  if (listed || !rule.runAsAnyone) return listed ?? null;
  if (await findUser(app, to)) return to;
  const byLark = /^ou_[A-Za-z0-9]+$/.test(to) ? await identityOwner(app, "lark", to) : null;
  if (byLark) return byLark;
  const named = (await listUsers(app)).filter((u) => u.id !== OWNER && activeUser(u) && u.name === to);
  if (named.length > 1) throw new HttpError(409, `有 ${named.length} 个成员叫 ${to}：用 id 或飞书 open_id 指明是谁`);
  return named[0]?.id ?? null;
}

async function currentRule(app: App, runId: string, requester: string, input: RunRule) {
  const job = await one<{ input: string }>(app.db,
    "select input from runs where id=? and kind='agent' and status not in ('done','cancelled','failed')", runId);
  const captured = json<{ rule?: RunRule }>(job?.input, {}).rule;
  if (!captured || captured.id !== input.id || !rulesEnabled() || await runUser(app, runId) !== requester) return null;
  const rule = await (await import("./store.ts")).ruleById(app, input.id);
  if (!rule || !rule.enabled || requester !== (rule.userId ?? (await hostAccount(app)).userId)) return null;
  if (captured.purpose && captured.purpose !== rulePurpose(rule)) return null;
  if (rule.userId) {
    if (!captured.purpose || captured.runAsAnyone || !captured.runAs?.length || !await can(app, requester, "rules.delegation.use") ||
        await (await import("./members/personal.ts")).ownRuleStop(app, rule)) return null;
    if (input.runAsAnyone || input.runAsFor !== captured.runAsFor || stableJson(input.runAs) !== stableJson(captured.runAs)) return null;
    if (!rule.actions.some(a => a.type === "agent" && a.runAsFor === captured.runAsFor && stableJson(a.runAs) === stableJson(captured.runAs))) return null;
  }
  return rule;
}

export async function switchIdentity(app: App, runId: string, rule: RunRule, to: string | null) {
  if (!to) {
    await setActing(app, runId, null);
    return null;
  }
  const requester = await runUser(app, runId);
  const current = await currentRule(app, runId, requester, rule);
  if (!current) throw new HttpError(403, "规则、发起人、任务或名单已变化，请重新运行");
  const userId = await resolvePerson(app, rule, to);
  if (!userId || userId === OWNER) throw new HttpError(403, rule.runAsAnyone ? `找不到成员 ${to}：跳过他，继续下一个` : `这条规则没有列 ${to}：只能换成规则页“以谁的身份运行”里的人`);
  if (!runAsMembers(current).includes(userId) && !runAsAnyone(current)) throw new HttpError(403, "这条规则没有列这个人");
  if (!await consented(app, rule.id, userId)) {
    const r = await rowOf(app, rule.id, userId);
    // Anyone: someone not asked yet (or who could not be reached before) is asked now, privately.
    if (rule.runAsAnyone && (!r || r.status === "unavailable")) {
      await ask(app, await storedRule(app, rule.id), userId, true);
      const after = await rowOf(app, rule.id, userId);
      throw new HttpError(403, after?.status === "pending"
        ? `已在私聊里请${await userName(app, userId)}同意这条规则用他的身份；这次跳过他，他同意后下次就能用`
        : `${await userName(app, userId)}${after?.reason ?? "现在不能用"}：跳过他，继续下一个`);
    }
    throw new HttpError(403, `${await userName(app, userId)}${r?.status === "pending" ? "还没同意" : r?.status === "declined" ? "没有同意" : r?.status === "revoked" ? "撤回了同意" : await runAsBlocker(app, userId) ?? "不能用"}：跳过他，继续下一个`);
  }
  const grant = await ruleGrant(app, current, userId, async () => !!await currentRule(app, runId, requester, rule));
  await setActing(app, runId, userId, rule.runAsFor === "member", grant);
  await audit(app, requester, "rule.run-as.use", rule.id, { runId, holder: userId, purpose: rulePurpose(current) });
  return userId;
}

export async function ruleGrant(app: App, rule: Rule, holder: string, live: () => Promise<boolean>) {
  const granted = await rowOf(app, rule.id, holder);
  if (granted?.status !== "granted") throw new HttpError(403, "没有账号持有人的同意");
  return {
    requester: rule.userId ?? (await hostAccount(app)).userId, holder, ruleId: rule.id,
    expiresAt: rule.userId ? Date.parse(granted.updated_at) + VALID_MS : undefined,
    check: async () => await live() && await consented(app, rule.id, holder) &&
      (await rowOf(app, rule.id, holder))?.updated_at === granted.updated_at,
  };
}

/** The rule as saved, for the consent card (the run's input carries only its id and who it may act as). */
async function storedRule(app: App, id: string): Promise<Rule> {
  const r = await (await import("./store.ts")).ruleById(app, id);
  if (!r) throw new HttpError(404, "规则已删除");
  return r;
}

/**
 * For the run's agent and its plugin code: whom this rule's run may act as (listed, or asked so far
 * under runAsAnyone), each with their state as act_as judges it and their Feishu open_id of the bot's
 * app. Null outside a rule run authorized to act as members.
 */
export type RunAsView = { ruleId: string; anyone: boolean; forMember: boolean; acting: string | null; members: (RunAsEntry & { usable: boolean; larkOpenId: string | null })[] };

export async function runAsForRun(app: App, runId: string): Promise<RunAsView | null> {
  const r = await one<{ input: string; user_id: string }>(app.db, "select input, user_id from runs where id = ?", runId);
  const rule = json<{ rule?: RunRule }>(r?.input, {}).rule;
  if (!r || !rule?.id || !(rule.runAs?.length || rule.runAsAnyone)) return null;
  const current = await currentRule(app, runId, r.user_id, rule);
  if (!current) return null;
  const actions = [{ type: "agent", runAs: rule.runAs, runAsAnyone: rule.runAsAnyone }] as Rule["actions"];
  return {
    ruleId: rule.id,
    anyone: !!rule.runAsAnyone,
    forMember: rule.runAsFor === "member",
    acting: actingAs(runId),
    members: await seqMap(await runAsOf(app, { id: rule.id, actions }), async p => {
      const usable = await consented(app, rule.id, p.userId);
      return { ...p, usable, larkOpenId: usable || !current.userId ? await channelDirectId(app, "lark", p.userId) ?? null : null };
    }),
  };
}
