import { seqFind, seqMap } from "../../core/seq.ts";
import { intakeEnabled } from "./enabled.ts";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { larkBy } from "../../kernel/runs/run-trigger.ts";
import { noteLadderHeld, sharedLadder } from "../../kernel/runs/ladder.ts";
import { findSpace } from "../../core/spaces.ts";
import { listUsers, OWNER, personalSpaceId, userName } from "../../core/users.ts";
import { json, now, truncate } from "../../core/util.ts";
import { createRun, getRun, queuedInLane, runUser, updateQueuedRun, type RunContext } from "../../kernel/agent/run/runs.ts";
import { addMessage, findThread } from "../../kernel/agent/session/threads.ts";
import { contextOfConversation, type ListenContext } from "./listen.ts";
import { listenRunInput, memberRunBlock, noteSkip } from "./listen-member.ts";
import { briefText, noteBatchVerdict, replyUser } from "./watch-trial.ts";
import { watchChannel } from "./channel-points.ts";

/**
 * 同一个群只分诊一次 (docs/v2/context/team-work.md 第 6 节). When the 关注 that take a group's message belong to
 * more than one person (the owner and a member, or several members), each still gets the message in its
 * own conversation (lark-watch.ts, stored without a turn), and the group's batch goes to one triage run
 * instead of one screening and one handling per 关注. The triage reads only each 关注's purpose and brief
 * and the group's messages — no one's memories, items or lessons — and says, per 关注, whether it should
 * handle and which of the messages are its; the host then starts a handling turn only in the conversations
 * that should, and notes in the others what was left and why (as a screened batch is noted).
 *
 * Kept by the host whatever the triage says: a 关注 that is not screened (it reads everything, reads only
 * what names its person, or screening is off) and a message that names its person are handled; a 关注 past
 * its day's batches, or a member's that may not run now (listen-member.ts), is not. A triage that fails or
 * hands nothing in lets every 关注 handle, as a failed screening does.
 *
 * Who runs it: one of the people with a 关注 here, in the order chat reading goes (sources/chat-copies.ts):
 * a 关注 kept in a team space, then the owner's, then members in account order; a member's run counts in
 * his daily cap like his other routine work. One 关注 alone on a group (or one person's several) is not
 * triaged here: its batch goes as before.
 */
export const TRIAGE_KIND = "listen-triage" as const;
const laneOf = (chatId: string) => `listen-triage:${chatId}`;

export type TriageInput = { chatId: string; chatName: string; messageIds: string[]; contexts: string[]; routine?: true; accountUses?: unknown };
export type TriageVerdict = { context: string; handle: boolean; messages?: string[]; reason: string };

type Row = { id: string; conversation_id: string; text: string; meta: Record<string, unknown> };
type Group = { c: ListenContext; rows: Row[] };

let triageForTests: ((p: { contexts: ListenContext[]; messages: { id: string; speaker: string; text: string }[] }) => TriageVerdict[] | null) | null = null;
/** Tests decide the triage themselves (no model). */
export function setListenTriageForTests(fn: typeof triageForTests) {
  triageForTests = fn;
}

/** Whether these 关注 need the joint triage: more than one person behind them. */
export const needsTriage = (contexts: Pick<ListenContext, "userId">[]) => new Set(contexts.map((c) => c.userId)).size > 1;

/** Who runs a group's triage now (see above); null when none of them may. */
export async function triagePerson(app: App, contexts: ListenContext[]): Promise<string | null> {
  const order = (await listUsers(app)).map((u) => u.id);
  const team = async (c: ListenContext) => {
    const space = c.conversationId ? (await findThread(app, c.conversationId))?.spaceId : c.spaceId;
    return space && (await findSpace(app, space))?.kind !== "personal" ? 0 : 1;
  };
  const who = (c: ListenContext) => (c.userId === OWNER ? 0 : 1 + Math.max(0, order.indexOf(c.userId)));
  const sorted = (await seqMap(contexts, async (c) => ({ c, team: await team(c) }))).sort((a, b) => a.team - b.team || who(a.c) - who(b.c)).map((x) => x.c);
  return (await seqFind(sorted, async (c) => !await memberRunBlock(app, c, { joining: false })))?.userId ?? null;
}

/**
 * The group's messages just stored in the 关注's conversations go to the group's triage: the one queued in
 * its lane takes them (its window does not move later, only earlier), else a new one.
 */
