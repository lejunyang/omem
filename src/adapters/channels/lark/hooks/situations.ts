import { seqSome } from "../../../../core/seq.ts";
import { extend } from "../../../../kernel/modules/extension-points.ts";
import type {} from "../../../../kernel/channels/points.ts";
import { broadcast } from "../../../../loops/situations/channel-points.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { readerChats } from "../../../../kernel/identity/chat-readers.ts";
import { chatName } from "../../../../kernel/agent/run/run-scope.ts";
import { larkUser } from "../bot/lark-bots.ts";
import type { App } from "../../../../core/app.ts";
import { all, one, dbTurn } from "../../../../core/db.ts";
import { identitiesOf } from "../../../../core/users.ts";
import { HttpError, json } from "../../../../core/util.ts";
import { withBot } from "../bot-context.ts";
import { larkMainIds } from "../identity/open-id.ts";
import { botAddFailure, larkBotInfo, larkClientFor } from "../messages/lark-send.ts";
import { resolveMention } from "../identity/lark-people.ts";
import { guestFollow } from "../bot/guest-follow.ts";

/** The people a stored message @-s, and whether the owner (in either id space) or the bot is among them. */
async function mentioned(app: App, stored: string) {
  const mentions = json<{ id: string | { open_id?: string } }[]>(stored, [])
    .map(x => typeof x.id === "string" ? x.id : x.id?.open_id).filter((id): id is string => !!id);
  const { ownerOpenId, appId } = larkMainIds(app);
  const own = ownerOpenId && await one<{ cli: string | null }>(app.db, "select cli_open_id cli from lark_people where bot_open_id=?", ownerOpenId);
  const bot = larkBotInfo("main")?.openId;
  return { mentions, mentionsOwner: mentions.some(id => id === ownerOpenId || (!!own && id === own.cli)),
    mentionsBot: mentions.some(id => id === bot || id === appId) };
}

extend("lark", "guestIdentity", {
  channel: "lark",
  userOf: (app, senderId, bot) => larkUser(app, { open_id: senderId }, bot),
});

