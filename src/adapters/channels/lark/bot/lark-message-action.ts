import { larkConfig } from "../module/config.ts";
import { createHash, randomBytes } from "node:crypto";
import type { App } from "../../../../core/app.ts";
import { one } from "../../../../core/db.ts";
import { OWNER, userName } from "../../../../core/users.ts";
import { larkOpenIdOf } from "../identity/open-id.ts";
import { HttpError, truncate } from "../../../../core/util.ts";
import type { Attachment } from "../../../../kernel/agent/run/attachments.ts";

/**
 * Feishu's message action (消息快捷操作, docs/v2/adapters/lark-message-action.md): someone picks messages in a
 * chat, chooses omem, and the web app's page (`/lark/`) gets them from the JSSDK
 * (`getBlockActionSourceDetail`, which needs a signed `h5sdk.config`). The page hands them over here
 * with a line of what to do; the turn runs in their private chat with the bot, in a new group the bot
 * makes, or in the group the messages came from (replying to the last of them), and posts its answer there. The messages are material, the line typed is the instruction.
 */

// ---- JSAPI signature -------------------------------------------------------------------------

/** Feishu limits how often a ticket may be fetched: one per app, until shortly before it expires. */
let ticket: { appId: string; value: string; until: number } | null = null;
export function forgetJsapiTicketForTests() {
  ticket = null;
}

async function jsapiTicket(app: App): Promise<string> {
  const appId = larkConfig(app).appId!;
  if (ticket && ticket.appId === appId && ticket.until > Date.now()) return ticket.value;
  const { larkClientFor } = await import("../messages/lark-send.ts");
  const r = (await larkClientFor("main").request({ method: "POST", url: "/open-apis/jssdk/ticket/get", data: {} })) as { code?: number; msg?: string; data?: { ticket?: string; expire_in?: number } };
  if (r?.code || !r?.data?.ticket) throw new HttpError(502, `取不到飞书 JSAPI 票据（${r?.code ?? ""} ${r?.msg ?? ""}）`.replace("（ ）", ""));
  // Renewed five minutes early, so a page never signs with one about to lapse.
  ticket = { appId, value: r.data.ticket, until: Date.now() + Math.max(60, (r.data.expire_in ?? 7200) - 300) * 1000 };
  return ticket.value;
}

/**
 * What `h5sdk.config` needs to unlock JSAPIs on `url` (the page address without `#…`, with its query).
 * Only for this omem's own pages: a signature is the app's permission, not to be lent to another site.
 */
export async function jsapiSignature(app: App, url: string) {
  const cfg = larkConfig(app);
  if (!cfg.webApp || !cfg.appId) throw new HttpError(400, "omem 没有打开飞书网页应用（设置 → 渠道 → 飞书机器人）");
  let page: URL;
  try {
    page = new URL(url);
  } catch {
    throw new HttpError(400, "页面地址不对");
  }
  const own = app.config.webUrl ? new URL(app.config.webUrl).origin : null;
  if (!own || page.origin !== own) throw new HttpError(400, `只给 omem 自己的页面签名（${own ?? "设备页还没填网页地址"}）`);
  const signed = url.split("#")[0];
  const nonceStr = randomBytes(12).toString("hex");
  const timestamp = Date.now();
  const value = await jsapiTicket(app);
  const signature = createHash("sha1").update(`jsapi_ticket=${value}&noncestr=${nonceStr}&timestamp=${timestamp}&url=${signed}`).digest("hex");
  return { appId: cfg.appId, timestamp, nonceStr, signature };
}

// ---- the messages handed over ----------------------------------------------------------------

/** One message as `getBlockActionSourceDetail` gives it. */
export type ActionMessage = {
  messageType: string;
  sender?: { name?: string; open_id?: string };
  createTime?: number;
  support?: boolean;
  content?: string;
  status?: boolean;
  openChatId?: string;
  openMessageId?: string;
};

