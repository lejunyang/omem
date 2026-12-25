import type { App } from "../../../core/app.ts";
import type { TurnContext } from "./turn-context.ts";
import { type Thread, type ThreadMessage, threadMessages } from "./threads.ts";

/**
 * What a turn is about, in words to look things up by (docs/v2/context/recall.md). People ask briefly — “这个现在
 * 什么情况” — and what it is about stands around the message: what it replies to, the item and the conversation
 * it is in, the question and answer before it, what the group was saying.
 */
export type TurnWords = {
  text: string;
  quote?: string;
  /** What it is said under: the item, its line of work, the conversation. */
  titles?: readonly (string | undefined)[];
  /** The question before this one and what was answered. */
  asked?: string;
  answered?: string;
  /** What the group was saying, oldest first. */
  around?: string;
};

/** Names called, addresses, pictures and references say nothing about the subject, and fill the words up. */
const plain = (s: string | undefined) => (s ?? "")
  .replace(/<at[^>]*>[^<]*<\/at>/g, " ")
  .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
  .replace(/\]\((?:src|mem|msg):[^)]*\)/g, "]")
  .replace(/\b(?:src|mem|msg):[\w-]+(?:#L\d+(?:-L?\d+)?)?/g, " ")
  .replace(/https?:\S+/g, " ")
  .replace(/@[^\s@：:，,]{1,12}/g, " ")
  .replace(/<[^>]+>/g, " ")
  .replace(/[ \t]+/g, " ")
  .trim();
const head = (s: string | undefined, n: number) => plain(s).slice(0, n);
const tail = (s: string | undefined, n: number) => plain(s).slice(-n);

/** The words, the message itself first; "" when the message has none of its own. */
export function aboutTurn(w: TurnWords): string {
  const text = head(w.text, 800);
  if (!text && !plain(w.quote)) return "";
  return [...new Set([text, head(w.quote, 400), ...(w.titles ?? []).map((t) => head(t, 80)), head(w.asked, 200), head(w.answered, 300), tail(w.around, 600)].filter(Boolean))].join("\n");
}

/** A task says what it is about itself, as far as the vector model reads. */
export const aboutTask = (task: string) => plain(task).slice(0, 2000);

/** A chat turn's words, out of its messages, the conversation before them and what the turn was found to belong to. */
export function turnWords(app: App, thread: Pick<Thread, "id" | "title">, messages: readonly ThreadMessage[], context: Pick<TurnContext, "item" | "line">): TurnWords {
  const own = messages.filter((m) => m.role === "user");
  const of = (key: string, value: (v: unknown) => unknown = (v) => v) => own.map((m) => value(m.meta[key])).filter((v): v is string => typeof v === "string" && !!v).join("\n");
  const before = own.length ? threadMessages(app, thread.id, { before: own[0].createdAt, limit: 8 }).filter((m) => !m.meta.command && !m.meta.interim).reverse() : [];
  return {
    text: own.map((m) => m.text).join("\n"),
    quote: of("quote", (q) => (q as { text?: unknown } | undefined)?.text),
    titles: [context.item?.title, context.line?.title, thread.title],
    asked: before.find((m) => m.role === "user")?.text,
    answered: before.find((m) => m.role === "assistant")?.text,
    around: of("context"),
  };
}
