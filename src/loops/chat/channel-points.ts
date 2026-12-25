import type { App } from "../../core/app.ts";
import { extensions, extend } from "../../kernel/modules/extension-points.ts";

export type AssistantCredentials = { appId: string; appSecret: string; ownerOpenId?: string; brand?: "feishu" | "lark"; name?: string };
export type AssistantAppCheck = {
  botName?: string; botOpenId?: string; missingScopes: string[]; scopesUnknown?: boolean;
  grantedScopes?: string[]; error?: string; events?: string[] | null; publishedEvents?: string[] | null;
  eventMode?: string | null; callbacks?: string[] | null; callbackMode?: string | null;
};
export type AssistantRegistration = {
  appId?: string; name?: string; onQr(url: string, expiresInSeconds: number): void;
  onStatus?(status: string): void; signal?: AbortSignal;
};
export type AssistantBinding = {
  id: string;
  appId: string;
  agent: string;
  enabled: boolean;
  ownerOpenId?: string;
  userId?: string;
  name?: string;
  description?: string;
  dailyRuns?: number;
};

export type ChatWatch = {
  channel: string;
  watch(app: App, chatId: string, options: { spec: string; on: "all" | "mention" | "keyword"; pattern?: string; reply: "none" | "draft" | "auto" }): Promise<unknown>;
  unwatch(app: App, chatId: string): Promise<number>;
  /** A group where every message is its own topic, so how replies are placed is not a setting. */
  topicGroup?(app: App, chatId: string): boolean | Promise<boolean>;
  /** What was said in the chat lately as the channel keeps it (with the topic's own lines when one is given); "" when it keeps none. */
  chatContext?(app: App, chatId: string, topicId?: string): string | Promise<string>;
};
export type ChatModelCard = {
  channel: string;
  modelCard(app: App, threadId: string): Record<string, unknown> | Promise<Record<string, unknown>>;
};

/** 渠道能力；助手的归属、绑定权限和配置保存仍由对话环节决定。 */
export type AssistantChannel = {
  id: string;
  label: string;
  enabled(app: App): boolean;
  main(app: App): { appId: string; enabled: boolean } | null;
  bindings(app: App): AssistantBinding[];
  saveBindings(app: App, next: AssistantBinding[]): unknown;
  botInfo(ref: string): { name: string; openId: string | null } | null;
  checkApp(appId: string, appSecret: string, request?: typeof fetch): Promise<AssistantAppCheck>;
  saveSecret(home: string, credentials: AssistantCredentials): void;
  startBot(app: App, ref: string): Promise<void>;
  registerBot(options: AssistantRegistration): Promise<AssistantCredentials>;
};

declare module "../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints {
    assistantChannels: AssistantChannel;
    chatWatch?: ChatWatch;
    chatModelCards?: ChatModelCard;
  }
}

export const registerChatWatch = (module: string, handler: ChatWatch) => extend(module, "chatWatch", handler);
export const chatWatch = (channel: string) => extensions("chatWatch").find(h => h?.channel === channel);
export const registerChatModelCard = (module: string, handler: ChatModelCard) => extend(module, "chatModelCards", handler);
export const chatModelCard = (channel: string) => extensions("chatModelCards").find(h => h?.channel === channel);

export function registerAssistantChannel(module: string, channel: AssistantChannel) {
  extend(module, "assistantChannels", channel);
}

export function assistantChannels(): AssistantChannel[] {
  return extensions("assistantChannels");
}

export function assistantChannel(id: string): AssistantChannel | null {
  return assistantChannels().find(channel => channel.id === id) ?? null;
}
