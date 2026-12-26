import type { SQLInputValue } from "node:sqlite";
import type { App } from "../../core/app.ts";
import { registeredExtensions } from "../modules/extension-points.ts";

/** Changes that can be taken back until they are final (context/erasure/held.ts). */
export type ErasureHold = {
  patch(table: string, keys: Record<string, SQLInputValue>[], set: Record<string, SQLInputValue>): number | Promise<number>;
  remove(table: string, where: string, ...params: SQLInputValue[]): number | Promise<number>;
};
export type MessageLine = { line: number; message: string };

/**
 * What a channel keeps of a chat beside the material itself, for deleting it on purpose (docs/v2/context/
 * capture-privacy.md 第 4 节, context/erasure/): its messages one by one, shared by everybody's copies, their files, a
 * meeting's lines. A channel that keeps none registers nothing: its chats are deleted by their text alone.
 */
export type ChannelErasure = {
  /** The start of its materials' addresses. */
  channel: string;
  /** Which message is on which line of a copy; empty for a copy without messages of its own. */
  lines(app: App, sourceId: string, from?: number, to?: number): MessageLine[] | Promise<MessageLine[]>;
  /** Of these messages, or of a period (ms), or said by or to someone, the ones on lines of these copies. */
  find(app: App, sourceIds: string[], what: { ids: string[] } | { from: number; to: number } | { person: string }): (MessageLine & { sourceId: string })[] | Promise<(MessageLine & { sourceId: string })[]>;
  /** What else someone is called: every id and name known for them. */
  names(app: App, person: string): string[] | Promise<string[]>;
  /** The materials made from files sent with these messages, and with none that stays. */
  sentWith(app: App, sourceId: string, messages: string[]): string[] | Promise<string[]>;
  /** The bodies of the messages replying to one of these, by message id. */
  replies(app: App, sourceId: string, messages: ReadonlySet<string>): Map<string, string> | Promise<Map<string, string>>;
  /**
   * Takes messages out of these copies. One no other copy has is emptied. Returns what they said: `sole` of those, and
   * `held` of the ones someone else still has; `gone`: the ids of the emptied ones.
   */
  release(app: App, hold: ErasureHold, messages: string[], copies: ReadonlySet<string>): { sole: string[]; held: string[]; files: string[]; gone: string[] } | Promise<{ sole: string[]; held: string[]; files: string[]; gone: string[] }>;
  /** The rest it has of materials deleted whole and of messages emptied. Returns the texts that went and the names of stored files. */
  hide(app: App, hold: ErasureHold, gone: { sources: string[]; messages: string[] }): { texts: string[]; files: string[] } | Promise<{ texts: string[]; files: string[] }>;
  /** How many messages these runs sent. */
  sentBy(app: App, runs: string[]): number | Promise<number>;
};
declare module "../modules/extension-points.ts" {
  interface ExtensionPoints { channelErasure: ChannelErasure }
}
/** Every channel's, its module on or off: what was collected while it was on is deleted all the same. */
export const channelErasures = () => registeredExtensions("channelErasure").map((r) => r.handler);
/** The one whose material this address is. */
export const erasureOf = (uri: string) => channelErasures().find((c) => uri.startsWith(`${c.channel}:`));
