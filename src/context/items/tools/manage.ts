import { z } from "zod";
import { moduleDef } from "../../../kernel/tools/registry.ts";
import { assignedToolInput, syncAssigned, assignedInput } from "../members/assigned-sweep.ts";
import { refs } from "../../../kernel/tools/refs.ts";
import { requireItem } from "../access.ts";
import { inScope, runThread } from "../../../kernel/tools/scope.ts";
import { HttpError } from "../../../core/util.ts";
import { validateItemRefs } from "../work/evidence.ts";
import { upsertItem } from "../store.ts";
import { one, all } from "../../../core/db.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { can, canReadRun } from "../../../kernel/identity/permissions.ts";
import { runUser } from "../../../kernel/identity/run-subjects.ts";
import { canRead } from "../../../kernel/tools/scope.ts";

// The items module's tools (src/context/items/module.ts): in the registry only while it is on.
const def = moduleDef("items");

export function registerItemSyncTool() {
  def({
    name: "sync_assigned_item",
    description: "本人启用的指派清点规则专用：list 分页列已追踪的对象；save 按平台实例与稳定对象键幂等同步本人指派事项。只凭已核对的状态和期限写入 omem，不操作外部平台。",
    write: true,
    schema: assignedToolInput,
    handler: async (ctx, a) => JSON.stringify(await syncAssigned(ctx.app, assignedInput.parse(a), ctx)),
  });
}

export function registerSettleItemsTool() {
  def({
    name: "settle_items",
    description:
      "事项收尾：对任务里列出的每个事项给出结论。done：本人或别人已经把这件事办了（回复了、给了结论、发了结果）；cancelled：本人说了不做、不用管了，或这件事已经不成立；keep：还没办完、看不出来、或只是表示收到（带 evidence 时会把依据记成一条新进展，期限从它重新算）；later：该留着、但现在没人推、优先级低，先放着以后再说（不提醒，放很久没有进展才过期）。每条写一句理由，并在 evidence 里给出依据的那几行（src:…#L…）。",
    write: true,
    schema: z.object({
      verdicts: z.array(
        z.object({
          item_id: z.string(),
          verdict: z.enum(["done", "cancelled", "keep", "later"]),
          reason: z.string().describe("一句话：本人做了什么、说了什么，所以判断为…"),
          evidence: refs,
        }),
      ),
    }),
    handler: async (ctx, a) => {
      const out: string[] = [];
      for (const v of a.verdicts) {
        try {
          const item = await requireItem(ctx.app, v.item_id, ctx.userId, "write");
          await inScope(ctx, item.spaceId, "事项");
          if (item.userId !== ctx.userId) throw new HttpError(403, "不能修改他人的事项");
          if (["done", "cancelled", "expired"].includes(item.status)) {
            out.push(`${item.id} 已经是 ${item.status}，跳过`);
            continue;
          }
          const evidence = (v.evidence ?? []).filter((r) => r.startsWith("src:") || r.startsWith("msg:"));
          await validateItemRefs(ctx.app, evidence, ctx.userId, ctx.spaces, await runThread(ctx));
          const reason = v.reason.trim().replace(/[。.!！\s]+$/, "");
          if (v.verdict === "keep") {
            // New evidence is progress: its period starts again. Without any, nothing changes (it expires as scheduled).
            if (evidence.length) await upsertItem(ctx.app, item.id, { note: `还有后续：${reason}`, sourceRefs: evidence }, ctx.actor, ctx.runId ?? undefined);
            out.push(`${item.id} 保持打开${evidence.length ? "（记了一条新进展）" : ""}`);
            continue;
          }
          if (v.verdict === "later") {
            if (item.status === "candidate") { out.push(`${item.id} 是助手自己跟着的事，不用放着：没有动静会自己放下`); continue; }
            if (item.status !== "snoozed") await upsertItem(ctx.app, item.id, { status: "snoozed", note: `先放着以后再说：${reason}。不提醒；很久没有新进展才会过期，事项页上随时能拿回来。` }, ctx.actor, ctx.runId ?? undefined);
            out.push(`${item.id} → 先放着`);
            continue;
          }
          await upsertItem(ctx.app, item.id, { status: v.verdict, note: `${v.verdict === "done" ? "推断已处理" : "推断不再需要"}：${reason}。不对的话在事项页恢复。`, sourceRefs: evidence }, ctx.actor, ctx.runId ?? undefined);
          out.push(`${item.id} → ${v.verdict}`);
        } catch (e) {
          out.push(`${v.item_id} 失败：${(e as Error).message}`);
        }
      }
      return out.join("\n");
    },
  });
}

