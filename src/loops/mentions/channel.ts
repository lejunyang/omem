import type { App } from "../../core/app.ts";
import { extend, extensions, registeredExtensions } from "../../kernel/modules/extension-points.ts";
import type { Notification } from "../../kernel/asks/notify.ts";
import { isOwner } from "../../kernel/identity/permissions.ts";
import type { Decided, DraftPayload, DropEffect, OpenDraft } from "./mention-reply.ts";

/** Same person and topic can continue a handling for this long after it was queued. */
export const MENTION_FOLLOW_MS = 30 * 60_000;

/**
 * What a chat channel tells 有人找你 (docs/v2/loops/mentions.md “渠道”). The flow itself — the free
 * checks, the wait for rules and the ingest run, the daily limits, the triage, the handling and its
 * fallbacks — is the same for every channel (mentions.ts, triage.ts); a channel only knows its own
 * messages, who read them, what took them, and how an answer to the asker goes out. Feishu is the
 * one channel (src/adapters/channels/lark/messages/lark-mentions.ts).
 *
 * `userId` is whoever was looked for: the owner, or a member who turned 有人找你 on for themselves. What the
 * comments call “the owner” is that person. A member's side reads only what they may see themselves, and
 * nothing goes out in their name.
 */

/** A message looking for the owner, as stored (its chat line is its citation). */
export type MentionMessage = {
  id: string;
  sender: string;
  senderId: string | null;
  atMs: number;
  text: string;
  topicId: string | null;
  /** The message it quoted (who: what), when it quoted one. */
  quoted: string | null;
  /** The chat source the message's line is in, and the line (`src:<id>#L<n>`). */
  sourceId: string | null;
  ref: string | null;
};

export type MentionChat = { id: string; name: string; kind: "p2p" | "group" };

/** What a handling may do with an answer to the asker: from the settings and the triage. */
export type ReplyMode = "off" | "draft" | "auto";

/** A reply sent to the asker (run output `mentionReply`). */
export type Replied = {
  via: string; by: "auto" | "owner"; at: string; messageId: string | null; chatId: string; where: string;
  /** A send whose result is checked afterwards (Feishu through Doubao): false when it did not go out as written. */
  ok?: boolean; problem?: string;
};

/** A handling's view of what it handles (run input `mention`). */
export type MentionInfo = {
  /** The channel (MentionChannel.id); runs queued before the channels were split have none and are Feishu's. */
  channel?: string;
  /** The mention run that triaged it. */
  from: string;
  chatId: string;
  chatName: string;
  chatKind: "p2p" | "group";
  topicId: string | null;
  messageIds: string[];
  /** The message a group reply goes under (the newest one). */
  lastMessageId: string;
  senderId: string | null;
  senderName: string;
  /** Citations of the messages (chat lines). */
  refs: string[];
  reply: ReplyMode;
  urgency: "normal" | "urgent";
  what: string;
};

