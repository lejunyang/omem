import type { SqlStatement, SqlParams, SqlRow, SqlColumn, SqlChanges } from "../../../core/db.ts";
import { translate, type TableShape, type Translation } from "../sql-dialect/index.ts";
import { tokenize, isCode, word } from "../sql-dialect/lexer.ts";
import { PostgresBridge } from "./bridge.ts";
import { driverError, SqlDriverError } from "./errors.ts";
import type { PostgresOptions } from "./config.ts";
import type { Column, Request, Response, Result, TxState, WireValue } from "./types.ts";
import { outputValue, reorderParameters, safeInteger, type OutputContract } from "./values.ts";
import { appendRowid, baselineTables, defaultMetadata, scalarProjections, eachProjections, scriptWithHistory, type MetadataProvider } from "./metadata.ts";

export interface SyncBridge { transaction: TxState; call(request: Request): Response; retire(): void; close(): void }
type Plan = { translation: Translation; sql: string; hidden: number; outputs: Record<number, OutputContract> };
/** An open portal; `rest` holds its remaining wire rows once another statement needed the connection. */
type OpenCursor = { id: number; rest?: WireValue[][] };
/** Rows fetched per round trip when a portal is read to its end so the connection can run something else. */
const DRAIN_BATCH = 1024;
/**
 * Transaction-level advisory lock that stands in for SQLite's `begin immediate` (one writer for the whole
 * database): every immediate transaction of every omem process takes it, deferred ones do not.
 * The key is "omem" in ASCII; nothing else in omem uses advisory locks.
 */
