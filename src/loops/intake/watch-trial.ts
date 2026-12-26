import { seqFilter } from "../../core/seq.ts";
import { caseInputsOn, caseSite } from "./injection.ts";
import { intakeEnabled, requireIntake } from "./enabled.ts";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { notify } from "../../kernel/asks/notify.ts";
import { audit } from "../../kernel/identity/permissions.ts";
import { accessibleSpaces, personalSpaceId, userName } from "../../core/users.ts";
import { HttpError, json, newId, now, truncate } from "../../core/util.ts";
import { addMessage, messagesById, type ThreadMessage, type WatchBrief } from "../../kernel/agent/session/threads.ts";
import { messageClaims, noteVerdict, singleReply, type Verdict as HandlingVerdict } from "../../kernel/runs/handling.ts";
import { takeLadder } from "../../kernel/runs/ladder.ts";
import type { Run } from "../../kernel/agent/run/runs.ts";
import { WATCH_DROP_REASONS, type IntakeContent as Content, type IntakeDelivery as Delivery, type IntakeTarget as Target } from "./channel-points.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { extensions } from "../../kernel/modules/extension-points.ts";
import { intakeCards, intakeQuestion, postIntakeQuestion, registerIntakeHandler } from "./listen-meetings.ts";
import { contextOfConversation, getContext, requireContext, saveContext, type ListenContext } from "./listen.ts";

/**
 * A 关注 that may reply in its groups learns what the owner wants before it speaks on its own:
 *
 * - setup: the handler drafts what the 关注 is for (`brief`: kinds of messages to handle, kinds to leave,
 *   what a reply must have to be worth sending) and the owner confirms or edits it on a card only they
 *   see (an ephemeral card in the group when they are in it, else their private chat).
 * - trial: replies are drafts on such a card (edit and send, or say why not). Asking for direct replies
 *   does not skip this: after `promoteAfter` drafts in a row sent as drafted the host asks once whether
 *   replies may go out by themselves. The owner disliking a reply that went out by itself puts the 关注
 *   back on drafts.
 * - learning: every decision is a case (reply_samples with `context_id`); the handler and the screening
 *   read the latest ones, listen-coach files them into scenes, and after a few corrections the handler
 *   redrafts the brief, which goes to the owner again.
 *
 * The host only keeps the record and the cards; what to reply stays the handler's, whether to send the owner's.
 */
type DropReason = keyof typeof WATCH_DROP_REASONS;
/** Corrections (not sent, edited, disliked, marked wrong on the web) since the brief before the handler is asked to redraft it. */
export const REVISE_AFTER = 3;
const ASK_AGAIN_MS = 30 * 86400_000;

type CaseRow = { id: string; decision: string | null; reason: string | null; ask: string; asker_name: string; draft: string | null; final: string | null; owner_reply: string | null; verdict: string | null; note: string | null; scene: string | null; created_at: string; decided_at: string | null; reply_id: string | null };

const caseSource = (c: ListenContext) => (c.kind === "item" ? "item" : c.kind === "default" ? "mention" : "watch");

