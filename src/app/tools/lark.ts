import { basename } from "node:path";
import { z } from "zod";
import type { ToolContext } from "../../kernel/tools/context.ts";
import { getRun, addRunEvent } from "../../kernel/agent/run/runs.ts";
import { HttpError, newId, now, sameJson, localStamp } from "../../core/util.ts";
import { one, run } from "../../core/db.ts";
import { OWNER, personalSpaceId, nameForOthers, userName, larkOpenIdOf, identityOwner, activeUser, findUser } from "../../core/users.ts";
import { def, type Tool } from "../../kernel/tools/registry.ts";
import { requireItem } from "../../context/items/access.ts";
import { inScope, runThread, writeSpace, canRead, codeSpace } from "../../kernel/tools/scope.ts";
import { validateItemRefs } from "../../context/items/work/evidence.ts";
import { manageSpaces, ownerAskedThisTurn, readerOf } from "../../kernel/tools/turn.ts";
import { situationQuestionOfRun, situationOfRun, situationChatScope, situationSendError, allowSituationInvite } from "../../loops/situations/chat.ts";
import { getContext } from "../../loops/intake/listen.ts";
import { recordSituationMark } from "../../loops/situations/marks.ts";
import { actingFor, actingMember } from "../../loops/rules/acting.ts";
import { type LarkTargetArgs, larkGuard, larkDelivery, deliveryNote, larkTarget, cardBlock } from "../../adapters/channels/lark/tools/delivery.ts";
import { runSendFile, runVisibleFile } from "../../kernel/tools/files.ts";
import { changeWords, beforeBehavior, noteBehavior } from "../../loops/improve/behavior-changes.ts";
import { getItem } from "../../context/items/store.ts";
import { digest } from "../../kernel/agent/commands/operation-policy.ts";
import { INVITE_MAX_CHATS, INVITE_MAX_MEMBERS, memberInvite, inviteHere, normalizedInvites } from "../../adapters/channels/lark/tools/invites.ts";
import { ownerOnly, featureGate, larkCommand, commandFeature, ownerDocGate } from "../../adapters/channels/lark/tools/documents.ts";
import { held } from "../../kernel/tools/approval.ts";
import { readerChats, readerAccess } from "../../kernel/identity/chat-readers.ts";
import { requireBoardLarkMessages, boardLarkCommand } from "../../adapters/channels/lark/board-lark-read.ts";
import { getSource } from "../../context/sources/store.ts";
import { requireReadable } from "../../kernel/identity/visibility.ts";
import { storedPath } from "../../kernel/db/stored-files.ts";
import { noteRuleWrite, recordIdsIn } from "../../loops/rules/own-writes.ts";
import { findThread } from "../../kernel/agent/session/threads.ts";
import { isLarkImportUrl } from "../../context/sources/import.ts";
import type { App } from "../../core/app.ts";
import { withBot } from "../../adapters/channels/lark/bot-context.ts";
import { asRuleLarkUser, asLarkUser } from "../../adapters/channels/lark/auth/lark-user.ts";
import { commandPath } from "../../adapters/channels/lark/lark-cli-tools.ts";
import { audit } from "../../kernel/identity/permissions.ts";
import { larkActor } from "../../adapters/channels/lark/lark-cli.ts";

export { registerLarkReactTool, registerRequestCommandApprovalTool } from "../../adapters/channels/lark/tools/delivery.ts";
export { registerLarkChatCreateTool } from "../../adapters/channels/lark/tools/invites.ts";
export { registerLarkKnowledgeTools } from "../../adapters/channels/lark/tools/knowledge.ts";
export { registerLarkDocumentTools } from "../../adapters/channels/lark/tools/documents.ts";
export { registerLarkChatHistoryTool } from "../../adapters/channels/lark/tools/history.ts";
export { registerLarkAdministrationTools } from "../../adapters/channels/lark/tools/administration.ts";

/**
 * A new item is the owner's own business. Two kinds of runs kept turning other people's into it:
 * the turn answering a colleague who asked the assistant (or the bot in a group) to do something for
 * them — the assistant's job, followed with a work file and a wake, not a to-do of the owner's — and
 * the ingest of a group the owner is not in. Telling whether the owner is in a chat needs the bot's
 * member list; when that cannot be read the item goes ahead as before.
 */
export async function notOwnersBusiness(ctx: ToolContext, refs: string[]) {
  const run = ctx.runId ? getRun(ctx.app, ctx.runId) : null;
  if (!run) return;
  const by = run.trigger?.by;
  if (run.kind === "ask" && by && by.key !== "user:owner" && (run.trigger?.via === "chat" || run.trigger?.via === "guest"))
    throw new HttpError(403, `这是${by.name}请助手做的事，不是本人的事项，不要建：要接着跟进就用 omem 的 write_file 工具写工作文件（不是后端自带的改文件工具），用 wake 回来看`);
  if (run.kind !== "ingest" || !refs.length) return;
  const chats = new Set<string>();
  for (const ref of refs) {
    const id = /^src:([A-Za-z0-9_-]+)/.exec(ref)?.[1];
    const uri = id ? one<{ uri: string }>(ctx.app.db, "select uri from sources where id = ?", id)?.uri : undefined;
    const chat = uri ? /^lark:(oc_[\w-]+)/.exec(uri)?.[1] : undefined;
    // Material other than Feishu group chats (a doc, a mail, a private chat): not decided here.
    if (!chat) return;
    chats.add(chat);
  }
  // Whose item it would be: the owner's, or a member's (their own 整理, or for_user from a group read once for everyone).
  const who = ctx.userId ?? OWNER;
  if (who !== OWNER) {
    const { readerChats } = await import("../../kernel/identity/chat-readers.ts");
    const mine = readerChats(ctx.app, who);
    for (const chat of chats)
      if (mine.has(chat) || one(ctx.app.db, "select 1 from sources where space_id = ? and origin_key = ? and deleted_at is null", personalSpaceId(who), `lark:chat:${chat}`)) return;
    throw new HttpError(403, `这些消息所在的群${nameForOthers(ctx.app, who)}不在里面：别人的事不建成${nameForOthers(ctx.app, who)}的事项。有值得留下的结论写进记忆或页面`);
  }
  const { ownerInChatKnown } = await import("../../adapters/channels/lark/bot/lark-guest.ts");
  for (const chat of chats) if ((await ownerInChatKnown(ctx.app, chat)) !== false) return;
  throw new HttpError(403, "这些消息所在的群本人不在里面：别人的事不建成本人的事项（真有人找本人，“有人找你”会单独处理）。有值得留下的结论写进记忆或页面");
}

