import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { heldMessage } from "../base/message-origins.ts";
import { plainWords, saysNothing } from "./words.ts";

/** What was being said before a message, in words only. */
export type SaidBefore = {
  chatId: string;
  /** What its topic began with; "" outside one, or when the message began it. */
  began: string;
  /** The latest of the talk, oldest first, without what the topic began with. */
  lately: string[];
};
type Row = { sender_kind: string; msg_type: string; content: string; create_ms: number };

/** Messages looked back on, and how much of them is kept. */
const LAST = 15, LINE = 260, CHARS = 600;
const words = (r: Row) => r.sender_kind === "system" || r.msg_type === "sticker" ? "" : plainWords(r.content.replace(/\s+/g, " "));
/** Three characters name nothing, nor do “收到” and “看一下”. */
const says = (text: string) => text.length > 3 && !saysNothing(text);

/**
 * Out of the chat's own record (docs/v2/context/recall.md). Whoever is on duty often calls the assistant into a talk with
 * no more than “看一下”: what it is about stands further up, among notices, stickers and “收到”, and those are left out.
 * In a topic, only the topic's own messages. Null when the message is not on record.
 */
export function saidBefore(app: Pick<App, "db">, messageId: string): SaidBefore | null {
  const at = one<{ chat_id: string; thread_id: string | null; create_ms: number }>(app.db, "select chat_id, thread_id, create_ms from lark_messages where message_id = ?", messageId);
  if (!at) return null;
  const rows = (order: "asc" | "desc", limit: number) => all<Row>(app.db,
    `select sender_kind, msg_type, content, create_ms from lark_messages where chat_id = ?${at.thread_id ? " and thread_id = ?" : ""} and create_ms < ? and message_id <> ? and ${heldMessage("lark_messages")} order by create_ms ${order} limit ?`,
    ...(at.thread_id ? [at.chat_id, at.thread_id] : [at.chat_id]), at.create_ms, messageId, limit);
  const first = at.thread_id ? rows("asc", 3).find((r) => says(words(r))) : undefined;
  const lately: string[] = [];
  let chars = 0;
  for (const r of rows("desc", LAST)) {
    const text = words(r).slice(0, LINE);
    if (!says(text) || r.create_ms === first?.create_ms) continue;
    if (chars + text.length > CHARS) break;
    chars += text.length;
    lately.unshift(text);
  }
  return { chatId: at.chat_id, began: first ? words(first) : "", lately };
}
