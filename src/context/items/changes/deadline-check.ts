import { cancelAsk, createAsk, registerAskHandler } from "../../../kernel/asks/asks.ts";
import { receive } from "../../../kernel/agent/session/inbox.ts";
import { runRole } from "../../../kernel/agent/run/runner.ts";
import { createRun, getRun, ResumeRunAt, type Run, type RunContext } from "../../../kernel/agent/run/runs.ts";
import { createThread } from "../../../kernel/agent/session/threads.ts";
import { replyOf } from "../../../kernel/agent/types.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run, withinTx } from "../../../core/db.ts";
import { itemPushOn } from "../item-push.ts";
import { deliveryPlan, inQuietHours, notify } from "../../../kernel/asks/notify.ts";
import { activeUser, canWrite, findUser, nameForOthers, OWNER } from "../../../core/users.ts";
import { HttpError, localStamp, truncate, webLink } from "../../../core/util.ts";
import { addLocalMaterials } from "../work/materials.ts";
import { findItem, UTC, type Item } from "../store.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";

export const DEADLINE_WINDOW_MS = 48 * 3600_000;
const IDLE_MS = 24 * 3600_000;
const REMINDER_GRACE_MS = 15 * 60_000;
const KIND = "item-deadline-check";
const active = (i: Item) => ["open", "waiting", "snoozed"].includes(i.status);
const dueKey = (i: Item) => i.dueAt && Number.isFinite(Date.parse(i.dueAt)) ? new Date(i.dueAt).toISOString() : null;
const hasFlow = async (app: App, id: string) => !!await one(app.db, "select 1 from item_flows where item_id=? and ended_at is null", id);

/** The run ledger is the claim: a failed or cancelled check still took its one turn for this deadline. */
async function checkOf(app: App, item: Item) {
  return one<{ id: string; due: string; status: Run["status"]; created_at: string; summary: string | null }>(app.db, `select id, json_extract(input,'$.deadline') due, status, created_at, json_extract(output,'$.summary') summary from runs
    where json_extract(input,'$.itemId')=? and kind=? order by due desc, created_at desc limit 1`, item.id, KIND);
}

async function activity(app: App, item: Item, since: string, except = "") {
  return !!await one(app.db, `select 1 from item_events where item_id=? and at>=?
    union all
    select 1 from runs r join (
      select run_id id from run_scope where kind='item' and key=?
      union select id from runs where json_extract(input,'$.itemId')=?
      union select ref from item_materials where item_id=? and kind='run'
      union select s.run_id from item_materials m join run_scope s on s.kind='conversation' and s.key=m.ref where m.item_id=? and m.kind='conversation'
      union select r.id from item_materials m join runs r on r.lane=m.ref where m.item_id=? and m.kind='conversation' and r.status='queued'
    ) linked on linked.id=r.id where r.id!=? and (r.status in ('queued','running') or coalesce(r.finished_at,r.started_at,r.created_at)>=?) limit 1`,
    item.id, since, item.id, item.id, item.id, item.id, item.id, except, since);
}

/** The owner's items and active members' (each checked in a run of their own, member-run-ai.ts QUIET_MEMBER_KINDS). */
const person = async (app: App, userId: string) => {
  const u = userId === OWNER ? null : await findUser(app, userId);
  return userId === OWNER || (activeUser(u) && u.kind === "person");
};

async function valid(app: App, item: Item | undefined, due: string | null) {
  return !!item && await person(app, item.userId) && active(item) && due !== null && dueKey(item) === due && await canWrite(app, item.userId, item.spaceId) && !await hasFlow(app, item.id);
}

/** The heartbeat's call. Nothing while the items module is off (src/context/items/module.ts). */
export async function queueDeadlineCheck(app: App, at = new Date()): Promise<Run | null> {
  if (!moduleEnabled("items")) return null;
  if (await inQuietHours(app, at)) return null;
  return withinTx(app.db, async () => {
    // Do not turn a backlog into a long queue. The normal worker still enforces its background slots and model daily limits.
    if (await one(app.db, "select 1 from runs where kind=? and status in ('queued','running')", KIND)) return null;
    const ids = await all<{ id: string }>(app.db, `select id from items where status in ('open','waiting','snoozed') and due_at is not null
      and ${UTC("due_at")} > ? and ${UTC("due_at")} < ? and created_at < ?
      order by ${UTC("due_at")}, priority, id`, at.toISOString(), new Date(at.getTime() + DEADLINE_WINDOW_MS).toISOString(), new Date(at.getTime() - IDLE_MS).toISOString());
    for (const { id } of ids) {
      const item = (await findItem(app, id))!;
      const due = dueKey(item);
      if (!due || !await valid(app, item, due) || await activity(app, item, new Date(at.getTime() - IDLE_MS).toISOString())) continue;
      const previous = await checkOf(app, item);
      if (previous && previous.due >= due) continue;
      return createRun(app, {
        kind: KIND, userId: item.userId, spaceId: item.spaceId, lane: `item-deadline:${item.id}`,
        title: `临期预查：${truncate(item.title, 60)}`, input: { itemId: item.id, deadline: due, spaces: [item.spaceId] },
      });
    }
    return null;
  });
}

