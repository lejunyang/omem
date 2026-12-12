import type { CommandTask } from "../../../kernel/agent/backends/ai-command.ts";
import type { App } from "../../../core/app.ts";
import type { Inbound } from "../../../kernel/agent/session/inbox.ts";
import type { Thread } from "../../../kernel/agent/session/threads.ts";

/** `chained`: one of several commands written together (`/opus5.5 /topic 问题`), see `runCommand`. */
export type Ctx = { app: App; thread: Thread; args: string; inb: Inbound; chained?: boolean };
export type CommandResult = string | CommandTask;
/** A command that did not do what it was asked: alone it reads like any reply; in a chain it stops the rest. */
export type Refusal = { refused: string };
export const refuse = (refused: string): Refusal => ({ refused });
export const isRefusal = (r: unknown): r is Refusal => typeof r === "object" && r !== null && "refused" in r;
/**
 * `chain`: how the command may be written together with others at the start of a message.
 * - `opens` starts a new conversation or topic: it runs first, the others then act on what it opened, and
 *   the words after the last command are its task.
 * - `sets` changes how this conversation is answered (AI, space, answerer, mode): its own words are its
 *   settings, and another command may follow them.
 * - none (the default): it answers with a result or takes free text; it is used alone, and a `/word` after
 *   it is its text. A new command lands here until it says otherwise.
 */
export type Command = {
  usage: string; help: string; chain?: "opens" | "sets";
  card?: (c: Ctx) => Record<string, unknown> | Promise<Record<string, unknown>>;
  run: (c: Ctx) => CommandResult | Refusal | Promise<CommandResult | Refusal>;
};

export const chatKey = (t: Thread) => (t.key ?? "").split("#")[0];