/** A case of this 关注 (reply_samples): what was asked, what the assistant drafted or posted. */
export async function recordCase(app: App, c: ListenContext, x: { chatId: string; chatName: string; runId: string | null; asker?: string; ask: string; replyTo?: string; draft?: string; decision?: "auto" | "quiet"; final?: string; replyId?: string; reason?: string }) {
  requireIntake();
  const id = newId("rs");
  const at = now();
  await run(
    app.db,
    `insert into reply_samples(id,handle_run,channel,chat_id,chat_kind,chat_name,asker_name,ask,message_ids,last_ms,draft,decision,final,reason,decided_at,created_at,context_id,source,reply_id,user_id)
     values(?,?,'lark',?,'group',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, x.runId, x.chatId, x.chatName, x.asker ?? "", x.ask, JSON.stringify(x.replyTo ? [x.replyTo] : []), Date.now(), x.draft ?? null,
    x.decision ?? null, x.final ?? null, x.reason ?? null, x.decision ? at : null, at, c.id, caseSource(c), x.replyId ?? null, c.userId,
  );
  if (x.runId) await run(app.db, "update reply_samples set checked = ? where id = ?", await checkedOf(app, x.runId), id);
  return id;
}

async function decideCase(app: App, id: string, decision: "sent" | "edited" | "dropped" | "disliked", patch: { final?: string | null; reason?: string | null; replyId?: string | null } = {}) {
  await run(app.db, "update reply_samples set decision = ?, final = coalesce(?, final), reason = coalesce(?, reason), reply_id = coalesce(?, reply_id), decided_at = ? where id = ?", decision, patch.final ?? null, patch.reason ?? null, patch.replyId ?? null, now(), id);
}

// Replies only: whether to go into a meeting (source 'meeting', listen-meetings.ts) is no draft decision.
const casesOf = (app: App, c: ListenContext, limit: number) =>
  all<CaseRow>(app.db, "select id, decision, reason, ask, asker_name, draft, final, owner_reply, verdict, note, scene, created_at, decided_at, reply_id from reply_samples where context_id = ? and source != 'meeting' order by created_at desc limit ?", c.id, limit);

/** The 关注 a run handles (its conversation is a 关注's), or null. */
export async function contextOfRun(app: App, runId: string | null | undefined): Promise<ListenContext | null> {
  if (!runId) return null;
  const conv = (await one<{ c: string | null }>(app.db, "select coalesce(json_extract(input, '$.conversationId'), json_extract(input, '$.threadId')) c from runs where id = ?", runId))?.c;
  return contextOfConversation(app, conv);
}

// 群关注每条消息有一个 externalId。持续跟进的一条信号可以合并多条群消息。
function eventIds(meta: Record<string, unknown>) {
  const { externalId, situationEvent, situationWatch, situationQuestion } = meta as {
    externalId?: string; situationEvent?: string; situationWatch?: string[]; situationQuestion?: { messageId: string };
  };
  const ids = situationQuestion ? [situationQuestion.messageId]
    : situationEvent ? [situationEvent] : situationWatch ?? (externalId && typeof meta.speaker === "string" ? [externalId] : []);
  return ids.map(id => id.replace(/^lark:/, ""));
}

export async function replyUser(app: App, c: ListenContext) {
  return c.knobs.forMember ? await extensions("situationReply")[0]?.member(app, c.id) ?? c.userId : c.userId;
}

/** 批次通过预筛后计一次深查。快看转交时已经计过，本人点的“接着查”、在跟的问题和直接提问各走原路。 */
export async function watchDeepLimit(app: App, conversationId: string, messages: ThreadMessage[]) {
  if (app.config.firstLook.ladder === "legacy") return null;
  const c = await contextOfConversation(app, conversationId);
  if (!c || c.kind === "default") return null;
  if (messages.some(({ meta }) => meta.firstLookRequested || meta.firstLook || meta.recheck)) return null;
  if (c.kind === "situation" && !messages.every(({ meta }) => meta.situationEvent || meta.situationWatch || meta.situationOwnerMoves)) return null;
  return await takeLadder(app, await replyUser(app, c), "batch") ? null : "今天的深查次数已到上限";
}

function claimsFor(app: App, c: ListenContext, meta: Record<string, unknown>, userId: string) {
  const entry = c.kind === "situation"
    ? meta.situationQuestion ? "direct" : meta.ruleReply ? "rule" : "situation"
    : meta.rule ? "rule" : "watch";
  return eventIds(meta).map(messageId => messageClaims(app, { channel: "lark", messageId, userId, entry }));
}

// 混合批次只把能答的消息交给这一轮。整批都让位时，照常读和记事项，发送工具看同一份认领。
export async function prepareWatchBatch(app: App, conversationId: string, messages: ThreadMessage[]): Promise<ThreadMessage[]> {
  if (!singleReply(app) || !messages.some(m => typeof m.meta.speaker === "string")) return messages;
  const c = await contextOfConversation(app, conversationId);
  if (!c || c.kind === "default") return messages;
  const userId = await replyUser(app, c);
  const mine = await seqFilter(messages, async ({ meta }) => {
    const claims = claimsFor(app, c, meta, userId);
    const blocked = await seqFilter(claims, claim => claim.blocked());
    if (c.kind === "situation" || (c.knobs.reply !== "none" && !meta.lead)) {
      for (const claim of blocked) await claim.skip();
    }
    return !claims.length || blocked.length < claims.length;
  });
  return mine.length ? mine : messages;
}

/** 发给群或本人前，按本轮原消息读认领，含运行中并入的消息。 */
export async function watchRunClaims(app: App, r: Run, target: { chatId?: string; replyTo?: string }): Promise<ReturnType<typeof messageClaims>[]> {
  const c = await contextOfConversation(app, r.input.conversationId as string);
  if (!c || c.kind === "default") return [];
  const userId = await replyUser(app, c);
  const batch = await messagesById(app, c.conversationId!, [...((r.input.messageIds as string[] | undefined) ?? []), ...((r.output.steered as string[] | undefined) ?? [])]);
  const claims = batch.filter(m => !target.chatId || c.kind === "situation" || m.meta.chatId === target.chatId).flatMap(m => claimsFor(app, c, m.meta, userId));
  if (target.replyTo && !claims.some(q => q.messageId === target.replyTo))
    claims.push(messageClaims(app, { channel: "lark", messageId: target.replyTo, userId, entry: c.kind === "situation" ? "situation" : "watch" }));
  return claims;
}

export async function noteBatchVerdict(app: App, c: ListenContext, batch: { meta: Record<string, unknown> }[], stage: string, verdict: HandlingVerdict | null, runId?: string) {
  const actor = c.kind === "situation" ? "situation" : "watch";
  const quiet = actor === "watch" && verdict === "quiet" && (stage === "stay_quiet" || stage === "triage") && singleReply(app);
  for (const { meta } of batch) {
    for (const event of eventIds(meta)) await noteVerdict(app, { event, actor, stage, verdict, runId, by: c.id });
    if (quiet && (meta.rule || c.knobs.reply !== "none" && !meta.lead)) {
      for (const claim of claimsFor(app, c, meta, c.userId)) await claim.skip();
    }
  }
}

/** 指定回复对象时只记这一条。整批的通知和发到群里的结论记在本轮读到的消息上。 */
export async function noteBatchAction(app: App, r: Run, verdict: "notify" | "answered" | null, replies: { messageId: string }[], target?: { chatId: string; replyTo?: string }) {
  if (r.kind !== "ask") return;
  const c = await contextOfConversation(app, r.input.conversationId as string);
  if (!c || c.kind === "default") return;
  if (target?.replyTo || replies.length) {
    const events = target?.replyTo ? [target.replyTo] : replies.map(q => q.messageId);
    for (const event of events) await noteVerdict(app, { event, actor: c.kind === "situation" ? "situation" : "watch", stage: target ? "reply" : "notify", verdict, runId: r.id, by: c.id });
  } else {
    const batch = (await messagesById(app, c.conversationId!, r.input.messageIds))
      .filter(m => !target || c.kind === "situation" || m.meta.chatId === target.chatId);
    await noteBatchVerdict(app, c, batch, target ? "reply" : "notify", verdict, r.id);
  }
}

async function chatName(app: App, chatId: string) {
  return (await one<{ title: string }>(app.db, "select title from sources where uri = ? and deleted_at is null limit 1", `lark:${chatId}`))?.title
    ?? (await one<{ name: string }>(app.db, "select name from lark_cursors where chat_id = ?", chatId))?.name ?? chatId;
}

/** A card only the owner sees: ephemeral in that group when they are in it, else in their private chat. */
export async function ownerCard(app: App, chatId: string | null, card: Record<string, unknown>, purpose: string, payload: Record<string, unknown>, conversationId: string | null, runId: string | null = null) {
  const cards = intakeCards();
  if (!cards) throw new HttpError(400, "主机器人还不知道你是谁，没法发只给你看的卡片");
  return cards.ownerCard(app, (await hostAccount(app)).userId, chatId, card, purpose, payload, conversationId, runId);
}

/** Who a 关注's cards and notes speak to: 本人, or the member by name. */
const whose = async (app: App, c: Pick<ListenContext, "userId">) => (c.userId === (await hostAccount(app)).userId ? "本人" : await userName(app, c.userId));

const lines = (s: unknown) => String(s ?? "").split(/\n+/).map((x) => x.replace(/^\s*[-*•\d.、）)]+\s*/, "").trim()).filter(Boolean);
const listMd = (xs: string[]) => xs.map((x) => `- ${x}`).join("\n") || "（没写）";

/** The brief as the handler and the screening read it. */
export function briefText(c: Pick<ListenContext, "brief">) {
  const b = c.brief;
  if (!b) return "";
  return [
    `关注说明（${b.confirmedAt ? "本人确认过" : "本人还没确认，先照它做，回复只发草稿"}）：`,
    `- 要处理：${b.handle.join("；") || "（没写）"}`,
    `- 不处理：${b.skip.join("；") || "（没写）"}`,
    `- 值得回复的结论：${b.valid}`,
  ].join("\n");
}

/** The owner's latest decisions on this 关注's replies, newest last, for the handler and the screening. */
export async function lessonsText(app: App, c: ListenContext, limit = 10) {
  const rows = (await casesOf(app, c, limit)).filter((d) => d.decision || d.owner_reply || d.verdict).reverse();
  if (!rows.length) return "";
  const said = (d: CaseRow) => {
    const to = d.ask ? `回 ${truncate(`${d.asker_name ? `${d.asker_name}：` : ""}${d.ask}`, 60)}` : "";
    const draft = truncate(d.draft ?? d.final ?? "", 120);
    const verdict = d.verdict ? `；本人后来标了“${VERDICTS[d.verdict as Verdict] ?? d.verdict}”${d.note ? `：${truncate(d.note, 80)}` : ""}` : "";
    const own = d.owner_reply ? `；本人自己回了：${truncate(d.owner_reply, 100)}` : "";
    if (d.decision === "dropped") return `不发（${d.reason ? WATCH_DROP_REASONS[d.reason as DropReason] ?? d.reason : "没说原因"}）${to}：${draft}${own}${verdict}`;
    if (d.decision === "edited") return `改了再发${to}：原稿「${truncate(d.draft ?? "", 80)}」→ 发出「${truncate(d.final ?? "", 80)}」${verdict}`;
    if (d.decision === "disliked") return `本人不满意这条自动回复${to}：${draft}${verdict}`;
    if (d.decision === "auto") return `自动发出${to}：${draft}${verdict}`;
    if (d.decision === "quiet") return `没回${to}（${d.reason ?? "没说原因"}）${own}${verdict}`;
    if (d.decision === "sent") return `照发${to}：${draft}${verdict}`;
    return `${to}${own}${verdict}`;
  };
  return `本人最近对这里的回复的决定（旧的在前）：\n${rows.map((d) => `- ${(d.decided_at ?? d.created_at).slice(5, 16).replace("T", " ")} ${said(d)}`).join("\n")}`;
}

export const VERDICTS = { "should-reply": "该回", "should-not": "不该回", wrong: "回得不对" } as const;
export type Verdict = keyof typeof VERDICTS;

/** Corrections since the brief was written: enough of them and the handler is asked to redraft it. */
export async function correctionsSinceBrief(app: App, c: ListenContext) {
  const since = c.brief?.at ?? "";
  return (await one<{ n: number }>(app.db, "select count(*) n from reply_samples where context_id = ? and source != 'meeting' and coalesce(decided_at, created_at) > ? and (decision in ('dropped','edited','disliked') or verdict is not null)", c.id, since))?.n ?? 0;
}

/** The lessons listen-coach wrote for this 关注 (a work file), for the handler and the screening. */
export async function playbookText(app: App, c: ListenContext, _about = "", max = 4000) {
  const { playbookOf } = await import("./listen-cases.ts");
  return playbookOf(app, c, max);
}

/** How much of what a 关注 learned goes into one turn: its batches and a direct @ in its group take the same. */
export const WATCH_EXPERIENCE = { cases: 6, playbook: 4000, lessons: 10 } as const;
export type WatchExperience = { cases: string; playbook: string; lessons: string; picked: { context: string; cases: string[]; playbook: boolean; lessons: number } };

/**
 * What a 关注 has learned that bears on these words: the nearest cases (listen-cases.ts nearCases), the
 * coach's lessons (playbook) and the owner's latest decisions on its replies. One choice, one budget
 * (WATCH_EXPERIENCE), for its own batches (loops/intake/session.ts watchedMaterial) and for someone @-ing the
 * bot in one of its groups (directExperience). `picked` is what was chosen, for the run.
 */
export async function watchExperience(app: App, c: ListenContext, about: { text: string; askerName?: string | null; chatId?: string | null }, reader?: { userId: string; readable: readonly string[] | null; runId?: string | null }): Promise<WatchExperience> {
  const empty = { cases: "", playbook: "", lessons: "", picked: { context: c.id, cases: [], playbook: false, lessons: 0 } };
  if (!caseInputsOn()) return empty;
  const readable = reader ? reader.readable : await accessibleSpaces(app, c.userId);
  if (readable && !readable.includes(c.spaceId ?? personalSpaceId(c.userId))) return empty;
  const site = await caseSite(app, reader?.userId ?? c.userId, c.spaceId, readable, reader?.runId);
  const cases = await site.turnNear({ contextId: c.id, askerName: about.askerName ?? null, chatId: about.chatId ?? null, text: about.text });
  const playbook = await site.turnBook(c);
  const lessons = await lessonsText(app, c, WATCH_EXPERIENCE.lessons);
  return { cases: cases.text, playbook, lessons, picked: { context: c.id, cases: cases.ids, playbook: !!playbook, lessons: lessons ? lessons.split("\n").length - 1 : 0 } };
}

/**
 * For a turn answering someone who @-ed the bot in a group a 关注 reads: that 关注's experience on the
 * question, as this turn's material (not standing instructions). Not for a guest (someone who is not a
 * user, or a colleague the owner lets ask in a group, `asker`): the lessons carry the owner's preferences
 * and how they talk to people, which a guest's turn never gets (AGENTS.md 访客模式). A member gets it only
 * for a 关注 in a space they can read. Null when there is none, or nothing learned yet.
 */
export async function directExperience(app: App, p: { chatId: string; text: string; askerName?: string | null; userId: string; guest: boolean; runId?: string; readable?: readonly string[] | null }): Promise<{ text: string; picked: WatchExperience["picked"] & { why: string } } | null> {
  if (!caseInputsOn()) return null;
  if (p.guest || !p.chatId) return null;
  const { contextsOfChat } = await import("./listen.ts");
  const allowed = p.readable === undefined ? await accessibleSpaces(app, p.userId) : p.readable;
  // The one that answers in the group first (as for a message's lead), then the others.
  // The owner's 关注, and the asker's own: what a member's 关注 learned from his drafts is his.
  const ctxs = (await seqFilter(await contextsOfChat(app, p.chatId), async (c) => c.kind !== "default" && (c.userId === (await hostAccount(app)).userId || c.userId === p.userId) && (!allowed || (c.spaceId && allowed.includes(c.spaceId)))))
    .sort((a, b) => Number(b.knobs.reply !== "none") - Number(a.knobs.reply !== "none"));
  for (const c of ctxs) {
    const x = await watchExperience(app, c, { text: p.text, askerName: p.askerName, chatId: p.chatId }, { userId: p.userId, readable: allowed, runId: p.runId });
    if (!x.cases && !x.playbook && !x.lessons) continue;
    const text = [
      `# 关注「${c.name}」在这个群里学到的（这一轮的材料）`,
      x.playbook ? `## 经验（listen-coach 按以往的案例总结的，和本人的决定冲突时以本人为准）\n\n${x.playbook}` : "",
      x.cases ? `## 相近的案例\n\n${x.cases}` : "",
      x.lessons ? `${x.lessons}\n上面是本人对这里回复的反应：不发的那类不要这样答，改过的照改后的写法，本人自己回的照他的口径。` : "",
    ].filter(Boolean).join("\n\n");
    return { text, picked: { ...x.picked, why: `这个群在关注「${c.name}」里，有人 @ 了机器人` } };
  }
  return null;
}

