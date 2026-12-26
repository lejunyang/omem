import { setImmediate as yieldLoop } from "node:timers/promises";
import type { SqlParams, SqlRow, SqlColumn, SqlChanges } from "../sync.ts";
import { Readers, type DbEngine, type How, type WriteMode } from "../engine.ts";
import { translate, type TableShape, type Translation } from "../sql-dialect/index.ts";
import { tokenize, isCode, word } from "../sql-dialect/lexer.ts";
import { openPostgres } from "./postgres.ts";
import type { PostgresOptions } from "./config.ts";
import { Connection } from "./connection.ts";
import { SqlDriverError } from "./errors.ts";
import type { Column, WireValue } from "./types.ts";
import { outputValue, reorderParameters, safeInteger, type OutputContract } from "./values.ts";
import { appendRowid, baselineTables, defaultMetadata, scalarProjections, eachProjections, scriptWithHistory, type MetadataProvider } from "./metadata.ts";

type Plan = { translation: Translation; sql: string; hidden: number; outputs: Record<number, OutputContract> };
type Options = { dir: string; connection: PostgresOptions; deadlineMillis?: number; tables?: TableShape[]; metadata?: MetadataProvider; single?: boolean };
/** Every immediate transaction in every omem process takes this lock ("omem" in ASCII). */
export const WRITER_LOCK_KEY = 0x6f6d656d;

async function rows(columns: Column[], data: WireValue[][], plan?: Plan, limit = data.length): Promise<SqlRow[]> {
  const visible = columns.slice(0, columns.length - (plan?.hidden ?? 0));
  const result: SqlRow[] = [];
  for (let i = 0; i < data.length && i < limit; i++) {
    if (i && i % 1024 === 0) await yieldLoop();
    result.push(Object.fromEntries(visible.map((c, n) => [c.name, outputValue(data[i][n], c, plan?.outputs[n])])));
  }
  return result;
}

export class PostgresDriver implements DbEngine {
  private readonly options: Options;
  private readonly writer: Connection;
  private readonly readers?: Readers<Connection>;
  private readonly scans = new Set<Connection>();
  private idleScan?: Connection;
  private readonly tables: TableShape[];
  private readonly metadata: MetadataProvider;
  private readonly cache = new Map<string, Plan>();
  private readonly scripts = new Map<string, string>();
  private lastInsertRowid = 0;
  private manualTransaction = false;
  private closing?: Promise<void>;

  constructor(options: Options) {
    this.options = options;
    this.writer = this.connect();
    // A serial reader process sets a per-job statement_timeout on its session.
    if (!options.single) this.readers = new Readers(() => this.connect());
    this.tables = [...baselineTables, ...(options.tables ?? [])].filter((table, index, tables) => tables.findLastIndex(t => t.name === table.name) === index);
    this.metadata = options.metadata ?? defaultMetadata;
  }
  private connect() {
    const { dir, connection, deadlineMillis } = this.options;
    return new Connection(signal => openPostgres(dir, connection, signal), deadlineMillis);
  }
  get transaction() { return this.writer.transaction; }
  get inTx() { return this.transaction !== "idle"; }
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
  private async query(conn: Connection, how: Exclude<How, "exec">, sql: string, params: SqlParams) {
    const plan = this.plan(sql);
    const values = reorderParameters(plan.translation.parameters, params);
    const result = await conn.call(t => t.execute(plan.sql, values));
    if (plan.hidden) {
      for (let i = 0; i < result.rows.length; i++) {
        if (i && i % 1024 === 0) await yieldLoop();
        const row = result.rows[i];
        if (row.at(-1)) this.lastInsertRowid = safeInteger(row.at(-2) as number | bigint | string);
      }
    }
    if (how === "run") return { changes: safeInteger(result.affected), lastInsertRowid: this.lastInsertRowid };
    const out = await rows(result.columns, result.rows, plan, how === "get" ? 1 : undefined);
    return how === "get" ? out[0] : out;
  }
  read(how: "all" | "get", sql: string, params: SqlParams, first?: boolean) {
    const ask = (conn: Connection, line: number) => conn.ask("read", sql, () => this.query(conn, how, sql, params), line);
    return this.readers && !this.manualTransaction ? this.readers.use(ask, first) : ask(this.writer, 0);
  }
  write(how: How, sql: string, params: SqlParams, as: WriteMode): Promise<unknown> {
    if (how === "exec") {
      // Explicit transaction scripts (e.g. EXPLAIN with SET LOCAL) keep their reads on this session.
      if (/^begin(?: immediate)?$/i.test(sql)) {
        return this.begin({ mode: /immediate/i.test(sql) ? "immediate" : "deferred" }).then(() => { this.manualTransaction = as === "alone"; });
      }
      if (/^(?:commit|rollback)$/i.test(sql)) {
        this.manualTransaction = false;
        return /^commit$/i.test(sql) ? this.commit() : this.rollback();
      }
      return this.script(sql);
    }
    return this.writer.ask("write", sql, () => this.query(this.writer, how, sql, params));
  }
  /** Each live portal owns its connection, including when the consumer starts a nested scan. One is kept for the next scan. */
  async *scan(sql: string, params: SqlParams) {
    if (this.closing) throw new SqlDriverError("disconnected");
    const plan = this.plan(sql), values = reorderParameters(plan.translation.parameters, params);
    const conn = this.idleScan ?? this.connect();
    this.idleScan = undefined;
    this.scans.add(conn);
    try {
      const cursor = await conn.ask("scan", sql, () => conn.call(t => t.cursor(plan.sql, values)));
      try {
        for (;;) {
          const batch = await conn.ask("scan", sql, async () => rows(cursor.columns, await conn.call(() => cursor.read(256)), plan));
          if (!batch.length) break;
          yield batch;
        }
      } finally {
        if (conn.connected) await conn.ask("scan", sql, () => conn.call(() => cursor.close()));
      }
    } finally {
      this.scans.delete(conn);
      if (this.closing || this.idleScan || !conn.connected) await conn.close();
      else this.idleScan = conn;
    }
  }
  queued() { return { ...(this.readers?.queued() ?? { reads: 0, readers: [] }), writer: this.writer.load }; }
  close() {
    return this.closing ??= Promise.all([this.writer.close(), this.readers?.close(), this.idleScan?.close(), ...Array.from(this.scans, s => s.close())]).then(() => {});
  }

