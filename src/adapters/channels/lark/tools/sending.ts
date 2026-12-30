import { seqFilter, seqMap } from "../../../../core/seq.ts";
import { extensions } from "../../../../kernel/modules/extension-points.ts";
import { z } from "zod";
import type { ToolContext } from "../../../../kernel/tools/context.ts";
import { larkConfig } from "../module/config.ts";
import { getRun } from "../../../../kernel/agent/run/runs.ts";
import { requireReply } from "../../../../kernel/runs/reply-tools.ts";
import { HttpError, now, localStamp } from "../../../../core/util.ts";
import { one } from "../../../../core/db.ts";
import { OWNER, userName } from "../../../../core/users.ts";
import { can, isOwner } from "../../../../kernel/identity/permissions.ts";
import { larkOpenIdOf } from "../identity/open-id.ts";
import { moduleDef } from "../../../../kernel/tools/registry.ts";
import { runThread, writeSpace } from "../../../../kernel/tools/scope.ts";
import { situationQuestionOfRun, situationOfRun, situationChatScope, situationDraftRun, situationSendError } from "../../../../loops/situations/chat.ts";
import { getContext } from "../../../../loops/intake/listen.ts";
import { recordSituationMark } from "../../../../loops/situations/marks.ts";
import { actingFor } from "../../../../loops/rules/acting.ts";
import { type LarkTargetArgs, inMemberGroup, memberPostScope, larkGuard, larkDelivery, deliveryNote, larkTarget, cardBlock } from "./delivery.ts";
import { isToolOwner } from "../../../../kernel/identity/tools.ts";
import { ownTurn, taskInput } from "../../../../kernel/tools/turn.ts";
import { runSendFile } from "../../../../kernel/tools/files.ts";
import { changeWords, beforeBehavior, noteBehavior } from "../../../../loops/improve/behavior-changes.ts";
import { getItem } from "../../../../context/items/store.ts";

const def = moduleDef("lark");

/** 规则的运行在回它自己的触发消息。 */
async function answersTrigger(ctx: ToolContext, replyTo?: string) {
  if (!ctx.runId || !replyTo) return false;
  const { rule, triggers } = (await getRun(ctx.app, ctx.runId)).input as { rule?: unknown; triggers?: { messageId: string | null }[] };
  return !!rule && !!triggers?.some(t => t.messageId === replyTo);
}

