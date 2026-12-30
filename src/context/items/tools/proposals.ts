import { privateItemTurn } from "../commitments/access.ts";
import { commitmentInput } from "../commitments/store.ts";
import { seqFilter, seqMap } from "../../../core/seq.ts";
import { z } from "zod";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { requireItem, itemScope } from "../access.ts";
import { scopeFor } from "../../../core/users.ts";
import { HttpError, now, newId } from "../../../core/util.ts";
import { writeSpace, runThread, inScope } from "../../../kernel/tools/scope.ts";
import { validateItemRefs } from "../work/evidence.ts";
import { moduleDef } from "../../../kernel/tools/registry.ts";
import { all, one, tx, run } from "../../../core/db.ts";
import { getItem, itemEvents } from "../store.ts";
import { anchorItemEvent } from "../../sources/links/cite-anchors.ts";
import { getRun, runEvents } from "../../../kernel/agent/run/runs.ts";
import { resolveItemUpdate } from "../changes/update-proposals.ts";
import { readersFor, runUser } from "../../../kernel/identity/run-subjects.ts";
import { canAccessRun } from "../../../kernel/identity/permissions.ts";

// The items module's tools (src/context/items/module.ts): in the registry only while it is on.
const def = moduleDef("items");

// A cross-space discovery never gets to change the destination item itself: the host puts the note
// and its checked references on the item's timeline, nothing else (items/update-proposals.ts).
/**
 * Progress on an item handed in by a run (propose_item_update, record_findings): only the caller's own
 * item in the spaces it may discover items in, the references checked as the caller, the current space
 * writable. Settled by items/update-proposals.ts submitItemUpdate (the same again is not recorded twice).
 */
export async function routeItemProgress(ctx: ToolContext, itemId: string, note: string, refs: string[]) {
  const item = await requireItem(ctx.app, itemId, ctx.userId, "read");
  const readable = (await itemScope(ctx.app, ctx.userId, ctx.itemDiscoverySpaces === undefined ? ctx.spaces : ctx.itemDiscoverySpaces)).spaceIds ?? null;
  if ((readable && !readable.includes(item.spaceId)) || item.userId !== ctx.userId) throw new HttpError(403, "不能发现该事项");
  await writeSpace(ctx);
  await validateItemRefs(ctx.app, refs, ctx.userId, ctx.spaces, await runThread(ctx));
  const { submitItemUpdate } = await import("../changes/update-proposals.ts");
  return { item, ...await submitItemUpdate(ctx.app, { itemId: item.id, userId: ctx.userId, fromSpace: ctx.spaceId, runId: ctx.runId, note, refs }) };
}

export function registerProposeItemUpdateTool() {
  def({
    name: "propose_item_update",
    description: "发现只读空间已有同一事项时，把这次的进展交给宿主：本人的事项还开着就记到它的时间线上（带来源，注明是哪个空间的整理记的），事项本身的状态和字段不变；已经结束的不并入；成员的事项仍作为提案等复核。不创建重复事项。相同事项/来源/说明重试不重复记。",
    write: true,
    schema: z.object({ item_id: z.string(), note: z.string().trim().min(1), source_refs: z.array(z.string()).min(1) }),
    handler: async (ctx, a) => {
      const r = await routeItemProgress(ctx, a.item_id, a.note, a.source_refs);
      if (r.outcome === "duplicate") return `这条进展已经交过（${r.id}），目标 ${r.item.id}（${r.item.spaceId}），不重复记`;
      if (r.outcome === "apply") return `已把这条进展记到 ${r.item.id}（${r.item.spaceId}）的时间线上（${r.id}）；事项的状态和字段没有动`;
      if (r.outcome === "reject") return `${r.item.id} 已经结束，这条进展没有并入（${r.id}）。确实又有本人要亲自做的事，按新建事项的要求另建，不要挂到别的旧事项上`;
      return `已路由提案 ${r.id} 到 ${r.item.id}（${r.item.spaceId}），用 list_item_proposals / resolve_item_proposal 复核；未修改事项`;
    },
  });
}

