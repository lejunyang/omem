import { setImmediate as yieldLoop } from "node:timers/promises";
import type { SqlParams, SqlRow } from "../sync.ts";
import { Readers, type DbEngine, type How, type WriteMode } from "../engine.ts";
import { translate, type Translation } from "../sql-dialect/index.ts";
import { splitStatements } from "../sql-dialect/lexer.ts";
import type { MysqlPlan } from "../sql-dialect/mysql/index.ts";
import type { Slot, Statement, Write } from "../sql-dialect/mysql/write.ts";
import { Connection, Scans } from "./connection.ts";
import type { MysqlOptions } from "./config.ts";
import { SqlDriverError } from "./errors.ts";
import { openMysql } from "./mysql.ts";
import type { Column, QueryTransport, Result, WireValue } from "./types.ts";
import { compactJson, outputValue, reorderParameters, safeInteger } from "./values.ts";

type Options = { dir: string; connection: MysqlOptions; deadlineMillis?: number };
type Session = Connection<QueryTransport>;
const execute = (conn: Session, sql: string, values: WireValue[] = []) => conn.call(t => t.execute(sql, values));

function bind(slots: Slot[], args: WireValue[], keys?: string): WireValue[] {
  return slots.map(slot => {
    if (slot === "keys") return keys!;
    if (typeof slot === "number") return args[slot - 1];
    const value = args[slot.json - 1];
    return typeof value === "bigint" ? String(value) : JSON.stringify(value);
  });
}
function value(raw: WireValue, column: Column, plan?: MysqlPlan, name = column.name) {
  if (raw === null) return null;
  if (column.type === "LONGLONG") return safeInteger(raw as string, "MySQL");
  if (plan?.json.includes(name)) return outputValue(raw, column, "json-scalar");
  if (plan?.compact.includes(name)) return compactJson(String(raw));
  if (raw instanceof Uint8Array) return new Uint8Array(raw);
  return raw as number | string;
}
async function rows(columns: Column[], data: WireValue[][], plan?: MysqlPlan, limit = data.length) {
  const names = columns.map((c, i) => plan?.columns[i] ?? c.name);
  const result: SqlRow[] = [];
  for (let i = 0; i < data.length && i < limit; i++) {
    if (i && i % 1024 === 0) await yieldLoop();
    result.push(Object.fromEntries(columns.map((c, n) => [names[n], value(data[i][n], c, plan, names[n])])));
  }
  return result;
}
function count(mode: Write["changes"], result: Result, locked: number) {
  switch (mode) {
    case "matched": return Number(/Rows matched:\s*(\d+)/.exec(result.info!)![1]);
    case "locked": return locked;
    case "one": return 1;
    case "replace": return Number(!!result.affected);
    case "affected": return safeInteger(result.affected);
  }
}

export class MysqlDriver implements DbEngine {
  readonly backend = "mysql";
  private readonly writer: Session;
  private readonly readers: Readers<Session>;
  private readonly scans: Scans<QueryTransport>;
  private readonly plans = new Map<string, Translation>();
  private lastInsertRowid = 0;
  private manualTransaction = false;
  private closing?: Promise<void>;