export async function larkPost(ctx: ToolContext, t: LarkTargetArgs, content: import("../messages/lark-send.ts").Content, opts: { allowed?: string[]; waitForAction?: boolean } = {}) {
  // 纯文本不认加粗、也放不下末尾那行小字：规则回自己的触发消息时一律按 Markdown 发。
  if ("text" in content && await answersTrigger(ctx, t.reply_to)) content = { markdown: content.text };
  const originalContent = content;
  const send = await import("../messages/lark-send.ts");
  const lastQuestion = await situationQuestionOfRun(ctx.app, ctx.runId);
  const situationQuestion = t.reply_to && lastQuestion ? await situationQuestionOfRun(ctx.app, ctx.runId, t.reply_to) : lastQuestion;
  if (lastQuestion && !situationQuestion) throw new HttpError(403, "只能回复本轮接管的提问消息");
  const questionInstance = situationQuestion && await situationOfRun(ctx.app, ctx.runId, ctx.userId);
  if (situationQuestion && questionInstance?.chatId) {
    if ((t.chat_id && t.chat_id !== questionInstance.chatId) || t.user_id) throw new HttpError(403, "这次提问只能回复在绑定群里");
    t = { ...t, chat_id: questionInstance.chatId, reply_to: situationQuestion.messageId, in_thread: !!situationQuestion.topicId };
    ctx = { ...ctx, larkBot: situationQuestion.bot };
  }
  const chat = await larkGuard(ctx, t);
  if (ctx.larkDraft && ctx.runId && ("text" in content || "markdown" in content)) {
    const notice = (await getRun(ctx.app, ctx.runId)).input.fromNotice as { id: string } | undefined;
    if (notice) {
      if (!chat || t.user_id || t.reply_to || t.urgent?.length || t.only_to?.length)
        throw new HttpError(403, "事项群提醒只能指定群、正文和要 @ 的人");
      const draftNoticeSend = extensions("itemNoticeDraft")[0];
      if (!draftNoticeSend) throw new HttpError(409, "事项模块已关闭");
      return draftNoticeSend(ctx, notice.id, { chat_id: chat, text: "text" in content ? content.text : underTitle(content.title, content.markdown), mentions: t.mentions });
    }
  }
  const delivery = await larkDelivery(ctx, t, chat);
  const { resolveCitations, resolveCardCitations } = await import("../../../../kernel/channels/common.ts");
  const cite = { runId: ctx.runId, chatId: chat ?? undefined };
  if ("text" in content) content = { text: await resolveCitations(ctx.app, content.text, cite) };
  else if ("markdown" in content) content = { ...content, markdown: await resolveCitations(ctx.app, content.markdown, cite) };
  else if ("card" in content) content = { card: await resolveCardCitations(ctx.app, content.card, cite) };
  if (situationQuestion && !("card" in content) && !("image" in content) && !("file" in content)) {
    const prefix = `<at id=${situationQuestion.senderId}></at> `;
    if ("text" in content) content = { ...content, text: prefix + content.text };
    else if ("markdown" in content) content = { ...content, markdown: prefix + content.markdown };
    else if ("post" in content) content = { post: { ...content.post, markdown: prefix + content.post.markdown } };
  }
  const skipped: string[] = [];
  if (t.mentions?.length) {
    // Real @-mentions using IDs verified for the sending bot (see lark-people.ts).
    const { applyMentions, applyCardMentions, resolveMention, ChatMemberAbsentError } = await import("../identity/lark-people.ts");
    const people = [];
    for (const who of t.mentions) {
      try { people.push(await resolveMention(ctx.app, who, chat)); }
      catch (e) {
        if (!(e instanceof ChatMemberAbsentError)) throw e;
        skipped.push(e.who);
      }
    }
    // An omitted mention must not look like a successful notification in the posted text.
    const plain = (text: string) => skipped.reduce((out, name) => out.replaceAll(`@${name}`, name), text);
    if ("text" in content) content = { text: plain(content.text) };
    else if ("markdown" in content) content = { ...content, markdown: plain(content.markdown) };
    if ("text" in content) content = { text: applyMentions(content.text, people, "text") };
    // Another app's bot: an @ in a card does not reach it (it shows as a bare id), one in a post does.
    else if ("markdown" in content && people.some((p) => "bot" in p && p.bot))
      content = { post: { markdown: content.markdown, title: content.title, mentions: people.map((p) => ("all" in p ? "all" : p.userId)) } };
    else if ("markdown" in content) content = { ...content, markdown: applyMentions(content.markdown, people, "card") };
    else if ("card" in content && people.length) content = { card: applyCardMentions(content.card, people) };
  }
  // A card only some people may act on, posted in a group: it @s them, unless the agent named whom to @.
  // Only ids this bot is known to use (the owner's, people it has seen): an unknown one fails the whole card.
  if (opts.waitForAction && opts.allowed?.length && "card" in content && !t.mentions?.length && !t.user_id && chat && !await send.larkPrivateChat(ctx.app, chat)) {
    const main = !ctx.larkBot || ctx.larkBot === "main";
    const ownerOpenId = main ? larkConfig(ctx.app).ownerOpenId : undefined;
    const known = await seqFilter(opts.allowed, async (id) => (main && id === ownerOpenId) || !!await one(ctx.app.db, `select 1 from lark_people where ${main ? "bot_open_id = ? or " : ""}user_id = ?`, ...(main ? [id, id] : [id])));
    // An `@名字` the card already writes for one of them becomes that mention, not a second one on top.
    const nameOf = async (id: string) => (await one<{ name: string }>(ctx.app.db, `select name from lark_people where ${main ? "bot_open_id = ? or " : ""}user_id = ? limit 1`, ...(main ? [id, id] : [id])))?.name ?? "";
    const json = JSON.stringify(content.card);
    const { applyCardMentions } = await import("../identity/lark-people.ts");
    content = { card: applyCardMentions(content.card, await seqMap(known.filter((id) => !json.includes(`<at id=${id}>`)), async (id) => ({ userId: id, name: await nameOf(id), email: null }))) };
  }
  // Someone the task needs in the chat (an approver, the person to confirm) can be brought in: say how.
  const invitable = skipped.length && (!ctx.tools || ctx.tools.has("lark_invite"));
  const skippedNote = skipped.length
    ? `；已跳过不在目标群的 @ 对象：${[...new Set(skipped)].join("、")}。${invitable ? "只是知会的不用重试；要他们在群里参与（审批卡片、确认、回复）就用 lark_invite 把他们拉进这个群（在卡片上批准后执行），拉进来后再发。" : "无需重试或在群内说明。"}`
    : "";
  // Posting into the chat this run is answering in a topic: stay inside that topic (files,
  // follow-ups) instead of landing at the top of the chat.
  let target: import("../messages/lark-send.ts").Target = delivery.onlyTo ? { chatId: chat! } : { chatId: t.chat_id ?? (t.reply_to ? undefined : chat ?? undefined), userId: t.user_id, replyTo: t.reply_to, inThread: t.in_thread, bot: ctx.larkBot };
  if (!t.reply_to && !t.user_id && chat && !delivery.onlyTo) {
    const convId = await runThread(ctx);
    const conv = convId ? await one<{ external_id: string | null; last: string | null }>(ctx.app.db, "select external_id, json_extract(settings,'$.lastMessageId') last from conversations where id = ?", convId) : undefined;
    const [convChat, topic] = (conv?.external_id ?? "").split("#");
    if (topic && convChat === chat && conv?.last) target = { replyTo: conv.last, inThread: true, bot: ctx.larkBot };
  }
  const trial = await import("../../../../loops/intake/watch-trial.ts");
  // A 关注's handler posting in one of its groups (channels/listen.ts): one 关注 answers a message, and
  // what it posts is a case.
  const listening = chat && !t.user_id ? await trial.contextOfRun(ctx.app, ctx.runId) : null;
  if (listening && listening.kind !== "situation" && !extensions("watchContexts").length) throw new HttpError(409, "关注模块已关闭");
  const watched = listening && listening.kind !== "situation" && listening.chats.includes(chat!) ? listening : null;
  const textual = !("card" in content) && !("image" in content) && !("file" in content);
  // A member's run in a 关注 (his own, channels/listen-member.ts): only a text reply in its groups, as a draft card to him.
  const memberWatch = ctx.userId !== OWNER ? await trial.contextOfRun(ctx.app, ctx.runId) : null;
  if (memberWatch && memberWatch.kind !== "situation" && (!watched || !textual || memberWatch.userId !== ctx.userId))
    throw new HttpError(403, "成员的关注只能在它的群里回复文字，先作为草稿给他确认");
  const replies = await requireReply(ctx.app, ctx.runId, { chatId: chat ?? undefined, replyTo: target.replyTo });
  if (watched) {
    const why = await trial.claimReply(ctx.app, watched, target.replyTo);
    if (why) throw new HttpError(409, why);
  }
  const situation = await situationOfRun(ctx.app, ctx.runId, ctx.userId);
  // 发起网络请求后，另一条到达路不能再换人。
  const startDelivery = async () => { for (const claim of replies) await claim.finish(); };
  const noteReply = async (verdict: "answered" | null) => {
    if (watched || situation) await trial.noteBatchAction(ctx.app, await getRun(ctx.app, ctx.runId!), verdict, replies, { chatId: chat!, replyTo: target.replyTo });
  };
  if (situation) {
    const { chats, draft } = await situationChatScope(ctx.app, situation);
    const forMember = actingFor(ctx);
    if (!draft && (ctx.larkDraft || forMember && !await can(ctx.app, forMember, "lark.send")))
      throw new HttpError(403, "回复方式或发送权限已变，不能把草稿直接发到群里");
    if (!chat || !chats.includes(chat)) throw new HttpError(403, "本次任务不能往这个飞书会话发消息：这一次的群或回复档已改");
    if (!situationQuestion && target.replyTo && await extensions("situationReply")[0]?.otherTarget(ctx.app, situation.contextId, chat, target.replyTo))
      throw new HttpError(409, "这条消息在找别人，不替本人起草或发送回复");
    ctx = { ...ctx, larkDraft: draft };
  }
  const follow = situation ? await getContext(ctx.app, situation.contextId) : null;
  if (situation && follow?.knobs.reply === "shadow") {
    await recordSituationMark(ctx.app, situation, "shadow", { content, target, evidence: ("text" in originalContent ? originalContent.text : "markdown" in originalContent ? originalContent.markdown : "post" in originalContent ? originalContent.post.markdown : JSON.stringify(originalContent)) }, ctx.runId);
    await noteReply(null);
    return "已按“只记不发”保存回复，没有发到群里。";
  }
  if (watched && textual && (ctx.larkDraft || await trial.mustDraft(ctx.app, watched, target.replyTo))) {
    // A card only the owner sees, editable, and what they decide is learned from.
    await startDelivery();
    await trial.draftWatchReply(ctx.app, { contextId: watched.id, chatId: chat!, runId: ctx.runId ?? null, target, content, delivery });
    await noteReply(null);
    const to = watched.userId === OWNER ? "本人" : await userName(ctx.app, watched.userId);
    return `已作为草稿发给${to}确认（只有${to}看得到，还没有发出）。${skippedNote}`;
  }
  if (ctx.larkDraft) {
    // Draft: the owner sees exactly what would be sent and decides. In a rule working for the member it
    // switched to (runAsFor member), that member is who confirms: the card goes to their private chat.
    // Someone's own rule (rules/members/actions.ts) drafts to them.
    const member = actingFor(ctx) ?? (await isOwner(ctx.app, ctx.userId) ? null : ctx.userId);
    const ownerTarget = member ? await larkOpenIdOf(ctx.app, member) : larkConfig(ctx.app).ownerOpenId;
    if (!ownerTarget) throw new HttpError(400, member ? `草稿要发给${await userName(ctx.app, member)}确认，但他没有关联飞书账号` : "草稿需要知道本人的飞书 open_id（lark.ownerOpenId）");
    const preview = "markdown" in content ? content.markdown : "text" in content ? content.text : "post" in content ? content.post.markdown : "card" in content ? "（一张交互卡片，发送后可见）" : "（图片或文件）";
    const { draftReplyCard } = await import("../cards/draft-reply.ts");
    const card = (revision?: string) => draftReplyCard(ctx.app, { chat, target, preview, member, revision, situationName: follow?.name, deliveryNote: send.cardText(deliveryNote(delivery)) });
    await startDelivery();
    const reviewerId = member ?? ctx.userId;
    const to = member ? await userName(ctx.app, member) : "本人";
    if (situation && chat) {
      const { openSituationDraft } = await import("../cards/situation-drafts.ts");
      const state = await openSituationDraft(ctx.app, { conversationId: situation.conversationId, runId: ctx.runId, to: ownerTarget,
        payload: { target, content, delivery, situationChat: chat, reviewerId }, card });
      await noteReply(null);
      const result = { same: "已有相同草稿，未重复发送，等", updated: "已更新原来的草稿，等", replaced: "旧草稿已失效，新草稿已发给", created: "已作为草稿发给" }[state];
      return `${result}${to}确认（还没有发到群里）。如需改稿，仍回复同一条原消息，只写给群里看的正文。${skippedNote}`;
    }
    const sent = await send.sendLark({ userId: ownerTarget }, { card: await card() });
    await send.recordInteraction(ctx.app, { messageId: sent.messageId, chatId: null, conversationId: await runThread(ctx), runId: ctx.runId, purpose: "draft", allowed: [ownerTarget], payload: { target, content, delivery, reviewerId } });
    await noteReply(null);
    return `已作为草稿发给${to}确认（还没有发出）。${skippedNote}`;
  }
  await startDelivery();
  // 一轮里处理几条触发时，除了最后的回答，其余的由它逐条发出去：同样是规则的结论，写上是哪次运行、哪个 AI。
  if ("markdown" in content && await answersTrigger(ctx, target.replyTo)) {
    const { answerNote } = await import("../bot/messages.ts");
    content = { ...content, note: await answerNote(ctx.app, ctx.runId ?? null) };
  }
  const sent = await send.deliverLark({ ...target, runId: ctx.runId ?? null, conversationId: await runThread(ctx) }, content, delivery);
  await noteReply("answered");
  if (situation) await recordSituationMark(ctx.app, situation, "first-response", { messageId: sent.messageId, elapsedMs: Date.now() - Date.parse(situation.startedAt), by: "bot" }, ctx.runId);
  if (watched) try { await trial.noteAutoReply(ctx.app, watched, chat!, sent.messageId, content, target.replyTo); } catch {}
  // A rule's silent agent that spoke in a topic follows it: replies there come back to it.
  if (ctx.runId && chat && sent.threadId) {
    const input = ((await getRun(ctx.app, ctx.runId)).input ?? {}) as { silent?: unknown; rule?: { id: string }; spec?: string; handoff?: { from: string; runId: string } };
    if (input.silent && input.rule && input.spec) {
      const { followTopic } = await import("../../../../loops/rules/context.ts");
      // Handed over within a rule: replies go back to the agent the rule chose, which may hand on again.
      const owner = input.handoff ?? { from: input.spec, runId: ctx.runId };
      await followTopic(ctx.app, { ruleId: input.rule.id, runId: owner.runId, spec: owner.from, chatId: chat, topicId: sent.threadId });
    }
  }
  const memberCard = "card" in content && !isToolOwner(ctx.userId);
  if (opts.waitForAction || memberCard)
    for (const id of sent.ephemeral ?? [sent.messageId])
      await send.recordInteraction(ctx.app, { messageId: id, chatId: chat, conversationId: await runThread(ctx), runId: ctx.runId, purpose: "agent", allowed: opts.allowed ?? [], payload: memberCard ? { postedBy: ctx.userId, bot: ctx.larkBot ?? "main" } : {} });
  return `已发送 ${sent.messageId}${sent.threadId ? `（话题 ${sent.threadId}）` : ""}${deliveryNote(delivery)}${skippedNote}`;
}