async function checkRepairItem(ctx: ToolContext, id: string, permission: "items.notifications.view" | "items.repairs.view") {
  const item = await requireItem(ctx.app, id, ctx.userId, "read");
  if (item.userId !== ctx.userId || !await canRead(ctx, item.spaceId) || !await can(ctx.app, ctx.userId, permission, item.spaceId))
    throw new HttpError(404, "事项不存在");
}

export function registerItemRepairTools() {
  def({
    name: "inspect_item_notification",
    readsOwnerData: true,
    description: "本人主助手在修复前读取通知持久化上下文及其全部飞书交互记录，核对卡片与 payload 的关联。只读，不刷新卡片。",
    schema: z.object({ notification_id: z.string() }),
    handler: async (ctx, a) => {
      if (ctx.spec || (ctx.role && ctx.role !== "assistant")) throw new HttpError(403, "维护仅限主助手");
      const notification = await one<{ context: string }>(ctx.app.db, "select * from notifications where id=? and user_id=?", a.notification_id, ctx.userId);
      if (!notification) throw new HttpError(404, "通知不存在");
      const info = JSON.parse(notification.context);
      if (!info.entityId || !await can(ctx.app, ctx.userId, "notifications.view")) throw new HttpError(404, "事项通知不存在");
      await checkRepairItem(ctx, info.entityId, "items.notifications.view");
      if (info.sourceRefs?.length) await validateItemRefs(ctx.app, info.sourceRefs, ctx.userId, ctx.spaces);
      const interactions = await all(ctx.app.db, "select * from card_interactions where json_extract(payload,'$.notificationId')=? and json_extract(payload,'$.itemId')=?", a.notification_id, info.entityId);
      return JSON.stringify({ notification, interactions });
    },
  });

  def({
    name: "read_item_repair",
    readsOwnerData: true,
    write: false,
    description: "本人主助手查看事项维护审计和修复前快照。",
    schema: z.object({ repair_id: z.string() }),
    handler: async (ctx, a) => {
      if (ctx.spec || (ctx.role && ctx.role !== "assistant")) throw new HttpError(403, "维护仅限主助手");
      const audit = await one<{ snapshot: string }>(ctx.app.db, "select * from item_repairs where id=? and user_id=?", a.repair_id, ctx.userId);
      if (!audit) throw new HttpError(404, "审计不存在");
      const snapshot = JSON.parse(audit.snapshot);
      const ids = snapshot.operation === "refresh-card" ? [snapshot.interaction?.payload?.itemId] : [snapshot.from?.id, snapshot.to?.id];
      for (const id of ids) {
        if (!id) throw new HttpError(404, "修复记录缺少事项");
        await checkRepairItem(ctx, id, "items.repairs.view");
      }
      if (snapshot.run && (await runUser(ctx.app, snapshot.run.id) !== ctx.userId || !await canReadRun(ctx.app, ctx.userId, snapshot.run.id)
          || (snapshot.run.spaceId && !await canRead(ctx, snapshot.run.spaceId)))) throw new HttpError(404, "关联运行不可读");
      for (const item of [snapshot.from, snapshot.to]) if (item?.sourceRefs?.length)
        await validateItemRefs(ctx.app, item.sourceRefs, ctx.userId, ctx.spaces);
      return JSON.stringify(audit);
    },
  });
}

// Registered when loaded (src/app/module-code.ts), in the order the core had them.
registerItemSyncTool();
registerSettleItemsTool();
registerItemRepairTools();
