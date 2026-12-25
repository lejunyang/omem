import { seqMap, seqSome } from "../../core/seq.ts";
import { intakeEnabled } from "./enabled.ts";
import type { App } from "../../core/app.ts";
import { all, one, run as sql } from "../../core/db.ts";
import { noteYield } from "../../kernel/runs/handling.ts";
import { noteLadderHeld, sharedLadder } from "../../kernel/runs/ladder.ts";
import { personalSpaceId } from "../../core/users.ts";
import { writtenBy } from "../../kernel/identity/chat-readers.ts";
import { now, truncate } from "../../core/util.ts";
import { addRunEvent, cancelRun, createRun, queuedInLane, updateQueuedRun, type Run, type RunContext } from "../../kernel/agent/run/runs.ts";
import { addMessage } from "../../kernel/agent/session/threads.ts";
import { probesText, type ProbeResult } from "../rules/probes/probes.ts";
import { noteLookVerdict } from "../../kernel/agent/first-look/first-look-claims.ts";
import { DEST_TEXT, firstSentText, unfinishedText, type Delivered, type FirstLookInput, type LookMessage, type Outcome } from "../../kernel/agent/first-look/first-look.ts";
import { watchChannel } from "./channel-points.ts";
import { contextOfConversation, getContext, LISTEN_CHANNEL, type ListenContext } from "./listen.ts";
import { briefText } from "./watch-trial.ts";
import { listenRunInput } from "./listen-member.ts";
import { markTriaged, pullFromTriage, TRIAGE_KIND, watchBatchLimit } from "./listen-triage.ts";

/**
 * A 「关注」 with the fast path on (knob `firstLook`, docs/v2/loops/first-look.md). Its messages still join the
 * batch as before (lark-watch.ts routeWatchedMessages), and each also queues a first look that does not
 * wait for the batch window: messages of the same group arriving within LISTEN_MERGE_MS are looked at
 * together (one queued first look per 关注 and group takes the newcomers; one already running is not
 * joined — what comes meanwhile waits for the next). The first look screens them first (prefilterBatch,
 * skipped without a decision model), then the probes, then the fast model:
 *
 * - answered / owner / quiet: the messages leave the batch (a batch left empty is cancelled), and a note in the
 *   关注's conversation says what was answered and where (quiet: that nothing needed doing, nothing sent);
 * - escalate: what the probes and the first look found joins the batch as a message of its own, and the
 *   batch runs now (its own handling and reply mode, unchanged).
 *
 * Only one answers: while the first look works its batch is held back (HOLD_MS at most), and let go it
 * still waits for the next look queued on its later messages (dueOf); a batch that
 * started on these messages anyway (a restart, a 关注 with a window shorter than the look) has them, and
 * the first look steps aside (core/handling.ts noteYield) instead of answering too. It also steps aside
 * when the chat was answered since these messages came in (a reply of omem's went out there, say a draft
 * the owner just sent, or the owner wrote there themselves), or while a draft of this 关注's for the chat
 * still waits for the owner: the batch knows what was said or drafted, a second answer would not.
 *
 * It runs as the person whose 关注 it is (a member's: his spaces and account sources, listen-member.ts). A
 * group in several people's 关注 has its messages in the group's triage (listen-triage.ts): the look holds
 * that like a batch, takes its 关注's messages out of it when it answers them, and moves them into its batch
 * when it escalates.
 */
export const LISTEN_MERGE_MS = 20_000;
const HOLD_MS = 5 * 60_000;

const laneOf = (contextId: string, chatId: string) => `firstlook:listen:${contextId}:${chatId}`;

/**
 * First looks a 关注 ran today: its `perDay` counts these too. One that stepped aside before looking (the
 * batch already had the messages, the chat was answered meanwhile, the screening found nothing to look
 * at) cost no fast model and does not count: in a busy group those were most of them.
 */