// Binding a situation's group reads it through lark-cli with the login the call runs under; only the host's own account gets here.
extend("lark", "situationChats", {
  channel: "lark",
  async audience(app, chatId, messageId) {
    const m = await one<{ mentions: string; sender_kind: string; senderId: string | null; topicId: string | null; parentId: string | null; at: number }>(app.db,
      "select mentions,sender_kind,sender_id senderId,thread_id topicId,parent_id parentId,create_ms at from lark_messages where chat_id=? and message_id=?", chatId, messageId);
    if (!m || m.sender_kind === "app" || m.sender_kind === "system") return null;
    return { ...await mentioned(app, m.mentions), fromOwner: m.sender_kind === "owner", senderId: m.senderId, topicId: m.topicId, parentId: m.parentId, at: m.at };
  },
  async recipient(app, id, source) {
    const { appId, ownerOpenId } = larkMainIds(app);
    if (!appId || !id.startsWith("ou_") || id === ownerOpenId) return null;
    // Both open_id columns are unique. Never join on display name or email.
    const mapped = source === "capture" ? await one<{ bot: string | null }>(app.db,
      "select bot_open_id bot from lark_people where cli_open_id=?", id) : null;
    const address = mapped ? mapped.bot : id;
    if (!address?.startsWith("ou_") || address === ownerOpenId) return null;
    const userId = await larkUser(app, { open_id: address }, "main");
    if (!userId) return null;
    // A historical automatic name-only match also resolves via larkUser. It is not verified.
    const ids = (await identitiesOf(app, userId)).filter(i => i.channel === "lark" && i.kind === "alias" && (i.app_id || appId) === appId);
    if (ids.length !== 1 || ids[0].external_id !== address || !ids[0].verified_at) return null;
    const person = await one<{ cli: string | null; user: string | null }>(app.db,
      "select cli_open_id cli,user_id user from lark_people where bot_open_id=?", address);
    if (address !== id && person?.cli !== id) return null;
    return { userId, address, aliases: [...new Set([id, address, person?.cli, person?.user].filter((v): v is string => !!v))] };
  },
  async firstInTopic(app, chatId, topicId, since, until) {
    return (await one<{ id: string }>(app.db, `select message_id id from lark_messages
      where chat_id=? and create_ms>=? and create_ms<=? and thread_id=? order by create_ms,message_id limit 1`,
      chatId, since, until, topicId))?.id;
  },
  async lastExchange(app, chatId, senderId, since, at) {
    const p = await one<{ cli: string | null; bot: string | null }>(app.db, "select cli_open_id cli,bot_open_id bot from lark_people where bot_open_id=? or cli_open_id=?", senderId, senderId);
    const self = new Set([senderId, p?.cli, p?.bot]);
    const rows = await all<{ sender_id: string | null; sender_kind: string; mentions: string; at: number }>(app.db, `select sender_id,sender_kind,mentions,create_ms at from lark_messages
      where chat_id=? and create_ms>=? and create_ms<? and thread_id is null and sender_kind<>'system' and (mentions<>'[]' or sender_kind='owner')
      order by create_ms desc,message_id desc limit 50`, chatId, since, at);
    for (const m of rows) {
      if (m.sender_kind === "owner") return { at: m.at, owner: true };
      const { mentions, mentionsOwner, mentionsBot } = await mentioned(app, m.mentions);
      const wrote = self.has(m.sender_id);
      if (!wrote && !mentions.some(id => self.has(id))) continue;
      if (mentionsOwner || mentionsBot) return { at: m.at, owner: true };
      // A bot that names only this person put them together with nobody.
      const others = mentions.some(id => !self.has(id) && !broadcast(id)) || (!wrote && m.sender_kind !== "app");
      if (others) return { at: m.at, owner: false };
    }
    return undefined;
  },
  async replied(app, chatId, topicId, after, aliases, activeSince) {
    // In a thread the member may already be handling the exchange. In a flat group
    // their earlier lines can be a different conversation entirely.
    return await seqSome(aliases, async id => !!await one(app.db, `select 1 from lark_messages where sender_id=? and chat_id=? and create_ms>?
      and (? is null or thread_id=?) limit 1`, id, chatId, topicId ? activeSince : after, topicId, topicId))
      || !!await one(app.db, `select 1 from lark_messages where chat_id=? and create_ms>? and sender_kind='owner'
        and (? is null or thread_id=?) limit 1`, chatId, after, topicId, topicId);
  },
  guest: guestFollow,
  readChat: async (app, userId, chatId) => {
    if (userId !== (await hostAccount(app)).userId) {
      if (!(await readerChats(app, userId, { fresh: true })).has(chatId)) throw new HttpError(403, "只能绑定自己已加入的群");
      return chatName(app, chatId);
    }
    const { readChat } = await import("../identity/lark-invite.ts");
    return readChat(chatId, true);
  },
  resolvePeople: async (app, people, chatId) => withBot("main", async () => Promise.all(people.map(async who => dbTurn(async () => {
    const p = await resolveMention(app, who, chatId);
    if ("all" in p || p.bot) throw new HttpError(400, "升级场景需要具体的真人");
    const known = await one<{ user_id: string | null; bot_open_id: string | null; cli_open_id: string | null }>(app.db, "select user_id,bot_open_id,cli_open_id from lark_people where user_id=? or bot_open_id=? limit 1", p.userId, p.userId);
    return { id: p.userId, name: p.name, ids: [...new Set([p.userId, known?.user_id, known?.bot_open_id, known?.cli_open_id].filter((id): id is string => !!id))] };
  })))),
  invitePeople: async function* (chatId, targets) {
    for (const type of ["open_id", "user_id"] as const) {
      const ids = targets.filter(p => p.id.startsWith("ou_") === (type === "open_id")).map(p => p.id);
      if (!ids.length) continue;
      const r = await larkClientFor("main").im.chatMembers.create({ path: { chat_id: chatId }, params: { member_id_type: type, succeed_type: 1 }, data: { id_list: ids } })
        .catch((error: unknown) => { throw new Error(botAddFailure(error)); });
      yield { code: r.code, msg: r.msg, invalidIds: r.data?.invalid_id_list, notExistedIds: r.data?.not_existed_id_list };
    }
  },
});