export function registerRefreshItemNotificationTool() {
  def({
    name: "refresh_item_notification",
    description: "本人明确要求修复历史卡片时使用：按已持久化通知重新渲染原飞书卡片，按钮与 payload 指向同一事项。只更新现有卡片，不新发消息；失败保持失效，允许重试。",
    write: true,
    schema: z.object({ interaction_id: z.string(), reason: z.string().trim().min(1) }),
    handler: async (ctx, a) => {
      manageSpaces(ctx);
      if (ctx.spec || (ctx.role && ctx.role !== "assistant")) throw new HttpError(403, "维护仅限主助手");
      const { getInteraction, updateLarkCard } = await import("../../adapters/channels/lark/messages/lark-send.ts");
      const { itemNotificationCard } = await import("../../context/items/item-notification.ts");
      const inter = getInteraction(ctx.app, a.interaction_id);
      if (!inter?.messageId || inter.conversationId || inter.status === "done") throw new HttpError(400, "需要未处理的独立事项通知卡片");
      if (ctx.larkChats !== null && (!inter.chatId || !ctx.larkChats?.includes(inter.chatId))) throw new HttpError(403, "本次任务不能更新此飞书会话的卡片");
      const n = one<{ id: string; at: string; title: string; body: string; link: string | null; user_id: string; context: string }>(ctx.app.db, "select * from notifications where id=?", String(inter.payload.notificationId ?? ""));
      if (!n || n.user_id !== (ctx.userId ?? OWNER)) throw new HttpError(403, "通知不属于本人");
      const context = JSON.parse(n.context);
      if (!context.entityId || context.entityId !== inter.payload.itemId) throw new HttpError(409, "通知与交互关联不一致，先修复关联");
      const item = requireItem(ctx.app, context.entityId, ctx.userId ?? OWNER, "write");
      inScope(ctx, item.spaceId, "事项卡片");
      if (item.userId !== n.user_id) throw new HttpError(403, "事项用户不匹配");
      validateItemRefs(ctx.app, context.sourceRefs ?? [], n.user_id, ctx.spaces);
      const audit = newId("ir");
      run(ctx.app.db, "insert into item_repairs(id,at,user_id,run_id,reason,snapshot) values(?,?,?,?,?,?)", audit, now(), ctx.userId ?? OWNER, ctx.runId, a.reason, JSON.stringify({ notification: n, interaction: inter, operation: "refresh-card" }));
      run(ctx.app.db, "update card_interactions set status='expired' where id=?", inter.id);
      await updateLarkCard(inter.messageId, itemNotificationCard(ctx.app, { ...context, id: n.id, at: n.at, title: n.title, body: n.body, link: n.link, readAt: null, userId: n.user_id }));
      // A callback or another repair may have changed it while the request was in flight.
      const current = getInteraction(ctx.app, inter.id);
      if (current?.status !== "expired" || !sameJson(current.payload, inter.payload)) {
        run(ctx.app.db, "update card_interactions set status='expired' where id=?", inter.id);
        throw new HttpError(409, "交互已变化；卡片保持失效，请重试");
      }
      run(ctx.app.db, "update card_interactions set status='open' where id=?", inter.id);
      return `已刷新原卡片 ${inter.messageId}，审计 ${audit}`;
    },
  });
}