export async function queueTriage(app: App, chat: { id: string; name: string }, rows: { contextId: string; messageId: string }[], mergeMs: number, contexts: ListenContext[]): Promise<string | null> {
  if (!intakeEnabled()) return null;
  if (!rows.length) return null;
  const lane = laneOf(chat.id);
  const ids = rows.map((r) => r.messageId);
  const ctxIds = [...new Set(rows.map((r) => r.contextId))];
  const notBefore = new Date(Date.now() + mergeMs).toISOString();
  const bind = async (runId: string) => { for (const id of ids) await run(app.db, "update messages set run_id = ? where id = ?", runId, id); };
  const waiting = await queuedInLane(app, lane, TRIAGE_KIND);
  if (waiting) {
    const wi = waiting.input as TriageInput;
    const due = (await one<{ not_before: string | null }>(app.db, "select not_before from runs where id = ?", waiting.id))?.not_before ?? null;
    const sooner = due !== null && due > notBefore;
    if (await updateQueuedRun(app, waiting.id, { input: { ...wi, messageIds: [...new Set([...(wi.messageIds ?? []), ...ids])], contexts: [...new Set([...(wi.contexts ?? []), ...ctxIds])] }, notBefore: sooner ? notBefore : undefined })) {
      await bind(waiting.id);
      return waiting.id;
    }
  }
  const person = await triagePerson(app, contexts);
  if (!person) return null;
  const input: TriageInput = { chatId: chat.id, chatName: chat.name, messageIds: ids, contexts: ctxIds, ...listenRunInput(app, person) };
  const r = await createRun(app, {
    kind: TRIAGE_KIND,
    lane,
    userId: person,
    spaceId: personalSpaceId(person),
    title: truncate(`关注分诊：群「${chat.name}」`, 80),
    input,
    notBefore: mergeMs ? notBefore : null,
  });
  await bind(r.id);
  return r.id;
}

/** The rows still waiting on this triage (a first look may have taken some: listen-first-look.ts). */
async function rowsOf(app: App, runId: string, ids: string[]): Promise<Row[]> {
  type Stored = Omit<Row, "meta"> & { meta: string; created_at: string };
  const byId = new Map<string, Stored>();
  for (let start = 0; start < ids.length; start += 500) {
    const page = ids.slice(start, start + 500);
    const rows = await all<Stored>(app.db,
      `select id, conversation_id, text, meta, created_at from messages where run_id = ? and id in (${page.map(() => "?").join(",")})`, runId, ...page);
    for (const row of rows) byId.set(row.id, row);
  }
  // 同一毫秒写入的消息保留排队顺序，已经由快看接走的消息不在结果里。
  return ids.flatMap(id => byId.get(id) ?? [])
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .map(({ created_at: _at, ...r }) => ({ ...r, meta: json<Record<string, unknown>>(r.meta, {}) }));
}

const live = (c: ListenContext) => c.status === "active" && (!c.expiresAt || c.expiresAt > now());
export function watchBatchUsesPrefilter(app: App, c: ListenContext): boolean {
  return c.knobs.listen === "relevant" && (c.knobs.prefilter ?? watchChannel("lark")?.defaultPrefilter?.(app) ?? true);
}

const plain = (text: string) => text.replace(/\n（飞书消息[\s\S]*$/, "").trim();

async function task(app: App, input: TriageInput, groups: Group[]) {
  const seen = new Map<string, Row>();
  for (const g of groups) for (const r of g.rows) if (typeof r.meta.externalId === "string" && !seen.has(r.meta.externalId)) seen.set(r.meta.externalId, r);
  const contexts = await seqMap(groups, async (g) => [
    `### ${g.c.id}「${g.c.name}」（${await userName(app, g.c.userId)}的关注）`,
    `关注的目的：${g.c.note || "（没写）"}`,
    briefText(g.c) || "关注说明：（没写）",
    `它收到的消息：${g.rows.map((r) => String(r.meta.externalId ?? r.id)).join("、")}`,
  ].join("\n"));
  const messages = [...seen.entries()].map(([id, r]) => `- [${id}] ${String(r.meta.speaker ?? "?")}：${truncate(plain(r.text).replace(/\s+/g, " "), 600)}`);
  return [
    `群「${input.chatName}」新来了一批消息，几个人各自的关注都在读这个群。替他们一次分好：每个关注要不要处理这一批、哪几条是它的。`,
    "## 关注",
    contexts.join("\n\n"),
    "## 这一批消息",
    messages.join("\n"),
    "调用 `listen_triage` 交结果：每个关注一条。",
  ].join("\n\n");
}

