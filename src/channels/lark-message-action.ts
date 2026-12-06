import { createHash, randomBytes } from "node:crypto";
import type { App } from "../core/app.ts";
import { one } from "../core/db.ts";
import { OWNER, larkOpenIdOf, userName } from "../core/users.ts";
import { HttpError, truncate } from "../core/util.ts";
import type { Attachment } from "../agents/attachments.ts";

/**
 * Feishu's message action (消息快捷操作, docs/v2/lark-message-action.md): someone picks messages in a
 * chat, chooses omem, and the web app's page (`/lark/`) gets them from the JSSDK
 * (`getBlockActionSourceDetail`, which needs a signed `h5sdk.config`). The page hands them over here
 * with a line of what to do; the turn runs in their private chat with the bot, or in a new group the
 * bot makes, and posts its answer there. The messages are material, the line typed is the instruction.
 */

// ---- JSAPI signature -------------------------------------------------------------------------

/** Feishu limits how often a ticket may be fetched: one per app, until shortly before it expires. */
let ticket: { appId: string; value: string; until: number } | null = null;
export function forgetJsapiTicketForTests() {
  ticket = null;
}

async function jsapiTicket(app: App): Promise<string> {
  const appId = app.config.lark.appId!;
  if (ticket && ticket.appId === appId && ticket.until > Date.now()) return ticket.value;
  const { larkClientFor } = await import("./lark-send.ts");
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
  if (!app.config.lark.webApp || !app.config.lark.appId) throw new HttpError(400, "omem 没有打开飞书网页应用（设置 → 渠道 → 飞书机器人）");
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
  return { appId: app.config.lark.appId, timestamp, nonceStr, signature };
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
  deliver: "dm" | "group";
  groupName?: string;
  /** Owner only: also bring the senders into the new group. */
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
  const { saveAttachment, MAX_ATTACHMENT_BYTES } = await import("../agents/attachments.ts");
  try {
    const { larkClientFor } = await import("./lark-send.ts");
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
      const { messageResourceFile } = await import("./lark-messages.ts");
      const { storedPath } = await import("../core/stored-files.ts");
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
function openIdOf(app: App, userId: string) {
  return userId === OWNER ? app.config.lark.ownerOpenId : larkOpenIdOf(app, userId);
}

export type MessageActionResult = { conversationId: string; runId: string | null; chatId: string; chatName: string | null; link: string; attachments: number; problems: string[] };

export async function handleMessageAction(app: App, userId: string, input: MessageActionInput): Promise<MessageActionResult> {
  const cfg = app.config.lark;
  if (!cfg.enabled || !cfg.appId) throw new HttpError(400, "没有配置 omem 的飞书机器人");
  const instruction = input.instruction.trim();
  if (!instruction) throw new HttpError(400, "写一句要做什么");
  if (!input.messages.length) throw new HttpError(400, "没有收到消息");
  if (input.inviteSenders && userId !== OWNER) throw new HttpError(403, "把别人拉进群要本人批准：这里只能建只有你和机器人的群");
  const me = openIdOf(app, userId);
  const { sendLark, buildCard } = await import("./lark-send.ts");
  const { lines, attachments, problems } = await describeMessages(app, input.messages, userId);
  const from = whereFrom(app, input.messages);

  // Where the work happens: the person's private chat with the bot, or a group the bot makes for it.
  let chatId: string;
  let chatName: string | null = null;
  const isGroup = input.deliver === "group";
  if (isGroup) {
    const inv = await import("./lark-invite.ts");
    const name = truncate(input.groupName?.trim() || `跟进：${instruction.replace(/\s+/g, " ")}`, 60);
    const resolved = await inv.resolveNewChat(app, { name, description: "从飞书消息快捷操作建的群", people: [] }, userId, "main");
    if (input.inviteSenders) {
      const seen = new Set<string>([me ?? ""]);
      for (const m of input.messages) {
        const id = m.sender?.open_id;
        if (!id || seen.has(id) || !id.startsWith("ou_")) continue;
        seen.add(id);
        const uid = one<{ user_id: string | null }>(app.db, "select user_id from lark_people where bot_open_id = ? and user_id is not null", id)?.user_id;
        resolved.people.push({ openId: id, name: m.sender?.name || id, email: null, ids: { openId: id, ...(uid ? { userId: uid } : {}) } });
      }
    }
    const uuid = createHash("sha256").update(`message-action:${userId}:${name}:${from.ids.join(",")}`).digest("hex").slice(0, 32);
    const made = await inv.createChatAsBot(app, resolved, { bot: "main", uuid, requestedBy: userId, approved: userId === OWNER });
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

function openingCard(instruction: string, count: number, from: ReturnType<typeof whereFrom>, buildCard: (typeof import("./lark-send.ts"))["buildCard"]) {
  return buildCard({
    title: "收到，正在处理",
    blocks: [{ markdown: `**要做的**：${truncate(instruction, 500)}` }, { note: `从消息快捷操作交来 ${count} 条消息${from.named.length ? `，来自 ${from.named.map((x) => x.replace(/（chat_id=[^）]+）/, "")).join("、")}` : ""}` }],
  });
}

async function handOver(app: App, userId: string, h: { chatId: string; chatName: string | null; isGroup: boolean; opening: string; instruction: string; lines: string[]; attachments: Attachment[]; problems: string[]; from: ReturnType<typeof whereFrom> }): Promise<MessageActionResult> {
  const { receive } = await import("../agents/inbox.ts");
  const { botChannel } = await import("./lark-bots.ts");
  const context = [
    `本人在飞书里选中了这 ${h.lines.length} 条消息，用快捷操作交给你（原文，按时间先后）：`,
    ...h.lines,
    "",
    h.from.named.length
      ? `它们在 ${h.from.named.join("、")}${h.from.span ? `，时间 ${h.from.span}` : ""}；消息 id：${h.from.ids.join("、")}。要看前后文，用 lark_read 按 chat_id 和时间读这个会话（以本人身份只读），不要只凭这几条下结论。`
      : "飞书没说它们在哪个会话（客户端版本低于 3.40），前后文读不到。",
    ...(h.problems.length ? [`没取到的：${h.problems.join("；")}。`] : []),
    h.isGroup ? "这是为这件事新建的群，结果回在这里，之后的跟进也在这里。" : "",
  ].filter((x) => x !== "").join("\n");
  const spaceId = userId === OWNER ? app.config.lark.defaultSpace || undefined : undefined;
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
    const { startReplyProgress } = await import("./lark-progress.ts");
    const { showThinking } = await import("./lark-agent-cot.ts");
    const { waitForAnswerRun } = await import("../agents/runs.ts");
    const { withBot } = await import("../core/bot-context.ts");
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
