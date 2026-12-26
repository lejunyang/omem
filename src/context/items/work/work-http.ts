import { seqFilter, seqMap } from "../../../core/seq.ts";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { audit, can } from "../../../kernel/identity/permissions.ts";
import { privateFilter } from "../../../kernel/identity/visibility/private.ts";
import { requireOpenClass } from "../../../kernel/modules/context-classes.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run, setKv, dbRead } from "../../../core/db.ts";
import { accessibleSpaces, findUser, OWNER, waitingName } from "../../../core/users.ts";
import { HttpError, json, newId, now, zonedParts, zoneMidnight } from "../../../core/util.ts";
import { lineAccess, requireItem, requireLine, writableParents } from "../access.ts";
import { teamLineOverview } from "../members/line-overview.ts";
import { changeFilter, displayName, linePeopleView, memberDetail, memberEnded, memberOverview, seesLine, sharedView, viewerOf } from "../members/member-work.ts";
import { addPerson, followedLines, isShared, leadsLine, managesLine, personOn, removePerson, setLineOwner, setSteward, sharedLine, sharedRootOf, updatePerson } from "../members/people.ts";
import { undoJoin } from "../members/shared-lines.ts";
import { accountProblem, assistView, lineRoutine, membersAssist, setLineRoutine } from "../members/member-routine.ts";
import { selfAssistSchema } from "../../../kernel/config/setting-levels.ts";
import { setAssist, setSelfAssist, todayAtFor, type AssistPatch } from "../../../kernel/identity/member-assist.ts";
import { buildToday, todayText } from "../today.ts";
// Its answer handler (member-progress) must be in place before any answer comes in.
import "../members/member-progress.ts";
import { pendingActions, pendingView } from "../pending.ts";
import { chatName } from "../../../loops/chat/owner-now.ts";
import { itemContext, listContexts } from "../../../loops/intake/listen.ts";
import { CHANGE_COLS, CHANGE_TYPES, changeLite, lineTimeline, refTargets, textTargets, type ChangeLite } from "../changes/changes.ts";
import { yieldsOf } from "../../../kernel/runs/handling.ts";
import { endedLines, endReason, guardsOf, setLinePhase } from "../changes/lifecycle.ts";
import { decideNext, NEXT_KINDS, nextOf, type NextKind, type NextLite } from "./lines.ts";
import { materialViews } from "./materials.ts";
import { setParent } from "../parent.ts";
import { externalView, providerState } from "../providers.ts";
import { addItemEvent, getItem, isClosed, listItems, type Item, type LineNow } from "../store.ts";
import { ancestorIds, descendantIds, openUnder, rootOf } from "../tree.ts";
import { isTentative } from "../tentative.ts";

/**
 * The work page (docs/v2/status.md “工作线”): every line with where it stands, its last key changes ending in its
 * next steps, its work items with their flow stages, and everything waiting for the owner in one place;
 * a line's or work item's own page with its timeline, people, chats and materials. Owner-only routes
 * (auth/routes.ts); everything is the caller's own items in the spaces they may read.
 */
export type ItemLite = { id: string; title: string; kind: string; status: string; dueAt: string | null; remindAt: string | null; waitingOn: string | null; spaceId: string; updatedAt: string };
/** `assignee`: who holds the stage now (loops/flows/people.ts); a person other than the owner when `waitingOn` is their name. */
export type StageLite = { id: string; name: string; state: string; enteredAt: string | null; doneAt: string | null; waitingOn: string | null; assignee?: string | null };
export type FlowLite = { name: string; stages: StageLite[]; current: { id: string; name: string; state: string } | null };
/** `userId`: whose it is (on a shared line, items/people.ts, the items under it are several people's). */
export type Child = { id: string; title: string; kind: string; status: string; dueAt: string | null; parentId: string | null; waitingOn: string | null; flow: FlowLite | null; userId?: string; children?: Child[] };
export type Line = {
  id: string; title: string; kind: string; status: string; dueAt: string | null; spaceId: string; now: LineNow | null;
  counts: { changes: number; today: number; lastAt: string | null }; timeline: ChangeLite[]; next: NextLite[]; children: Child[];
  listen: { id: string; assist: string } | null;
  /** Its phase (items/lifecycle.ts): null 进行中, `watching` 观察中 until `watchUntil`. */
  phase: "watching" | null; phaseSince: string | null; watchUntil: string | null;
  /** While watching, what still holds it: metrics past their mark this week, problems not closed, items not closed. */
  watch?: { flaggedMetrics: number; openProblems: number; openItems: number };
  /** A line the assistant put together and the owner has not kept yet (items/tentative.ts): 留下 / 解散 on the work page. */
  tentative?: boolean;
};
export type GateLite = { itemId: string; title: string; flowName: string; stage: { id: string; name: string; state: string }; since: string; askId: string | null };
export type ChatActivity = { chatId: string; name: string; total: number; perDay: number[]; lastAt: string | null };

