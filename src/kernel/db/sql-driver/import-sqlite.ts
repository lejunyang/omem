import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { SQLOutputValue } from "node:sqlite";
import { openSqliteFile, sqliteAll, sqliteOne, type Db, type SqlRow } from "../sync.ts";
import { BASELINE_VERSION, SCHEMA_VERSION, sqlDriverDb, sqliteUpgradeMessage } from "../../../core/db.ts";
import type { Config } from "../../../core/config.ts";
import { App } from "../../../core/app.ts";
import { postgresOptions } from "./config.ts";
import { driverDirectory, driverRequire } from "./dependencies.ts";
import { postgresDriver } from "./open.ts";
import { IMPORT_PROGRESS_TABLE, readSchemaState, requiredVersion, SCHEMA_TABLE, INIT_COMMAND } from "./schema.ts";
import { PostgresTextSwitch } from "../../../context/search/postgres/postgres-text-switch.ts";

/**
 * `omem setup database --import-sqlite [file]`: copy a SQLite data directory's database into a PostgreSQL
 * database that `--init` just set up, check the copy, and only then let the service use it.
 *
 * - **Preconditions**: no omem service answers on this data directory's port; the target holds the
 *   current structure version and nothing but the rows `--init` seeds; no other session is connected to
 *   it; the SQLite file (opened read-only) is at the same structure version as this omem.
 * - **Copy**: tables in foreign-key order, each read in keyset batches (rowid, or the primary key of a
 *   WITHOUT ROWID table) and written with one `insert … select * from unnest(…)` per batch through the
 *   driver's own asynchronous `pg` client, with `session_replication_role = replica` so PostgreSQL's
 *   triggers do not write derived rows again: the SQLite file already holds what its triggers wrote.
 * - **Resume**: every batch commits together with its table's cursor in `omem_import_progress`; running
 *   the command again continues after the last committed batch. While that table exists the version row
 *   is gone, so neither the service nor `--migrate` touches the half-filled database.
 * - **After the copy**: identity sequences past the largest id (or SQLite's own AUTOINCREMENT counter),
 *   ANALYZE, a check (row counts, and a few hundred rows per table compared column by column), the
 *   version row back, then the full-text index rebuilt by the same coordinator the service uses.
 */

/** What `--init` leaves in an otherwise empty database (POSTGRES_SEED in schema.ts; the tests keep them in step). */
export const INIT_SEED: Record<string, { column: string; values: string[] }> = {
  users: { column: "id", values: ["owner"] },
  kv: { column: "key", values: ["item_expiry_since"] },
};
export const REPORT_FILE = "postgres-import-report.json";
const META = "@meta";
const MAX_SAFE = "9007199254740991";
const INT_TYPES = new Set(["int2", "int4", "int8", "numeric"]);
const FLOAT_TYPES = new Set(["float4", "float8", "numeric"]);
const q = (name: string) => `"${name.replaceAll('"', '""')}"`;

export class ImportError extends Error {
  constructor(message: string) { super(message); this.name = "ImportError"; }
}
/** The signal stopped the import between two batches; running the command again continues. */
export class ImportStopped extends Error {
  constructor() { super("导入已停下；再运行一次同样的命令会从停下的地方接着搬"); this.name = "ImportStopped"; }
}

export type ImportOptions = {
  home: string;
  config: Config;
  /** The SQLite file; default `<home>/omem.db`. */
  source?: string;
  /** Drop what an unfinished import copied and start over. */
  restart?: boolean;
  /** Rows per batch (default: starts at 1,000 and grows or shrinks to stay near `batchBytes`; given, it only shrinks). */
  batchRows?: number;
  batchBytes?: number;
  /** Rows compared per table after the copy. */
  samples?: number;
  /** Rebuild the full-text index here (default); false leaves it to the service's first start. */
  textIndex?: boolean;
  /** Stops between batches (Ctrl-C, a time limit); the progress so far is kept. */
  signal?: AbortSignal;
  log?: (line: string) => void;
  /** After each committed batch: the table and how many of its rows are in PostgreSQL now. */
  onBatch?: (table: string, rows: number) => void;
  /**
   * The SQLite structure version the file must have; default this omem's (SCHEMA_VERSION). Only
   * measurement scripts lower it (an older file into the current structure: its later tables stay empty).
   */
  sourceVersion?: number;
};

type Counters = { invalidJson?: number; nul?: number; blobAsText?: number; jsonEscape?: number };
type TableProgress = { table: string; state: "pending" | "copying" | "done"; rows: number; ms: number; bytes: number; columns: Record<string, Counters> };
export type ImportReport = {
  state: "copying" | "stopped" | "failed" | "verified" | "done";
  startedAt: string; finishedAt?: string;
  source: { file: string; bytes: number; version: number };
  replication: "replica" | "triggers-disabled";
  /** Phases of this run, in milliseconds. */
  phases: Record<string, number>;
  tables: Array<TableProgress & { sourceRows?: number; targetRows?: number; sampled?: number; mismatches?: number }>;
  skipped: { source: Array<{ table: string; reason: string; rows?: number }>; target: string[]; sourceColumns: string[]; targetColumns: string[] };
  sequences: number;
  check?: { ok: boolean; problems: string[] };
  textIndex?: { ranking: string | null; done: boolean; ms: number; note?: string };
  error?: string;
};

type TargetColumn = { name: string; udt: string; udtSchema: string; nullable: boolean; hasDefault: boolean; identity: string; generated: boolean; jsonBound: boolean };
type SourceColumn = { name: string; type: string; pk: number; hidden: number };
type Mapped = { source: string; target: TargetColumn; wide: boolean };
type Plan = {
  table: string;
  /** Keyset: null reads by rowid, otherwise the primary key of a WITHOUT ROWID table. */
  sourceKey: string[] | null;
  columns: Mapped[];
  /** Target columns that identify a sampled row (values come from the same positions in `columns`). */
  targetKey: number[];
  identity: Array<{ column: string; alias: boolean }>;
  /** One batch plus its progress row, in one statement. */
  insert: string;
  /** The same rows without the progress row (finding the row PostgreSQL refuses). */
  rows: string;
};