  /** Explicit session operations for schema management and driver scripts. */
  async setStatementTimeout(ms: number) {
    // Scans have a session of their own. The next one starts with this limit.
    this.options.connection.statement_timeout = ms;
    const idle = this.idleScan;
    this.idleScan = undefined;
    await idle?.close();
    await this.native(`set statement_timeout = ${ms}`);
  }
  native(sql: string, values: WireValue[] = []): Promise<SqlRow[]> {
    return this.writer.ask("write", sql, async () => {
      const result = await this.writer.call(t => t.execute(sql, values));
      return rows(result.columns, result.rows);
    });
  }
  async nativeScript(sql: string) {
    if (sql === "begin") return this.begin({ mode: "deferred" });
    if (sql === "commit") return this.commit();
    if (sql === "rollback") return this.rollback();
    await this.writer.ask("write", sql, () => this.writer.call(t => t.script(sql)));
  }
  begin(options: { mode?: "deferred" | "immediate" } = {}) {
    const immediate = options.mode !== "deferred";
    return this.writer.ask("write", immediate ? "begin immediate" : "begin", async () => {
      await this.writer.begin();
      if (immediate) {
        try { await this.writer.call(t => t.execute(`SELECT pg_advisory_xact_lock(${WRITER_LOCK_KEY})`, [])); }
        catch (error) { await this.writer.rollback().catch(() => {}); throw error; }
      }
    });
  }
  commit() { return this.writer.ask("write", "commit", () => this.writer.commit()); }
  rollback() { return this.writer.ask("write", "rollback", () => this.writer.rollback()); }
  async tx<T>(fn: () => T | Promise<T>, options: { mode?: "deferred" | "immediate" } = {}): Promise<T> {
    await this.begin(options);
    try { const result = await fn(); await this.commit(); return result; }
    catch (error) { await this.rollback().catch(() => {}); throw error; }
  }
  async script(sql: string) {
    let script = this.scripts.get(sql);
    if (script === undefined) {
      const translation = this.plan(sql).translation;
      script = scriptWithHistory(translation.sql, translation, this.tables, this.metadata);
      if (this.scripts.size >= 256) this.scripts.delete(this.scripts.keys().next().value!);
      this.scripts.set(sql, script);
    }
    await this.writer.ask("write", sql, async () => {
      const history = await this.writer.call(t => t.script(script));
      for (let i = 0; i < history.length; i++) {
        if (i && i % 1024 === 0) await yieldLoop();
        if (history[i][1]) this.lastInsertRowid = safeInteger(history[i][0] as number | bigint | string);
      }
    });
  }
  all(sql: string, ...params: SqlParams) { return this.write("all", sql, params, "alone") as Promise<SqlRow[]>; }
  get(sql: string, ...params: SqlParams) { return this.write("get", sql, params, "alone") as Promise<SqlRow | undefined>; }
  run(sql: string, ...params: SqlParams) { return this.write("run", sql, params, "alone") as Promise<SqlChanges>; }
  async *iterate(sql: string, ...params: SqlParams) { for await (const batch of this.scan(sql, params)) yield* batch; }
  stmt(sql: string) {
    const plan = this.plan(sql);
    return {
      all: (...p: SqlParams) => this.all(sql, ...p),
      columns: (): Promise<SqlColumn[]> => this.writer.ask("write", sql, async () => {
        const columns = await this.writer.call(t => t.describe(plan.sql));
        return columns.slice(0, columns.length - plan.hidden).map(c => ({ name: c.name, column: null, database: null, table: null, type: c.type }));
      }),
    };
  }
}
