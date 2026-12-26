import { larkConfig, type LarkConfig } from "../module/config.ts";
import type { App } from "../../../../core/app.ts";
import { currentBot } from "../bot-context.ts";
import { registerChannel } from "../../../../kernel/channels/registry.ts";
import { larkChannelInstance } from "../channel/instance.ts";
import { one, run, withinTx } from "../../../../core/db.ts";
import { OWNER, resolveIdentity, userName } from "../../../../core/users.ts";
import { findAgentSpec } from "../../../../kernel/agent/prompt/specs.ts";
import { chatContextOf, chatSettings, resolveThread, updateThread, type ThreadAddress } from "../../../../kernel/agent/session/threads.ts";
import { findSourceByUri, sourceText } from "../../../../context/sources/store.ts";
import { chatSpace } from "../lark-personal.ts";
import { larkBotInfo, larkClientFor } from "../messages/lark-send.ts";
import { answersHumanGroupAsk } from "./lark-guest.ts";
import { isApp, mentionIds, type LarkMessage } from "../messages/lark-messages.ts";

/**
 * Several Feishu bots (the main one, lark.appId, and lark.bots). Every bot runs the same code
 * (lark-bot.ts) and can do the same things: answer the owner, users and guests, show progress and
 * bubbles, post cards and take their clicks, @ people, buzz them, whisper to some members. What
 * differs per bot is its app identity and who answers in its conversations (`agent`); conversations
 * of lark.bots have channel `lark:<id>`, the main bot's `lark`.
 *
 * A chat's housekeeping (capturing its messages, running rules on them) is done once: by the main
 * bot when it is in the chat, otherwise by the omem bot that is. Owner notifications not tied to a
 * conversation go through the main bot; the rest follows the conversation it belongs to.
 *
 * The bots know about one another: every turn in a group is told which omem bots are there and
 * what each does. A reply that @-s another omem bot hands the message to it through omem (Feishu
 * does not hand one bot's post to another reliably); `lark.botRelay` bounds how many hand-offs
 * follow one another before a person speaks again.
 */
export type LarkBot = LarkConfig["bots"][number];
/** "main" is the main bot; anything else one of lark.bots. */
export type BotRef = "main" | string;

/** Register main and extra bots alike; the caller owns the returned lifecycle undo. */
export const registerLarkChannel = (app: App, bot: BotRef) => registerChannel(app, larkChannelInstance(app, bot));

export type Turn = { chatId: string; topicId?: string; replyTo: string; text: string; from: BotRef };
const relays = new Map<BotRef, (t: Turn) => Promise<void>>();
/** How a bot answers a hand-off from another bot (lark-bot.ts registers one per connected bot). */
export function registerRelay(ref: BotRef, fn: ((t: Turn) => Promise<void>) | null) {
  if (fn) relays.set(ref, fn);
  else relays.delete(ref);
}

/** What each connected omem bot is called in Feishu and who answers for it. */
export async function botRoster(app: App): Promise<{ ref: BotRef; name: string; role: string }[]> {
  const out: { ref: BotRef; name: string; role: string }[] = [];
  const main = (await one<{ value: string }>(app.db, "select value from kv where key = 'lark_bot_name'"))?.value ?? larkBotInfo("main")?.name;
  if (main && larkBotInfo("main")) out.push({ ref: "main", name: main, role: "主助手（本人的个人助理）" });
  for (const b of larkConfig(app).bots) {
    const info = larkBotInfo(b.id);
    if (!b.enabled || !info) continue;
    const spec = b.agent === "assistant" ? null : findAgentSpec(app, b.agent);
    const whose = b.userId && b.userId !== OWNER ? `${await userName(app, b.userId)}的助手，` : "";
    const what = b.description ? `${b.description}（${spec ? `Agent 档案 ${spec.name}` : "主助手角色"}）` : spec ? `Agent 档案 ${spec.name}：${spec.description}` : "主助手角色（独立的会话）";
    out.push({ ref: b.id, name: info.name, role: `${whose}${what}` });
  }
  return out;
}