export async function looksToday(app: App, contextId: string) {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  return (await one<{ n: number }>(app.db, "select count(*) n from runs where kind = 'first-look' and (lane like ? or lane in (select conversation_id from situation_instances where context_id = ?)) and created_at >= ? and json_extract(output, '$.skipped') is null", `firstlook:listen:${contextId}:%`, contextId, start.toISOString()))?.n ?? 0;
}

/**
 * A message routed to a 关注 with the fast path on: into the queued first look of its group, or a new one.
 * `addressed` (it @s the owner or the bot): past the day's `perDay` all the same, as its batch is.
 */
export async function queueListenLook(app: App, c: ListenContext, chat: { id: string; name: string }, m: LookMessage, opts: { addressed?: boolean } = {}): Promise<string | null> {
  if (!intakeEnabled()) return null;
  if (!c.knobs.firstLook || !c.conversationId) return null;
  const lane = laneOf(c.id, chat.id);
  const waiting = await queuedInLane(app, lane, "first-look");
  if (waiting) {
    const messages = [...((waiting.input.messages as LookMessage[] | undefined) ?? []), m].slice(-20);
    if (await updateQueuedRun(app, waiting.id, { input: { ...waiting.input, messages } })) return waiting.id;
  }
  if (!opts.addressed && await looksToday(app, c.id) >= c.knobs.perDay) {
    await noteLadderHeld(app, c.userId, "quick");
    return null;
  }
  const input: FirstLookInput & ReturnType<typeof listenRunInput> = {
    source: "listen",
    userId: c.userId,
    ...listenRunInput(app, c.userId),
    chat: { id: chat.id, name: chat.name, kind: "group" },
    messages: [m],
    brief: [c.note ? `关注的目的：${c.note}` : "", briefText(c)].filter(Boolean).join("\n"),
    probes: c.knobs.probes ?? [],
    to: c.knobs.firstTo ?? app.config.firstLook.to,
    direct: c.knobs.reply === "auto" && c.chats.includes(chat.id),
    listen: { contextId: c.id, conversationId: c.conversationId, name: c.name },
  };
  return (await createRun(app, {
    kind: "first-look",
    spaceId: c.spaceId ?? personalSpaceId(c.userId),
    title: truncate(`帮你回复（关注「${c.name}」）：${m.text.replace(/\s+/g, " ")}`, 80),
    input,
    lane,
    notBefore: new Date(Date.now() + LISTEN_MERGE_MS).toISOString(),
    userId: c.userId,
  })).id;
}

type Row = { id: string; text: string; meta: string; run_id: string | null; status: string | null; kind: string | null };
/** The 关注 conversation's row of each Feishu message, with the batch it is in. */
async function rowsOf(app: App, conversationId: string, messages: LookMessage[]) {
  return seqMap(messages, async (m) => ({
    m,
    row: await one<Row>(app.db, "select x.id, x.text, x.meta, x.run_id, r.status, r.kind from messages x left join runs r on r.id = x.run_id where x.conversation_id = ? and json_extract(x.meta, '$.externalId') = ? order by x.created_at desc limit 1", conversationId, m.id) ?? null,
  }));
}

/** Batches held back while a first look works, with when each was due. */
export type Held = { id: string; notBefore: string | null }[];

async function holdBatches(app: App, left: Awaited<ReturnType<typeof rowsOf>>): Promise<Held> {
  const held: Held = [];
  for (const id of new Set(left.map((x) => x.row?.run_id).filter((x): x is string => !!x))) {
    const r = await one<{ status: string; not_before: string | null }>(app.db, "select status, not_before from runs where id = ?", id);
    if (r?.status !== "queued") continue;
    if (await updateQueuedRun(app, id, { notBefore: new Date(Date.now() + HOLD_MS).toISOString() })) held.push({ id, notBefore: r.not_before });
  }
  return held;
}