export const WRITER_LOCK_KEY = 0x6f6d656d;
export class PostgresDriver {
  private bridge?: SyncBridge;
  private readonly open: () => SyncBridge;
  private readonly tables: TableShape[];
  private readonly metadata: MetadataProvider;
  private readonly cache = new Map<string, Plan>();
  private readonly scripts = new Map<string, string>();
  private lastInsertRowid = 0;
  private closed = false;
  private activeCursor?: OpenCursor;
  private generation = 0;
  private transactionGeneration?: number;
  private readonly timing?: (name: string, start: number) => void;
  constructor(options: { dir: string; connection: PostgresOptions; deadlineMillis?: number; tables?: TableShape[]; metadata?: MetadataProvider; bridge?: () => SyncBridge; timing?: (name: string, start: number) => void }) {
    this.open = options.bridge ?? (() => new PostgresBridge(options.dir, options.connection, options.deadlineMillis));
    this.timing = options.timing;
    this.tables = [...baselineTables, ...(options.tables ?? [])].filter((table, index, tables) => tables.findLastIndex(t => t.name === table.name) === index);
    this.metadata = options.metadata ?? defaultMetadata;
  }
  get inTx() { return this.bridge?.transaction !== undefined && this.bridge.transaction !== "idle"; }
  get transaction(): TxState { return this.bridge?.transaction ?? "idle"; }
  private call(request: Request): Response {
    if (this.closed) throw new SqlDriverError("disconnected");
    if (this.transactionGeneration !== undefined && this.transactionGeneration !== this.generation) throw new SqlDriverError("disconnected");
    this.bridge ??= this.open();
    try { return this.bridge.call(request); }
    catch (e) {
      const error = driverError(e);
      if (["disconnected", "unknown-result"].includes(error.category) || error.category === "timeout" && !error.sqlState) {
        this.bridge.retire(); this.bridge = undefined; this.activeCursor = undefined; this.generation++;
      }
      throw error;
    }
  }
  private plan(sql: string): Plan {
    let plan = this.cache.get(sql);
    if (plan) return plan;
    const translation = translate(sql, "postgres", { tables: this.tables });
    if (translation.unsupported.length) throw new SqlDriverError("sql");
    // EXPLAIN returns plan lines, not the rows of the statement it describes: no output or write contracts.
    if (word(tokenize(translation.sql, "postgres").tokens.find(isCode)) === "explain") {
      plan = { translation, sql: translation.sql, hidden: 0, outputs: {} };
      if (this.cache.size >= 1024) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(sql, plan); return plan;
    }
    const metadata = this.metadata(sql, translation, this.tables), scalars = scalarProjections(metadata.sql ?? translation.sql), each = eachProjections(scalars.sql);
    plan = { translation, sql: metadata.write ? appendRowid(each.sql, metadata.write) : each.sql, hidden: metadata.write ? 2 : 0, outputs: { ...scalars.outputs, ...each.outputs, ...metadata.outputs } };
    // Bound memory for dynamically generated SQL. Handles retain their own plan when evicted.
    if (this.cache.size >= 1024) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(sql, plan); return plan;
  }
  /**
   * SQLite lets a connection run other statements while an iterator is still open; a PostgreSQL connection
   * cannot interleave a portal with another query. Before anything else uses the connection, the open
   * portal is read to its end into memory and closed; the iterator then yields those rows. Only iterations
   * that are interrupted pay for this, and only with the rows they had not read yet.
   */
  private available() {
    const cursor = this.activeCursor;
    if (!cursor || cursor.rest) return;
    const rest: WireValue[][] = [];
    for (;;) {
      const rows = this.call({ method: "cursor-read", id: cursor.id, count: DRAIN_BATCH }).rows!;
      if (!rows.length) break;
      for (const row of rows) rest.push(row);
    }
    this.call({ method: "cursor-close", id: cursor.id });
    cursor.rest = rest; this.activeCursor = undefined;
  }
  private rememberInsert(result: Result, plan: Plan) {
    if (plan.hidden) {
      for (const row of result.rows) if (row.at(-1)) this.lastInsertRowid = safeInteger(row.at(-2) as number | bigint | string);
    }
  }
  private rows(result: Result, plan: Plan, limit?: number): SqlRow[] {
    this.rememberInsert(result, plan);
    return result.rows.slice(0, limit).map(row => Object.fromEntries(result.columns.slice(0, result.columns.length - plan.hidden).map((column, index) => [column.name, outputValue(row[index], column, plan.outputs[index])])));
  }
  stmt(sql: string): SqlStatement {
    const plan = this.plan(sql);
    let columns: SqlColumn[] | undefined, generation = this.generation;
    const query = (params: SqlParams) => {
      this.available(); const result = this.call({ method: "execute", sql: plan.sql, values: reorderParameters(plan.translation.parameters, params) }).result!;
      columns = this.columnInfo(result.columns, plan.hidden); generation = this.generation; return result;
    };
    return {
      all: (...params) => this.rows(query(params), plan),
      get: (...params) => this.rows(query(params), plan, 1)[0],
      run: (...params) => { const result = query(params); this.rememberInsert(result, plan); return { changes: safeInteger(result.affected), lastInsertRowid: this.lastInsertRowid }; },
      iterate: (...params) => this.iteratePlan(plan, params),
      columns: () => {
        this.available(); if (generation !== this.generation) { columns = undefined; generation = this.generation; }
        columns ??= this.columnInfo(this.call({ method: "describe", sql: plan.sql }).columns!, plan.hidden);
        return columns.map(column => ({ ...column }));
      },
    };
  }
  private columnInfo(columns: Column[], hidden: number): SqlColumn[] { return columns.slice(0, columns.length - hidden).map(c => ({ name: c.name, column: null, database: null, table: null, type: c.type })); }
  private *iteratePlan(plan: Plan, params: SqlParams): IterableIterator<SqlRow> {
    this.available();
    const response = this.call({ method: "cursor-open", sql: plan.sql, values: reorderParameters(plan.translation.parameters, params) });
    const cursor: OpenCursor = { id: response.cursor! }, generation = this.generation;
    this.activeCursor = cursor;
    const page = (rows: WireValue[][]) => this.rows({ columns: response.columns!, rows, affected: 0, command: "SELECT", transaction: this.transaction }, plan);
    let failure = false;
    try {
      for (;;) {
        // Another statement drained and closed the portal: the remaining rows are already here.
        if (cursor.rest) { for (let n = 0; n < cursor.rest.length; n += 256) yield* page(cursor.rest.slice(n, n + 256)); cursor.rest = []; break; }
        if (generation !== this.generation) throw new SqlDriverError("disconnected");
        const rows = this.call({ method: "cursor-read", id: cursor.id, count: 256 }).rows!;
        if (!rows.length) break;
        yield* page(rows);
      }
    } catch (error) { failure = true; throw error; }
    finally {
      if (!cursor.rest && generation === this.generation) {
        try { this.call({ method: "cursor-close", id: cursor.id }); }
        catch (error) { this.bridge?.retire(); this.bridge = undefined; this.generation++; if (!failure) throw error; }
      }
      if (this.activeCursor === cursor) this.activeCursor = undefined;
    }
  }
  all(sql: string, ...params: SqlParams) { return this.stmt(sql).all(...params); }
  get(sql: string, ...params: SqlParams) { return this.stmt(sql).get(...params); }
  run(sql: string, ...params: SqlParams): SqlChanges { return this.stmt(sql).run(...params); }
  iterate(sql: string, ...params: SqlParams) { return this.stmt(sql).iterate(...params); }
  exec(sql: string) {
    this.available();
    let script = this.scripts.get(sql);
    if (script === undefined) {
      const translation = this.plan(sql).translation;
      script = scriptWithHistory(translation.sql, translation, this.tables, this.metadata);
      if (this.scripts.size >= 256) this.scripts.delete(this.scripts.keys().next().value!);
      this.scripts.set(sql, script);
    }
    // One row per INSERT that inserted something, in script order; a failed script leaves the history alone.
    for (const row of this.call({ method: "script", sql: script }).rows ?? []) if (row[1]) this.lastInsertRowid = safeInteger(row[0] as number | bigint | string);
  }
  /** PostgreSQL-native statements for setup and schema management: no translation, no rowid history. */
  native(sql: string, values: WireValue[] = []): SqlRow[] {
    this.available();
    const result = this.call({ method: "execute", sql, values }).result!;
    return result.rows.map(row => Object.fromEntries(result.columns.map((column, index) => [column.name, outputValue(row[index], column)])));
  }
  /** A PostgreSQL-native script (simple protocol): several statements, `$$` bodies, no parameters. */
  nativeScript(sql: string) { this.available(); this.call({ method: "script", sql }); }
  begin(options: { mode?: "deferred" | "immediate" } = {}) {
    this.available(); if (this.inTx) throw new SqlDriverError("sql");
    const start = performance.now(), immediate = options.mode !== "deferred";
    try {
      this.call({ method: "execute", sql: "BEGIN", values: [] }); this.transactionGeneration = this.generation;
      // Waits like SQLite's busy timeout: bounded by lock_timeout when configured, and always by the deadline.
      if (immediate) this.call({ method: "execute", sql: `SELECT pg_advisory_xact_lock(${WRITER_LOCK_KEY})`, values: [] });
    } catch (error) {
      if (this.inTx) { try { this.rollback(); } catch { /* rollback() retired the connection */ } }
      this.transactionGeneration = undefined; throw error;
    } finally { this.timing?.(immediate ? "sql begin immediate（等写锁）" : "sql begin", start); }
  }
  commit() {
    this.available();
    const start = performance.now();
    try {
      const result = this.call({ method: "execute", sql: "COMMIT", values: [] }).result!;
      if (result.command !== "COMMIT") throw new SqlDriverError("failed-transaction", { sqlState: "25P02" });
    } finally { if (!this.inTx) this.transactionGeneration = undefined; this.timing?.("sql commit", start); }
  }
  rollback() {
    this.available();
    try { this.call({ method: "execute", sql: "ROLLBACK", values: [] }); }
    catch (error) { this.bridge?.retire(); this.bridge = undefined; this.generation++; throw error; }
    finally { this.transactionGeneration = undefined; }
  }
  tx<T>(fn: () => T, options: { mode?: "deferred" | "immediate" } = {}): T {
    this.begin(options); const generation = this.generation;
    this.transactionGeneration = generation;
    try {
      const result = fn();
      if (result instanceof Promise) throw new SqlDriverError("type");
      if (generation !== this.generation) throw new SqlDriverError("disconnected");
      this.commit(); return result;
    } catch (error) {
      if (generation === this.generation && this.inTx) {
        try { this.rollback(); }
        catch { /* rollback() retired the connection; preserve the callback/commit error. */ }
      }
      throw error;
    } finally { this.transactionGeneration = undefined; }
  }
  withinTx<T>(fn: () => T): T { return this.inTx ? fn() : this.tx(fn); }
  cancel() { this.call({ method: "cancel" }); }
  close() { this.closed = true; this.bridge?.close(); this.bridge = undefined; this.activeCursor = undefined; this.generation++; }
}
