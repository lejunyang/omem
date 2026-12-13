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

/** 渠道能力；助手的归属、绑定权限和配置保存仍由对话环节决定。 */
export type AssistantChannel = {
  id: string;
  label: string;
  botInfo(ref: string): { name: string; openId: string | null } | null;
  checkApp(appId: string, appSecret: string, request?: typeof fetch): Promise<AssistantAppCheck>;
  saveSecret(home: string, credentials: AssistantCredentials): void;
  startBot(app: App, ref: string): Promise<void>;
  registerBot(options: AssistantRegistration): Promise<AssistantCredentials>;
};

declare module "../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints { assistantChannels: AssistantChannel }
}

export function registerAssistantChannel(module: string, channel: AssistantChannel) {
  extend(module, "assistantChannels", channel);
}

export function assistantChannels(): AssistantChannel[] {
  return extensions("assistantChannels");
}

export function assistantChannel(id: string): AssistantChannel | null {
  return assistantChannels().find(channel => channel.id === id) ?? null;
}