/** Send the brief to the owner to confirm (a new 关注, or the handler redrafted it). */
export async function askBrief(app: App, contextId: string, revised: boolean) {
  if (!intakeEnabled()) return null;
  const c = await getContext(app, contextId);
  if (!c?.brief) return null;
  return postIntakeQuestion(app, watchBriefQuestion(c, revised), c.chats[0] ?? null);
}

/** The owner confirmed (maybe edited) the brief, or stopped the 关注. Returns the card to show instead. */
export async function decideBrief(app: App, p: { contextId: string; at: string }, act: string, form: Record<string, unknown> | null, by: string) {
  requireIntake();
  const decided = { by, at: now(), timeZone: app.config.timezone };
  const c = await getContext(app, p.contextId);
  if (!c || c.status !== "active") return intakeCards()!.render("watch-brief-result", { title: "已经不关注了", decided: { ...decided, verdict: "这张卡片过期了" } });
  if (c.brief?.at !== p.at) return intakeCards()!.render("watch-brief-result", { title: "关注说明已经变更", decided: { ...decided, verdict: "这张卡片过期了" } });
  if (act === "stop") {
    await saveContext(app, { id: c.id, kind: c.kind, status: "paused" });
    await audit(app, c.userId, "lark.watch.stop", c.id, {});
    return intakeCards()!.render("watch-brief-result", { title: `不再关注「${c.name}」`, decided: { ...decided, verdict: "不关注了" } });
  }
  if (!form) throw new HttpError(400, "没有收到填写的内容");
  const brief: WatchBrief = {
    handle: lines(form.handle).length ? lines(form.handle) : c.brief?.handle ?? [],
    skip: lines(form.skip),
    valid: String(form.valid ?? "").trim() || c.brief?.valid || "",
    at: c.brief?.at ?? now(),
    confirmedAt: now(),
  };
  const next = await saveContext(app, { id: c.id, kind: c.kind, brief });
  if (c.conversationId) await addMessage(app, c.conversationId, "user", `（${await whose(app, c)}确认了关注说明）\n${briefText(next)}`, null, { command: true });
  return intakeCards()!.render("watch-brief-result", { c: next, brief, title: `按这个关注「${c.name}」`, decided: { ...decided, verdict: "确认" } });
}

