import { seqFilter, seqFlatMap, seqMap, seqSome } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { all, one, run, withinTx } from "../../core/db.ts";
import { now, truncate } from "../../core/util.ts";
import type { Run } from "../agent/run/runs.ts";
import { runBeneficiary } from "../identity/run-subjects.ts";
import { readerChats } from "../identity/chat-readers.ts";
import { hostAccount } from "../identity/space-jobs.ts";
import { rawModuleSection } from "../modules/config.ts";
import { extensions, registeredExtensions } from "../modules/extension-points.ts";
import { mentionSettings } from "./mention-settings.ts";

/**
 * Who handled an event and who stepped aside for it (docs/v2/architecture.md “变化记录”). An event is a
 * Feishu message (its message id), or one the host names itself (`meeting:<id>`, `metric:<id>@<at>`…).
 *
 * The record is the table the message side already kept, `handled_messages` (channel, message id), with
 * what each path decided added to its rows (`actor`, `decision`, `change_id`, `reason`):
 *
 * - `lark` — the 关注 that took the message from capture or the bot (`rule`: its id, `read:<id>` when
 *   only reading ones took it), or `direct` when someone @-ed the bot and it answered there;
 * - `listen:<关注 id>` — a rule handed the message to that 关注 (`rule`: the rule id);
 * - `<channel>-mention` — 有人找你 picked it up; `listen-reply` — the 关注 that holds the reply to it;
 * - `handled:<actor>` — a path that noted something from it (a change, item-follow's batch, a meeting's summary);
 * - `yield:<actor>` — that path stepped aside (`rule`: for whom, `reason`: why).
 *
 * Rules keep their own claims (`rule_handled`, `rule_firings`): read here too, not copied.
 *
 * REPLY_ORDER orders the recorded claims. Each caller decides which of them to yield to. Any path
 * may note what the message changed (items/changes.ts recordChange).
 */
export const HANDLERS = {
  direct: "当场回答（有人 @ 了机器人）",
  rule: "规则",
  situation: "持续跟进",
  watch: "关注",
  mention: "有人找你",
  follow: "跟进（item-follow）",
  assistant: "助手",
  patrol: "巡检",
  ingest: "采集整理",
  meeting: "会后整理",
} as const;
export type Handler = keyof typeof HANDLERS;
export type Verdict = "quiet" | "notify" | "answered" | "owner" | "escalate";
export type VerdictEntry = "rule" | "watch" | "situation" | "mention";
/**
 * Who answers a message, first to last. Someone @-ing the bot is answered where they asked (rules and
 * 关注 step aside, lark-bot.ts markAddressed / answeredDirectly); a rule that took the message comes before
 * the 关注 reading the group (its batch only notes it); 有人找你 is for what nobody else took.
 */
export const CLAIM_ORDER = ["direct", "rule", "situation", "watch", "mention"] as const;
// 以前的处理记录把持续跟进的信号算在规则里。
export const REPLY_ORDER: readonly Handler[] = CLAIM_ORDER.filter(entry => entry !== "situation");
export type HandlingDecision = "replied" | "drafted" | "noted" | "ignored" | "handed" | "acted" | "taken" | "read" | "yielded";
export type Handling = { actor: Handler; label: string; decision: HandlingDecision; by: string | null; runId: string | null; changeId: string | null; reason: string | null; at: string };

type MessageQuery = {
  channel: string;
  messageId: string;
  chatId?: string;
  /** 按会话只触发一次的规则，从消息发出时算起。 */
  since?: string;
  /** 渠道给规则的事件键。 */
  ruleKey?: string;
  /** 分发给各人之前，按整条消息去重的入口传 null。 */
  userId: string | null;
  entry: typeof CLAIM_ORDER[number];
};
const claimKey = (q: MessageQuery) => q.ruleKey ?? `${q.channel}:${q.messageId}`;

const actorOf = (origin: string): Handler | null =>
  origin === "follow" ? "follow" : origin === "owner" ? "assistant" : origin === "problem" ? "watch" : origin === "meeting" ? "meeting" : null;
export { actorOf as handlerOfOrigin };

