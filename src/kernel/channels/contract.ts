// What a chat channel gives the host (docs/v2/restructure/channels.md §2.2). Types only: an instance is
// one bot or one account (a provider's main bot, one of its extra bots, a plugin's channel), registered
// with registry.ts, which wires it into the host's thread delivery, notifications, asks, views and
// identities. Business code holds an address and user ids, never a provider's own ids or card formats.
import type { Ask, ShownView } from "../asks/asks.ts";
import type { Notification, NotifyUrgency } from "../asks/notify.ts";
import type { App } from "../../core/app.ts";
import type { Actor } from "../agent/run/runner.ts";
import type { Thread, ThreadMessage } from "../agent/session/threads.ts";

/** A group, private chat or topic inside an instance. `channel` is the instance id, the same value as conversations.channel. */
export type ChatAddress = {
  channel: string;
  chatId: string;
  kind: "p2p" | "group";
  topicId?: string;
  /** Answer under this message (a quoted reply). */
  replyTo?: string;
  /**
   * With `replyTo`: a reply made to that message itself, not a post into `chatId`. The channel goes by the
   * message alone: `chatId` and `topicId` stay the host's note of where it is and are not passed on (Feishu
   * then finds who an @name is, or where to post when the message was recalled, from the message). The reply
   * goes into the message's topic, opening one when it has none, unless `inThread` is false. Without it a
   * `replyTo` quotes the message in `chatId`, in a topic only when `topicId` is given. Channels without topics
   * post an ordinary reply.
   */
  underMessage?: { inThread?: boolean };
};

/** A message the channel sent: what later edits, or a topic opened under it, point at. */
export type SentRef = { channel: string; chatId: string; messageId: string; topicId?: string };

/**
 * `purpose` is the channel's own bookkeeping; the host does not read it. `plain`: post the text as it is as
 * one ordinary text message: no card, citations left as written (text channels already post that way).
 * `dedupeKey`: sends with the same key are posted once however often they are retried (Feishu: the request's
 * uuid); a text split into parts keys each later part apart. Channels that cannot dedupe ignore it.
 * `asCaller`: post the way the caller's work already speaks, without switching to the instance's own identity
 * first, so what the channel looks up while posting (who an @name is) is looked up as the caller. On Feishu the
 * default instance (`lark`) then posts as the bot in the async context, and `lark:<id>` still as its own bot.
 * Channels with one identity per instance ignore it.
 * `signed`: an answer that says which run and which AI wrote it, like a conversation's answers do (Feishu: the
 * small print under the card; a text split into parts carries it on the last one). Other channels ignore it.
 */
export type SendMeta = { runId?: string | null; conversationId?: string | null; purpose?: string; plain?: boolean; dedupeKey?: string; asCaller?: boolean; signed?: boolean };

export type ChannelCaps = {
  /** Asks drawn with buttons. forms: a form on the card; edit: the card changes once answered or closed. */
  asks?: { forms: boolean; edit: boolean };
  /** Edits its own messages: progress messages, a notification's `replaces`. */
  edit?: boolean;
  topics?: boolean;
  files?: { image: boolean; file: boolean };
  /** send: puts a reaction on a message; read: reads someone's reactions on one. */
  reactions?: { send: boolean; read: boolean };
  /** Tells whether someone has read a message. */
  readState?: boolean;
  /** Lists a chat's members. */
  members?: boolean;
};

export type ChatMember = { userId: string | null; externalId: string; name: string; bot: boolean };

