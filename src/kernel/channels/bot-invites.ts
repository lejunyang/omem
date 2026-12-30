import type { ToolContext } from "../tools/context.ts";
import type { App } from "../../core/app.ts";
import { extensions } from "../modules/extension-points.ts";

/**
 * 用某个人的身份把渠道自己的机器人带进一个群（自动进需求群用，docs/v2/loops/team-tracking.md 5.6）。只会拉机器人自己；
 * 用谁的身份、进哪个群、要不要先问，都由调用方定，渠道不替他换人。
 */
export type BotInvites = {
  channel: string;
  /** Bind a notice to the current application and stable recipient IDs, even before the bot joins. */
  notice?: {
    appId(app: App): string;
    mentions(app: App, chat: string | null, names: string[]): Promise<{ name: string; id: string }[]>;
    verify(chat: string, ids: string[]): Promise<void>;
  };
  /** 用这个人自己的登录看这一个群。不是群、他不在里面、看不到，都是 null。`external`：有公司外的人，或者说不准有没有。 */
  look(app: App, userId: string, chatId: string): Promise<{ name: string | null; external: boolean } | null>;
  /** 他自己的登录现在能不能拉人进群。 */
  mayInvite(app: App, userId: string): Promise<boolean>;
  /** 授权“拉人进群”的页面。 */
  authorizeLink(app: App): Promise<string>;
  /** 用这个人的身份把机器人拉进群：`pending` 是在等群管理员批准。没成就抛出原因。 */
  invite(app: App, userId: string, chatId: string): Promise<"joined" | "pending">;
  /** 群的内容从现在起归到这个空间。 */
  bind(app: App, chatId: string, spaceId: string): unknown;
  /** 由机器人建一个群，`userId` 当群主。`key` 相同的只建一个。 */
  create(app: App, userId: string, name: string, key: string): Promise<{ chatId: string; name: string }>;
};

declare module "../modules/extension-points.ts" {
  interface ExtensionPoints {
    botInvites: BotInvites;
    itemNoticeDraft: (ctx: ToolContext, noticeId: string, args: { chat_id: string; text: string; mentions?: string[] }) => Promise<string>;
    /** 主机器人进了一个群。`by` 是把它拉进来的成员，认不出时为 null。 */
    botJoined: (app: App, channel: string, chatId: string, by: string | null) => Promise<void>;
  }
}

export const botInvitesOf = (channel: string) => extensions("botInvites").find(h => h.channel === channel) ?? null;
export async function botJoined(app: App, channel: string, chatId: string, by: string | null) {
  for (const handler of extensions("botJoined")) await handler(app, channel, chatId, by);
}