export function registerItemProposalTools() {
  def({
    name: "propose_item_commitment", write: true, readsOwnerData: true, schema: commitmentInput,
    description: "从 read_item 的 commitments.answers 选 change，quote 填唯一的承诺原话。promised_at 填带时区时间或日期，check_at 可另约带时区的复查时刻。stage 只填对方负责的当前阶段。只提请事项本人核实，不改截止或催办。",
    handler: async (ctx, input) => {
      if (!await privateItemTurn(ctx))
        throw new HttpError(403, "请由事项本人在自己的任务中核对进展");
      const item = await requireItem(ctx.app, input.item_id, ctx.userId, "write");
      await inScope(ctx, item.spaceId, "事项", "items.edit");
      const { submitProposal } = await import("../../../kernel/proposals/service.ts");
      const p = await submitProposal(ctx.app, { userId: ctx.userId, runId: ctx.runId }, { kind: "item-commitment", input });
      return JSON.stringify({ ...p.ref, state: p.state, note: "等事项本人核实后才记录。未修改截止，未通知成员。" });
    },
  });
  def({
    name: "list_item_proposals",
    write: false,
    description: "查看还没处理的跨空间事项进展提案，读来源后决定应用或驳回（本人事项的进展宿主会直接并入，这里通常只有成员的）。",
    schema: z.object({}),
    handler: async (ctx) => {
      // A pending proposal belongs to one reviewer, never to both readers of a delegated call.
      if (readersFor(ctx).length > 1) return "[]";
      const readable = await scopeFor(ctx.app, ctx.userId, ctx.spaces);
      return JSON.stringify(await seqFilter(await all<{ item_id: string; from_space: string }>(ctx.app.db, "select * from item_update_proposals where user_id=? and status='pending' order by created_at", ctx.userId), async (p) => {
        const item = await getItem(ctx.app, p.item_id);
        return !readable || (readable.includes(item.spaceId) && readable.includes(p.from_space));
      }));
    },
  });

  def({
    name: "resolve_item_proposal",
    description: "复核后将提案作为事件附到原事项，或驳回；需要原空间和目标空间的写权限。",
    write: true,
    schema: z.object({ proposal_id: z.string(), action: z.enum(["apply", "reject"]), reason: z.string().trim().min(1) }),
    handler: async (ctx, a) => {
      return resolveItemUpdate(ctx, a);
    },
  });

  def({
    name: "repair_item_association",
    readsOwnerData: true,
    description: "本人主助手维护入口：预览或修复明确的错误事项事件/通知/交互关联，撤回错误来源并保留审计。默认只预览；不发消息。旧卡片先失效，可另用 refresh_item_notification 刷新。",
    write: true,
    schema: z.object({
      from_item_id: z.string(), to_item_id: z.string(), event_ids: z.array(z.number().int().positive()).min(1),
      source_refs: z.array(z.string()).min(1), expected_source_refs: z.array(z.string()),
      notification_id: z.string().optional(), interaction_id: z.string().optional(),
      notification_ids: z.array(z.string()).optional(), interaction_ids: z.array(z.string()).optional(), run_id: z.string(),
      title: z.string().optional(), body: z.string().optional(), reason: z.string().trim().min(1), apply: z.boolean().default(false),
    }),
    handler: async (ctx, a) => {
      if (ctx.spec || (ctx.role && ctx.role !== "assistant")) throw new HttpError(403, "维护仅限主助手");
      const from = await requireItem(ctx.app, a.from_item_id, ctx.userId, "write"), to = await requireItem(ctx.app, a.to_item_id, ctx.userId, "write");
      if (from.id === to.id || from.userId !== to.userId || from.userId !== ctx.userId) throw new HttpError(400, "需要同一用户的两个不同事项");
      for (const item of [from, to]) {
        await inScope(ctx, item.spaceId, "事项", "items.repairs.edit");
        await validateItemRefs(ctx.app, item.sourceRefs, ctx.userId, ctx.spaces);
      }
      await validateItemRefs(ctx.app, a.source_refs, from.userId, ctx.spaces);
      if (JSON.stringify([...from.sourceRefs].sort()) !== JSON.stringify([...a.expected_source_refs].sort())) throw new HttpError(409, "事项来源已变化");
      if (a.source_refs.some((r) => !from.sourceRefs.includes(r))) throw new HttpError(400, "待撤回来源不属于原事项");
      const history = await itemEvents(ctx.app, from.id);
      const events = history.filter((e) => a.event_ids.includes(e.id));
      if (events.length !== new Set(a.event_ids).size || events.some((e) => !e.sourceRefs.length || e.sourceRefs.some((r) => !a.source_refs.includes(r))) || a.source_refs.some((r) => !events.some((e) => e.sourceRefs.includes(r)))) throw new HttpError(400, "事件与来源必须精确对应；不能移动包含其他业务来源的事件");
      const oldCardNotifications = new Set((await all<{ notification_id: string }>(ctx.app.db, "select json_extract(payload,'$.notificationId') as notification_id from card_interactions where json_extract(payload,'$.itemId')=?", from.id)).map((row) => row.notification_id));
      const affectedNotifications = (await all<{ id: string; context: string; link: string | null }>(ctx.app.db, "select id,context,link from notifications where user_id=?", from.userId)).filter((row) => {
        const c = JSON.parse(row.context);
        const sameEvent = c.eventId !== undefined ? a.event_ids.includes(c.eventId)
          : c.sourceRefs?.length ? c.sourceRefs.some((r: string) => a.source_refs.includes(r))
          : row.link === `#/runs/${a.run_id}` || c.runId === a.run_id;
        return (c.entityId === from.id || oldCardNotifications.has(row.id)) && sameEvent;
      });
      const notificationIds = [...new Set([...(a.notification_ids ?? []), ...(a.notification_id ? [a.notification_id] : [])])];
      const interactionIds = [...new Set([...(a.interaction_ids ?? []), ...(a.interaction_id ? [a.interaction_id] : [])])];
      if (affectedNotifications.some((row) => !notificationIds.includes(row.id))) throw new HttpError(400, `不能遗漏相关通知/卡片：${affectedNotifications.map((row) => row.id).join(", ")}`);
      if (await runUser(ctx.app, a.run_id) !== ctx.userId || !await canAccessRun(ctx.app, ctx.userId, a.run_id, "runs.operate"))
        throw new HttpError(403, "只能修复自己有权操作的运行");
      const originRun = await getRun(ctx.app, a.run_id);
      if (originRun.spaceId) await inScope(ctx, originRun.spaceId, "运行关联", "runs.operate");
      const notifications = await seqMap(notificationIds, async (id) => {
        const n = await one<{ id: string; context: string; user_id: string; link: string | null }>(ctx.app.db, "select * from notifications where id=?", id);
        if (!n || n.user_id !== from.userId || !a.title || a.body === undefined) throw new HttpError(400, "通知不存在或缺少修正后的标题/正文");
        return n;
      });
      const interactions = await seqMap(interactionIds, async (id) => {
        const inter = await one<{ id: string; payload: string; status: string; conversation_id: string | null }>(ctx.app.db, "select * from card_interactions where id=?", id);
        const p = inter ? JSON.parse(inter.payload) : null;
        if (!inter || inter.conversation_id || p.itemId !== from.id || !notificationIds.includes(p.notificationId)) throw new HttpError(400, "交互不属于原事项通知");
        return inter;
      });
      for (const n of notifications) {
        const linked = await all<{ id: string }>(ctx.app.db, "select id from card_interactions where json_extract(payload,'$.notificationId')=?", n.id);
        if (linked.some((i) => !interactionIds.includes(i.id))) throw new HttpError(400, "通知还有未指定的关联卡片，必须完整核对后维护，不能遗漏有效按钮");
        const c = JSON.parse(n.context);
        if (!affectedNotifications.some((row) => row.id === n.id) || c.sourceRefs?.some((r: string) => !a.source_refs.includes(r))) throw new HttpError(400, "通知不属于选定事件，或含有其他业务来源，不能整体迁移");
        if ((c.entityId && c.entityId !== from.id) || (!c.entityId && !interactions.some((i) => JSON.parse(i.payload).notificationId === n.id))) throw new HttpError(400, "通知关联不匹配；旧通知须带交互验证");
        if (c.runId && c.runId !== a.run_id) throw new HttpError(400, "通知与运行不匹配");
      }
      const linkedRun = notifications.some((n) => JSON.parse(n.context).runId === a.run_id || n.link === `#/runs/${a.run_id}`) || (await runEvents(ctx.app, a.run_id)).some((e) => {
        const data = e.data as { name?: string; args?: { id?: string; source_refs?: string[] } };
        return e.type === "tool-write" && data.name === "upsert_item" && data.args?.id === from.id && a.source_refs.every((r) => data.args?.source_refs?.includes(r));
      });
      if (!linkedRun) throw new HttpError(400, "运行没有对应事项/来源的记录，不能关联任意运行");
      // A source can support both the moved progress and events that stay on the original item.
      const retainedSourceRefs = a.source_refs.filter((r) => history.some((e) => !a.event_ids.includes(e.id) && e.sourceRefs.includes(r)));
      const removedSourceRefs = a.source_refs.filter((r) => !retainedSourceRefs.includes(r));
      const snapshot = { from, to, events, retainedSourceRefs, removedSourceRefs, notifications, interactions, run: originRun, request: a };
      if (!a.apply) return JSON.stringify({ preview: true, snapshot });
      const audit = newId("ir");
      await tx(ctx.app.db, async () => {
        await run(ctx.app.db, "insert into item_repairs(id,at,user_id,run_id,reason,snapshot) values(?,?,?,?,?,?)", audit, now(), ctx.userId, ctx.runId, a.reason, JSON.stringify(snapshot));
        const remaining = from.sourceRefs.filter((r) => !removedSourceRefs.includes(r));
        await run(ctx.app.db, "update items set source_refs=?, updated_at=? where id=?", JSON.stringify(remaining), now(), from.id);
        await run(ctx.app.db, "update items set source_refs=?, updated_at=? where id=?", JSON.stringify([...new Set([...to.sourceRefs, ...a.source_refs])]), now(), to.id);
        for (const e of events) await run(ctx.app.db, "update item_events set item_id=? where id=? and item_id=?", to.id, e.id, from.id);
        for (const item of [from, to]) await anchorItemEvent(ctx.app, (await run(ctx.app.db, "insert into item_events(item_id,at,kind,text,source_refs,actor) values(?,?,?,?,?,?)", item.id, now(), "association-repaired", `${a.reason}；${from.id} → ${to.id}；审计 ${audit}`, JSON.stringify(item.id === from.id ? [] : a.source_refs), ctx.actor)).lastInsertRowid);
        for (const n of notifications) await run(ctx.app.db, "update notifications set title=?,body=?,link=?,context=? where id=?", a.title!, a.body!, `#/items/${to.id}`, JSON.stringify({ ...JSON.parse(n.context), entity: "item", entityId: to.id, sourceRefs: a.source_refs, eventId: events.at(-1)!.id, runId: a.run_id }), n.id);
        for (const inter of interactions) await run(ctx.app.db, "update card_interactions set status='expired',payload=? where id=?", JSON.stringify({ ...JSON.parse(inter.payload), itemId: to.id, repairId: audit }), inter.id);
        // Preserve the run's original result; attach an explicit correction instead of rewriting history.
        await run(ctx.app.db, "update runs set output=? where id=?", JSON.stringify({ ...originRun.output, itemAssociationCorrection: { fromItemId: from.id, itemId: to.id, repairId: audit } }), originRun.id);
      });
      for (const item of [from, to]) await ctx.app.emit({ type: "changed", entity: "item", id: item.id, spaceId: item.spaceId });
      return `已修复关联，审计 ${audit}；旧卡片已失效，未发送或更新飞书消息`;
    },
  });
}

// Registered when loaded (src/app/module-code.ts), after tools/manage.ts as in the core's order.
registerProposeItemUpdateTool();
registerItemProposalTools();
