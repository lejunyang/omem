import { seqMap, seqSome } from "../../core/seq.ts";
import type { App, AppEvent } from "../../core/app.ts";
import { all, one, run, dbTurnAtFirstQuery } from "../../core/db.ts";
import { json, now } from "../../core/util.ts";
import { mentionChannel } from "./channel.ts";
import { moduleEnabled } from "../../kernel/modules/switch.ts";
import { runBeneficiary } from "../../kernel/identity/run-subjects.ts";
import { messageClaims, ruleRunClaims, singleReply } from "../../kernel/runs/handling.ts";
import { queueReturned, type MentionRunInput } from "./mentions.ts";

/**
 * A rule took a message that looks for the owner, and 有人找你 stepped aside (mentions.ts: before the
 * triage, after it, while a handling or a fast look was at it). The rule's run then tells the owner
 * what there is to tell — unless it fails or is cancelled, which would leave the owner with neither.
 * So when a rule's run ends that way, the messages this flow left to that rule come back to it and
 * are handled as if no rule had taken them (docs/v2/loops/mentions.md “规则没做完”). Nothing is polled: the
 * check hangs on the run's own end (the `run` event every ended run sends), and reads what is already
 * recorded — the step aside (handled_messages `yield:mention`) and which event the run was for (its
 * input, or the firing that started it).
 */

/** How long after stepping aside a message still comes back (as old as a message may be to be picked at all). */
const RETURN_MS = 6 * 3600_000;
/** The kinds a rule's work runs as: its wait or later steps, its script, its agent, its fast look. */
const RULE_RUNS = new Set(["rule-fire", "rule-script", "agent", "first-look"]);

type RuleRunInput = { ruleId?: string; key?: string; event?: { key?: string }; rule?: { id?: string; event?: { key?: string } } };
type Aside = { message_id: string; run_id: string | null };

/** The event a rule's run was for: on its input, or in the firing that started it. */
async function eventKeyOf(app: App, runId: string, ruleId: string, input: RuleRunInput, since: string) {
  const own = input.key ?? input.rule?.event?.key ?? input.event?.key;
  if (own) return own;
  return (await one<{ event_key: string }>(app.db,
    "select event_key from rule_firings where rule_id = ? and at >= ? and instr(results, ?) > 0 order by id desc limit 1",
    ruleId, since, `"runId":"${runId}"`))?.event_key ?? null;
}

/** Another run the same firing started is still to come or under way: the rule is not done with the event. */
async function ruleStillAtIt(app: App, runId: string, ruleId: string, key: string, since: string) {
  const firings = await all<{ results: string }>(app.db, "select results from rule_firings where rule_id = ? and event_key = ? and at >= ? order by id desc limit 5", ruleId, key, since);
  const siblings = firings.flatMap((f) => json<{ runId?: string }[]>(f.results, []).map((x) => x.runId)).filter((id): id is string => !!id && id !== runId);
  if (await seqSome(siblings, (id) => one(app.db, "select 1 from runs where id = ? and status in ('queued','running')", id))) return true;
  return !!await one(app.db,
    "select 1 from runs where kind = 'rule-fire' and status in ('queued','running') and id != ? and json_extract(input, '$.ruleId') = ? and json_extract(input, '$.key') = ?",
    runId, ruleId, key);
}

/**
 * A run ended. If it was a rule's and it failed or was cancelled, the messages 有人找你 left to that
 * rule go back to 有人找你, once each. Returns the runs queued for them.
 */
