import { AsyncLocalStorage } from "node:async_hooks";
import type { Db } from "./sync.ts";
import { tokenize } from "./sql-dialect/lexer.ts";

/**
 * Whose turn it is (docs/v2/kernel/db/async-db.md §3). Queries run on other threads, so a function waits at every one of
 * them, and others run meanwhile. What reads and then writes what follows from it must not have that happen in
 * between. So whatever may write runs in a turn, and only one turn queries at a time.
 *
 * - It is taken where a piece of work starts, not in every function: a request that may write (app/http/server.ts),
 *   a timer, an event of a process or a socket (dbAfter), and what is started side by side or without waiting for it
 *   (`void dbTurn(() => later())`, `Promise.all(xs.map((x) => dbTurn(async () => …)))`). All it calls is in it.
 * - Only while it queries. As soon as it waits for anything else (the network, a model, a process, a promise of
 *   somebody else's) others get in, and its next query waits until they are through. So it never holds others up for
 *   longer than its own queries take, and two of them cannot wait for each other for ever.
 * - What comes round by itself later (a timer, an event) is on its own, and after it (dbAfter, dbEvent).
 * - A turn inside a turn is part of it for its first stretch, until it first waits for something else. Several side by
 *   side take theirs one after the other, and the outer one's own next query comes after them: `void dbTurn(…)` has
 *   done that stretch by then, as it always had. What it does later comes when nobody is at it, whoever started it.
 * - A write outside any turn is a turn of its own; a read outside waits for nobody.
 * - What only shows something (dbRead) is outside; should it come to a write after all, it starts over in a turn.
 */
export type TxEnd = { rollback: () => void; committed?: () => void };
export type OpenTx = { db: Db; id: number; parts: number; effects?: TxEnd[] };
export class Turn {
  parent: Turn | null;
  held = false;
  /** Its function has ended: what that left running is no longer in it (currentTurn). */
  over = false;
  /** Queries under way for it, and its children that hold or wait for theirs. None: it is waiting for something else. */
  busy = 0;
  child: Turn | null = null;
  line: { turn: Turn; go: () => void }[] = [];
  taking: Promise<void> | null = null;
  tx: OpenTx | null = null;
  /** It has had its first stretch: from then on it is on its own, but for the transaction it was started in. */
  loose = false;
  /** Not a turn at all: the first try of a dbRead, which is not to write. */
  reading: { wants: boolean; over: boolean } | null = null;
  private readonly born: OpenTx | null;
  /** Where it was started, for the service's log (turnWatch). */
  readonly from: { stack?: string } | null = null;
  asked = 0;
  since = 0;
  /** What it last asked for: names it when it held others up. */
  last = "";
  private checking = false;
  /** Told once its first stretch is done (dbBegun). */
  private begun: (() => void)[] | null = [];
  constructor(parent: Turn | null) {
    this.parent = parent; this.born = txOver(parent);
    if (parent && turnWatch.seen) this.from = setUpAt ?? here(Turn);
  }
  /** Whose turn it needs to have its own. */
  above(): Turn { return this.loose && !(this.born && txOver(this.parent) === this.born) ? root : within(this.parent); }

  first(): Promise<void> | undefined { return this.begun ? new Promise<void>((go) => { this.begun!.push(go); }) : undefined; }
  rested() { const told = this.begun; this.begun = null; for (const go of told ?? []) go(); }

  /**
   * Idle at the end of this round of the event loop: whatever it waits for, it is not the database. With a transaction
   * open it is kept all the same: the next one to write would wait for that transaction, which would wait for this turn.
   */
  check() {
    if (!this.parent || !this.held || this.busy || this.checking) return;
    this.checking = true;
    soon(() => {
      this.checking = false;
      if (!this.held || this.busy) return;
      if (this.tx && !this.over) turnWatch.idleInTx(this.last); else release(this);
    });
  }
}
/** Where the code that asks is: past our own frames and those of the async storage, of which there are up to seven. */
function here(above: unknown): { stack?: string } {
  const at: { stack?: string } = {}, limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 16;
  Error.captureStackTrace(at, above as () => void);
  Error.stackTraceLimit = limit;
  return at;
}
/** A timer's own stack does not say whose it is: where it was set up, while its turn is made (oneAtATime). */
let setUpAt: { stack?: string } | null = null;
/** The transaction open around it. */
const txOver = (t: Turn | null | undefined): OpenTx | null => { for (; t; t = t.parent) if (t.tx) return t.tx; return null; };
// The real one, whatever a test puts in its place.
const soon = globalThis.setImmediate;
const root = new Turn(null);
root.held = true;
const store = new AsyncLocalStorage<Turn | undefined>();

