import { HttpError } from "../../../../core/util.ts";
import { extend } from "../../../../kernel/modules/extension-points.ts";
import { botInvitesOf } from "../../../../kernel/channels/bot-invites.ts";
import { channelOf } from "../../../../kernel/channels/registry.ts";
import { can, isOwner } from "../../../../kernel/identity/permissions.ts";
import { findConnection } from "../../../../kernel/identity/vault.ts";
import { digest } from "../../../../kernel/agent/commands/operation-policy.ts";
import { asLarkUser, canActOnLark } from "../auth/lark-user.ts";
import { larkConfig } from "../module/config.ts";
import { featureGate, commandFeature } from "../tools/documents.ts";
import { normalizedInvites } from "../tools/invites.ts";
import { liveMessage } from "../messages/chat-actions.ts";
import type { InviteSpec } from "../identity/lark-invite.ts";

extend("lark", "cardChannelReview", async (ctx, { tool, args }) => {
  const { app, userId } = ctx;
  const owner = await isOwner(app, userId);
  const scoped = (chat: unknown) => {
    if (typeof chat !== "string" || !/^oc_[\w-]+$/.test(chat) || !ctx.larkChats?.includes(chat))
      throw new HttpError(403, "只能操作这张卡片关联的群，请提供准确的 chat_id");
    return chat;
  };
  if (tool === "lark_doc_update") {
    const docs = await import("../docs/lark-doc-write.ts");
    docs.checkUpdate({ ...args, blockId: args.block_id, startBlockId: args.start_block_id, endBlockId: args.end_block_id,
      srcBlockIds: args.src_block_ids, revisionId: args.revision_id } as import("../docs/lark-doc-write.ts").UpdateInput);
  }
  if (tool.startsWith("lark_doc_") && args.identity !== "bot" || tool === "lark_write") {
    const feature = tool === "lark_write" ? commandFeature(args.command as string[], true) : "doc-write";
    await featureGate(ctx, feature);
    if (!owner && !await canActOnLark(app, userId)) throw new HttpError(403, "需要本人先连接飞书");
    const account = owner ? userId : (await findConnection(app, userId, "lark"))?.accountId;
    return asLarkUser(app, userId, async () => {
      if (tool === "lark_write") {
        const cli = await import("../lark-cli-tools.ts");
        const command = args.command as string[];
        const path = await cli.checkWrite(command);
        const target = await cli.writeTarget(app, command, args.target as string | undefined);
        cli.checkTouches(command, target);
        return { effect: `修改 ${target.label} · ${path.join(" ")}`, binding: digest([account, target.key]), identity: "你的飞书账号" };
      }
      const docs = await import("../docs/lark-doc-write.ts");
      const source = args.doc ? await docs.docPlace(app, String(args.doc)) : null;
      const doc = source && [source.objType, source.objToken];
      if (tool === "lark_doc_create" || tool === "lark_doc_move" || tool === "lark_doc_copy") {
        const place = await docs.placeFor(app, (args.parent ?? args.target) as string | undefined);
        return { effect: `${tool === "lark_doc_create" ? "新建" : tool === "lark_doc_copy" ? "复制" : "移动"}文档到${place.label}`,
          binding: digest([account, doc, place]), identity: "你的飞书账号" };
      }
      return { effect: `编辑文档 · ${args.command}`, binding: digest([account, doc]), identity: "你的飞书账号" };
    }, ctx.runId);
  }
  const config = larkConfig(app);
  const binding = config.appId;
  if (!config.enabled || !binding) throw new HttpError(400, "主机器人未启用");
  const identity = "飞书主机器人";
  if (tool === "lark_doc_update") {
    if (args.command === "overwrite") throw new HttpError(400, "机器人不能整篇覆盖文档");
    return { effect: "编辑共享文档", identity, binding };
  }
  if (tool === "lark_invite" || tool === "lark_chat_create") {
    if (!owner) throw new HttpError(403, "成员请在自己的会话里确认群邀请");
    const inv = await import("../identity/lark-invite.ts");
    return asLarkUser(app, userId, async () => {
      if (tool === "lark_invite") {
        const list = args.invites as InviteSpec[];
        for (const i of list) scoped(i.chat_id);
        if (list.some(i => !i.people?.length && !i.bots?.length)) throw new HttpError(400, "邀请名单为空");
        const resolved = await inv.resolveInvites(app, list, []);
        return { effect: resolved.map(i => `邀请${[...i.people, ...i.bots].map(p => p.name).join("、")}进「${i.chatName}」`).join("，"),
          identity: "机器人或你的飞书账号", binding, args: normalizedInvites(resolved, String(args.reason)) };
      }
      const people = args.people as string[];
      if (!people.length) throw new HttpError(400, "新群必须指定成员");
      const group = await inv.resolveNewChat(app, { name: String(args.name), people, bots: args.bots as string[] | undefined }, userId, "main", "cli");
      return { effect: `建群并邀请${[...group.people, ...group.bots].map(p => p.name).join("、")}`, identity, binding,
        args: { people: group.people.map(p => p.openId), bots: group.bots.map(b => b.appId) } };
    }, ctx.runId);
  }
  const chat = scoped(args.chat_id);
  const channel = channelOf(app, "lark");
  const group = await channel?.chat?.(chat);
  if (!group?.name || group.kind !== "group" || !await channel?.inChat?.(chat)) throw new HttpError(400, "无法核实群名和机器人权限，请先邀请机器人或使用事项 send");
  if (tool === "set_chat_watch") {
    for (const id of (args.chats as string[] ?? [])) {
      if (!await channel?.inChat?.(scoped(id))) throw new HttpError(400, "机器人还没有加入全部关注群");
    }
    if (args.context || args.item) throw new HttpError(400, "请用明确的群列表设置关注");
    return { effect: `设置「${group.name}」的关注`, identity: "你的账号", binding };
  }
  if (tool === "lark_chat_manage") {
    const rename = args.action === "rename";
    if (!await can(app, userId, rename ? "lark.rename" : "lark.pin")) throw new HttpError(403, "没有这项群管理权限");
    if (rename ? !args.name || args.message_id : !args.message_id || args.name || !await liveMessage("main", chat, String(args.message_id)))
      throw new HttpError(400, "群管理操作缺少明确的目标");
    return { effect: `管理「${group.name}」· ${args.action}`, identity, binding };
  }
  if (args.user_id || args.reply_to || args.only_to || args.urgent || args.message_id || args.raw_card || args.in_thread)
    throw new HttpError(400, "卡片确认只允许发到已核实的群，不能更换对象、加急或更新原卡");
  if (tool === "request_command_approval") {
    if (!args.commands && !args.command) throw new HttpError(400, "缺少待审批的命令");
    return { effect: `在「${group.name}」发起审批，命令仍由指定人批准`, identity, binding };
  }
  if (tool === "lark_send" && (!args.text === !args.markdown) || tool === "lark_card" && !(args.blocks as unknown[] | undefined)?.length || /<\s*at\b/i.test(JSON.stringify(args)))
    throw new HttpError(400, "请指定一份完整消息，@ 人只用 mentions");
  const port = botInvitesOf("lark")?.notice;
  if (!port) throw new HttpError(400, "机器人不能核实接收人");
  const mentions = await port.mentions(app, chat, (args.mentions ?? []) as string[]);
  const ids = mentions.map(m => m.id);
  await port.verify(chat, ids);
  return { effect: `发到「${group.name}」${mentions.map(m => " @" + m.name).join("")}`, identity, binding, args: { mentions: ids } };
});