/** The roster as a turn's context: who else is here, and how to hand something to them. */
export async function rosterNote(app: App, self: BotRef) {
  const roster = await botRoster(app);
  if (roster.length < 2) return "";
  const me = roster.find((r) => r.ref === self);
  return [
    `omem 在飞书里有这几个机器人${me ? `，你是「${me.name}」` : ""}：`,
    ...roster.map((r) => `- 「${r.name}」：${r.role}`),
    `要请另一位接手或一起讨论，在回复里写「@名字」并说清楚要它做什么，omem 会把你的回复转给它；它的回复也会这样回到你。不需要它时不要 @。机器人之间连续转交最多 ${larkConfig(app).botRelay} 次，之后等本人发话。`,
  ].join("\n");
}

/** Bot-to-bot hand-offs in a row per chat (or topic), reset when a person speaks. */
const hops = new Map<string, number>();
const hopKey = (chatId: string, topicId?: string) => `${chatId}#${topicId ?? ""}`;
export function personSpoke(chatId: string, topicId?: string) {
  hops.delete(hopKey(chatId, topicId));
}

/**
 * After a bot posted `text` in a group: hand it to every other omem bot it @-s by name, within the
 * hand-off limit. Returns who it went to.
 */
export async function relayMentions(app: App, from: BotRef, t: { chatId: string; topicId?: string; messageId: string; text: string }): Promise<BotRef[]> {
  const roster = await botRoster(app);
  const sender = roster.find((r) => r.ref === from);
  if (!sender) return [];
  const key = hopKey(t.chatId, t.topicId);
  const sent: BotRef[] = [];
  for (const target of roster.filter((r) => r.ref !== from && t.text.includes(`@${r.name}`))) {
    const answer = relays.get(target.ref);
    const n = hops.get(key) ?? 0;
    if (!answer || n >= larkConfig(app).botRelay) continue;
    hops.set(key, n + 1);
    answer({ chatId: t.chatId, topicId: t.topicId, replyTo: t.messageId, text: `「${sender.name}」@ 了你：\n\n${t.text}`, from })
      .catch((e) => console.warn(`[omem] 转给机器人「${target.name}」失败：`, (e as Error).message));
    sent.push(target.ref);
  }
  return sent;
}

/** A real @ for the bots this one knows the id of (learned from people's mentions), plain text otherwise. */
export async function renderBotMentions(app: App, self: BotRef, text: string) {
  let out = text;
  for (const r of await botRoster(app)) {
    if (r.ref === self) continue;
    const id = (await one<{ value: string }>(app.db, "select value from kv where key = ?", `lark_peer:${self}:${r.ref}`))?.value;
    if (id) out = out.replaceAll(`@${r.name}`, `<at id=${id}></at>`);
  }
  return out;
}

/**
 * A person's message names other omem bots among its mentions: remember their ids as this bot
 * sees them (open_ids differ per app), so its own replies can @ them for real.
 */
export async function learnPeerIds(app: App, self: BotRef, mentions: { name?: string; id?: { open_id?: string } }[]) {
  const roster = await botRoster(app);
  for (const m of mentions) {
    const peer = roster.find((r) => r.ref !== self && r.name === m.name);
    if (peer && m.id?.open_id)
      await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", `lark_peer:${self}:${peer.ref}`, m.id.open_id);
  }
}

/** Who wrote to one of lark.bots: the owner by this app's id, or a person the main bot knows by user_id. */
export async function botSender(app: App, bot: LarkBot, sender: { open_id?: string; user_id?: string }): Promise<string | null> {
  // The person the bot was made by: the owner, or the member whose assistant it is.
  if (bot.ownerOpenId && sender.open_id === bot.ownerOpenId) return bot.userId ?? OWNER;
  if (!sender.user_id) return null;
  const known = await one<{ bot_open_id: string | null }>(app.db, "select bot_open_id from lark_people where user_id = ? and bot_open_id is not null", sender.user_id);
  return known?.bot_open_id ? await resolveIdentity(app, "lark", known.bot_open_id) : null;
}

/** The omem user behind a Feishu sender or card operator, as the given bot sees them. */
export async function larkUser(app: App, ids: { open_id?: string; user_id?: string }, bot: BotRef = currentBot()): Promise<string | null> {
  if (bot === "main") return resolveIdentity(app, "lark", ids.open_id);
  const b = larkConfig(app).bots.find((x) => x.id === bot);
  return b ? await botSender(app, b, ids) : null;
}

