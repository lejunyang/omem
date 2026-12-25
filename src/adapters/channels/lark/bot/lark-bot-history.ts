import { seqFilter, seqMap } from "../../../../core/seq.ts";
import { recallLarkMaterial } from "../messages/recall-material.ts";
import { larkConfig } from "../module/config.ts";
import type { App } from "../../../../core/app.ts";
import { all, one } from "../../../../core/db.ts";
import { HttpError } from "../../../../core/util.ts";
import { formatLine, groupForm, persistChatMessages, type LarkMessage } from "../messages/lark-messages.ts";
import { chatCapture, knownChat } from "../personal/chats.ts";
import { hear } from "../personal/screen.ts";
import { MaterialHeld } from "../../../../kernel/identity/capture/screen.ts";
import { personalSpaceOwner } from "../../../../kernel/identity/space-jobs.ts";
import { larkPrivateChat } from "../messages/lark-send.ts";
import { chatSpace } from "../lark-personal.ts";

/**
 * Earlier messages of a chat, read by the bot itself (im.message.list): what was said before the bot
 * was asked — before it joined, or while the owner's capture was not in the chat. A bot reads the
 * chats it is a member of; whether history from before it joined is visible is the chat's own
 * setting (“新成员可查看历史消息”). What it reads goes into the chat's source like any capture, so the
 * lines can be cited (`src:…#L…`) and are found by search afterwards. A line of null: read, and not kept.
 */
export type HistoryPage = { sourceId: string | null; lines: { line: number | null; text: string; /** Set when the line is in a source put aside as history, not `sourceId`. */ in?: string }[]; cursor: string | null; note?: string };

export type ApiMessage = {
  message_id?: string; msg_type?: string; create_time?: string; deleted?: boolean; thread_id?: string; parent_id?: string; root_id?: string; chat_id?: string;
  sender?: { id?: string; id_type?: string; sender_type?: string };
  body?: { content?: string };
  mentions?: { key?: string; id?: string; id_type?: string; name?: string }[];
};

/** The space the chat's record lives in: where it already is, else where its messages go. */
export async function chatRecordSpace(app: App, chatId: string) {
  return (await one<{ space_id: string }>(app.db, "select space_id from sources where uri = ? and deleted_at is null order by captured_at limit 1", `lark:${chatId}`))?.space_id ?? await chatSpace(app, "lark", chatId);
}

export async function toMessage(app: App, chatId: string, m: ApiMessage): Promise<LarkMessage | null> {
  if (!m.message_id) return null;
  if (m.deleted) { if (!m.chat_id || m.chat_id === chatId) await recallLarkMaterial(app, chatId, m.message_id); return null; }
  const senderId = m.sender?.id ?? "";
  const app_ = m.sender?.sender_type === "app" || m.sender?.id_type === "app_id";
  const name = app_ ? undefined : (await one<{ name: string }>(app.db, "select name from lark_people where bot_open_id = ? and name != ''", senderId))?.name;
  let content: unknown = m.body?.content ?? "";
  // `@_user_1` placeholders read as the names they stand for, as in what the bot captures live.
  if (typeof content === "string" && m.mentions?.length)
    for (const x of m.mentions) if (x.key && x.name) content = (content as string).split(x.key).join(`@${x.name}`);
  return {
    message_id: m.message_id, chat_id: chatId, msg_type: m.msg_type ?? "text", content, create_time: m.create_time ?? String(Date.now()),
    thread_id: m.thread_id || undefined, parent_id: m.parent_id || undefined, root_id: m.root_id || undefined,
    sender: { id: senderId, name, sender_type: app_ ? "app" : "user" },
    mentions: (m.mentions ?? []).map((x) => ({ id: x.id, name: x.name })),
  };
}

/**
 * One page (newest first from `cursor`, shown oldest first) of the chat, or of one topic in it.
 * `client` is the bot's (lark-send.ts larkClient / larkClientFor).
 */
