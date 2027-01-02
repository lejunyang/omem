import { seqFilter, seqFlatMap, seqMap } from "../../core/seq.ts";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../core/app.ts";
import { all, one, run, tx, dbTurn } from "../../core/db.ts";
import { commitLibrary } from "../../core/git.ts";
import { HttpError, json, newId, now } from "../../core/util.ts";
import { audit, can } from "../../kernel/identity/permissions.ts";
import { cancelRun } from "../../kernel/agent/run/runs.ts";
import { scheduleIngest } from "../sources/jobs/ingest.ts";
import { leftUnread } from "../sources/intake/chat-copies.ts";
import { indexItems } from "../search/rows/store.ts";
import { CARRIERS, onlyAbout } from "./cited.ts";
import { dropHeld, heldTitles, Hold } from "./held.ts";
import { block, fileHeld, GONE_TITLE, hide, unhide, type HideItem } from "./hide.ts";
import { describe, elsewhere, makePlan, planAgain, type Impact, type Leftover, type Plan } from "./plan.ts";
import { callOff, conclude, rewriteErased } from "./rewrite.ts";
import { addPrints, contextOf, detailOf, itemsOf, UNDO_HOURS, waits, type Detail, type Item, type Receipt, type Row } from "./rows.ts";
import type { Scope } from "./scope.ts";
import { settle } from "./settle.ts";
import { newSweep, sweepOf, sweepPage } from "./traces.ts";

/**
 * Deleting on purpose (docs/v2/context/capture-privacy.md 第 4 节): what it would touch (`preview`), out of sight at once
 * (`confirm`), wiped a day later or right away (`goOn`). In between it can be taken back (`undo`). What rests on other
 * things too is settled when the rest is wiped (settle.ts), pages and memories written again after it (rewrite.ts); the
 * person's other devices carry it out after this one (devices.ts).
 */

/** Read only: what a deletion would take, what stands on more than it, and what cannot be reached. */
export async function preview(app: App, userId: string, scope: Scope, except?: string[]): Promise<Impact> {
  return describe(app, userId, await makePlan(app, userId, scope, new Set(except)));
}

/** `except`: the keys unticked on the list. `now`: no day to change their mind. `byRule`: a rule of theirs asks for it, and goes on deciding: nothing is put on “别再收”. */
export async function confirm(app: App, userId: string, input: { scope: Scope; except?: string[]; reason?: string; now?: boolean; byRule?: true }) {
  const id = newId("er");
  const plan = await makePlan(app, userId, input.scope, new Set(input.except));
  if (!plan.targets.size && !plan.resolved.shared.length) {
    if (plan.resolved.apply.length) throw new HttpError(403, "这些要由采进来的人或空间的管理者删，你可以申请");
    throw new HttpError(400, "这个范围里没有可删的内容");
  }
  if (plan.resolved.managed && !input.reason?.trim()) throw new HttpError(400, "删除空间里别人采的材料要写原因");
  const impact = await describe(app, userId, plan), at = now(), reason = input.reason?.trim() || null;
  const targets = [...plan.targets.keys()];
  await carryOut(app, {
    id, user_id: userId, scope: JSON.stringify(input.scope), reason, hidden_at: at, erase_at: input.now ? at : new Date(Date.parse(at) + UNDO_HOURS * 3600_000).toISOString(), kept: JSON.stringify(input.except ?? []),
  }, plan, { beyond: impact.beyond, ...(input.byRule ? {} : { before: () => block(app, userId, id, plan) }), audit: { action: "erasure.confirm", detail: { sources: targets.slice(0, 100), count: targets.length, managed: plan.resolved.managed, now: !!input.now, ...(input.byRule ? { byRule: true } : {}), ...(reason ? { reason } : {}) } } });
  start(app);
  return view(app, await get(app, userId, id));
}

/**
 * Everything the plan names is out of sight when this returns, whoever confirmed it here or on another device, and again
 * when something of it came back (`undo` of another deletion of the same thing). `quiet`: held.ts.
 */