export async function prepareListen(ctx: RunContext, input: FirstLookInput): Promise<{ done: Record<string, unknown> } | { messages: LookMessage[]; held: Held; prefilter?: string }> {
  const { app } = ctx;
  const l = input.listen!;
  const c = await getContext(app, l.contextId);
  if (!c || c.status !== "active" || !c.knobs.firstLook) return { done: { skipped: "关注已经停下，或关掉了帮你回复：交回这一批照常处理" } };
  const rows = await rowsOf(app, l.conversationId, input.messages);
  const shared = await sharedLadder(app, c.userId);
  const taken = rows.filter(({ row }) => (row?.kind === "ask" || (shared && row?.kind === TRIAGE_KIND)) && (row.status === "running" || row.status === "done"));
  for (const x of taken) await noteYield(app, { event: x.m.id, actor: "watch", to: "关注的这一批", reason: "这一批已经开始处理这条，帮你回复让开", runId: ctx.run.id });
  const left = rows.filter((x) => !taken.includes(x));
  if (!left.length) return { done: { skipped: "这几条已经由关注的这一批在处理" } };
  const answered = await answeredMeanwhile(app, input, left.map((x) => x.m), ctx.run.createdAt);
  if (answered) {
    await yieldAnswered(app, ctx.run.id, left.map((x) => x.m), answered);
    return { done: { skipped: `${answered}：交回这一批` } };
  }
  const batch = left.filter((x) => x.row).map((x) => ({ id: x.row!.id, text: x.row!.text, meta: JSON.parse(x.row!.meta) as Record<string, unknown> }));
  const channel = batch.length ? watchChannel("lark") : null;
  let skipped: string | null = null;
  let held: Held | undefined;
  if (channel?.prefilter) {
    // 共用阶梯时，从轻判开始就扣住批次。到每日上限、关闭预筛等情形仍由批次自己处理。
    skipped = await channel.prefilter(app, l.conversationId, batch, ctx.signal, {
      ref: ctx.run.id, reason: (text) => ctx.event("status", { text }),
      ...(shared ? { screening: async () => { held = await holdBatches(app, left); } } : {}),
    });
  } else if (batch.length && !batch.some((m) => m.meta.addressed)) {
    const context = await contextOfConversation(app, l.conversationId);
    if (context) skipped = await watchBatchLimit(app, context, l.conversationId, "quick");
  }
  if (skipped) {
    if (held) await skipBatch(app, ctx.run, input, left.map(x => x.m), held, skipped);
    ctx.event("status", { text: `预筛：不用看（${skipped}）${held ? "" : "，这一批照常"}` });
    return { done: { prefiltered: skipped, skipped: `预筛：${skipped}` } };
  }
  if (held) await markTriaged(app, batch, ctx.run.id);
  return { messages: left.map((x) => x.m), held: held ?? await holdBatches(app, left), ...(batch.length ? { prefilter: "看过，要看" } : {}) };
}

const DRAFT_WAITS_MS = 24 * 3600_000;
/**
 * Why a first look on these messages would be a second answer, or null: since they came in a reply went
 * into the chat (omem's, or the owner's own words), or a draft of this 关注's for the chat still waits.
 * `since`: when this look was queued, on this machine's clock (lark_sent.at is too); the owner's own
 * messages are compared on Feishu's clock, with the messages' own times.
 */
export async function answeredMeanwhile(app: App, input: FirstLookInput, messages: LookMessage[], since: string): Promise<string | null> {
  const chat = input.chat?.id, l = input.listen;
  if (!chat || !l) return null;
  const said = await chatAnsweredSince(app, input.userId, chat, messages, since);
  if (said) return said;
  const draftSince = new Date(Date.now() - DRAFT_WAITS_MS).toISOString();
  // A watch draft may be posted directly or as a question.
  if (await one(app.db, `select 1 from card_interactions where status = 'open' and purpose = 'watch-draft' and conversation_id = ?
    and json_extract(payload, '$.chatId') = ? and created_at >= ?
    union all select 1 from asks a join card_interactions c on c.purpose = 'ask' and json_extract(c.payload, '$.askId') = a.id
    where a.status = 'pending' and json_extract(a.context, '$.handler') = 'watch-draft' and c.status = 'open' and c.conversation_id = ?
    and json_extract(c.payload, '$.chatId') = ? and c.created_at >= ? limit 1`, l.conversationId, chat, draftSince, l.conversationId, chat, draftSince)) return "这个群还有一条等本人确认的草稿";
  return null;
}