export type WatchDraft = { contextId: string; caseId: string; chatId: string; runId: string | null; target: Target; content: Content; delivery?: Delivery; draft: string; ask?: string };

const textOf = (c: Content) => ("markdown" in c ? c.markdown : "text" in c ? c.text : "post" in c ? c.post.markdown : "");
function withText(c: Content, text: string): Content {
  if ("post" in c) return { post: { ...c.post, markdown: text } };
  if ("markdown" in c) return { ...c, markdown: text };
  return { text };
}

/** What a reply answers: the group message it replies to, its speaker and text, and how it was marked. */
export async function askOf(app: App, c: ListenContext, replyTo: string | undefined) {
  if (!replyTo || !c.conversationId) return undefined;
  const m = await one<{ text: string; meta: string }>(app.db, "select text, meta from messages where conversation_id = ? and json_extract(meta, '$.externalId') = ? limit 1", c.conversationId, replyTo);
  if (!m) return undefined;
  const meta = json<{ speaker?: string; toOwner?: boolean; lead?: string; leadName?: string }>(m.meta, {});
  return { who: String(meta.speaker ?? ""), text: truncate(m.text.replace(/\n（飞书消息[\s\S]*$/, "").replace(/\s+/g, " "), 200), toOwner: !!meta.toOwner, lead: meta.lead, leadName: meta.leadName };
}