const lite = async (app: App, i: Item): Promise<ItemLite> => ({ id: i.id, title: i.title, kind: i.kind, status: i.status, dueAt: i.dueAt, remindAt: i.remindAt, waitingOn: await waitingName(app, i.waitingOn), spaceId: i.spaceId, updatedAt: i.updatedAt });
const OPEN = "status not in ('done','cancelled','expired','candidate')";

/** A work item's flow: every stage with its state and dates, and the one it is at (waiting on the owner first, then under way, then next). */
export async function flowLite(app: App, itemId: string): Promise<FlowLite | null> {
  const f = await one<{ definition: string; ended_at: string | null }>(app.db, "select definition, ended_at from item_flows where item_id = ?", itemId);
  if (!f) return null;
  const def = json<{ name?: string; stages?: { id: string; name: string }[] }>(f.definition, {});
  const rows = new Map((await all<{ stage_id: string; state: string; entered_at: string | null; done_at: string | null; waiting_on: string | null; by: string | null; assignee: string | null }>(app.db, `select stage_id, state, entered_at, done_at, waiting_on, "by", assignee from item_stages where item_id = ?`, itemId)).map((r) => [r.stage_id, r]));
  const stages = (def.stages ?? []).map((s) => {
    const r = rows.get(s.id);
    return { id: s.id, name: s.name, state: r?.state ?? "pending", enteredAt: r?.entered_at ?? null, doneAt: r?.done_at ?? null, waitingOn: r?.waiting_on ?? null, by: r?.by ?? null, assignee: r?.assignee ?? null };
  });
  const pick = f.ended_at ? undefined
    : stages.find((s) => s.state === "gated" || s.state === "blocked" || s.waitingOn === "owner" || (s.state === "doing" && s.by === "owner"))
      ?? stages.find((s) => s.state === "doing") ?? stages.find((s) => s.state === "pending" || s.state === "stale");
  return { name: def.name ?? "", stages: stages.map(({ by: _by, ...s }) => s), current: pick ? { id: pick.id, name: pick.name, state: pick.state } : null };
}

/** The items under one, level by level (candidates left out), open ones first. */
export async function childrenOf(app: App, id: string, viewer: string, depth = 0): Promise<Child[]> {
  if (depth > 3) return [];
  const own = await privateFilter(app, viewer, "items");
  const rows = await all<{ id: string; title: string; kind: string; status: string; due_at: string | null; parent_id: string | null; waiting_on: string | null; u: string }>(app.db,
    `select id, title, kind, status, due_at, parent_id, waiting_on, coalesce(user_id,'owner') u from items where parent_id = ? and status != 'candidate' and ${own.sql}
      order by case when status in ('done','cancelled','expired') then 1 else 0 end, created_at, id`, id, ...own.params);
  return seqMap(rows, async (r) => {
    const kids = await childrenOf(app, r.id, viewer, depth + 1);
    return { id: r.id, title: r.title, kind: r.kind, status: r.status, dueAt: r.due_at, parentId: r.parent_id, waitingOn: await waitingName(app, r.waiting_on), flow: await flowLite(app, r.id), userId: r.u, ...(kids.length ? { children: kids } : {}) };
  });
}

/** The next steps of an item as the work pages show them: with what their references name (an item, a run). */
async function nextView(app: App, itemId: string, userId: string): Promise<NextLite[]> {
  return seqMap(await nextOf(app, itemId, ["open", "doing"]), async (n) => {
    const targets = await refTargets(app, n.refs, userId);
    return targets ? { ...n, refTargets: targets } : n;
  });
}

/** Midnight of today where the owner is, as an ISO time. */
const todayStart = (app: App) => zoneMidnight(zonedParts(new Date(), app.config.timezone).date, app.config.timezone).toISOString();

async function lineView(app: App, item: Item, viewer: string): Promise<Line> {
  const ids = [item.id, ...await descendantIds(app, item.id, undefined, viewer)];
  const marks = ids.map(() => "?").join(",");
  const counts = (await one<{ n: number; today: number; last: string | null }>(app.db, `select count(*) n, coalesce(sum(at >= ?), 0) today, max(at) last from item_changes where item_id in (${marks}) and noise = 0`, todayStart(app), ...ids))!;
  const c = await itemContext(app, item.id);
  const g = item.phase === "watching" ? await guardsOf(app, item) : null;
  return {
    id: item.id, title: item.title, kind: item.kind, status: item.status, dueAt: item.dueAt, spaceId: item.spaceId, now: item.now,
    counts: { changes: counts.n, today: counts.today, lastAt: counts.last },
    timeline: (await lineTimeline(app, item.id, { limit: 6 })).reverse(),
    next: await nextView(app, item.id, item.userId),
    children: await childrenOf(app, item.id, viewer),
    listen: c && c.status === "active" ? { id: c.id, assist: c.knobs.assist ?? "off" } : null,
    phase: item.phase, phaseSince: item.phaseSince, watchUntil: item.watchUntil,
    ...(g ? { watch: { flaggedMetrics: g.flaggedMetrics, openProblems: g.openProblems, openItems: g.openItems } } : {}),
    ...(item.kind === "line" && await isTentative(app, item.id) ? { tentative: true } : {}),
    ...await sharedView(app, item, OWNER),
  };
}

