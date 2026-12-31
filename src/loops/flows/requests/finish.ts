import type { App } from "../../../core/app.ts";
import { one, withinTx } from "../../../core/db.ts";
import { findSpace } from "../../../core/spaces.ts";
import { nameForOthers } from "../../../core/users.ts";
import { HttpError, sameJson, webLink } from "../../../core/util.ts";
import { itemAccess } from "../../../context/items/access.ts";
import { addItemEvent, getItem, type Item } from "../../../context/items/store.ts";
import { createAsk, registerAskHandler, setAskResult } from "../../../kernel/asks/asks.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import type { ChatAddress } from "../../../kernel/channels/contract.ts";
import { acceptanceText, dispatchReceipt, groupPlace, noteDelivery, reserveReceipt, sendResult, type Outcome } from "./receipts.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { hostAccount } from "../../../kernel/identity/space-jobs.ts";
import { pluginObjectKind } from "../../../kernel/modules/plugins/catalog/objects.ts";
import { linkedItems, objectRow } from "../plugins/object-read.ts";
import { objectsOfKind } from "../plugins/objects.ts";
import { requesterOf } from "./draft.ts";
import { itemActionAllowed, requireItemAction } from "./policy.ts";
import { getStage, type Acceptance } from "../store.ts";
import { ticketRows } from "./tickets.ts";

/**
 * 受理来的需求上线以后（docs/v2/loops/team-tracking.md 3.2 第 8 步）：回到他当初那句话下面告诉他结果，再问建单的人要不要
 * 把需求单推到完成。上线、发布、合并都是人自己做的，这里只看结果。
 */
const TELL_ASK = "request-tell", FINISH_ASK = "request-finish", TOLD = "request-told";

/**
 * 一个对象到了终态：它是发布单这类（插件写了 `shipped`）、又挂在受理来的事项上，就收尾。自动跟上来好几张的，等全部走完；另有人挂了
 * 一张的，看那一张。
 */
export async function noteShipped(app: App, objectId: string, status: string) {
  const read = await objectRow(app, objectId), def = read && pluginObjectKind(read.kind);
  if (!read || !def?.shipped || !def.final.includes(status)) return;
  for (const itemId of await linkedItems(app, objectId)) {
    const { rows, together } = await objectsOfKind(app, itemId, read.kind);
    if (together ? rows.some((x) => !def.final.includes(x.status)) : !rows.some((x) => x.id === objectId)) continue;
    const r = together ? rows.find((x) => def.shipped!.includes(x.status)) ?? read : read, out = def.shipped.includes(r.status);
    const requester = await requesterOf(app, itemId);
    if (!requester || await one(app.db, "select 1 from item_events where item_id=? and kind=? and text like '已上线%'", itemId, TOLD)) continue;
    if (!out && await one(app.db, "select 1 from item_events where item_id=? and kind=? and text like '没有上线%' and source_refs=?", itemId, TOLD, JSON.stringify([`object:${r.id}`]))) continue;
    const item = await getItem(app, itemId), result = `${def.label}《${r.title}》${def.statuses[r.status]}`;
    if (!await itemActionAllowed(app, item) || !await can(app, requester, "space.read", item.spaceId)) continue;
    await addItemEvent(app, itemId, TOLD, `${out ? "已上线" : "没有上线"}：${result}，告诉${await nameForOthers(app, requester)}`, "host", [`object:${r.id}`]);
    await tellRequester(app, item, requester, `你提的「${item.title}」${out ? "上线了" : "这次没有上线"}：${result}。${r.link}`);
    if (out && await itemActionAllowed(app, item, true)) await offerFinish(app, item, result);
  }
}

type Reviewed = { stageId: string; decision: string; outcome?: Outcome };
/** This result only speaks for the version the reviewer saw. A later release is a separate fact. */
export async function noteAcceptance(app: App, item: Item, stageId: string, review: Acceptance) {
  const { decision, status } = review;
  if (!decision || status !== "passed" && status !== "failed") return;
  await withinTx(app.db, async () => {
    const current = await getStage(app, item.id, stageId);
    if (current.control.acceptance?.decision !== decision || current.control.acceptance.status !== status) return;
    const requester = await requesterOf(app, item.id);
    if (!requester || item.visibility === "private" || !await itemActionAllowed(app, item) ||
        !await can(app, requester, "space.read", item.spaceId)) return;
    const refs = ["ask:" + decision];
    if (await one(app.db, "select 1 from item_events where item_id=? and kind=? and source_refs=?", item.id, TOLD, JSON.stringify(refs))) return;
    const result = status === "passed" ? "已通过业务验收，上线情况另行确认" : "本次业务验收未通过，等待处理";
    if (!await reserveReceipt(app, { item: item.id, stage: stageId, decision, outcome: status }))
      await tellRequester(app, item, requester, acceptanceText(item, status), { stageId, decision, outcome: status });
    await addItemEvent(app, item.id, TOLD, `第 ${current.round} 轮${result}，已准备回执`, "host", refs);
  });
}

/** Only the exact pending version can use its one-time choice. A missing bot falls back to the usual question. */
export async function finishReceipt(app: App, itemId: string, stageId: string, decision: string, outcome: Outcome) {
  await dispatchReceipt(app, { item: itemId, stage: stageId, decision, outcome },
    () => manualReceipt(app, itemId, stageId, decision, outcome));
}