/**
 * A reply that went into the chat after these messages: omem's answer since `since` (this machine's
 * clock, as lark_sent.at is), or the own words of whom it is for (Feishu's clock, against the messages' own times).
 */
export async function chatAnsweredSince(app: App, userId: string, chat: string, messages: LookMessage[], since: string): Promise<string | null> {
  if (await one(app.db, "select 1 from lark_sent where chat_id = ? and purpose = 'answer' and at >= ? limit 1", chat, since)) return "这几条之后已经有回复发进了这个群";
  const ids = messages.map((m) => m.id);
  const last = ids.length ? (await one<{ ms: number | null }>(app.db, `select max(create_ms) ms from lark_messages where message_id in (${ids.map(() => "?").join(",")})`, ...ids))?.ms : null;
  const theirs = await writtenBy(app, userId);
  if (last && await one(app.db, `select 1 from lark_messages where chat_id = ? and ${theirs.sql} and create_ms > ? limit 1`, chat, ...theirs.args, last)) return "这几条之后本人已经在群里回了";
  return null;
}

/** The batch has these: the first look says why it stepped aside. */
export async function yieldAnswered(app: App, runId: string, messages: LookMessage[], why: string) {
  for (const m of messages) await noteYield(app, { event: m.id, actor: "watch", to: "关注的这一批", reason: `${why}，帮你回复让开，由这一批接着判断`, runId });
}

/** How long a batch stays back for a first look already queued on some of its messages, past that look's own start. */
const LOOK_LEAD_MS = 15_000;

/**
 * When a batch held back for a first look may run: when it was due, unless another look of this 关注 is
 * queued on some of its messages (they came while this one looked). That look goes first, a little
 * past its own start, and holds the batch in its turn; else each burst's later messages went to the
 * batch, the first look only ever got the first of them.
 */
async function dueOf(app: App, input: FirstLookInput, batchId: string, was: string | null) {
  const due = was ?? now();
  const l = input.listen;
  if (!l) return due;
  const waiting = await all<{ not_before: string | null; input: string }>(app.db, "select not_before, input from runs where kind = 'first-look' and status = 'queued' and lane like ?", `firstlook:listen:${l.contextId}:%`);
  let lead = 0;
  for (const w of waiting) {
    const ids = ((JSON.parse(w.input) as { messages?: LookMessage[] }).messages ?? []).map((m) => m.id);
    if (!ids.length || !await one(app.db, `select 1 from messages where conversation_id = ? and run_id = ? and json_extract(meta, '$.externalId') in (${ids.map(() => "?").join(",")}) limit 1`, l.conversationId, batchId, ...ids)) continue;
    lead = Math.max(lead, Math.max(Date.now(), Date.parse(w.not_before ?? "") || 0) + LOOK_LEAD_MS);
  }
  return lead > Date.parse(due) ? new Date(lead).toISOString() : due;
}

/** Held batches go back to when they were due (or wait for the next first look on them, dueOf). */
export async function release(app: App, held: Held, input: FirstLookInput) {
  for (const h of held) await updateQueuedRun(app, h.id, { notBefore: await dueOf(app, input, h.id, h.notBefore) });
}

/** A batch that started on these messages meanwhile: its id, or null. */
export async function batchTook(app: App, input: FirstLookInput, messages: LookMessage[]): Promise<string | null> {
  const hit = (await rowsOf(app, input.listen!.conversationId, messages)).find((x) => x.row?.kind === "ask" && (x.row.status === "running" || x.row.status === "done"));
  return hit?.row?.run_id ?? null;
}

export async function yieldToBatch(app: App, runId: string, messages: LookMessage[], batchId: string) {
  for (const m of messages) await noteYield(app, { event: m.id, actor: "watch", to: `关注的这一批（${batchId}）`, reason: "帮你回复还没发，这一批已经开始处理这条，帮你回复让开", runId });
}