export async function larkPost(ctx: ToolContext, t: LarkTargetArgs, content: import("../../adapters/channels/lark/messages/lark-send.ts").Content, opts: { allowed?: string[]; waitForAction?: boolean } = {}) {
  const originalContent = content;
  const send = await import("../../adapters/channels/lark/messages/lark-send.ts");
  const lastQuestion = situationQuestionOfRun(ctx.app, ctx.runId);
  const situationQuestion = t.reply_to && lastQuestion ? situationQuestionOfRun(ctx.app, ctx.runId, t.reply_to) : lastQuestion;
  if (lastQuestion && !situationQuestion) throw new HttpError(403, "只能回复本轮接管的提问消息");
  const questionInstance = situationQuestion && situationOfRun(ctx.app, ctx.runId, ctx.userId ?? OWNER);
  if (situationQuestion && questionInstance?.chatId) {
    if ((t.chat_id && t.chat_id !== questionInstance.chatId) || t.user_id) throw new HttpError(403, "这次提问只能回复在绑定群里");
    t = { ...t, chat_id: questionInstance.chatId, reply_to: situationQuestion.messageId, in_thread: !!situationQuestion.topicId };
    ctx = { ...ctx, larkBot: situationQuestion.bot };
  }
  const chat = await larkGuard(ctx, t);
  const delivery = await larkDelivery(ctx, t, chat);
  const { resolveCitations, resolveCardCitations } = await import("../../kernel/channels/common.ts");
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
    const { applyMentions, applyCardMentions, resolveMention, ChatMemberAbsentError } = await import("../../adapters/channels/lark/identity/lark-people.ts");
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
  if (opts.waitForAction && opts.allowed?.length && "card" in content && !t.mentions?.length && !t.user_id && chat && !send.larkPrivateChat(ctx.app, chat)) {
    const main = !ctx.larkBot || ctx.larkBot === "main";
    const known = opts.allowed.filter((id) => (main && id === ctx.app.config.lark.ownerOpenId) || !!one(ctx.app.db, `select 1 from lark_people where ${main ? "bot_open_id = ? or " : ""}user_id = ?`, ...(main ? [id, id] : [id])));
    // An `@名字` the card already writes for one of them becomes that mention, not a second one on top.
    const nameOf = (id: string) => one<{ name: string }>(ctx.app.db, `select name from lark_people where ${main ? "bot_open_id = ? or " : ""}user_id = ? limit 1`, ...(main ? [id, id] : [id]))?.name ?? "";
    const json = JSON.stringify(content.card);
    const { applyCardMentions } = await import("../../adapters/channels/lark/identity/lark-people.ts");
    content = { card: applyCardMentions(content.card, known.filter((id) => !json.includes(`<at id=${id}>`)).map((id) => ({ userId: id, name: nameOf(id), email: null }))) };
  }
  // Someone the task needs in the chat (an approver, the person to confirm) can be brought in: say how.
  const invitable = skipped.length && (!ctx.tools || ctx.tools.has("lark_invite"));
  const skippedNote = skipped.length
    ? `；已跳过不在目标群的 @ 对象：${[...new Set(skipped)].join("、")}。${invitable ? "只是知会的不用重试；要他们在群里参与（审批卡片、确认、回复）就用 lark_invite 把他们拉进这个群（在卡片上批准后执行），拉进来后再发。" : "无需重试或在群内说明。"}`
    : "";
  // Posting into the chat this run is answering in a topic: stay inside that topic (files,
  // follow-ups) instead of landing at the top of the chat.
  let target: import("../../adapters/channels/lark/messages/lark-send.ts").Target = delivery.onlyTo ? { chatId: chat! } : { chatId: t.chat_id ?? (t.reply_to ? undefined : chat ?? undefined), userId: t.user_id, replyTo: t.reply_to, inThread: t.in_thread, bot: ctx.larkBot };
  if (!t.reply_to && !t.user_id && chat && !delivery.onlyTo) {
    const convId = runThread(ctx);
    const conv = convId ? one<{ external_id: string | null; last: string | null }>(ctx.app.db, "select external_id, json_extract(settings,'$.lastMessageId') last from conversations where id = ?", convId) : undefined;
    const [convChat, topic] = (conv?.external_id ?? "").split("#");
    if (topic && convChat === chat && conv?.last) target = { replyTo: conv.last, inThread: true, bot: ctx.larkBot };
  }
  const trial = await import("../../loops/intake/watch-trial.ts");
  // A 关注's handler posting in one of its groups (channels/listen.ts): one 关注 answers a message, and
  // what it posts is a case.
  const listening = chat && !t.user_id ? trial.contextOfRun(ctx.app, ctx.runId) : null;
  const watched = listening && listening.chats.includes(chat!) ? listening : null;
  const textual = !("card" in content) && !("image" in content) && !("file" in content);
  // A member's run in a 关注 (his own, channels/listen-member.ts): only a text reply in its groups, as a draft card to him.
  const memberWatch = (ctx.userId ?? OWNER) !== OWNER ? trial.contextOfRun(ctx.app, ctx.runId) : null;
  if (memberWatch && (!watched || !textual || memberWatch.userId !== ctx.userId))
    throw new HttpError(403, "成员的关注只能在它的群里回复文字，先作为草稿给他确认");
  if (watched) {
    const why = trial.claimReply(ctx.app, watched, target.replyTo);
    if (why) throw new HttpError(409, why);
  }
  const situation = situationOfRun(ctx.app, ctx.runId, ctx.userId ?? OWNER);
  if (situation) {
    const { chats, draft } = situationChatScope(ctx.app, situation);
    if (!chat || !chats.includes(chat)) throw new HttpError(403, "本次任务不能往这个飞书会话发消息：这一次的群或回复档已改");
    ctx = { ...ctx, larkDraft: draft };
  }
  if (situation && getContext(ctx.app, situation.contextId)?.knobs.reply === "shadow") {
    recordSituationMark(ctx.app, situation, "shadow", { content, target, evidence: ("text" in originalContent ? originalContent.text : "markdown" in originalContent ? originalContent.markdown : "post" in originalContent ? originalContent.post.markdown : JSON.stringify(originalContent)) }, ctx.runId);
    return "已记录为影子回复，没有发到群里。";
  }
  if (watched && textual && (ctx.larkDraft || trial.mustDraft(ctx.app, watched, target.replyTo))) {
    // A card only the owner sees, editable, and what they decide is learned from.
    await trial.draftWatchReply(ctx.app, { contextId: watched.id, chatId: chat!, runId: ctx.runId ?? null, target, content, delivery });
    const to = watched.userId === OWNER ? "本人" : userName(ctx.app, watched.userId);
    return `已作为草稿发给${to}确认（只有${to}看得到，还没有发出）。${skippedNote}`;
  }
  if (ctx.larkDraft) {
    // Draft: the owner sees exactly what would be sent and decides. In a rule working for the member it
    // switched to (runAsFor member), that member is who confirms: the card goes to their private chat.
    const member = actingFor(ctx);
    const ownerTarget = member ? larkOpenIdOf(ctx.app, member) : ctx.app.config.lark.ownerOpenId;
    if (!ownerTarget) throw new HttpError(400, member ? `草稿要发给${userName(ctx.app, member)}确认，但他没有关联飞书账号` : "草稿需要知道本人的飞书 open_id（lark.ownerOpenId）");
    const preview = "markdown" in content ? content.markdown : "text" in content ? content.text : "post" in content ? content.post.markdown : "card" in content ? "（一张交互卡片，发送后可见）" : "（图片或文件）";
    const card = send.buildCard({
      title: "待确认的回复",
      color: "orange",
      blocks: [{ markdown: `将发到 ${chat ?? t.user_id}${t.reply_to && !delivery.onlyTo ? `，回复 ${t.reply_to}${t.in_thread ? "（话题内）" : ""}` : ""}${deliveryNote(delivery)}：` }, { markdown: preview.slice(0, 6000) }, { buttons: [{ text: "发送", value: "send", style: "primary" }, { text: "不发", value: "drop" }] }],
    });
    const sent = await send.sendLark({ userId: ownerTarget }, { card });
    send.recordInteraction(ctx.app, { messageId: sent.messageId, chatId: null, conversationId: runThread(ctx), runId: ctx.runId, purpose: "draft", allowed: [ownerTarget], payload: { target, content, delivery, ...(situation && { situationChat: chat }) } });
    return `已作为草稿发给${member ? userName(ctx.app, member) : "本人"}确认（还没有发出）。${skippedNote}`;
  }
  const sent = await send.deliverLark({ ...target, runId: ctx.runId ?? null, conversationId: runThread(ctx) }, content, delivery);
  if (situation) recordSituationMark(ctx.app, situation, "first-response", { messageId: sent.messageId, elapsedMs: Date.now() - Date.parse(situation.startedAt), by: "bot" }, ctx.runId);
  if (watched) try { trial.noteAutoReply(ctx.app, watched, chat!, sent.messageId, content, target.replyTo); } catch {}
  // A rule's silent agent that spoke in a topic follows it: replies there come back to it.
  if (ctx.runId && chat && sent.threadId) {
    const input = (getRun(ctx.app, ctx.runId).input ?? {}) as { silent?: unknown; rule?: { id: string }; spec?: string; handoff?: { from: string; runId: string } };
    if (input.silent && input.rule && input.spec) {
      const { followTopic } = await import("../../loops/rules/context.ts");
      // Handed over within a rule: replies go back to the agent the rule chose, which may hand on again.
      const owner = input.handoff ?? { from: input.spec, runId: ctx.runId };
      followTopic(ctx.app, { ruleId: input.rule.id, runId: owner.runId, spec: owner.from, chatId: chat, topicId: sent.threadId });
    }
  }
  if (opts.waitForAction)
    for (const id of sent.ephemeral ?? [sent.messageId])
      send.recordInteraction(ctx.app, { messageId: id, chatId: chat, conversationId: runThread(ctx), runId: ctx.runId, purpose: "agent", allowed: opts.allowed ?? [], payload: {} });
  return `已发送 ${sent.messageId}${sent.threadId ? `（话题 ${sent.threadId}）` : ""}${deliveryNote(delivery)}${skippedNote}`;
}

