import { itemActionAllowed, requireItemAction } from "./policy.ts";
import { seqFlatMap, seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run, withinTx } from "../../../core/db.ts";
import { nameForOthers, userName } from "../../../core/users.ts";
import { HttpError, json, now, truncate, webLink } from "../../../core/util.ts";
import { addItemEvent, getItem, isClosed, type Item } from "../../../context/items/store.ts";
import { addRunEvent, createRun, getRun } from "../../../kernel/agent/run/runs.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import { cancelAsk, createAsk, registerAskHandler, setAskResult, type Ask } from "../../../kernel/asks/asks.ts";
import type { RunContext } from "../../../kernel/runs/handlers.ts";
import { audit, can } from "../../../kernel/identity/permissions.ts";
import { extensions } from "../../../kernel/modules/extension-points.ts";
import { nodeId } from "../../../kernel/peers/peers.ts";
import { callCreate, creatable, findMade, loginGap, needLogin, ticketKey, type Creatable, type LoginGap, type Made } from "../plugins/object-create.ts";
import { objectId, objectRow, readMade } from "../plugins/objects.ts";
import { itemFlow, itemStages } from "../store.ts";
import { changedFields, draftTicket, factsOf, readTicket, ticketFields, ticketLines, waitsText, type Draft, type Ticket } from "./draft.ts";
import { beginFlow, type Nods } from "./begin.ts";

/**
 * 替人建的单子（docs/v2/loops/team-tracking.md 3.2、5.4）。`item_tickets` 一件事项一种单子一行，先写下“正在建”再调工具；
 * 每次动手之前都按同一个幂等键查一遍有没有建过，所以重试、重启、别的设备都不会建出第二张。只用点头那个人自己的登录，
 * 没同意过的、和同意时不一样的都先问。状态：agreed 同意了还没建，calling 正在建，made 建好并挂上，asking 等人看，declined 不再建，用户拒绝或受理依据已变（fields.reviewExpired）。
 */
type State = "agreed" | "calling" | "made" | "asking" | "declined";
type Row = { item_id: string; kind: string; user_id: string; node: string; state: State; fields: string; run_id: string | null; ask_id: string | null; object_id: string | null };
const ASK = "request-ticket";
const YES = "建", NO = "不建";

export const ticketRow = (app: App, itemId: string, kind: string) => one<Row>(app.db, "select * from item_tickets where item_id=? and kind=?", itemId, kind);
export const ticketRows = (app: App, itemId: string) => all<Row>(app.db, "select * from item_tickets where item_id=? order by created_at,kind", itemId);
const agreedOf = (r: Row): Ticket => ({ kind: r.kind, ...json<Omit<Ticket, "kind">>(r.fields, { values: {}, own: [] }) });
const reviewExpired = (r: Row) => r.state === "declined" && !!json<{ reviewExpired?: boolean }>(r.fields, {}).reviewExpired;
const here = (app: App, r: Row) => r.node === nodeId(app);
const labelOf = (kind: string) => creatable(kind)?.label ?? kind;

/** 他点了头：记下谁、哪台设备、哪些字段。已经建好的不动。 */
export async function agreeTickets(app: App, itemId: string, tickets: Ticket[], userId: string, askId: string) {
  const at = now();
  for (const { kind, ...rest } of tickets) {
    const fields = JSON.stringify(rest), node = nodeId(app);
    if (await ticketRow(app, itemId, kind)) await run(app.db, "update item_tickets set user_id=?,node=?,state='agreed',fields=?,run_id=null,ask_id=?,updated_at=? where item_id=? and kind=? and state<>'made'", userId, node, fields, askId, at, itemId, kind);
    else await run(app.db, "insert into item_tickets(item_id,kind,user_id,node,state,fields,ask_id,created_at,updated_at) values(?,?,?,?,'agreed',?,?,?,?)", itemId, kind, userId, node, fields, askId, at, at);
  }
}
const patch = (app: App, r: Pick<Row, "item_id" | "kind">, state: State, more: Partial<Pick<Row, "ask_id" | "object_id" | "run_id">> = {}) =>
  run(app.db, "update item_tickets set state=?,ask_id=coalesce(?,ask_id),object_id=coalesce(?,object_id),run_id=?,updated_at=? where item_id=? and kind=?", state, more.ask_id ?? null, more.object_id ?? null, more.run_id ?? null, now(), r.item_id, r.kind);

