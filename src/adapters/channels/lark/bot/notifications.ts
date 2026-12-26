import { larkConfig } from "../module/config.ts";
import { replyAnchor } from "../../../../kernel/agent/host/home.ts";
import { isMentionRun, mentionOf } from "../../../../loops/mentions/mentions.ts";
import { cardImages, notificationCard } from "../cards/notification-cards.ts";
import { prepareBrowserPrompt } from "../../../../kernel/agent/credentials/browser/challenge.ts";
import { setRunOutput } from "../../../../kernel/agent/run/runs.ts";
import type { App } from "../../../../core/app.ts";
import { all, one, dbTurn } from "../../../../core/db.ts";
import { deferNotification, markPushed, markQuiet, markReadIds, notificationCardOf, setNotificationCard, takeDeferred, withDeferredPush, type Notification } from "../../../../kernel/asks/notify.ts";
import { OWNER } from "../../../../core/users.ts";
import { isOwner } from "../../../../kernel/identity/permissions.ts";
import { mentionSettings } from "../../../../kernel/runs/mention-settings.ts";
import { larkOpenIdOf } from "../identity/open-id.ts";
import { webLink } from "../../../../core/util.ts";
import { botOfChannel, withBot } from "../bot-context.ts";
import { bundledNotifications, deliveryPlan, inQuietHours, laterSummary, quietOf, stoppedNotice, summaryLine, QUIET_HANDLED } from "../../../../kernel/asks/notify.ts";
import { quietHandledNotification } from "../../../../kernel/asks/notify-gate.ts";
import { postNotificationAsk } from "../cards/lark-asks.ts";
import { buildCard, recordInteraction, sendLark, type Target } from "../messages/lark-send.ts";
import { appendMentionContinue } from "../hooks/rules-cards.ts";
import { kv } from "./messages.ts";

