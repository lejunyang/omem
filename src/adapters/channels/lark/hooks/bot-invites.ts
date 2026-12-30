import { createHash } from "node:crypto";
import { seqMap } from "../../../../core/seq.ts";
import { HttpError } from "../../../../core/util.ts";
import { withBot } from "../bot-context.ts";
import { larkConfig } from "../module/config.ts";
import { larkClientFor } from "../messages/lark-send.ts";
import { resolveMention } from "../identity/lark-people.ts";
import type {} from "../../../../kernel/channels/bot-invites.ts";
import { extend } from "../../../../kernel/modules/extension-points.ts";
import { asLarkUser } from "../auth/lark-user.ts";
import { inviteLink, mayInvite, personView } from "../bot/lark-message-action.ts";
import { addOwnBot, createChatAsBot, resolveNewChat } from "../identity/lark-invite.ts";
import { setChatSpace } from "../personal/chats.ts";

/** 自动进需求群（context/items/tracking/groups/）在飞书上怎么做；谁能被用来拉、什么时候拉都由那边定。 */
extend("lark", "botInvites", {
  channel: "lark",
  notice: {
    appId: app => larkConfig(app).appId || "",
    mentions: (app, chat, names) => withBot("main", () => seqMap(names, async name => {
      const p = await resolveMention(app, name, chat);
      if ("all" in p || p.bot || !p.userId || !p.name) throw new HttpError(400, "提醒只能 @ 能核实身份的个人");
      return { name: p.name, id: p.userId };
    })),
    async verify(chat, ids) {
      for (const type of ["open_id", "user_id"] as const) {
        const missing = new Set(ids.filter(id => id.startsWith("ou_") === (type === "open_id")));
        if (!missing.size) continue;
        const seen = new Set<string>();
        let token: string | undefined;
        do {
          const page = await larkClientFor("main").im.chatMembers.get({ path: { chat_id: chat },
            params: { member_id_type: type, page_size: 100, page_token: token } });
          if (page.code || !page.data || page.data.trigger_security_conf_limit) throw new HttpError(400, "无法核对要 @ 的群成员");
          for (const m of page.data.items ?? []) missing.delete(m.member_id);
          token = page.data.has_more ? page.data.page_token : undefined;
          if (token && seen.has(token)) throw new HttpError(400, "群成员名单分页重复");
          if (token) seen.add(token);
        } while (token && missing.size);
        if (missing.size) throw new HttpError(409, "未能在目标群核实所有要 @ 的人，未发消息");
      }
    },
  },
  async look(app, userId, chatId) {
    if (!/^oc_[\w-]+$/.test(chatId)) return null;
    const seen = await personView(app, userId, chatId);
    return seen.in && (seen.kind === "group" || seen.kind === "topic") ? { name: seen.name, external: seen.external } : null;
  },
  mayInvite,
  authorizeLink: inviteLink,
  async invite(app, userId, chatId) {
    const { pending, invalid, notExisted } = await asLarkUser(app, userId, () => addOwnBot(app, chatId));
    if (pending.length) return "pending";
    if (invalid.length || notExisted.length) throw new Error("飞书没有让机器人进群，请看一下这个群的加人限制");
    return "joined";
  },
  bind: setChatSpace,
  async create(app, userId, name, key) {
    const chat = await resolveNewChat(app, { name, description: "由 omem 的机器人建的需求群", people: [] }, userId, "main", "main");
    return createChatAsBot(app, chat, { bot: "main", uuid: createHash("sha256").update(key).digest("hex").slice(0, 32), requestedBy: userId, approved: true });
  },
});