export async function readChatHistory(app: App, client: any, opts: { chatId: string; topicId?: string | null; cursor?: string | null; limit?: number; chatName?: string }): Promise<HistoryPage> {
  if (!client?.im?.message?.list) throw new HttpError(400, "机器人没有连上，读不了群消息");
  const limit = Math.max(1, Math.min(opts.limit ?? 30, 50));
  let r: any;
  try {
    r = await client.im.message.list({
      params: {
        container_id_type: opts.topicId ? "thread" : "chat", container_id: opts.topicId ?? opts.chatId,
        sort_type: "ByCreateTimeDesc", page_size: limit, ...(opts.cursor ? { page_token: opts.cursor } : {}),
      },
    });
  } catch (e) {
    // The SDK throws on an HTTP error; Feishu's own code and message are in the response body.
    const body = (e as { response?: { data?: { code?: number; msg?: string } } }).response?.data;
    if (!body?.code) throw new HttpError(502, `读取群消息失败：${(e as Error).message}`);
    r = body;
  }
  if (r?.code) {
    const msg = `${r.code} ${r.msg ?? ""}`.trim();
    throw new HttpError(400, /230002|not in chat|out of the chat/i.test(msg)
      ? `机器人不在这个群里，读不了这个群的消息（${msg}）。要读先把机器人拉进群；本人的运行也可以用 lark_read 以本人身份读（im +chat-messages-list）`
      : /230027|permission/i.test(msg)
        ? `机器人读不了这个群的消息（${msg}）：机器人要在群里，并有读取群消息的权限（im:message.group_msg）`
        : `读取群消息失败：${msg}`);
  }
  const items = ((r?.data?.items ?? []) as ApiMessage[]).filter((m) => !m.chat_id || m.chat_id === opts.chatId || opts.topicId);
  const messages = (await seqMap(items, (m) => toMessage(app, opts.chatId, m))).filter((m): m is LarkMessage => !!m).reverse();
  const cursor = r?.data?.has_more && r?.data?.page_token ? String(r.data.page_token) : null;
  if (!messages.length) return { sourceId: null, lines: [], cursor, note: items.length ? undefined : "没有读到更早的消息：可能是群设置不让新成员看进群前的历史" };
  const spaceId = await chatRecordSpace(app, opts.chatId);
  const name = (await one<{ title: string }>(app.db, "select title from sources where uri = ? and deleted_at is null order by captured_at limit 1", `lark:${opts.chatId}`))?.title ?? opts.chatName ?? opts.chatId;
  const alone = await larkPrivateChat(app, opts.chatId), holder = alone ? null : await personalSpaceOwner(app, spaceId), owner = larkConfig(app).ownerOpenId || undefined;
  // In someone's personal space, what they said not to keep of this group is read for whoever asks, not stored.
  const capture = holder ? await (await chatCapture(app, holder))(await knownChat(app, opts.chatId, name)) : null;
  const keeps = async (m: LarkMessage) => !capture || await capture.keeps(m);
  // Read for whoever asks as it is; what is stored went past the plugins, or nothing of this page is while one does not answer.
  const heard = await hear(app, { userId: holder, chatId: opts.chatId, name, does: capture, space: () => spaceId, messages: await seqFilter(messages, async (m) => !capture || await capture.may(m)) }).catch((e) => { if (e instanceof MaterialHeld) return null; throw e; });
  const does = capture && { ...capture, ...(heard?.scope ? capture.lean(heard.scope) : {}) };
  const saved: { id?: string; written?: string[] } = heard ? await persistChatMessages(app, { chatId: opts.chatId, spaceId, name, chat: alone ? { mode: "p2p", kind: "bot" } : await groupForm(app, opts.chatId), messages: heard.messages, owner, scope: does?.said, scopeBy: does?.scopeBy, keeps, ...heard.store }) : {};
  await does?.stored(saved.id);
  const ids = messages.map((m) => m.message_id);
  // A busy chat's older messages may sit in a source put aside as history (lark-chat-roll.ts): each line
  // is read where it is, and says which source it is in when that is not the live one.
  const written = new Set([saved.id, ...(saved.written ?? [])].filter(Boolean));
  const rows = await seqFilter(await all<{ message_id: string; line: number; source_id: string }>(app.db, `select message_id, line, source_id from lark_message_lines where message_id in (${ids.map(() => "?").join(",")})`, ...ids), async (x) => written.has(x.source_id) || x.source_id === saved.id || await one(app.db, "select 1 from sources where id = ? and uri >= ? and uri < ?", x.source_id, `lark:${opts.chatId}@`, `lark:${opts.chatId}@\uffff`));
  const at = new Map(rows.map((x) => [x.message_id, x]));
  const texts = new Map<string, string[]>();
  const textOf = async (id: string) => texts.get(id) ?? texts.set(id, ((await one<{ text: string }>(app.db, "select text from sources where id = ?", id))?.text ?? "").split("\n")).get(id)!;
  return { sourceId: saved.id ?? null, lines: (await seqMap(messages, async (m) => {
    if (!await keeps(m)) return { line: null, text: formatLine(m, { owner }) };
    const r = at.get(m.message_id);
    // Not stored, for a plugin's sake: shown to whoever asked, as what its person leaves out is.
    if (!r && !heard?.messages.some((x) => x.message_id === m.message_id)) return { line: null, text: formatLine(m, { owner }) };
    return r ? { line: r.line, text: (await textOf(r.source_id))[r.line - 1] ?? "", ...(r.source_id !== saved.id ? { in: r.source_id } : {}) } : { line: null, text: "" };
  })).filter((x) => x.text), cursor };
}
