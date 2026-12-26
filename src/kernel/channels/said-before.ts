import type { App } from "../../core/app.ts";
import { heldBefore, type HeldMessage } from "../base/message-origins.ts";
import { readerChats } from "../identity/chat-readers.ts";
import { plainWords, saysNothing } from "./words.ts";

/** What was being said before a message, in words only. */
export type SaidBefore = {
  chatId: string;
  /** What its topic began with; "" outside one, or when the message began it. */
  began: string;
  /** The latest of the talk, oldest first, without what the topic began with. */
  lately: string[];
};

/** Messages looked back on, and how much of them is kept. */
const LAST = 15, LINE = 260, CHARS = 600;
const words = (r: HeldMessage) => r.sender_kind === "system" || r.msg_type === "sticker" ? "" : plainWords(r.content.replace(/\s+/g, " "));
/** Three characters name nothing, nor do “收到” and “看一下”. */
const says = (text: string) => text.length > 3 && !saysNothing(text);

/**
 * Out of the chat's own record (docs/v2/context/recall.md). Whoever is on duty often calls the assistant into a talk with
 * no more than “看一下”: what it is about stands further up, among notices, stickers and “收到”, and those are left out.
 * In a topic, only the topic's own messages. `reader`: who it is looked up for; nothing from before their history in the
 * chat starts. Null when the message is not on record.
 */
export async function saidBefore(app: App, messageId: string, reader: string): Promise<SaidBefore | null> {
  const record = await heldBefore(app, messageId);
  if (!record) return null;
  const since = (await readerChats(app, reader)).get(record.chatId) ?? 0;
  const opening = record.inTopic ? await record.read("asc", 3) : [];
  // Someone who came after it began does not know what it began with, and nothing later stands in for that.
  const first = opening.every((r) => r.create_ms >= since) ? opening.find((r) => says(words(r))) : undefined;
  const lately: string[] = [];
  let chars = 0;
  for (const r of await record.read("desc", LAST)) {
    const text = words(r).slice(0, LINE);
    if (r.create_ms < since || r.create_ms === first?.create_ms || !says(text)) continue;
    if (chars + text.length > CHARS) break;
    chars += text.length;
    lately.unshift(text);
  }
  return { chatId: record.chatId, began: first ? words(first) : "", lately };
}