/** 流程里有一段专门建它、还没轮到的，等到那一段再建。 */
async function waitsForStage(app: App, itemId: string, kind: string) {
  const f = await itemFlow(app, itemId);
  if (!f || f.endedAt) return false;
  const rows = await itemStages(app, itemId);
  return f.definition.stages.some((d) => typeof d.by === "object" && "create" in d.by && d.by.create && d.by.object === kind && ["pending", "gated"].includes(rows.find((s) => s.id === d.id)?.state ?? "pending"));
}
const working = async (app: App, r: Row) => !!r.run_id && ["queued", "running"].includes((await getRun(app, r.run_id)).status);

/** 排一次运行去建这几种单子；`flow` 是受理时一起开始的流程，先开始再建。 */
export async function queueTickets(app: App, item: Item, kinds: string[], userId: string, start?: { flow: string; nods: Nods }) {
  return withinTx(app.db, async () => {
    const pmo = await requireItemAction(app, item, !!kinds.length);
    const r = await createRun(app, { kind: "flows-request", spaceId: item.spaceId, userId, title: `${item.title} · ${start ? "受理以后" : `建${kinds.map(labelOf).join("、")}`}`,
      input: { itemId: item.id, kinds, pmo, spaces: [item.spaceId], ...(start ? { start } : {}) } });
    for (const kind of kinds) await run(app.db, "update item_tickets set run_id=? where item_id=? and kind=?", r.id, item.id, kind);
    return r;
  });
}

/** 事项上已经有一张这种单子（有人自己挂的、建好的，或者跟着别的单子自动挂上的）：就用它，不再建一张。 */
const attached = async (app: App, itemId: string, kind: string) => (await one<{ id: string }>(app.db, "select o.id from item_materials m join flow_objects o on o.id=m.ref where m.item_id=? and m.kind='object' and o.kind=? order by case when m.via is null then 0 else 1 end,m.id desc limit 1", itemId, kind))?.id;

/** 等着的、断在半路的都看一遍：能建了就排上，事项结束了就收回问着的卡。跟着对象轮询的定时走。 */
export async function sweepTickets(app: App) {
  for (const r of await all<Row>(app.db, "select * from item_tickets where state in ('agreed','calling','asking') and node=? order by created_at", nodeId(app))) {
    const item = await getItem(app, r.item_id), own = await attached(app, item.id, r.kind);
    if (isClosed(item.status) || own) {
      if (r.state === "asking" && r.ask_id) await cancelAsk(app, r.ask_id, own ? `已经挂上了${labelOf(r.kind)}` : "事项已经结束");
      if (own) await patch(app, r, "made", { object_id: own });
      continue;
    }
    const def = creatable(r.kind);
    if (!await itemActionAllowed(app, item, true)) {
      // An external request may have left this device. Only reconcile its known operation id.
      if (r.state === "calling" && def && r.run_id && !await working(app, r) && await can(app, r.user_id, "space.read", item.spaceId)) {
        const made = await findMade(app, def, { userId: r.user_id, spaceId: item.spaceId, runId: r.run_id },
          ticketKey(item.id, r.kind)).catch(() => null);
        if (made) await adopt(app, item, def, r, made, r.run_id, item.title);
      }
      continue;
    }
    if (r.state === "asking" || !def || await working(app, r) || await waitsForStage(app, item.id, r.kind) || (await draftTicket(app, def, await factsOf(app, item), item, agreedOf(r))).waits.length) continue;
    await queueTickets(app, item, [r.kind], r.user_id);
  }
}

// ------------------------------------------------------------------ 建

export async function runRequestWork(ctx: RunContext) {
  const { app } = ctx, { itemId, kinds, start } = ctx.run.input as { itemId: string; kinds: string[]; start?: { flow: string; nods: Nods } };
  const item = await getItem(app, itemId);
  if (!await itemActionAllowed(app, item, !!kinds.length, ctx.run.input))
    return { quiet: true, summary: "空间受理已暂停或授权已变化，保留事项，未开始流程或建单。" };
  if (start && !await itemFlow(app, itemId)) {
    const plan = await beginFlow(app, itemId, start.flow, start.nods);
    if (plan.expired) {
      // The periodic ticket sweep must not resume a create on the now obsolete consent.
      await withinTx(app.db, async () => {
        for (const row of await ticketRows(app, itemId)) {
          if (row.run_id !== ctx.run.id || row.state !== "agreed") continue;
          const fields = { ...json<Record<string, unknown>>(row.fields, {}), reviewExpired: true };
          await run(app.db, "update item_tickets set state='declined',fields=?,run_id=null,updated_at=? where item_id=? and kind=? and run_id=? and state='agreed'",
            JSON.stringify(fields), now(), itemId, row.kind, ctx.run.id);
        }
        await addItemEvent(app, itemId, "stage", plan.note, "host");
        await notify(app, { userId: item.userId, title: item.title, body: plan.note, link: `#/items/${encodeURIComponent(item.id)}/flow` });
      });
      return { quiet: true, summary: plan.note };
    }
  }
  for (const kind of kinds) await makeTicket(app, ctx.run.id, itemId, kind);
  const lines = await seqFlatMap(kinds, async (kind) => { const r = await ticketRow(app, itemId, kind); return r ? [await ticketState(app, r)] : []; });
  return { text: lines.join("\n"), summary: lines.join("；") };
}