export function registerLarkSendTool() {
  def({
    name: "lark_send",
    description:
      "用飞书机器人发消息或回复：文本、Markdown（标题、列表、加粗、链接、<font color='red'>颜色</font>）。@ 人或已知机器人用 mentions，不要自己拼 <at>。邮箱查不到时可用明确的群成员姓名，工具会核对目标群，不按姓名合并跨应用身份。reply_to + in_thread=true 可以开话题回复。发之前想清楚是否真的需要发、发给谁。",
    write: true,
    schema: larkTarget.extend({ text: z.string().optional(), markdown: z.string().optional(), title: z.string().optional() }),
    handler: async (ctx, a) => {
      if (!a.text && !a.markdown) throw new HttpError(400, "需要 text 或 markdown");
      return larkPost(ctx, a, a.markdown ? { markdown: a.markdown, title: a.title } : { text: a.text! }).catch(error => {
        if (!situationOfRun(ctx.app, ctx.runId, ctx.userId ?? OWNER)) throw error;
        throw situationSendError(error, !ctx.tools || ctx.tools.has("lark_invite"));
      });
    },
  });
}

export function registerLarkCardTool() {
  def({
    name: "lark_card",
    description:
      "发一张飞书交互卡片：标题+颜色、Markdown、字段、按钮、表单（输入框、下拉、选人、日期、勾选；字段的 label 写成问题）。按钮和表单的操作回到原会话或发卡的任务，按原账号的权限接着处理。临时借用登录期间发的卡不能用来续办。allowed 限定谁可以操作（open_id 列表，lark_read 查到的也行；'owner' 表示本人），其他人点了会被拒绝；发在群里时卡片开头自动 @ 他们，给了 mentions 就只 @ mentions（几个人都能批、只 @ 其中一位时这样写）。复杂排版可传 raw_card（Card 2.0 JSON，结构见 lark-cli skills read lark-im/references/card/card-2.0-schema.md）。" +
      "传 message_id 时改为原地更新那张机器人发过的卡片（例如处理完后把按钮换成“已处理 by xx”）：传完整的新内容（blocks 或 raw_card），发送目标、allowed 这些不用传。",
    write: true,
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
      const { buildCard, updateLarkCard } = await import("../../adapters/channels/lark/messages/lark-send.ts");
      const card = a.raw_card ?? buildCard({ title: a.title, color: a.color, blocks: (a.blocks ?? []) as never, wide: a.wide });
      if (a.message_id) {
        await larkGuard(ctx, { reply_to: a.message_id });
        const { resolveCardCitations } = await import("../../kernel/channels/common.ts");
        await updateLarkCard(a.message_id, await resolveCardCitations(ctx.app, card, { runId: ctx.runId }), ctx.larkBot);
        return "已更新卡片";
      }
      const owner = ctx.app.config.lark.ownerOpenId;
      // An open_id read through lark-cli belongs to another app: store the one this bot sees, so the
      // card's @ reaches the person and the click matches (lark-actions.ts `mayAct` also maps old cards).
      const main = !ctx.larkBot || ctx.larkBot === "main";
      const botId = (x: string) => (main ? one<{ id: string }>(ctx.app.db, "select bot_open_id id from lark_people where cli_open_id = ? and bot_open_id is not null", x)?.id : undefined) ?? x;
      const allowed = [...new Set((a.allowed ?? []).map((x) => (x === "owner" ? (owner ?? x) : botId(x))))];
      const interactive = JSON.stringify(card).includes('"callback"') || JSON.stringify(card).includes('"form"');
      return larkPost(ctx, a, { card }, { allowed, waitForAction: interactive });
    },
  });
}

