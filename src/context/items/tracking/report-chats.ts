import type { App } from "../../../core/app.ts";
import { HttpError } from "../../../core/util.ts";
import { channelOf } from "../../../kernel/channels/registry.ts";
import { chatBinding } from "../../../kernel/identity/capture-space.ts";
import { readerChats } from "../../../kernel/identity/chat-readers.ts";
import { isOwner } from "../../../kernel/identity/permissions.ts";
import { trackingOf } from "./settings.ts";

/**
 * 推送到哪个群（docs/v2/loops/team-tracking.md 第 7 节）：只能从机器人在里面的群里选。实例主人能选全部；
 * 别人只能选自己也在里面的，和已经归到这个空间的，别的群连名字都不给他。
 */
const CHANNEL = "lark";

async function groupsFor(app: App, spaceId: string, viewer: string) {
  const groups = await channelOf(app, CHANNEL)?.groups?.();
  if (!groups) return null;
  const mine = isOwner(app, viewer) ? null : readerChats(app, viewer);
  return { ids: new Set(groups.map(g => g.id)), choices: groups.filter(g => !mine || mine.has(g.id) || chatBinding(app, CHANNEL, g.id) === spaceId) };
}

/** `current` 是现在选的群：`hidden` 是别人选的、他看不到的群，`gone` 是机器人已经不在里面了。没接飞书时整个为 null。 */
export async function reportChats(app: App, spaceId: string, viewer: string) {
  const groups = await groupsFor(app, spaceId, viewer), { chatId } = trackingOf(app, spaceId).report;
  if (!groups) return null;
  return {
    choices: groups.choices.sort((a, b) => a.name.localeCompare(b.name, "zh")),
    current: chatId && { id: chatId, state: !groups.ids.has(chatId) ? "gone" as const : groups.choices.some(g => g.id === chatId) ? "ok" as const : "hidden" as const },
  };
}

export async function requireReportChat(app: App, spaceId: string, viewer: string, chatId: string) {
  if (!(await groupsFor(app, spaceId, viewer))?.choices.some(g => g.id === chatId)) throw new HttpError(403, "只能选机器人在里面、你也在里面或者已经归到这个空间的群");
}