export function larkNotificationOutlet(app: App) {
  // A plain reminder has no ask to carry the form's callback.
  const sendReminder = async (n: Notification, card: Record<string, unknown>, send: () => Promise<{ messageId: string }>, group?: string) => {
    const owner = await appendMentionContinue(app, n.runId, card);
    const sent = await send();
    if (owner) await recordInteraction(app, { messageId: sent.messageId, chatId: group ?? null, conversationId: null, runId: n.runId!, purpose: "first-look",
      allowed: [owner], payload: { source: "mention", notificationId: n.id, ephemeral: !!group }, bot: "main" });
    return sent;
  };
  /** A login card's button (获取登录链接) acts for the person the card is for (actions/kernel.ts). */
  const loginButton = async (n: Notification, messageId: string, bot?: string | null) => {
    if (n.loginKind) await recordInteraction(app, { messageId, chatId: null, conversationId: null, runId: null, purpose: "credential-login", allowed: [],
      payload: { kind: n.loginKind, notificationId: n.id, userId: n.userId }, ...(bot ? { bot } : {}) });
  };
  // Background work tied to a conversation goes there (its Feishu topic, through its bot), never as
  // a private DM; the rest reaches the owner through the main bot.
  const notifyConversation = async (n: Notification) => {
    const cid = n.larkConversationId;
    if (!cid) return null;
    const t = await one<{ channel: string; external_id: string | null; last: string | null; topic: string | null }>(app.db, "select channel, external_id, json_extract(settings, '$.lastTopicId') topic, json_extract(settings, '$.lastMessageId') last from conversations where id = ? and (channel = 'lark' or channel like 'lark:%')", cid);
    if (!t?.external_id) return null;
    const [chatId, topic] = t.external_id.split("#");
    const inThread = !!(t.topic ?? topic);
    // In the chat itself only the work's own message is quoted (agents/home.ts), else none.
    return { chatId, inThread, replyTo: (inThread ? t.last : await replyAnchor(app, n.runId, cid)) ?? undefined, bot: botOfChannel(t.channel) };
  };
  const targetOf = async (n: Notification) => {
    const cfg = larkConfig(app);
    const inThread = await notifyConversation(n);
    const target = inThread
      ? (inThread.replyTo ? { replyTo: inThread.replyTo, inThread: inThread.inThread } : { chatId: inThread.chatId })
      : n.userId === OWNER
        ? (await kv(app, "lark_owner_chat") ? { chatId: (await kv(app, "lark_owner_chat"))! } : cfg.ownerOpenId ? { userId: cfg.ownerOpenId } : null)
        : { userId: await larkOpenIdOf(app, n.userId) ?? "" };
    if (!target || (!("userId" in target) && !("chatId" in target) && !("replyTo" in target)) || ("userId" in target && !target.userId)) return null;
    return target;
  };
  /**
   * A reminder of someone @-ing the owner in a group, sent into that group as a card only the owner sees
   * (mentions.to = ephemeral); a member's by their own setting, to them. False, to go the usual way (the private chat): another
   * setting or channel, a private chat, a digest, the person or the main bot not in that group, or Feishu refusing it.
   * A card only one person sees cannot be replied to, so carrying on is done with its buttons or the web.
   */
  const mentionInGroup = async (n: Notification, images: Awaited<ReturnType<typeof cardImages>>, withAsk: boolean) => {
    if ((await mentionSettings(app, n.userId)).to !== "ephemeral" || n.bundle?.length || n.digest || n.entityId) return false;
    let m: Awaited<ReturnType<typeof mentionOf>> = null;
    try { m = await mentionOf(app, n.runId); } catch { return false; }
    if (!m || m.chatKind !== "group" || (m.channel && m.channel !== "lark")) return false;
    const host = await isOwner(app, n.userId);
    const { ownerInChatKnown } = await import("./lark-guest.ts");
    const { memberInChatNow } = await import("../auth/lark-readers-sync.ts");
    if ((host ? await ownerInChatKnown(app, m.chatId).catch(() => null) : await memberInChatNow(app, n.userId, m.chatId)) === false) return false;
    const { larkOwnerOpenId, sendEphemeral } = await import("../messages/lark-send.ts");
    const person = host ? larkOwnerOpenId(app, "main") : await larkOpenIdOf(app, n.userId);
    if (!person) return false;
    try {
      const ask = withAsk && n.askId ? await (await import("../../../../kernel/asks/asks.ts")).getAsk(app, n.askId) : null;
      if (ask && ask.status !== "pending") return false;
      let sent;
      if (ask) sent = await (await import("../cards/lark-asks.ts")).postEphemeralAsk(app, ask, m.chatId, "main", person, n.title);
      else {
        const card = await notificationCard(app, n, images);
        sent = await sendReminder(n, card, () => sendEphemeral(m.chatId, person, card, "main"), m.chatId);
      }
      await setNotificationCard(app, n.id, sent.messageId, "main");
      return true;
    } catch (e) {
      console.warn(`[omem] 有人找你的提醒在群里发不出，改发私聊：${(e as Error).message}`);
      return false;
    }
  };
  const push = async (n: Notification, deferred = false) => withBot((await notifyConversation(n))?.bot, async () => {
    const to = await targetOf(n);
    if (!to || await stoppedNotice(app, n)) return;
    if (n.browserLogin && (!("userId" in to) || n.larkConversationId || n.runId || n.replaces)) return;
    // A handling of someone looking for the owner (mentions/mentions.ts): its card carries the run, so replying to it carries on with that work.
    const target = { ...to, purpose: "notification" as const, ...(await isMentionRun(app, n.runId) ? { runId: n.runId } : {}) };
    // The newer state of a card already sent (an authorization now done): edit that card, no new ping.
    const earlier = n.replaces ? await notificationCardOf(app, n.replaces) : null;
    const images = n.images?.length ? await cardImages(app, n) : [];
    if (earlier) {
      const { updateLarkCard, recordInteraction } = await import("../messages/lark-send.ts");
      try {
        await updateLarkCard(earlier.messageId, await notificationCard(app, n, images), earlier.bot);
        await setNotificationCard(app, n.id, earlier.messageId, earlier.bot);
        await loginButton(n, earlier.messageId, earlier.bot);
        // An item's card now stands for the newer notification: its buttons act on that one.
        if (n.entity === "item" && n.entityId && !n.digest)
          await recordInteraction(app, { messageId: earlier.messageId, chatId: ("chatId" in to ? to.chatId : null) ?? null, conversationId: null, runId: null, purpose: "agent", allowed: [], payload: { itemId: n.entityId, notificationId: n.id, userId: n.userId }, ...(earlier.bot ? { bot: earlier.bot } : {}) });
        return;
      } catch (e) {
        console.warn(`[omem] 更新原通知卡片失败，改为发新卡片：${(e as Error).message}`);
      }
    }
    // In-app only stays in-app at any hour: nothing new is sent for it (editing a card above is not a ping).
    if (n.urgency === "silent") return;
    // Push policy: non-urgent nudges wait for the morning (sent then if still unread); and when the
    // triggering message is already read by the owner, the change has been seen — no ping (urgent always pushes).
    if (!deferred && (await deliveryPlan(app, { ...n, outlet: "lark" })).when === "later") {
      await deferNotification(app, n.id);
      return;
    }
    // Lessons from "忽略": a class of nudges the owner dismissed stays in-app.
    {
      const { aiIgnoreMatch } = await import("../../../../kernel/asks/notify-ai-gate.ts");
      const hit = await aiIgnoreMatch(app, n).catch(() => null);
      if (hit) { console.info(`[omem] 通知按忽略规则静默：${hit.rule.id}（${hit.reason}）`); await markQuiet(app, n.id, "按你的免提醒规则没有推到飞书"); return; }
    }
    if (await quietHandledNotification(app, n, deferred)) return;
    if (n.bundle?.length) {
      const items = await bundledNotifications(app, n.bundle, n.userId);
      const kept = await withoutKnownConclusions(app, items);
      if (kept.length < items.length) {
        if (!kept.length) {
          await markQuiet(app, n.id, "汇总里的结论你已经知道，没有再推");
          await markReadIds(app, [n.id]);
          return;
        }
        n = { ...n, ...laterSummary(app, kept), bundle: kept.map(item => item.id) };
      }
    }
    // 有人找你: its card opens the message itself; where that message sits in its chat is read now if it was not kept.
    if (n.runId && !n.entityId && !n.digest) await (await import("../cards/notification-cards.ts")).prepareMentionOrigin(app, n.runId);
    // A handling's reminder with the reply it drafted: one card, the reminder on top and the draft to send under it.
    if (n.replyDraft && n.runId) {
      const m = await mentionOf(app, n.runId);
      if (m) {
        const { draftMentionReply } = await import("../../../../loops/mentions/mention-reply.ts");
        const { resolveCitationsSync } = await import("../../../../kernel/channels/common.ts");
        const r = await draftMentionReply(app, n.runId, m, n.replyDraft, { title: n.title, markdown: await resolveCitationsSync(app, n.body) }, target);
        await setRunOutput(app, n.runId, { mentionReply: { draft: r.id } });
        await setNotificationCard(app, n.id, r.messageId, (await notifyConversation(n))?.bot);
        return;
      }
    }
    // 有人找你 in a group (mentions.to): the reminder goes to that group, only the owner sees it; the private chat when that cannot be sent.
    const withAsk = !!n.askId && !!await one(app.db, "select 1 from asks where id=? and user_id=? and json_extract(context,'$.notificationOnly')=1", n.askId, n.userId);
    if (await mentionInGroup(n, images, withAsk)) return;
    if (withAsk && n.askId) {
      const sent = await postNotificationAsk(app, n.askId, target, n.title);
      if (sent) await setNotificationCard(app, n.id, sent.messageId, "main");
      return;
    }
    // Cards keep external notification links; internal routes stay in the web app.
    const prompt = n.browserLogin ? await prepareBrowserPrompt(app, n.userId, n.browserLogin) : undefined;
    if (prompt === null) return;
    const card = await notificationCard(app, n, images, prompt);
    if (n.digest) {
      // Item digest: each button keeps or reopens one item; the card stays usable for the others.
      const { recordInteraction } = await import("../messages/lark-send.ts");
      const sent = await sendLark(target, { card });
      await recordInteraction(app, { messageId: sent.messageId, chatId: ("chatId" in target ? target.chatId : null) ?? null, conversationId: null, runId: null, purpose: "agent", allowed: [], payload: { digest: true, itemIds: [...n.digest.closed, ...n.digest.soon, ...(n.digest.candidates ?? [])], effectIds: n.digest.effects ?? [], notificationId: n.id, userId: n.userId } });
      await markPushed(app, n.id, "lark", sent.messageId);
      return;
    }
    if (n.entity === "item" && n.entityId) {
      // Actionable item card: 已处理 / 忽略 resolve the item directly, no agent turn. Kept as the
      // notification's card, so a newer state (`replaces`: a flow's progress) edits it instead of pinging.
      const { recordInteraction } = await import("../messages/lark-send.ts");
      const sent = await sendLark(target, { card });
      await recordInteraction(app, { messageId: sent.messageId, chatId: ("chatId" in target ? target.chatId : null) ?? null, conversationId: null, runId: null, purpose: "agent", allowed: [], payload: { itemId: n.entityId, notificationId: n.id, userId: n.userId } });
      await setNotificationCard(app, n.id, sent.messageId, (await notifyConversation(n))?.bot);
      return;
    }
    const sent = await sendReminder(n, card, () => sendLark(target, { card }));
    await setNotificationCard(app, n.id, sent.messageId, (await notifyConversation(n))?.bot);
    if (prompt) await recordInteraction(app, { messageId: sent.messageId, chatId: null, conversationId: null, runId: null,
      purpose: "credential-login", allowed: [], payload: { browserLogin: n.browserLogin, opensLogin: !!prompt.url, notificationId: n.id, userId: n.userId } });
    await loginButton(n, sent.messageId, (await notifyConversation(n))?.bot);
  });
  return {
    push: (n: Notification) => withDeferredPush(app, n.replaces ? [n.id, n.replaces] : [n.id], () => push(n)),
    sendDeferred: () => sendDeferredLark(app, push, targetOf),
  };
}