type LedgerNote = { event: string; actor: Handler | "situation"; verdict?: Verdict | null; by?: string | null; runId?: string | null; changeId?: string | null; reason?: string | null };
async function writeHandling(app: App, channel: string, h: LedgerNote, decision: HandlingDecision | null) {
  await run(app.db, `insert into handled_messages(channel,message_id,rule,run_id,at,actor,decision,change_id,reason,verdict) values(?,?,?,?,?,?,?,?,?,?)
    on conflict(channel,message_id) do update set actor = excluded.actor, verdict = excluded.verdict, decision = excluded.decision, change_id = coalesce(excluded.change_id, change_id),
      run_id = coalesce(excluded.run_id, run_id), reason = coalesce(excluded.reason, reason), at = excluded.at`,
    channel, h.event, h.by ?? "", h.runId ?? null, now(), h.actor, decision, h.changeId ?? null, h.reason ? truncate(h.reason, 300) : null, h.verdict ?? null);
}

/** A path noted something from an event: what it decided, and the change or run it became. */
export async function noteHandling(app: App, h: LedgerNote & { decision: HandlingDecision; stage?: "deep" }) {
  if (!h.event) return;
  // 持续跟进沿用关注的回复键。认领和页面按 channel 读，数据页按 actor 区分入口。
  const actor = h.actor === "situation" ? "watch" : h.actor;
  await writeHandling(app, `handled:${actor}${h.stage ? `:${h.stage}` : ""}`, h, h.decision);
}

/** 只补结论。每条消息按入口、阶段和规则或关注分开记，保留已有的回复和让位记录。 */
export async function noteVerdict(app: App, h: { event: string; actor: VerdictEntry; stage: string; verdict: Verdict | null; runId?: string; by?: string }) {
  await writeHandling(app, `handled:${h.actor}:verdict:${h.stage}${h.by ? `:${h.by}` : ""}`, h, null);
}

/** A path stepped aside for an event: for whom, why. Once per path and event (the first reason stays). */
export async function noteYield(app: App, y: { event: string; actor: Handler; to: string; reason: string; runId?: string | null }) {
  if (!y.event) return;
  await run(app.db, "insert or ignore into handled_messages(channel,message_id,rule,run_id,at,actor,decision,reason) values(?,?,?,?,?,?,'yielded',?)",
    `yield:${y.actor}`, y.event, truncate(y.to, 120), y.runId ?? null, now(), y.actor, truncate(y.reason, 300));
}

type Row = { channel: string; message_id: string; rule: string; run_id: string | null; at: string; actor: string | null; decision: string | null; change_id: string | null; reason: string | null };
// 关掉模块仍能读以前的记录和名称。
const ruleRecords = () => registeredExtensions("ruleClaims")[0].handler;
const contextName = (app: App, id: string) => registeredExtensions("watchContexts")[0].handler.contextName(app, id);

function deliveryOf(rule: string, readOnly = rule.startsWith("read:")) {
  if (rule === "direct") return { actor: "direct" as const, readOnly: false, by: null };
  return { actor: "watch" as const, readOnly, by: readOnly ? rule.slice(5) : rule };
}

async function fromRow(app: App, r: Row): Promise<Handling | null> {
  const base = { runId: r.run_id, changeId: r.change_id, reason: r.reason, at: r.at };
  if (r.channel.startsWith("yield:")) {
    const actor = r.channel.slice(6) as Handler;
    return { ...base, actor, label: HANDLERS[actor] ?? actor, decision: "yielded", by: r.rule || null };
  }
  if (r.channel.startsWith("handled:")) {
    const actor = r.channel.slice(8).split(":", 1)[0] as Handler;
    return { ...base, actor, label: HANDLERS[actor] ?? actor, decision: (r.decision as HandlingDecision) ?? "noted", by: r.rule || null };
  }
  if (r.channel === "lark") {
    const d = deliveryOf(r.rule);
    const label = d.actor === "direct" ? HANDLERS.direct : `关注「${await contextName(app, d.by)}」`;
    return { ...base, actor: d.actor, label, decision: (r.decision as HandlingDecision) ?? (d.readOnly ? "read" : "taken"), by: d.by };
  }
  // 成员自己的规则交给他自己的关注，是他的事，不进这份记录。
  if (r.channel.startsWith("listen:") && await ruleRecords().own(app, r.rule)) return null;
  if (r.channel.startsWith("listen:")) return { ...base, actor: "rule", label: `规则「${await ruleRecords().name(app, r.rule)}」交给关注「${await contextName(app, r.channel.slice(7))}」`, decision: "handed", by: r.rule };
  if (r.channel === "listen-reply") return { ...base, actor: "watch", label: `关注「${await contextName(app, r.rule)}」`, decision: (r.decision as HandlingDecision) ?? "drafted", by: r.rule };
  if (r.channel.endsWith("-mention")) return { ...base, actor: "mention", label: HANDLERS.mention, decision: (r.decision as HandlingDecision) ?? "taken", by: null };
  // Delivery bookkeeping (a bot's first delivery of an event), not a handling.
  return null;
}