/**
 * Before a 关注's handler posts in a group: another 关注 leads on that message (the most specific one that
 * replies), or replied to it already. Returns why not, or null to go on; claims the message otherwise.
 */
export async function claimReply(app: App, c: ListenContext, replyTo: string | undefined) {
  if (!replyTo) return null;
  const a = await askOf(app, c, replyTo);
  if (a?.lead && a.lead !== c.id && (await getContext(app, a.lead))?.status === "active") return `这条消息由关注「${a.leadName ?? a.lead}」负责回复，你这里不用在群里再回；有它没有的发现，用 notify 告诉本人`;
  const held = await one<{ rule: string }>(app.db, "select rule from handled_messages where channel = 'listen-reply' and message_id = ?", replyTo);
  if (held && held.rule !== c.id) return `关注「${(await getContext(app, held.rule))?.name ?? held.rule}」已经回了这条消息，不用再回`;
  await run(app.db, "insert or ignore into handled_messages(channel,message_id,rule,at) values('listen-reply',?,?,?)", replyTo, c.id, now());
  return null;
}

/**
 * The reply goes as a draft whatever the mode: the 关注 is on drafts, it answers something put to the owner
 * and `ownerAsks` says draft, or it is a member's 关注 (his replies always go to him first: listen-member.ts).
 */
export async function mustDraft(app: App, c: ListenContext, replyTo: string | undefined) {
  if (c.knobs.reply !== "auto" || c.userId !== (await hostAccount(app)).userId) return true;
  return c.knobs.ownerAsks === "draft" && !!(await askOf(app, c, replyTo))?.toOwner;
}

/** A reply the handler of a 关注 wants to post, as a draft card for the owner. Text replies only. */
export async function draftWatchReply(app: App, d: { contextId: string; chatId: string; runId: string | null; target: Target; content: Content; delivery?: Delivery }) {
  requireIntake();
  if (!intakeCards()) return null;
  const c = await requireContext(app, d.contextId);
  const text = textOf(d.content);
  const a = await askOf(app, c, d.target.replyTo);
  const ask = a ? `${a.who ? `${a.who}：` : ""}${a.text}` : undefined;
  const caseId = await recordCase(app, c, { chatId: d.chatId, chatName: await chatName(app, d.chatId), runId: d.runId, asker: a?.who, ask: a?.text ?? "", replyTo: d.target.replyTo, draft: text });
  const payload: WatchDraft = { ...d, caseId, draft: text, ask };
  await postIntakeQuestion(app, watchDraftQuestion(c, payload, await chatName(app, d.chatId), await streak(app, c)), d.chatId);
}

/** Drafts sent unchanged since the last correction or the last time the owner was asked. */
async function streak(app: App, c: ListenContext) {
  let n = 0;
  for (const d of await casesOf(app, c, 50)) {
    if (c.knobs.promoteAskedAt && (d.decided_at ?? d.created_at) <= c.knobs.promoteAskedAt) break;
    if (d.decision === "sent") n++;
    else if (d.decision && d.decision !== "auto" && d.decision !== "quiet") break;
  }
  return n;
}

/** The owner answered a draft card. Returns the card to show instead. */
export async function decideWatchDraft(app: App, p: WatchDraft, act: string, edited: string | null, by: string) {
  requireIntake();
  const cards = intakeCards();
  if (!cards) throw new HttpError(400, "没有配置飞书");
  const decided = { by, at: now(), timeZone: app.config.timezone };
  const c = await getContext(app, p.contextId);
  const conv = c?.conversationId ?? null;
  const dropped = act === "drop" || act.startsWith("drop:");
  const text = (edited ?? p.draft).trim();
  if (dropped || !text) {
    const reason = act.slice(5) || null;
    await decideCase(app, p.caseId, "dropped", { reason });
    const why = reason && reason in WATCH_DROP_REASONS ? WATCH_DROP_REASONS[reason as DropReason] : "";
    if (conv) await addMessage(app, conv, "user", `（${c ? await whose(app, c) : "本人"}没发这条草稿${why ? `：${why}` : ""}）\n${truncate(p.draft, 400)}`, null, { command: true });
    return cards.render("watch-draft-result", { text: p.draft, sent: false, decided: { ...decided, verdict: why ? `决定不发（${why}）` : "决定不发" } });
  }
  const unchanged = text === p.draft.trim();
  const sent = await cards.deliver({ ...p.target, runId: p.runId, conversationId: conv }, unchanged ? p.content : withText(p.content, text), p.delivery);
  await decideCase(app, p.caseId, unchanged ? "sent" : "edited", { final: unchanged ? null : text, replyId: sent.messageId });
  const by_ = c ? await whose(app, c) : "本人";
  if (conv) await addMessage(app, conv, "user", unchanged ? `（${by_}确认，草稿已发出）` : `（${by_}改过后发出）\n${truncate(text, 400)}`, null, { command: true });
  if (unchanged && c) await maybeAskPromotion(app, c.id).catch((e) => console.warn(`[omem] 关注回复升档询问失败：${(e as Error).message}`));
  return cards.render("watch-draft-result", { text, sent: true, decided: { ...decided, verdict: unchanged ? "确认发送" : "改过后发送" } });
}