/** 一张单子现在怎么样，一句话。 */
async function ticketState(app: App, r: Row) {
  const label = labelOf(r.kind), o = r.object_id ? await objectRow(app, r.object_id) : undefined;
  if (reviewExpired(r)) return `${label}的原确认已失效，请重新核对流程`;
  if (r.state === "made") return `${label}建好了${o ? `：[${o.title || o.key}](${o.link})${o.read_at ? "" : "，还没读到它的状态"}` : ""}`;
  return r.state === "agreed" ? `${label}还没建，条件齐了就建` : r.state === "calling" ? `${label}正在建` : r.state === "asking" ? `${label}没建成，另发了一张卡问你` : `${label}按你说的没有建`;
}
/** 点头的那张卡上写清楚各建成了什么。 */
async function tell(app: App, itemId: string, askId: string | null) {
  if (askId) await setAskResult(app, askId, [`[${(await getItem(app, itemId)).title}](${webLink(app, `#/items/${encodeURIComponent(itemId)}`)})`, ...await seqMap(await ticketRows(app, itemId), (r) => ticketState(app, r))].join("\n"));
}

async function makeTicket(app: App, runId: string, itemId: string, kind: string) {
  const r = await ticketRow(app, itemId, kind), item = await getItem(app, itemId), def = creatable(kind);
  if (!r || !here(app, r) || !["agreed", "calling"].includes(r.state) || r.run_id !== runId || isClosed(item.status)) return;
  const own = await attached(app, itemId, kind);
  if (own) return void await patch(app, r, "made", { object_id: own });
  if (!def) return; // 插件停用着：留着，启用以后接着建。
  if (!await itemActionAllowed(app, item, true) || await waitsForStage(app, itemId, kind)) return;
  const agreed = agreedOf(r), draft = await draftTicket(app, def, await factsOf(app, item), item, agreed);
  if (draft.waits.length) return;
  const who = { userId: r.user_id, spaceId: item.spaceId, runId }, key = ticketKey(itemId, kind), broken = r.state === "calling";
  const say = (text: string, ok = true) => addRunEvent(app, runId, "status", { text, write: { plugin: def.plugin, tool: def.create.tool, ok } });
  const ask = async (why: string, gap?: LoginGap) => { await askTicket(app, item, def, r.user_id, draft, why, gap); await tell(app, itemId, r.ask_id); };
  // 他离开了这个空间，当初点的头就不算了：换事项主人定，用他自己的登录。
  if (!await can(app, r.user_id, "space.read", item.spaceId)) return void await askTicket(app, item, def, item.userId, draft, `${await nameForOthers(app, r.user_id)}同意过建，但已经不在这个空间里了`);
  const gap = await loginGap(app, def, r.user_id);
  if (gap) return ask(gap.text, gap);
  const changed = changedFields(def, draft, agreed);
  if (changed.length) return ask(`这件需求后来改过，${changed.map((f) => `「${f.label}」`).join("、")}和你同意的时候不一样了`);
  const lost = `上一次建${def.label}断在了半路，不能确定建成没有。先到系统里看一眼：已经有了就把链接挂到事项上，确定没有再点“${YES}”`;
  let found: Made | null | undefined;
  try { found = await findMade(app, def, who, key); }
  catch (e) { return ask(`查不了有没有建过：${(e as Error).message}`); }
  if (!found && broken && found === undefined) return ask(lost);
  if (!found) {
    if (!await itemActionAllowed(app, item, true)) return;
    // 只有把它从“同意了”改成“正在建”的那一次能调工具。
    if ((await run(app.db, "update item_tickets set state='calling',updated_at=? where item_id=? and kind=? and run_id=? and state=?", now(), itemId, kind, runId, r.state)).changes !== 1) return;
    await say(`用${await userName(app, r.user_id)}自己的登录建${def.label}《${String(draft.values.title ?? item.title)}》`);
    const record = (ok: boolean, detail: Record<string, unknown>) => audit(app, r.user_id, "object.create", `${kind}`, { item: itemId, run: runId, ask: r.ask_id, tool: def.create.tool, key, ok, ...detail });
    try {
      if (!await itemActionAllowed(app, item, true) || !await can(app, r.user_id, "space.read", item.spaceId)) return;
      found = (await callCreate(app, def, who, key, draft.values)).made;
      await record(true, { link: found?.link ?? null });
      if (!found) found = await findMade(app, def, who, key).catch(() => null);
      if (!found) return await ask(`${def.label}的工具说建好了，但没给出认得的链接。到系统里找到它，把链接挂到事项上；确定没有再点“${YES}”`);
    } catch (e) {
      const why = truncate((e as Error).message.replace(/\s+/g, " "), 300);
      await record(false, { result: why });
      await say(`${def.label}没建成：${why}`, false);
      // 报了错不等于没建成：再查一次，建过的直接认。
      found = await findMade(app, def, who, key).catch(() => undefined);
      if (!found) return ask(found === null ? `没建成：${why}` : `没建成：${why}。${lost.slice(lost.indexOf("不能确定"))}`);
    }
  }
  await adopt(app, item, def, r, found, runId, String(draft.values.title ?? item.title));
}

/** 建好的单子挂到事项上，马上回读；读不到只标出来，不再建。 */
async function adopt(app: App, item: Item, def: Creatable, r: Row, made: Made, runId: string, title: string) {
  const id = objectId(def.kind, made.key);
  await withinTx(app.db, async () => {
    for (const attach of extensions("importedObject")) await attach(app, { itemId: item.id, kind: def.kind, key: made.key, title, link: made.link });
    await patch(app, r, "made", { object_id: id, run_id: runId });
    await addItemEvent(app, item.id, "updated", `用${await nameForOthers(app, r.user_id)}自己的登录建了${def.label}《${title}》 ${made.link}`, "host", [`object:${id}`], runId);
  });
  const read = await readMade(app, item.id, id);
  await addRunEvent(app, runId, "status", { text: `${def.label}建好了：${made.link}${read ? "" : "；没能回读，之后照常再读，不会再建一张"}`, write: { plugin: def.plugin, tool: def.create.tool, ok: true } });
  if (!read) await addItemEvent(app, item.id, "updated", `${def.label}建好了，但现在读不到它的状态：${(await objectRow(app, id))?.error ?? ""}`, "host");
  await tell(app, item.id, r.ask_id);
}

// ------------------------------------------------------------------ 问

/** 没同意过的、字段变了的、没建成的：问要用谁的登录建的那个人，字段都能在卡上改。同一张单子只留一张卡。 */
export async function askTicket(app: App, item: Item, def: Creatable, userId: string, draft: Draft, why: string, gap?: LoginGap): Promise<Ask> {
  const pmo = await requireItemAction(app, item, true);
  const facts = await factsOf(app, item), old = await ticketRow(app, item.id, def.kind);
  const { kind, values, own } = draft;
  const ask = await createAsk(app, {
    runId: null, conversationId: null, userId, allowText: false,
    question: `要为「${item.title}」建一张${def.label}吗？\n\n${why.replace(/[。.]$/, "")}。\n\n${(await ticketLines(app, def, draft, facts)).join("\n")}\n\n点“${YES}”就用你自己的登录建，只建这一张。`,
    ui: { head: { title: `建${def.label}`, subtitle: item.title }, links: [...(gap?.link ? [gap.link] : []), { text: "看这件事", url: webLink(app, `#/items/${encodeURIComponent(item.id)}`) }], submitLabel: "确定",
      fields: [...ticketFields(def, draft, "f_", true), { id: "decide", type: "choice", label: "建不建", required: true, options: [YES, NO], default: YES }] },
    context: { handler: ASK, pmo, itemId: item.id, kind, values, own },
  });
  if (old?.state === "asking" && old.ask_id) await cancelAsk(app, old.ask_id, "换了一张新的卡");
  if (!old) await agreeTickets(app, item.id, [{ kind, values, own }], userId, ask.id);
  await run(app.db, "update item_tickets set state='asking',user_id=?,node=?,ask_id=?,run_id=null,updated_at=? where item_id=? and kind=?", userId, nodeId(app), ask.id, now(), item.id, kind);
  return ask;
}

const filledOf = async (app: App, ask: Ask, ctx: Record<string, unknown>) => {
  const item = await getItem(app, String(ctx.itemId)), def = creatable(String(ctx.kind));
  if (!def) throw new HttpError(409, "读它的插件停用了，现在建不了");
  if (!ask.value) throw new HttpError(400, "在卡片上选好再提交");
  const base = await draftTicket(app, def, await factsOf(app, item), item, { kind: def.kind, values: ctx.values as Ticket["values"], own: ctx.own as string[] });
  return { item, def, yes: ask.value.decide === YES, ticket: readTicket(def, base, "f_", ask.value, true) };
};
registerAskHandler(ASK, async (app, ask, ctx) => {
  const { item } = await filledOf(app, ask, ctx), kind = String(ctx.kind);
  if (ask.value!.decide !== YES) await setAskResult(app, ask.id, `没有建。之后有了${labelOf(kind)}，把链接挂到事项上就行`);
  else await sweepTickets(app);
  await (await import("../engine.ts")).advance(app, item.id, "答了建单的卡");
}, (_app, ask, _ctx, by) => { if (by !== ask.userId) throw new HttpError(403, "只有要用他登录建单的人能回答"); }, undefined, async (app, ask, ctx) => {
  const { item, yes, ticket } = await filledOf(app, ask, ctx);
  await requireItemAction(app, item, true, ctx);
  if (yes && !await can(app, ask.userId, "space.read", item.spaceId)) throw new HttpError(403, "你已不能访问这个空间");
  if (yes) await agreeTickets(app, item.id, [ticket], ask.userId, ask.id);
  else await patch(app, { item_id: item.id, kind: ticket.kind }, "declined");
  return undefined;
}, async (app, ask, ctx, _by, answer) => {
  const { item, def, yes } = await filledOf(app, answer, ctx);
  await requireItemAction(app, item, true, ctx);
  if (isClosed(item.status)) throw new HttpError(409, "这件事已经结束了");
  if ((await ticketRow(app, item.id, def.kind))?.ask_id !== ask.id) throw new HttpError(409, "这张卡已经换了新的");
  const gap = yes ? await loginGap(app, def, ask.userId) : null;
  if (gap) throw needLogin(gap);
});

/**
 * 流程走到“建一张单”的那一段，还没挂上它：同意过的去建，没同意过的（别的设备上同意的也算）先问事项主人。
 * 返回这一段现在写什么、等谁；反复问是同一个答案。
 */
export async function ticketTurn(app: App, item: Item, kind: string): Promise<{ note: string; waitingOn: string | null; askId: string | null }> {
  const def = creatable(kind), label = labelOf(kind), r = await ticketRow(app, item.id, kind);
  if (!def) return { note: `建不了${label}：插件停用了，或者它不支持建单`, waitingOn: null, askId: null };
  if (!await itemActionAllowed(app, item, true)) return { note: "受理授权已变化，暂不建单。已有单据仍可手工关联。", waitingOn: null, askId: null };
  const facts = await factsOf(app, item);
  const asking = async (userId: string, askId: string | null) => ({ note: `建${label}之前要先答一张卡`, waitingOn: userId === item.userId ? "owner" : await nameForOthers(app, userId), askId });
  if (!r || reviewExpired(r) || r.state !== "made" && !here(app, r)) {
    const draft = await draftTicket(app, def, facts, item);
    if (draft.waits.length) return { note: `${waitsText(draft.waits)}，再问你要不要建${label}`, waitingOn: null, askId: null };
    const gap = r && reviewExpired(r) ? "验收流程已经变化，请核对后重新确认这张单子" : r ? "这张单子是在另一台设备上同意的，那边会去建；要在这台上建就点“建”" : "流程走到了这一步，这张单子还没有人同意过建";
    return asking(item.userId, (await askTicket(app, item, def, item.userId, draft, gap)).id);
  }
  if (r.state === "asking") return asking(r.user_id, r.ask_id);
  if (r.state === "declined") return { note: `这次不替你建${label}：把它的链接挂到事项上，就接着走`, waitingOn: null, askId: null };
  if (r.state === "made") return { note: `${label}建过了，又从事项上拿掉了：把链接挂回来就接着走`, waitingOn: null, askId: null };
  const { waits } = await draftTicket(app, def, facts, item, agreedOf(r));
  if (waits.length) return { note: `${waitsText(waits)}就建${label}`, waitingOn: null, askId: null };
  if (!await working(app, r)) await queueTickets(app, item, [kind], r.user_id);
  return { note: `正在用${await nameForOthers(app, r.user_id)}自己的登录建${label}`, waitingOn: null, askId: null };
}