type PgResult = { rows: Record<string, unknown>[]; rowCount: number | null };
type PgClient = {
  connect(): Promise<void>; end(): Promise<void>;
  query(text: string, values?: unknown[]): Promise<PgResult>;
  on(event: string, listener: (error: unknown) => void): void;
};

/** The driver's own asynchronous client: values come back as text, except bytea as bytes. */
async function connect(home: string, database: Config["database"]): Promise<PgClient> {
  const { connection } = postgresOptions(database, home);
  const pg = driverRequire(driverDirectory(home))("pg") as { Client: new (config: unknown) => PgClient; types: { getTypeParser(oid: number, format?: string): (value: string) => unknown } };
  const bytea = pg.types.getTypeParser(17);
  const types = { getTypeParser: (oid: number) => oid === 17 ? bytea : (value: string) => value };
  const client = new pg.Client({ ...connection, types, connectionTimeoutMillis: connection.connectionTimeoutMillis ?? 5000 });
  // A broken connection fails the next query; the import is resumable from its last committed batch.
  client.on("error", () => {});
  await client.connect();
  return client;
}

/** Is an omem service answering on this data directory's port (the check `omem` uses elsewhere)? */
export async function serviceAnswering(config: Pick<Config, "port">): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${config.port}/api/diag`, { signal: AbortSignal.timeout(1500) });
    return response.status < 500;
  } catch { return false; }
}

/**
 * Why a JSON text would not go into a json / jsonb column, or undefined when it would. PostgreSQL rejects
 * what JSON.parse rejects, escaped lone surrogates in both types, and an escaped NUL in jsonb.
 */
export function jsonProblem(text: string, binary: boolean): string | undefined {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return "syntax"; }
  if (!text.includes("\\u")) return undefined;
  const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
  const bad = (s: string) => lone.test(s) ? "surrogate" : binary && s.includes("\0") ? "nul" : undefined;
  const walk = (v: unknown): string | undefined => {
    if (typeof v === "string") return bad(v);
    if (Array.isArray(v)) { for (const item of v) { const found = walk(item); if (found) return found; } return undefined; }
    if (v && typeof v === "object") for (const [key, item] of Object.entries(v)) { const found = bad(key) ?? walk(item); if (found) return found; }
    return undefined;
  };
  return walk(value);
}

const count = (counters: Record<string, Counters>, column: string, what: keyof Counters) => {
  const c = counters[column] ??= {};
  c[what] = (c[what] ?? 0) + 1;
};
/**
 * JSON text with the escapes jsonb refuses taken out: an escaped NUL is dropped (`nul`), an escaped lone
 * surrogate becomes U+FFFD. Everything else, formatting included, stays as it was.
 */
export function jsonbSafe(text: string, nul = true): string {
  return text.replace(/\\u([dD][89abAB][0-9a-fA-F]{2})\\u([dD][c-fC-F][0-9a-fA-F]{2})|\\u([0-9a-fA-F]{4})|\\[\s\S]/g, (match, high: string | undefined, _low: string | undefined, single: string | undefined) => {
    if (high || single === undefined) return match;
    const code = parseInt(single, 16);
    if (code === 0) return nul ? "" : match;
    return code >= 0xd800 && code <= 0xdfff ? "\\ufffd" : match;
  });
}

/** The parts of a target column that decide how a value is converted. */
export type ColumnKind = { udt: string; jsonBound?: boolean };
/**
 * A SQLite value as it goes into the target column.
 * - PostgreSQL text cannot hold NUL characters: they are dropped and counted (`nul`).
 * - JSON that jsonb (or a JSON expression index over a text column, which casts to jsonb) refuses only for
 *   an escaped NUL or lone surrogate: those escapes are dropped / replaced and counted (`jsonEscape`).
 * - Text a json / jsonb column cannot take at all goes in as a JSON string of the original text (counted as
 *   `invalidJson`): nothing is lost, the row keeps its other values, NOT NULL holds.
 */
export function convertValue(value: SQLOutputValue, column: string | ColumnKind, counters?: { record: Record<string, Counters>; column: string }): unknown {
  if (value === null) return null;
  const { udt, jsonBound } = typeof column === "string" ? { udt: column, jsonBound: false } : column;
  const note = (what: keyof Counters) => { if (counters) count(counters.record, counters.column, what); };
  if (udt === "bytea") return value instanceof Uint8Array ? Buffer.from(value.buffer, value.byteOffset, value.byteLength) : Buffer.from(String(value), "utf8");
  const json = udt === "json" || udt === "jsonb";
  let text: string | undefined;
  if (value instanceof Uint8Array) { text = Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("utf8"); note("blobAsText"); }
  else if (typeof value === "string") text = value;
  if (text !== undefined) {
    if (text.includes("\0")) { text = text.replaceAll("\0", ""); note("nul"); }
    // A text column under a JSON index only needs a look when it has an escape jsonb could refuse (cheap test first).
    if (json || jsonBound && /\\u(?:0000|[dD][89a-fA-F])/.test(text)) {
      // A json column keeps an escaped NUL; jsonb and the jsonb casts of expression indexes do not.
      const binary = udt !== "json";
      let problem = jsonProblem(text, binary);
      if (problem === "nul" || problem === "surrogate") { text = jsonbSafe(text, binary); note("jsonEscape"); problem = jsonProblem(text, binary); }
      // Not JSON in a text column under a JSON index: SQLite's own index would have refused it too; left as is.
      if (problem && json) { note("invalidJson"); return JSON.stringify(text); }
    }
    return text;
  }
  if (json) {
    const literal = String(value);
    if (Number.isFinite(Number(value))) return literal;
    note("invalidJson"); return JSON.stringify(literal);
  }
  if (udt === "bool") return Number(value) !== 0;
  return typeof value === "bigint" ? String(value) : value;
}

/** Does the target's text (bytes for bytea) hold the value that was sent? JSON by parsed value, bytea by bytes. */
export function sameValue(sent: unknown, got: unknown, udt: string): boolean {
  if (sent === null || sent === undefined) return got === null || got === undefined;
  if (got === null || got === undefined) return false;
  if (udt === "bytea") return Buffer.isBuffer(got) && Buffer.from(sent as Uint8Array).equals(got);
  if (udt === "json" || udt === "jsonb") { try { return isDeepStrictEqual(JSON.parse(String(sent)), JSON.parse(String(got))); } catch { return false; } }
  if (FLOAT_TYPES.has(udt)) return Number(sent) === Number(got);
  if (udt === "bool") return (sent === true) === (got === "t" || got === "true");
  return String(sent) === String(got);
}

/** Tables in an order where every table comes after those its foreign keys point to (cycles: by name). */
export function foreignKeyOrder(tables: string[], edges: Array<{ child: string; parent: string }>): string[] {
  const set = new Set(tables), parents = new Map(tables.map(t => [t, new Set<string>()]));
  for (const { child, parent } of edges) if (set.has(child) && set.has(parent) && child !== parent) parents.get(child)!.add(parent);
  const done = new Set<string>(), order: string[] = [];
  const pending = [...tables].sort();
  while (order.length < tables.length) {
    const ready = pending.find(t => !done.has(t) && [...parents.get(t)!].every(p => done.has(p)))
      ?? pending.find(t => !done.has(t))!;
    done.add(ready); order.push(ready);
  }
  return order;
}

type Structure = {
  plans: Plan[];
  skipped: ImportReport["skipped"];
  problems: string[];
  order: string[];
};

function readStructure(src: Db, targetColumns: Map<string, TargetColumn[]>, targetKeys: Map<string, string[]>, fks: Array<{ child: string; parent: string }>): Structure {
  const skipped: ImportReport["skipped"] = { source: [], target: [], sourceColumns: [], targetColumns: [] };
  const problems: string[] = [], plans: Plan[] = [];
  const tables = sqliteAll<{ name: string; type: string; wr: number }>(src, "select name, type, wr from pragma_table_list where schema = 'main' order by name");
  const seen = new Set<string>();
  for (const { name, type, wr } of tables) {
    if (type === "view") continue;
    if (name.startsWith("sqlite_")) { skipped.source.push({ table: name, reason: "SQLite 自己的表" }); continue; }
    if (type === "virtual" || type === "shadow") { skipped.source.push({ table: name, reason: type === "virtual" ? "SQLite 全文索引（虚拟表），PostgreSQL 另建全文索引" : "全文索引的影子表" }); continue; }
    const target = targetColumns.get(name);
    if (!target) {
      const rows = Number(sqliteOne<{ n: number }>(src, `select count(*) as n from ${q(name)}`)!.n);
      skipped.source.push({ table: name, reason: "PostgreSQL 里没有这张表", rows });
      if (rows) problems.push(`表 ${name} 有 ${rows} 行，PostgreSQL 里没有这张表`);
      continue;
    }
    seen.add(name);
    const source = sqliteAll<SourceColumn>(src, "select name, type, pk, hidden from pragma_table_xinfo(?) order by cid", name);
    const byName = new Map(target.map(c => [c.name.toLowerCase(), c]));
    const keyColumns = source.filter(c => c.pk > 0).sort((a, b) => a.pk - b.pk);
    const alias = !wr && keyColumns.length === 1 && keyColumns[0].type.toUpperCase() === "INTEGER" ? keyColumns[0].name : undefined;
    const columns: Mapped[] = [];
    const used = new Set<string>();
    for (const column of source) {
      if (column.hidden === 2 || column.hidden === 3) { skipped.sourceColumns.push(`${name}.${column.name}（生成列，PostgreSQL 自己算）`); continue; }
      const match = byName.get(column.name.toLowerCase());
      if (!match) { problems.push(`表 ${name} 的列 ${column.name} 在 PostgreSQL 里没有`); continue; }
      if (match.generated) { skipped.sourceColumns.push(`${name}.${column.name}（PostgreSQL 里是生成列）`); used.add(match.name); continue; }
      used.add(match.name);
      columns.push({ source: column.name, target: match, wide: INT_TYPES.has(match.udt) });
    }
    // The hidden `rowid` column the baseline gives a table without an integer primary key takes SQLite's rowid.
    const rowidTarget = !wr && !alias && !source.some(c => c.name.toLowerCase() === "rowid") ? byName.get("rowid") : undefined;
    if (rowidTarget && !rowidTarget.generated) { used.add(rowidTarget.name); columns.push({ source: "rowid", target: rowidTarget, wide: false }); }
    for (const column of target) {
      if (used.has(column.name) || column.generated) continue;
      if (!column.nullable && !column.hasDefault && !column.identity) problems.push(`表 ${name} 的列 ${column.name} 在 SQLite 里没有，又不能为空`);
      else skipped.targetColumns.push(`${name}.${column.name}`);
    }
    const index = (target: string) => columns.findIndex(c => c.target.name === target);
    const keyNames = alias ? [byName.get(alias.toLowerCase())!.name] : rowidTarget ? [rowidTarget.name] : targetKeys.get(name) ?? [];
    let targetKey = keyNames.map(index);
    if (!targetKey.length || targetKey.includes(-1)) targetKey = columns.map((_, i) => i);
    const identity = target.filter(c => c.identity).map(c => ({ column: c.name, alias: !!alias && c.name.toLowerCase() === alias.toLowerCase() || c === rowidTarget }));
    const always = target.some(c => c.identity === "ALWAYS");
    const n = columns.length;
    const rows = `insert into ${q(name)} (${columns.map(c => q(c.target.name)).join(", ")})${always ? " overriding system value" : ""}
      select * from unnest(${columns.map((c, i) => `$${i + 1}::${q(c.target.udtSchema)}.${q(c.target.udt)}[]`).join(", ")})`;
    const insert = `with ins as (${rows})
      update ${IMPORT_PROGRESS_TABLE} set state = 'copying', cursor = $${n + 1}, copied = copied + $${n + 2}, detail = $${n + 3}, updated_at = $${n + 4} where item = $${n + 5}`;
    plans.push({ table: name, sourceKey: wr ? keyColumns.map(c => c.name) : null, columns, targetKey, identity, insert, rows });
  }
  for (const name of targetColumns.keys()) if (!seen.has(name)) skipped.target.push(name);
  return { plans, skipped, problems, order: foreignKeyOrder(plans.map(p => p.table), fks) };
}

/** The select list for a plan: integers outside JS's safe range come as text, so nothing is rounded. */
function selectList(plan: Plan) {
  const expr = (c: Mapped) => {
    const col = c.source === "rowid" ? "rowid" : q(c.source);
    return c.wide ? `case when typeof(${col}) = 'integer' and (${col} > ${MAX_SAFE} or ${col} < -${MAX_SAFE}) then cast(${col} as text) else ${col} end` : col;
  };
  return plan.columns.map((c, i) => `${expr(c)} as c${i}`).join(", ");
}
const keyOrder = (plan: Plan, desc = false) => plan.sourceKey ? plan.sourceKey.map(k => `${q(k)}${desc ? " desc" : ""}`).join(", ") : `rowid${desc ? " desc" : ""}`;
function readBatch(src: Db, plan: Plan, cursor: unknown[] | null, limit: number): SqlRow[] {
  const keys = plan.sourceKey ? plan.sourceKey.map(q).join(", ") : "rowid";
  const where = cursor ? plan.sourceKey ? `where (${keys}) > (${cursor.map(() => "?").join(", ")})` : "where rowid > ?" : "";
  const keySelect = plan.sourceKey ? plan.sourceKey.map((k, i) => `${q(k)} as k${i}`).join(", ") : "rowid as k0";
  return sqliteAll(src, `select ${keySelect}, ${selectList(plan)} from ${q(plan.table)} ${where} order by ${keyOrder(plan)} limit ?`, ...(cursor ?? []) as never[], limit);
}
const cursorOf = (plan: Plan, row: SqlRow) => (plan.sourceKey ?? ["rowid"]).map((_, i) => row[`k${i}`]);

type Session = { client: PgClient; src: Db; plans: Plan[]; report: ImportReport; log: (line: string) => void; signal?: AbortSignal };

async function copyTable(s: Session, plan: Plan, progress: TableProgress & { cursor: unknown[] | null }, options: ImportOptions) {
  const { client, src, log } = s;
  const maxBytes = options.batchBytes ?? 8 * 2 ** 20;
  const grow = options.batchRows === undefined;
  let limit = options.batchRows ?? 1000, cursor = progress.cursor;
  let started = performance.now(), lastLog = started;
  let rows = readBatch(src, plan, cursor, limit), read = limit;
  while (rows.length) {
    if (s.signal?.aborted) throw new ImportStopped();
    const arrays = plan.columns.map(() => [] as unknown[]);
    let bytes = 0;
    for (const row of rows) plan.columns.forEach((c, i) => {
      const value = convertValue(row[`c${i}`] as SQLOutputValue, c.target, { record: progress.columns, column: c.target.name });
      bytes += typeof value === "string" ? value.length : Buffer.isBuffer(value) ? value.length : 8;
      arrays[i].push(value);
    });
    const next = cursorOf(plan, rows.at(-1)!);
    const now = performance.now();
    progress.ms += now - started; started = now;
    progress.rows += rows.length; progress.bytes += bytes;
    const detail = JSON.stringify({ ms: Math.round(progress.ms), bytes: progress.bytes, columns: progress.columns });
    const pending = client.query(plan.insert, [...arrays, JSON.stringify(next), rows.length, detail, new Date().toISOString(), plan.table]).then(() => undefined, (error: unknown) => error);
    // Read the next batch while PostgreSQL writes this one; resize toward the byte budget.
    if (bytes > maxBytes && limit > 50) limit = Math.max(50, Math.floor(limit / 2));
    else if (grow && bytes < maxBytes / 4 && limit < 20000) limit *= 2;
    const nextRows = rows.length < read ? [] : readBatch(src, plan, next, limit);
    read = limit;
    const error = await pending;
    if (error) await explainFailure(s, plan, rows, error);
    progress.state = "copying";
    options.onBatch?.(plan.table, progress.rows);
    cursor = next; rows = nextRows;
    if (performance.now() - lastLog > 15000) { lastLog = performance.now(); log(`  ${plan.table}：已搬 ${progress.rows.toLocaleString()} 行…`); }
  }
  progress.ms += performance.now() - started;
  progress.state = "done";
  await client.query(`update ${IMPORT_PROGRESS_TABLE} set state = 'done', detail = $1, updated_at = $2 where item = $3`,
    [JSON.stringify({ ms: Math.round(progress.ms), bytes: progress.bytes, columns: progress.columns }), new Date().toISOString(), plan.table]);
}

const keyText = (plan: Plan, row: SqlRow) => (plan.sourceKey ?? ["rowid"]).map((k, n) => `${k}=${String(row[`k${n}`])}`).join(", ");
/** A batch PostgreSQL refused: find the first row and column it refuses and say which (no values). */
async function explainFailure(s: Session, plan: Plan, rows: SqlRow[], error: unknown): Promise<never> {
  const message = (error as Error).message ?? String(error);
  const code = (error as { code?: string }).code;
  // A connection that broke, a timeout or a lock wait is not the data's fault: the next run continues.
  if (!code || /^(08|40|53|55|57)/.test(code)) throw error;
  for (const row of rows) for (const [i, c] of plan.columns.entries()) {
    const value = convertValue(row[`c${i}`] as SQLOutputValue, c.target);
    if (value === null) continue;
    try { await s.client.query(`select $1::${q(c.target.udtSchema)}.${q(c.target.udt)} as v`, [value]); }
    catch (cast) {
      throw new ImportError(`表 ${plan.table} 的一行（${keyText(plan, row)}）列 ${c.target.name} 的值写不进 PostgreSQL 的 ${c.target.udt}：${(cast as Error).message}`);
    }
  }
  // Every value casts on its own: an index expression, a constraint or a trigger refuses a row. Find which.
  await s.client.query("begin");
  try {
    for (const row of rows) {
      await s.client.query("savepoint one_row");
      try { await s.client.query(plan.rows, plan.columns.map((c, i) => [convertValue(row[`c${i}`] as SQLOutputValue, c.target)])); }
      catch (refused) {
        throw new ImportError(`表 ${plan.table} 的一行（${keyText(plan, row)}）写不进 PostgreSQL（${(refused as { code?: string }).code ?? code}）：${(refused as Error).message}；各列的值单独都能转成目标类型，拒绝它的是表达式索引、约束或触发器`);
      }
      await s.client.query("release savepoint one_row");
    }
  } finally { await s.client.query("rollback").catch(() => {}); }
  throw new ImportError(`表 ${plan.table} 的一批写不进 PostgreSQL（${code}）：${message}`);
}

/** Does an index expression name this column as an identifier (quoted or not, not inside a string)? */
export function mentions(expr: string, column: string): boolean {
  const name = column.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w"'$.])"?${name}"?(?![\\w"'])`).test(expr);
}