const told = new Set<string>();
export type TurnSeen = { waited: number; held: number; last: string; from?: string };
/** Told of every turn that is over or given up: the service's figures, and the load tests'. */
export const turnWatch: { seen?: (t: TurnSeen) => void; /** A dbRead that came to this write and starts over. */ again?: (write: string) => void; failed: (e: unknown) => void; /** A transaction, after this statement, waits for something that is not the database, and all who write wait for it. */ idleInTx: (last: string) => void } = {
  idleInTx: (last) => {
    const what = last.replace(/\s+/g, " ").slice(0, 160);
    if (told.has(what) || told.size >= 200) return;
    told.add(what);
    console.warn(`[omem] 事务里等了数据库以外的事，这期间别的写入都在等它。前一条语句：${what}`);
  },
  failed: (e) => console.error("[omem] 后写的一步没有做成：", e),
};

/** Who a turn is part of: not one that has ended and given it up. */
const within = (t: Turn | null | undefined): Turn => { while (t?.parent && t.over && !t.held) t = t.parent; return t && !t.reading ? t : root; };
/** The turn this code runs in; null outside any. What a turn that is over left running is in whatever that one was part of. */
export const currentTurn = (): Turn | null => { const t = within(store.getStore()); return t === root ? null : t; };

// Only the turn at the root holds other writers back. Include its nested calls, but
// start fresh when it gives up the turn to wait for the network and takes it again.
let live: { started: number; settled: number; last: string; sample: boolean; site?: { stack?: string } } | undefined;

/** Only the operation and a simple table name, never values, comments, or the SQL itself. */
function operation(sql: string) {
  const tokens = tokenize(sql.slice(0, 1024)).tokens.filter(t => t.kind !== "space" && t.kind !== "comment");
  const verb = tokens[0]?.text.toLowerCase();
  if (!verb || !["select", "insert", "replace", "delete", "update", "with"].includes(verb)) return "sql";
  const i = tokens.findIndex(t => t.kind === "keyword" && /^(from|into|update)$/i.test(t.text));
  const name = tokens[i + 1];
  return i >= 0 && name?.kind === "identifier" && /^[a-z_][a-z_0-9]{0,62}$/i.test(name.text) ? `${verb} ${name.text}` : verb;
}

/** Synchronous even if no database request can get through. A slow turn can be sampled
 * at its next query without taking a stack for each query in the normal case. */
export function heldTurn(minMs: number, sample = false) {
  const t = root.child;
  if (!t || !live) return;
  const heldMs = Math.floor(performance.now() - t.since);
  if (heldMs < minMs) return;
  if (sample) live.sample = true;
  return { since: t.since, heldMs, waiting: root.line.length, started: live.started, settled: live.settled,
    latest: operation(live.last), transaction: !!txOver(deepest(t)), from: t.from?.stack, site: live.site?.stack };
}

function deepest(t: Turn) { while (t.child) t = t.child; return t; }

function hold(parent: Turn, t: Turn) {
  parent.child = t;
  if (parent === root && turnWatch.seen) live = { started: 0, settled: 0, last: "", sample: false };
  t.parent = parent;
  t.held = true;
  t.since = performance.now();
  if (!t.asked) t.asked = t.since;
  t.check();
}
function next(parent: Turn) {
  if (parent.child) return;
  const w = parent.line.shift();
  if (w) { hold(parent, w.turn); w.go(); }
}
const seen = (t: Turn) => turnWatch.seen?.({ waited: t.since - t.asked, held: performance.now() - t.since, last: t.last, get from() { return t.from?.stack; } });
function release(t: Turn) {
  const parent = t.parent!;
  t.held = false;
  t.loose = true;
  if (parent === root) { live = undefined; seen(t); }
  t.asked = 0;
  parent.child = null;
  parent.busy--;
  next(parent);
  parent.check();
  t.rested();
}
function finish(t: Turn) {
  t.over = true;
  // With something it started still at its first stretch, only after that.
  if (t.held) { if (!t.busy) release(t); } else t.rested();
}

/** Nothing of the turn (or transaction) this code runs in for `fn`: what it does is on its own from the start. */
export const apart = <T>(fn: () => T): T => store.exit(fn);

/** Without waiting, when nobody is in the way. */
function takeNow(t: Turn): boolean {
  const parent = (t.parent = t.above());
  if (!parent.held && (parent.taking || !takeNow(parent))) return false;
  if (parent.child) return false;
  parent.busy++;
  hold(parent, t);
  return true;
}
async function take(t: Turn): Promise<void> {
  for (;;) {
    const parent = (t.parent = t.above());
    if (!parent.held) { await ensure(parent); continue; }
    parent.busy++;
    if (!parent.child) { hold(parent, t); return; }
    await new Promise<void>((go) => { parent.line.push({ turn: t, go }); });
    return;
  }
}
/** Holding its turn again, after it was given up. */
function ensure(t: Turn): Promise<void> | undefined {
  if (t.held) return undefined;
  if (t.taking) return t.taking;
  t.asked = performance.now();
  if (takeNow(t)) return undefined;
  return (t.taking = take(t).finally(() => { t.taking = null; }));
}

