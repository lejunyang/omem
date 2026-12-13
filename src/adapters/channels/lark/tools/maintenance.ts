import { z } from "zod";
import type { ToolContext } from "../../../../kernel/tools/context.ts";
import { getRun } from "../../../../kernel/agent/run/runs.ts";
import { HttpError, newId, now, sameJson } from "../../../../core/util.ts";
import { one, run } from "../../../../core/db.ts";
import { OWNER, personalSpaceId, nameForOthers } from "../../../../core/users.ts";
import { def } from "../../../../kernel/tools/registry.ts";
import { requireItem } from "../../../../context/items/access.ts";
import { inScope, codeSpace } from "../../../../kernel/tools/scope.ts";
import { validateItemRefs } from "../../../../context/items/work/evidence.ts";
import { manageSpaces } from "../../../../kernel/tools/turn.ts";
import { readerChats } from "../../../../kernel/identity/chat-readers.ts";
import { findThread } from "../../../../kernel/agent/session/threads.ts";
import { audit } from "../../../../kernel/identity/permissions.ts";

/**
 * A new item is the owner's own business. Two kinds of runs kept turning other people's into it:
 * the turn answering a colleague who asked the assistant (or the bot in a group) to do something for
 * them — the assistant's job, followed with a work file and a wake, not a to-do of the owner's — and
 * the ingest of a group the owner is not in. Telling whether the owner is in a chat needs the bot's
 * member list; when that cannot be read the item goes ahead as before.
 */
export async function notOwnersBusiness(ctx: ToolContext, refs: string[]) {
  const run = ctx.runId ? getRun(ctx.app, ctx.runId) : null;
  if (!run) return;
  const by = run.trigger?.by;
  if (run.kind === "ask" && by && by.key !== "user:owner" && (run.trigger?.via === "chat" || run.trigger?.via === "guest"))
    throw new HttpError(403, `这是${by.name}请助手做的事，不是本人的事项，不要建：要接着跟进就用 omem 的 write_file 工具写工作文件（不是后端自带的改文件工具），用 wake 回来看`);
  if (run.kind !== "ingest" || !refs.length) return;
  const chats = new Set<string>();
  for (const ref of refs) {
    const id = /^src:([A-Za-z0-9_-]+)/.exec(ref)?.[1];
    const uri = id ? one<{ uri: string }>(ctx.app.db, "select uri from sources where id = ?", id)?.uri : undefined;
    const chat = uri ? /^lark:(oc_[\w-]+)/.exec(uri)?.[1] : undefined;
    // Material other than Feishu group chats (a doc, a mail, a private chat): not decided here.
    if (!chat) return;
    chats.add(chat);
  }
  // Whose item it would be: the owner's, or a member's (their own 整理, or for_user from a group read once for everyone).
  const who = ctx.userId;
  if (who !== OWNER) {
    const { readerChats } = await import("../../../../kernel/identity/chat-readers.ts");
    const mine = readerChats(ctx.app, who);
    for (const chat of chats)
      if (mine.has(chat) || one(ctx.app.db, "select 1 from sources where space_id = ? and origin_key = ? and deleted_at is null", personalSpaceId(who), `lark:chat:${chat}`)) return;
    throw new HttpError(403, `这些消息所在的群${nameForOthers(ctx.app, who)}不在里面：别人的事不建成${nameForOthers(ctx.app, who)}的事项。有值得留下的结论写进记忆或页面`);
  }
  const { ownerInChatKnown } = await import("../bot/lark-guest.ts");
  for (const chat of chats) if ((await ownerInChatKnown(ctx.app, chat)) !== false) return;
  throw new HttpError(403, "这些消息所在的群本人不在里面：别人的事不建成本人的事项（真有人找本人，“有人找你”会单独处理）。有值得留下的结论写进记忆或页面");
}

