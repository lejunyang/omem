// What a channel's stored history means when it is read back (docs/v2/restructure/channels-config.md §2.3, L1b-3):
// by which external ids the channel's settings name a person, and whether a stored message from the owner was
// sent for them by omem rather than written by them. Answered from the stored settings alone, with no network and
// no writes, so the readers of history ask the registered handler also while the channel's module is off
// (registeredExtensions, not the module-gated extensions): turning a channel off does not change what its old
// messages say.
import type { App } from "../../core/app.ts";
import { registeredExtensions } from "../modules/extension-points.ts";

/**
 * The external ids a channel's settings name one person by. `primary` is the main application's (only for the
 * installation's owner, the person the main bot is bound to), `extra` the other applications', each in its own id
 * space. They are kept apart, so a reader that wants the main one never takes another application's instead.
 */
export type StoredOwnerIds = { primary: string | null; extra: string[] };

/** A stored message from the owner, as a reader of history has it. */
export type StoredOwnerMessage = {
  text: string;
  /**
   * Where the channel's mark of a message sent for the owner is looked for: anywhere in the text (the default), or
   * only at its end, after trailing whitespace. Each reader keeps the reading it has always had.
   */
  markAt?: "anywhere" | "end";
};

export type StoredChannelSemantics = {
  channel: string;
  /** The ids the channel's settings name `userId` by; none when they name nobody so. */
  ownerIds(app: App, userId: string): StoredOwnerIds;
  /** 采集时记录的是群聊还是单聊。没有采集记录时由材料自身判断。 */
  capturedGroup(app: App, chatId: string): boolean | undefined | Promise<boolean | undefined>;
  /** The authors of the unread lines assigned to this copy of the chat. */
  speakersFrom(app: App, sourceId: string, from: number): string[] | Promise<string[]>;
  /** Whether this person spoke or was mentioned since a timestamp or from a line of this copy. */
  participatedSince(app: App, chatId: string, userId: string, ids: ReadonlySet<string>, since: number | { sourceId: string; from: number }): "spoke" | "mentioned" | false | Promise<"spoke" | "mentioned" | false>;
  /** Whether a stored message from the owner carries the channel's mark of one sent for them (signed), not by their hand. */
  isSyntheticOwnerMessage(app: App, message: StoredOwnerMessage): boolean;
};

declare module "../modules/extension-points.ts" {
  interface ExtensionPoints {
    storedChannelSemantics: StoredChannelSemantics;
  }
}

/** The channel's handler, whether or not its module is on; null when no loaded code registered one. */
export const storedChannelSemantics = (channel: string): StoredChannelSemantics | null =>
  registeredExtensions("storedChannelSemantics").find((r) => r.handler.channel === channel)?.handler ?? null;
