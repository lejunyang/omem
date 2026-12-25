import { seqFilter } from "../../core/seq.ts";
import { rulesEnabled } from "./module/activation.ts";
import type { App } from "../../core/app.ts";
import { ruleAccount, ruleReply } from "./account.ts";
import type { Run } from "../../kernel/agent/run/runs.ts";
import { one, run } from "../../core/db.ts";
import { HttpError } from "../../core/util.ts";
import { notify } from "../../kernel/asks/notify.ts";
import { claimMessage, singleReply } from "../../kernel/runs/handling.ts";
import { ruleContext } from "./channel-points.ts";
import type { Condition, Rule, RuleAction, RuleEvent } from "./types.ts";

/**
 * Rules that cannot wait for the capture (every 10 minutes or so), like “someone asks me for a login
 * code”: every minute the owner's lark-cli searches what such a rule can fire on — group messages
 * that @ the owner, and private-chat messages — by the words the rule's conditions look for. What it
 * finds goes to those rules only; the same message coming later with the capture is not fired twice
 * (rule_handled, by message id).
 */
export async function pollFastRules(app: App) {
  if (!rulesEnabled()) return 0;
  if (polling.has(app)) return 0;
  polling.add(app);
  try { return await pollOnce(app); } finally { polling.delete(app); }
}
async function pollOnce(app: App): Promise<number> {
  const { listRules } = await import("./store.ts");
  const rules = await seqFilter(await listRules(app, { enabledOnly: true }), async r => {
    if (r.trigger.event !== "message" || !r.trigger.fast) return false;
    try {
      await ruleAccount(app, r);
      return true;
    } catch (err) {
      // A stale message wake should not stop unrelated rules from receiving events.
      if (err instanceof HttpError && err.status === 403) return false;
      throw err;
    }
  });
  if (!rules.length) return 0;
  const channel = ruleContext("lark");
  if (!channel) return 0;
  const { userId } = await ruleAccount(app, rules[0]);
  const identity = { userId, loginUserId: userId, decisionUserId: userId };
  if (channel.searchAvailable && !await channel.searchAvailable(app, identity)) return 0;
  const end = Date.now();
  const since = Number((await one<{ value: string }>(app.db, "select value from kv where key = 'rule_fast_since_ms'"))?.value ?? end - 2 * 60_000);
  // Search lags a little behind: look back over the last window too (a message is fired once anyway).
  const start = Math.max(since - 2 * 60_000, end - 15 * 60_000);
  const words = [...new Set(rules.flatMap((r) => textWords(r.conditions)))];
  const queries = words.length ? words : [""];
  const { dispatchRuleEvent, replyCandidates } = await import("./engine.ts");
  const seen = new Set<string>();
  const events: RuleEvent[] = [];
  for (const e of await channel.search(app, identity, queries, start, end)) {
    const id = e.message!.id;
    if (seen.has(id)) continue;
    seen.add(id);
    if (e.chat!.kind === "p2p" || e.message!.mentionsOwner) events.push(e);
  }
  const ids = new Set(rules.map((r) => r.id));
  for (const e of events.sort((a, b) => a.at.localeCompare(b.at))) {
    if (singleReply(app)) await claimMessage(app, userId, e.message!.id, await replyCandidates(app, e, rules));
    await dispatchRuleEvent(app, e, (r) => ids.has(r.id));
  }
  await run(app.db, "insert into kv(key,value) values('rule_fast_since_ms', ?) on conflict(key) do update set value = excluded.value", String(end));
  return events.length;
}
const polling = new WeakSet<App>();

/** The words a rule's conditions look for in the message text: what the search asks for. */
export function textWords(c: Condition | null): string[] {
  if (!c) return [];
  if ("all" in c) return c.all.flatMap(textWords);
  if ("any" in c) return c.any.flatMap(textWords);
  if ("not" in c) return [];
  return c.field === "message.text" && c.op === "contains" && typeof c.value === "string" && c.value.trim() ? [c.value.trim()] : [];
}

type WaitAction = Extract<RuleAction, { type: "wait-message" }>;