let latest: Turn | null = null;
/** Run `fn` without others writing in between its queries (see above). */
export function dbTurn<T>(fn: () => T | Promise<T>): Promise<T> {
  const t = (latest = new Turn(within(store.getStore())));
  const waits = ensure(t);
  return waits ? waits.then(() => start(t, fn)) : start(t, fn);
}
/**
 * After `void dbTurn(…)`: once its first stretch is done, which is what it does before it waits for anything but the
 * database. What comes next, here or in the caller, may read what that wrote; the rest of it comes when it comes.
 */
export function dbBegun(): Promise<void> {
  const t = latest;
  latest = null;
  return t?.first() ?? Promise.resolve();
}
/**
 * Starts what nobody waits for to the end, and waits for its first stretch (dbBegun). What goes wrong in that is the
 * caller's, as it would be had it been called; what goes wrong later is written down.
 */
export async function dbStart(fn: () => unknown): Promise<void> {
  const done = dbTurn(fn), t = latest!, first = t.first();
  latest = null;
  done.catch(() => {});
  await first;
  if (t.over) await done;
  else done.catch((e: unknown) => turnWatch.failed(e));
}
/** The same, but others are waited for only once `fn` queries: for a listener, which looks at most events and leaves them. */
export function dbTurnAtFirstQuery<T>(fn: () => T | Promise<T>): Promise<T> {
  return start(new Turn(within(store.getStore())), fn);
}
async function start<T>(t: Turn, fn: () => T | Promise<T>): Promise<T> {
  try {
    const p = store.run(t, fn);
    t.check();
    return await p;
  } finally { finish(t); }
}

/**
 * Nobody waits for `fn`, and nobody hears of it when it fails: what an agent's output says of a run, a progress line.
 * In the order it was asked, and before the next query of the turn it was asked in.
 */
export function dbLater(fn: () => unknown): void {
  dbTurn(fn).catch((e: unknown) => turnWatch.failed(e));
}

/**
 * What comes round by itself later (a timer, an event of a process or a socket, `void import(…).then(…)`) is no part of
 * the turn that set it up, even while that still runs: it waits until that is through with its queries, as it always
 * came after them. `dbTurn` there would put it in between.
 */
export const dbAfter = <T>(fn: () => T | Promise<T>): Promise<T> => apart(() => dbTurn(fn));
/** The same where nobody hears of it when it fails (dbLater). */
export const dbEvent = (fn: () => unknown): void => apart(() => dbLater(fn));

/** For setInterval: each time in a turn of its own, and left out while the last one is still at it. */
export function oneAtATime(fn: () => unknown): () => Promise<void> {
  const at = here(oneAtATime);
  let busy = false;
  return async () => {
    if (busy) return;
    busy = true;
    setUpAt = at;
    let done: Promise<unknown>;
    try { done = dbAfter(fn); } finally { setUpAt = null; }
    try { await done; } finally { busy = false; }
  };
}

/** One query for the turn this code runs in; `send` is called once it may go. */
export async function inTurn<T>(t: Turn, name: string, send: () => Promise<T>): Promise<T> {
  // Something it started is at it: after that, like a part of its own (which is busy with it as well).
  const asPart = () => dbTurn(() => inTurn(store.getStore()!, name, send));
  if (t.held && t.child) return asPart();
  const waits = ensure(t);
  if (waits) { await waits; if (t.child) return asPart(); }
  t.busy++;
  t.last = name;
  const work = live;
  if (work) {
    work.started++;
    work.last = name;
    if (work.sample) { work.site = here(inTurn); work.sample = false; }
  }
  try { return await send(); }
  finally { if (work) work.settled++; t.busy--; t.check(); }
}

/** The transaction this code runs in, if it is on `db`. */
export function openTxOf(db: Db): OpenTx | null {
  const tx = txOver(store.getStore());
  return tx?.db === db ? tx : null;
}
/**
 * What only shows something, a page above all: it neither waits for those who write nor keeps them waiting. Some write in
 * passing now and then (a mark that was missing, a guess that is settled). What was read up to there may no longer hold
 * by then, so it is given up and runs again, in a turn. For what may be done twice up to its first write, therefore, and
 * has not answered anybody by then. What it starts with a turn of its own is none of this.
 */
export async function dbRead<T>(fn: () => T | Promise<T>): Promise<T> {
  if (currentTurn()) return fn();
  const first = new Turn(null), reading: NonNullable<Turn["reading"]> = (first.reading = { wants: false, over: false });
  const done = await store.run(first, async () => fn()).then((value) => ({ value }), (error: unknown) => ({ error }));
  reading.over = true;
  // Also when it swallowed the refusal and went on without having written.
  if (reading.wants) return dbTurn(fn);
  if ("error" in done) throw done.error;
  return done.value;
}
/** Before a write outside any turn: refused in the first try of a dbRead. */
export function mayWrite(what: string) {
  const r = store.getStore()?.reading;
  if (!r || r.over) return;
  if (!r.wants) turnWatch.again?.(what);
  r.wants = true;
  throw new Error("只读的一段要写库：占住这一轮再来一遍");
}
/** Tests: whether anybody has or waits for a turn. */
export const turnsIdle = () => !root.child && !root.line.length;