async function targetShape(client: PgClient) {
  const columns = new Map<string, TargetColumn[]>();
  const rows = (await client.query(`select c.table_name, c.column_name, c.udt_schema, c.udt_name, c.is_nullable, c.column_default, c.is_identity, c.identity_generation, c.is_generated
    from information_schema.columns c join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
    where c.table_schema = current_schema() and t.table_type = 'BASE TABLE' order by c.table_name, c.ordinal_position`)).rows;
  for (const r of rows) {
    const table = String(r.table_name);
    if (table === IMPORT_PROGRESS_TABLE) continue;
    let list = columns.get(table);
    if (!list) columns.set(table, list = []);
    list.push({ name: String(r.column_name), udt: String(r.udt_name), udtSchema: String(r.udt_schema), nullable: r.is_nullable === "YES", hasDefault: r.column_default !== null,
      identity: r.is_identity === "YES" ? String(r.identity_generation) : "", generated: r.is_generated === "ALWAYS", jsonBound: false });
  }
  // Columns a JSON expression index (or index predicate) reads: PostgreSQL casts them to jsonb on every write.
  for (const r of (await client.query(`select c.relname as table_name, concat_ws(' ', pg_get_expr(i.indexprs, i.indrelid), pg_get_expr(i.indpred, i.indrelid)) as expr
      from pg_catalog.pg_index i join pg_catalog.pg_class c on c.oid = i.indrelid
      where c.relnamespace = current_schema()::regnamespace and (i.indexprs is not null or i.indpred is not null)`)).rows) {
    const expr = String(r.expr);
    if (!/json/i.test(expr)) continue;
    for (const column of columns.get(String(r.table_name)) ?? []) if (mentions(expr, column.name)) column.jsonBound = true;
  }
  const keys = new Map<string, string[]>();
  for (const r of (await client.query(`select tc.table_name, kcu.column_name from information_schema.table_constraints tc
      join information_schema.key_column_usage kcu on kcu.constraint_schema = tc.constraint_schema and kcu.constraint_name = tc.constraint_name and kcu.table_name = tc.table_name
      where tc.constraint_type = 'PRIMARY KEY' and tc.table_schema = current_schema() order by tc.table_name, kcu.ordinal_position`)).rows) {
    const table = String(r.table_name);
    keys.set(table, [...keys.get(table) ?? [], String(r.column_name)]);
  }
  const fks = (await client.query(`select c.relname as child, p.relname as parent from pg_catalog.pg_constraint k
      join pg_catalog.pg_class c on c.oid = k.conrelid join pg_catalog.pg_class p on p.oid = k.confrelid
      where k.contype = 'f' and k.connamespace = current_schema()::regnamespace`)).rows.map(r => ({ child: String(r.child), parent: String(r.parent) }));
  return { columns, keys, fks };
}