/** 同一个群、同一条消息下的：退回以后再发的那一次按它认。 */
const landsAt = (a: LarkTargetArgs) => a.reply_to ?? a.chat_id ?? a.user_id ?? "";
const underTitle = (title: string | undefined, body: string) => title ? `# ${title}\n\n${body}` : body;
const written = { output: "lark-message", kind: "message", label: "飞书消息" } as const;

export function registerLarkSendTool() {
  def({
    name: "lark_send",
    available: async (app, userId, turn) => await inMemberGroup(app, userId, turn) ||
      !!await extensions("watchContexts")[0]?.ownWatchRun(app, userId, turn?.runId) ||
      !!(await taskInput(app, userId, turn?.runId))?.ownReply || await situationDraftRun(app, userId, turn?.runId),
    description:
      "用飞书机器人发消息或回复：文本、Markdown（标题、列表、加粗、链接、<font color='red'>颜色</font>）。@ 人或已知机器人用 mentions，不要自己拼 <at>。邮箱查不到时可用明确的群成员姓名，工具会核对目标群，不按姓名合并跨应用身份。reply_to + in_thread=true 可以开话题回复。发之前想清楚是否真的需要发、发给谁。",
    write: true,
    writes: { ...written, text: a => underTitle(a.title, a.markdown ?? a.text ?? ""), target: landsAt },
    schema: larkTarget.extend({ text: z.string().optional(), markdown: z.string().optional(), title: z.string().optional() }),
    handler: async (ctx, a) => {
      if (!a.text && !a.markdown) throw new HttpError(400, "需要 text 或 markdown");
      if (ctx.larkDraft && await situationDraftRun(ctx.app, ctx.userId, ctx.runId)) {
        if (a.user_id || a.urgent?.length || a.only_to?.length) throw new HttpError(403, "跟进草稿只能回复绑定的群，不能加急或单独指定收件人");
        ctx = { ...ctx, larkPowers: undefined };
      } else ctx = await memberPostScope(ctx, a, false);
      return larkPost(ctx, a, a.markdown ? { markdown: a.markdown, title: a.title } : { text: a.text! }).catch(async error => {
        if (!await situationOfRun(ctx.app, ctx.runId, ctx.userId)) throw error;
        throw situationSendError(error, !ctx.tools || ctx.tools.has("lark_invite"));
      });
    },
  });
}