export async function carryOut(app: App, e: Pick<Row, "id" | "user_id" | "scope" | "reason" | "hidden_at" | "erase_at" | "kept">, plan: Plan, opts: {
  beyond: Leftover[]; before?: () => unknown; quiet?: boolean; also?: readonly HideItem[]; audit: { action: string; detail: Record<string, unknown> };
}) {
  const at = now(), targets = [...plan.targets.keys()];
  // Read before their rows are emptied: nothing recorded earlier than the material can have any of it.
  const since = (await seqMap(targets, async (t) => (await one<{ at: string }>(app.db, "select captured_at at from sources where id = ?", t))?.at ?? at)).reduce((a, b) => (a < b ? a : b), at);
  let edited = false;
  await tx(app.db, async () => {
    await run(app.db, `insert into erasures(id, user_id, scope, reason, status, sweep, hidden_at, erase_at, kept, updated_at) values(?,?,?,?,'hidden',?,?,?,?,?)
      on conflict(id) do update set status = 'hidden', sweep = excluded.sweep, erase_at = excluded.erase_at, erased_at = null, restored_at = null, updated_at = excluded.updated_at`,
      e.id, e.user_id, e.scope, e.reason, JSON.stringify(newSweep(new Date(Date.parse(since) - 86400_000).toISOString())), e.hidden_at, e.erase_at, e.kept, at);
    await opts.before?.();
    const done = await hide(app, e.user_id, e.id, plan, await Hold.open(app, e.id, e.erase_at <= at, opts.quiet));
    edited = done.pages;
    await keepItems(app, e.id, [...opts.also ?? [], ...done.items]);
    await run(app.db, "update erasures set receipt = ? where id = ?", JSON.stringify({ cleared: {}, found: {}, files: 0, beyond: opts.beyond, ...(opts.quiet && { received: true }) } satisfies Receipt), e.id);
    await addPrints(app, e.id, done.passages, done.sole);
    // Nothing of it was here (another device's deletion): there is nothing to look for in the records either.
    if (done.passages.empty && !done.items.length) await run(app.db, "update erasures set sweep = null where id = ?", e.id);
    await audit(app, e.user_id, opts.audit.action, `erasure:${e.id}`, opts.audit.detail);
  });
  if (edited) {
    commitLibrary(app.libraryDir, "user: 删除了部分依据");
    // The page's versions up to this one are not given out (wiki/pages/storage.ts).
    await run(app.db, "update erasure_items set updated_at = ? where erasure_id = ? and kind = 'page'", now(), e.id);
  }
  await stopReading(app, e.id);
  await callOff(app, e.id);
  for (const t of targets) {
    const unread = await leftUnread(app, t);
    if (unread) await scheduleIngest(app, unread.copy.spaceId, [unread.copy.id], "", { from: { [unread.copy.id]: unread.from } });
  }
  await announce(app, targets);
}

/** One row for each thing, the latest word on it. */
export async function keepItems(app: App, id: string, items: readonly HideItem[]) {
  for (const i of items) await run(app.db, `insert into erasure_items(erasure_id, kind, ref, class, space_id, state, detail, updated_at) values(?,?,?,?,?,?,?,?)
    on conflict(erasure_id, kind, ref) do update set class = excluded.class, state = excluded.state, detail = excluded.detail, updated_at = excluded.updated_at`,
    id, i.kind, i.ref, i.class, i.spaceId, i.state, JSON.stringify(i.detail ?? {}), now());
  await reindexRecords(app, items);
}

/** 删除期间这几类不进检索（各自的 search-rows.ts 看 erasure_items）：登记了就去掉它们的行，撤回以后再补上。 */
async function reindexRecords(app: App, items: readonly Pick<HideItem, "kind" | "ref">[]) {
  const of = (kind: string) => items.flatMap(i => i.kind === kind ? [i.ref] : []);
  await indexItems(app, "items", of("item"));
  await indexItems(app, "profiles", of("profile"));
}

/** Runs reading nothing but what was deleted, or about to. */
async function stopReading(app: App, id: string) {
  const whole = new Set((await itemsOf(app, id)).flatMap((i) => (i.kind === "source" && i.class === "target" && i.state === "hidden" ? [i.ref] : [])));
  for (const r of await all<{ id: string; input: string }>(app.db, "select id, input from runs where status in ('queued', 'running') and kind in ('ingest', 'archive')"))
    if (onlyAbout(r.input, (s) => whole.has(s))) await cancelRun(app, r.id);
}
async function announce(app: App, sources: Iterable<string>) {
  for (const id of sources) {
    const spaceId = (await one<{ space_id: string }>(app.db, "select space_id from sources where id = ?", id))?.space_id;
    if (spaceId) await app.emit({ type: "changed", entity: "source", id, spaceId });
  }
}

async function get(app: App, userId: string, id: string): Promise<Row> {
  const e = await one<Row>(app.db, "select * from erasures where id = ? and user_id = ?", id, userId);
  if (!e) throw new HttpError(404, "没有这次删除");
  return e;
}