const sourceIdentity = (file: string) => {
  const main = statSync(file), wal = statSync(`${file}-wal`, { throwIfNoEntry: false });
  return { bytes: main.size, mtimeMs: Math.round(main.mtimeMs), walBytes: wal?.size ?? 0 };
};

/** Run the import (or continue one). Throws ImportError on a refused precondition or a failed check. */
export async function importSqlite(options: ImportOptions): Promise<ImportReport> {
  const { home, config } = options;
  const log = options.log ?? (() => {});
  const file = resolve(options.source ?? join(home, "omem.db"));
  if (!existsSync(file)) throw new ImportError(`找不到 SQLite 文件：${file}`);
  if (!config.database.postgres) throw new ImportError("还没有 PostgreSQL 的连接设置：先运行 omem setup database（选 PostgreSQL）");
  if (await serviceAnswering(config)) throw new ImportError(`端口 ${config.port} 上有 omem 服务在运行；先 omem service stop（或停掉 omem serve），搬完再启动`);
  const database = { ...config.database, backend: "postgres" as const };
  const report: ImportReport = { state: "copying", startedAt: new Date().toISOString(), source: { file, bytes: statSync(file).size, version: 0 }, replication: "replica", phases: {},
    tables: [], skipped: { source: [], target: [], sourceColumns: [], targetColumns: [] }, sequences: 0 };
  const phase = async <T>(name: string, fn: () => Promise<T> | T): Promise<T> => {
    const start = performance.now();
    try { return await fn(); } finally { report.phases[name] = (report.phases[name] ?? 0) + Math.round(performance.now() - start); }
  };
  const src = openSqliteFile(file, { readOnly: true });
  const driver = postgresDriver(home, { database });
  let client: PgClient | undefined;
  try {
    report.source.version = Number(sqliteOne<{ user_version: number }>(src, "pragma user_version")!.user_version);
    const wanted = options.sourceVersion ?? SCHEMA_VERSION;
    if (report.source.version !== wanted) throw new ImportError(report.source.version < BASELINE_VERSION
      ? sqliteUpgradeMessage(report.source.version) : report.source.version < wanted
      ? `SQLite 文件的结构版本是 ${report.source.version}，这一版 omem 是 ${wanted}：先用这一版 omem 打开一次 SQLite（比如 SQLite 后端下 omem serve 启动后停掉），让它自己升级，再搬`
      : `SQLite 文件的结构版本是 ${report.source.version}，比这一版 omem（${wanted}）新：先升级 omem`);
    const dataVersion = Number(sqliteOne<{ data_version: number }>(src, "pragma data_version")!.data_version);
    client = await connect(home, database);
    const others = Number((await client.query("select count(*) as n from pg_catalog.pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and backend_type = 'client backend'")).rows[0].n);
    if (others) throw new ImportError(`还有 ${others} 个别的连接在用这个 PostgreSQL 库；停掉连着它的 omem 服务或其他程序再搬`);
    const state = await readSchemaState(driver);
    const required = requiredVersion();
    if (state.kind === "empty") throw new ImportError(`PostgreSQL 库是空的：先运行 ${INIT_COMMAND}`);
    if (state.kind === "foreign") throw new ImportError(`PostgreSQL 库里有 ${state.tables} 张表，但不是 omem 初始化的；换一个库，${INIT_COMMAND} 之后再搬`);
    if (state.kind === "versioned" && state.version !== required) throw new ImportError(`PostgreSQL 库的结构版本是 ${state.version}，这一版 omem 需要 ${required}；先 omem setup database --migrate，或换一个新初始化的库`);

    const shape = await phase("structure", () => targetShape(client!));
    const structure = readStructure(src, shape.columns, shape.keys, shape.fks);
    report.skipped = structure.skipped;
    if (structure.problems.length) throw new ImportError(`两边的表结构对不上，没有开始搬：\n- ${structure.problems.join("\n- ")}`);
    const plans = new Map(structure.plans.map(p => [p.table, p]));

    // Replica: PostgreSQL's triggers (derived rows, foreign keys) stay quiet for this session's writes.
    try { await client.query("set session_replication_role = replica"); }
    catch (error) {
      if ((error as { code?: string }).code !== "42501") throw error;
      report.replication = "triggers-disabled";
    }
    // Each batch's commit carries its own cursor: a crash loses at most the batches not yet committed.
    await client.query("set synchronous_commit = off");

    const identity = sourceIdentity(file);
    if (state.kind === "versioned") {
      await phase("prepare", () => startImport(client!, structure, identity, report.replication));
    } else {
      const meta = (await client.query(`select detail from ${IMPORT_PROGRESS_TABLE} where item = $1`, [META])).rows[0];
      const saved = meta ? JSON.parse(String(meta.detail)) as Meta : undefined;
      if (!saved) throw new ImportError(`${IMPORT_PROGRESS_TABLE} 缺少记录；删掉这个库重新 ${INIT_COMMAND} 再搬`);
      const changed = saved.source.bytes !== identity.bytes || saved.source.mtimeMs !== identity.mtimeMs || saved.source.walBytes !== identity.walBytes;
      if (options.restart) {
        await phase("prepare", () => restartImport(client!, structure, identity, saved));
        log("清掉了上次搬到一半的内容，从头搬");
      } else if (changed) throw new ImportError("SQLite 文件在上次搬到一半之后变过；加 --restart 清掉已搬的内容从头搬");
      else log("接着上次停下的地方搬");
      report.replication = saved.replication;
    }
    if (report.replication === "triggers-disabled") {
      log("这个账号不能设 session_replication_role：改为临时停用各表的触发器（外键仍检查，按外键顺序搬）");
      for (const table of structure.order) await client.query(`alter table ${q(table)} disable trigger user`);
    }

    const progress = new Map<string, TableProgress & { cursor: unknown[] | null }>();
    for (const r of (await client.query(`select item, state, cursor, copied, detail from ${IMPORT_PROGRESS_TABLE} where item <> $1`, [META])).rows) {
      const detail = JSON.parse(String(r.detail)) as { ms?: number; bytes?: number; columns?: Record<string, Counters> };
      progress.set(String(r.item), { table: String(r.item), state: String(r.state) as TableProgress["state"], rows: Number(r.copied), ms: detail.ms ?? 0, bytes: detail.bytes ?? 0, columns: detail.columns ?? {}, cursor: r.cursor === null ? null : JSON.parse(String(r.cursor)) });
    }
    report.tables = structure.order.map(t => progress.get(t)!);
    const session: Session = { client, src, plans: structure.plans, report, log, signal: options.signal };
    await phase("copy", async () => {
      for (const table of structure.order) {
        const p = progress.get(table)!;
        if (p.state === "done") continue;
        await copyTable(session, plans.get(table)!, p, options);
        log(`${table}：${p.rows.toLocaleString()} 行，${(p.ms / 1000).toFixed(1)} 秒`);
      }
    });
    if (Number(sqliteOne<{ data_version: number }>(src, "pragma data_version")!.data_version) !== dataVersion)
      throw new ImportError("搬的过程中有别的程序写了 SQLite 文件；停掉它，加 --restart 重搬");

    report.sequences = await phase("sequences", () => advanceSequences(client!, src, structure.plans));
    await phase("analyze", () => client!.query("analyze"));
    const check = await phase("check", () => verify(session, options.samples ?? 200));
    report.check = check;
    if (!check.ok) {
      report.state = "failed";
      throw new ImportError(`核对没有通过，没有改配置，库保持“没搬完”的状态：\n- ${check.problems.slice(0, 20).join("\n- ")}${check.problems.length > 20 ? `\n- ……共 ${check.problems.length} 处` : ""}`);
    }
    const ranking = await phase("finish", () => finishImport(client!, structure.order, report.replication));
    report.state = "verified";
    writeReport(home, report);
    log("核对通过，结构版本已写回");
    if (options.textIndex !== false) {
      const start = performance.now();
      report.textIndex = { ranking, done: false, ms: 0 };
      try {
        report.textIndex.done = await phase("text", () => rebuildText(home, config, database, driver, options.signal, log));
      } catch (error) {
        report.textIndex.note = error instanceof ImportStopped ? "停下了；服务启动后会在后台接着建" : `没建完：${(error as Error).message}；服务启动后会在后台接着建`;
      }
      report.textIndex.ms = Math.round(performance.now() - start);
    } else report.textIndex = { ranking, done: false, ms: 0, note: "留给服务首次启动时在后台建" };
    report.state = "done";
    return report;
  } catch (error) {
    if (report.state === "copying") report.state = error instanceof ImportStopped ? "stopped" : "failed";
    report.error = (error as Error).message;
    throw error;
  } finally {
    report.finishedAt = new Date().toISOString();
    try { writeReport(home, report); } catch { /* The report is a convenience; the progress table is the record. */ }
    src.close(); await driver.close();
    await client?.end().catch(() => {});
  }
}

