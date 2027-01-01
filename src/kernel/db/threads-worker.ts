import { parentPort, workerData } from "node:worker_threads";
import type { SQLInputValue } from "node:sqlite";
import { openSqliteFile, runStatement, type Db } from "./sync.ts";

/** One connection on its own thread, running what it is sent in order (threads.ts). */
export type Order = {
  id: number;
  how: "all" | "get" | "run" | "exec" | "open" | "next" | "end" | "close";
  sql: string; params: SQLInputValue[]; alone?: boolean;
  /** Part of the open transaction: refused when there is none any more (the database gave it up, or this thread is a new one). */
  tx?: boolean;
};
export type Answer = { id: number; value?: unknown; error?: { name: string; message: string; props: Record<string, unknown> }; began: number; ended: number; more?: boolean };
/** Rows sent in one piece: taking in many at once would hold the main thread that receives them. */
const PIECE = 2000;
const PIECE_BYTES = 1 << 20;

const { path, readOnly } = workerData as { path: string; readOnly: boolean };
const db = openSqliteFile(path, { readOnly, timeout: 5000 });
if (!readOnly) db.exec("pragma foreign_keys = on; pragma synchronous = normal; pragma wal_autocheckpoint = 10000; pragma journal_size_limit = 67108864;");
const now = () => performance.timeOrigin + performance.now();
type Statement = ReturnType<Db["prepare"]>;
// Preparing again costs more than most of these statements themselves.
const kept = new Map<string, Statement>();
const prepared = (sql: string) => {
  let s = kept.get(sql);
  if (s) kept.delete(sql);
  else s = db.prepare(sql);
  kept.set(sql, s);
  if (kept.size > 500) kept.delete(kept.keys().next().value!);
  return s;
};
const scans = new Map<number, { db: Db; rows: Iterator<unknown> }>();
let scanned = 0;
const endScan = (id: number) => { const s = scans.get(id); scans.delete(id); s?.rows.return?.(); s?.db.close(); };
const sizeOf = (row: unknown) => { let n = 0; for (const v of Object.values(row as object)) n += typeof v === "string" ? v.length : v instanceof Uint8Array ? v.byteLength : 8; return n; };

function perform(o: Order): unknown {
  if (o.tx && !db.isTransaction) { if (/^rollback$/i.test(o.sql)) return; throw new Error("这次事务已经不在了，没有执行"); }
  switch (o.how) {
    case "exec": return db.exec(o.sql);
    case "all": return prepared(o.sql).all(...o.params);
    case "get": return prepared(o.sql).get(...o.params);
    case "run": return runStatement(prepared(o.sql), o.params);
    case "open": {
      const own = openSqliteFile(path, { readOnly: true, timeout: 5000 });
      try { scans.set(++scanned, { db: own, rows: own.prepare(o.sql).iterate(...o.params) }); } catch (e) { own.close(); throw e; }
      return scanned;
    }
    case "next": {
      const id = Number(o.params[0]), s = scans.get(id), rows: unknown[] = [];
      if (!s) throw new Error("这次逐行读取已经结束了");
      for (let bytes = 0; rows.length < PIECE && bytes < PIECE_BYTES;) {
        const r = s.rows.next();
        if (r.done) { endScan(id); return { rows, over: true }; }
        rows.push(r.value);
        bytes += sizeOf(r.value);
      }
      return { rows, over: false };
    }
    case "end": return endScan(Number(o.params[0]));
    case "close": { for (const id of scans.keys()) endScan(id); if (db.isTransaction) db.exec("rollback"); return db.close(); }
  }
}
const said = (e: unknown): Answer["error"] => {
  const error = e as Error;
  // Structured cloning drops an error's own properties, and callers look at the code.
  return { name: error?.name ?? "Error", message: error?.message ?? String(e), props: Object.fromEntries(Object.entries(error ?? {}).filter(([, v]) => ["string", "number"].includes(typeof v))) };
};
const answer = (o: Order): Answer => {
  const began = now();
  try { return { id: o.id, value: perform(o), began, ended: now() }; }
  catch (e) { return { id: o.id, error: said(e), began, ended: now() }; }
};
/** Writes that stand beside each other share one commit; each still succeeds or fails by itself. */
function together(orders: Order[]): Answer[] {
  try { db.exec("begin immediate"); } catch { return orders.map(answer); }
  const answers = orders.map(answer);
  let lost = db.isTransaction ? undefined : said(new Error("一起提交的写被数据库整个撤销了"));
  if (!lost) try { db.exec("commit"); } catch (e) { lost = said(e); if (db.isTransaction) db.exec("rollback"); }
  const ended = now();
  return answers.map((a) => (lost && !a.error ? { id: a.id, error: lost, began: a.began, ended } : { ...a, ended }));
}
const rest = new Map<number, unknown[]>();
parentPort!.on("message", (m: Order[] | { more: number }) => {
  if (!Array.isArray(m)) {
    const left = rest.get(m.more);
    if (!left) return;
    const piece = left.splice(0, PIECE);
    if (!left.length) rest.delete(m.more);
    parentPort!.postMessage([{ id: m.more, value: piece, began: 0, ended: now(), more: left.length > 0 }]);
    return;
  }
  const answers: Answer[] = [];
  for (let i = 0; i < m.length;) {
    let j = i;
    while (j < m.length && j - i < 200 && m[j].alone && m[j].how === "run") j++;
    if (j - i > 1) { answers.push(...together(m.slice(i, j))); i = j; }
    else answers.push(answer(m[i++]));
  }
  for (const a of answers) if (Array.isArray(a.value) && a.value.length > PIECE) { const all = a.value; a.value = all.splice(0, PIECE); rest.set(a.id, all); a.more = true; }
  parentPort!.postMessage(answers);
});