/** Everything back as it was, “别再收” included. */
export async function undo(app: App, userId: string, id: string) {
  const e = await get(app, userId, id);
  if (e.status === "restored") throw new HttpError(409, "这次删除已经撤回了");
  if (e.status !== "hidden" || e.erase_at <= now()) throw new HttpError(409, "已经擦掉，找不回来了");
  await takeBack(app, e, now(), "erasure.undo");
  return view(app, await get(app, userId, id));
}

/** The deletion is off, here or as another device says (`at`: when). What it took comes back as far as it is held here. */
export async function takeBack(app: App, e: Row, at: string, action: string) {
  let back: Awaited<ReturnType<typeof unhide>> = { sources: [], pages: false };
  await tx(app.db, async () => {
    back = await unhide(app, e.id);
    await dropHeld(app, e.id);
    // What was cleaned on its way from another device has nothing here to put back: that device's version is taken at the next pull.
    for (const i of await itemsOf(app, e.id)) {
      const c = detailOf(i).late ? CARRIERS[i.kind as keyof typeof CARRIERS] : undefined;
      if (c && "updated_at" in c.blank({})) await run(app.db, `update ${c.table} set updated_at = '' where id = ?`, i.ref);
    }
    await run(app.db, "update erasure_items set state = 'restored', updated_at = ? where erasure_id = ? and class <> 'beyond'", now(), e.id);
    await reindexRecords(app, await itemsOf(app, e.id));
    await run(app.db, "update erasures set status = 'restored', restored_at = ?, sweep = null, updated_at = ? where id = ?", at, now(), e.id);
    await run(app.db, "delete from erasure_prints where erasure_id = ?", e.id);
    await audit(app, e.user_id, action, `erasure:${e.id}`, { count: back.sources.length });
  });
  if (back.pages) commitLibrary(app.libraryDir, "user: 撤回了一次删除");
  await announce(app, back.sources);
  await callOff(app, e.id);
  await coverAgain(app, e.id);
}

/** What an undo put back that another deletion covers too: hidden again under that one. */
async function coverAgain(app: App, undone: string) {
  for (const e of await all<Row>(app.db, "select * from erasures where status <> 'restored' and id <> ? order by hidden_at", undone)) {
    const plan = await planAgain(app, e);
    if (plan) await carryAgain(app, e, plan, { after: undone });
  }
}
async function carryAgain(app: App, e: Row, plan: Plan, detail: Record<string, unknown>) {
  const { beyond, received } = json<Receipt>(e.receipt, {} as Receipt);
  await carryOut(app, e, plan, { beyond, quiet: received, audit: { action: "erasure.again", detail } });
}

/** Not waiting for the night: what is left of a wiped deletion is written again now, what was given up tried once more. */
export async function rewriteNow(app: App, userId: string, id: string) {
  const e = await get(app, userId, id);
  if (e.status !== "erased") throw new HttpError(409, e.status === "hidden" ? "还没擦掉，擦掉以后才重写" : "这次删除已经撤回了");
  const left = (await itemsOf(app, id)).filter(waits);
  if (!left.length) throw new HttpError(409, "没有要重写的了");
  for (const i of left) if (detailOf(i).stuck) await run(app.db, "update erasure_items set detail = ? where erasure_id = ? and kind = ? and ref = ?", JSON.stringify({ ...detailOf(i), stuck: undefined, tries: 0, refused: 0 }), id, i.kind, i.ref);
  await audit(app, userId, "erasure.rewrite", `erasure:${id}`, { count: left.length });
  await rewriteErased(app, id);
  await conclude(app, id);
  return view(app, e);
}

/** Not waiting for the day to pass. */
export async function eraseNow(app: App, userId: string, id: string) {
  const e = await get(app, userId, id);
  if (e.status !== "hidden") throw new HttpError(409, e.status === "erased" ? "已经擦掉了" : "这次删除已经撤回了");
  await run(app.db, "update erasures set erase_at = ?, updated_at = ? where id = ?", now(), now(), id);
  await audit(app, userId, "erasure.now", `erasure:${id}`);
  start(app);
  return view(app, e);
}

// ---- wiping --------------------------------------------------------------------------

const working = new WeakMap<App, Promise<void>>();
/**
 * What is left to do of every deletion: going through the records, and wiping those whose time has come. Started by
 * whoever confirms and by the schedule (kernel/runs/scheduler.ts `erasure`), one at a time; what a restart cut short is
 * taken up from the page it had reached.
 */