function writeReport(home: string, report: ImportReport) {
  const path = join(home, REPORT_FILE);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(report, null, 2));
}

type Meta = { source: ReturnType<typeof sourceIdentity>; version: Record<string, unknown>; replication: ImportReport["replication"]; startedAt: string };

/** Fresh start: refuse anything but an `--init` database, keep the version row aside, empty the seeded tables. */
async function startImport(client: PgClient, structure: Structure, identity: Meta["source"], replication: Meta["replication"]) {
  for (const table of structure.order) {
    const seed = INIT_SEED[table];
    const rows = seed
      ? Number((await client.query(`select count(*) as n from ${q(table)} where ${q(seed.column)} <> all($1::text[])`, [seed.values])).rows[0].n)
      : (await client.query(`select 1 from ${q(table)} limit 1`)).rows.length;
    if (rows) throw new ImportError(`PostgreSQL 库的表 ${table} 里已经有数据；只往刚 ${INIT_COMMAND} 的空库里搬`);
  }
  await client.query("begin");
  try {
    await client.query(`create table ${IMPORT_PROGRESS_TABLE} (item text primary key, state text not null, cursor text, copied bigint not null default 0, detail text not null default '{}', updated_at text not null)`);
    const version = (await client.query(`select * from ${SCHEMA_TABLE} where singleton = 1`)).rows[0];
    const meta: Meta = { source: identity, version, replication, startedAt: new Date().toISOString() };
    await client.query(`insert into ${IMPORT_PROGRESS_TABLE}(item, state, detail, updated_at) values ($1, 'meta', $2, $3)`, [META, JSON.stringify(meta), meta.startedAt]);
    await client.query(`insert into ${IMPORT_PROGRESS_TABLE}(item, state, updated_at) select unnest($1::text[]), 'pending', $2`, [structure.order, meta.startedAt]);
    for (const [table, seed] of Object.entries(INIT_SEED)) if (structure.order.includes(table)) await client.query(`delete from ${q(table)} where ${q(seed.column)} = any($1::text[])`, [seed.values]);
    // Without the version row the service and --migrate refuse the database until the import finishes.
    await client.query(`delete from ${SCHEMA_TABLE}`);
    await client.query("commit");
  } catch (error) { await client.query("rollback").catch(() => {}); throw error; }
}