/** Whether a message is the one a wait step is after (not the owner's own). */
export function waitMatches(a: Pick<WaitAction, "contains" | "matches">, text: string) {
  if (a.contains && !text.toLowerCase().includes(a.contains.toLowerCase())) return false;
  if (a.matches) {
    try { if (!new RegExp(a.matches, "i").test(text)) return false; } catch { return false; }
  }
  return true;
}

/**
 * A “wait for a message” step (rule-fire run with `wait`): read that chat every 10 seconds until a
 * matching message stamped at or after `since` (the trigger minute less a short look-back, actions.ts) arrives; the newest one wins or time is up; then the actions after the step run with
 * it as `awaited`.
 */
export async function waitThenAct(app: App, input: { ruleId: string; key: string; event: RuleEvent; wait: WaitAction; actions: RuleAction[]; reason?: string; since: number }, signal?: AbortSignal, waiting?: Run) {
  if (!rulesEnabled()) return { summary: "规则模块已关闭，没有执行" };
  const { findRule } = await import("./store.ts");
  const rule = await findRule(app, input.ruleId);
  if (!rule?.enabled) return { summary: "规则已停用或删除，没有执行" };
  const { userId } = await ruleAccount(app, rule, waiting);
  const channel = ruleContext("lark");
  const identity = { userId, loginUserId: userId, decisionUserId: userId };
  // The wait runs from the trigger, not from the look-back start.
  const until = Math.max(Date.parse(input.event.at) || 0, input.since) + input.wait.minutes * 60_000;
  const name = input.wait.name || input.wait.chatId;
  while (!signal?.aborted) {
    const current = await findRule(app, input.ruleId);
    if (!current?.enabled) return { summary: "规则已停用或删除，没有执行" };
    await ruleAccount(app, current, waiting);
    const got = (await channel?.waitMessages?.(app, identity, input.wait.chatId, input.since - 1000, Date.now() + 1000).catch(() => []) ?? [])
      .filter((m) => m.kind !== "owner" && m.at >= input.since && waitMatches(input.wait, m.text))
      .sort((x, y) => y.at - x.at)[0];
    if (got) {
      const awaited = { chatId: input.wait.chatId, chatName: name, id: got.id, text: got.text, sender: got.who, at: new Date(got.at).toISOString() };
      const { fireAfterWait } = await import("./engine.ts");
      return fireAfterWait(app, rule.id, input.key, { ...input.event, awaited }, { actions: input.actions, reason: input.reason }, waiting);
    }
    if (Date.now() >= until) break;
    await new Promise((r) => setTimeout(r, Math.min(10_000, Math.max(1000, until - Date.now()))));
  }
  if (signal?.aborted) throw new HttpError(499, "CANCELLED");
  const reply = await ruleReply(app, rule, input.event);
  if (input.wait.onTimeout === "notify" && !await reply?.blocked()) {
    await notify(app, { userId, title: `规则「${rule.name}」`, body: `等了 ${input.wait.minutes} 分钟，「${name}」没有新的${input.wait.contains ? `含“${input.wait.contains}”的` : ""}消息，后面的动作没有做。`, link: `#/rules?id=${rule.id}` });
    await reply?.finish();
  } else await reply?.release(rule.id);
  return { summary: `${input.wait.minutes} 分钟内「${name}」没有符合的新消息，后面的动作没有做` };
}

/** What a rule with a wait step looks like to the rule check before saving. */
export function checkWaitRule(r: Pick<Rule, "actions" | "trigger">) {
  const i = r.actions.findIndex((a) => a.type === "wait-message");
  if (i < 0) return;
  if (r.trigger.event !== "message") throw new HttpError(400, "“等某个会话的新消息”只用于新消息规则");
  if (i === r.actions.length - 1) throw new HttpError(400, "“等某个会话的新消息”后面要有动作：等到的消息交给它们");
  const a = r.actions[i] as WaitAction;
  if (a.matches) try { new RegExp(a.matches); } catch { throw new HttpError(400, `正则写错了：${a.matches}`); }
}
