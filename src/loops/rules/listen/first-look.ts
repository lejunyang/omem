import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { sameJson, truncate } from "../../../core/util.ts";
import type { Run } from "../../../kernel/agent/run/runs.ts";
import { noteLadderHeld } from "../../../kernel/runs/ladder.ts";
import { DEST_TEXT, resolveDest, type Delivered, type FirstLookInput } from "../../../kernel/agent/first-look/first-look.ts";
import { ruleAccount, ruleReply } from "../account.ts";
import { eventSummary } from "../compile.ts";
import type { Rule, RuleAction, RuleEvent } from "../types.ts";

type AgentAction = Extract<RuleAction, { type: "agent" }>;

/** 快看总次数用完，与本规则快看份额用完一样，走原来的 Agent 动作。 */
export async function fallbackRuleAgent(app: App, input: FirstLookInput) {
  const { id, action, event, reason } = input.rule!;
  const { findRule } = await import("../store.ts");
  const rule = await findRule(app, id);
  if (!rule?.enabled) return { runId: null, detail: "规则已停用或删除，没有起深查" };
  const { runRuleAgent } = await import("../actions.ts");
  const res = await runRuleAgent(app, rule, action, event, reason, input);
  if (!res.ok) await (await ruleReply(app, rule, event))?.release(id);
  return { runId: res.runId ?? null, detail: res.detail };
}

export async function deepRule(app: App, r: Run, input: FirstLookInput, d: Delivered, material: string, requested = false) {
  const { findRule } = await import("../store.ts");
  const rule = await findRule(app, input.rule!.id);
  if (!rule || !rule.enabled) return { runId: null, detail: "规则已停用或删除，没有起深查" };
  if (requested && !rule.actions.some((action) => sameJson(action, input.rule!.action))) return { runId: null, detail: "规则动作已修改，请重新触发" };
  const { deepAgent } = await import("../actions.ts");
  const to = d.to === "none" ? resolveDest(input, "escalate").to : d.to;
  try {
    const res = await deepAgent(app, rule, input.rule!.action, input.rule!.event, input.rule!.reason, { material, lookRunId: r.id, to, toText: DEST_TEXT[to] }, input.outputs);
    return { runId: res.runId ?? null, detail: res.detail };
  } catch (e) {
    return { runId: null, detail: `没有起来：${(e as Error).message}` };
  }
}

/** First looks a rule started today. */
export async function ruleLooksToday(app: App, ruleId: string) {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  return (await one<{ n: number }>(app.db, "select count(*) n from runs where kind = 'first-look' and json_extract(input, '$.rule.id') = ? and created_at >= ?", ruleId, start.toISOString()))?.n ?? 0;
}

/**
 * A rule's agent action with the first look on (rules/actions.ts): a first-look run instead of the agent
 * run, which comes only on escalate. Null — the action runs as before — for an event without a chat
 * message, or past the day's firstLook.rulePerDay.
 */
export async function ruleFirstLook(app: App, rule: Rule, a: AgentAction, e: RuleEvent, reason: string, extra: { discussion?: string; outputs?: string }) {
  if (!e.chat || !e.message) return null;
  if (await ruleLooksToday(app, rule.id) >= app.config.firstLook.rulePerDay) {
    if (app.config.firstLook.ladder === "shared") await noteLadderHeld(app, (await ruleAccount(app, rule)).userId, "quick");
    return null;
  }
  const { captureSpace } = await import("../../../kernel/identity/capture-space.ts");
  const { createRun } = await import("../../../kernel/agent/run/runs.ts");
  const { userId } = await ruleAccount(app, rule);
  const input: FirstLookInput = {
    source: "rule",
    userId,
    chat: e.chat,
    messages: [{ id: e.message.id, text: e.message.text, sender: e.sender?.name ?? "?", topicId: e.message.topicId ?? null, at: e.at }],
    brief: [`规则「${rule.name}」：${rule.description}`, reason ? `判断：${reason}` : "", a.task ? `要做的：${a.task}` : ""].filter(Boolean).join("\n"),
    probes: a.probes ?? [],
    to: a.firstTo ?? app.config.firstLook.to,
    direct: a.reply === "auto" || a.reply === "silent",
    ...(e.bot && e.bot !== "main" ? { bot: e.bot } : {}),
    ...(extra.discussion ? { discussion: extra.discussion } : {}),
    ...(extra.outputs ? { outputs: extra.outputs } : {}),
    rule: { id: rule.id, name: rule.name, action: a, event: e, reason },
  };
  const r = await createRun(app, {
    kind: "first-look",
    spaceId: a.space ?? rule.spaceId ?? await captureSpace(app, "lark", e.chat.id, userId),
    title: truncate(`帮你回复（规则「${rule.name}」）：${e.message.text.replace(/\s+/g, " ") || eventSummary(e)}`, 80),
    input,
    userId,
  });
  return { action: "agent", ok: true, detail: `帮你回复${a.probes?.length ? `（预查 ${a.probes.join("、")}）` : ""}，要接着查时再交给 ${a.spec}`, runId: r.id };
}
