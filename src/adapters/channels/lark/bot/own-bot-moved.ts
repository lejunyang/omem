import type { App } from "../../../../core/app.ts";
import { now } from "../../../../core/util.ts";
import { chatSettings, setChatSettings } from "../../../../kernel/agent/session/threads.ts";
import { botJoined } from "../../../../kernel/channels/bot-invites.ts";
import { forgetChatBots } from "../identity/forward-group.ts";
import { larkUser, type BotRef } from "./lark-bots.ts";

/**
 * 机器人进了或被移出一个群。移出记在会话设置里，之后不再自动进（context/items/tracking/groups/join.ts）；
 * 人把它拉回来就清掉。只管主机器人：自动进群拉的只有它。
 */
export async function ownBotMoved(app: App, bot: BotRef, data: { chat_id?: string; operator_id?: { open_id?: string; user_id?: string } }, inside: boolean) {
  const chatId = data.chat_id;
  if (bot !== "main" || !chatId) return {};
  forgetChatBots(chatId);
  if (!inside) await setChatSettings(app, "lark", chatId, { botRemovedAt: now() });
  else if ((await chatSettings(app, "lark", chatId)).botRemovedAt) await setChatSettings(app, "lark", chatId, { botRemovedAt: undefined });
  if (inside) await botJoined(app, "lark", chatId, await larkUser(app, data.operator_id ?? {}, bot)).catch(e => console.warn(`[omem] 机器人进群之后没处理完：${(e as Error).message}`));
  return {};
}