export type MessageActionInput = {
  messages: ActionMessage[];
  instruction: string;
  /** `here`: the group the messages are in, the answer quoting the last of them. */
  deliver: "dm" | "group" | "here";
  groupName?: string;
  /** Also bring the senders into the new group (ticking it on the page is the person's OK; the bot adds them). */
  inviteSenders?: boolean;
};

/** Only Feishu's own download endpoints, fetched with the main app's credentials (the same app the page belongs to). */
const RESOURCE_HOSTS = new Set(["open.feishu.cn", "open.larksuite.com", "open.larkoffice.com"]);
const RESOURCE_PATH = /^\/open-apis\/im\/v1\/(images|files|messages)\//;

function resourcePath(url: unknown): string | null {
  if (typeof url !== "string" || !url) return null;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && RESOURCE_HOSTS.has(u.hostname) && RESOURCE_PATH.test(u.pathname) ? u.pathname + u.search : null;
  } catch {
    return null;
  }
}

/** The key at the end of a resource address (`img_…`, `file_…`), for the fallbacks that read by message and key. */
const keyOf = (path: string) => /\/((?:img|file)_[\w-]+)(?:[?/]|$)/.exec(path)?.[1] ?? null;

async function download(app: App, path: string, messageId: string | undefined, name: string, userId: string): Promise<Omit<Attachment, "label"> | string> {
  const { saveAttachment, MAX_ATTACHMENT_BYTES } = await import("../../../../kernel/agent/run/attachments.ts");
  try {
    const { larkClientFor } = await import("../messages/lark-send.ts");
    const res = (await larkClientFor("main").request({ method: "GET", url: path, responseType: "arraybuffer", timeout: 60_000 })) as unknown;
    const buf = Buffer.isBuffer(res) ? res : res instanceof ArrayBuffer ? Buffer.from(res) : ArrayBuffer.isView(res) ? Buffer.from(res.buffer, res.byteOffset, res.byteLength) : null;
    // A JSON body is Feishu saying no (an error code), not the file.
    if (buf && buf.length && !(buf[0] === 0x7b && /"code"\s*:\s*[1-9]/.test(buf.subarray(0, 200).toString()))) {
      if (buf.length > MAX_ATTACHMENT_BYTES) return `超过 ${MAX_ATTACHMENT_BYTES / 1024 / 1024}MB，没有取`;
      return saveAttachment(app, buf, name, "", userId);
    }
  } catch {}
  // The message's own resource, as the person or the bot can read it (lark-messages.ts).
  const key = keyOf(path);
  if (key && messageId) {
    try {
      const { messageResourceFile } = await import("../messages/lark-messages.ts");
      const { storedPath } = await import("../../../../kernel/db/stored-files.ts");
      const { readFileSync } = await import("node:fs");
      const file = await messageResourceFile(app, messageId, key);
      const at = file && storedPath(app, file);
      if (at) return saveAttachment(app, readFileSync(at), name, "", userId);
    } catch {}
  }
  return "飞书没让取";
}

