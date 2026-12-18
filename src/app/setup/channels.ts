import { checkbox, input } from "@inquirer/prompts";
import type { App } from "../../core/app.ts";
import { enabledModules } from "../../kernel/modules/host.ts";
import { out } from "./output.ts";

export async function setupChannelsSection(app: App) {
  const config = app.config;
  const extra = [];
  for (const module of enabledModules()) {
    if (module.channelSetup) extra.push({ id: module.id, ...(await module.channelSetup(app, out)) });
  }
  const which = await checkbox({
    message: "要接入的渠道",
    choices: [
      ...extra.map((channel) => ({ value: channel.id, name: channel.label, checked: channel.enabled })),
      { value: "telegram", name: "Telegram 机器人（私聊、群、论坛话题）", checked: config.telegram.enabled },
      { value: "onebot", name: "QQ / 微信（OneBot v11 桥，如 NapCat、LLOneBot）", checked: config.onebot.enabled },
    ],
  });
  config.telegram.enabled = which.includes("telegram");
  config.onebot.enabled = which.includes("onebot");
  for (const channel of extra) await channel.configure(which.includes(channel.id));
  if (config.telegram.enabled) {
    config.telegram.ownerChatId = (await input({ message: "你的 Telegram 用户 id（留空则私聊机器人时告诉你）", default: config.telegram.ownerChatId ?? "" })) || undefined;
    out(`  Bot token 放在环境变量 ${config.telegram.tokenEnv}。群里用 @机器人 或回复它；论坛群的每个话题各自是一个会话。`);
  }
  if (config.onebot.enabled) {
    config.onebot.url = await input({ message: "OneBot 正向 WebSocket 地址", default: config.onebot.url ?? "ws://127.0.0.1:3001" });
    config.onebot.name = await input({ message: "显示名（QQ / 微信）", default: config.onebot.name });
    config.onebot.ownerUserId = (await input({ message: "你的账号 id（留空则私聊时告诉你）", default: config.onebot.ownerUserId ?? "" })) || undefined;
  }
  return true;
}
