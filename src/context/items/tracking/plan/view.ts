import { seqFilter, seqFlatMap, seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { all, one } from "../../../../core/db.ts";
import { nameForOthers } from "../../../../core/users.ts";
import { HttpError } from "../../../../core/util.ts";
import { isOwner } from "../../../../kernel/identity/permissions.ts";
import { itemAccess, lineAccess } from "../../access.ts";
import { seesLine, viewerOf, visibleTree } from "../../members/member-work.ts";
import { isShared, leadsLine, mayFollow } from "../../members/people.ts";
import { findItem, getItem, type Item } from "../../store.ts";
import { childIds } from "../../tree.ts";
import { breakdownState } from "../breakdown/state.ts";
import { publicTitle } from "../groups/find.ts";
import { trackingOverview, type OverviewRow, type StageView } from "../overview.ts";
import { matchChoices } from "../people.ts";
import { choicesOf, conditionText, type Choices } from "../signals/options.ts";
import type { SignalView } from "../signals/store.ts";
import { tiersOf } from "../tiers.ts";
import { boardOf, type Board } from "./board.ts";
import { forecaster, needProgress } from "./forecast.ts";
import type { Need } from "./schema.ts";
import { milestonesOf, openWaits, waitsOf, type Milestone, type Origin } from "./store.ts";

/**
 * 线页上面那一块（docs/v2/loops/team-tracking.md 4.3）：里程碑到哪了、按现在的计划晚不晚，下面每件一行。读得到什么照线页的规矩
 * （members/member-work.ts），读不到的事项只给外部单子的标题；设成“仅私下”的不在里面。
 */
const WEEK_MS = 7 * 86_400_000;
/** `title` 空着是他连外部单子的标题也看不到。 */
export type Named = { id: string; title: string | null; canOpen: boolean };
type Namer = (id: string) => Named | Promise<Named>;
/** `reader` 为 null 是给宿主自己拼话用的。 */
async function namer(app: App, line: Item, reader: string | null): Promise<Namer> {
  const seen = reader === null || await isOwner(app, reader) ? null : (await visibleTree(app, await viewerOf(app, reader), line.id)).visible;
  // 同一件在几个里程碑、几行里都会说到。
  const known = new Map<string, Named>();
  return async id => {
    const said = known.get(id);
    if (said) return said;
    const item = await getItem(app, id), hidden = item.visibility === "private";
    const canOpen = !hidden && (reader === null || await itemAccess(app, reader, item, "read") && (!seen || seen.has(id) || !await isUnder(app, line, id)));
    const named = { id, canOpen, title: hidden ? null : canOpen ? item.title : await publicTitle(app, item) };
    known.set(id, named);
    return named;
  };
}
const isUnder = async (app: App, line: Item, id: string) => { for (let at = (await findItem(app, id))?.parentId, n = 0; at && n < 5; at = (await findItem(app, at))?.parentId, n++) if (at === line.id) return true; return false; };

const listed = (list: Named[]) => { const named = list.flatMap(n => n.title ?? []); return named.length && named.length <= 4 && named.length === list.length ? named.map(t => `「${t}」`).join("") : `${list.length} 件`; };
/** 一条要求说成一句话。 */
async function needText(n: Need, name: Namer, choices: Choices, tiers: Map<string, string>) {
  const who = "tier" in n.who ? `级别是“${tiers.get(n.who.tier) ?? n.who.tier}”的` : listed(await seqMap(n.who.items, name));
  return `${who}${"items" in n.who && n.who.items.length === 1 ? "要" : "都要"}${n.when ? conditionText(n.when, choices) : "做完"}`;
}
async function milestoneView(m: Milestone, board: Board, plan: ReturnType<typeof forecaster>, ctx: { name: Namer; choices: Choices; tiers: Map<string, string> }) {
  const needs = await seqMap(m.needs, async n => { const p = needProgress(n, board); return { ...n, text: await needText({ ...n, who: "items" in n.who ? { items: n.who.items.filter(id => board.has(id)) } : n.who }, ctx.name, ctx.choices, ctx.tiers), met: p.met, total: p.total, left: await seqMap(p.left, ctx.name) }; });
  const f = m.reachedAt ? null : await plan(m);
  return {
    id: m.id, name: m.name, due: m.due, reachedAt: m.reachedAt, needs, met: needs.reduce((n, x) => n + x.met, 0), total: needs.reduce((n, x) => n + x.total, 0),
    /** 按现在的计划；达成了的不推。 */
    plan: f && { day: f.day, late: f.late, on: f.on ? await ctx.name(f.on) : null, undated: await seqMap(f.undated, ctx.name) },
  };
}
export type MilestoneView = Awaited<ReturnType<typeof milestoneView>>;

const contextOf = async (app: App, line: Item, reader: string | null, now: Date) => {
  const { stages, columns } = await trackingOverview(app, line.spaceId, null, now.getTime()), { tiers } = await tiersOf(app, line.spaceId);
  return { name: await namer(app, line, reader), choices: choicesOf(stages), stages, columns, tiers: new Map(tiers.map(t => [t.id, t.label])) };
};
/** 给看线的助手的几行。 */
export async function milestoneLines(app: App, line: Item, now: Date): Promise<string[]> {
  const list = await milestonesOf(app, line.id);
  if (!list.length) return [];
  const board = await boardOf(app, line.id, now), ctx = await contextOf(app, line, null, now), plan = forecaster(app, board, await waitsOf(app, [...board.keys()]), now);
  return (await seqMap(list, m => milestoneView(m, board, plan, ctx))).map(m => [`「${m.name}」${m.due ?? "没写日期"}：${m.needs.map(n => n.text).join("；")}`,
    m.reachedAt ? "已经达成" : `到了 ${m.met} / ${m.total} 件`,
    m.plan?.day && `按现在的计划 ${m.plan.day} 能到${m.plan.late ? `，晚 ${m.plan.late} 个工作日，晚在「${m.plan.on!.title ?? "一件事"}」` : ""}`,
    m.plan?.undated.length && `有 ${m.plan.undated.length} 件没有日期，算不准`].filter(Boolean).join("，"));
}

/** 打得开这条共同的线的人才看得到计划。 */
export async function requirePlan(app: App, id: string, reader: string): Promise<Item> {
  const line = await findItem(app, id);
  if (!line || !await isOwner(app, reader) && !(await isShared(app, line) && seesLine(await viewerOf(app, reader), line, true))) throw new HttpError(404, "工作线不存在");
  if (!await isShared(app, line)) throw new HttpError(400, "只有共同的线有里程碑和先后：先在线页加上跟进的人");
  return line;
}
/** 改里程碑、先后和拆分的人：线的主人和代理负责人。 */
export const mayPlan = async (app: App, line: Item, userId: string) => await leadsLine(app, line, userId) && await lineAccess(app, userId, line, "write");
export async function requirePlanner(app: App, id: string, userId: string): Promise<Item> {
  const line = await requirePlan(app, id, userId);
  if (!await mayPlan(app, line, userId)) throw new HttpError(403, "只有这条线的主人和代理负责人能改");
  return line;
}

export type PlanRow = Named & {
  /** 归他自己，能写“我在等谁”。 */
  mine: boolean; over: "done" | null; owner: string | null; tier: string | null; due: string | null; stages: Pick<StageView, "id" | "label" | "stayedDays">[]; signals: SignalView[];
  ticket: { kindLabel: string; key: string; link: string } | null; readAt: string | null; unreadable: boolean;
  waits: (Named & { days: number; origin: Origin; removable: boolean })[]; waitingOn: string | null; blocks: Named[];
};
export async function linePlan(app: App, line: Item, reader: string, now = new Date()) {
  const board = await boardOf(app, line.id, now), ctx = await contextOf(app, line, reader, now), lead = await mayPlan(app, line, reader), pieces = [...board.values()].filter(p => p.over !== "dropped");
  const spaces = [...new Set(pieces.map(p => p.item.spaceId))], mine = new Map(await seqFlatMap(spaces, async s => (await trackingOverview(app, s, reader, now.getTime())).rows.map((r): [string, OverviewRow] => [r.item.id, r])));
  const links = await waitsOf(app, [...board.keys()]), plan = forecaster(app, board, links, now), waits = await openWaits(app, pieces.filter(p => !p.over).map(p => p.item.id), now);
  const rows = await seqFlatMap(pieces, async (p): Promise<PlanRow[]> => {
    const id = p.item.id, named = await ctx.name(id), row = mine.get(id) ?? null, ticket = row?.objects.find(o => o.own) ?? row?.objects[0];
    if (!named.title) return [];
    const waiting = named.canOpen ? p.item.waitingOn : null, own = named.canOpen && p.item.userId === reader;
    return [{
      ...named, mine: own, over: p.over === "done" ? "done" : null, owner: row?.unmatchedOwner ? `${row.unmatchedOwner.name}（未对应）` : row?.owner?.name ?? (row && !named.canOpen ? null : await nameForOthers(app, p.item.userId)),
      tier: p.tier && (ctx.tiers.get(p.tier) ?? null), due: named.canOpen || row ? p.due : null, stages: (row?.stages ?? []).map(({ id, label, stayedDays }) => ({ id, label, stayedDays })), signals: row?.signals ?? [],
      ticket: ticket ? { kindLabel: ticket.kindLabel, key: ticket.key, link: ticket.link } : null, readAt: row?.readAt ?? null, unreadable: !!row?.unreadable,
      waits: await seqMap(waits.get(id) ?? [], async w => { const l = links.find(x => x.itemId === id && x.waitsFor === w.id)!; return { ...await ctx.name(w.id), days: w.days, origin: l.origin, removable: lead || own && l.addedBy === reader }; }),
      waitingOn: waiting && (waiting.startsWith("user:") ? await nameForOthers(app, waiting.slice(5)) : waiting),
      blocks: await seqFlatMap([...waits], async ([down, list]) => (list.some(w => w.id === id) ? [await ctx.name(down)] : [])),
    }];
  });
  const open = pieces.filter(p => !p.over), counts = new Map<string, number>();
  for (const p of open) for (const c of p.row?.columns ?? []) counts.set(c, (counts.get(c) ?? 0) + 1);
  const ids = pieces.map(p => p.item.id), week = new Date(now.getTime() - WEEK_MS).toISOString();
  const moved = new Set([...(ids.length ? (await all<{ id: string }>(app.db, `select distinct item_id id from item_changes where item_id in (${ids.map(() => "?").join(",")}) and type='stage' and noise=0 and at>?`, ...ids, week)).map(r => r.id) : []),
    ...pieces.filter(p => p.over && (p.item.closedAt ?? "") > week).map(p => p.item.id)]);
  // 哪件挡住了别的：它没结束，有没结束的在等它。
  const blocking = new Map<string, { days: number; waits: string[] }>();
  for (const [down, list] of waits) for (const w of list) { const b = blocking.get(w.id) ?? { days: 0, waits: [] }; blocking.set(w.id, { days: Math.max(b.days, w.days), waits: [...b.waits, down] }); }
  const kids = (await seqMap(await childIds(app, line.id), id => getItem(app, id))).filter(i => i.status !== "candidate" && i.status !== "cancelled");
  return {
    milestones: await seqMap(await milestonesOf(app, line.id), m => milestoneView(m, board, plan, ctx)), rows,
    /** 线下还有几件，他连标题也看不到。 */
    hidden: pieces.length - rows.length,
    columns: ctx.columns.flatMap(c => (counts.has(c.key) ? [{ name: c.name, count: counts.get(c.key)! }] : [])),
    /** 最近 7 天动过几件：换了阶段的、做完的。 */
    moved: moved.size, open: open.length,
    blocking: (await seqMap([...blocking], async ([id, b]) => ({ ...await ctx.name(id), days: b.days, waits: await seqMap(b.waits, ctx.name) }))).sort((a, b) => b.waits.length - a.waits.length || b.days - a.days),
    can: { edit: lead },
    ...(lead ? {
      breakdown: await breakdownState(app, line.id),
      /** 只剩一件时能并回一件事项。 */
      fold: kids.length === 1 ? { id: kids[0].id, title: kids[0].title } : null,
      choices: { columns: ctx.choices.column, stages: ctx.choices.stage, tiers: (await tiersOf(app, line.spaceId)).tiers.map(t => ({ id: t.id, label: t.label })), people: await seqFilter(await matchChoices(app, line.spaceId), u => mayFollow(app, u.id, line)) },
    } : {}),
  };
}
export type LinePlan = Awaited<ReturnType<typeof linePlan>>;
/** 这个人写“我在等谁”时，能等的是这几样：他看得到名字的。 */
export async function requireNamed(app: App, line: Item, reader: string, id: string) {
  if (!await one(app.db, "select 1 from items where id=?", id) || !(await (await namer(app, line, reader))(id)).title) throw new HttpError(404, "没有这件事");
}