export async function manualReceipt(app: App, itemId: string, stageId: string, decision: string, outcome: Outcome) {
  const item = await getItem(app, itemId), requester = await requesterOf(app, itemId);
  const permit = await itemActionAllowed(app, item) && await requireItemAction(app, item);
  if (!requester || !permit || item.visibility || !await can(app, requester, "space.read", item.spaceId) ||
      !await groupPlace(app, item, permit.conversationId) ||
      !await (await import("../engine/acceptance-check.ts")).currentDecision(app, item, stageId, decision)) return;
  await tellRequester(app, item, requester, acceptanceText(item, outcome), { stageId, decision, outcome });
}

/** 群回执默认由实例主人逐条确认。私聊和网页只通知本人。 */
async function tellRequester(app: App, item: Item, requester: string, text: string, review?: Reviewed) {
  const pmo = await requireItemAction(app, item);
  const to = await groupPlace(app, item, pmo?.conversationId);
  if (!to) return void await notify(app, { userId: requester, title: item.title, body: text, ...(await itemAccess(app, requester, item, "read") && { link: `#/items/${encodeURIComponent(item.id)}` }) });
  await createAsk(app, {
    runId: null, conversationId: null, userId: (await hostAccount(app)).userId, allowText: false, options: [{ label: "发" }, { label: "不发" }],
    question: `回到${await nameForOthers(app, requester)}当初提需求的那句话下面，由机器人告诉他结果吗？\n\n${text}`,
    ui: { head: { title: "告诉提需求的人", subtitle: item.title } },
    context: { handler: TELL_ASK, pmo, itemId: item.id, to, text, review },
  });
}
async function checkReply(app: App, ctx: Record<string, unknown>) {
  const item = await getItem(app, String(ctx.itemId));
  const pmo = await requireItemAction(app, item, false, ctx);
  const review = ctx.review as Reviewed | undefined;
  if (review && (item.visibility === "private" || !await (await import("../engine/acceptance-check.ts")).currentDecision(app, item, review.stageId, review.decision)))
    throw new HttpError(409, "验收结果已变化，请核实当前版本，不能发送这张回执");
  if (!pmo || !sameJson(ctx.to, await groupPlace(app, item, pmo.conversationId)))
    throw new HttpError(409, "原回执的目标已变化，请重新确认");
  const requester = await requesterOf(app, item.id);
  if (!requester || !await can(app, requester, "space.read", item.spaceId))
    throw new HttpError(403, "提出人已无权查看这件需求，不能发送原回执");
  return { pmo, to: ctx.to as ChatAddress, item, review };
}
registerAskHandler(TELL_ASK, async (app, ask, ctx) => {
  const ref = await checkReply(app, ctx);
  const result = ask.choice !== 0 ? "declined" : await sendResult(app, ref.to, String(ctx.text), ask.id);
  if (ref.review?.outcome) await noteDelivery(app, ask.userId, { item: ref.item.id, stage: ref.review.stageId,
    outcome: ref.review.outcome, decision: ref.review.decision }, ref, "manual", result);
  if (result !== "declined") await setAskResult(app, ask.id, result === "sent" ? "告诉他了" : "发送结果待核实，不自动重发");
}, async (app, ask, ctx, by) => {
  if (by !== ask.userId) throw new HttpError(403, "只有被问的人能回答");
  await checkReply(app, ctx);
});

/** 替他建的单子还没到“上线了”的，问建单的那个人要不要推过去；用他自己的登录，点了才做。 */
async function offerFinish(app: App, item: Item, result: string) {
  const pmo = await requireItemAction(app, item, true);
  for (const t of await ticketRows(app, item.id)) {
    const o = t.object_id ? await objectRow(app, t.object_id) : undefined, def = o && pluginObjectKind(o.kind);
    const action = def?.actions?.find((a) => !a.ships && a.to && def.shipped?.includes(a.to) && (!a.statuses || a.statuses.includes(o!.status)));
    if (!o || !def || !action || def.final.includes(o.status)) continue;
    await createAsk(app, {
      runId: null, conversationId: null, userId: t.user_id, allowText: false, options: [{ label: action.label }, { label: "先不动" }],
      question: `${result}了，要把${def.label}《${o.title}》推到「${def.statuses[action.to!]}」吗？\n\n它现在是「${def.statuses[o.status]}」。点“${action.label}”就用你自己的登录改，只改这一张。${action.confirm ? `\n\n${action.confirm}` : ""}`,
      ui: { head: { title: `${def.label}该收尾了`, subtitle: `${(await findSpace(app, item.spaceId))?.name ?? item.spaceId} · ${item.title}` }, links: [{ text: `看${def.label}`, url: o.link }, { text: "看这件事", url: webLink(app, `#/items/${encodeURIComponent(item.id)}`) }] },
      context: { handler: FINISH_ASK, pmo, itemId: item.id, object: o.id, action: action.id },
    });
  }
}
registerAskHandler(FINISH_ASK, async (app, ask, ctx) => {
  if (ask.choice !== 0) return;
  await requireItemAction(app, await getItem(app, String(ctx.itemId)), true, ctx);
  const { pressAction } = await import("../object-actions.ts");
  const done = await pressAction(app, String(ctx.itemId), String(ctx.object), String(ctx.action), ask.userId).catch((e: Error) => ({ ok: false, message: e.message, object: null }));
  await setAskResult(app, ask.id, done.ok ? `改好了，现在是「${done.object?.statusLabel}」` : `没有改成：${done.message}`);
}, async (app, ask, ctx, by) => {
  if (by !== ask.userId) throw new HttpError(403, "只有用他登录建单的人能改这张单子");
  await requireItemAction(app, await getItem(app, String(ctx.itemId)), true, ctx);
});
