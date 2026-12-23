import { rmSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../core/app.ts";
import { all, one, run, tx } from "../../core/db.ts";
import { commitLibrary } from "../../core/git.ts";
import { HttpError, json, newId, now } from "../../core/util.ts";
import { audit } from "../../kernel/identity/permissions.ts";
import { cancelRun } from "../../kernel/agent/run/runs.ts";
import { onlyAbout } from "./cited.ts";
import { dropHeld, heldTitles, Hold } from "./held.ts";
import { fileHeld, hide, unhide } from "./hide.ts";
import { Passages } from "./passages.ts";
import { describe, elsewhere, makePlan, type Impact, type Leftover } from "./plan.ts";
import type { Scope } from "./scope.ts";
import { newSweep, sweepOf, sweepPage, type SweepContext } from "./traces.ts";

/**
 * Deleting on purpose (docs/v2/context/capture-privacy.md 第 4 节), the first three of its steps: what it would touch
 * (`preview`), out of sight at once (`confirm`), wiped a day later or right away (`goOn`). In between it can be taken
 * back (`undo`). Pages, items and memories that rest on other things too are left to be written again: their
 * `erasure_items` say `masked` or `rewrite`, and the deletion keeps its fingerprint for checking the new text.
 */
const UNDO_HOURS = 24;
type Receipt = {
  /** What went, by kind. */
  cleared: Record<string, number>;
  /** Records it was taken out of, by table. */
  found: Record<string, number>;
  files: number;
  beyond: Leftover[];
};
type Row = { id: string; user_id: string; scope: string; reason: string | null; status: "hidden" | "erased" | "restored"; sweep: string | null; hidden_at: string; erase_at: string; erased_at: string | null; restored_at: string | null; receipt: string };
type Item = { kind: string; ref: string; class: string; space_id: string | null; state: string; detail: string };

/** Read only: what a deletion would take, what stands on more than it, and what cannot be reached. */
export function preview(app: App, userId: string, scope: Scope): Impact {
  return describe(app, userId, makePlan(app, userId, scope));
}

/** `except`: the keys unticked on the list. `now`: no day to change their mind. */
export function confirm(app: App, userId: string, input: { scope: Scope; except?: string[]; reason?: string; now?: boolean }) {
  const id = newId("er");
  const plan = makePlan(app, userId, input.scope, new Set(input.except));
  if (!plan.targets.size && !plan.resolved.shared.length) {
    if (plan.resolved.apply.length) throw new HttpError(403, "这些都是别人采进来的，要由空间的管理者删，你可以申请");
    throw new HttpError(400, "这个范围里没有可删的内容");
  }
  if (plan.resolved.managed && !input.reason?.trim()) throw new HttpError(400, "删除空间里别人采的材料要写原因");
  const impact = describe(app, userId, plan), at = now();
  const targets = [...plan.targets.keys()];
  const since = targets.map((t) => one<{ at: string }>(app.db, "select captured_at at from sources where id = ?", t)!.at).reduce((a, b) => (a < b ? a : b), at);
  let edited = false;
  tx(app.db, () => {
    run(app.db, "insert into erasures(id, user_id, scope, reason, status, sweep, hidden_at, erase_at, updated_at) values(?,?,?,?,'hidden',?,?,?,?)",
      id, userId, JSON.stringify(input.scope), input.reason?.trim() || null, JSON.stringify(newSweep(new Date(Date.parse(since) - 86400_000).toISOString())), at,
      input.now ? at : new Date(Date.parse(at) + UNDO_HOURS * 3600_000).toISOString(), at);
    const done = hide(app, userId, id, plan, new Hold(app, id, input.now));
    edited = done.pages;
    for (const i of new Map(done.items.map((i) => [`${i.kind}:${i.ref}`, i])).values()) run(app.db, `insert into erasure_items(erasure_id, kind, ref, class, space_id, state, detail, updated_at) values(?,?,?,?,?,?,?,?)`,
      id, i.kind, i.ref, i.class, i.spaceId, i.state, JSON.stringify(i.detail ?? {}), at);
    const receipt: Receipt = { cleared: {}, found: {}, files: 0, beyond: impact.beyond };
    run(app.db, "update erasures set receipt = ? where id = ?", JSON.stringify(receipt), id);
    run(app.db, "insert into erasure_prints(erasure_id, passages) values(?,?)", id, JSON.stringify({ all: done.passages.encode(), sole: done.sole === done.passages ? null : done.sole.encode() }));
    audit(app, userId, "erasure.confirm", `erasure:${id}`, { sources: targets.slice(0, 100), count: targets.length, managed: plan.resolved.managed, now: !!input.now, ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}) });
  });
  if (edited) {
    commitLibrary(app.libraryDir, "user: 删除了部分依据");
    // The page's versions up to this one are not given out (wiki/pages/storage.ts).
    run(app.db, "update erasure_items set updated_at = ? where erasure_id = ? and kind = 'page'", now(), id);
  }
  stopReading(app, id);
  announce(app, targets);
  start(app);
  return view(app, get(app, userId, id));
}

