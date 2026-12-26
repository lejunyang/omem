import { seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { nameForOthers } from "../../../../core/users.ts";
import { HttpError, truncate } from "../../../../core/util.ts";
import { chatSettings } from "../../../../kernel/agent/session/threads.ts";
import { botInvitesOf } from "../../../../kernel/channels/bot-invites.ts";
import { channelOf } from "../../../../kernel/channels/registry.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { itemAccess } from "../../access.ts";
import { findItem, type Item } from "../../store.ts";
import { CHANNEL, seesGroup } from "../report-chats.ts";
import { trackingOf } from "../settings.ts";
import { groupsOf, isRequirement, publicTitle, type Group } from "./find.ts";
import { fileGroup } from "./join.ts";
import { attempts, traceOf } from "./state.ts";

/** `in` 机器人在里面，`waiting` 在等人（批准、确认、点卡片），`out` 进不去或者还没进。 */
export type GroupView = { id: string; name: string | null; state: "in" | "waiting" | "out"; text: string };

/** 一件需求的群，机器人进去没有、没进是为什么。不是团队的需求、或者没接飞书时为 null。读得到这件事项的人才能看。 */
export async function itemGroups(app: App, item: Item, viewer: string): Promise<{ groups: GroupView[] } | null> {
  if (!botInvitesOf(CHANNEL) || !channelOf(app, CHANNEL)?.inChat || !await isRequirement(app, item)) return null;
  const sees = await seesGroup(app, item.spaceId, viewer);
  return { groups: await Promise.all((await groupsOf(app, item)).map(async g => ({ id: g.id, name: g.from === "ticket" || await sees(g.id) ? g.name : null, ...await stateOf(app, item, g) }))) };
}
async function stateOf(app: App, item: Item, g: Group): Promise<Pick<GroupView, "state" | "text">> {
  const inside = await channelOf(app, CHANNEL)!.inChat!(g.id), t = await traceOf(app, g.id), host = await nameForOthers(app, (await hostAccount(app)).userId);
  if (inside) return { state: "in", text: "机器人在群里" };
  if (inside === null) return { state: "out", text: "现在问不到机器人在不在这个群里" };
  if ((await chatSettings(app, CHANNEL, g.id)).botRemovedAt) return { state: "out", text: "机器人被移出过，不会再自己进去。还要它的话，在群里把它加回来" };
  if (t?.state === "pending") return { state: "waiting", text: `等群管理员批准，用的是${await nameForOthers(app, t.who)}的身份` };
  if (t?.external === "no") return { state: "out", text: `群里有外部人员，${host}没有让机器人进去` };
  if (!(await trackingOf(app, item.spaceId)).join.enabled) return { state: "out", text: "机器人不在群里。这个空间没有打开自动进群" };
  switch (t?.state) {
    case "external": return { state: "waiting", text: `群里有外部人员，等${host}确认` };
    case "asked": return { state: "waiting", text: `已经私聊请${await nameForOthers(app, t.who)}拉它进去，还没回` };
    case "later": return { state: "waiting", text: `今天已经请${await nameForOthers(app, t.who)}拉过别的群，下个工作日再问这一个` };
    case "limit": return { state: "out", text: "今天自动进群的次数用完了，明天再试" };
    case "failed": return { state: "out", text: `没拉进去：${truncate(t.error ?? "", 80)}` };
    case "nobody": return { state: "out", text: `没有人能拉：${(await trackingOf(app, item.spaceId)).join.asOwner ? `${host}不在群里` : `${host}还没有允许用他的身份`}，群里也没有同意用自己身份拉它的人` };
    case "joined": return { state: "out", text: "机器人不在群里了" };
    default: return { state: "out", text: "机器人还没进去，几分钟到一个工作日内会自己试" };
  }
}

/** 没有需求群时由机器人建一个，点的人当群主，别的人由他自己拉。 */
export async function createGroup(app: App, item: Item, userId: string) {
  const port = botInvitesOf(CHANNEL);
  if (!port || !channelOf(app, CHANNEL) || !await isRequirement(app, item)) throw new HttpError(409, "这件事不是团队的需求，或者没有接上飞书");
  if ((await groupsOf(app, item)).length) throw new HttpError(409, "这件需求已经有群了");
  const { chatId, name } = await port.create(app, userId, truncate(item.title, 60), `tracking:${item.id}`);
  await fileGroup(app, { id: chatId, name, space: item.spaceId, items: [item] });
}

/** 设置页上最近进的群，一个群只留最后一次。群名和事项只给看得到的人。 */
export async function recentJoins(app: App, spaceId: string, viewer: string) {
  const sees = await seesGroup(app, spaceId, viewer), seen = new Set<string>();
  return seqMap((await attempts(app, spaceId)).filter(a => !seen.has(a.chatId) && seen.add(a.chatId)).slice(0, 10), async a => {
    const item = await findItem(app, a.item), canOpen = !!item && await itemAccess(app, viewer, item, "read");
    return {
      at: a.at, group: await sees(a.chatId) ? a.name : null, who: { id: a.who, name: await nameForOthers(app, a.who) }, result: a.result, error: a.error ? truncate(a.error, 120) : null,
      item: item && { id: item.id, title: canOpen ? item.title : await publicTitle(app, item), canOpen, line: item.kind === "line" },
    };
  });
}