async function withoutKnownConclusions(app: App, items: Notification[]) {
  const quiet = await Promise.all(items.map(n => dbTurn(async () => n.quiet === QUIET_HANDLED || await stoppedNotice(app, n) || (n.agentInitiated && quietHandledNotification(app, n)))));
  return items.filter((_, i) => !quiet[i]);
}

/** Morning delivery. A batch snapshot can become stale while the previous card is in flight. */
async function sendDeferredLark(app: App, push: (n: Notification, deferred: boolean) => Promise<void>, targetOf: (n: Notification) => Target | null | Promise<Target | null>) {
  const byUser = new Map<string, Notification[]>();
  for (const n of await takeDeferred(app, async (n) => !await inQuietHours(app, new Date(), quietOf(n)))) {
    const items = byUser.get(n.userId);
    if (items) items.push(n);
    else byUser.set(n.userId, [n]);
  }
  const sendCard = (items: Notification[]) => {
    const ids = items.map(n => n.id);
    return withDeferredPush(app, ids, async () => {
      const pending = new Set((await all<{ id: string }>(app.db, `select id from notifications where id in (select value from json_each(?))
        and read_at is null and json_extract(context,'$.pushed') is null and json_extract(context,'$.quiet') is null and at>?`,
        JSON.stringify(ids), new Date(Date.now() - 86400000).toISOString())).map(row => row.id));
      let remaining = items.filter(n => pending.has(n.id));
      if (remaining.length <= 3) {
        for (const n of remaining) await push(n, true).catch(e => console.warn("[omem] 夜间通知补发失败", e));
        return;
      }
      remaining = await withoutKnownConclusions(app, remaining);
      if (!remaining.length) return;
      const target = await targetOf(remaining[0]);
      if (!target) return;
      // Each line says what it is about; the card opens the list when the web has an address to open.
      const lines = remaining.map(n => summaryLine(app, n)).join("\n");
      const list = webLink(app, "#/notifications");
      const sent = await sendLark({ ...target, purpose: "notification" }, { card: buildCard({ title: `夜里的 ${remaining.length} 条通知`, blocks: [{ markdown: lines }, ...(/^https?:\/\//.test(list) ? [{ buttons: [{ text: "打开通知列表", url: list }] }] : [])] }) });
      for (const n of remaining) await markPushed(app, n.id, "lark", sent.messageId);
    }).catch(e => console.warn("[omem] 夜间通知补发失败", e));
  };
  for (const items of byUser.values()) {
    const ownCard = (n: Notification) => !!(n.replyDraft || n.askId || n.bundle?.length) || (n.link ?? "").startsWith("#/ui/");
    for (const n of items.filter(ownCard)) await sendCard([n]);
    const rest = items.filter(n => !ownCard(n));
    if (rest.length > 3) await sendCard(rest);
    else for (const n of rest) await sendCard([n]);
  }
}