/** Runs reading nothing but what was deleted, or about to. */
function stopReading(app: App, id: string) {
  const whole = new Set(all<Item>(app.db, "select ref from erasure_items where erasure_id = ? and kind = 'source' and class = 'target' and state = 'hidden'", id).map((i) => i.ref));
  for (const r of all<{ id: string; input: string }>(app.db, "select id, input from runs where status in ('queued', 'running') and kind in ('ingest', 'archive')"))
    if (onlyAbout(r.input, (s) => whole.has(s))) cancelRun(app, r.id);
}
function announce(app: App, sources: Iterable<string>) {
  for (const id of sources) {
    const spaceId = one<{ space_id: string }>(app.db, "select space_id from sources where id = ?", id)?.space_id;
    if (spaceId) app.emit({ type: "changed", entity: "source", id, spaceId });
  }
}

function get(app: App, userId: string, id: string): Row {
  const e = one<Row>(app.db, "select * from erasures where id = ? and user_id = ?", id, userId);
  if (!e) throw new HttpError(404, "没有这次删除");
  return e;
}

/** Everything back as it was, “别再收” included. */
export function undo(app: App, userId: string, id: string) {
  const e = get(app, userId, id);
  if (e.status === "restored") throw new HttpError(409, "这次删除已经撤回了");
  if (e.status !== "hidden" || e.erase_at <= e.hidden_at) throw new HttpError(409, "已经擦掉，找不回来了");
  let back: ReturnType<typeof unhide> = { sources: [], pages: false };
  tx(app.db, () => {
    back = unhide(app, id);
    dropHeld(app, id);
    const at = now();
    run(app.db, "update erasure_items set state = 'restored', updated_at = ? where erasure_id = ? and class <> 'beyond'", at, id);
    run(app.db, "update erasures set status = 'restored', restored_at = ?, sweep = null, updated_at = ? where id = ?", at, at, id);
    run(app.db, "delete from erasure_prints where erasure_id = ?", id);
    audit(app, userId, "erasure.undo", `erasure:${id}`, { count: back.sources.length });
  });
  if (back.pages) commitLibrary(app.libraryDir, "user: 撤回了一次删除");
  announce(app, back.sources);
  return view(app, get(app, userId, id));
}

/** Not waiting for the day to pass. */
export function eraseNow(app: App, userId: string, id: string) {
  const e = get(app, userId, id);
  if (e.status !== "hidden") throw new HttpError(409, e.status === "erased" ? "已经擦掉了" : "这次删除已经撤回了");
  run(app.db, "update erasures set erase_at = ?, updated_at = ? where id = ?", now(), now(), id);
  audit(app, userId, "erasure.now", `erasure:${id}`);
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
  const job = (async () => {
    const failed = new Set<string>();
    for (;;) {
      const e = all<Row>(app.db, "select * from erasures where status = 'hidden' and (sweep is not null or erase_at <= ?) order by hidden_at", now()).find((r) => !failed.has(r.id));
      if (!e) return;
      try { await finish(app, e); } catch (error) {
        failed.add(e.id);
        console.warn(`[omem] 删除 ${e.id} 还没做完，下一次接着做：${(error as Error).message}`);
      }
    }
  })().finally(() => working.delete(app));
  working.set(app, job);
  return job;
}