async function decide(ctx: RunContext, input: TriageInput, groups: Group[]): Promise<TriageVerdict[] | null> {
  const { app, run: r } = ctx;
  if (triageForTests) {
    const seen = new Map<string, { id: string; speaker: string; text: string }>();
    for (const g of groups) for (const x of g.rows) seen.set(String(x.meta.externalId ?? x.id), { id: String(x.meta.externalId ?? x.id), speaker: String(x.meta.speaker ?? ""), text: plain(x.text) });
    return triageForTests({ contexts: groups.map((g) => g.c), messages: [...seen.values()] });
  }
  try {
    const { runRole } = await import("../../kernel/agent/run/runner.ts");
    const userId = await runUser(app, r.id);
    await runRole(app, { role: "listen-triage", task: await task(app, input, groups), runId: r.id, spaceId: r.spaceId ?? personalSpaceId(userId), signal: ctx.signal, userId, onEvent: (e) => ctx.event(e.type, e) });
  } catch (e) {
    if (ctx.signal.aborted) throw e;
    ctx.event("status", { text: `分诊出错，照常交给各个关注：${truncate((e as Error).message, 200)}` });
  }
  const handed = (await getRun(app, r.id)).output.triage as TriageVerdict[] | undefined;
  return handed?.length ? handed : null;
}

/** Mark the rows a triage handed on, so the turn does not screen them again (lark-watch.ts prefilterBatch). */
export async function markTriaged(app: App, rows: Pick<Row, "id" | "meta">[], runId: string) {
  for (const r of rows) await run(app.db, "update messages set meta = ? where id = ?", JSON.stringify({ ...r.meta, triaged: runId }), r.id);
}

/** 预筛时这一批已经在运行。它只占其他批次的名额，预筛跳过后就不再占用。 */
async function handledToday(app: App, conversationId: string, currentRunId?: string) {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  return (await one<{ n: number }>(app.db, "select count(*) n from runs where kind = 'ask' and lane = ? and created_at >= ? and (status = 'done' or (status = 'running' and id <> ?)) and json_extract(output, '$.prefiltered') is null", conversationId, start.toISOString(), currentRunId ?? ""))?.n ?? 0;
}

export async function watchBatchLimit(app: App, context: ListenContext, conversationId: string, kind: "batch" | "quick" = "batch", currentRunId?: string) {
  const done = await handledToday(app, conversationId, currentRunId);
  if (done < context.knobs.perDay) return null;
  await noteLadderHeld(app, await replyUser(app, context), kind);
  return `今天已经处理了 ${done} 批，到了这个关注每天的上限（${context.knobs.perDay}）`;
}

