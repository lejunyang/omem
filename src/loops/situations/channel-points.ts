// What the situations loop asks of a chat channel (docs/v2/restructure/channels.md): the channel registers it
// from its own hooks, and none registered means the channel is not there.
import type { App } from "../../core/app.ts";
import { extensions } from "../../kernel/modules/extension-points.ts";

/**
 * Binding a situation to a group: read the group with `userId`'s own login, read-only, and make sure it is a
 * group that person is in. Its name; throws the channel's own words when it is not one.
 */
export type SituationChats = {
  channel: string;
  /** Addressing on an already captured message, with no remote fetch. */
  audience?(app: App, chatId: string, messageId: string): { mentions: string[]; mentionsOwner: boolean; mentionsBot: boolean;
    fromOwner: boolean; senderId?: string | null; topicId?: string | null; parentId?: string | null; rootId?: string | null; at: number } | null | Promise<{ mentions: string[]; mentionsOwner: boolean; mentionsBot: boolean;
    fromOwner: boolean; senderId?: string | null; topicId?: string | null; parentId?: string | null; rootId?: string | null; at: number } | null>;
  /** Resolve an explicit @ in its original id space. Ambiguity must leave the message alone. */
  recipient?(app: App, id: string, source: "bot" | "capture"): { userId: string; address: string; aliases: string[] } | null | Promise<{ userId: string; address: string; aliases: string[] } | null>;
  firstInTopic?(app: App, chatId: string, topicId: string, since: number, until: number): string | undefined | Promise<string | undefined>;
  /** Who this sender was last talking with in the group's main stream before `at`: they @-ed someone or were @-ed
   * together with someone. `owner`: with the owner or the bot, or the owner has spoken there since. */
  lastExchange?(app: App, chatId: string, senderId: string, since: number, at: number): { at: number; owner: boolean } | undefined | Promise<{ at: number; owner: boolean } | undefined>;
  replied?(app: App, chatId: string, topicId: string | null, after: number, aliases: string[], activeSince: number): boolean | Promise<boolean>;
  readChat(app: App, userId: string, chatId: string): Promise<string>;
  /** 先由访客档案答的跟进（guest/stage.ts）：认人、取群里的话、起一轮访客回答、把答复发到群里或交给本人确认。 */
  guest?: {
    /** 发言的人在这个机器人下的 id、已知的别的 id，和他是哪位 omem 成员（不是就为空）。 */
    person(app: App, senderId: string): { id: string; ids: string[]; userId: string | null } | Promise<{ id: string; ids: string[]; userId: string | null }>;
    transcript(app: App, chatId: string, after?: string, until?: string): string | Promise<string>;
    /** 运行 id；到了访客提问的上限为空。 */
    ask(app: App, q: { instanceId: string; chatId: string; spec: string; asker: { id: string; name: string }; messageId: string; said: string; since?: string; until: string; note: string }): string | null | Promise<string | null>;
    /** 发出去的消息；草稿为空，等本人确认。 */
    post(app: App, q: { chatId: string; conversationId: string; runId: string; text: string; asker: { id: string }; draft: boolean; situationName: string }): Promise<{ messageId: string } | null>;
  };
  resolvePeople?(app: App, people: string[], chatId?: string): Promise<{ id: string; name: string; ids: string[] }[]>;
  /** Each result is consumed before requesting the next batch, so the loop can audit and stop on rejection. */
  invitePeople?(chatId: string, people: { id: string; name: string; ids: string[] }[]): AsyncIterable<{
    code?: number; msg?: string; invalidIds?: string[]; notExistedIds?: string[];
  }>;
};

declare module "../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints { situationChats: SituationChats }
}

/** An @ of everyone names nobody in particular. */
export const broadcast = (id: string) => ["all", "@all", "@_all"].includes(id);

export const situationChats = (channel: string): SituationChats | null => extensions("situationChats").find(h => h.channel === channel) ?? null;