/** Without waiting; what the service stopping cuts short, the schedule goes on with. */
const start = (app: App) => void goOn(app).catch((e) => console.warn(`[omem] 删除还没做完，下一次接着做：${(e as Error).message}`));

const pause = () => new Promise<void>((resolve) => setImmediate(resolve));

async function finish(app: App, e: Row) {
  await pause();
  const live = () => one<Row>(app.db, "select * from erasures where id = ? and status = 'hidden'", e.id);
  const c = contextOf(app, e);
  for (let s = sweepOf(app, e.id); s;) {
    const found = s.found;
    s = sweepPage(app, c, s);
    if (!s) {
      run(app.db, "update erasures set sweep = null, receipt = ?, updated_at = ? where id = ?", JSON.stringify({ ...json<Receipt>(live()?.receipt, {} as Receipt), found }), now(), e.id);
      break;
    }
    await pause();
    if (!live()) return;
  }
  const due = live();
  if (!due || due.erase_at > now()) return;
  const receipt = json<Receipt & { again?: boolean }>(due.receipt, {} as Receipt);
  // A run already going when it was hidden may have written since: once more, over what is newer.
  if (!receipt.again && Date.parse(now()) - Date.parse(due.hidden_at) > 10 * 60_000) {
    run(app.db, "update erasures set sweep = ?, receipt = ? where id = ?", JSON.stringify(newSweep(new Date(Date.parse(due.hidden_at) - 3600_000).toISOString(), receipt.found)), JSON.stringify({ ...receipt, again: true }), e.id);
    return finish(app, { ...due, sweep: null });
  }
  wipe(app, due);
}

function contextOf(app: App, e: Row): SweepContext {
  const items = all<Item>(app.db, "select * from erasure_items where erasure_id = ?", e.id);
  const targets = items.filter((i) => i.kind === "source" && i.class === "target");
  const homes = new Map(all<{ id: string; owner_id: string | null }>(app.db, "select id, owner_id from spaces where kind = 'personal'").map((s) => [s.id, s.owner_id]));
  const team = targets.some((t) => !homes.has(t.space_id ?? ""));
  const print = json<{ all: string; sole: string | null } | null>(one<{ passages: string }>(app.db, "select passages from erasure_prints where erasure_id = ?", e.id)?.passages, null), passages = Passages.decode(print?.all ?? null);
  return {
    erasureId: e.id, hold: new Hold(app, e.id, e.erase_at <= e.hidden_at), all: passages, sole: print?.sole ? Passages.decode(print.sole) : passages,
    people: team ? null : new Set([e.user_id, ...targets.flatMap((t) => homes.get(t.space_id!) ?? [])]),
    sources: new Map(targets.map((t) => [t.ref, t.state === "hidden"])),
    related: new Set(items.flatMap((i) => (i.kind === "run" ? [i.ref] : []))),
  };
}