/** 原始卡片 JSON 里给人看的字：正文、纯文本；按钮和输入框上的不算。 */
function rawCardWords(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(rawCardWords);
  if (!node || typeof node !== "object") return [];
  const { tag, content, ...rest } = node as { tag?: string; content?: unknown };
  if (tag && /^(?:button|input|select|multi_select|date_picker|picker|checker|overflow)/.test(tag)) return [];
  return [...(typeof content === "string" ? [content] : []), ...rawCardWords(Object.values(rest))];
}
/** 一张卡片里给人看的字；表单和按钮不算。 */
function cardWords(a: { title?: string; blocks?: z.infer<typeof cardBlock>[]; raw_card?: Record<string, unknown> }) {
  if (a.raw_card) {
    const { header, ...body } = a.raw_card;
    return underTitle(rawCardWords(header).join(" "), rawCardWords(body).join("\n\n"));
  }
  return underTitle(a.title, (a.blocks ?? []).flatMap(b => "markdown" in b ? b.markdown : "fields" in b ? b.fields.map(f => `${f.label}：${f.value}`).join("\n") : "note" in b ? b.note : []).join("\n\n"));
}

export function registerLarkCardTool() {
  def({
    name: "lark_card",
    available: inMemberGroup,
    description:
      "发一张飞书交互卡片：标题+颜色、Markdown、字段、按钮、表单（输入框、下拉、选人、日期、勾选；字段的 label 写成问题）。按钮和表单的操作回到原会话或发卡的任务，按原账号的权限接着处理。临时借用登录期间发的卡不能用来续办。allowed 限定谁可以操作（open_id 列表，lark_read 查到的也行；'owner' 表示本人），其他人点了会被拒绝；发在群里时卡片开头自动 @ 他们，给了 mentions 就只 @ mentions（几个人都能批、只 @ 其中一位时这样写）。复杂排版可传 raw_card（Card 2.0 JSON，结构见 lark-cli skills read lark-im/references/card/card-2.0-schema.md）。" +
      "传 message_id 时改为原地更新那张机器人发过的卡片（例如处理完后把按钮换成“已处理 by xx”）：传完整的新内容（blocks 或 raw_card），发送目标、allowed 这些不用传。",
    write: true,
    writes: { ...written, text: cardWords, target: a => a.message_id ?? landsAt(a) },
    schema: larkTarget.extend({
      message_id: z.string().optional().describe("要原地更新的卡片（om_…）；不传就是发一张新的"),
      title: z.string().optional(),
      color: z.string().optional().describe("blue wathet turquoise green yellow orange red carmine violet purple indigo grey"),
      blocks: z.array(cardBlock).optional(),
      raw_card: z.record(z.string(), z.any()).optional(),
      allowed: z.array(z.string()).optional(),
      wide: z.boolean().optional(),
    }),
    handler: async (ctx, a) => {
      const { buildCard, updateLarkCard } = await import("../messages/lark-send.ts");
      ctx = await memberPostScope(ctx, a, true);
      const card = a.raw_card ?? buildCard({ title: a.title, color: a.color, blocks: (a.blocks ?? []) as never, wide: a.wide });
      if (a.message_id) {
        await larkGuard(ctx, { reply_to: a.message_id });
        if (ctx.larkDraft) throw new HttpError(403, "草稿模式不能更新已发卡片");
        if (!isToolOwner(ctx.userId)) {
          const prior = await one<{ payload: string }>(ctx.app.db, "select payload from card_interactions where message_id=? and purpose='agent' order by created_at desc limit 1", a.message_id);
          const sent = prior && JSON.parse(prior.payload);
          if (sent?.postedBy !== ctx.userId || sent.bot !== (ctx.larkBot ?? "main")) throw new HttpError(403, "只能更新自己用本机器人发出的业务卡片");
        }
        const { resolveCardCitations } = await import("../../../../kernel/channels/common.ts");
        await updateLarkCard(a.message_id, await resolveCardCitations(ctx.app, card, { runId: ctx.runId }), ctx.larkBot);
        return "已更新卡片";
      }
      const owner = larkConfig(ctx.app).ownerOpenId;
      // An open_id read through lark-cli belongs to another app: store the one this bot sees, so the
      // card's @ reaches the person and the click matches (lark-actions.ts `mayAct` also maps old cards).
      const main = !ctx.larkBot || ctx.larkBot === "main";
      const botId = async (x: string) => (main ? (await one<{ id: string }>(ctx.app.db, "select bot_open_id id from lark_people where cli_open_id = ? and bot_open_id is not null", x))?.id : undefined) ?? x;
      const allowed = [...new Set(await seqMap(a.allowed ?? [], async (x) => (x === "owner" ? (owner ?? x) : await botId(x))))];
      const interactive = JSON.stringify(card).includes('"callback"') || JSON.stringify(card).includes('"form"');
      return larkPost(ctx, a, { card }, { allowed, waitForAction: interactive });
    },
  });
}