export type ChannelInstance = {
  id: string;
  /** Which kind of channel (a provider or a plugin id). identities.channel stays keyed by `id`. */
  provider: string;
  label: string;
  /** Longest single text message; the host splits longer ones. */
  maxLength: number;
  caps: ChannelCaps;
  /** The configured owner's external id on this channel (resolveIdentity counts it as the owner). Empty or missing: none bound. */
  owner?(): string | undefined | Promise<string | undefined>;
  /** Whether the external application id belongs to this instance's bot. */
  isOwnApp?(externalId: string): boolean;
  /** Open this instance's bot in its client, or null when unavailable. */
  botLink?(): string | null;
  /** Open a page in this instance's web app; path is relative to the provider's web entry. */
  workLink?(path: string): string | null;
  /** The reply to a private message from someone it does not know while no owner is bound (receiveMessage); a generic line when left out. */
  unboundHint?(senderId: string): string;
  /** Empty turn reply; null posts nothing. Left out: “（没有回答）”. */
  emptyAnswer?: string | null;
  /** A failed turn's reply; null posts nothing. Left out: “处理失败：…” in the chat. */
  onTurnError?(error: unknown): string | null;
  /** How long to wait before showing suggestions if the channel has not posted the reply. Left out: the legacy outlet's delay, then 4000 ms. */
  suggestionFallbackMs?: number;

  // ---- required
  /**
   * Post Markdown, already split to maxLength. `@name` becomes a real mention on the channel's side.
   * Citations are made usable outside omem for sendTo and answers; thread relays and the text notification
   * fallback pass the text as is, like the text channels do today.
   */
  send(to: ChatAddress, markdown: string, meta: SendMeta): Promise<SentRef | null>;
  /** Handle a send exception and stop remaining parts. Left out: the exception propagates to the caller. */
  onSendError?(error: unknown): void;
  /** A user's private chat on this instance, or null when it does not know them. */
  direct(userId: string): ChatAddress | null | Promise<ChatAddress | null>;

  // ---- by caps
  edit?(ref: SentRef, markdown: string): Promise<void>;
  /** Draw an ask, wherever the instance decides it goes. False: not this one; the host tries the next instance, then text or a notification. */
  asks?: { show(ask: Ask): Promise<boolean>; revised?(ask: Ask): Promise<void>; closed?(ask: Ask): Promise<void>; releaseDeferred?(): Promise<void> };
  /**
   * Push a notification; one with `replaces` edits the earlier message when the instance can.
   * Left out: the registry posts "title\nbody" to `direct(n.userId)`. false: this instance takes no notifications.
   */
  notice?: false | ((n: Notification, originalUrgency: NotifyUrgency) => Promise<void>);
  /** Draw a view (`show`); false falls back to its text. */
  view?(view: ShownView): Promise<boolean>;
  /** One message updated while a run goes on; without it only the start and the result are posted. */
  progress?(to: ChatAddress, runId: string, options?: { reply?: { answersOwner: boolean } }): { update(markdown: string): Promise<void>; close(ok: boolean): Promise<void> } | Promise<{ update(markdown: string): Promise<void>; close(ok: boolean): Promise<void> }>;
  /** Opens a topic from this message; `opening` is the first message in it. */
  openTopic?(at: SentRef, opening: string): Promise<ChatAddress>;
  upload?(to: ChatAddress, file: { path: string; kind: "image" | "file" }, meta: SendMeta): Promise<SentRef | null>;
  readState?(refs: SentRef[], userId: string): Promise<Record<string, boolean | null>>;
  reactionsBy?(ref: SentRef, userId: string): Promise<string[] | null>;
  chat?(chatId: string): Promise<{ name: string; kind: "p2p" | "group"; members?: ChatMember[] } | null>;
  /** The groups this instance's own bot is in. Their names are for whoever may see them: the caller decides. */
  groups?(): Promise<{ id: string; name: string }[]>;
  /** Whether this instance's own bot is in the chat; null when the channel could not tell. */
  inChat?(chatId: string): Promise<boolean | null>;
  /** Address plain text to a bound user. Null unless the bot and user are both in this group. */
  groupMention?(chatId: string, userId: string): Promise<((text: string) => string) | null>;
  /** Where a turn in this thread may post, and the note a group turn carries. Left out: only back into the thread, no note. */
  thread?: {
    scope(t: Thread, userId: string): { chats: string[] | null; draft?: boolean; bot?: string };
    notes?(t: Thread, group: boolean, messages?: ThreadMessage[], actor?: Actor): string | Promise<string>;
    lookedAbout?(chatId: string, messages: { meta: Record<string, unknown> }[]): string[] | Promise<string[]>;
    watch?(): Promise<{ memoriesFor(app: App, text: string, context: { spaceId: string | null; userId: string }, messages: ThreadMessage[], limit: number): Promise<string> }>;
  };
  stop?(): void | Promise<void>;
};

/** A message a simple channel received (the host's receiving path, registry.ts receiveMessage). */
export type InboundMessage = {
  address: ChatAddress;
  messageId?: string;
  senderId: string;
  senderName?: string;
  text: string;
  /** Accept empty text after the adapter's filtering (for example a mention with no other text). Default: ignore it. */
  allowEmptyText?: boolean;
  /** A private message, or one in a group that mentions or replies to the bot. */
  addressed: boolean;
  /** The message this one replies to; a module may claim replies under its own messages (replyClaims). */
  quote?: { messageId?: string; sender?: string; text?: string };
  /** The space a conversation it starts goes into, picked by the adapter from its own settings; the host's default when left out. */
  spaceId?: string;
  /** What was being said before the bot was addressed, kept as the turn's context. */
  context?: string;
};