export type MentionChannel = {
  /** Short id ("lark"): runs carry it, and `${id}-mention` is its key in handled_messages. */
  id: string;
  /** How the owner calls it in text (“飞书”). */
  label: string;
  /** The stored messages with their citations, oldest first; ids not stored are left out. */
  messages(app: App, userId: string, ids: string[]): MentionMessage[] | Promise<MentionMessage[]>;
  /** Whether this person is still in the chat (or still collects it themselves). */
  inChat(app: App, userId: string, chatId: string): boolean | Promise<boolean>;
  /** The space the chat's messages are kept in. */
  spaceOf(app: App, chatId: string, messageId: string): string | Promise<string>;
  /** The chat a stored message is in (for what another path found there, mentions.ts handFound); null when unknown. */
  chatOf?(app: App, messageId: string): MentionChat | null | Promise<MentionChat | null>;
  /** The owner read the message, reacted to it or answered after it (only the signals `skipWhen` counts). */
  ownerSeen(app: App, userId: string, m: MentionMessage, skipWhen?: { read?: boolean; reacted?: boolean; replied?: boolean }): Promise<boolean>;
  /**
   * Which of these messages are gone by now (recalled or deleted by their sender); a channel that
   * cannot tell leaves it out or returns none. Asked right before the owner would be told.
   */
  gone?(app: App, userId: string, messages: MentionMessage[]): Promise<string[]>;
  /** Something of the channel's own took the message (a watched chat, the bot answering it directly). */
  takenElsewhere(app: App, userId: string, chatId: string, m: MentionMessage): boolean | Promise<boolean>;
  /** The key rules know the message by (rule_firings.event_key, rule_handled.key). */
  ruleKey(messageId: string): string;
  /** For the triage: the talk around the messages (same topic, or the chat), a few lines, oldest first. */
  talkAround(app: App, userId: string, chatId: string, topicId: string | null, messages: MentionMessage[]): string | Promise<string>;
  /** For the triage: who sent it, as far as the channel knows (how often they write, whether one-to-one). */
  senderLine(app: App, userId: string, m: MentionMessage): string | Promise<string>;
  /** Lines of these sources handed to 有人找你 since `since` (the ingest run leaves telling the owner about them to it). */
  handedLines(app: App, userId: string, sourceIds: string[], since: string): string[] | Promise<string[]>;
  /** The owner's own conversation with omem on this channel: a handling's home, so a reply to its reminder carries on there. */
  ownerConversation(app: App, userId: string): string | null | Promise<string | null>;
  /**
   * What the owner wrote there themselves between two moments, oldest first: in the topic, as a reply to
   * the messages, or (a private chat, a group's main stream) in the chat. Not what omem sent for them.
   * A channel without it: samples only know what became of drafts (reply-learn.ts).
   */
  ownerSaid?(app: App, userId: string, at: { chatId: string; chatKind: "p2p" | "group"; topicId: string | null; messageIds: string[] }, afterMs: number, beforeMs: number): { text: string; atMs: number }[] | Promise<{ text: string; atMs: number }[]>;
  /** How to read more, for the handler's task (documents the messages link to, say). */
  readHint: string;
  /** A reminder's card with the message itself and what was found as buttons, in this order (mention-card.ts mentionNotificationCard); `images`: the channel's own blocks. */
  reminderCard?(app: App, n: Notification, links: { text: string; url: string; origin: boolean }[], images: unknown[]): Record<string, unknown> | Promise<Record<string, unknown>>;
  /** Answering the asker. A channel without it: the reply is only ever suggested in the reminder. */
  reply?: {
    /** The owner's setting for this kind of chat. */
    mode(app: App, userId: string, kind: "p2p" | "group"): ReplyMode | Promise<ReplyMode>;
    /**
     * Change that setting. Only two callers (reply-ladder.ts): the owner's own answer to the question
     * whether replies may go out by themselves, and stepping back to drafts after the owner disliked one.
     */
    setMode?(app: App, userId: string, kind: "p2p" | "group", mode: ReplyMode): unknown;
    /** How a reply goes out there, in a sentence (for the handler's task and the draft). */
    how(app: App, userId: string, m: Pick<MentionInfo, "chatKind" | "senderName">): string | Promise<string>;
    /** Send it now: the handler under the owner's standing permission (auto), or the owner from a draft. */
    send(app: App, runId: string, text: string, by: "auto" | "owner"): Promise<Replied & { note: string }>;
    /** Put it before the owner to send (or not); returns the draft's id. */
    draft(app: App, runId: string, m: MentionInfo, text: string): Promise<string>;
    /**
     * The channel's draft cards (mention-reply.ts decides; these show it). What sends here is reached
     * only through this registered channel: `sent` is the owner's own send from the card.
     */
    drafts?: {
      /** Throws when the channel cannot take a decision on its cards now (its module is off); changes nothing. Asked before anything a decision changes. */
      ready?(app: App): void;
      /** Show the draft's question `askId` to the owner (`to`: the channel's own address for the reminder it rides on); the card's id and message id. */
      present(app: App, askId: string, m: MentionInfo, draft: DraftPayload, to?: Record<string, unknown>): Promise<{ id: string; messageId: string }>;
      /** The question (a draft's, or 还是继续拟's) is being answered: its card stops taking clicks (throws when a click or the owner's own reply closed it first); where the card is. */
      take(app: App, askId: string, by: string): { shown?: { messageId: string; bot?: string | null } } | Promise<{ shown?: { messageId: string; bot?: string | null } }>;
      /** Deciding failed: the card takes clicks again. */
      giveBack(app: App, askId: string): unknown;
      /** Deciding is done: `card` is what the question's card shows from now on, put on it now (a click's callback may have stopped waiting). */
      keep(app: App, askId: string, card: Record<string, unknown>): Promise<void>;
      /** The owner sent it: it goes out now; the card to show. */
      sent(app: App, draft: DraftPayload, m: MentionInfo, text: string, decided: Decided, shown?: { messageId: string; bot?: string | null }): Promise<Record<string, unknown>>;
      /** The owner turned it down: the card to show. */
      dropped(app: App, draft: DraftPayload, m: MentionInfo, decided: Decided & { verdict: string; words: string | null }, effect: DropEffect, shown?: { messageId: string; bot?: string | null }): Promise<Record<string, unknown>>;
      /** 还是继续拟 done: the card to show. */
      restEnded(app: App, payload: { kind: "p2p" | "group"; card?: unknown }, ended: boolean): Record<string, unknown>;
      /** Draft cards still waiting, opened after `since`, oldest first. */
      waiting(app: App, since: string): OpenDraft[] | Promise<OpenDraft[]>;
      /** Close one before anyone clicks it; false when a click closed it first. */
      close(app: App, draft: OpenDraft): boolean | Promise<boolean>;
      /** The owner answered there themselves: the card says so. */
      answered(app: App, draft: OpenDraft, m: MentionInfo, said: { text: string }, effect: DropEffect): Promise<void>;
    };
  };
};

declare module "../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints { mentionChannels: MentionChannel }
}

/** Declared by a channel module (same id as its channel). The sweeps over every channel (`mentionChannels`) leave it out while that module is off. */
export function registerMentionChannel(c: MentionChannel) {
  extend(c.id, "mentionChannels", c);
}

export function mentionChannel(id: string | undefined): MentionChannel {
  // Runs and handlings from before the channels were split carry no channel: they are Feishu's.
  // Found with its module off too: the channel itself then says it cannot reply (no bot configured).
  const c = registeredExtensions("mentionChannels").find(r => r.handler.id === (id ?? "lark"))?.handler;
  if (!c) throw new Error(`“有人找你”没有渠道 ${id ?? "lark"}`);
  return c;
}

export function mentionChannels() {
  return extensions("mentionChannels");
}

/** The channel's key in handled_messages: each message once per person. The owner's row is also the record of who handled it (kernel/runs/handling.ts). */
export const handledKey = async (app: App, c: Pick<MentionChannel, "id">, userId: string) => (await isOwner(app, userId) ? `${c.id}-mention` : `${c.id}-mention:${userId}`);