/** The caller's open items in spaces they may read. */
async function myItems(app: App, userId: string, opts: { status?: string } = {}) {
  const allowed = await accessibleSpaces(app, userId);
  return listItems(app, { viewer: userId, status: opts.status ?? "active", userId, limit: 2000, ...(allowed ? { spaceIds: allowed } : {}) });
}

export async function workOverview(app: App, userId: string) {
  const items = await myItems(app, userId);
  const top = items.filter((i) => !i.parentId);
  const withChildren = new Set((await all<{ parent_id: string }>(app.db, `select distinct parent_id from items where parent_id is not null and ${OPEN}`)).map((r) => r.parent_id));
  const flowing = new Set((await all<{ item_id: string }>(app.db, "select item_id from item_flows where ended_at is null")).map((r) => r.item_id));
  const listened = new Set((await listContexts(app, { kind: "item", activeOnly: true })).map((c) => c.itemId).filter((x): x is string => !!x));
  const isLine = (i: Item) => i.kind === "line" || i.phase === "watching" || withChildren.has(i.id) || flowing.has(i.id) || listened.has(i.id);
  const lines: (Line & { mine?: boolean; person?: { id: string; name: string }; can?: { edit: boolean; operate: boolean } })[] =
    await seqMap(top.filter(isLine).sort((a, b) => Number(b.kind === "line") - Number(a.kind === "line") || b.updatedAt.localeCompare(a.updatedAt)), (i) => lineView(app, i, userId));
  // Shared lines a member keeps that the owner is on (items/people.ts): read whole, theirs to push.
  if (userId === OWNER) for (const id of await followedLines(app, OWNER)) {
    const l = await getItem(app, id);
    if (l.userId !== OWNER) lines.push({ ...await lineView(app, l, userId), mine: false, person: { id: l.userId, name: await displayName(app, l.userId) }, can: { edit: true, operate: true } });
  }
  const loose = await seqMap(top.filter((i) => !isLine(i)), (i) => lite(app, i));

  const allowed = await accessibleSpaces(app, userId);
  const { pending, asks, gates, candidates, changes, drafts, roots } = await pendingView(app, userId);
  const changeViews = await seqMap(changes, r => changeLite(app, r, roots));
  const places = await seqMap(await listContexts(app, { kind: "place", activeOnly: true, userId }), async (c) => ({
    id: c.id, name: c.name, openProblems: (await one<{ n: number }>(app.db, "select count(*) n from listen_problems where context_id = ? and state != 'closed'", c.id))?.n ?? 0,
  }));
  // Lines that ended lately (items/lifecycle.ts); older ones page through /api/work/ended.
  const ended = await endedLines(app, userId, { limit: 20, spaces: allowed });
  return { lines, loose, pending, waiting: { total: pending.length, asks, gates, candidates: await seqMap(candidates, (i) => lite(app, i)), changes: changeViews, drafts }, places, ended: ended.items, endedMore: ended.more };
}