async function restartImport(client: PgClient, structure: Structure, identity: Meta["source"], saved: Meta) {
  await client.query("begin");
  try {
    await client.query(`truncate ${structure.order.map(q).join(", ")}`);
    await client.query(`delete from ${IMPORT_PROGRESS_TABLE} where item <> $1`, [META]);
    await client.query(`insert into ${IMPORT_PROGRESS_TABLE}(item, state, updated_at) select unnest($1::text[]), 'pending', $2`, [structure.order, new Date().toISOString()]);
    await client.query(`update ${IMPORT_PROGRESS_TABLE} set detail = $1 where item = $2`, [JSON.stringify({ ...saved, source: identity }), META]);
    await client.query("commit");
  } catch (error) { await client.query("rollback").catch(() => {}); throw error; }
}

/**
 * Every identity column's sequence goes past the largest value copied, or past SQLite's AUTOINCREMENT
 * counter for the column that is the table's rowid (SQLite never reuses those ids, even after deletes).
 */
async function advanceSequences(client: PgClient, src: Db, plans: Plan[]): Promise<number> {
  const autoincrement = new Map(sqliteOne<{ n: number }>(src, "select count(*) as n from sqlite_schema where name = 'sqlite_sequence'")!.n
    ? sqliteAll<{ name: string; seq: number }>(src, "select name, seq from sqlite_sequence").map(r => [r.name, Number(r.seq)]) : []);
  let n = 0;
  for (const plan of plans) for (const { column, alias } of plan.identity) {
    const floor = alias ? autoincrement.get(plan.table) ?? 0 : 0;
    await client.query(`select setval(pg_get_serial_sequence($1, $2), greatest(coalesce(max(${q(column)}), 0), $3::bigint) + 1, false) from ${q(plan.table)}`, [q(plan.table), column, floor]);
    n++;
  }
  return n;
}

