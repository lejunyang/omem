import type { App } from "../../../../core/app.ts";
import { one } from "../../../../core/db.ts";
import { seqFlatMap } from "../../../../core/seq.ts";
import { nameForOthers } from "../../../../core/users.ts";
import { HttpError } from "../../../../core/util.ts";
import { isOwner } from "../../../../kernel/identity/permissions.ts";
import { larkClientFor, larkOwnerOpenId } from "../messages/lark-send.ts";
import { larkOpenIdOf } from "./open-id.ts";

export async function cardIds(app: App, userId: string, bot: string | null) {
  const openId = await isOwner(app, userId) ? larkOwnerOpenId(app, "main") : await larkOpenIdOf(app, userId);
  if (!openId) return;
  const larkUser = (await one<{ id: string }>(app.db, "select user_id id from lark_people where bot_open_id = ? and user_id is not null limit 1", openId))?.id;
  return { lark: !bot || bot === "main" ? openId : larkUser, larkIds: [openId, ...(larkUser ? [larkUser] : [])] };
}

export async function groupApprovers(app: App, chatId: string, bot: string | null, users: string[]) {
  const people = await seqFlatMap(users, async userId => {
    const ids = await cardIds(app, userId, bot);
    return ids?.lark ? [{ userId, name: await nameForOthers(app, userId), lark: ids.lark, larkIds: ids.larkIds }] : [];
  });
  if (!people.length) return [];
  // 主机器人的 open_id 只在自己的应用里有效，其他机器人按租户内的 user_id 查群成员。
  const client = larkClientFor(bot ?? "main");
  const type = !bot || bot === "main" ? "open_id" : "user_id";
  const members = new Set<string>();
  let token: string | undefined;
  const seen = new Set<string>();
  do {
    const page = await client.im.chatMembers.get({ path: { chat_id: chatId },
      params: { member_id_type: type, page_size: 100, page_token: token } });
    if (page.code || page.data.trigger_security_conf_limit) throw new HttpError(400, "无法确认审批人所在的群");
    for (const m of page.data.items ?? []) members.add(m.member_id);
    token = page.data.has_more ? page.data.page_token : undefined;
    if (token && seen.has(token)) throw new HttpError(400, "群成员名单分页重复");
    if (token) seen.add(token);
  } while (token);
  return people.filter(p => members.has(p.lark));
}