export function registerLarkFileAndWatchTools() {
  def({
    name: "lark_send_file",
    description: "用飞书机器人发送本地图片或文件（图片按图片消息发，其他按文件发，≤30MB）。path 写这次运行看得到的文件：在沙箱里就是沙箱里的路径（本轮 /tmp、工作区、$OMEM_ARTIFACTS 里的文件），也可以是 /api/files/ 下的文件，或这次运行的产物地址（/api/artifacts/…，make_qr 返回的）。",
    write: true,
    schema: larkTarget.extend({ path: z.string() }),
    handler: async (ctx, a) => {
      const { uploadLark } = await import("../../adapters/channels/lark/messages/lark-send.ts");
      await larkGuard(ctx, a);
      if (a.only_to?.length) throw new HttpError(400, "图片和文件不能只给部分人看：先发一张只给他们看的卡片说明，再把文件发给需要的人");
      const file = await runSendFile(ctx, a.path);
      if (ctx.larkDraft) return larkPost(ctx, a, { text: `（文件 ${a.path}）` });
      return larkPost(ctx, a, await uploadLark(file, ctx.larkBot));
    },
  });

  def({
    name: "set_chat_watch",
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
      if ((ctx.userId ?? "owner") !== "owner") throw new HttpError(403, "只有本人可以设置关注");
      const L = await import("../../loops/intake/listen.ts");
      const I = await import("../../loops/intake/listen-items.ts");
      // A work item under a line is followed in the line's 关注 (items/tree.ts).
      if (a.item) a = { ...a, item: (await import("../../context/items/tree.ts")).rootOf(ctx.app, a.item) };
      // The owner names a 关注 the way they call it (“退款值班的关注”): its id or its name.
      let prev = a.context ? L.contextByIdOrName(ctx.app, a.context) : a.item ? L.itemContext(ctx.app, a.item) : null;
      if (a.item && prev && prev.itemId !== a.item) throw new HttpError(400, `关注 ${prev.id} 不是事项 ${a.item} 的`);
      // A member's own 关注 (channels/listen-member.ts) is his to change: the owner reads it, nothing more.
      if (prev && prev.kind !== "item" && prev.userId !== "owner") throw new HttpError(403, `「${prev.name}」是成员自己的关注，本人只能看，不能改`);
      // A matter's 关注: its groups are the item's linked chats.
      const item = a.item ? getItem(ctx.app, a.item) : prev?.kind === "item" && prev.itemId ? getItem(ctx.app, prev.itemId) : null;
      if (item && item.userId !== "owner") throw new HttpError(403, "只能关注本人自己的事项");
      // The owner adds a group to it (chat_id) or says which groups it reads (chats): kept beyond the items' own (listen-items.ts).
      const itemGroups = item && (a.chat_id || a.chats)
        ? I.itemChatsPatch(ctx.app, item.id, [...(a.chats ?? I.contextChats(ctx.app, item.id, prev)), ...(a.chat_id ? [a.chat_id] : [])])
        : null;
      if (!prev && !item && a.chat_id) {
        const mine = L.contextsOfChat(ctx.app, a.chat_id, "owner").filter((c) => c.kind === "place");
        if (mine.length > 1 && (a.remove || !a.chats)) throw new HttpError(400, `这个群在几个关注里，传 context 指明改哪个：${mine.map((c) => `${c.id}「${c.name}」`).join("、")}`);
        prev = mine.length === 1 ? mine[0] : null;
        // A different set of groups is a new 关注 of its own, unless it extends the one this group is in.
        if (prev && a.chats && !a.context && !a.chats.every((x) => prev!.chats.includes(x)) && !prev.chats.every((x) => [a.chat_id, ...a.chats!].includes(x))) prev = null;
      }
      const oldWatch = beforeBehavior(ctx, { kind: "watch", id: prev?.id ?? "" });
      if (a.remove) {
        if (!prev) return item ? "没有在关注这件事。" : "没有在关注这个群。";
        if (prev.kind === "item" && prev.itemId) I.setItemListening(ctx.app, prev.itemId, false);
        else L.saveContext(ctx.app, { id: prev.id, kind: prev.kind, status: "paused" });
        noteBehavior(ctx, { kind: "watch", id: prev.id }, prev.name, oldWatch, a);
        return `不再关注「${prev.name}」（案例和经验留着，在 连接 → 飞书会话 里可以重新打开）。`;
      }
      const kind = prev?.kind ?? (item ? "item" : "place");
      const chats = item ? (itemGroups?.chats ?? I.contextChats(ctx.app, item.id, prev)) : [...new Set([...(a.chat_id ? [a.chat_id] : []), ...(a.chats ?? [])])];
      if (!prev && !item && !chats.length) throw new HttpError(400, "要关注哪个群：传 chat_id（几个群再加 chats）");
      const { groupName, seedContext } = await import("../../adapters/channels/lark/messages/lark-watch.ts");
      // A matter's 关注 lasts as long as the matter unless the owner said otherwise.
      const expiresAt = a.until === undefined ? (prev ? prev.expiresAt : kind === "item" ? null : untilTime("3d")) : a.until === "never" ? null : untilTime(a.until);
      const wanted = a.reply ?? prev?.knobs.reply ?? (kind === "item" ? "none" : "draft");
      // Asking for direct replies starts a trial (drafts first) unless the owner said to skip it.
      const trial = wanted === "auto" && a.reply === "auto" && prev?.knobs.reply !== "auto" && a.trial !== false;
      const brief = a.brief ? { ...a.brief, at: now() } : prev?.brief;
      if (wanted !== "none" && !brief)
        throw new HttpError(400, "要在群里回复的关注先拟一份 brief：读这些群最近的消息，按本人的话写要处理哪些、不处理哪些、什么样的结论值得发，宿主会发给本人确认");
      const knobs: Partial<import("../../loops/intake/listen.ts").ListenKnobs> = {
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
      const saved = L.saveContext(
        ctx.app,
        {
          id: prev?.id,
          kind,
          name: a.name ?? (!prev && item ? item.title : undefined),
          chats: item ? chats : chats.length ? (prev && !a.chats ? [...new Set([...prev.chats, ...chats])] : chats) : undefined,
          spec: a.spec,
          spaceId: a.space ? writeSpace(ctx, a.space) : !prev && item ? item.spaceId : undefined,
          note: a.note,
          brief,
          knobs,
          expiresAt,
          // Set by the owner's word: no longer only there for a flow.
          ...(item ? { itemId: item.id, byFlow: false } : {}),
          ...(itemGroups ? { added: itemGroups.added, dropped: itemGroups.dropped } : {}),
          ...(prev && prev.status !== "active" ? { status: "active" as const } : {}),
        },
        (id) => groupName(ctx.app, id),
      );
      noteBehavior(ctx, { kind: "watch", id: saved.id }, saved.name, oldWatch, a);
      // A matter's 关注 that only reads has no handler reading its groups (follow.ts notes the changes).
      const reads = !(saved.kind === "item" && saved.knobs.reply === "none");
      let seeded = 0;
      if (!prev && reads) seeded = await seedContext(ctx.app, saved).catch(() => 0);
      let briefNote = "";
      if (a.brief && wanted !== "none") {
        try {
          const sent = await (await import("../../loops/intake/watch-trial.ts")).askBrief(ctx.app, saved.id, !!prev?.brief);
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

export function registerLarkInviteTool() {
  def({
    name: "lark_invite",
    description:
      "以本人身份把人或机器人拉进本人所在的飞书群，一批群一次调用。people 每项是本人身份（lark-cli）下的 open_id（ou_…）、邮箱或姓名：重名时会列出候选，用 open_id 或邮箱指明，不要猜。" +
      "bots 每项是 self（omem 自己的机器人）、lark.bots 里的机器人 id、app_id（cli_…）或机器人名字；别的机器人要先在本人的某个群里见过才认得，不认识就传 bots_seen_in（它已经在的群）。" +
      "拉人时机器人在目标群里就由机器人拉，不在或拉不进的用本人身份拉。有人的调用都要本人批准（卡片发给本人，列出每个群和每个人，批准后一次全部执行），只有一处例外：和你说话的人这一轮亲口要你把人拉进你们正在说话的这个群，机器人直接拉，拉不进的再等本人批准。" +
      "成员（不是本人）在对话里要你拉人时也用它：要拉进的群都是 ta 自己在的群时，按 ta 的通讯录认人、卡片发给 ta 自己批准，机器人拉不进的用 ta 的身份拉；只拉认得出的机器人、ta 这一轮亲口要的直接执行。群里有 ta 不在的（比如要拉 ta 自己进本人的群）就等本人批准，不要让成员去找本人；两种群混在一起时分两次调用。只拉认得出的机器人默认直接执行，执行后在回复里告诉对方拉了谁进哪个群。" +
      `一次最多 ${INVITE_MAX_CHATS} 个群、合计 ${INVITE_MAX_MEMBERS} 个成员。`,
    write: true,
    schema: z.object({
      invites: z
        .array(
          z.object({
            chat_id: z.string().describe("群 chat_id（oc_…），用 lark_read 的 im +chat-search 查"),
            people: z.array(z.string().min(1)).max(INVITE_MAX_MEMBERS).optional(),
            bots: z.array(z.string().min(1)).max(15).optional(),
          }),
        )
        .min(1)
        .max(INVITE_MAX_CHATS),
      reason: z.string().trim().min(1).max(300).describe("给本人看的一句：为什么拉"),
      bots_seen_in: z.array(z.string()).max(10).optional().describe("要拉的机器人已经在的群（oc_…），从这些群的成员里认出机器人的名字"),
    }),
    handler: async (ctx, a) => {
      const requester = ctx.userId ?? OWNER;
      if (requester !== OWNER) return memberInvite(ctx, a);
      const situationInvite = allowSituationInvite(ctx.app, ctx.runId, ctx.userId ?? OWNER, a);
      if (situationInvite === "bot") {
        if (a.invites[0].bots?.length) throw new HttpError(400, "升级邀请只接受名单中的真人");
        const i = situationOfRun(ctx.app, ctx.runId, OWNER)!;
        const targets = await (await import("../../loops/situations/escalations.ts")).inviteEscalationPeople(ctx.app, i, a.invites[0].people!, ctx.runId!);
        return `已用机器人邀请${targets.map(p => p.name).join("、")}进这一次的群。`;
      }
      ownerOnly(ctx, "messages");
      const empty = a.invites.filter((i) => !i.people?.length && !i.bots?.length).map((i) => i.chat_id);
      if (empty.length) throw new HttpError(400, `这些群没有要拉的人或机器人：${empty.join("、")}`);
      const total = a.invites.reduce((n, i) => n + (i.people?.length ?? 0) + (i.bots?.length ?? 0), 0);
      if (total > INVITE_MAX_MEMBERS) throw new HttpError(400, `一次最多拉 ${INVITE_MAX_MEMBERS} 个成员（这次 ${total} 个）：分几次调用`);
      const inv = await import("../../adapters/channels/lark/identity/lark-invite.ts");
      let resolved = await inv.resolveInvites(ctx.app, a.invites, a.bots_seen_in ?? []);
      allowSituationInvite(ctx.app, ctx.runId, ctx.userId ?? OWNER, a);
      const hasPeople = resolved.some((r) => r.people.length > 0);
      const ownAppId = ctx.app.config.lark.appId;
      const onlySelf = !hasPeople && resolved.every((r) => r.bots.every((b) => b.appId === ownAppId));
      const direct =
        ctx.actor === "user" ||
        ctx.approved ||
        (!hasPeople && (!ctx.app.config.lark.invite.botApproval || (onlySelf && ownerAskedThisTurn(ctx))));
      if (!direct) {
        let prefix = "";
        const here = await inviteHere(ctx, resolved);
        if (typeof here === "string") return here;
        if (here) {
          prefix = `${here.text}\n`;
          resolved = here.rest;
        }
        // What the owner approves are ids: the held call runs again on exactly these.
        const normalized = normalizedInvites(resolved, a.reason);
        const pending = one<{ id: string }>(ctx.app.db, "select id from asks where user_id = ? and tool = 'lark_invite' and status = 'pending' and args = ? order by created_at desc limit 1", ctx.userId ?? OWNER, JSON.stringify(normalized));
        if (pending) return `${prefix}同样的拉人请求正在等本人批准（${pending.id}），用 wait_answer 等结果，不要重复申请。`;
        const question = inv.inviteQuestion(resolved, a.reason);
        // The card shows the whole list: well within a Feishu card's size (about 30 KB) and a Markdown block's 20k characters.
        if (Buffer.byteLength(question) > 20_000) throw new HttpError(400, "这次的名单太长，审批卡片放不下：分几次调用");
        // Keep the policy decision for the submitted names and bind the native card to the resolved IDs.
        const grant = ctx.operationGrant;
        const snapshot = grant ? { ...ctx, operationGrant: { ...grant, resolved: { from: a, target: digest(normalized) } } } : ctx;
        const r = await held(snapshot, "lark_invite", normalized, question);
        if (r.isError) throw new HttpError(403, `${prefix}${r.text}`);
        return `${prefix}${r.text}`;
      }
      const outcomes = await inv.runInvites(ctx.app, resolved, { runId: ctx.runId, approved: !!ctx.approved, bot: ctx.larkBot });
      const text = inv.describeOutcomes(outcomes);
      return ctx.approved || ctx.actor === "user" ? text : `${text}\n（没有经过审批：在回复里告诉本人拉了谁进哪个群。）`;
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

/** A message's attachment as omem keeps it (channels/lark-message-files.ts), in words the agent acts on. */
async function messageFileText(ctx: ToolContext, messageId: string, key?: string) {
  featureGate(ctx, "messages");
  const { messageFile } = await import("../../adapters/channels/lark/messages/lark-message-files.ts");
  // A chat Feishu says they are in (auth/chat-readers.ts), from where their history there starts.
  const reader = ctx.incomingWork ? null : readerOf(ctx);
  const f = await messageFile(ctx.app, messageId, key, {
    user: ctx.userId, space: (id) => canRead(ctx, id), chat: (id) => !!ctx.larkChats?.includes(id),
    reader: reader ? (chat, at) => { const chats = readerChats(ctx.app, reader); if (!chats.has(chat)) return false; const since = chats.get(chat); return since == null || (at != null && at >= since); } : undefined,
    archivedSpace: ctx.incomingWork ? requireBoardLarkMessages(ctx, [messageId]) : undefined,
    writable: ctx.boardAccess ? [] : ctx.writable,
  });
  if (f.sourceId) {
    const s = getSource(ctx.app, f.sourceId);
    // The chat's attachment, filed in a space this run does not read: the run is in that chat, or Feishu says its user is.
    const ofChat = !canRead(ctx, s.spaceId) && (ctx.larkChats?.includes(f.chatId) || (reader && readerAccess(ctx.app, reader, f.sourceId)));
    if (!ofChat) {
      await requireReadable(ctx.app, ctx.userId ?? OWNER, f.sourceId);
      if (!canRead(ctx, s.spaceId)) throw new HttpError(403, "附件材料不在本次任务能读的空间内");
    } else if (s.visibility === "restricted") throw new HttpError(403, "附件材料被设为受限，不能读");
    const original = (s.meta as { original?: string }).original;
    const path = s.kind === "image" && original ? storedPath(ctx.app, original) : null;
    return s.kind === "image"
      ? `「${f.name}」是图片，已保存为材料 src:${f.sourceId}。${path ? `用你的图片工具打开 ${runVisibleFile(ctx, path, basename(path))} 看。` : "read_source 给出原始文件的路径，用你的图片工具看。"}`
      : `「${f.name}」已保存为材料 src:${f.sourceId}，用 read_source(source="${f.sourceId}") 读正文；引用时写 src:${f.sourceId}。`;
  }
  if (f.media) return `「${f.name}」是视频或音频：omem 只保存了文件（${f.path && runVisibleFile(ctx, f.path)}），不转写、不抽帧，读不到里面说了什么或画面内容；需要的话请发的人给文字说明。`;
  return `「${f.name}」已下载到 ${f.path && runVisibleFile(ctx, f.path)}，omem 读不了它的正文${f.unreadable ? `（${f.unreadable}）` : ""}；可以用你自己的工具打开这个文件。`;
}

export function registerLarkCommandTools() {
  def({
    name: "lark_message_file",
    description:
      "读飞书消息里的附件（文件、图片、视频、音频）：给出 omem 保存的那一份。采集时已经存成材料的直接给材料 id；还没下载过的先下载，存进这个群所在的空间再给（群里的人按飞书的成员名单都能读到）。message_id 填 om_ 开头的消息 id；一条消息有几个附件时用 file_key（file_ 或 img_ 开头）指定。拿到材料 id 后用 read_source 读正文；视频和音频只保存文件，读不到内容。lark-cli 的 im +messages-resources-download 会写本地文件，lark_read 里也会改走这里。",
    schema: z.object({ message_id: z.string().regex(/^om_[\w-]+$/, "message_id 是 om_ 开头的飞书消息 id"), file_key: z.string().regex(/^(file|img)_[\w-]+$/).optional() }),
    handler: (ctx, a) => messageFileText(ctx, a.message_id, a.file_key),
  });

  def({
    name: "lark_read",
    description:
      "以当前飞书个人身份运行一条只读的 lark-cli 命令，读飞书的表格、多维表格、幻灯片、云空间文件和评论、Markdown 文件、知识库、任务、日历、邮件、聊天记录、会议与妙记、通讯录、OKR、审批等。只放行 lark-cli 自己标为 read 的命令（--help 里的 Risk）。先读官方说明：command=[\"skills\", \"read\", \"lark-sheets\"]（或 lark-base、lark-task、lark-drive……，带 references/… 读附带文件），[\"schema\", \"<服务.资源.方法>\"] 看参数，[\"<域>\", \"--help\"] 看命令列表。说明里的 `lark-cli <命令> --as user` 在这里写成 command 数组、去掉 lark-cli 和 --as。做法见技能 lark-suite。",
    schema: z.object({ command: larkCommand }),
    handler: async (ctx, a) => {
      ownerOnly(ctx, commandFeature(a.command));
      const { command, onNextPage } = ctx.incomingWork ? boardLarkCommand(ctx, a.command, ctx.incomingWork.chatPages) : { command: a.command };
      // Saving a message's attachment is a write to lark-cli (it writes a file): omem's own copy instead.
      const download = (await import("../../adapters/channels/lark/messages/lark-message-files.ts")).resourceDownload(command);
      if (download) return messageFileText(ctx, download.messageId, download.key);
      const c = await import("../../adapters/channels/lark/lark-cli-tools.ts");
      return c.larkRead(ctx.app, command, onNextPage);
    },
  });

  def({
    name: "lark_write",
    description:
      "以当前飞书个人身份运行一条写入的 lark-cli 命令：表格（sheets）、多维表格（base）、幻灯片（slides）、云空间 Markdown 文件（markdown）、任务（task）、文档里的画板（whiteboard），以及给文档、表格等加评论或标记解决（drive 的评论命令）。只在本人要求时用。target 填要改的那个文件的链接（命令里必须改的就是它；写画板时填画板所在文档的链接，命令里的 --whiteboard-token 要是这篇文档里的画板）；新建到本人云空间根目录时可不填。本人自己的文件直接写；别人的文件和任务（会通知到负责人和关注人）先请本人批准，批准按文件复用（换轮、换会话和失败重试不再问），首次可用 approval_targets 一次列出本次要改的全部文件。高风险操作（删除、清空等）、文档正文（用 lark_doc_update）、消息、邮件和日程不能用。写前先用 lark_read 读官方说明和当前内容；写后再读一次核对。",
    write: true,
    schema: z.object({
      command: larkCommand,
      target: z.string().optional().describe("要改的文件链接（/sheets/、/base/、/slides/、/file/、/wiki/，评论和写画板时是那篇文档）；新建到某个文件夹时填文件夹链接"),
      summary: z.string().min(1).max(500).describe("给本人看的一两句：改什么、为什么，不贴原始参数"),
      approval_targets: z.array(z.string().min(1)).min(1).max(20).optional().describe("首次审批时列出本次要改的全部文件链接，一次批准"),
    }),
    handler: async (ctx, a) => {
      ownerOnly(ctx, commandFeature(a.command, true));
      const c = await import("../../adapters/channels/lark/lark-cli-tools.ts");
      const path = await c.checkWrite(a.command);
      const target = await c.writeTarget(ctx.app, a.command, a.target);
      c.checkTouches(a.command, target);
      const targets = [target];
      for (const t of a.approval_targets ?? []) {
        if (t === a.target) continue;
        const other = await c.writeTarget(ctx.app, a.command, t);
        if (!targets.some((x) => x.key === other.key)) targets.push(other);
      }
      const scope = { documents: targets.map((t) => t.key), commands: ["write"] };
      const note = `批准范围：以上${target.key === "task" ? "飞书任务的创建、修改和指派" : "文件的写入"}，包括后续对话中的修改和失败重试；高风险操作、其他文件需另行批准。`;
      const wait = await ownerDocGate(ctx, "lark_write", a, `修改：\n${targets.map((t) => `- ${t.label}`).join("\n")}\n\n改动摘要：${a.summary}\n首次操作：${path.join(" ")}`, targets.every((t) => t.personal), scope, note);
      if (wait) return wait;
      // A run a rule started writes back into the document the rule watches: note it, so the change it
      // causes does not fire that rule again (rules/own-writes.ts).
      const ruleId = ctx.runId ? ((getRun(ctx.app, ctx.runId).input.rule as { id?: string } | undefined)?.id) : undefined;
      const written = ruleId
        ? (output: string) => {
            const tokens = [...target.tokens, ...a.command.flatMap((x) => [...x.matchAll(/\/(?:sheets|base|wiki|docx|docs|file|slides)\/([A-Za-z0-9]+)/g)].map((m) => m[1]))];
            noteRuleWrite(ctx.app, tokens, { ruleId, runId: ctx.runId!, records: recordIdsIn(...a.command, output) });
          }
        : undefined;
      return `已执行（${path.join(" ")}，${target.label}）：\n${await c.larkWrite(ctx.app, a.command, path, written)}\n写后用 lark_read 读一次核对。`;
    },
  });
}

export function registerRetryCodeProgressTool() {
  def({
    name: "retry_code_progress",
    description: "重试编码交办的飞书进度投递（创建或更新失败、重试耗尽时用）。不启动编码轮次，不换工作话题，不重复创建已存在的卡片。先用 read_run 检查 codeProgress。",
    write: true,
    schema: z.object({ run_id: z.string() }),
    handler: async (ctx, a) => {
      const r = getRun(ctx.app, a.run_id);
      const chain = r.output.codeChain as import("../../loops/coding/tasks/code-chain.ts").CodeChain | undefined;
      if (!chain?.larkKey) throw new HttpError(400, "该运行没有飞书编码进度链");
      const latest = getRun(ctx.app, chain.lastCodeRunId!);
      for (const id of [latest.spaceId!, ...((latest.input.repos as string[] | undefined) ?? [])]) codeSpace(ctx, id);
      const thread = findThread(ctx.app, chain.conversationId);
      if (thread?.userId !== (ctx.userId ?? OWNER)) throw new HttpError(403, "只能恢复本人发起的编码交办");
      const { retryCodeProgress } = await import("../../adapters/channels/lark/cards/lark-code-progress.ts");
      return JSON.stringify(await retryCodeProgress(ctx.app, chain.askRunId));
    },
  });
}

/** Whether a tool uses a personal connection or the bot, or needs the owner's own identity. */
export const LARK_TOOL_IDENTITIES: Readonly<Partial<Record<string, "user" | "bot" | "bot-with-user-read" | "owner">>> = {
  lark_read: "user", lark_write: "user",
  lark_doc_fetch: "user", lark_doc_create: "user", lark_doc_update: "user",
  lark_doc_move: "user", lark_doc_copy: "user", lark_doc_authorize: "user",
  lark_wiki_crawl: "user", import_url: "user",
  lark_message_file: "user", list_lark_chats: "user",
  // Posting uses the bot. Resolving a citation may read a missing Feishu message position.
  lark_send: "bot-with-user-read", lark_card: "bot-with-user-read", request_command_approval: "bot-with-user-read",
  lark_send_file: "bot-with-user-read", lark_react: "bot",
  lark_chat_history: "bot", meeting_suggest: "bot", lark_chat_create: "bot",
  lark_invite: "owner", reply_to_asker: "owner", update_situation: "owner",
  set_lark_subscription: "owner", set_lark_capture_policy: "owner", set_lark_backfill: "owner",
  propose_knowledge_mapping: "owner", save_rule: "owner",
};

export const ruleLarkMember = (ctx: ToolContext) => actingMember(ctx);

export function larkToolIdentity(name: string, args: Record<string, unknown>) {
  if ((name === "lark_doc_fetch" || name === "lark_doc_update") && args.identity === "bot") return "bot";
  if (name === "import_url" && !isLarkImportUrl(String(args.url))) return undefined;
  // Only binding a chat checks the owner's membership with the owner's login; the round's state, title and
  // summary are not Feishu at all, and a 持续跟进 working for a member (knobs.forMember) still writes them.
  if (name === "update_situation" && !args.chat) return undefined;
  return LARK_TOOL_IDENTITIES[name];
}

export async function toolRuleApprover(app: App, entry = "owner") {
  // Tools have no trusted nomination channel. Like commands, "run" defaults to the owner.
  if (entry === "owner" || entry === "run") return OWNER;
  let id: string | null = entry.slice(5);
  if (entry.startsWith("lark:")) {
    const { resolveMention } = await import("../../adapters/channels/lark/identity/lark-people.ts");
    const person = await resolveMention(app, id);
    id = "all" in person ? null : identityOwner(app, "lark", person.userId);
  }
  if (!id || !activeUser(findUser(app, id))) throw new Error("规则指定的审批人没有可用的 omem 账号");
  return id;
}

export function runWithLarkIdentity(ctx: ToolContext, tool: Tool, args: Record<string, unknown>) {
  const { app, runId } = ctx;
  const owner = ctx.userId ?? OWNER;
  const citationRead = LARK_TOOL_IDENTITIES[tool.name] === "bot-with-user-read";
  const userId = ctx.larkUserId ?? (citationRead ? ruleLarkMember(ctx) : null) ?? owner;
  const invoke = () => withBot(ctx.larkBot, () => tool.handler(ctx, args));
  if (userId !== owner) {
    // A rule's agent action names its rule; a 持续跟进 working for a member (knobs.forMember) is its own rule.
    const situation = runId ? situationOfRun(app, runId, owner) : null;
    const ruleId = runId && ((getRun(app, runId).input.rule as { id?: string } | undefined)?.id ?? (situation ? `situation:${situation.contextId}` : undefined));
    if (!ruleId || !runId) throw new HttpError(403, "找不到这次换身份的规则");
    const actor = { userId, ruleId, runId };
    if (citationRead) return asRuleLarkUser(app, actor, invoke, { citationPositionsOnly: true });
    return asRuleLarkUser(app, actor, () => {
      // These tools can use local data in ordinary runs; check the connection up front when delegated.
      if (tool.name === "lark_message_file" || tool.name === "list_lark_chats") ownerOnly(ctx, "messages");
      if (tool.name === "lark_wiki_crawl" && (args.action === "start" || args.action === "continue")) ownerOnly(ctx, "docs");
      if (tool.name === "import_url") ownerOnly(ctx, "docs");
      return invoke();
    }, {
      afterWrite(command) {
        const operation = commandPath(command).join(" ");
        audit(app, userId, "lark.run-as.write", ruleId, { runId, tool: tool.name, operation });
        addRunEvent(app, runId, "status", { text: `以${userName(app, userId)}的身份写入飞书（${operation}）`, actingAs: userId });
      },
    });
  }
  // A new tool that reaches the personal CLI must declare its identity before a switched run can use it.
  if (ctx.larkUserId === undefined && ruleLarkMember(ctx)) {
    return larkActor.run({ app, userId, runId, beforeCall: () => {
      throw new HttpError(403, "本次调用没有声明飞书个人身份，无法在换身份后使用个人登录");
    } }, invoke);
  }
  return asLarkUser(app, userId, invoke, runId);
}
