import type { App } from "../../core/app.ts";
import { extensions, extend } from "../../kernel/modules/extension-points.ts";
import type { ListenContext } from "./listen.ts";

export type WatchOptions = { spec: string; on: "all" | "mention" | "keyword"; pattern?: string; reply: "none" | "draft" | "auto"; note?: string };

export type WatchChannel = {
  id: string;
  label: string;
  watch(app: App, userId: string, chatId: string, options: WatchOptions): Promise<ListenContext>;
  unwatch(app: App, userId: string, idOrChat: string): Promise<number>;
  groupName(app: App, chatId: string): string;
  seedContext(app: App, context: ListenContext): Promise<number>;
  captureNow(app: App, userId: string, chatId: string, name: string): Promise<number>;
  /** Captured groups offered on the watch page, in the adapter's existing order and limit. */
  capturedGroups?(app: App): { id: string; name: string }[];
  /** Whether the main bot is in the group; independent of the person's read access. */
  botInGroup?(app: App, chatId: string): Promise<boolean>;
};

declare module "../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints { watchChannels: WatchChannel }
}

export function registerWatchChannel(module: string, channel: WatchChannel) {
  extend(module, "watchChannels", channel);
}

export function watchChannels(): WatchChannel[] {
  return extensions("watchChannels");
}

export function watchChannel(id: string): WatchChannel | null {
  return watchChannels().find(channel => channel.id === id) ?? null;
}