async function takeFromBatch(app: App, r: Run, input: FirstLookInput, selected: Awaited<ReturnType<typeof rowsOf>>, held: Held) {
  const rows = selected.filter((x) => x.row);
  const ids = new Set(rows.map((x) => x.row!.id));
  for (const batchId of new Set(rows.map((x) => x.row!.run_id).filter((x): x is string => !!x))) {
    const b = await one<{ status: string; input: string }>(app.db, "select status, input from runs where id = ?", batchId);
    if (b?.status !== "queued") continue;
    const bi = JSON.parse(b.input) as { messageIds?: string[] };
    const rest = (bi.messageIds ?? []).filter((id) => !ids.has(id));
    if (!rest.length) await cancelRun(app, batchId);
    else {
      const was = held.find((h) => h.id === batchId);
      await updateQueuedRun(app, batchId, { input: { ...bi, messageIds: rest }, notBefore: await dueOf(app, input, batchId, was?.notBefore ?? null) });
    }
  }
  for (const id of ids) await sql(app.db, "update messages set run_id = ? where id = ?", r.id, id);
  return ids;
}

export async function skipBatch(app: App, r: Run, input: FirstLookInput, messages: LookMessage[], held: Held, skipped: string) {
  const conversationId = input.listen!.conversationId;
  const ids = await takeFromBatch(app, r, input, await rowsOf(app, conversationId, messages), held);
  await addMessage(app, conversationId, "assistant", `（预筛跳过这 ${ids.size} 条：${skipped}）`, r.id, { replyTo: [...ids], prefiltered: true });
}

/** answered / owner / quiet: the messages are done with; they leave the batch, and the conversation says what came of them. */
export async function settle(app: App, r: Run, input: FirstLookInput, messages: LookMessage[], o: Outcome, d: Delivered, held: Held) {
  const l = input.listen!;
  const ids = await takeFromBatch(app, r, input, await rowsOf(app, l.conversationId, messages), held);
  const where = d.to === "none" ? "没有发出去" : `发到${DEST_TEXT[d.to]}`;
  const what = o.outcome === "owner" ? `把这几条交给本人定，${where}` : o.outcome === "quiet" ? "看过这几条，不用处理，没有发" : `已经答了这几条，${where}`;
  await addMessage(app, l.conversationId, "assistant", `（帮你回复${what}：${truncate(o.text || o.reason || "", 600)}）`, r.id, { replyTo: [...ids], firstLook: r.id });
  if (o.outcome === "owner") await noteLookVerdict(app, r, input, messages, o.outcome, { decision: "handed", reason: "帮你回复：要本人定" });
}

/**
 * escalate: what the probes and the first look found joins the batch (a message of its own, not the
 * owner's words), and the batch runs now — or a batch of its own when none is waiting.
 */