/** Enough drafts sent as they were: ask once whether this 关注's replies may go out by themselves. */
export async function maybeAskPromotion(app: App, contextId: string) {
  if (!intakeEnabled()) return null;
  const c = await getContext(app, contextId);
  // A member's 关注 stays on drafts (listen-member.ts): nothing to promote it to.
  if (!c || c.userId !== (await hostAccount(app)).userId || c.knobs.reply !== "draft" || await streak(app, c) < c.knobs.promoteAfter) return false;
  if (!c.knobs.wantsAuto && c.knobs.promoteAskedAt && Date.now() - Date.parse(c.knobs.promoteAskedAt) < ASK_AGAIN_MS) return false;
  if (!intakeCards()) return false;
  await saveContext(app, { id: c.id, kind: c.kind, knobs: { promoteAskedAt: now() } });
  await postIntakeQuestion(app, watchPromotionQuestion(c), c.chats[0] ?? null);
  return true;
}

export async function decidePromotion(app: App, p: { contextId: string }, act: string, by: string) {
  requireIntake();
  const c = await getContext(app, p.contextId);
  const decided = { by, at: now(), timeZone: app.config.timezone };
  if (!c) return intakeCards()!.render("watch-brief-result", { title: "已经不关注了", decided: { ...decided, verdict: "这张卡片过期了" } });
  if (c.userId !== (await hostAccount(app)).userId) return intakeCards()!.render("watch-promote-result", { title: "成员的关注回复只出草稿", color: "grey", decided: { ...decided, verdict: "这张卡片过期了" } });
  const auto = act === "auto";
  await saveContext(app, { id: c.id, kind: c.kind, knobs: { reply: auto ? "auto" : "draft", wantsAuto: false, promoteAskedAt: now() } });
  await audit(app, (await hostAccount(app)).userId, "lark.watch.reply", c.id, { reply: auto ? "auto" : "draft" });
  return intakeCards()!.render("watch-promote-result", { title: auto ? `「${c.name}」的回复以后直接发` : `「${c.name}」的回复还是先给你看`, color: auto ? "green" : "grey", decided: { ...decided, verdict: auto ? "以后直接发" : "还是先给我看" } });
}

/** The owner disliked a message the bot posted: if a 关注 posted it by itself, that 关注 goes back to drafts. */
export async function dislikedWatchReply(app: App, messageId: string) {
  if (!intakeEnabled()) return false;
  const row = await one<{ id: string; context_id: string | null; decision: string | null; final: string | null }>(app.db, "select id, context_id, decision, final from reply_samples where reply_id = ? and context_id is not null", messageId);
  if (!row?.context_id || row.decision !== "auto") return;
  const c = await getContext(app, row.context_id);
  if (!c) return;
  await decideCase(app, row.id, "disliked");
  if (c.knobs.reply !== "auto") return;
  await saveContext(app, { id: c.id, kind: c.kind, knobs: { reply: "draft", promoteAskedAt: now() } });
  await audit(app, c.userId, "lark.watch.reply", c.id, { reply: "draft", messageId });
  await notify(app, { userId: c.userId, title: `关注「${c.name}」的回复改回先给你看`, body: `你对一条自动发出的回复表示了不满意：${truncate(row.final ?? "", 200)}\n之后的回复先作为草稿给你，草稿卡片上可以选为什么不发。`, urgency: "later" });
}

/** A reply a 关注 posted by itself, kept for the dislike above and for its cases. */
export async function noteAutoReply(app: App, c: ListenContext, chatId: string, messageId: string, content: Content, replyTo?: string) {
  if (!intakeEnabled()) return;
  const a = await askOf(app, c, replyTo);
  await recordCase(app, c, { chatId, chatName: await chatName(app, chatId), runId: null, asker: a?.who, ask: a?.text ?? "", replyTo, decision: "auto", final: textOf(content) || "（卡片或文件）", replyId: messageId });
}

/** The longest “查了什么” of a case. */
export const CHECKED_MAX = 200;