/** Row counts of every table, and up to `samples` rows per table compared column by column. */
async function verify(s: Session, samples: number): Promise<{ ok: boolean; problems: string[] }> {
  const { client, src, report } = s;
  const problems: string[] = [];
  for (const entry of report.tables) {
    const plan = s.plans.find(p => p.table === entry.table)!;
    entry.sourceRows = Number(sqliteOne<{ n: number }>(src, `select count(*) as n from ${q(plan.table)}`)!.n);
    entry.targetRows = Number((await client.query(`select count(*) as n from ${q(plan.table)}`)).rows[0].n);
    if (entry.sourceRows !== entry.targetRows) problems.push(`${plan.table}：SQLite ${entry.sourceRows} 行，PostgreSQL ${entry.targetRows} 行`);
    const rows = sampleRows(src, plan, samples);
    entry.sampled = rows.length; entry.mismatches = 0;
    if (!rows.length) continue;
    const sent = rows.map(row => plan.columns.map((c, i) => convertValue(row[`c${i}`] as SQLOutputValue, c.target)));
    const keyOf = (values: unknown[]) => JSON.stringify(plan.targetKey.map(i => values[i] === null ? null : Buffer.isBuffer(values[i]) ? (values[i] as Buffer).toString("hex") : String(values[i])));
    const keyColumns = plan.targetKey.map(i => plan.columns[i]);
    const join = keyColumns.map((c, n) => `t.${q(c.target.name)} = k.k${n}`).join(" and ");
    const found = await client.query(`select ${plan.columns.map(c => `t.${q(c.target.name)}`).join(", ")} from ${q(plan.table)} t
      join unnest(${keyColumns.map((c, n) => `$${n + 1}::${q(c.target.udtSchema)}.${q(c.target.udt)}[]`).join(", ")}) as k(${keyColumns.map((_, n) => `k${n}`).join(", ")}) on ${join}`,
      plan.targetKey.map(i => sent.map(values => values[i])));
    const target = new Map(found.rows.map(r => { const values = plan.columns.map(c => r[c.target.name]); return [keyOf(values), values]; }));
    for (const values of sent) {
      const got = target.get(keyOf(values));
      if (!got) { entry.mismatches++; problems.push(`${plan.table}：抽查的一行在 PostgreSQL 里找不到`); continue; }
      const differ = plan.columns.filter((c, i) => !sameValue(values[i], got[i], c.target.udt)).map(c => c.target.name);
      if (differ.length) { entry.mismatches++; problems.push(`${plan.table}：抽查的一行列 ${differ.join("、")} 不一样`); }
    }
  }
  return { ok: !problems.length, problems };
}