export function goOn(app: App): Promise<void> {
  const had = working.get(app);
  if (had) return had;
  const job = dbTurn(async () => {
    const failed = new Set<string>();
    for (;;) {
      const e = (await all<Row>(app.db, "select * from erasures where status = 'hidden' and (sweep is not null or erase_at <= ?) order by hidden_at", now())).find((r) => !failed.has(r.id));
      if (!e) return rewriteErased(app);
      try { await finish(app, e); } catch (error) {
        failed.add(e.id);
        console.warn(`[omem] 删除 ${e.id} 还没做完，下一次接着做：${(error as Error).message}`);
      }
    }
  }).finally(() => working.delete(app));
  working.set(app, job);
  return job;
}

/** Without waiting; what the service stopping cuts short, the schedule goes on with. */
const start = (app: App) => void dbTurn(() => goOn(app)).catch((e) => console.warn(`[omem] 删除还没做完，下一次接着做：${(e as Error).message}`));

const pause = () => new Promise<void>((resolve) => setImmediate(resolve));

async function finish(app: App, e: Row) {
  await pause();
  const live = () => one<Row>(app.db, "select * from erasures where id = ? and status = 'hidden'", e.id);
  const c = await contextOf(app, e);
  for (let s = await sweepOf(app, e.id); s;) {
    const found = s.found;
    s = await sweepPage(app, c, s);
    if (!s) {
      await run(app.db, "update erasures set sweep = null, receipt = ?, updated_at = ? where id = ?", JSON.stringify({ ...json<Receipt>((await live())?.receipt, {} as Receipt), found }), now(), e.id);
      break;
    }
    await pause();
    if (!await live()) return;
  }
  const due = await live();
  if (!due || due.erase_at > now()) return;
  const receipt = json<Receipt & { again?: boolean }>(due.receipt, {} as Receipt);
  // A run already going when it was hidden may have written since: once more, what cites it and the records that are newer.
  if (!receipt.again && !c.all.empty && Date.parse(now()) - Date.parse(due.hidden_at) > 10 * 60_000) {
    const plan = await planAgain(app, due);
    if (plan) await carryAgain(app, due, plan, {});
    await run(app.db, "update erasures set sweep = ?, receipt = ? where id = ?", JSON.stringify(newSweep(new Date(Date.parse(due.hidden_at) - 3600_000).toISOString(), receipt.found)), JSON.stringify({ ...receipt, again: true }), e.id);
    return finish(app, { ...due, sweep: null });
  }
  await wipe(app, due);
}

/** No way back from here: what was held goes, and the files nobody else has. */
async function wipe(app: App, e: Row) {
  const items = await itemsOf(app, e.id), at = now(), before = json<Receipt>(e.receipt, {} as Receipt);
  let again = new Map<string, Record<string, number>>();
  const files = await seqFilter(items.filter((i) => i.kind === "file" && i.state === "hidden").map((i) => i.ref), async (f) => !await fileHeld(app, f));
  const stored = await seqFlatMap(files, async (f) => [f, ...(await all<{ file: string }>(app.db, "select file from file_variants where original = ? and file is not null", f)).map((v) => v.file)]);
  for (const f of stored) rmSync(join(app.filesDir, f), { force: true });
  await tx(app.db, async () => {
    await dropHeld(app, e.id);
    for (const f of files) {
      await run(app.db, "delete from file_variants where original = ?", f);
      await run(app.db, "delete from stored_file_uploads where name = ?", f);
    }
    await run(app.db, "update erasure_items set state = 'erased', updated_at = ? where erasure_id = ? and (state = 'hidden' or kind = 'source' and state = 'masked')", at, e.id);
    again = await settle(app, e.id, before.received);
    const cleared: Record<string, number> = {};
    for (const i of items) if (i.class === "target" || i.class === "only") cleared[i.kind] = (cleared[i.kind] ?? 0) + 1;
    const beyond = (before.beyond ?? []).filter((b) => !["history", "backups", "devices"].includes(b.what)).concat(elsewhere(app, items.some((i) => i.kind === "page")),
      { what: "sessions", n: 1, where: "AI 后端自己保存的会话，到期由各后端清理" },
      { what: "database", n: 1, where: "数据库文件里腾出来的空页，被新内容盖掉或整理数据库（omem db vacuum）之后才没有" });
    await run(app.db, "update erasures set status = 'erased', erased_at = ?, sweep = null, receipt = ?, updated_at = ? where id = ?",
      at, JSON.stringify({ cleared, found: before.found ?? {}, files: files.length, beyond, ...(before.received && { received: true }) } satisfies Receipt), at, e.id);
    await audit(app, e.user_id, "erasure.wiped", `erasure:${e.id}`, { cleared, files: files.length });
    await conclude(app, e.id);
  });
  for (const [space, from] of again) await scheduleIngest(app, space, Object.keys(from), "一部分依据删掉了，按剩下的重新整理", { from });
}