// Tools (omem's, other MCP servers') under the names the backends give them: `mcp.omem.x`,
// `Tool: omem/x`, `omem_<hex> / x`, `mcp__acp_<hex>__x`, `使用 mcp__omem__x`.
const TOOL_TITLE = [/^mcp\.\w+\.(\w+)$/, /^Tool:\s*[\w-]+\/(\w+)$/, /^omem_[0-9a-f]+\s*\/\s*(\w+)$/, /^(?:使用\s*)?mcp__[\w-]+?__(\w+)$/];
/** Not what was checked: help, staying quiet, the reply itself, skills. */
const NOT_CHECKS = new Set(["omem_help", "omem_call", "stay_quiet", "lark_send", "read_skill", "list_skills"]);
/** The backend's own steps (deferred tool lookup, file reads and searches), not checks. */
const BACKEND_STEP = /^(搜索工具信息|tool_search|execute_defer_tool|Read file\b|Read\b|Search for\b|Searching\b|List(?:ed)? (?:directory|files)\b|Glob\b|Grep\b|Find files\b|Thinking\b|Write file\b|Edit file\b|View image\b)/i;
/** Commands that read files or get the shell ready rather than check anything. */
const PREP = new Set(["cat", "sed", "head", "tail", "rg", "grep", "ls", "date", "jq", "awk", "wc", "sort", "uniq", "cut", "tr", "find", "echo", "printf", "pwd", "cd", "mkdir", "touch", "set", "export", "unset", "which", "type", "test", "[", "[[", "true", "false", "sleep", "for", "do", "done", "if", "then", "else", "fi", "while", "until", "case", "esac", "tee", "xargs", "stat", "file", "realpath", "dirname", "basename", "env", "source", ".", "read", "column", "less", "more", "nl", "diff", "base64", "md5sum", "sha256sum", "open", "rm", "cp", "mv", "chmod"]);
/** Wrappers whose command is the one after them. */
const WRAPPERS = new Set(["sudo", "time", "nice", "nohup", "exec", "stdbuf"]);
/** Interpreters: what counts is the script they run. */
const INTERPRETERS = /^(node|python[\d.]*|bash|sh|zsh|deno|bun|tsx|ruby|perl)$/;
/** Options that take no value, so the word after them is a subcommand. */
const FLAG_ONLY = /^--?(no-[\w-]+|json|j|yes|y|verbose|v|quiet|q|debug|force|f|all|a|raw|pretty|dry-run|plain|silent|s|color|no-color|insecure|k|l|L)$/;

/** Shell text split into statements (newlines, `;`, `&&`, `||`), each as its first pipeline stage's words; quotes kept together. */
function statements(text: string): string[][] {
  const out: string[][] = [];
  let words: string[] = [], word = "", quote = "", piped = false;
  const endWord = () => { if (word && !piped) words.push(word); word = ""; };
  const endStatement = () => { endWord(); if (words.length) out.push(words); words = []; piped = false; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) { if (c === quote) quote = ""; else word += c; continue; }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (c === "\\" && text[i + 1] === "\n") { i++; endWord(); continue; }
    if (c === "\n" || c === ";" || (c === "&" && text[i + 1] === "&") || (c === "|" && text[i + 1] === "|")) { if (c === "&" || c === "|") i++; endStatement(); continue; }
    if (c === "|") { endWord(); piped = true; continue; }
    if (c === "&" || c === "(" || c === ")" || c === "`") { endWord(); continue; }
    if (/\s/.test(c)) { endWord(); continue; }
    word += c;
  }
  endStatement();
  return out;
}

const base = (path: string) => path.replace(/\/+$/, "").split("/").pop() ?? path;
const isWord = (w: string) => /^[A-Za-z][\w.:-]*$/.test(w);

/** A shell statement as `program subcommand`, or null for reading files, getting ready, help and the like. */
function commandOf(words: string[]): string | null {
  let i = 0;
  while (i < words.length && (/^[A-Za-z_]\w*=/.test(words[i]) || WRAPPERS.has(words[i]))) i++;
  if (words[i] === "timeout") { i++; while (i < words.length && (words[i].startsWith("-") || /^\d/.test(words[i]))) i++; }
  if (words[i] === "command" || words[i] === "builtin") return null;
  if (i >= words.length) return null;
  let program = base(words[i++]);
  if (words.slice(i).some(w => ["--help", "-h", "help", "--version", "-V", "version"].includes(w))) return null;
  if (words.some(w => /(^|\/)SKILL\.md$/i.test(w))) return null;
  if (INTERPRETERS.test(program) || program === "npx" || program === "pnpx") {
    while (i < words.length && words[i].startsWith("-") && !["-e", "-c", "--eval"].includes(words[i])) i++;
    if (i >= words.length || ["-e", "-c", "--eval"].includes(words[i])) return null;
    program = base(words[i++]).replace(/\.(m?[jt]s|py|sh|rb|pl)$/, "");
  }
  if (PREP.has(program) || !isWord(program)) return null;
  if (program === "omem" && words[i] === "tool") return words[i + 1] && isWord(words[i + 1]) && !NOT_CHECKS.has(words[i + 1]) ? words[i + 1] : null;
  let sub: string | undefined;
  for (; i < words.length; i++) {
    const w = words[i];
    if (w.startsWith("-")) {
      // `--name value`: the value is skipped, unless the option takes none.
      if (!w.includes("=") && !FLAG_ONLY.test(w) && i + 1 < words.length && !words[i + 1].startsWith("-")) i++;
      continue;
    }
    if (isWord(w)) sub = w;
    break;
  }
  // Reading a skill through the command itself (`x skill get …`, `x self skill …`).
  if (sub && [sub, words[i + 1]].some(w => w && /^skills?$/i.test(w))) return null;
  return sub ? `${program} ${sub}` : program;
}

/** One tool step's title as what it checked: omem's tool name, `program subcommand`, or nothing. */
export function checkedNames(title: string): string[] {
  const t = title.trim().replace(/^`([\s\S]*)`$/, "$1");
  if (!t || BACKEND_STEP.test(t)) return [];
  for (const re of TOOL_TITLE) {
    const m = t.match(re);
    if (m) return NOT_CHECKS.has(m[1]) || BACKEND_STEP.test(m[1]) ? [] : [m[1]];
  }
  if (/^[a-z][a-z0-9_]*$/.test(t) && t.includes("_")) return NOT_CHECKS.has(t) ? [] : [t];
  return statements(t).flatMap(words => commandOf(words) ?? []);
}

