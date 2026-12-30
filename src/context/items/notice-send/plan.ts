import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { activeUser, canWrite, listUsers, nameForOthers } from "../../../core/users.ts";
import { HttpError, sameJson } from "../../../core/util.ts";
import { chatSettings } from "../../../kernel/agent/session/threads.ts";
import { chatName } from "../../../kernel/agent/run/run-scope.ts";
import { noticeChats } from "../notice-actions.ts";
import type { NoticeSend } from "../../../kernel/asks/notify.ts";
import { botInvitesOf } from "../../../kernel/channels/bot-invites.ts";
import { channelOf } from "../../../kernel/channels/registry.ts";
import { readerChats } from "../../../kernel/identity/chat-readers.ts";
import { selfAssist } from "../../../kernel/identity/member-assist.ts";
import { can, isOwner } from "../../../kernel/identity/permissions.ts";
import { extensions } from "../../../kernel/modules/extension-points.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { getItem, isClosed, type Item } from "../store.ts";
import { validateItemRefs } from "../work/evidence.ts";
import { groupsOf, stillOpen } from "../tracking/groups/find.ts";
import { today, traceOf } from "../tracking/groups/state.ts";
import { trackingOf } from "../tracking/settings.ts";

type Args = { chat_id: string; text: string; mentions?: string[] };
declare module "../../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints {
    itemNoticeTools: {
      check(ctx: ToolContext, plan: NoticeSend): Promise<Args>;
      send(ctx: ToolContext, args: Args): Promise<{ text: string; isError: boolean }>;
    };
  }
}

// Consent in the account settings covers tracked requirement groups only. Elsewhere ask once.
async function inviter(app: App, item: Item, chat: string, port: NonNullable<ReturnType<typeof botInvitesOf>>) {
  if ((await chatSettings(app, "lark", chat)).botRemovedAt) throw new HttpError(409, "机器人曾被移出，先请群管理员邀请它");
  const trace = await traceOf(app, chat);
  if (trace?.state === "pending") throw new HttpError(409, "已在等群管理员同意机器人进群");
  const self = await port.look(app, item.userId, chat);
  if (self && await port.mayInvite(app, item.userId))
    return { name: self.name, invite: { user: item.userId, name: "你", mode: "self" as const, external: self.external } };
  const tracking = moduleEnabled("tracking") && (await trackingOf(app, item.spaceId)).join;
  const requirement = tracking && tracking.enabled && await stillOpen(app, item) && (await groupsOf(app, item)).some(g => g.id === chat);
  const day = requirement ? await today(app, item.spaceId) : null;
  let ask: NoticeSend["invite"], needsAccess: NoticeSend["invite"];
  for (const u of await listUsers(app)) {
    if (u.id === item.userId || u.kind !== "person" || !activeUser(u) || trace?.declined?.includes(u.id)
      || !await can(app, u.id, "space.read", item.spaceId) || !(await readerChats(app, u.id, { fresh: true })).has(chat)) continue;
    const name = await nameForOthers(app, u.id);
    if (!await port.mayInvite(app, u.id)) {
      needsAccess ??= { user: u.id, name, mode: "ask", external: true };
      continue;
    }
    if (tracking && day && day.joined < tracking.perDay && !day.failed(chat, u.id) && trace?.external !== "no" && (await selfAssist(app, u.id)).joinGroups) {
      const seen = await port.look(app, u.id, chat);
      if (seen && !seen.external) return { name: seen.name, invite: { user: u.id, name, mode: "tracking" as const, external: false } };
    }
    ask ??= { user: u.id, name, mode: "ask", external: true };
  }
  ask ??= needsAccess;
  if (!ask) throw new HttpError(409, "机器人不在群里，找不到能代拉的群成员。请先在群里邀请机器人");
  return { name: await chatName(app, chat), invite: ask };
}