export function registerRefreshItemNotificationTool() {
  def({
    name: "refresh_item_notification",
    description: "本人明确要求修复历史卡片时使用：按已持久化通知重新渲染原飞书卡片，按钮与 payload 指向同一事项。只更新现有卡片，不新发消息；失败保持失效，允许重试。",
    write: true,
    schema: z.object({ interaction_id: z.string(), reason: z.string().trim().min(1) }),
    handler: async (ctx, a) => {
      manageSpaces(ctx);
      if (ctx.spec || (ctx.role && ctx.role !== "assistant")) throw new HttpError(403, "维护仅限主助手");
      const { getInteraction, updateLarkCard } = await import("../messages/lark-send.ts");
      const { itemNotificationCard } = await import("../../../../context/items/item-notification.ts");
      const inter = getInteraction(ctx.app, a.interaction_id);
      if (!inter?.messageId || inter.conversationId || inter.status === "done") throw new HttpError(400, "需要未处理的独立事项通知卡片");
      if (ctx.larkChats !== null && (!inter.chatId || !ctx.larkChats?.includes(inter.chatId))) throw new HttpError(403, "本次任务不能更新此飞书会话的卡片");
      const n = one<{ id: string; at: string; title: string; body: string; link: string | null; user_id: string; context: string }>(ctx.app.db, "select * from notifications where id=?", String(inter.payload.notificationId ?? ""));
      if (!n || n.user_id !== ctx.userId) throw new HttpError(403, "通知不属于本人");
      const context = JSON.parse(n.context);
      if (!context.entityId || context.entityId !== inter.payload.itemId) throw new HttpError(409, "通知与交互关联不一致，先修复关联");
      const item = requireItem(ctx.app, context.entityId, ctx.userId, "write");
      inScope(ctx, item.spaceId, "事项卡片");
      if (item.userId !== n.user_id) throw new HttpError(403, "事项用户不匹配");
      validateItemRefs(ctx.app, context.sourceRefs ?? [], n.user_id, ctx.spaces);
      const audit = newId("ir");
      run(ctx.app.db, "insert into item_repairs(id,at,user_id,run_id,reason,snapshot) values(?,?,?,?,?,?)", audit, now(), ctx.userId, ctx.runId, a.reason, JSON.stringify({ notification: n, interaction: inter, operation: "refresh-card" }));
      run(ctx.app.db, "update card_interactions set status='expired' where id=?", inter.id);
      await updateLarkCard(inter.messageId, itemNotificationCard(ctx.app, { ...context, id: n.id, at: n.at, title: n.title, body: n.body, link: n.link, readAt: null, userId: n.user_id }));
      // A callback or another repair may have changed it while the request was in flight.
      const current = getInteraction(ctx.app, inter.id);
      if (current?.status !== "expired" || !sameJson(current.payload, inter.payload)) {
        run(ctx.app.db, "update card_interactions set status='expired' where id=?", inter.id);
        throw new HttpError(409, "交互已变化；卡片保持失效，请重试");
      }
      run(ctx.app.db, "update card_interactions set status='open' where id=?", inter.id);
      return `已刷新原卡片 ${inter.messageId}，审计 ${audit}`;
    },
  });
}

export function registerRetryCodeProgressTool() {
  def({
    name: "retry_code_progress",
    description: "重试编码交办的飞书进度投递（创建或更新失败、重试耗尽时用）。不启动编码轮次，不换工作话题，不重复创建已存在的卡片。先用 read_run 检查 codeProgress。",
    write: true,
    schema: z.object({ run_id: z.string() }),
    handler: async (ctx, a) => {
      const r = getRun(ctx.app, a.run_id);
      const chain = r.output.codeChain as import("../../../../loops/coding/tasks/code-chain.ts").CodeChain | undefined;
      if (!chain?.larkKey) throw new HttpError(400, "该运行没有飞书编码进度链");
      const latest = getRun(ctx.app, chain.lastCodeRunId!);
      for (const id of [latest.spaceId!, ...((latest.input.repos as string[] | undefined) ?? [])]) codeSpace(ctx, id);
      const thread = findThread(ctx.app, chain.conversationId);
      if (thread?.userId !== ctx.userId) throw new HttpError(403, "只能恢复本人发起的编码交办");
      const { retryCodeProgress } = await import("../cards/lark-code-progress.ts");
      return JSON.stringify(await retryCodeProgress(ctx.app, chain.askRunId));
    },
  });
}