/** Rows spread over the table: evenly over the rowid range, or the first and last by primary key. */
function sampleRows(src: Db, plan: Plan, samples: number): SqlRow[] {
  const list = selectList(plan);
  if (plan.sourceKey) {
    const half = Math.ceil(samples / 2);
    const first = sqliteAll(src, `select ${list} from ${q(plan.table)} order by ${keyOrder(plan)} limit ?`, half);
    const last = sqliteAll(src, `select ${list} from ${q(plan.table)} order by ${keyOrder(plan, true)} limit ?`, half);
    const seen = new Set<string>();
    return [...first, ...last].filter(r => { const k = JSON.stringify(plan.targetKey.map(i => String(r[`c${i}`]))); return !seen.has(k) && !!seen.add(k); });
  }
  const range = sqliteOne<{ lo: number | null; hi: number | null }>(src, `select min(rowid) as lo, max(rowid) as hi from ${q(plan.table)}`)!;
  if (range.lo === null || range.hi === null) return [];
  const rows = new Map<number, SqlRow>();
  for (let i = 0; i < samples; i++) {
    const at = Math.round(range.lo + (range.hi - range.lo) * i / Math.max(1, samples - 1));
    const row = sqliteOne(src, `select rowid as k0, ${list} from ${q(plan.table)} where rowid >= ? order by rowid limit 1`, at);
    if (row) rows.set(Number(row.k0), row);
  }
  return [...rows.values()];
}

/**
 * The copy checked out: the version row comes back, the progress table goes, and the full-text index
 * starts over as a fresh build (the copied tables hold no PostgreSQL index rows). Returns its ranking.
 */
async function finishImport(client: PgClient, tables: string[], replication: ImportReport["replication"]): Promise<string | null> {
  const meta = JSON.parse(String((await client.query(`select detail from ${IMPORT_PROGRESS_TABLE} where item = $1`, [META])).rows[0].detail)) as Meta;
  await client.query("begin");
  try {
    if (replication === "triggers-disabled") for (const table of tables) await client.query(`alter table ${q(table)} enable trigger user`);
    const v = meta.version;
    await client.query(`insert into ${SCHEMA_TABLE}(singleton, dialect, version, baseline_version, baseline_sha256, installed_at, updated_at) values (1, $1, $2, $3, $4, $5, $6)`,
      [v.dialect, v.version, v.baseline_version, v.baseline_sha256, v.installed_at, new Date().toISOString()]);
    let ranking: string | null = null;
    if ((await client.query("select to_regclass('text_index_state') is not null as present")).rows[0].present === "t") {
      const row = (await client.query("select coalesce(building, active) as ranking from text_index_state where singleton = 1")).rows[0];
      ranking = row ? (row.ranking as string | null) : null;
      // Queries see no index until the build completes (the service's own rule for a first build).
      if (ranking) await client.query("update text_index_state set active = null, building = $1, kind = 'chunk', cursor = '' where singleton = 1", [ranking]);
    }
    await client.query(`drop table ${IMPORT_PROGRESS_TABLE}`);
    await client.query("commit");
    return ranking;
  } catch (error) { await client.query("rollback").catch(() => {}); throw error; }
}

/** The service's own coordinator builds the index batch by batch; its cursor survives an interruption. */
async function rebuildText(home: string, config: Config, database: Config["database"], driver: ReturnType<typeof postgresDriver>, signal: AbortSignal | undefined, log: (line: string) => void): Promise<boolean> {
  const db = sqlDriverDb(driver);
  const app = new App(home, { ...config, database }, db);
  const index = await PostgresTextSwitch.open(app, db);
  if (!(await index.state())?.building) return true;
  let last = performance.now(), steps = 0;
  for (;;) {
    if (signal?.aborted) throw new ImportStopped();
    if (await index.step(500)) return true;
    steps++;
    if (performance.now() - last > 15000) {
      last = performance.now();
      log(`  全文索引：正在建 ${(await index.state())?.kind ?? ""}（已提交 ${steps} 批，每批最多 500 条）…`);
    }
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}