/** Capture and the bot may see different open_ids. Verify ambiguous mentions in the bot's own read of the same message. */
export async function capturedBotMention(app: App, chatId: string, m: LarkMessage, owner: boolean) {
  const ids = mentionIds(m);
  if (!ids.length) return { mentionsBot: false };
  const cfg = larkConfig(app);
  const configured = [{ id: "main", appId: cfg.appId }, ...cfg.bots.filter(b => b.enabled)];
  const human = !isApp(m);
  const person = human && m.sender?.id ? await one<{ bot_open_id: string | null; user_id: string | null }>(app.db,
    "select bot_open_id,user_id from lark_people where cli_open_id=?", m.sender.id) : undefined;
  let mentionsBot = false;
  for (const b of configured) {
    const bot = larkBotInfo(b.id);
    if (!bot?.openId) continue;
    let mentioned = ids.includes(bot.openId) || (!!b.appId && ids.includes(b.appId));
    let user = human ? b.id === "main" && owner ? OWNER : await larkUser(app, {
      open_id: b.id === "main" ? person?.bot_open_id ?? m.sender?.id : undefined, user_id: person?.user_id ?? undefined,
    }, b.id) : null;
    const verifyMention = !mentioned && m.mentions?.some(x => !x.name || x.name === bot.name);
    const resolveSender = mentioned && human && !answersHumanGroupAsk(app, user);
    if (verifyMention || resolveSender) {
      try {
        const result = await bot.client.request({ method: "GET", url: `/open-apis/im/v1/messages/${encodeURIComponent(m.message_id)}`, params: { user_id_type: "open_id" }, timeout: 5_000 });
        const read = (result.data?.items as LarkMessage[] | undefined)?.find(x => x.message_id === m.message_id && x.chat_id === chatId);
        if (read && mentionIds(read).includes(bot.openId)) {
          mentioned = true;
          const openId = read.sender?.id;
          if (human && openId?.startsWith("ou_") && !isApp(read)) {
            user ??= await larkUser(app, { open_id: openId, user_id: person?.user_id ?? undefined }, b.id);
            if (!user && b.id === "main" && !answersHumanGroupAsk(app, user)) {
              const { claimLarkSender } = await import("../identity/lark-identity.ts");
              user = await claimLarkSender(app, bot.client, { openId, userId: person?.user_id, name: m.sender?.name, message: { id: m.message_id, chatId } });
            }
          }
        }
      } catch {
        // A bot outside the chat cannot verify a cross-app mention; a name alone is not enough.
      }
    }
    mentionsBot ||= mentioned;
    if (mentioned && human && answersHumanGroupAsk(app, user)) return { mentionsBot, botWillAnswer: true };
  }
  return { mentionsBot, botWillAnswer: false };
}

/** The conversation channel of a bot. */
export const botChannel = (bot: BotRef) => (bot === "main" ? "lark" : `lark:${bot}`);

/** Before a turn of one of lark.bots: its conversation answers as the bot's profile (read each time). */
export async function bindAnswerer(app: App, bot: BotRef, addr: ThreadAddress) {
  if (bot === "main") return;
  const agent = larkConfig(app).bots.find((b) => b.id === bot)?.agent ?? "assistant";
  const spec = agent === "assistant" ? undefined : agent;
  const { thread } = await resolveThread(app, addr);
  if (thread.settings.spec !== spec) await updateThread(app, thread.id, { settings: { ...thread.settings, spec } });
}

/** In a group that opens a topic for each answer, the root arrives before Feishu assigns a thread_id.
 * Give it a separate conversation immediately so another question cannot enter its front desk. */
export async function answerTopic(app: App, channel: string, chatId: string, root: string) {
  const settings = await chatSettings(app, channel, chatId);
  return settings.reply === "topic" && chatContextOf(settings) !== "chat" ? root : undefined;
}