const stamp = (app: App, sec: number | undefined) => {
  if (!sec) return "";
  return new Date(sec * 1000).toLocaleString("zh-CN", { timeZone: app.config.timezone || undefined, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
};

/**
 * The picked messages as lines the agent reads (sender, time, text), with their images and files kept
 * as attachments of the turn (`[图片N]` / `[文件N]` in the line says which).
 */
export async function describeMessages(app: App, messages: ActionMessage[], userId: string) {
  const { messageText } = await import("./lark-bot.ts");
  const attachments: Attachment[] = [];
  const problems: string[] = [];
  const lines: string[] = [];
  let images = 0;
  let files = 0;
  for (const m of messages) {
    const who = m.sender?.name?.trim() || "某人";
    const head = `- ${who}${m.createTime ? `（${stamp(app, m.createTime)}）` : ""}`;
    if (m.status === false) {
      lines.push(`${head}：（这条已撤回或失效）`);
      continue;
    }
    if (m.support === false || m.messageType === "unsupport") {
      lines.push(`${head}：（飞书没给这条的内容：这类消息不支持快捷操作${m.openMessageId ? `，消息 id ${m.openMessageId}` : ""}）`);
      continue;
    }
    let c: Record<string, unknown> = {};
    try {
      c = JSON.parse(m.content || "{}");
    } catch {}
    const take = async (url: unknown, kind: "image" | "file", name: string) => {
      const path = resourcePath(url);
      const label = kind === "image" ? `图片${++images}` : `文件${++files}`;
      if (!path) {
        problems.push(`${label}：没有可下载的地址`);
        return `[${label}：取不到]`;
      }
      const got = await download(app, path, m.openMessageId, name, userId);
      if (typeof got === "string") {
        problems.push(`${label}：${got}`);
        return `[${label}：${got}]`;
      }
      attachments.push({ ...got, kind, label });
      return `[${label}]`;
    };
    let text: string;
    if (m.messageType === "image") text = await take(c.url, "image", "image.png");
    else if (m.messageType === "file") text = `[文件] ${await take(c.file_url, "file", typeof c.file_name === "string" ? c.file_name : "file")}`;
    else if (m.messageType === "media") text = `[视频${c.duration ? ` ${Math.round(Number(c.duration) / 1000)} 秒` : ""}] ${await take(c.file_url, "file", "video.mp4")}`;
    else if (m.messageType === "post") {
      // Rich text from this API: `content` is rows of `attrs` ({tag,text} / {tag:"img",url}).
      const rows = Array.isArray(c.content) ? (c.content as { attrs?: { tag?: string; text?: string; url?: string; href?: string }[] }[]) : [];
      const parts: string[] = [];
      for (const row of rows) {
        const bits: string[] = [];
        for (const a of row.attrs ?? []) bits.push(a.tag === "img" ? await take(a.url, "image", "image.png") : (a.text ?? a.href ?? ""));
        parts.push(bits.join(""));
      }
      text = rows.length ? [c.title, ...parts].filter(Boolean).join("\n") : messageText(m.content, "post");
    } else text = messageText(m.content, m.messageType);
    lines.push(`${head}：${text.replace(/\n/g, " ⏎ ")}`);
  }
  return { lines, attachments, problems };
}

/** Where the picked messages were: each chat by name when omem knows it, with the message ids and the time span. */
function whereFrom(app: App, messages: ActionMessage[]) {
  const chats = [...new Set(messages.map((m) => m.openChatId).filter((x): x is string => !!x))];
  const named = chats.map((id) => {
    const name = one<{ name: string }>(app.db, "select name from lark_cursors where chat_id = ? and name != ''", id)?.name;
    return name ? `「${name}」（chat_id=${id}）` : `chat_id=${id}`;
  });
  const times = messages.map((m) => m.createTime ?? 0).filter(Boolean);
  const ids = messages.map((m) => m.openMessageId).filter(Boolean);
  return { chats, named, span: times.length ? `${stamp(app, Math.min(...times))} 至 ${stamp(app, Math.max(...times))}` : "", ids };
}

/** The open_id the main bot knows this user by (the page signed them in through that app). */
export function openIdOf(app: App, userId: string) {
  return userId === OWNER ? larkConfig(app).ownerOpenId : larkOpenIdOf(app, userId);
}

export type MessageActionResult = { conversationId: string; runId: string | null; chatId: string; chatName: string | null; link: string; attachments: number; problems: string[] };

/** What the page needs to offer “当前群聊”: whether the messages are in a group, and whether the bot can answer there. */
export type ChatSource = {
  /** `group` / `topic`; `p2p` for a private chat; null when omem cannot tell (a member's chat the bot is not in). */
  kind: "group" | "topic" | "p2p" | null;
  name: string | null;
  botIn: boolean;
  /** Whether “当前群聊” can be chosen: a group the bot is in, or one the owner can bring it into. */
  canHere: boolean;
  why: string | null;
  /** The main bot's own open_id, so the page leaves it out of the senders to invite. */
  botOpenId: string | null;
  /** A member who has not connected Feishu or not granted “拉人进群” yet: the page that asks for just that. */
  authorize?: string | null;
};

async function botInChat(chatId: string): Promise<{ in: boolean; name: string | null; mode: string | null }> {
  const { larkClientFor } = await import("../messages/lark-send.ts");
  const client = larkClientFor("main");
  try {
    const m = (await client.request({ method: "GET", url: `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members/is_in_chat` })) as { code?: number; data?: { is_in_chat?: boolean } };
    if (m?.code || m?.data?.is_in_chat !== true) return { in: false, name: null, mode: null };
  } catch {
    return { in: false, name: null, mode: null };
  }
  try {
    const r = (await client.im.chat.get({ path: { chat_id: chatId } })) as { code?: number; data?: { name?: string; chat_mode?: string } };
    return { in: true, name: r?.data?.name || null, mode: r?.data?.chat_mode || null };
  } catch {
    return { in: true, name: null, mode: null };
  }
}

const modeOf = (m: string | null | undefined): ChatSource["kind"] => (m === "group" || m === "topic" || m === "p2p" ? m : null);

export async function chatSource(app: App, userId: string, chatId: string): Promise<ChatSource> {
  if (!/^oc_[\w-]+$/.test(chatId)) throw new HttpError(400, "不是飞书会话的 id");
  const { larkBotInfo } = await import("../messages/lark-send.ts");
  const botOpenId = larkBotInfo("main")?.openId ?? null;
  const owner = userId === OWNER;
  const bot = await botInChat(chatId);
  // What omem captured is the owner's view: a member is told only what their own access shows.
  const known = owner ? one<{ name: string; chat_mode: string }>(app.db, "select name, chat_mode from lark_cursors where chat_id = ?", chatId) : undefined;
  let kind = modeOf(bot.mode) ?? modeOf(known?.chat_mode);
  let name = bot.name ?? (known?.name || null);
  // Not in the bot's view: the person who opened the action is in that chat (the owner may not be),
  // so their own Feishu login says what it is and that they are in it (read only).
  const own = bot.in ? null : await personView(app, userId, chatId);
  kind ||= own?.kind ?? null;
  name ||= own?.name ?? null;
  const group = kind === "group" || kind === "topic";
  // A member names the chat themself (the page passes on what Feishu gave it): the bot answers there
  // only if they are in it, and they learn nothing about a chat they are not in.
  if (!owner) {
    const member = bot.in ? group && (await memberIn(chatId, openIdOf(app, userId))) : own?.in === true;
    if (!member) return {
      kind: null, name: null, botIn: false, canHere: false, why: bot.in || own?.in === false ? "你不在这个群里" : (own?.problem ?? "用你的飞书连接查不到这个会话"), botOpenId,
      ...(own?.problem && { authorize: await inviteLink(app) }),
    };
  }
  const why =
    kind === "p2p" ? "这几条在单聊里"
    : !group ? "认不出这是不是群"
    : bot.in ? null
    : own?.in === false ? "你不在这个群里，没法把机器人拉进来"
    : !(await mayInvite(app, userId)) ? "要用你的飞书身份把机器人拉进这个群：先授权“拉人进群”，再从消息上打开一次"
    : null;
  const authorize = why?.includes("拉人进群") ? await inviteLink(app) : null;
  // The bot not there yet: whoever submits brings it in with their own identity (owner or member alike).
  return { kind, name, botIn: bot.in, canHere: group && (bot.in || (own?.in !== false && !why)), why, botOpenId, ...(authorize && { authorize }) };
}

/** The login page asking for “拉人进群” on omem's own app (it also connects someone not connected yet). */
async function inviteLink(app: App) {
  return (await import("../../../../kernel/identity/connections/connect-wait.ts")).connectLink(app, ["chat-invite"]);
}

/** Whether this person's own Feishu identity may add members (the owner's lark-cli login always may). */
async function mayInvite(app: App, userId: string) {
  if (userId === OWNER) return true;
  const { findConnection } = await import("../../../../kernel/identity/vault.ts");
  const { usableFeatures } = await import("../../../../kernel/identity/connections/connections.ts");
  const c = findConnection(app, userId, "lark");
  return !!c && usableFeatures(app, c).includes("chat-invite");
}

/**
 * The chat as the person sees it with their own Feishu login: the owner's lark-cli login, a member's
 * own connection (asLarkUser), never the owner's for a member. `in` is null when the check failed.
 */
async function personView(app: App, userId: string, chatId: string): Promise<{ kind: ChatSource["kind"]; name: string | null; in: boolean | null; problem?: string }> {
  const { larkCli } = await import("../lark-cli.ts");
  const { asLarkUser } = await import("../auth/lark-user.ts");
  return asLarkUser(app, userId, async () => {
    let kind: ChatSource["kind"] = null;
    let name: string | null = null;
    try {
      const v = await larkCli(["im", "chats", "get", "--chat-id", chatId, "--as", "user", "--format", "json"], 60_000);
      const d = (v?.data ?? v) as { chat_mode?: string; name?: string };
      kind = modeOf(d?.chat_mode);
      name = d?.name || null;
    } catch (e) {
      const msg = (e as Error).message;
      // No connection of their own: say so, instead of “not in the group”.
      if (userId !== OWNER && /授权|连接|authoriz|token/i.test(msg)) return { kind: null, name: null, in: null, problem: "你还没在 omem 里连上自己的飞书，查不到这个群：在账号页授权飞书后再试" };
    }
    let isIn: boolean | null = null;
    try {
      const m = await larkCli(["api", "GET", `/open-apis/im/v1/chats/${chatId}/members/is_in_chat`, "--as", "user"], 60_000);
      const v = (m?.data ?? m)?.is_in_chat;
      isIn = typeof v === "boolean" ? v : null;
    } catch {}
    return { kind, name, in: isIn };
  });
}

/** Whether this open_id (the main app's) is a member of a chat the bot is in. */
async function memberIn(chatId: string, openId: string | null | undefined): Promise<boolean> {
  if (!openId) return false;
  const { larkClientFor } = await import("../messages/lark-send.ts");
  const client = larkClientFor("main");
  let page: string | undefined;
  try {
    for (let i = 0; i < 20; i++) {
      const m = (await client.im.chatMembers.get({ path: { chat_id: chatId }, params: { member_id_type: "open_id", page_size: 100, ...(page && { page_token: page }) } } as never)) as { code?: number; data?: { items?: { member_id?: string }[]; has_more?: boolean; page_token?: string } };
      if (m?.code) return false;
      if ((m?.data?.items ?? []).some((x) => x.member_id === openId)) return true;
      page = m?.data?.has_more ? m.data.page_token : undefined;
      if (!page) return false;
    }
  } catch {}
  return false;
}

/** The chat a message is in, as the bot reads it; null when it cannot read it. */
async function chatOfMessage(messageId: string): Promise<string | null> {
  try {
    const { larkClientFor } = await import("../messages/lark-send.ts");
    const r = (await larkClientFor("main").im.message.get({ path: { message_id: messageId } })) as { code?: number; data?: { items?: { chat_id?: string }[] } };
    return r?.code ? null : (r?.data?.items?.[0]?.chat_id ?? null);
  } catch {
    return null;
  }
}

export async function handleMessageAction(app: App, userId: string, input: MessageActionInput): Promise<MessageActionResult> {
  const cfg = larkConfig(app);
  if (!cfg.enabled || !cfg.appId) throw new HttpError(400, "没有配置 omem 的飞书机器人");
  const instruction = input.instruction.trim();
  if (!instruction) throw new HttpError(400, "写一句要做什么");
  if (!input.messages.length) throw new HttpError(400, "没有收到消息");
  const me = openIdOf(app, userId);
  const { sendLark, buildCard } = await import("../messages/lark-send.ts");
  const { lines, attachments, problems } = await describeMessages(app, input.messages, userId);
  const from = whereFrom(app, input.messages);

  // Where the work happens: the person's private chat with the bot, or a group the bot makes for it.
  let chatId: string;
  let chatName: string | null = null;
  if (input.deliver === "here") return await answerInPlace(app, userId, { instruction, messages: input.messages, lines, attachments, problems, from });
  const isGroup = input.deliver === "group";
  if (isGroup) {
    const inv = await import("../identity/lark-invite.ts");
    const name = truncate(input.groupName?.trim() || `跟进：${instruction.replace(/\s+/g, " ")}`, 60);
    const resolved = await inv.resolveNewChat(app, { name, description: "从飞书消息快捷操作建的群", people: [] }, userId, "main", "main");
    if (input.inviteSenders) {
      // The bot's own messages are among the picked ones often enough: it is already in the group.
      const { larkBotInfo } = await import("../messages/lark-send.ts");
      const seen = new Set<string>([me ?? "", larkBotInfo("main")?.openId ?? ""]);
      for (const m of input.messages) {
        const id = m.sender?.open_id;
        if (m.status === false || !id || seen.has(id) || !id.startsWith("ou_")) continue;
        seen.add(id);
        const uid = one<{ user_id: string | null }>(app.db, "select user_id from lark_people where bot_open_id = ? and user_id is not null", id)?.user_id;
        resolved.people.push({ openId: id, name: m.sender?.name || id, email: null, ids: { openId: id, ...(uid ? { userId: uid } : {}) } });
      }
    }
    const uuid = createHash("sha256").update(`message-action:${userId}:${name}:${from.ids.join(",")}`).digest("hex").slice(0, 32);
    const made = await inv.createChatAsBot(app, resolved, { bot: "main", uuid, requestedBy: userId, approved: true });
    chatId = made.chatId;
    chatName = made.name;
    if (made.failed.length) problems.push(`没拉进群：${made.failed.join("、")}`);
  } else {
    const ownerChat = userId === OWNER ? one<{ value: string }>(app.db, "select value from kv where key = 'lark_owner_chat'")?.value : undefined;
    if (!ownerChat && !me) throw new HttpError(400, `${userId === OWNER ? "你" : userName(app, userId)}还没和 omem 的机器人私聊过，机器人找不到你：先给机器人发一条消息`);
    chatId = ownerChat ?? "";
    if (!ownerChat) {
      // A message to the person by open_id lands in their private chat with the bot, and says which chat that is.
      const probe = await sendLark({ userId: me!, bot: "main", purpose: "card" }, { card: openingCard(instruction, lines.length, from, buildCard) });
      if (!probe.chatId) throw new HttpError(502, "消息发出去了，但飞书没说是哪个会话");
      chatId = probe.chatId;
      return await handOver(app, userId, { chatId, chatName, isGroup, opening: probe.messageId, instruction, lines, attachments, problems, from });
    }
  }
  const opening = await sendLark({ chatId, bot: "main", purpose: "card" }, { card: openingCard(instruction, lines.length, from, buildCard) });
  return await handOver(app, userId, { chatId, chatName, isGroup, opening: opening.messageId, instruction, lines, attachments, problems, from });
}

export async function ensureBotHere(app: App, userId: string, chatId: string, src: ChatSource, via: "message-action" | "chat-action") {
  if (!src.canHere) throw new HttpError(src.kind === "p2p" ? 400 : 403, `选不了“当前群聊”：${src.why ?? "认不出这个会话"}`);
  if (!src.botIn) {
    const { inviteOwnBot } = await import("../identity/lark-invite.ts");
    const { audit } = await import("../../../../kernel/identity/permissions.ts");
    const { asLarkUser } = await import("../auth/lark-user.ts");
    try {
      await asLarkUser(app, userId, () => inviteOwnBot(app, chatId, { requireJoined: via === "chat-action" }));
      audit(app, userId, "lark.invite-own-bot", chatId, { via, name: src.name });
    } catch (e) {
      audit(app, userId, "lark.invite-own-bot", chatId, { via, name: src.name, error: (e as Error).message });
      throw new HttpError(502, `没能用你的飞书身份把机器人拉进「${src.name ?? chatId}」：${(e as Error).message}`);
    }
  }
}

/**
 * “当前群聊”: the answer goes into the group the messages are in, as a reply to the last of them. The
 * bot not being there yet, the submit brings it in with the submitter's own Feishu identity (the owner's
 * login, or the member's own connection; omem's own bot only, audited): choosing “当前群聊” on the page
 * is their OK. No opening card: the people there see only
 * the answer; the instruction itself stays between the person and omem.
 */
async function answerInPlace(app: App, userId: string, h: { instruction: string; messages: ActionMessage[]; lines: string[]; attachments: Attachment[]; problems: string[]; from: ReturnType<typeof whereFrom> }): Promise<MessageActionResult> {
  if (h.from.chats.length !== 1) throw new HttpError(400, h.from.chats.length ? "这几条不在同一个会话里，选不了“当前群聊”" : "飞书没说这几条在哪个会话（客户端版本低于 3.40），选不了“当前群聊”");
  const chatId = h.from.chats[0];
  // The newest of the picked messages that still exists is the one the answer quotes.
  const target = [...h.messages].filter((m) => m.openMessageId && m.status !== false).sort((a, b) => (a.createTime ?? 0) - (b.createTime ?? 0)).pop();
  if (!target?.openMessageId) throw new HttpError(400, "这几条都已撤回或没有消息 id，没有可以引用回复的");
  const src = await chatSource(app, userId, chatId);
  await ensureBotHere(app, userId, chatId, src, "message-action");
  // A reply lands in the chat of the message it quotes: it must be this group's.
  const at = await chatOfMessage(target.openMessageId);
  if (at && at !== chatId) throw new HttpError(400, "要引用的那条消息不在这个群里");
  const who = target.sender?.name?.trim() || "那条消息的发送人";
  return await handOver(app, userId, {
    chatId,
    chatName: src.name,
    isGroup: true,
    here: { who, joined: !src.botIn },
    opening: target.openMessageId,
    instruction: h.instruction,
    lines: h.lines,
    attachments: h.attachments,
    problems: h.problems,
    from: h.from,
  });
}

function openingCard(instruction: string, count: number, from: ReturnType<typeof whereFrom>, buildCard: (typeof import("../messages/lark-send.ts"))["buildCard"]) {
  return buildCard({
    title: "收到，正在处理",
    blocks: [{ markdown: `**要做的**：${truncate(instruction, 500)}` }, { note: `从消息快捷操作交来 ${count} 条消息${from.named.length ? `，来自 ${from.named.map((x) => x.replace(/（chat_id=[^）]+）/, "")).join("、")}` : ""}` }],
  });
}

async function handOver(app: App, userId: string, h: { chatId: string; chatName: string | null; isGroup: boolean; here?: { who: string; joined: boolean }; opening: string; instruction: string; lines: string[]; attachments: Attachment[]; problems: string[]; from: ReturnType<typeof whereFrom> }): Promise<MessageActionResult> {
  const { receive } = await import("../../../../kernel/agent/session/inbox.ts");
  const { botChannel } = await import("./lark-bots.ts");
  const context = [
    `本人在飞书里选中了这 ${h.lines.length} 条消息，用快捷操作交给你（原文，按时间先后）：`,
    ...h.lines,
    "",
    h.from.named.length
      ? `它们在 ${h.from.named.join("、")}${h.from.span ? `，时间 ${h.from.span}` : ""}；消息 id：${h.from.ids.join("、")}。要看前后文，用 lark_read 按 chat_id 和时间读这个会话（以本人身份只读），不要只凭这几条下结论。`
      : "飞书没说它们在哪个会话（客户端版本低于 3.40），前后文读不到。",
    ...(h.problems.length ? [`没取到的：${h.problems.join("；")}。`] : []),
    h.here
      ? `你的回答会作为对${h.here.who}最后那条消息的回复，发在这个群里（${h.chatName ? `「${h.chatName}」` : "消息所在的群"}${h.here.joined ? "，机器人刚被本人拉进来" : ""}），群里的人都看得到；本人这句要求群里的人看不到。按要求写给群里的人看的内容，不要写成给本人的汇报。`
      : h.isGroup
        ? "这是为这件事新建的群，结果回在这里，之后的跟进也在这里。"
        : "",
  ].filter((x) => x !== "").join("\n");
  // In place, the turn belongs to that group's space, as when it is captured; otherwise to the person's usual one.
  const spaceId = h.here ? (await import("../../../../kernel/identity/capture-space.ts")).captureSpace(app, "lark", h.chatId, userId) : userId === OWNER ? larkConfig(app).defaultSpace || undefined : undefined;
  const r = await receive(app, {
    channel: botChannel("main"),
    chatId: h.chatId,
    isGroup: h.isGroup,
    userId,
    spaceId,
    text: h.instruction,
    context,
    contextLabel: "快捷操作选中的消息",
    externalMessageId: h.opening,
    mergeMs: 0,
    postAnswer: true,
    meta: { messageAction: { count: h.lines.length, chats: h.from.chats, messageIds: h.from.ids }, ...(h.attachments.length ? { attachments: h.attachments } : {}) },
  });
  // The owner took these messages up himself: 有人找你 and the rules step aside for them, as for someone
  // @-ing the bot (mentions.ts takenElsewhere reads `addressed`), and the handling says who took them.
  if (userId === OWNER) {
    const { markAddressed } = await import("../../../../loops/rules/store.ts");
    const { noteHandling } = await import("../../../../kernel/runs/handling.ts");
    for (const id of h.from.ids.filter((x): x is string => !!x)) {
      markAddressed(app, `lark:${id}`);
      noteHandling(app, { event: id, actor: "direct", decision: "taken", by: OWNER, runId: r.runId ?? null, reason: "本人用消息快捷操作交给了助手" });
    }
  }
  if (r.runId && h.here?.joined) {
    const { addRunEvent } = await import("../../../../kernel/agent/runs/events.ts");
    addRunEvent(app, r.runId, "status", { text: "已用你的飞书身份把机器人拉进当前群", chatId: h.chatId, actingAs: userId });
  }
  if (r.runId) void showProgress(app, h.chatId, h.opening, r.runId, userId);
  return {
    conversationId: r.thread.id,
    runId: r.runId,
    chatId: h.chatId,
    chatName: h.chatName,
    link: `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(h.chatId)}`,
    attachments: h.attachments.length,
    problems: h.problems,
  };
}

/** The thinking bubble under the opening card while the turn runs, as for a message sent to the bot. */
async function showProgress(app: App, chatId: string, messageId: string, runId: string, userId: string) {
  try {
    const { startReplyProgress } = await import("../cards/lark-progress.ts");
    const { showThinking } = await import("../cards/lark-agent-cot.ts");
    const { waitForAnswerRun } = await import("../../../../kernel/agent/run/runs.ts");
    const { withBot } = await import("../bot-context.ts");
    await withBot("main", async () => {
      const progress = startReplyProgress(app, { chatId, messageId, inThread: false }, runId, { bubble: showThinking(app, userId === OWNER), fallbackCard: false });
      try {
        await waitForAnswerRun(app, runId);
      } finally {
        await progress.close();
      }
    });
  } catch (e) {
    console.warn(`[omem] 快捷操作的进度显示出错：${(e as Error).message}`);
  }
}