/**
 * Everything recorded about one event, oldest first: who took it, what it became, who stepped aside.
 * Indexed lookups (handled_messages by message id, rule claims by key); a handful of rows.
 */
export async function handlingOf(app: App, event: string | MessageQuery): Promise<Handling[]> {
  const id = typeof event === "string" ? event.replace(/^lark:/, "") : event.messageId;
  const key = typeof event === "string" ? `lark:${id}` : claimKey(event);
  // 分发认领和补记的结论不占处理记录的 40 个名额。
  const out = (await seqMap(await all<Row>(app.db, "select * from handled_messages where message_id = ? and channel not like 'handled:%:verdict:%' and channel not like 'claim:lark:%' order by at limit 40", id), (r) => fromRow(app, r))).filter((h): h is Handling => !!h);
  const rules = ruleRecords();
  // 处理记录把持续跟进的信号规则也列作规则，按原消息和 follow 两种键查。现状如此，统一见后续切片。
  for (const { ruleId, at, direct, fired } of await rules.history(app, key)) {
    if (direct) {
      if (!out.some(h => h.actor === "direct")) out.push({ actor: "direct", label: HANDLERS.direct, decision: "taken", by: null, runId: null, changeId: null, reason: null, at });
      continue;
    }
    const skipped = fired && /"action":"skip"/.test(fired.results);
    const decision = !fired ? "taken" : skipped ? "ignored" : handsOnReply(fired.results) ? "handed" : "acted";
    out.push({ actor: "rule", label: `规则「${await rules.name(app, ruleId)}」`, decision, by: ruleId,
      runId: null, changeId: null, reason: fired?.reason ? truncate(fired.reason, 200) : null, at });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

/**
 * The rule actions that put a message in the hands of something that answers it: an agent, a 关注, a
 * woken conversation. A rule that only forwarded it, told the owner, pulled the bot in or kept it did
 * something else with it and holds no reply.
 */
export const REPLY_ACTIONS = new Set(["agent", "watch", "context", "wake"]);
function handsOnReply(results: string) {
  try {
    return (JSON.parse(results) as { action?: string; ok?: boolean }[]).some((r) => r.ok !== false && REPLY_ACTIONS.has(r.action ?? ""));
  } catch {
    return false;
  }
}

/** The one answering this message, by REPLY_ORDER: the earliest path that took it (not only read it, noted it or did something else with it). */
export async function replyHolder(app: App, event: string | MessageQuery): Promise<Handling | null> {
  const taken = (await handlingOf(app, event)).filter((h) => h.decision !== "yielded" && h.decision !== "read" && h.decision !== "noted" && h.decision !== "ignored" && h.decision !== "acted" && REPLY_ORDER.includes(h.actor));
  return taken.sort((a, b) => REPLY_ORDER.indexOf(a.actor) - REPLY_ORDER.indexOf(b.actor))[0] ?? null;
}

/**
 * Whom `actor` steps aside for on this message: a path before it in REPLY_ORDER that took it. Null: it is
 * this one's. A rule that claimed the message and has not decided yet (`taken`) makes nobody step aside:
 * it may still decline, and the message would be left unanswered (有人找你 waits for it on its own,
 * mentions.ts).
 */
export async function yieldTo(app: App, actor: Handler | "situation", event: string | Handling | null): Promise<Handling | null> {
  const mine = REPLY_ORDER.findIndex(a => a === actor);
  if (mine < 0) return null;
  const h = typeof event === "string" ? await replyHolder(app, event) : event;
  if (!h || REPLY_ORDER.indexOf(h.actor) >= mine) return null;
  // 先选第一条，再看规则是不是 handed，不往下找第二条。现状如此，统一见后续切片。
  return h.actor === "rule" && h.decision !== "handed" ? null : h;
}

type Entry = MessageQuery["entry"];
type Lease = { actor: Entry; status: "waiting" | "held" | "done" | "released"; expiresAt: number };
type Candidate = { waitMs: number; waiting?: boolean; ruleIds?: string[] };
// 缺项表示这条到达路没看到，null 表示已经放弃或错过了这一批。两条路共用同一行。
type Candidates = Partial<Record<Entry, Candidate | null>>;
type ClaimRow = { actor: Entry; decision: Lease["status"]; rule: string; reason: string | null };
type Change = { offer: Candidates } | { entry: Entry; action: "finish" | "skip" | "release" | "reclaim"; ruleId?: string } | "mention";

export function singleReply(app: App) {
  return (rawModuleSection(app, "lark") as { replyClaim?: string } | undefined)?.replyClaim === "single";
}

const minute = 60_000;
// 判规则最多等 8 分钟，跟进等 5 分钟再加 2 分钟合批，关注帮你回复可按住批次 5 分钟。
// Agent 排队按实例上限，运行按默认空闲超时 10 分钟。直接回答在交给会话时结案。
const STAGE_MS = { direct: 0, rule: 8 * minute, situation: 7 * minute, watch: 5 * minute,
  mention: (4 + 8 + 5 + 3) * minute }; // 搜 @、规则、跟进、整理
async function mentionWindow(app: App, userId: string) {
  const { delayMinutes, timeoutMinutes } = await mentionSettings(app, userId);
  return { waitMs: minute * (delayMinutes + timeoutMinutes + app.config.notify.firstNudgeDelayMinutes) };
}

function leaseOf(app: App, entry: Entry, c: Candidate): Lease {
  const agent = entry === "mention" || entry === "direct" ? 0 : (app.config.agents.queueTimeoutMinutes + 10) * minute;
  return { actor: entry, status: entry === "direct" ? "done" : c.waiting ? "waiting" : "held",
    expiresAt: Date.now() + c.waitMs + STAGE_MS[entry] + agent };
}

/** 到期时答复还在路上，每次续这么久。运行安静结束后，后面的入口最多再等这么久。 */
const RENEW_MS = 10 * minute;

/**
 * 这个入口为这条消息起的运行还在排队或在跑（处理记录里有运行编号）。限额排队、同一个群排队都可能比
 * 认领的时间长，答复还会来。并进了别的运行、换了 AI 重跑的，看接着做的那一次。
 */
async function atWork(app: App, entry: Entry, messageId: string) {
  return !!await one(app.db, `select 1 from handled_messages h join runs r on r.id = h.run_id
    left join runs next on next.id = coalesce(json_extract(r.output, '$.steeredInto'), json_extract(r.output, '$.replacedBy'))
    where h.message_id = ? and h.actor = ? and h.channel like 'handled:%:verdict:%'
      and (r.status in ('queued','running') or next.status in ('queued','running')) limit 1`, messageId, entry);
}

const claimChannel = (userId: string) => `claim:lark:${userId}`;

// 在原行换人。at 保留第一次认领的时间，reason 只在释放后真的有人接手时标记一次。
async function changeLease(app: App, userId: string, messageId: string, change?: Change): Promise<Lease | null> {
  const channel = claimChannel(userId);
  const row = await one<ClaimRow>(app.db, "select actor,decision,rule,reason from handled_messages where channel=? and message_id=?", channel, messageId);
  const data = row ? JSON.parse(row.rule) as { candidates: Candidates; expiresAt: number; declined?: Partial<Record<Entry, string[]>> } : null;
  const before: Lease | null = row && data ? { actor: row.actor, status: row.decision, expiresAt: data.expiresAt } : null;
  if (before?.status === "done") return before;
  const expired = before && before.status !== "released" && before.expiresAt <= Date.now();
  if (!change && !expired) return before;
  if (!change) return withinTx(app.db, () => changeLease(app, userId, messageId, { offer: {} }));
  const candidates = data?.candidates ?? {};
  const previous = before?.actor;
  let declined = data?.declined;
  let extend = false;
  const working = expired && await atWork(app, before.actor, messageId);
  if (expired && !working) {
    candidates[before.actor] = null;
    if (declined) delete declined[before.actor];
  }
  let finish = false;
  if (change === "mention") {
    if (row && !("mention" in candidates)) candidates.mention = await mentionWindow(app, userId);
  } else if ("offer" in change) {
    for (const entry of CLAIM_ORDER) {
      const offer = change.offer[entry];
      if (!offer) continue;
      if (!(entry in candidates)) candidates[entry] = offer;
      else if (offer.ruleIds?.length) {
        // 快规则先找到消息，常规采集随后可能命中别的规则。已经放弃的那几条不再参与。
        const current = candidates[entry];
        const passed = declined?.[entry];
        const fresh = offer.ruleIds.filter(id => !passed?.includes(id) && !current?.ruleIds?.includes(id));
        if (!fresh.length || (!current && !passed)) continue;
        candidates[entry] = { waitMs: Math.max(current?.waitMs ?? 0, offer.waitMs),
          waiting: !!current?.waiting || offer.waiting, ruleIds: [...(current?.ruleIds ?? []), ...fresh] };
        if (entry === previous) extend = true;
      }
    }
  } else if (change.action === "reclaim") {
    // 到期没人接，或失败放掉后又重试：没人拿着才拿回来。
    if (before?.status !== "released") return before;
    candidates[change.entry] = { waitMs: 0 };
    if (declined) delete declined[change.entry];
    extend = true;
  } else {
    const { entry, action, ruleId } = change;
    const c = candidates[entry];
    if (c && (action === "skip" || entry === previous || (ruleId && c.ruleIds?.includes(ruleId)))) {
      if (action === "finish") finish = true;
      else if (ruleId && c.ruleIds?.includes(ruleId)) {
        declined ??= {};
        (declined[entry] ??= []).push(ruleId);
        c.ruleIds = c.ruleIds.filter(id => id !== ruleId);
        if (!c.ruleIds.length) candidates[entry] = null;
      } else if (!ruleId || !c.ruleIds) {
        candidates[entry] = null;
        if (declined) delete declined[entry];
      }
    }
  }
  const actor = CLAIM_ORDER.find(entry => candidates[entry]);
  if (!before && !actor) return null;
  let lease: Lease;
  if (!actor) lease = { ...before!, status: "released" };
  else if (before && actor === previous && !extend) lease = finish ? { ...before, status: "done" } : working ? { ...before, expiresAt: Date.now() + RENEW_MS } : before;
  else lease = leaseOf(app, actor, candidates[actor]!);
  const rule = JSON.stringify({ candidates, expiresAt: lease.expiresAt, declined });
  if (row?.decision === lease.status && row.rule === rule && row.actor === lease.actor) return before;
  const takeover = previous && actor && actor !== previous && !candidates[previous];
  if (row) await run(app.db, "update handled_messages set actor=?, decision=?, rule=?, reason=? where channel=? and message_id=?",
    lease.actor, lease.status, rule, takeover ? "handoff" : row.reason, channel, messageId);
  else await run(app.db, "insert into handled_messages(channel,message_id,at,actor,decision,rule) values(?,?,?,?,?,?)",
    channel, messageId, now(), lease.actor, lease.status, rule);
  if (before && (previous !== lease.actor || before.status !== lease.status)) await app.events.emit("reply-claim", messageId);
  return lease;
}

export async function claimMessage(app: App, userId: string, messageId: string, facts: {
  direct?: boolean; rule?: Candidate; situation?: Candidate; watchMs?: number | null; mention?: boolean;
}) {
  const offer: Candidates = {};
  if (facts.direct) offer.direct = { waitMs: 0 };
  if (facts.rule) offer.rule = facts.rule;
  if (facts.situation) offer.situation = facts.situation;
  if (facts.watchMs != null) offer.watch = { waitMs: facts.watchMs };
  if (facts.mention) offer.mention = await mentionWindow(app, userId);
  if (Object.keys(offer).length) return withinTx(app.db, () => changeLease(app, userId, messageId, { offer }));
}

export async function replyCounts(app: App, userId: string) {
  const end = Date.now();
  const counts = (await one<{ claims: number; handoffs: number }>(app.db, `select count(*) as claims, count(case when reason='handoff' then 1 end) as handoffs
    from handled_messages where channel=? and at between ? and ?`, claimChannel(userId), new Date(end - 7 * 86400_000).toISOString(), new Date(end).toISOString()))!;
  return { claims7d: counts.claims, handoffs7d: counts.handoffs };
}

/** 只查调用方要看的记录。按人配置的群关注、整条消息的投递记录和处理记录可以同时有结果。 */
export function messageClaims(app: App, q: MessageQuery) {
  const { chatId, userId, messageId, entry } = q;
  const key = claimKey(q);
  async function change(action: Change) {
    if (userId && q.channel === "lark" && singleReply(app)) await withinTx(app.db, () => changeLease(app, userId, messageId, action));
  }
  const claims = {
    messageId,
    async lease() { return userId && q.channel === "lark" && singleReply(app) ? await changeLease(app, userId, messageId) : null; },
    async blocked(): Promise<boolean> {
      const lease = await this.lease();
      return !!lease && (lease.actor !== entry || lease.status === "released");
    },
    async finish() { await change({ entry, action: "finish" }); },
    async release(ruleId?: string) { await change({ entry, action: "release", ruleId }); },
    async skip() { await change({ entry, action: "skip" }); },
    /** 要答了：没人拿着的先拿回来。真有别的入口接手才返回它的名字，这时要让开。 */
    async reclaim(): Promise<string | null> {
      if ((await claims.lease())?.status === "released") await change({ entry, action: "reclaim" });
      const lease = await claims.lease();
      return lease && lease.actor !== entry ? HANDLERS[lease.actor] : null;
    },
    async offerMention() { await change("mention"); },
    async addressed() { return ruleRecords().addressed(app, key); },
    async claimedByRule() { return ruleRecords().claimedByRule(app, key); },
    async rule() { return ruleRecords().ruleClaim(app, key, chatId ? `chat:${chatId}` : null, q.since ?? null); },
    async situation() {
      // 关掉持续跟进后仍按库里已有的运行状态判断是否要等。现状如此，统一见后续切片。
      const round = chatId && userId && await registeredExtensions("situationClaim")[0].handler(app, userId, chatId, key);
      return round ? { actor: "situation" as const, ...round } : null;
    },
    async watched() { return !!chatId && await seqSome(extensions("watchContexts"), w => w.chatListened(app, chatId)); },
    async replyContext(): Promise<string | null> {
      if (!chatId || !userId) return null;
      return (await seqFlatMap(extensions("watchContexts"), w => w.contextsOfChat(app, chatId, userId))).find(c => c.knobs.reply !== "none")?.id ?? null;
    },
    async delivery() {
      // 有人找你沿用 SQL 的 LIKE，历史记录按字面前缀。现状如此，统一见后续切片。
      const row = await one<{ rule: string; reading: number }>(app.db,
        "select rule, rule like 'read:%' as reading from handled_messages where channel = ? and message_id = ?", q.channel, q.messageId);
      return row ? deliveryOf(row.rule, !!row.reading) : null;
    },
    async holder() { return replyHolder(app, q); },
    async yieldTo() {
      const lease = await this.lease();
      if (!lease) return yieldTo(app, q.entry, await this.holder());
      if (lease.actor === entry || lease.status === "released") return null;
      return { actor: lease.actor, label: HANDLERS[lease.actor], decision: "taken" as const };
    },
    async toldOwner() {
      // 只看关注和规则的回复或草稿，含 listen-reply。现状如此，统一见后续切片。
      return (await handlingOf(app, q)).find(h => (h.actor === "watch" || h.actor === "rule") && (h.decision === "replied" || h.decision === "drafted")) ?? null;
    },
  };
  return claims;
}

type GroupReply = { messageId: string; chatId: string; userId: string; ruleId: string };
/** 谁已经在答这条，或者自己接下（返回 null）：接下就记一行，别的成员的规则不再回，同一条规则可以反复问。 */
async function answeredBy(app: App, q: GroupReply): Promise<string | null> {
  const host = messageClaims(app, { channel: "lark", messageId: q.messageId, chatId: q.chatId, entry: "mention", userId: (await hostAccount(app)).userId });
  if (await host.addressed()) return HANDLERS.direct;
  const lease = await host.lease(), taken = singleReply(app) ? lease && lease.status !== "released" ? lease.actor : null : (await host.holder())?.actor;
  if (taken) return HANDLERS[taken];
  // 他自己的关注在管这个群，或者有人的“有人找你”接了这条。
  if (await messageClaims(app, { channel: "lark", messageId: q.messageId, chatId: q.chatId, entry: "mention", userId: q.userId }).replyContext()) return HANDLERS.watch;
  if (await one(app.db, "select 1 from handled_messages where message_id = ? and channel like 'lark-mention%' limit 1", q.messageId)) return HANDLERS.mention;
  await run(app.db, "insert into handled_messages(channel,message_id,rule,at) values('own-reply',?,?,?) on conflict do nothing", q.messageId, q.ruleId, now());
  return (await one<{ rule: string }>(app.db, "select rule from handled_messages where channel = 'own-reply' and message_id = ?", q.messageId))!.rule === q.ruleId ? null : HANDLERS.rule;
}

/** 某人自己的规则想由机器人在群里回这条消息：为什么不能，null 是可以。规则要还能用，他要还在群里，别人都没接。 */
export async function groupReplyStop(app: App, q: GroupReply): Promise<string | null> {
  const stop = await ruleRecords().ownStop(app, q.ruleId);
  if (stop) return stop;
  if (!(await readerChats(app, q.userId, { fresh: true })).has(q.chatId)) return "你已经不在这个群里了";
  const by = await answeredBy(app, q);
  return by && `这条已经有人在答：${by}`;
}
/** 真要发的那一刻再问一次，中间可能过了很久。不是自己的规则起的运行没有这一问。 */
export async function ownReplyStop(app: App, job: Pick<Run, "input" | "id">): Promise<string | null> {
  const { ownReply, rule } = job.input as { ownReply?: { messageId: string; chatId: string }; rule?: { id: string } };
  return ownReply ? await groupReplyStop(app, { ...ownReply, userId: await runBeneficiary(app, job.id), ruleId: rule!.id }) : null;
}

/** 同一次快看或分诊只能为仍归这个入口的消息出卡。 */
export function replyBatch<T extends { id: string }>(app: App, userId: string, entry: Entry, messages: T[], ruleId?: string) {
  const claims = singleReply(app) ? messages.map(m =>
    messageClaims(app, { channel: "lark", messageId: m.id, entry, userId })) : [];
  return {
    async blocked() { return seqSome(claims, c => c.blocked()); },
    async available() { return claims.length ? await seqFilter(messages, async (_, i) => !await claims[i].blocked()) : messages; },
    async finish() { for (const claim of claims) await claim.finish(); },
    async release() { for (const claim of claims) await claim.release(ruleId); },
  };
}

/** 合并到规则会话的每个触发消息仍有自己的认领。 */
export async function ruleRunClaims(app: App, job: Pick<Run, "input" | "id">) {
  // 每个人自己的规则不参加这台机器主人的认领，发之前另问（ownReplyStop）。
  if (!job.input.rule || (job.input.rule as { own?: boolean }).own || !singleReply(app)) return [];
  const { triggers, silent } = job.input as { triggers?: { messageId: string | null }[]; silent?: { messageId?: string } };
  const userId = await runBeneficiary(app, job.id);
  return seqFlatMap<{ messageId?: string | null }, ReturnType<typeof messageClaims>[]>(triggers ?? (silent ? [silent] : []), async t => {
    if (!t.messageId) return [];
    const claims = messageClaims(app, { channel: "lark", messageId: t.messageId, userId, entry: "rule" });
    return await claims.lease() ? [claims] : [];
  });
}

const DECISION: Record<HandlingDecision, string> = { replied: "回复了", drafted: "起草了回复", noted: "记成了变化", ignored: "判断不用管", handed: "交给了别处", acted: "做了别的动作（转发、通知这类），没有接手回复", taken: "接手了", read: "只读了", yielded: "让开了" };
/** A few short lines for a person or an agent: “关注「项目 A」接手了；跟进记成了变化 ic…；有人找你让开了（因为…）”. */
export async function handlingText(app: App, event: string, limit = 6, except: Handler[] = []): Promise<string> {
  const list = (await handlingOf(app, event)).filter((h) => !except.includes(h.actor)).slice(-limit);
  return list.map((h) => `${h.label}${DECISION[h.decision] ?? h.decision}${h.changeId ? `（变化 ${h.changeId}）` : ""}${h.decision === "yielded" && h.by ? `，因为${h.by}已经在处理` : ""}${h.reason ? `：${h.reason}` : ""}`).join("；");
}

export type QuietRow = { message_id: string; actor: VerdictEntry; rule: string; run_id: string | null; at: string; chat_id: string; chat_name: string | null; sender_name: string; content: string; create_ms: number; source_id: string | null; line: number | null };
/** 判成“不用管”、别的入口也没提醒没答的消息，新判的在前。一条消息经过几个入口就有几行。 */
export const quietRows = (app: App, q: { since: string } | { messageId: string }) => all<QuietRow>(app.db,
  `select h.message_id, h.actor, h.rule, h.run_id, h.at, m.chat_id, l.name chat_name, m.sender_name, m.content, m.create_ms, m.source_id, m.line
    from handled_messages h join lark_messages m on m.message_id = h.message_id left join lark_cursors l on l.chat_id = m.chat_id
    where h.verdict = 'quiet' and h.channel like 'handled:%' and ${"messageId" in q ? "h.message_id = ?" : "h.at >= ?"}
      and not exists (select 1 from handled_messages o where o.message_id = h.message_id and o.verdict in ('notify','answered','owner'))
    order by h.at desc`, "messageId" in q ? q.messageId : q.since);

/** 聊天材料里这几行各是哪条消息，按行号排。 */
const messageLines = (app: App, sourceId: string, from: number, to: number, limit: number) =>
  all<{ line: number; message_id: string }>(app.db, `select line, message_id from lark_message_lines where source_id = ? and line between ? and ?
    union select line, message_id from lark_messages where source_id = ? and line between ? and ? order by line limit ?`, sourceId, from, to, sourceId, from, to, limit);

/** 从不打扰本人到要本人定。深查另记自己的结论，交出去的那一步不算。 */
const CONCLUDED = { quiet: "不用管", notify: "已提醒本人", answered: "已回复", owner: "等本人定" };
/**
 * 规则、关注、持续跟进和有人找你已经给过结论的行，写成“L12–L15 不用管；L18 已提醒本人”，没有就是空的。
 * 只取替这个人运行时下的结论，一条消息有几个时取最要紧的。`only` 是这个副本要读的行。
 */
export async function verdictsOfLines(app: App, sourceId: string, from: number, to: number, userId: string, only?: number[]): Promise<string> {
  const lines = (await messageLines(app, sourceId, from, to, 400)).filter(l => !only || only.includes(l.line));
  const order = Object.keys(CONCLUDED), best = new Map<string, number>();
  for (const r of await all<{ message_id: string; verdict: string }>(app.db, `select h.message_id, h.verdict from handled_messages h join runs r on r.id = h.run_id
    where h.verdict is not null and r.user_id = ? and h.message_id in (select message_id from lark_message_lines where source_id = ? and line between ? and ?
      union select message_id from lark_messages where source_id = ? and line between ? and ?)`, userId, sourceId, from, to, sourceId, from, to)) {
    const rank = order.indexOf(r.verdict);
    if (rank > (best.get(r.message_id) ?? -1)) best.set(r.message_id, rank);
  }
  const spans: { from: number; to: number; rank: number }[] = [];
  let open = false;
  for (const { line, message_id } of lines) {
    const rank = best.get(message_id), last = spans.at(-1);
    if (rank === undefined) open = false;
    else if (open && last!.rank === rank) last!.to = line;
    else { spans.push({ from: line, to: line, rank }); open = true; }
  }
  return spans.map(s => `L${s.from}${s.to > s.from ? `–L${s.to}` : ""} ${Object.values(CONCLUDED)[s.rank]}`).join("；");
}

/**
 * For read_source on a chat: the lines between `from` and `to` whose message someone handled, each with
 * what became of it (“L12 关注「项目 A」接手了；跟进记成了变化 ic…”). At most `limit` lines; "" when none.
 */
export async function handlingOfLines(app: App, sourceId: string, from: number, to: number, limit = 8): Promise<string> {
  const lines = await messageLines(app, sourceId, from, to, 400);
  if (!lines.length) return "";
  const ids = [...new Set(lines.map((l) => l.message_id))];
  const marks = ids.map(() => "?").join(",");
  const had = new Set([
    ...(await all<{ message_id: string }>(app.db, `select distinct message_id from handled_messages where message_id in (${marks}) and channel not like 'lark-bot%' and channel not like 'handled:%:verdict:%' and channel not like 'claim:lark:%'`, ...ids)).map((r) => r.message_id),
    ...(await ruleRecords().claimedKeys(app, ids.map(id => `lark:${id}`))).map(key => key.slice(5)),
  ]);
  const out: string[] = [];
  for (const l of lines) {
    if (out.length >= limit) break;
    if (!had.has(l.message_id)) continue;
    const text = await handlingText(app, l.message_id, 4);
    if (text) out.push(`L${l.line} ${text}`);
    had.delete(l.message_id);
  }
  return out.join("\n");
}

/** How many times paths stepped aside on the events behind these changes, with who and why (the timeline's 让开). */
export async function yieldsOf(app: App, events: string[], limit = 20): Promise<{ event: string; actor: Handler; label: string; to: string; reason: string; at: string }[]> {
  const ids = [...new Set(events.map((e) => e.replace(/^lark:/, "")))].slice(0, 100);
  if (!ids.length) return [];
  return (await all<Row>(app.db, `select * from handled_messages where message_id in (${ids.map(() => "?").join(",")}) and channel like 'yield:%' order by at desc limit ?`, ...ids, limit))
    .map((r) => ({ event: r.message_id, actor: r.channel.slice(6) as Handler, label: HANDLERS[r.channel.slice(6) as Handler] ?? r.channel.slice(6), to: r.rule, reason: r.reason ?? "", at: r.at }));
}
