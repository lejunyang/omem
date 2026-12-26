import type { App } from "../../../core/app.ts";
import { saidBefore, type SaidBefore } from "../../channels/said-before.ts";
import { plainWords as plain, saysNothing } from "../../channels/words.ts";
import type { SetOff } from "../run/set-off.ts";
import type { TurnContext } from "./turn-context.ts";
import { type Thread, type ThreadMessage, threadMessages } from "./threads.ts";

/**
 * What a turn is about, in words to look things up by (docs/v2/context/recall.md). People ask briefly — “这个现在
 * 什么情况” — and what it is about stands around the message: what it replies to, what its topic began with, the item
 * and the conversation it is in, the question and answer before it, what the group was saying.
 */
export type TurnWords = {
  text: string;
  quote?: string;
  /** What it is said under: the item and its line of work, and the conversation by its name. */
  titles?: readonly (string | undefined)[];
  name?: string;
  /** The question before this one and what was answered. */
  asked?: string;
  answered?: string;
  /** What the group was saying: out of the chat's own record, or else the lines as they were handed over, oldest first. */
  before?: SaidBefore | null;
  around?: string;
};

/** `problem`: only what was asked or reported, never a mere “看一下”. `origin`: also the group it was said in (`chat:<id>`). */
export type About = SetOff & {
  /** Everything that helps to find it, the message itself first; "" when there is nothing to go by. */
  about: string;
};
export const ABOUT_NOTHING: About = { about: "", problem: "", origin: null };

/** Lines of the talk a mere “看一下” stands for. */
const LAST = 3;
const head = (s: string | undefined, n: number) => plain(s).slice(0, n);
const tail = (s: string | undefined, n: number) => plain(s).slice(-n);
const lines = (parts: readonly string[]) => [...new Set(parts.filter(Boolean))].join("\n");

/** What was asked or reported: the message, what it replies to and what its topic began with. One that only calls for a look stands for what was said last before it. */
function asked(w: Pick<TurnWords, "text" | "quote" | "before">): string[] {
  const text = saysNothing(w.text) ? "" : head(w.text, 800);
  return [text, head(w.quote, 400), head(w.before?.began, 400), ...(text ? [] : w.before?.lately.slice(-LAST) ?? [])].filter(Boolean);
}
export const problemWords = (w: Pick<TurnWords, "text" | "quote" | "before">) => lines(asked(w));

export function aboutTurn(w: TurnWords): About {
  if (!plain(w.text) && !plain(w.quote)) return ABOUT_NOTHING;
  const own = asked(w), titles = (w.titles ?? []).map((t) => head(t, 80)), before = saysNothing(w.asked ?? "") ? "" : head(w.asked, 200);
  // Called into a talk with no more than “看一下”: what was said last is it, the rest of the talk is not.
  const around = w.before ? (saysNothing(w.text) ? [] : w.before.lately) : [tail(w.around, 600)];
  // The name of a conversation alone is no subject.
  if (![...own, ...titles, before, w.answered, ...around].some(Boolean)) return ABOUT_NOTHING;
  return {
    about: lines([...own, ...titles, head(w.name, 80), before, head(w.answered, 300), ...around]),
    problem: lines(own) || before || titles.find(Boolean) || "", origin: w.before ? `chat:${w.before.chatId}` : null,
  };
}

/** A task says what it is about itself, as far as the vector model reads; the words that set it off go first, ahead of what the host wrote around them. */
export function aboutTask(task: string, set: SetOff = { problem: "", origin: null }): About {
  if (!task) return ABOUT_NOTHING;
  const text = plain(task);
  return { about: lines([set.problem, text]).slice(0, 2000), problem: set.problem || (set.origin ? text.slice(0, 500) : ""), origin: set.origin };
}

/** A chat turn's words, out of its messages, the conversation before them and what the turn was found to belong to. `reader`: who the turn is for. */
export async function turnWords(app: App, thread: Pick<Thread, "id" | "title">, messages: readonly ThreadMessage[], context: Pick<TurnContext, "item" | "line">, reader: string): Promise<TurnWords> {
  const own = messages.filter((m) => m.role === "user");
  const of = (key: string, value: (v: unknown) => unknown = (v) => v) => own.map((m) => value(m.meta[key])).filter((v): v is string => typeof v === "string" && !!v).join("\n");
  const prior = own.length ? (await threadMessages(app, thread.id, { before: own[0].createdAt, limit: 8 })).filter((m) => !m.meta.command && !m.meta.interim).reverse() : [];
  // Only a turn that was handed the talk around it: one started afresh leaves it behind (inbox.ts).
  const around = of("context"), at = own.find((m) => m.meta.context && typeof m.meta.externalId === "string")?.meta.externalId as string | undefined;
  return {
    text: own.map((m) => m.text).join("\n"),
    quote: of("quote", (q) => (q as { text?: unknown } | undefined)?.text),
    titles: [context.item?.title, context.line?.title],
    name: thread.title,
    asked: prior.find((m) => m.role === "user")?.text,
    answered: prior.find((m) => m.role === "assistant")?.text,
    ...(around ? { around, before: at ? await saidBefore(app, at, reader) : null } : {}),
  };
}