export async function returnFromRule(app: App, runId: string) {
  const r = await one<{ kind: string; status: string; input: string }>(app.db, "select kind, status, input from runs where id = ?", runId);
  if (!r || !RULE_RUNS.has(r.kind) || (r.status !== "failed" && r.status !== "cancelled")) return [];
  const input = json<RuleRunInput>(r.input, {});
  const ruleId = input.rule?.id ?? input.ruleId;
  // Someone's own rule took nothing from anyone: there is nothing to give back.
  if (!ruleId || await one(app.db, "select 1 from rules where id = ? and user_id is not null", ruleId)) return [];
  const since = new Date(Date.now() - RETURN_MS).toISOString();
  // single 的运行还在等。交回时释放原消息，唤醒它；同一轮 Agent 可合并多条触发消息。
  if (singleReply(app)) {
    const claims = await ruleRunClaims(app, { id: runId, input });
    if (!claims.length) {
      const key = input.event?.key ?? (await eventKeyOf(app, runId, ruleId, input, since))?.replace(/^follow:/, "");
      if (key?.startsWith("lark:")) claims.push(messageClaims(app, { channel: "lark", messageId: key.slice(5), entry: "rule", userId: await runBeneficiary(app, runId) }));
    }
    for (const claim of claims) if (!await ruleStillAtIt(app, runId, ruleId, `lark:${claim.messageId}`, since)) await claim.release(ruleId);
  }
  // Nothing left to a rule lately: nothing to give back (the usual case, one indexed read).
  const asides = await all<Aside>(app.db, "select message_id, run_id from handled_messages where channel = 'yield:mention' and at >= ? and rule like '规则「%'", since);
  if (!asides.length) return [];
  const key = (await eventKeyOf(app, runId, ruleId, input, since))?.replace(/^follow:/, "");
  if (!key || await ruleStillAtIt(app, runId, ruleId, key, since)) return [];
  const rule = (await one<{ name: string }>(app.db, "select name from rules where id = ?", ruleId))?.name ?? ruleId;
  // By chat and topic, as the run that stepped aside knew them.
  const back = new Map<string, { chat: Pick<MentionRunInput, "chatId" | "chatName" | "chatKind" | "topicId">; channel: string | undefined; ids: string[] }>();
  for (const a of asides) {
    const from = a.run_id ? await one<{ input: string }>(app.db, "select input from runs where id = ?", a.run_id) : null;
    const src = from ? json<MentionRunInput & { mention?: MentionRunInput }>(from.input, {} as MentionRunInput) : null;
    const chat = src?.mention ?? src;
    if (!chat?.chatId) continue;
    let own: string;
    try { own = mentionChannel(chat.channel).ruleKey(a.message_id); } catch { continue; }
    // The rule's event is this message, or (a rule that fires once per chat) the chat it is in.
    if (own !== key && key !== `chat:${chat.chatId}`) continue;
    // Once: a firing with several runs gives a message back when the first of them fails.
    if (!(await run(app.db, "insert or ignore into handled_messages(channel,message_id,rule,run_id,at) values('returned:mention',?,?,?,?)", a.message_id, rule, runId, now())).changes) continue;
    const k = `${chat.channel ?? ""}|${chat.chatId}|${chat.topicId ?? ""}`;
    const g = back.get(k) ?? { chat: { chatId: chat.chatId, chatName: chat.chatName, chatKind: chat.chatKind, topicId: chat.topicId ?? null }, channel: chat.channel, ids: [] };
    g.ids.push(a.message_id);
    back.set(k, g);
  }
  const why = r.status === "failed" ? "失败了" : "被取消了";
  return (await seqMap([...back.values()], (g) => queueReturned(app, mentionChannel(g.channel), g.chat, g.ids, { rule, why }))).filter((x) => !!x);
}

const attached = new WeakSet<App>();
/** Listen for runs ending (main.ts, once per process). */
export function attachRuleReturns(app: App) {
  if (!moduleEnabled("mentions") || attached.has(app)) return;
  attached.add(app);
  const listener = (e: AppEvent) => dbTurnAtFirstQuery(async () => {
    if (e.type !== "run" || (e.status !== "failed" && e.status !== "cancelled")) return;
    try {
      await returnFromRule(app, e.runId);
    } catch (err) {
      console.warn(`[omem] 规则没做完的消息没有交回“有人找你”：${(err as Error).message}`);
    }
  });
  app.events.on("event", listener);
  app.events.once("close", () => { app.events.off("event", listener); attached.delete(app); });
}
