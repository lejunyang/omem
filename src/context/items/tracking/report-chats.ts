import { seqFilter } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { HttpError } from "../../../core/util.ts";
import { channelOf } from "../../../kernel/channels/registry.ts";
import { chatBinding } from "../../../kernel/identity/capture-space.ts";
import { readerChats } from "../../../kernel/identity/chat-readers.ts";
import { isOwner } from "../../../kernel/identity/permissions.ts";
import { trackingOf } from "./settings.ts";

/** 需求群和推送到的群都在这个渠道上。 */
export const CHANNEL = "lark";

/** 这个人能不能看到一个群的名字：实例主人都能；别人看得到自己也在里面的，和已经归到这个空间的。 */
export async function seesGroup(app: App, spaceId: string, viewer: string) {
  const mine = await isOwner(app, viewer) ? null : await readerChats(app, viewer);
  return async (chatId: string) => !mine || mine.has(chatId) || await chatBinding(app, CHANNEL, chatId) === spaceId;
}

/**
 * 推送到哪个群（docs/v2/loops/team-tracking.md 第 7 节）：只能从机器人在里面的群里选，再按 seesGroup 过一遍，
 * 他看不到的群连名字都不给。
 */
async function groupsFor(app: App, spaceId: string, viewer: string) {
  const groups = await channelOf(app, CHANNEL)?.groups?.();
  if (!groups) return null;
  const sees = await seesGroup(app, spaceId, viewer);
  return { ids: new Set(groups.map(g => g.id)), choices: await seqFilter(groups, g => sees(g.id)) };
}

/** `current` 是现在选的群：`hidden` 是别人选的、他看不到的群，`gone` 是机器人已经不在里面了。没接飞书时整个为 null。 */
export async function reportChats(app: App, spaceId: string, viewer: string) {
  const groups = await groupsFor(app, spaceId, viewer), { chatId } = (await trackingOf(app, spaceId)).report;
  if (!groups) return null;
  return {
    choices: groups.choices.sort((a, b) => a.name.localeCompare(b.name, "zh")),
    current: chatId && { id: chatId, state: !groups.ids.has(chatId) ? "gone" as const : groups.choices.some(g => g.id === chatId) ? "ok" as const : "hidden" as const },
  };
}

export async function requireReportChat(app: App, spaceId: string, viewer: string, chatId: string) {
  if (!(await groupsFor(app, spaceId, viewer))?.choices.some(g => g.id === chatId)) throw new HttpError(403, "只能选机器人在里面、你也在里面或者已经归到这个空间的群");
}