  constructor({ dir, connection, deadlineMillis }: Options) {
    const connect = () => new Connection(signal => openMysql(dir, connection, signal, deadlineMillis), deadlineMillis, "MySQL");
    this.writer = connect();
    this.readers = new Readers(connect);
    this.scans = new Scans(connect);
  }
  private plan(sql: string) {
    let plan = this.plans.get(sql);
    if (!plan) {
      plan = translate(sql, "mysql");
      if (plan.unsupported.length) throw new Error("MySQL 暂不支持这条 SQL，" + plan.unsupported[0].message);
      if (this.plans.size >= 1024) this.plans.delete(this.plans.keys().next().value!);
      this.plans.set(sql, plan);
    }
    return plan;
  }
  private async begin(immediate: boolean) {
    await this.writer.begin();
    if (!immediate) return;
    try { await execute(this.writer, "select singleton from omem_writer where singleton=1 for update"); }
    catch (error) { await this.writer.rollback().catch(() => {}); throw error; }
  }
  private async apply(t: Translation, args: WireValue[]) {
    const plan = t.mysql!, w = plan.write!;
    const conn = this.writer;
    const skip = { changes: 0, result: undefined };
    let keys: string | undefined, locked = 0, result: Result | undefined;
    const step = (s: Statement) => execute(conn, s.sql, bind(s.slots, args, keys));
    if (w.before) {
      const before = await step(w.before);
      locked = before.rows.length;
      if (w.before.purpose === "skip") {
        if (locked) return skip;
      } else {
        if (!locked) return skip;
        const key = before.columns.pop()!;
        keys = JSON.stringify(before.rows.map(row => value(row.pop()!, key)));
        if (w.before.purpose === "rows") result = before;
      }
    }
    if (w.setup) await execute(conn, w.setup);
    let ok: Result;
    try { ok = await execute(conn, t.sql, bind(plan.slots, args, keys)); }
    catch (error) {
      if (error instanceof SqlDriverError && w.ignore?.includes(error.errno!)) return skip;
      throw error;
    } finally { if (w.cleanup && conn.connected) await execute(conn, w.cleanup); }
    const changes = count(w.changes, ok, locked);
    // ON DUPLICATE KEY UPDATE 会在改值时返回已有行的 ID，此时 affected 为 2。
    if (changes && ok.insertId && (w.changes === "affected" || w.changes === "replace" || w.changes === "one" && ok.affected === 1))
      this.lastInsertRowid = safeInteger(BigInt(ok.insertId) + BigInt(changes - 1), "MySQL");
    if (w.after && changes) result = await step(w.after);
    return { changes, result };
  }
  private async query(conn: Session, how: How, sql: string, params: SqlParams) {
    const t = this.plan(sql), plan = t.mysql!, w = plan.write;
    const args = reorderParameters(t.parameters, params);
    // 脚本以写入开头时逐条执行：写入要按计划拆成几步，不能连着后面的语句一起送。
    const script = how === "exec" && w ? splitStatements(sql) : [];
    if (script.length > 1) { for (const one of script) await this.query(conn, how, one, []); return; }
    if (how === "exec" && !w) { await conn.call(c => c.script(t.sql)); return; }
    const own = w && (w.before || w.setup || w.after) && !conn.inTransaction;
    if (own) await this.begin(true);
    try {
      const { result, changes } = w ? await this.apply(t, args)
        : { result: await execute(conn, t.sql, bind(plan.slots, args)), changes: 0 };
      const out = result && (how === "all" || how === "get")
        ? await rows(result.columns, result.rows, plan, how === "get" ? 1 : undefined) : [];
      if (own) await conn.commit();
      if (how === "run") return { changes, lastInsertRowid: this.lastInsertRowid };
      if (how === "exec") return;
      return how === "get" ? out[0] : out;
    } catch (error) {
      if (own) await conn.rollback().catch(() => {});
      throw error;
    }
  }
  read(how: "all" | "get", sql: string, params: SqlParams, first?: boolean) {
    const ask = (conn: Session, line: number) => conn.ask("read", sql, () => this.query(conn, how, sql, params), line);
    return this.manualTransaction ? ask(this.writer, 0) : this.readers.use(ask, first);
  }
  write(how: How, sql: string, params: SqlParams, as: WriteMode) {
    return this.writer.ask("write", sql, async () => {
      if (how === "exec" || how === "run") {
        const done = how === "run" ? { changes: 0, lastInsertRowid: this.lastInsertRowid } : undefined;
        if (/^begin(?: immediate)?$/i.test(sql)) {
          await this.begin(/immediate/i.test(sql));
          this.manualTransaction = as === "alone";
          return done;
        }
        if (/^(?:commit|rollback)$/i.test(sql)) {
          this.manualTransaction = false;
          if (/^commit$/i.test(sql)) await this.writer.commit();
          else await this.writer.rollback();
          return done;
        }
      }
      return this.query(this.writer, how, sql, params);
    });
  }
  scan(sql: string, params: SqlParams) {
    if (this.closing) throw new SqlDriverError("disconnected", {}, "MySQL");
    const t = this.plan(sql), plan = t.mysql!;
    const values = bind(plan.slots, reorderParameters(t.parameters, params));
    return this.scans.rows(sql, c => c.cursor(t.sql, values), (columns, data) => rows(columns, data, plan));
  }

  /** 安装脚本中的单条原生 DDL，或带绑定值的目录查询和进度更新。 */
  native(sql: string, values?: WireValue[]): Promise<SqlRow[]> {
    return this.writer.ask("write", sql, async () => {
      if (!values) { await this.writer.call(t => t.script(sql)); return []; }
      const result = await execute(this.writer, sql, values);
      return rows(result.columns, result.rows);
    });
  }
  /** 不经翻译的只读查询，和 read 用同一组连接。 */
  nativeRead(sql: string, values: WireValue[], first?: boolean) {
    const ask = (conn: Session, line: number) => conn.ask("read", sql, async () => {
      const result = await execute(conn, sql, values);
      return rows(result.columns, result.rows);
    }, line);
    return this.manualTransaction ? ask(this.writer, 0) : this.readers.use(ask, first);
  }
  queued() { return { ...this.readers.queued(), writer: this.writer.load }; }
  close() {
    return this.closing ??= Promise.all([this.writer.close(), this.readers.close(), this.scans.close()]).then(() => {});
  }
}