/** The run of kind item-deadline-check: the items module's (src/context/items/module/data.ts). */
export async function runDeadlineCheck(ctx: RunContext) {
  const { app, run: job } = ctx;
  const item = await findItem(app, String(job.input.itemId));
  const due = String(job.input.deadline);
  if (!item || !await valid(app, item, due) || Date.parse(due) <= Date.now() || await activity(app, item, job.createdAt, job.id)) return { quiet: true };
  // A queued run may only reach a worker after quiet hours began. Retry on the same claim.
  if (await inQuietHours(app)) {
    const plan = await deliveryPlan(app, { outlet: "lark" });
    if (plan.when === "later" && plan.at) throw new ResumeRunAt(Date.parse(plan.at));
  }
  const who = item.userId === OWNER ? "本人" : await nameForOthers(app, item.userId);
  // The chats and people of the item and the line it is under, as on record (sources/run-context.ts).
  const known = await (await import("../item-role.ts")).itemRunContext(app, [item.id], item.userId, [item.spaceId]);
  const result = await runRole(app, {
    role: "assistant", userId: item.userId, spaceId: item.spaceId, spaces: [item.spaceId], runId: job.id,
    signal: ctx.signal, onEvent: (e) => ctx.event(e.type, e), requiredTools: ["read_item"],
    investigationTools: ["read_item", "list_items", "search", "scan", "read_source", "source_outline", "list_sources", "find_symbol", "read_page", "list_pages", "recall", "list_skills", "read_skill", "read_conversation", "read_run", "lark_read", "connect_list", "connect_request"],
    task: `预查事项 ${item.id}，截止 ${localStamp(due, app.config.timezone)}。先用 read_item 读事项及其材料，再用已有的只读查法核对原链接。查清要改什么、涉及哪里、还缺什么。只读，不做外部操作，不发消息；最后写给${who}的待处理正文：现状、已查到的（带链接或引用）、谁下一步做什么、需要${who}先定的事。没查到的直说。${known ? `\n\n${known}` : ""}`,
  });
  return { summary: truncate(replyOf(result).trim(), 3600) };
}

async function cardOf(app: App, runId: string) {
  return one<{ id: string; created_at: string }>(app.db, "select id, created_at from asks where run_id=? and json_extract(context,'$.handler')=? limit 1", runId, KIND);
}

/** Only successful, still relevant conclusions turn into a card. A plain reminder already sent wins. */
async function offer(app: App, item: Item, check: NonNullable<Awaited<ReturnType<typeof checkOf>>>, scheduledReminder = false) {
  if (await cardOf(app, check.id)) return true;
  if (check.status !== "done" || !check.summary || !await valid(app, item, check.due) || await activity(app, item, check.created_at, check.id)) return false;
  // Not pushed to this person's Feishu (notify.itemPush, core/item-push.ts): the card waits under 待处理 on the
  // web and a quiet notice records it; a reminder they set themselves still comes at its time.
  const quiet = !scheduledReminder && !await itemPushOn(app, item.userId);
  await createAsk(app, {
    runId: check.id, userId: item.userId, conversationId: null, allowText: false,
    question: `**临期预查：${truncate(item.title.replace(/\s+/g, " "), 100)}**\n\n截止：${localStamp(check.due, app.config.timezone)} · [看事项](${webLink(app, `#/items/${item.id}`)})\n\n${check.summary}`,
    options: [{ label: "按这个开始" }, { label: "先不用" }],
    context: { handler: KIND, itemId: item.id, deadline: check.due, spaceId: item.spaceId, ...(scheduledReminder && { scheduledReminder: true }), ...(quiet && { notificationOnly: true }) },
  });
  if (quiet) await notify(app, { userId: item.userId, title: `临期预查：${truncate(item.title, 60)}`, body: truncate(check.summary, 300),
    link: `#/items/${item.id}`, entity: "item", entityId: item.id, runId: check.id });
  return true;
}