export async function prepareSend(app: App, userId: string, itemId: string, refs: string[], args: Args, runId: string | null = null, approved?: NoticeSend) {
  const item = await getItem(app, itemId);
  if (item.userId !== userId || !await isOwner(app, userId) || !await canWrite(app, userId, item.spaceId) || isClosed(item.status))
    throw new HttpError(403, "只能为本人仍在跟进的事项发群提醒");
  const chat = args.chat_id;
  if (!/^oc_[\w-]+$/.test(chat) || refs.some(r => !item.sourceRefs.includes(r)) || !(await noticeChats(app, refs)).includes(chat))
    throw new HttpError(403, "群提醒只能发到这次事项通知引用的群，请在 source_refs 引用目标群消息");
  await validateItemRefs(app, refs, userId);
  if (!args.text.trim() || args.text.length > 1500 || /<\s*at\b|\b(?:src|mem|msg|run|wiki):/i.test(args.text) || (args.mentions?.length ?? 0) > 10)
    throw new HttpError(400, "群提醒用 1 到 1500 字的纯文本和公开链接，@ 对象放 mentions，最多 10 位");
  const port = botInvitesOf("lark"), channel = channelOf(app, "lark"), tools = extensions("itemNoticeTools")[0];
  const bot = port?.notice?.appId(app);
  if (!port?.notice || !channel?.inChat || !bot || !tools) throw new HttpError(409, "飞书机器人或事项模块不可用");
  const inside = await channel.inChat(chat);
  if (inside == null) throw new HttpError(409, "暂时无法确认机器人是否在群里");
  const info = inside ? await channel.chat?.(chat) : null;
  if (inside && info?.kind !== "group") throw new HttpError(409, "无法确认目标是群聊");
  const joining = inside ? null : await inviter(app, item, chat, port);
  const name = info?.name || joining?.name;
  if (!name || name === chat) throw new HttpError(409, "查不到目标群名，不能确认发送");
  const mentions = await port.notice.mentions(app, inside ? chat : null, args.mentions ?? []);
  const plan: NoticeSend = { chat, name, bot, text: args.text, mentions, ...(joining && { invite: joining.invite }) };
  if (approved && (approved.bot !== bot || approved.name !== name || (joining && !sameJson(approved.invite, plan.invite))
    || !sameJson(approved.mentions, mentions))) throw new HttpError(409, "群、机器人、代拉身份或 @ 对象已变化，请重新确认");
  const ctx: ToolContext = { app, userId, runId, role: "assistant", actor: "agent", spaceId: item.spaceId, spaces: [item.spaceId],
    writable: [item.spaceId], tools: new Set(["lark_send"]), larkChats: [chat], larkBot: "main", larkDraft: false };
  const send = await tools.check(ctx, plan);
  if (inside) await port.notice.verify(chat, send.mentions ?? []);
  return { plan, ctx, send, tools, port, channel, item };
}

// A free-form follow-up may only propose a new, fully specified card. It never inherits approval.
export async function draftNoticeSend(ctx: ToolContext, noticeId: string, args: Args) {
  const row = await one<{ context: string }>(ctx.app.db, "select context from notifications where id=? and user_id=?", noticeId, ctx.userId);
  const n = row && JSON.parse(row.context);
  if (!n?.entityId || !ctx.runId || n.feedback?.runId !== ctx.runId) throw new HttpError(403, "原提醒和本次运行不匹配");
  const { plan } = await prepareSend(ctx.app, ctx.userId, n.entityId, n.sourceRefs ?? [], args);
  const { notify } = await import("../../../kernel/asks/notify.ts");
  await notify(ctx.app, { userId: ctx.userId, entity: "item", entityId: n.entityId, sourceRefs: n.sourceRefs, runId: ctx.runId,
    need: "decide", title: "群提醒待确认", ask: "按这份文案提醒群里的人吗？", body: "", graceDone: true, replaces: noticeId, waited: true,
    options: [{ label: "确认发送", send: plan }, { label: "不发" }] });
  return "已提交群提醒草稿，等本人确认。还没有邀请机器人或发送消息。";
}