// ---- reading -------------------------------------------------------------------------

async function view(app: App, e: Row) {
  const items = (await itemsOf(app, e.id)).map((i) => ({ ...i, ...detailOf(i) }));
  const fresh = (await one<Row>(app.db, "select * from erasures where id = ?", e.id))!, canUndo = fresh.status === "hidden" && fresh.erase_at > now();
  return {
    id: fresh.id, scope: json<Scope>(fresh.scope, {} as Scope), reason: fresh.reason, status: fresh.status, what: await whatOf(app, e.id, items, canUndo),
    hiddenAt: fresh.hidden_at, eraseAt: fresh.erase_at, erasedAt: fresh.erased_at, restoredAt: fresh.restored_at,
    /** The records are still being gone through. */
    sweeping: fresh.sweep !== null, canUndo,
    toRewrite: items.filter((i) => waits(i) && !i.stuck).length, rewritten: items.filter((i) => i.rewritten).length, stuck: items.filter((i) => waits(i) && i.stuck).length,
    receipt: json<Receipt>(fresh.receipt, {} as Receipt),
  };
}

/** What it was of, for the person to tell one deletion from another: how many materials and lines, and the names of the first few. A material's own name is gone once it is wiped, a chat's stays. */
async function whatOf(app: App, id: string, items: (Item & Detail)[], canUndo: boolean) {
  const targets = items.filter((i) => i.kind === "source" && i.class === "target"), held = canUndo && targets.length ? await heldTitles(app, id) : new Map<string, string>(), titles: string[] = [];
  for (const t of targets) {
    if (titles.length === 3) break;
    const title = held.get(t.ref) ?? (await one<{ title: string }>(app.db, "select title from sources where id = ?", t.ref))?.title;
    if (title && title !== GONE_TITLE) titles.push(title);
  }
  return { sources: targets.length, lines: targets.reduce((n, t) => n + (t.lines ?? []).reduce((m, [a, b]) => m + b - a + 1, 0), 0), withdrawn: items.filter((i) => i.kind === "source" && i.class === "beyond").length, titles };
}

export async function listErasures(app: App, userId: string, opts: { limit: number; offset: number }) {
  const rows = await all<Row>(app.db, "select * from erasures where user_id = ? order by hidden_at desc, id limit ? offset ?", userId, opts.limit, opts.offset);
  return { items: await seqMap(rows, (r) => view(app, r)), total: (await one<{ n: number }>(app.db, "select count(*) n from erasures where user_id = ?", userId))!.n };
}

/** A page or a memory that stands, by its name as it is now. */
async function standingTitle(app: App, userId: string, i: Item): Promise<string | null> {
  if (i.class !== "shared" || !i.space_id || !await can(app, userId, "space.read", i.space_id)) return null;
  if (i.kind === "page") return (await one<{ title: string }>(app.db, "select title from pages where id = ?", i.ref))?.title ?? null;
  return i.kind === "memory" ? (await one<{ subject: string }>(app.db, "select subject from memories where id = ?", i.ref))?.subject || null : null;
}

/** One deletion with each thing it took: what is gone has its title only while it can be taken back, what stands and is written again always. */
export async function erasure(app: App, userId: string, id: string) {
  const e = await get(app, userId, id), titles = await heldTitles(app, id);
  return {
    ...await view(app, e),
    items: await seqMap((await itemsOf(app, id)).filter((i) => i.class !== "trace").sort((a, b) => (a.class < b.class ? 1 : a.class > b.class ? -1 : `${a.kind}:${a.ref}` < `${b.kind}:${b.ref}` ? -1 : 1)), async (i) => {
      const d = detailOf(i);
      /** `rewriting`: a run is at it; `stuck`: `paragraphs` are for the person to look at (0: the title or the summary). */
      const state = d.rewritten ? "rewritten" : waits(i) && d.stuck ? "stuck" : waits(i) && d.run ? "rewriting" : i.state;
      return { kind: i.kind, id: i.ref, class: i.class, state, spaceId: i.space_id, title: titles.get(i.ref) ?? await standingTitle(app, userId, i), runId: d.run ?? null, paragraphs: d.stuck ?? null, detail: { ...(d.lines ? { lines: d.lines } : {}), ...(d.item ? { item: d.item } : {}) } };
    }),
  };
}
