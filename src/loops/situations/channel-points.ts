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
  readChat(app: App, userId: string, chatId: string): Promise<string>;
  resolvePeople?(app: App, people: string[], chatId?: string): Promise<{ id: string; name: string; ids: string[] }[]>;
  /** Each result is consumed before requesting the next batch, so the loop can audit and stop on rejection. */
  invitePeople?(chatId: string, people: { id: string; name: string; ids: string[] }[]): AsyncIterable<{
    code?: number; msg?: string; invalidIds?: string[]; notExistedIds?: string[];
  }>;
};

declare module "../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints { situationChats: SituationChats }
}

export const situationChats = (channel: string): SituationChats | null => extensions("situationChats").find(h => h.channel === channel) ?? null;
