import { asSaidTo } from "../messages/covered.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import type { App } from "../../../../core/app.ts";
import { one } from "../../../../core/db.ts";
import { truncate } from "../../../../core/util.ts";
import { chatName } from "../../../../kernel/agent/run/run-scope.ts";
import { chatLink } from "../../../../kernel/channels/citations.ts";
import { sourceVisible } from "../../../../kernel/identity/visibility.ts";
import { readableQuote } from "../identity/open-id.ts";
import { buildCard, cardText, type CardBlock, type Target } from "../messages/lark-send.ts";

type Reply = {
  message_id: string; sender_name: string | null; content: string; position: number | null; thread_id: string | null;
  source_id: string | null; title: string | null;
};

const label = (s: string | null | undefined, max = 64) =>
  cardText(truncate((s ?? "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim(), max));

/** Only the confirmation card gets this context. Delivery keeps the original target and body. */
export async function draftReplyCard(app: App, draft: {
  chat: string | null; target: Target; preview: string; deliveryNote: string;
  member: string | null; situationName?: string; revision?: string;
}) {
  const { chat, target, member } = draft;
  const blocks: CardBlock[] = [];
  if (chat) {
    const row = target.replyTo ? await one<Reply>(app.db,
      `select m.message_id, m.sender_name, m.content, m.position, m.thread_id, m.source_id, s.title
       from lark_messages m left join sources s on s.id = m.source_id and s.deleted_at is null
       where m.message_id = ? and m.chat_id = ?`, target.replyTo, chat) : undefined;
    // A member approving a draft must not see an excerpt from someone else's private capture.
    const reply = row && (!member || (row.source_id && row.title && await sourceVisible(app, member, row.source_id) === true)) ? (await asSaidTo(app, member ?? (await hostAccount(app)).userId, [row]))[0] : undefined;
    const name = member ? reply?.title : await chatName(app, chat);
    const title = name && name !== chat ? label(name) : "";
    const open = reply?.position != null ? "查看原消息" : reply?.thread_id ? "查看话题" : "打开会话";
    const url = chatLink(chat, reply?.position, reply?.thread_id);
    blocks.push({ markdown: `将发到${title ? `「${title}」` : "飞书会话（名称未知）"}${draft.deliveryNote}　[${open}](${url})` });
    if (target.replyTo) {
      const sender = label(reply?.sender_name, 32);
      const excerpt = label(readableQuote(reply?.content ?? ""), 90);
      blocks.push({ note: `${target.inThread ? "在话题内" : ""}回复${sender || "原消息"}${excerpt ? `「${excerpt}」` : ""}` });
    }
  } else {
    const id = target.userId;
    const person = id && !member && (!target.bot || target.bot === "main")
      ? await one<{ name: string }>(app.db, "select name from lark_people where bot_open_id = ?", id) : null;
    const to = label(person?.name) || `未识别的联系人${id ? `（尾号 ${cardText(id.slice(-6))}）` : ""}`;
    blocks.push({ markdown: `将私聊发送给${to}${draft.deliveryNote}` });
  }
  if (draft.situationName && !member) blocks.push({ note: `来自持续跟进「${label(draft.situationName)}」` });
  const suffix = draft.revision ? `:${draft.revision}` : "";
  if (draft.revision) blocks.push({ note: "回复已更新，请按下面的内容确认。" });
  blocks.push({ hr: true }, { markdown: draft.preview.slice(0, 6000) },
    { buttons: [{ text: "发送", value: "send" + suffix, style: "primary" }, { text: "不发", value: "drop" + suffix }] });
  return buildCard({ title: "待确认的回复", color: "orange", blocks });
}