/** No way back from here: what was held goes, and the files nobody else has. */
function wipe(app: App, e: Row) {
  const items = all<Item>(app.db, "select * from erasure_items where erasure_id = ?", e.id), at = now();
  const files = items.filter((i) => i.kind === "file" && i.state === "hidden").map((i) => i.ref).filter((f) => !fileHeld(app, f));
  const stored = files.flatMap((f) => [f, ...all<{ file: string }>(app.db, "select file from file_variants where original = ? and file is not null", f).map((v) => v.file)]);
  for (const f of stored) rmSync(join(app.filesDir, f), { force: true });
  tx(app.db, () => {
    dropHeld(app, e.id);
    for (const f of files) {
      run(app.db, "delete from file_variants where original = ?", f);
      run(app.db, "delete from stored_file_uploads where name = ?", f);
    }
    run(app.db, "update erasure_items set state = 'erased', updated_at = ? where erasure_id = ? and (state = 'hidden' or kind = 'source' and state = 'masked')", at, e.id);
    const left = items.filter((i) => i.state === "rewrite" || i.kind === "page" && i.state === "masked").length;
    const before = json<Receipt>(e.receipt, {} as Receipt), cleared: Record<string, number> = {};
    for (const i of items) if (i.class === "target" || i.class === "only") cleared[i.kind] = (cleared[i.kind] ?? 0) + 1;
    const beyond = (before.beyond ?? []).filter((b) => !["history", "backups", "devices"].includes(b.what)).concat(
      left ? [{ what: "rewrite", n: left, where: "还有别的依据的记忆、页面和事项，等去掉这份依据后重写" }] : [], elsewhere(app, items.some((i) => i.kind === "page")),
      { what: "sessions", n: 1, where: "AI 后端自己保存的会话，到期由各后端清理" },
      { what: "database", n: 1, where: "数据库文件里腾出来的空页，被新内容盖掉或整理数据库（omem db vacuum）之后才没有" });
    if (!left) run(app.db, "delete from erasure_prints where erasure_id = ?", e.id);
    run(app.db, "update erasures set status = 'erased', erased_at = ?, sweep = null, receipt = ?, updated_at = ? where id = ?",
      at, JSON.stringify({ cleared, found: before.found ?? {}, files: files.length, beyond } satisfies Receipt), at, e.id);
    audit(app, e.user_id, "erasure.wiped", `erasure:${e.id}`, { cleared, files: files.length });
  });
}

// ---- reading -------------------------------------------------------------------------

function view(app: App, e: Row) {
  const items = all<Item>(app.db, "select * from erasure_items where erasure_id = ? order by class, kind, ref", e.id);
  const fresh = one<Row>(app.db, "select * from erasures where id = ?", e.id)!;
  const count = (state: string) => items.filter((i) => i.state === state).length;
  return {
    id: fresh.id, scope: json<Scope>(fresh.scope, {} as Scope), reason: fresh.reason, status: fresh.status,
    hiddenAt: fresh.hidden_at, eraseAt: fresh.erase_at, erasedAt: fresh.erased_at, restoredAt: fresh.restored_at,
    /** The records are still being gone through. */
    sweeping: fresh.sweep !== null, canUndo: fresh.status === "hidden" && fresh.erase_at > now(),
    toRewrite: count("rewrite") + items.filter((i) => i.kind === "page" && i.state === "masked").length,
    receipt: json<Receipt>(fresh.receipt, {} as Receipt),
  };
}

export function listErasures(app: App, userId: string, opts: { limit: number; offset: number }) {
  const rows = all<Row>(app.db, "select * from erasures where user_id = ? order by hidden_at desc, id limit ? offset ?", userId, opts.limit, opts.offset);
  return { items: rows.map((r) => view(app, r)), total: one<{ n: number }>(app.db, "select count(*) n from erasures where user_id = ?", userId)!.n };
}

/** One deletion with each thing it took; titles only while it can be taken back. */
export function erasure(app: App, userId: string, id: string) {
  const e = get(app, userId, id), titles = heldTitles(app, id);
  return {
    ...view(app, e),
    items: all<Item>(app.db, "select * from erasure_items where erasure_id = ? and class <> 'trace' order by class desc, kind, ref", id)
      .map((i) => ({ kind: i.kind, id: i.ref, class: i.class, state: i.state, spaceId: i.space_id, title: titles.get(i.ref) ?? null, detail: json<Record<string, unknown>>(i.detail, {}) })),
  };
}
