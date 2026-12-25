// Where a rule's forward goes on Feishu (moved from loops/rules/forward.ts), and the bots in a group it
// checks first (moved from loops/rules/engine.ts, which still hands `chatBots` to its conditions). The rule
// side writes the text, dedupes and sends; this only finds or makes the chat, as the owner.
import type { App } from "../../../../core/app.ts";
import { one, run } from "../../../../core/db.ts";
import { HttpError, truncate } from "../../../../core/util.ts";
import { larkCli } from "../lark-cli.ts";
import { inviteOwnBot, rememberBots } from "./lark-invite.ts";
import { larkConfig } from "../module/config.ts";

export type ChatBot = { appId?: string; name: string };
export type ForwardTarget = { chatId: string; name: string; kind: "group" | "p2p" };

const botsCache = new Map<string, { at: number; bots: ChatBot[] | null }>();
/**
 * The bots in a chat (app id and name), read with the owner's lark-cli once a day per chat.
 * Inviting omem's bot forgets the chat's entry so the next check sees it.
 */
export async function chatBots(app: App, chatId: string, replay?: Map<string, ChatBot[] | null>): Promise<ChatBot[] | null> {
  if (replay?.has(chatId)) return replay.get(chatId)!;
  const c = botsCache.get(chatId);
  if (c && Date.now() - c.at < 24 * 3600_000) {
    replay?.set(chatId, c.bots);
    return c.bots;
  }
  let out: ChatBot[] | null = null;
  try {
    const v = await larkCli(["im", "+chat-members-list", "--chat-id", chatId, "--member-types", "bot", "--page-all", "--as", "user", "--format", "json"], 60_000);
    const bots: { app_id?: string; name?: string; bot_name?: string }[] = v?.data?.bots ?? v?.bots ?? [];
    out = bots.map((b) => ({ appId: b.app_id ? String(b.app_id) : undefined, name: String(b.name ?? b.bot_name ?? "") })).filter((b) => b.name || b.appId);
    // Names of bots seen in the owner's groups: `lark_invite` takes a bot by name from these.
    if (!replay) await rememberBots(app, out);
  } catch {
    out = null;
  }
  if (replay) replay.set(chatId, out);
  else botsCache.set(chatId, { at: Date.now(), bots: out });
  return out;
}
export function forgetChatBots(chatId: string) {
  botsCache.delete(chatId);
}

/** The group made for a person (the owner, them and omem's bot), reused by every later forward. */
const groupKey = (p2pChatId: string) => `rule_forward_group:${p2pChatId}`;

/** The other person of a private chat, from what was captured there (not the owner, not a bot). */
async function otherOf(app: App, p2pChatId: string) {
  return one<{ sender_id: string; sender_name: string }>(
    app.db,
    "select sender_id, sender_name from lark_messages where chat_id = ? and sender_kind = 'user' and sender_id is not null order by create_ms desc limit 1",
    p2pChatId,
  );
}

/**
 * Where a forward goes: a group (omem's bot is added as the owner when it is not there), or a
 * person's private chat — the bot cannot post there, so a group of the owner, that person and the
 * bot is made once (as the owner, like /ai拉群) and used from then on.
 */
export async function forwardGroup(app: App, label: string, to: ForwardTarget, person?: { id: string; name: string }): Promise<{ chatId: string; note: string }> {
  const { appId, enabled } = larkConfig(app);
  if (!appId || !enabled) throw new HttpError(400, "没有配置飞书机器人（lark.appId），没法转发");
  if (to.kind === "group") {
    const bots = await chatBots(app, to.chatId);
    if (bots?.some((b) => b.appId === appId)) return { chatId: to.chatId, note: "" };
    // Not there, or the list could not be read: adding it again does no harm.
    await inviteOwnBot(app, to.chatId);
    return { chatId: to.chatId, note: `，已用你的身份把机器人拉进「${to.name || to.chatId}」` };
  }
  const made = (await one<{ value: string }>(app.db, "select value from kv where key = ?", groupKey(to.chatId)))?.value;
  if (made) return { chatId: made, note: "" };
  const other = person ? { sender_id: person.id, sender_name: person.name } : await otherOf(app, to.chatId);
  if (!other) throw new HttpError(400, `私聊「${to.name || to.chatId}」里还没采集到对方的消息，不知道该拉谁进群`);
  const name = truncate(`${label}：${to.name || other.sender_name}`, 60);
  const created = await larkCli(["im", "+chat-create", "--as", "user", "--name", name, "--users", other.sender_id, "--bots", appId, "--format", "json"], 60_000);
  const chatId = String(created?.data?.chat_id ?? created?.chat_id ?? "");
  if (!chatId) throw new HttpError(502, "建群没有返回群 id");
  await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", groupKey(to.chatId), chatId);
  return { chatId, note: `，已用你的身份建群「${name}」（你、${other.sender_name} 和机器人）` };
}