/** Both the first delivery receipt and the next inbound reply can supply the real topic id. */
export async function bindTopicRoot(app: App, channel: string, chatId: string, root: string, topic: string) {
  if (!root || !topic || root === topic) return;
  const key = chatId + "#" + topic;
  await withinTx(app.db, async () => {
    const pending = await one<{ id: string }>(app.db,
      "select id from conversations where channel = ? and external_id = ? and status = 'active'", channel, chatId + "#" + root);
    if (!pending) return;
    const bound = await run(app.db, `update conversations set external_id = ?
      where id = ? and external_id = ? and status = 'active'
        and not exists (select 1 from conversations where channel = ? and external_id = ? and status = 'active')`,
      key, pending.id, chatId + "#" + root, channel, key);
    if (bound.changes) await updateThread(app, pending.id, { settings: { lastTopicId: topic } });
  });
}

/** The conversation of this topic was set to keep to itself (`isolatedTopic`, commands.ts). */
export async function topicIsolated(app: App, chatId: string, topicId?: string | null) {
  if (!topicId) return false;
  return !!await one(app.db, "select 1 from conversations where (channel = 'lark' or channel like 'lark:%') and external_id = ? and status = 'active' and json_extract(settings, '$.isolatedTopic') = 1 limit 1", `${chatId}#${topicId}`);
}

/** A topic that reads only its own lines: one opened by /topic, or any topic of a chat set to /context 话题独立. */
export async function topicKeepsToItself(app: App, chatId: string, topicId?: string | null, channel = "lark") {
  if (!topicId) return false;
  return await topicIsolated(app, chatId, topicId) || chatContextOf(await chatSettings(app, channel, chatId)) === "isolated";
}

/**
 * What was said before a message, as context: the chat's last lines, with the topic's own lines kept
 * even when the chat moved on. Only a topic set to keep to itself sees nothing but its own lines.
 */
export function contextLines(lines: string[], topicId: string | null | undefined, isolated: boolean, size = 15) {
  if (!topicId) return lines.slice(-size);
  const inTopic = (l: string) => l.includes(`话题 ${topicId}]`);
  if (isolated) return lines.filter(inTopic).slice(-size);
  const pick = new Set<number>();
  lines.forEach((_, i) => { if (i >= lines.length - size) pick.add(i); });
  const topic = lines.map((l, i) => (inTopic(l) ? i : -1)).filter((i) => i >= 0);
  // The topic's first message (what it is about) and its latest few.
  for (const i of [...topic.slice(0, 2), ...topic.slice(-10)]) pick.add(i);
  return [...pick].sort((a, b) => a - b).map((i) => lines[i]);
}

/** Recent lines of the chat (whoever captured it), with the topic's own when there is one. */
export async function chatContext(app: App, chatId: string, topicId?: string, channel = "lark") {
  const s = await findSourceByUri(app, await chatSpace(app, "lark", chatId), `lark:${chatId}`);
  if (!s) return "";
  const lines = (await sourceText(app, s.id)).split("\n").filter(Boolean);
  return contextLines(lines, topicId, await topicKeepsToItself(app, chatId, topicId, channel)).join("\n");
}

const mainMember = new Map<string, { at: number; yes: boolean }>();
/**
 * Whether this bot keeps the chat's records (capture, rules, watched chats): the main bot always;
 * another bot only where the main bot is not a member (a bot can read only chats it is in).
 */
export async function keepsRecords(bot: BotRef, chatId: string): Promise<boolean> {
  if (bot === "main" || !larkBotInfo("main")) return true;
  const c = mainMember.get(chatId);
  if (c && Date.now() - c.at < 60 * 60_000) return !c.yes;
  let yes = false;
  try {
    const r = await larkClientFor("main").im.chat.get({ path: { chat_id: chatId } });
    yes = !r?.code && !!r?.data;
  } catch {}
  mainMember.set(chatId, { at: Date.now(), yes });
  return !yes;
}
export function setMainMemberForTests(chatId: string, yes: boolean) {
  mainMember.set(chatId, { at: Date.now(), yes });
}

/** Connect every enabled bot in lark.bots (the main bot is started on its own). */
export async function startLarkBots(app: App) {
  const { startLarkBot } = await import("./lark-bot.ts");
  for (const bot of larkConfig(app).bots.filter((b) => b.enabled))
    await startLarkBot(app, bot.id).catch((e) => console.warn(`[omem] 飞书机器人 ${bot.id} 启动失败：`, (e as Error).message));
}