/** Changes of the caller's items by day, filtered by type, origin and line; the days of the range with their counts. */
export async function workActivities(app: App, userId: string, q: { from?: string; to?: string; type?: string; origin?: string; line?: string; noise?: boolean }) {
  const tz = app.config.timezone;
  const today = zonedParts(new Date(), tz).date;
  const to = q.to ?? today;
  const from = q.from ?? new Date(Date.parse(`${to}T00:00:00Z`) - 29 * 86400_000).toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) throw new HttpError(400, "from / to 用 YYYY-MM-DD，from 不晚于 to");
  const start = zoneMidnight(from, tz).toISOString();
  const end = zoneMidnight(new Date(Date.parse(`${to}T00:00:00Z`) + 86400_000).toISOString().slice(0, 10), tz).toISOString();
  const types = q.type ? q.type.split(",").filter((t) => (CHANGE_TYPES as readonly string[]).includes(t)) : [];
  const origins = q.origin ? q.origin.split(",").filter(Boolean) : [];
  const member = userId !== OWNER;
  // Someone else: the owner's lines in their 看工作线 spaces and their own, item by item (items/member-work.ts).
  const viewer = member ? await viewerOf(app, userId) : null;
  const sees = viewer ? changeFilter(app, viewer) : null;
  const allowed = viewer ? [...new Set([...viewer.work, ...viewer.own])] : null;
  const ids = q.line ? [q.line, ...await descendantIds(app, q.line, allowed ?? undefined, userId)] : null;
  if (q.line && (sees ? !await sees(q.line) : (await getItem(app, q.line)).userId !== OWNER)) throw new HttpError(403, "不能查看他人的工作线");
  const rows = await seqFilter(await all<Parameters<typeof changeLite>[1] & { space_id: string }>(app.db,
    `select ${CHANGE_COLS}, i.space_id from item_changes c join items i on i.id = c.item_id
      where coalesce(i.user_id,'owner') in (?, ?) and c.at >= ? and c.at < ?
        ${allowed ? "and i.space_id in (select value from json_each(?)) and i.status not in ('candidate','waiting','snoozed') and c.status in ('noted','confirmed')" : ""}
        ${types.length ? `and c.type in (${types.map(() => "?").join(",")})` : ""}
        ${origins.length ? `and c.origin in (${origins.map(() => "?").join(",")})` : ""}
        ${ids ? `and c.item_id in (${ids.map(() => "?").join(",")})` : ""}
        ${q.noise ? "" : "and c.noise = 0"}
      order by c.at desc, c.id desc limit 2000`, OWNER, member ? userId : OWNER, start, end, ...(allowed ? [JSON.stringify(allowed)] : []), ...types, ...origins, ...(ids ?? [])), async (r) => !sees || await sees(r.item_id));
  const byDay = new Map<string, number>();
  for (const r of rows) { const d = zonedParts(r.at, tz).date; byDay.set(d, (byDay.get(d) ?? 0) + 1); }
  // Every row counts in its day; only the ones shown are looked up further (their line, what their references name).
  const lines = new Map<string, { id: string; title: string }>();
  const items = await seqMap(rows.slice(0, 300), async r => viewer ? { id: r.id, at: r.at, type: r.type, summary: r.summary, itemId: r.item_id, itemTitle: r.title } : await changeLite(app, r, lines));
  const days: { date: string; count: number }[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`) && days.length < 400; t += 86400_000) {
    const d = new Date(t).toISOString().slice(0, 10);
    days.push({ date: d, count: byDay.get(d) ?? 0 });
  }
  return { days, items };
}

/** Message counts of the line's groups: all of them, and day by day over the last 14 days where the owner is, by the (chat_id, create_ms) index. */
export async function chatActivity(app: App, chats: string[]): Promise<ChatActivity[]> {
  const tz = app.config.timezone;
  const today = zonedParts(new Date(), tz).date;
  const first = zoneMidnight(new Date(Date.parse(`${today}T00:00:00Z`) - 13 * 86400_000).toISOString().slice(0, 10), tz).getTime();
  return (await seqMap(chats, async (chatId) => {
    const sum = (await one<{ n: number; last: number | null }>(app.db, "select count(*) n, max(create_ms) last from lark_messages where chat_id = ?", chatId))!;
    const perDay = Array.from({ length: 14 }, () => 0);
    for (const r of await all<{ d: number; n: number }>(app.db, "select cast((create_ms - ?) / 86400000 as integer) d, count(*) n from lark_messages where chat_id = ? and create_ms >= ? group by d", first, chatId, first))
      if (r.d >= 0 && r.d < 14) perDay[r.d] += r.n;
    return { chatId, name: await chatName(app, chatId), total: sum.n, perDay, lastAt: sum.last ? new Date(sum.last).toISOString() : null };
  })).sort((a, b) => (b.lastAt ?? "").localeCompare(a.lastAt ?? ""));
}

/** `checked`: the caller made sure this person may read it whole (items/member-work.ts memberDetail: their own shared line with nothing hidden). */
export async function workDetail(app: App, id: string, userId: string, checked = false) {
  const item = await getItem(app, id);
  // The owner reads a shared line someone else keeps, and the items on it (items/people.ts).
  if (item.userId !== userId && !checked && !(userId === OWNER && await sharedRootOf(app, id))) throw new HttpError(403, "不能查看他人的事项");
  const allowed = await accessibleSpaces(app, userId);
  if (allowed && !allowed.includes(item.spaceId)) throw new HttpError(403, `不能访问空间 ${item.spaceId}`);
  const ancestors = await seqMap((await ancestorIds(app, id)).reverse(), async (a) => ({ id: a, title: (await one<{ title: string }>(app.db, "select title from items where id = ?", a))?.title ?? a }));
  const root = await rootOf(app, id);
  const { contextChats } = await import("../../../loops/intake/listen-items.ts");
  const c = await itemContext(app, root);
  // The groups its 关注 reads (the items' chats, with the owner's additions and removals on the line page).
  let chats: string[] = [];
  try { chats = await contextChats(app, root, c); } catch { /* the line is gone */ }
  const f = await flowLite(app, id);
  const closed = isClosed(item.status);
  // The platform entry it was brought in from (items/providers.ts), for its subscriber only.
  let external: ReturnType<typeof externalView> | null = null;
  try { const synced = await providerState(app, userId, id); external = synced && externalView(synced); } catch { /* the subscription is gone, or is someone else's */ }
  const next = await nextView(app, id, userId), reason = closed ? await endReason(app, id) : null;
  // Each change says who noted it and who added to it (items/changes.ts); the paths that stepped aside on
  // the messages behind them, and why (core/handling.ts), on the change and counted for the line.
  const timeline: (ChangeLite & { yields?: { label: string; to: string; reason: string; at: string }[] })[] = await lineTimeline(app, id, { limit: 200 });
  const yields = await yieldsOf(app, timeline.flatMap((c) => c.sourceKey?.startsWith("lark:") ? [c.sourceKey.replace(/~\d+$/, "")] : []), 60);
  for (const c of timeline) {
    const mine = yields.filter((y) => `lark:${y.event}` === c.sourceKey?.replace(/~\d+$/, "")).map(({ event: _e, actor: _a, ...y }) => y);
    if (mine.length) c.yields = mine;
  }
  return {
    item, ...(external ? { external } : {}), ancestors, now: item.now, next,
    // Items and runs named by id inside the page's own text (the goal, the state, reasons), with their titles.
    refTargets: await textTargets(app, [
      item.detail, item.now?.text, item.now?.summary, reason, ...(item.now?.weeks ?? []).map((w) => w.text),
      ...next.flatMap((n) => [n.text, n.why]), ...timeline.flatMap((c) => [c.summary, c.detail, c.risk, c.next]),
    ], userId),
    // Its life (items/lifecycle.ts): the phase, when it ended and why, its closing summary, how many under it are open.
    phase: item.phase, phaseSince: item.phaseSince, watchUntil: item.watchUntil,
    summary: item.now?.summary ?? null,
    ended: closed ? { at: item.closedAt, status: item.status, reason } : null,
    openUnder: await openUnder(app, id),
    children: await childrenOf(app, id, userId),
    timeline,
    yielded: { count: yields.length, recent: yields.slice(0, 10).map(({ event: _e, actor: _a, ...y }) => y) },
    chats: await chatActivity(app, chats),
    materials: await materialViews(app, id, userId),
    listen: c ? { id: c.id, status: c.status } : null,
    flow: f ? { ...f, waitingOn: f.stages.find((s) => s.id === f.current?.id)?.waitingOn ?? null } : null,
    // A line in a shared space: who is on it and the items put on it (items/people.ts, items/shared-lines.ts).
    ...(id === root ? await linePeopleView(app, item, userId, null) : {}),
  };
}

function body<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const r = schema.safeParse(input ?? {});
  if (!r.success) throw new HttpError(400, `参数不对：${r.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("；")}`);
  return r.data;
}


/** A next step the person writes on their own line (or work item) by hand: no run, no card. */
export async function addNext(app: App, itemId: string, userId: string, n: { text: string; why?: string; kind?: NextKind }) {
  const item = await requireLine(app, itemId, userId, "write");
  if (!await leadsLine(app, item, userId)) throw new HttpError(403, "只能给自己的事项写下一步");
  if (isClosed(item.status)) throw new HttpError(409, "这件事已经结束了");
  const id = newId("nx"), at = now();
  await run(app.db, "insert into item_next(id,item_id,text,why,refs,kind,status,run_id,created_at,updated_at) values(?,?,?,?,'[]',?,'open',null,?,?)", id, item.id, n.text.trim(), n.why?.trim() ?? "", n.kind ?? "read", at, at);
  await addItemEvent(app, item.id, "note", `写了下一步：${n.text.trim()}`, "user");
  await app.emit({ type: "changed", entity: "item", id: item.id, spaceId: item.spaceId });
  return (await nextOf(app, item.id)).find((x) => x.id === id)!;
}

/** Both halves, for a server without the module host (tests). The service registers each on its own. */
export function registerWorkRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  registerWorkCoreRoutes(server, app, who);
  registerLineRoutes(server, app, who);
}

/**
 * The core's (src/app/http/server.ts): what waits for the person across modules, the routine work and the
 * assistant of members (flows run on the routine too), an item's parent, a change marked 对我没用.
 */
export function registerWorkCoreRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  server.get("/api/pending", async (req) => pendingActions(app, who(req)));
  // The routine work on one's own lines (items/member-routine.ts): whether it runs and why not.
  server.get("/api/work/routine", async (req) => dbRead(async () => {
    const q = body(z.object({ user: z.string().max(100).optional() }), req.query);
    const target = q.user ?? who(req);
    if (target !== who(req) && who(req) !== OWNER && !await can(app, who(req), "settings.members")) throw new HttpError(403, "只能看自己的");
    return lineRoutine(app, target);
  }));
  // Turning it on or off is the owner's alone (its override for the member in `members.assist`).
  server.put("/api/work/routine", async (req) => {
    const b = body(z.object({ on: z.boolean(), user: z.string().max(100).optional() }), req.body);
    if (who(req) !== OWNER) throw new HttpError(403, "例行推进由本人在 设置 → 成员 里打开或关掉");
    const target = b.user ?? who(req);
    if (!await findUser(app, target)) throw new HttpError(404, "没有这个人");
    const r = await setLineRoutine(app, target, b.on);
    await audit(app, who(req), b.on ? "line-routine.on" : "line-routine.off", target);
    return r;
  });
  // 成员的助手 (core/member-assist.ts): the owner's defaults and overrides; each member's view of them.
  server.get("/api/members/assist", async () => dbRead(async () => membersAssist(app)));
  server.put("/api/members/assist", async (req) => {
    const b = body(z.object({ defaults: z.record(z.string(), z.unknown()).optional(), people: z.record(z.string().max(100), z.record(z.string(), z.unknown()).nullable()).optional() }), req.body);
    await setAssist(app, b as AssistPatch);
    await audit(app, who(req), "settings.update", "settings", { changes: { members: ["members.assist"] }, people: Object.keys(b.people ?? {}) });
    return membersAssist(app);
  });
  server.get("/api/members/:id/assist", async (req) => dbRead(async () => {
    const id = (req.params as { id: string }).id;
    const u = await findUser(app, id);
    if (!u || u.role === "owner") throw new HttpError(404, "没有这个成员");
    return { ...await assistView(app, id), defaults: app.config.members.assist.defaults, ownerTodayAt: todayAtFor(app, OWNER) };
  }));
  server.get("/api/me/assist", async (req) => dbRead(async () => (who(req) === OWNER ? { owner: true } : await assistView(app, who(req)))));
  // 成员自己的推送、每日事项卡，和团队线问进度的时段、能不能在群里 @ 他。
  server.put("/api/me/assist", async (req) => {
    if (who(req) === OWNER) throw new HttpError(400, "本人的推送和每天的卡在 设置 → 通知与打扰 里改");
    const b = body(selfAssistSchema, req.body);
    await setSelfAssist(app, who(req), b);
    await audit(app, who(req), "member-assist.self", who(req), b);
    return assistView(app, who(req));
  });
  server.put("/api/items/:id/parent", async (req) => {
    const id = (req.params as { id: string }).id;
    const b = body(z.object({ parent: z.string().nullable() }), req.body);
    const item = await requireItem(app, id, who(req), "write");
    if (item.userId !== who(req)) throw new HttpError(403, "不能修改他人的事项");
    await writableParents(app, who(req), item.parentId, b.parent);
    return setParent(app, id, b.parent, "user");
  });
  // “对我没用”: the change stays, the timeline leaves it out (and follow learns from it).
  server.put("/api/item-changes/:id/noise", async (req) => {
    const id = (req.params as { id: string }).id;
    const b = body(z.object({ noise: z.boolean() }), req.body);
    const c = await one<{ item_id: string }>(app.db, "select item_id from item_changes where id = ?", id);
    if (!c) throw new HttpError(404, "没有这条变化");
    const item = await requireItem(app, c.item_id, who(req), "operate");
    if (item.userId !== who(req)) throw new HttpError(403, "不能修改他人的事项");
    await run(app.db, "update item_changes set noise = ?, updated_at = ? where id = ?", b.noise ? 1 : 0, now(), id);
    await app.emit({ type: "changed", entity: "item", id: item.id, spaceId: item.spaceId });
    return { id, noise: b.noise };
  });
}

/** The lines module's (src/context/items/lines/module.ts): the work page, a line's or work item's page, its people and next steps. */
export function registerLineRoutes(server: FastifyInstance, app: App, who: (req: FastifyRequest) => string) {
  // Someone other than the owner: the lines they may read and their own (items/member-work.ts).
  server.get("/api/work", async (req) => dbRead(async () => (who(req) === OWNER ? workOverview(app, OWNER) : memberOverview(app, who(req)))));
  server.get("/api/work/activities", async (req) => {
    const q = body(z.object({ from: z.string().optional(), to: z.string().optional(), type: z.string().optional(), origin: z.string().optional(), line: z.string().optional(), noise: z.coerce.boolean().optional() }), req.query);
    return workActivities(app, who(req), q);
  });
  server.get("/api/work/ended", async (req) => {
    const q = body(z.object({ before: z.string().max(40).optional(), q: z.string().max(100).optional(), limit: z.coerce.number().int().min(1).max(100).optional() }), req.query);
    return who(req) === OWNER ? await endedLines(app, OWNER, q) : await memberEnded(app, await viewerOf(app, who(req)), q);
  });
  // “今天” as it reads for this person now (items/today.ts), without the choices: those are on the work page.
  server.get("/api/work/today", async (req) => {
    const built = await buildToday(app, new Date(), who(req));
    return { text: built ? todayText(built) : null };
  });
  server.get("/api/work/lines/:id/overview", async (req) => {
    const { id } = req.params as { id: string };
    const { stallDays } = body(z.object({ stallDays: z.coerce.number().int().positive().optional() }), req.query);
    return teamLineOverview(app, id, who(req), Date.now(), stallDays);
  });
  server.put("/api/lines/:id/settings", async (req) => {
    const { id } = req.params as { id: string };
    const { ask } = body(z.strictObject({ ask: z.boolean() }), req.body);
    const line = await sharedLine(app, id);
    const actor = who(req);
    if (!line || !(await lineAccess(app, actor, line, "write") || await can(app, actor, "space.manage", line.spaceId)))
      throw new HttpError(403, "只有共同的线的主人、代理负责人和所在空间的管理员可以设置是否问进度");
    requireOpenClass("items", line, "设置团队线问进度");
    if (ask) await run(app.db, "delete from kv where key = ?", `line_ask:${id}`);
    else await setKv(app.db, `line_ask:${id}`, "false", false);
    await audit(app, actor, "line.ask", id, { ask });
    await app.emit({ type: "changed", entity: "item", id, spaceId: line.spaceId });
    return { ask };
  });
  server.get("/api/work/:id", async (req) => dbRead(async () => {
    const id = (req.params as { id: string }).id;
    if (who(req) !== OWNER) return memberDetail(app, id, who(req));
    const d = await workDetail(app, id, OWNER);
    // On a shared line someone else keeps (items/people.ts): theirs to push; the owner reads it whole.
    const whose = d.item.userId !== OWNER ? { mine: false, person: { id: d.item.userId, name: await displayName(app, d.item.userId) } } : {};
    return { ...d, ...whose, can: { edit: true, operate: true } };
  }));
  // 进行中 / 观察中 / 结束 / 放弃 from the line's page (items/lifecycle.ts); ending with items open under it needs closeChildren.
  server.put("/api/work/:id/phase", async (req) => {
    const id = (req.params as { id: string }).id;
    const b = body(z.object({ phase: z.enum(["active", "watching", "done", "cancelled"]), closeChildren: z.boolean().optional(), days: z.number().int().min(1).max(60).optional(), reason: z.string().max(300).optional() }), req.body);
    const before = await requireLine(app, id, who(req), "operate");
    const allowed = await accessibleSpaces(app, who(req));
    if (allowed && !allowed.includes(before.spaceId)) throw new HttpError(403, `不能访问空间 ${before.spaceId}`);
    const it = await setLinePhase(app, id, who(req), b);
    return { id: it.id, status: it.status, phase: it.phase, phaseSince: it.phaseSince, watchUntil: it.watchUntil, closedAt: it.closedAt };
  });
  // A line the assistant put together (items/tentative.ts): its person keeps it, or dissolves it (the items under it stay).
  server.post("/api/work/:id/tentative", async (req) => {
    const id = (req.params as { id: string }).id;
    const b = body(z.object({ keep: z.boolean() }), req.body);
    await requireLine(app, id, who(req), "operate");
    const { keepLine, dissolveLine } = await import("./lines.ts");
    const it = b.keep ? await keepLine(app, id, who(req)) : await dissolveLine(app, id, who(req));
    return { id: it.id, status: it.status };
  });
  server.post("/api/work/:id/refresh", async (req) => {
    const id = (req.params as { id: string }).id;
    await requireLine(app, id, who(req), "operate");
    // “更新” first re-reads what the flows on this line follow (a branch pushed outside, a merged request, an
    // answered card): the stage states are most of what the page shows, and they need no model to recheck.
    const { advanceFlowNow } = await import("../../../loops/flows/engine.ts");
    const flows = await all<{ id: string }>(app.db, `select i.id from items i join item_flows f on f.item_id=i.id
      where (i.id=? or i.parent_id=?) and f.ended_at is null and i.status not in ('done','cancelled','expired')`, id, id);
    for (const flow of flows) await advanceFlowNow(app, flow.id).catch(e => console.warn(`[omem] 更新时重查流程失败 ${flow.id}`, e));
    const { refreshLine } = await import("../../../loops/intake/listen-assist.ts");
    const r = await refreshLine(app, id, who(req));
    return { runId: r.id, status: r.status };
  });
  // A line's people (items/people.ts): its 主人 and the owner add and change them; each person changes their own and leaves.
  const peopleLine = async (req: FastifyRequest) => {
    const line = await getItem(app, (req.params as { id: string }).id);
    const caller = who(req);
    if (caller !== OWNER && line.userId !== caller && !seesLine(await viewerOf(app, caller), line, await isShared(app, line))) throw new HttpError(404, "工作线不存在");
    return line;
  };
  const focusBody = z.object({ types: z.array(z.string().max(20)).max(12).optional(), words: z.array(z.string().max(20)).max(12).optional(), note: z.string().max(200).optional() });
  server.post("/api/work/:id/people", async (req) => {
    const line = await peopleLine(req);
    const b = body(z.object({ user: z.string().max(100).optional(), role: z.string().max(60).optional(), focus: focusBody.optional() }).strict(), req.body);
    const target = b.user ?? who(req);
    if (target !== who(req) && !await managesLine(app, line, who(req))) throw new HttpError(403, "只有这条线的主人、代理负责人和本人能加别人");
    return addPerson(app, line.id, target, { role: b.role, focus: b.focus }, who(req));
  });
  server.patch("/api/work/:id/people/:user", async (req) => {
    const line = await peopleLine(req);
    const target = (req.params as { user: string }).user;
    const b = body(z.object({ role: z.string().max(60).optional(), focus: focusBody.optional(), muted: z.boolean().optional() }).strict(), req.body);
    if (target !== who(req) && !await managesLine(app, line, who(req))) throw new HttpError(403, "只能改自己的角色和关注点");
    if (b.muted !== undefined && target !== who(req)) throw new HttpError(403, "收不收这条线的变化由本人自己定");
    return updatePerson(app, line.id, target, b);
  });
  server.delete("/api/work/:id/people/:user", async (req) => {
    const line = await peopleLine(req);
    const target = (req.params as { user: string }).user;
    if (target !== who(req) && !await managesLine(app, line, who(req))) throw new HttpError(403, "只能自己退出");
    if (!await personOn(app, line.id, target)) throw new HttpError(404, "不在这条线上");
    return { removed: await removePerson(app, line.id, target, who(req)) };
  });
  // 代理负责人 (items/people.ts setSteward): whoever leads the line names one, and so may the space's managers, who are told when a line lost its 主人.
  server.put("/api/work/:id/steward", async (req) => {
    const line = await peopleLine(req), actor = who(req);
    const b = body(z.strictObject({ user: z.string().min(1).max(100), on: z.boolean() }), req.body);
    if (!await managesLine(app, line, actor) && !await can(app, actor, "space.manage", line.spaceId)) throw new HttpError(403, "只有这条线的主人、代理负责人和所在空间的管理员能指定代理负责人");
    return setSteward(app, line.id, b.user, b.on, actor);
  });
  // The owner hands a shared line to someone else on it (主人: who made it, until the owner says otherwise).
  server.put("/api/work/:id/owner", async (req) => {
    const id = (req.params as { id: string }).id;
    const b = body(z.object({ user: z.string().min(1).max(100) }).strict(), req.body);
    if (who(req) !== OWNER) throw new HttpError(403, "只有本人能换线的主人");
    const before = (await getItem(app, id)).userId;
    const it = await setLineOwner(app, id, b.user);
    await audit(app, who(req), "line.owner", id, { from: before, to: b.user });
    return { id: it.id, userId: it.userId };
  });
  // 不是同一件事 (items/shared-lines.ts): an item put on a shared line goes back where it was, not put there again.
  server.post("/api/line-joins/:id/undo", async (req) => {
    const it = await undoJoin(app, (req.params as { id: string }).id, who(req));
    return { id: it.id, parentId: it.parentId, spaceId: it.spaceId };
  });
  server.post("/api/work/:id/next", async (req) => {
    const b = body(z.object({ text: z.string().trim().min(1).max(300), why: z.string().max(500).optional(), kind: z.enum(NEXT_KINDS).optional() }), req.body);
    return addNext(app, (req.params as { id: string }).id, who(req), b);
  });
  server.put("/api/item-next/:id", async (req) => {
    const b = body(z.object({ status: z.enum(["doing", "declined", "done"]) }), req.body);
    const id = (req.params as { id: string }).id;
    const n = await one<{ item_id: string }>(app.db, "select item_id from item_next where id = ?", id);
    if (!n) throw new HttpError(404, `没有这条下一步：${id}`);
    await requireLine(app, n.item_id, who(req), "operate");
    // A member's “就这么做” runs on the account sources the owner allows for them, in order (items/member-routine.ts).
    const problem = b.status === "doing" && await accountProblem(app, who(req));
    if (problem) throw new HttpError(409, problem);
    return decideNext(app, id, b.status, who(req));
  });
}