export async function runListenTriage(ctx: RunContext) {
  const { app, run: r } = ctx;
  const input = r.input as TriageInput;
  const groups = new Map<string, Group>();
  const contexts = new Map<string, ListenContext | null>();
  for (const row of await rowsOf(app, r.id, input.messageIds ?? [])) {
    const id = row.conversation_id;
    if (!contexts.has(id)) contexts.set(id, await contextOfConversation(app, id));
    const c = contexts.get(id);
    if (!c || !live(c) || !c.conversationId) continue;
    const g = groups.get(c.id) ?? { c, rows: [] };
    g.rows.push(row);
    groups.set(c.id, g);
  }
  if (!groups.size) return { skipped: "这些消息已经由别处处理，或关注都停了" };
  const decided: (TriageVerdict & { g: Group; by: "host" | "triage" })[] = [];
  const ask: Group[] = [];
  for (const g of groups.values()) {
    const addressed = g.rows.some((x) => x.meta.addressed);
    const limit = addressed ? null : await watchBatchLimit(app, g.c, g.c.conversationId!);
    const block = await memberRunBlock(app, g.c, { joining: true });
    if (block) await noteSkip(app, g.c.userId, `关注「${g.c.name}」：${block}`);
    if (limit || block) decided.push({ context: g.c.id, handle: false, reason: limit ?? `${await userName(app, g.c.userId)}的关注这次不处理：${block}`, g, by: "host" });
    else if (addressed || !watchBatchUsesPrefilter(app, g.c)) decided.push({ context: g.c.id, handle: true, reason: addressed ? "有消息点了它的人" : "这个关注要看每一批", g, by: "host" });
    else if (await sharedLadder(app, g.c.userId) && g.rows.some(x => x.meta.triaged)) decided.push({ context: g.c.id, handle: true, reason: "帮你回复已预筛过，要看", g, by: "host" });
    else ask.push(g);
  }
  if (ask.length) {
    ctx.event("status", { text: `分诊 ${ask.length} 个关注：${ask.map((g) => `「${g.c.name}」`).join("、")}` });
    const verdicts = await decide(ctx, input, ask);
    for (const g of ask) {
      const v = verdicts?.find((x) => x.context === g.c.id);
      decided.push(v ? { ...v, g, by: "triage" } : { context: g.c.id, handle: true, reason: verdicts ? "分诊没有说到它，照常处理" : "分诊没有交结果，照常处理", g, by: "host" });
    }
  }
  const { queueTurn } = await import("../../kernel/agent/session/inbox.ts");
  const handed: string[] = [];
  for (const d of decided) {
    const { c, rows } = d.g;
    const mine = d.handle && d.messages?.length ? rows.filter((x) => d.messages!.includes(String(x.meta.externalId ?? x.id))) : d.handle ? rows : [];
    const keep = d.handle && !mine.length ? rows : mine;
    const left = rows.filter((x) => !keep.includes(x));
    await noteBatchVerdict(app, c, keep, "triage", "escalate", r.id);
    await noteBatchVerdict(app, c, left, "triage", "quiet", r.id);
    if (left.length) await addMessage(app, c.conversationId!, "assistant", `（分诊跳过这 ${left.length} 条：${truncate(d.reason, 300)}）`, r.id, { replyTo: left.map((x) => x.id), prefiltered: true, triaged: r.id });
    if (!keep.length) continue;
    await markTriaged(app, keep, r.id);
    const thread = await findThread(app, c.conversationId!);
    if (!thread) continue;
    const first = keep[0].meta.speaker;
    const q = await queueTurn(app, thread, keep.map((x) => ({ id: x.id, text: x.text, meta: { ...x.meta, triaged: r.id } })), {
      userId: c.userId,
      trigger: { via: "chat", by: larkBy(null, typeof first === "string" ? first : ""), where: thread.title || thread.channel },
      mergeMs: 0,
      fixedWindow: true,
      input: { ...listenRunInput(app, c.userId), triaged: r.id },
    });
    if (q?.runId) handed.push(q.runId);
  }
  return {
    triage: await seqMap(decided, async (d) => ({ context: d.context, name: d.g.c.name, person: await userName(app, d.g.c.userId), handle: d.handle, messages: d.g.rows.length, reason: d.reason, by: d.by })),
    handed,
  };
}

/**
 * A first look of a 关注 escalated (listen-first-look.ts): its messages leave the group's triage and go to
 * the batch it started. Returns the rows moved.
 */
export async function pullFromTriage(app: App, conversationId: string, externalIds: string[], intoRunId: string) {
  if (!externalIds.length) return [];
  const rows = (await all<{ id: string; run_id: string; meta: string }>(app.db,
    "select m.id, m.run_id, m.meta from messages m join runs r on r.id = m.run_id where m.conversation_id = ? and r.kind = ? and r.status = 'queued'", conversationId, TRIAGE_KIND))
    .filter((x) => externalIds.includes(String(json<{ externalId?: string }>(x.meta, {}).externalId ?? "")));
  for (const triage of new Set(rows.map((x) => x.run_id))) {
    const t = await getRun(app, triage);
    const gone = new Set(rows.filter((x) => x.run_id === triage).map((x) => x.id));
    const rest = ((t.input as TriageInput).messageIds ?? []).filter((id) => !gone.has(id));
    await updateQueuedRun(app, triage, { input: { ...t.input, messageIds: rest } });
  }
  const into = await getRun(app, intoRunId);
  if (into.status === "queued" && rows.length) {
    const ids = rows.map((x) => x.id);
    for (const id of ids) await run(app.db, "update messages set run_id = ? where id = ?", intoRunId, id);
    const before = (into.input.messageIds as string[] | undefined) ?? [];
    await updateQueuedRun(app, intoRunId, { input: { ...into.input, messageIds: [...new Set([...before, ...ids])] } });
  }
  return rows.map((x) => x.id);
}
