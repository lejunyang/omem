import { seqFind, seqMap, seqSome } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { one } from "../../../../core/db.ts";
import { chatSettings } from "../../../../kernel/agent/session/threads.ts";
import { getRun } from "../../../../kernel/agent/run/runs.ts";
import { groupUserCount, noteGroupUsers, type ChannelEvent } from "../../../../kernel/channels/events.ts";
import { audit } from "../../../../kernel/identity/permissions.ts";
import { findSecrets } from "../../../../kernel/identity/capture/secrets.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { extensions } from "../../../../kernel/modules/extension-points.ts";
import { capturedUser } from "../auth/lark-readers-sync.ts";
import { botChannel, botRoster, larkUser, type BotRef } from "./lark-bots.ts";
import { firstDelivery, type Inbound } from "./messages.ts";

async function ruleUser(app: App, bot: BotRef, id: string, userId?: string) {
  return await larkUser(app, { open_id: id, user_id: userId }, bot) ?? (bot === "main" ? await capturedUser(app, id) : null);
}

/** The same event feeds ordinary rules and the choice of a guest profile. */
export async function botRuleMessage(app: App, bot: BotRef, m: Inbound, name: string, owner: string | null | undefined): Promise<ChannelEvent> {
  // open_ids are the main bot's in lark_people. Other bots know people by user_id.
  const email = (bot !== "main"
    ? m.senderUserId ? await one<{ email: string | null }>(app.db, "select email from lark_people where user_id = ?", m.senderUserId) : undefined
    : await one<{ email: string | null }>(app.db, "select email from lark_people where bot_open_id = ?", m.senderId))?.email ?? null;
  const kind = m.fromApp ? "bot" : m.senderId === owner ? "owner" : "user";
  const guest = kind === "user" && !await ruleUser(app, bot, m.senderId, m.senderUserId);
  // The record keeper may receive a guest's @ before the other bot that was addressed.
  const asksPeer = guest && !m.mentionsBot && m.mentions.length > 0
    && await seqSome(await botRoster(app), async peer => peer.ref !== bot && m.mentions.includes(
      (await one<{ value: string }>(app.db, "select value from kv where key = ?", `lark_peer:${bot}:${peer.ref}`))?.value ?? ""));
  return {
    key: `lark:${m.messageId}`, kind: "message", via: "bot", bot,
    at: new Date(Number(m.createTime) || Date.now()).toISOString(),
    chat: { id: m.chatId, name, kind: m.chatType, users: m.chatType === "group" ? await groupUserCount(app, m.chatId) : undefined },
    sender: { id: m.senderId, name: m.senderName, email, kind, guest },
    message: { id: m.messageId, text: m.text, type: m.type ?? "text", mentionsOwner: !!owner && m.mentions.includes(owner),
      ...(m.mentions.length && { mentions: m.mentions }), ...(m.parentId && { parentId: m.parentId }), ...(m.rootId && { rootId: m.rootId }),
      mentionsBot: m.mentionsBot, ...(asksPeer && { botWillAnswer: true }), ...labelsOn(app, m), topicId: m.topicId ?? null, cardTitle: /<card title="([^"]*)"/.exec(m.text)?.[1] ?? null },
  };
}

const labelsOn = (app: App, m: Inbound) => {
  const labels = m.screened ? m.screened.labels : [...new Set(findSecrets(m.text, app.config.materials.secrets.except).map((s): string => s.tag))];
  return labels?.length ? { labels } : {};
};

/** Each G1 answer records lark.guest-answer. A refusal or an ordinary guest turn does not. */
export async function emitMemberAdded(app: App, bot: BotRef, chatId: string, eventId: string,
  people: { id: string; name: string; userId?: string }[], groupName: () => Promise<string>) {
  const since = new Date(Date.now() - 7 * 86400_000).toISOString();
  // Only the bound bot or the most recent answering bot emits the event in a shared chat.
  const bound = await seqFind(await botRoster(app), async b => (await chatSettings(app, botChannel(b.ref), chatId)).guestSpec);
  if (bound) {
    if (bound.ref !== bot) return;
  } else {
    const recent = await one<{ detail: string }>(app.db,
      "select detail from audit_events where target = ? and action = 'lark.guest-answer' and at >= ? order by at desc, id desc limit 1", chatId, since);
    if (!recent || ((await getRun(app, JSON.parse(recent.detail).runId)).input.bot ?? "main") !== bot) return;
  }
  if (!await firstDelivery(app, `${chatId}:${eventId}`, "lark-member-added")) return;
  const host = (await hostAccount(app)).userId;
  const joined = await seqMap(people, async p => ({ ...p, user: await ruleUser(app, bot, p.id, p.userId) }));
  noteGroupUsers(app, chatId, joined.flatMap(p => p.user ? [p.user] : []));
  const emit = extensions("memberAddedEvents")[0];
  if (!emit) return;
  const users = await groupUserCount(app, chatId);
  const name = await groupName();
  const at = new Date().toISOString();
  const events = await seqMap(joined, async ({ id, name: memberName, user }): Promise<ChannelEvent> => {
    const kind = user === host ? "owner" : user ? "user" : "guest";
    const key = `chat:${chatId}:member-added:${eventId}:${id}`;
    await audit(app, host, "lark.member-added", chatId, { key, kind, bot });
    return { key, at, kind: "member-added", via: "bot", bot, member: { kind, name: memberName },
      chat: { id: chatId, name, kind: "group", event: "member-added", users } };
  });
  await emit(app, events);
}