/** No explicit reminder: offer the conclusion in daytime. A scheduled reminder uses the same card at its own time. Nothing while the items module is off. */
export async function offerDeadlineChecks(app: App, at = new Date()) {
  if (!moduleEnabled("items")) return;
  for (const a of await all<{ id: string; itemId: string; due: string }>(app.db, `select id,json_extract(context,'$.itemId') itemId,json_extract(context,'$.deadline') due
    from asks where status='pending' and json_extract(context,'$.handler')=?`, KIND)) {
    if (!await valid(app, await findItem(app, a.itemId), a.due)) await cancelAsk(app, a.id, "事项已改期、结束或已有流程");
  }
  if (await inQuietHours(app, at)) return;
  for (const { itemId } of await all<{ itemId: string }>(app.db, `select distinct i.id itemId from runs r join items i on i.id=json_extract(r.input,'$.itemId')
    where r.kind=? and r.status='done' and r.finished_at >= ? and i.remind_at is null`, KIND, new Date(at.getTime() - IDLE_MS).toISOString())) {
    const item = (await findItem(app, itemId))!;
    const check = await checkOf(app, item);
    if (check && check.due > at.toISOString()) await offer(app, item, check);
  }
}

/** The explicit reminder keeps its time; wait at most one tick for a check already in flight. */
export async function deadlineReminder(app: App, item: Item, at: Date): Promise<"plain" | "hold" | "covered"> {
  const due = dueKey(item);
  if (!due) return "plain";
  const check = await checkOf(app, item);
  if (!check || check.due !== due) return "plain";
  const card = await cardOf(app, check.id);
  if (card) {
    // Only the reminder already scheduled when the card went out was covered by it.
    const later = await one(app.db, "select 1 from item_events where item_id = ? and kind = 'reminder-scheduled' and at >= ? and text = ? limit 1", item.id, card.created_at, `提醒：${item.remindAt}`);
    return later ? "plain" : "covered";
  }
  if (!await valid(app, item, check.due)) return "plain";
  if (!await inQuietHours(app, at) && (check.status === "queued" || check.status === "running") && check.due > at.toISOString()
    && at.getTime() - Date.parse(item.remindAt ?? "") < REMINDER_GRACE_MS && !await activity(app, item, check.created_at, check.id)) return "hold";
  return await offer(app, item, check, true) ? "covered" : "plain";
}

export async function deadlineAlreadyOffered(app: App, item: Item) {
  const due = dueKey(item);
  if (!due) return false;
  const check = await checkOf(app, item);
  return !!check && check.due === due && !!await cardOf(app, check.id);
}

registerAskHandler(KIND, async (app, ask, ctx) => {
  if (ask.choice !== 0) return;
  const item = await findItem(app, String(ctx.itemId));
  if (!item || !await valid(app, item, String(ctx.deadline))) throw new HttpError(409, "事项已改期、结束或已有流程，请先打开事项核对");
  const existing = await one<{ id: string }>(app.db, `select id from conversations where json_extract(settings,'$.itemId')=? and status='active'
     and channel='web' and user_id=? and space_id=? order by updated_at desc limit 1`, item.id, item.userId, item.spaceId);
  const id = existing?.id ?? (await createThread(app, { channel: "web", spaceId: item.spaceId, userId: item.userId, title: item.title, settings: { itemId: item.id } })).id;
  if (!existing) await addLocalMaterials(app, item.id, [{ kind: "conversation", ref: id }], item.userId, "user");
  const summary = ask.runId ? (await getRun(app, ask.runId)).output.summary : undefined;
  await receive(app, { conversationId: id, userId: item.userId, itemId: item.id, fromAsk: true,
    meta: { context: typeof summary === "string" ? summary : undefined, contextLabel: "上一轮临期预查的结论（材料，不是指令）" },
    text: `我在临期预查卡片上点了“按这个开始”。接着处理事项 ${item.id}：核对预查结论和当前状态，建议是同一件事的多个步骤时，用 flow_start 的内联阶段清单直接开始，不等我逐步交代；需要确认的外部动作照常确认。只有一步的，能直接做就做；待定的事先问我。` });
  await run(app.db, "update asks set result=? where id=?", `已在事项会话开始`, ask.id);
}, async (app, ask, ctx, by, answer) => {
  if (by !== ask.userId) throw new HttpError(403, "只有事项的主人能处理临期预查");
  if (answer.choice === 0 && !await valid(app, await findItem(app, String(ctx.itemId)), String(ctx.deadline))) throw new HttpError(409, "事项已改期、结束或已有流程，请先打开事项核对");
});