export function registerLarkFileAndWatchTools() {
  def({
    name: "lark_send_file",
    description: "用飞书机器人发送本地图片或文件（图片按图片消息发，其他按文件发，≤30MB）。path 写这次运行看得到的文件：在沙箱里就是沙箱里的路径（本轮 /tmp、工作区、$OMEM_ARTIFACTS 里的文件），也可以是 /api/files/ 下的文件，或这次运行的产物地址（/api/artifacts/…，make_qr 返回的）。私发本轮提问人的官方登录码只填 path 和 user_id=self_login_qr，限 PNG，五分钟最多三张，失败不可改发到群。",
    write: true,
    schema: larkTarget.extend({ path: z.string() }),
    handler: async (ctx, a) => {
      if (a.user_id === "self_login_qr") return (await import("./login-qr.ts")).sendLoginQr(ctx, a);
      const { uploadLark } = await import("../messages/lark-send.ts");
      await larkGuard(ctx, a);
      if (a.only_to?.length) throw new HttpError(400, "图片和文件不能只给部分人看：先发一张只给他们看的卡片说明，再把文件发给需要的人");
      const file = await runSendFile(ctx, a.path);
      if (ctx.larkDraft) return larkPost(ctx, a, { text: `（文件 ${a.path}）` });
      return larkPost(ctx, a, await uploadLark(file, ctx.larkBot));
    },
  });

  def({
    name: "set_chat_watch", readsOwnerData: true,
    description:
      "设一个「关注」：之后它的群里的消息按批交给你（spec=assistant，默认）或一个更合适的 Agent 档案，在一个上下文里读，有能回答的、要排查的、要本人知道的再动手，其余不管。本人说“帮我盯一下这个群”“这个群有问题你先帮我排查”“这几个群都是 X 需求的，帮我看着”时用；长期的分工（报警群→告警 Agent）也用它。" +
      "一个关注可以有几个群（chat_id 加 chats），一个群也可以在几个关注里（不同的事分散在几个群）：同一条消息只由最具体的那个关注回复。改已有的关注传 context：关注 id，或本人叫它的名字（“把退款值班的关注改成只看 @ 我的”传 context=退款值班）；只传 chat_id 时改这个群唯一的那个。本人在网页上关注页的“设置”里能调的，这里都能改，本人对你说一句就行。" +
      "关注一件事传 item（事项 id）：群默认是这件事和下面各项关联的群，默认只读（新内容记成这件事的变化），本人要你在这些群里回答这件事的问题时再给 reply 和 brief。本人要多看一个群传 chat_id，要它只看某几个群传 chats（完整列表，没列的就不看了）：之后照这个读，事项的材料变了也不会改回去。" +
      "note 写本人要的东西（原话）；until 按本人的说法定（2h、3d、ISO 时间；本人说长期才用 never，默认 3d）；batch_minutes 是来了新消息后等几分钟、攒成一批再看（默认 10；@ 本人或机器人的 30 秒内就看；没有新消息不会看）。" +
      "要在群里回复的（reply 为 draft、auto）必须带 brief：先读这些群最近的消息（read_conversation 或 lark_chat_history），按本人的话拟出要处理哪些消息、哪些不处理、什么样的结论才值得发；宿主把它发给本人确认（只有本人看得到的卡片），本人可以改。" +
      "reply=auto 也先试运行：回复先是只有本人看得到的草稿，本人连续照发几条后宿主会问要不要直接发；只有本人明确说“不用给我看、直接发”时才传 trial=false。" +
      "其余是可调的做法，本人没说就不传（用默认）：listen 看哪些消息（addressed 只看 @ 本人或机器人的 / relevant 和说明相关的，默认 / all 每条都看）、prefilter（看相关的时先用小模型筛一遍：false 每批都交给你）、depth 查到什么程度（answer 能直接答的才答，不去查 / investigate 值得查的去查技能、日志、代码，默认）、owner_asks 问本人或要本人拍板的（notify 只私下告诉本人，默认 / draft 拟一条回复给本人看 / answer 可以替本人答）、others_asks 找别人或别的机器人的（leave 不管，默认 / handle 能帮上也处理）、backlog 关注开始前还没人答的（off 不管 / 24h 最近一天的，默认 / 72h 最近三天的）、strictness 打扰门槛（0.5–0.95，越高越少打扰）、per_day 每天最多看几批（默认 20，@ 本人或机器人的不受限）、meetings 群里开会时（off 不管 / ask 问本人要不要进会，默认 / listen 直接进会旁听）、assist 事情型关注主动推进（off / suggest / act）。" +
      "本人说“别自动回了”是改 reply（draft 或 none），不是 remove；说不用关注了才 remove=true。机器人不在群里时回复不了、也收不到实时消息：先用 lark_invite（bots: [\"self\"]）把 omem 的机器人拉进群。",
    write: true,
    schema: z.object({
      ...changeWords,
      chat_id: z.string().optional().describe("群 chat_id（oc_…）：当前群从会话里看，分享的群在消息里，也可用 list_lark_chats 查"),
      chats: z.array(z.string()).max(20).optional().describe("同一个关注的其余群（合成一个上下文）；改已有关注时传完整的群列表"),
      context: z.string().optional().describe("要改的关注：id（ctx…）或本人叫它的名字"),
      item: z.string().optional().describe("事项 id：设这件事的关注（群默认取事项关联的群）"),
      name: z.string().max(80).optional().describe("关注的名字，例如“单 B 值班”“异常通知需求”；不传用群名（事项用事项标题）"),
      spec: z.string().optional().describe("谁来处理：assistant（主助手，默认）或 Agent 档案名"),
      note: z.string().optional().describe("本人要的东西，原话"),
      until: z.string().optional().describe("到什么时候：2h、3d、ISO 时间或 never；默认 3d"),
      batch_minutes: z.number().min(0).max(24 * 60).optional().describe("来了新消息后等几分钟、攒成一批再看，默认 10；0 是来一条看一条"),
      reply: z.enum(["none", "draft", "auto"]).optional(),
      brief: z
        .object({
          handle: z.array(z.string().trim().min(1).max(200)).min(1).max(12).describe("要处理的消息，每项一类，写具体（例如“用户报的页面报错，带 UID 或截图的”）"),
          skip: z.array(z.string().trim().min(1).max(200)).max(12).describe("不处理的消息，每项一类"),
          valid: z.string().trim().min(2).max(600).describe("什么样的结论才值得发出来（例如“查到了日志或代码依据，说得出原因或该找谁”）"),
        })
        .optional()
        .describe("关注说明，会发给本人确认；修订时传完整的新版本"),
      trial: z.boolean().optional().describe("默认 true：回复先作为草稿试运行。本人明确说不用确认、直接发时才传 false"),
      listen: z.enum(["addressed", "relevant", "all"]).optional(),
      pattern: z.string().optional().describe("只看匹配这个正则的消息"),
      depth: z.enum(["answer", "investigate"]).optional(),
      owner_asks: z.enum(["notify", "draft", "answer"]).optional(),
      others_asks: z.enum(["leave", "handle"]).optional(),
      backlog: z.enum(["off", "24h", "72h"]).optional(),
      strictness: z.number().min(0.5).max(0.95).optional(),
      per_day: z.number().int().min(1).max(500).optional(),
      meetings: z.enum(["off", "ask", "listen"]).optional(),
      assist: z.enum(["off", "suggest", "act"]).optional().describe("事项关注的主动推进：off 不接手 / suggest 只读核对、写入只提建议 / act（默认）写入要本人确认"),
      prefilter: z.boolean().optional().describe("false：每批都交给你，不先筛（本人要求这个群每批都看时）"),
      space: z.string().optional().describe("这些群的材料与记录放哪个空间"),
      remove: z.boolean().optional().describe("不再关注（本人说不用关注了时）"),
    }),
    handler: async (ctx, a) => {
      const L = extensions("watchContexts")[0];
      if (!L) throw new HttpError(409, "关注模块已关闭");
      const member = !isToolOwner(ctx.userId);
      if (member) {
        if (!await ownTurn(ctx)) throw new HttpError(403, "只能按本人这一轮的要求调整关注");
        if (a.spec && a.spec !== "assistant") throw new HttpError(403, "成员的关注由自己的主助手处理");
        if (a.reply === "auto" || (a.meetings && a.meetings !== "off")) throw new HttpError(403, "成员的关注只能出草稿，不能自动回复或旁听会议");
      }
      const I = await import("../../../../loops/intake/listen-items.ts");
      // A work item under a line is followed in the line's 关注 (items/tree.ts).
      if (a.item) a = { ...a, item: await (await import("../../../../context/items/tree.ts")).rootOf(ctx.app, a.item) };
      // The owner names a 关注 the way they call it (“退款值班的关注”): its id or its name.
      let prev = a.context ? await L.contextByIdOrName(ctx.app, a.context, ctx.userId) : a.item ? await L.itemContext(ctx.app, a.item) : null;
      if (a.item && prev && prev.itemId !== a.item) throw new HttpError(400, `关注 ${prev.id} 不是事项 ${a.item} 的`);
      // A member's own 关注 (channels/listen-member.ts) is his to change: the owner reads it, nothing more.
      if (prev && (prev.userId !== ctx.userId || (member && !["place", "item"].includes(prev.kind)))) throw new HttpError(403, "只能改自己的关注");
      // A matter's 关注: its groups are the item's linked chats.
      const item = a.item ? await getItem(ctx.app, a.item) : prev?.kind === "item" && prev.itemId ? await getItem(ctx.app, prev.itemId) : null;
      if (item) {
        if (item.userId !== ctx.userId) throw new HttpError(403, "只能关注本人自己的事项");
        await writeSpace(ctx, item.spaceId, "items.edit");
      }
      // The owner adds a group to it (chat_id) or says which groups it reads (chats): kept beyond the items' own (listen-items.ts).
      const itemGroups = item && (a.chat_id || a.chats)
        ? await I.itemChatsPatch(ctx.app, item.id, [...(a.chats ?? await I.contextChats(ctx.app, item.id, prev)), ...(a.chat_id ? [a.chat_id] : [])])
        : null;
      if (!prev && !item && a.chat_id) {
        const mine = (await L.contextsOfChat(ctx.app, a.chat_id, ctx.userId)).filter((c) => c.kind === "place");
        if (mine.length > 1 && (a.remove || !a.chats)) throw new HttpError(400, `这个群在几个关注里，传 context 指明改哪个：${mine.map((c) => `${c.id}「${c.name}」`).join("、")}`);
        prev = mine.length === 1 ? mine[0] : null;
        // A different set of groups is a new 关注 of its own, unless it extends the one this group is in.
        if (prev && a.chats && !a.context && !a.chats.every((x) => prev!.chats.includes(x)) && !prev.chats.every((x) => [a.chat_id, ...a.chats!].includes(x))) prev = null;
      }
      if (member && prev?.spaceId && ctx.spaces && !ctx.spaces.includes(prev.spaceId)) throw new HttpError(403, "原关注超出本次空间范围");
      const oldWatch = member ? undefined : await beforeBehavior(ctx, { kind: "watch", id: prev?.id ?? "" });
      if (a.remove) {
        if (!prev) return item ? "没有在关注这件事。" : "没有在关注这个群。";
        if (prev.kind === "item" && prev.itemId) await I.setItemListening(ctx.app, prev.itemId, false);
        else await L.saveContext(ctx.app, { id: prev.id, kind: prev.kind, status: "paused" });
        await noteBehavior(ctx, { kind: "watch", id: prev.id }, prev.name, oldWatch, a);
        return `不再关注「${prev.name}」（案例和经验留着，在 连接 → 飞书会话 里可以重新打开）。`;
      }
      const kind = prev?.kind ?? (item ? "item" : "place");
      const chats = item ? (itemGroups?.chats ?? await I.contextChats(ctx.app, item.id, prev)) : [...new Set([...(a.chat_id ? [a.chat_id] : []), ...(a.chats ?? [])])];
      if (!prev && !item && !chats.length) throw new HttpError(400, "要关注哪个群：传 chat_id（几个群再加 chats）");
      const { groupName, seedContext } = await import("../messages/lark-watch.ts");
      // A matter's 关注 lasts as long as the matter unless the owner said otherwise.
      const expiresAt = a.until === undefined ? (prev ? prev.expiresAt : kind === "item" ? null : untilTime("3d")) : a.until === "never" ? null : untilTime(a.until);
      const wanted = a.reply ?? prev?.knobs.reply ?? (kind === "item" ? "none" : "draft");
      // Asking for direct replies starts a trial (drafts first) unless the owner said to skip it.
      const trial = wanted === "auto" && a.reply === "auto" && prev?.knobs.reply !== "auto" && a.trial !== false;
      const brief = a.brief ? { ...a.brief, at: now() } : prev?.brief;
      if (wanted !== "none" && !brief)
        throw new HttpError(400, "要在群里回复的关注先拟一份 brief：读这些群最近的消息，按本人的话写要处理哪些、不处理哪些、什么样的结论值得发，宿主会发给本人确认");
      const knobs: Partial<import("../../../../loops/intake/listen.ts").ListenKnobs> = {
        reply: trial ? "draft" : wanted,
        ...(trial ? { wantsAuto: true } : a.reply ? { wantsAuto: false } : {}),
        ...(a.listen ? { listen: a.listen } : {}),
        ...(a.pattern !== undefined ? { pattern: a.pattern || undefined } : {}),
        ...(a.depth ? { depth: a.depth } : {}),
        ...(a.owner_asks ? { ownerAsks: a.owner_asks } : {}),
        ...(a.others_asks ? { othersAsks: a.others_asks } : {}),
        ...(a.backlog ? { backlog: a.backlog } : {}),
        ...(a.strictness !== undefined ? { strictness: a.strictness } : {}),
        ...(a.per_day !== undefined ? { perDay: a.per_day } : {}),
        ...(a.meetings ? { meetings: a.meetings } : {}),
        ...(a.assist ? { assist: a.assist } : {}),
        ...(a.prefilter !== undefined ? { prefilter: a.prefilter } : {}),
        ...(a.batch_minutes !== undefined ? { batchMinutes: a.batch_minutes } : {}),
      };
      const groups = item ? chats : chats.length ? (prev && !a.chats ? [...new Set([...prev.chats, ...chats])] : chats) : undefined;
      if (member) await L.requireObservable(ctx.app, ctx.userId, groups ?? prev?.chats ?? []);
      const saved = await L.saveContext(
        ctx.app,
        {
          id: prev?.id,
          userId: item?.userId ?? ctx.userId,
          kind,
          name: a.name ?? (!prev && item ? item.title : undefined),
          chats: groups,
          spec: a.spec,
          spaceId: a.space ? await writeSpace(ctx, a.space) : !prev && item ? item.spaceId : undefined,
          note: a.note,
          brief,
          knobs: member ? L.memberKnobs({ ...knobs, meetings: "off" }) : knobs,
          expiresAt,
          // Set by the owner's word: no longer only there for a flow.
          ...(item ? { itemId: item.id, byFlow: false } : {}),
          ...(itemGroups ? { added: itemGroups.added, dropped: itemGroups.dropped } : {}),
          ...(prev && prev.status !== "active" ? { status: "active" as const } : {}),
        },
        (id) => groupName(ctx.app, id),
      );
      await noteBehavior(ctx, { kind: "watch", id: saved.id }, saved.name, oldWatch, a);
      // A matter's 关注 that only reads has no handler reading its groups (follow.ts notes the changes).
      const reads = !(saved.kind === "item" && saved.knobs.reply === "none");
      let seeded = 0;
      if (!prev && reads) seeded = await seedContext(ctx.app, saved).catch(() => 0);
      let briefNote = "";
      if (a.brief && wanted !== "none") {
        try {
          const sent = await (await import("../../../../loops/intake/watch-trial.ts")).askBrief(ctx.app, saved.id, !!prev?.brief);
          briefNote = sent ? `关注说明已${sent.inGroup ? "在群里" : "私聊"}发给本人确认（只有本人看得到），确认前回复都只发草稿。` : "";
        } catch (e) {
          briefNote = `关注说明没能发给本人（${(e as Error).message}），告诉本人在 连接 → 飞书会话 里看一下。`;
        }
      }
      const k = saved.knobs;
      const what = k.listen === "addressed" ? "找本人或机器人的消息" : k.pattern ? `匹配 ${k.pattern} 的消息` : "消息";
      const how = k.wantsAuto && k.reply === "draft" ? "先试运行（回复是只有本人看得到的草稿，连续照发几条后问本人要不要直接发）" : `回复方式 ${k.reply}`;
      const until = saved.expiresAt ? `到 ${localStamp(saved.expiresAt, ctx.app.config.timezone)}` : "直到取消";
      if (!reads) return `${prev ? "已更新" : "开始关注"}这件事「${saved.name}」（${saved.id}，事项关联的 ${saved.chats.length} 个群）：只读，群、会话和文档里的新内容记成这件事的变化，不在群里回复，${until}。${briefNote}`;
      return `${prev ? "已更新" : "开始关注"}「${saved.name}」（${saved.id}，${saved.kind === "item" ? `事项关联的 ${saved.chats.length} 个群` : `${saved.chats.length} 个群`}）：${what}每 ${k.batchMinutes} 分钟一批交给 ${saved.spec}，${how}，${until}。${prev ? "" : `关注开始前的消息作为背景已经读进来${seeded ? `，其中 ${seeded} 条还在 ${k.backlog} 内、会当作新消息看一遍` : ""}。`}${briefNote}`;
    },
  });
}

/** "2h", "3d", "45m" or an ISO time, within 30 days. */
function untilTime(when: string) {
  const m = /^(\d+(?:\.\d+)?)\s*(m|min|h|d)$/i.exec(when.trim());
  const t = m ? Date.now() + Number(m[1]) * { m: 60_000, min: 60_000, h: 3600_000, d: 86400_000 }[m[2].toLowerCase() as "m"] : Date.parse(when);
  if (Number.isNaN(t) || t <= Date.now()) throw new HttpError(400, `看不懂或已经过去的时间：${when}（用 2h、3d、带时区的 ISO 时间，或 never）`);
  if (t > Date.now() + 30 * 86400_000) throw new HttpError(400, "最多 30 天；本人要长期盯用 never");
  return new Date(t).toISOString();
}