/** What steps looked at, in a line of at most CHECKED_MAX characters: each name once with how often. */
export function checkedLine(titles: string[]): string | null {
  const counts = new Map<string, number>();
  for (const title of titles) for (const name of checkedNames(title)) counts.set(name, (counts.get(name) ?? 0) + 1);
  const items = [...counts].map(([n, k]) => (k > 1 ? `${n}×${k}` : n));
  if (!items.length) return null;
  const more = (n: number) => (n ? ` 等 ${n} 项` : "");
  let line = "";
  for (let i = 0; i < items.length; i++) {
    const next = line ? `${line}、${items[i]}` : items[i];
    const rest = items.length - i - 1;
    if (next.length + more(rest).length <= CHECKED_MAX) { line = next; continue; }
    return line ? line + more(items.length - i) : truncate(items[i], CHECKED_MAX - more(rest).length) + more(rest);
  }
  return line;
}

/** What a run looked at, in a line (its tool calls by name, its commands by program): the “查了什么” of a case. */
export async function checkedOf(app: App, runId: string | null) {
  if (!runId) return null;
  const rows = await all<{ title: string | null }>(app.db, "select json_extract(data, '$.title') title from run_events where run_id = ? and type = 'tool' and json_extract(data, '$.status') = 'completed'", runId);
  return checkedLine(rows.map(r => String(r.title ?? "")));
}

/** A 关注's handler looked at a batch and said nothing: a case (the owner replying there later teaches when to speak). */
export async function noteQuiet(app: App, c: ListenContext, runId: string, messageIds: string[], reason: string) {
  if (!intakeEnabled()) return;
  if (!c.conversationId || !messageIds.length) return null;
  const batch = (await all<{ text: string; meta: string }>(app.db, `select text, meta from messages where conversation_id = ? and id in (${messageIds.map(() => "?").join(",")}) order by created_at`, c.conversationId, ...messageIds))
    .map((m) => ({ text: m.text.replace(/\n（飞书消息[\s\S]*$/, "").trim(), meta: json<{ speaker?: string; chatId?: string; externalId?: string; backlog?: boolean }>(m.meta, {}) }));
  await noteBatchVerdict(app, c, batch, "stay_quiet", "quiet", runId);
  // Only people's messages from a group: the host's own (a 持续跟进 wake, a rule's hand-over) are no case.
  const msgs = batch.filter((m) => typeof m.meta.speaker === "string" && !!m.meta.externalId && !m.meta.backlog);
  if (!msgs.length) return null;
  const first = msgs[0];
  const chatId = first.meta.chatId ?? c.chats[0];
  if (!chatId) return null;
  const id = newId("rs");
  const at = now();
  await run(
    app.db,
    `insert into reply_samples(id,handle_run,channel,chat_id,chat_kind,chat_name,asker_name,ask,message_ids,last_ms,decision,reason,decided_at,created_at,context_id,source,checked,user_id)
     values(?,?,'lark',?,'group',?,?,?,?,?,'quiet',?,?,?,?,?,?,?)`,
    id, runId, chatId, await chatName(app, chatId), String(first.meta.speaker ?? ""), truncate(msgs.map((m) => `${m.meta.speaker}：${m.text}`).join("\n"), 800),
    JSON.stringify(msgs.map((m) => m.meta.externalId).filter(Boolean)), Date.now(), truncate(reason, 300), at, at, c.id, caseSource(c), await checkedOf(app, runId), c.userId,
  );
  return id;
}

export function watchBriefQuestion(c: ListenContext, revised: boolean) {
  const b = c.brief!;
  return intakeQuestion(c.userId, "watch-brief", { contextId: c.id, at: b.at }, { c, revised }, `关注「${c.name}」之前跟你对一下`, ["confirm", "stop"], ["按这个来", "不关注了"], c.conversationId, null,
    { fields: [{ id: "handle", label: "要处理哪些消息", type: "textarea", required: false, default: b.handle.join("\n") }, { id: "skip", label: "哪些不处理", type: "textarea", required: false, default: b.skip.join("\n") }, { id: "valid", label: "什么样的结论才值得发出来", type: "textarea", required: false, default: b.valid }] });
}
export function watchDraftQuestion(c: ListenContext, p: WatchDraft, name: string, sentInRow: number) {
  const reasons = Object.keys(WATCH_DROP_REASONS) as DropReason[];
  return intakeQuestion(c.userId, "watch-draft", p as unknown as Record<string, unknown>, { c, p, name, sentInRow }, `在「${name}」回复吗？`, ["send", ...reasons.map(reason => `drop:${reason}`)], ["发送", ...reasons.map(reason => reason === "self" ? WATCH_DROP_REASONS[reason] : `不发：${WATCH_DROP_REASONS[reason]}`)], c.conversationId, p.runId,
    { fields: [{ id: "reply", label: "回复内容（可以直接改）", type: "textarea", required: false, default: p.draft.slice(0, 2000) }] });
}
export function watchPromotionQuestion(c: ListenContext) {
  return intakeQuestion(c.userId, "watch-promote", { contextId: c.id }, { c }, `关注「${c.name}」的回复以后直接发吗？`, ["auto", "draft"], ["以后直接发", "还是先给我看"], c.conversationId);
}
registerIntakeHandler("watch-brief", (app, p, action, form, by) => decideBrief(app, p as { contextId: string; at: string }, action, form, by));
registerIntakeHandler("watch-draft", (app, p, action, form, by) => decideWatchDraft(app, p as WatchDraft, action, form ? String(form.reply ?? "") : null, by));
registerIntakeHandler("watch-promote", (app, p, action, _form, by) => decidePromotion(app, p as { contextId: string }, action, by));
