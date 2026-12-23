import { createHash } from "node:crypto";
import type {} from "../../../../kernel/channels/bot-invites.ts";
import { extend } from "../../../../kernel/modules/extension-points.ts";
import { asLarkUser } from "../auth/lark-user.ts";
import { inviteLink, mayInvite, personView } from "../bot/lark-message-action.ts";
import { addOwnBot, createChatAsBot, resolveNewChat } from "../identity/lark-invite.ts";
import { setChatSpace } from "../personal/chats.ts";

/** 自动进需求群（context/items/tracking/groups/）在飞书上怎么做；谁能被用来拉、什么时候拉都由那边定。 */
extend("lark", "botInvites", {
  channel: "lark",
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