export async function escalate(app: App, r: Run, input: FirstLookInput, messages: LookMessage[], d: Delivered, held: Held, material: { outcome: Outcome; results: ProbeResult[] } | { requested: string }): Promise<{ runId: string | null; detail: string }> {
  const l = input.listen!;
  const requested = "requested" in material ? material.requested : null;
  const { receive } = await import("../../kernel/agent/session/inbox.ts");
  if (requested) {
    const context = await getContext(app, l.contextId);
    // The 关注 is still the one this look was started for: its person, its state, its conversation and its
    // groups (帮你回复 runs as the person whose 关注 it is).
    if (!context || context.userId !== input.userId || context.status !== "active" || (context.expiresAt && context.expiresAt <= now()) || context.conversationId !== l.conversationId || !input.chat || !context.chats.includes(input.chat.id)) return { runId: null, detail: "这个关注已停用或不再处理这个群" };
    const limit = await sharedLadder(app, context.userId) ? null : await watchBatchLimit(app, context, l.conversationId);
    if (limit) return { runId: null, detail: limit };
  }
  const o = "outcome" in material ? material.outcome : null;
  const results = "results" in material ? material.results : [];
  const text = [
    requested ?? `帮你回复看了这 ${messages.length} 条（${messages.map((m) => `飞书消息 ${m.id}`).join("、")}），要接着查。`,
    results.length ? `预查结果：\n${probesText(results, 2500)}` : "",
    !o ? "" : o.by === "model" ? `已经知道的：${o.text || "（没写）"}${o.evidence ? `\n依据：${o.evidence}` : ""}\n还要查：${o.next || "（没写）"}${o.reason ? `\n为什么还要查：${o.reason}` : ""}` : unfinishedText(o),
    d.withheld || d.to === "none" ? firstSentText(d) : `第一条消息已经发到${DEST_TEXT[d.to]}${requested ? "；群里仍照这个关注的回复方式处理" : "，告诉了还在查什么；你的结论照这个关注的回复方式发"}。`,
  ].filter(Boolean).join("\n\n");
  const res = await receive(app, { conversationId: l.conversationId, channel: LISTEN_CHANNEL, userId: input.userId, speaker: "帮你回复", text, meta: { firstLook: r.id, ...(requested ? { firstLookRequested: r.id } : {}), addressed: true, chatId: input.chat!.id }, mergeMs: 0, fixedWindow: true, runInput: listenRunInput(app, input.userId) });
  if (res.runId) {
    // Messages still waiting in the group's triage go with it: this 关注 handles them now.
    await pullFromTriage(app, l.conversationId, messages.map((m) => m.id), res.runId);
    await updateQueuedRun(app, res.runId, { notBefore: now() });
  }
  await release(app, held.filter((h) => h.id !== res.runId), input);
  return { runId: res.runId, detail: res.runId ? `交给关注的这一批，马上处理（${res.runId}）` : res.reply || "没有交出去" };
}

/** Tools a batch tells the owner something with. */
const TOLD_OWNER = ["notify", "ask_user"];

/**
 * The batch that took messages from a first look ended: what it found goes where the first look's card
 * went, so the card's 还在查 is followed up — the owner asked for it (接着查), or the first look said it
 * was still looking (escalate). An escalated one whose batch already said something itself (in Feishu,
 * a card, a notice to the owner) only has the card closed: those words are the follow-up.
 */
export async function deliverRequestedLooks(app: App, batch: Run, messages: { meta: Record<string, unknown> }[], answer: string | null) {
  if (!intakeEnabled()) return;
  const requested = new Set(messages.map((message) => message.meta.firstLookRequested).filter((id): id is string => typeof id === "string"));
  const escalated = new Set(messages.map((message) => message.meta.firstLook).filter((id): id is string => typeof id === "string" && !requested.has(id)));
  if (!requested.size && !escalated.size) return;
  const spoke = !!await one(app.db, "select 1 from lark_sent where run_id = ? limit 1", batch.id)
    || !!await one(app.db, "select 1 from card_interactions where run_id = ? limit 1", batch.id)
    || await seqSome(TOLD_OWNER, async (tool) => !!await one(app.db, "select 1 from run_events where run_id = ? and type = 'tool' and data like ? limit 1", batch.id, `%"title":"${tool}"%`));
  const { deliverDeep } = await import("../../kernel/agent/first-look/first-look.ts");
  for (const id of [...requested, ...escalated]) await deliverDeep(app, batch, requested.has(id) || !spoke ? answer : null, id).catch((error: Error) => addRunEvent(app, batch.id, "status", { text: `深查结论没发出去：${truncate(error.message, 120)}` }));
}

/** For the 关注 page: its recent first looks and how each went. */
export async function recentLooks(app: App, contextId: string, limit = 20) {
  return (await all<{ id: string; status: string; created_at: string; output: string | null }>(app.db, "select id, status, created_at, output from runs where kind = 'first-look' and (lane like ? or lane in (select conversation_id from situation_instances where context_id = ?)) order by created_at desc limit ?", `firstlook:listen:${contextId}:%`, contextId, limit))
    .map((x) => ({ id: x.id, status: x.status, at: x.created_at, outcome: (JSON.parse(x.output ?? "{}") as { outcome?: string }).outcome ?? null }));
}
