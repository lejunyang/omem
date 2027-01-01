import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { SQLOutputValue } from "node:sqlite";
import { openSqliteFile, sqliteAll, sqliteOne, type Db, type SqlRow } from "../sync.ts";
import { BASELINE_VERSION, SCHEMA_VERSION, sqliteUpgradeMessage } from "../../../core/db.ts";
import type { Config } from "../../../core/config.ts";
import { App } from "../../../core/app.ts";
import { modules } from "../../modules/host.ts";
import { MODULE_VERSIONS_TABLE } from "../../modules/migrations.ts";
import { postgresTarget } from "./import-postgres.ts";
import { mysqlTarget } from "./import-mysql.ts";
import { rebuildImportedText } from "../../../context/search/sql/import-text.ts";

/** What `--init` leaves in an otherwise empty database (POSTGRES_SEED in schema.ts; the tests keep them in step). */
export const INIT_SEED: Record<string, { column: string; values: string[] }> = {
  users: { column: "id", values: ["owner"] },
  kv: { column: "key", values: ["item_expiry_since"] },
};
export const REPORT_FILE = "postgres-import-report.json";
export const META = "@meta";
const MAX_SAFE = "9007199254740991";
const INT_TYPES = new Set(["int2", "int4", "int8", "numeric"]);
const FLOAT_TYPES = new Set(["float4", "float8", "numeric"]);
export const q = (name: string) => `"${name.replaceAll('"', '""')}"`;

export class ImportError extends Error {
  constructor(message: string) { super(message); this.name = "ImportError"; }
}
/** The signal stopped the import between two batches; running the command again continues. */
export class ImportStopped extends Error {
  constructor() { super("导入已停下；再运行一次同样的命令会从停下的地方接着搬"); this.name = "ImportStopped"; }
}

export type ImportOptions = {
  backend?: "postgres" | "mysql";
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
  /** After each committed batch: the table and how many of its rows have been copied. */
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
  replication: "replica" | "triggers-disabled" | "triggers-deferred";
  /** Phases of this run, in milliseconds. */
  phases: Record<string, number>;
  tables: Array<TableProgress & { sourceRows?: number; targetRows?: number; sampled?: number; mismatches?: number }>;
  skipped: { source: Array<{ table: string; reason: string; rows?: number }>; target: string[]; sourceColumns: string[]; targetColumns: string[] };
  sequences: number;
  check?: { ok: boolean; problems: string[] };
  textIndex?: { ranking: string | null; done: boolean; ms: number; note?: string };
  error?: string;
};

export type TargetColumn = { name: string; udt: string; udtSchema: string; nullable: boolean; hasDefault: boolean; identity: string; generated: boolean; jsonBound: boolean; maxLength?: number };
type SourceColumn = { name: string; type: string; pk: number; hidden: number };
type Mapped = { source: string; target: TargetColumn; wide: boolean };
export type Plan = {
  table: string;
  /** Keyset: null reads by rowid, otherwise the primary key of a WITHOUT ROWID table. */
  sourceKey: string[] | null;
  columns: Mapped[];
  /** Target columns that identify a sampled row (values come from the same positions in `columns`). */
  targetKey: number[];
  identity: Array<{ column: string; alias: boolean }>;
};

/** 目标库负责写入和取回样本。SQLite 分页、断点校验、抽样、逐列比对和报告由两家共用。 */
export interface ImportTarget {
  name: string;
  db: Db;
  open(): Promise<Meta | undefined>;
  shape(): Promise<{ columns: Map<string, TargetColumn[]>; keys: Map<string, string[]>; fks: { child: string; parent: string }[] }>;
  preflight?(src: Db, plans: Plan[], signal?: AbortSignal): Promise<void>;
  prepare(structure: Structure, source: Meta["source"], saved: Meta | undefined, restart: boolean, log: (text: string) => void): Promise<Meta["replication"]>;
  progress(): Promise<Record<string, unknown>[]>;
  insert(plan: Plan, columns: unknown[][], cursor: string, detail: string, rows: SqlRow[]): Promise<void>;
  done(table: string, detail: string): Promise<void>;
  advance(table: string, column: string, floor: number): Promise<void>;
  analyze(): Promise<void>;
  count(table: string): Promise<number>;
  sample(plan: Plan, sent: unknown[][]): Promise<Record<string, unknown>[]>;
  checkReferences?(): Promise<string[]>;
  finish(tables: string[], replication: Meta["replication"]): Promise<string | null>;
  publish?(): Promise<void>;
  close(): Promise<void>;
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
export type ColumnKind = { udt: string; jsonBound?: boolean; maxLength?: number };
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
  if (typeof column !== "string" && column.maxLength !== undefined) return value instanceof Uint8Array ? Buffer.from(value).toString("utf8") : String(value);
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
  if (udt === "bytea") return got instanceof Uint8Array && Buffer.from(sent as Uint8Array).equals(got);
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

export type Structure = {
  plans: Plan[];
  skipped: ImportReport["skipped"];
  problems: string[];
  order: string[];
};

function readStructure(src: Db, nameOfTarget: string, targetColumns: Map<string, TargetColumn[]>, targetKeys: Map<string, string[]>, fks: Array<{ child: string; parent: string }>): Structure {
  const skipped: ImportReport["skipped"] = { source: [], target: [], sourceColumns: [], targetColumns: [] };
  const problems: string[] = [], plans: Plan[] = [];
  const tables = sqliteAll<{ name: string; type: string; wr: number }>(src, "select name, type, wr from pragma_table_list where schema = 'main' order by name");
  const seen = new Set<string>();
  for (const { name, type, wr } of tables) {
    if (type === "view") continue;
    if (name.startsWith("sqlite_")) { skipped.source.push({ table: name, reason: "SQLite 自己的表" }); continue; }
    if (type === "virtual" || type === "shadow") { skipped.source.push({ table: name, reason: type === "virtual" ? `SQLite 全文索引（虚拟表），${nameOfTarget} 另建全文索引` : "全文索引的影子表" }); continue; }
    // What structure the target has, written when it was made: kept, like its own version row.
    if (name === MODULE_VERSIONS_TABLE) { seen.add(name); skipped.source.push({ table: name, reason: `模块的结构版本，${nameOfTarget} 建库时已经记下` }); continue; }
    const target = targetColumns.get(name);
    if (!target) {
      const rows = Number(sqliteOne<{ n: number }>(src, `select count(*) as n from ${q(name)}`)!.n);
      skipped.source.push({ table: name, reason: `${nameOfTarget} 里没有这张表`, rows });
      if (rows) problems.push(`表 ${name} 有 ${rows} 行，${nameOfTarget} 里没有这张表`);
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
      if (column.hidden === 2 || column.hidden === 3) { skipped.sourceColumns.push(`${name}.${column.name}（生成列，${nameOfTarget} 自己算）`); continue; }
      const match = byName.get(column.name.toLowerCase());
      if (!match) { problems.push(`表 ${name} 的列 ${column.name} 在 ${nameOfTarget} 里没有`); continue; }
      if (match.generated) { skipped.sourceColumns.push(`${name}.${column.name}（${nameOfTarget} 里是生成列）`); used.add(match.name); continue; }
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
    plans.push({ table: name, sourceKey: wr ? keyColumns.map(c => c.name) : null, columns, targetKey, identity });
  }
  for (const name of targetColumns.keys()) if (!seen.has(name)) skipped.target.push(name);
  return { plans, skipped, problems, order: foreignKeyOrder(plans.map(p => p.table), fks) };
}

/** The select list for a plan: integers outside JS's safe range come as text, so nothing is rounded. */
function selectList(plan: Plan, rawText = false) {
  const expr = (c: Mapped) => {
    const col = c.source === "rowid" ? "rowid" : q(c.source);
    if (rawText && c.target.maxLength !== undefined) return `cast(${col} as blob)`;
    return c.wide ? `case when typeof(${col}) = 'integer' and (${col} > ${MAX_SAFE} or ${col} < -${MAX_SAFE}) then cast(${col} as text) else ${col} end` : col;
  };
  return plan.columns.map((c, i) => `${expr(c)} as c${i}`).join(", ");
}
const keyOrder = (plan: Plan, desc = false) => plan.sourceKey ? plan.sourceKey.map(k => `${q(k)}${desc ? " desc" : ""}`).join(", ") : `rowid${desc ? " desc" : ""}`;
export function readBatch(src: Db, plan: Plan, cursor: unknown[] | null, limit: number, rawText = false): SqlRow[] {
  const keys = plan.sourceKey ? plan.sourceKey.map(q).join(", ") : "rowid";
  const where = cursor ? plan.sourceKey ? `where (${keys}) > (${cursor.map(() => "?").join(", ")})` : "where rowid > ?" : "";
  const keySelect = plan.sourceKey ? plan.sourceKey.map((k, i) => `${q(k)} as k${i}`).join(", ") : "rowid as k0";
  return sqliteAll(src, `select ${keySelect}, ${selectList(plan, rawText)} from ${q(plan.table)} ${where} order by ${keyOrder(plan)} limit ?`, ...(cursor ?? []) as never[], limit);
}
export const cursorOf = (plan: Plan, row: SqlRow) => (plan.sourceKey ?? ["rowid"]).map((_, i) => row[`k${i}`]);

type Session = { client: ImportTarget; src: Db; plans: Plan[]; report: ImportReport; log: (line: string) => void; signal?: AbortSignal };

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
    const pending = client.insert(plan, arrays, JSON.stringify(next), detail, rows).then(() => undefined, (error: unknown) => error);
    // Read the next batch while the target writes this one; resize toward the byte budget.
    if (bytes > maxBytes && limit > 50) limit = Math.max(50, Math.floor(limit / 2));
    else if (grow && bytes < maxBytes / 4 && limit < 20000) limit *= 2;
    const nextRows = rows.length < read ? [] : readBatch(src, plan, next, limit);
    read = limit;
    const error = await pending;
    if (error) throw error;
    progress.state = "copying";
    options.onBatch?.(plan.table, progress.rows);
    cursor = next; rows = nextRows;
    if (performance.now() - lastLog > 15000) { lastLog = performance.now(); log(`  ${plan.table}：已搬 ${progress.rows.toLocaleString()} 行…`); }
  }
  progress.ms += performance.now() - started;
  progress.state = "done";
  await client.done(plan.table, JSON.stringify({ ms: Math.round(progress.ms), bytes: progress.bytes, columns: progress.columns }));
}

export const keyText = (plan: Plan, row: SqlRow) => (plan.sourceKey ?? ["rowid"]).map((k, n) => `${k}=${String(row[`k${n}`])}`).join(", ");
/** Does an index expression name this column as an identifier (quoted or not, not inside a string)? */
export function mentions(expr: string, column: string): boolean {
  const name = column.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w"'$.])"?${name}"?(?![\\w"'])`).test(expr);
}

/** The file's modules have the structure this omem gives them: their versions are not copied, so they have to agree. */
function checkSourceModules(src: Db) {
  const versions = new Map(sqliteAll<{ module: string; version: number }>(src, "select module, version from omem_module_versions").map(r => [r.module, Number(r.version)]));
  for (const m of modules()) {
    const current = versions.get(m.id) ?? 0, required = m.migrations?.length ?? 0;
    if (current === required) continue;
    throw new ImportError(`SQLite 文件里模块 ${m.id} 的结构版本是 ${current}，这一版 omem 是 ${required}：${current < required
      ? "先用这一版 omem 打开一次 SQLite，让它自己升级，再搬" : "先升级 omem"}`);
  }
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
  const backend = options.backend ?? (config.database.backend === "mysql" ? "mysql" : "postgres");
  const name = backend === "mysql" ? "MySQL" : "PostgreSQL";
  if (!config.database[backend]) throw new ImportError(`还没有 ${name} 的连接设置：先运行 omem setup database（选 ${name}）`);
  if (await serviceAnswering(config)) throw new ImportError(`端口 ${config.port} 上有 omem 服务在运行；先 omem service stop（或停掉 omem serve），搬完再启动`);
  const database = { ...config.database, backend };
  const report: ImportReport = { state: "copying", startedAt: new Date().toISOString(), source: { file, bytes: statSync(file).size, version: 0 }, replication: "replica", phases: {},
    tables: [], skipped: { source: [], target: [], sourceColumns: [], targetColumns: [] }, sequences: 0 };
  const phase = async <T>(name: string, fn: () => Promise<T> | T): Promise<T> => {
    const start = performance.now();
    try { return await fn(); } finally { report.phases[name] = (report.phases[name] ?? 0) + Math.round(performance.now() - start); }
  };
  const client = backend === "mysql" ? mysqlTarget(home, database) : postgresTarget(home, database);
  const src = openSqliteFile(file, { readOnly: true });
  try {
    report.source.version = Number(sqliteOne<{ user_version: number }>(src, "pragma user_version")!.user_version);
    const wanted = options.sourceVersion ?? SCHEMA_VERSION;
    if (report.source.version !== wanted) throw new ImportError(report.source.version < BASELINE_VERSION
      ? sqliteUpgradeMessage(report.source.version) : report.source.version < wanted
      ? `SQLite 文件的结构版本是 ${report.source.version}，这一版 omem 是 ${wanted}：先用这一版 omem 打开一次 SQLite（比如 SQLite 后端下 omem serve 启动后停掉），让它自己升级，再搬`
      : `SQLite 文件的结构版本是 ${report.source.version}，比这一版 omem（${wanted}）新：先升级 omem`);
    if (options.sourceVersion === undefined) checkSourceModules(src);
    const dataVersion = Number(sqliteOne<{ data_version: number }>(src, "pragma data_version")!.data_version);
    const saved = await client.open();
    const shape = await phase("structure", () => client.shape());
    const structure = readStructure(src, client.name, shape.columns, shape.keys, shape.fks);
    report.skipped = structure.skipped;
    if (structure.problems.length) throw new ImportError(`两边的表结构对不上，没有开始搬：\n- ${structure.problems.join("\n- ")}`);
    const plans = new Map(structure.plans.map(p => [p.table, p]));

    const identity = sourceIdentity(file);
    if (saved && !options.restart && (saved.source.bytes !== identity.bytes || saved.source.mtimeMs !== identity.mtimeMs || saved.source.walBytes !== identity.walBytes))
      throw new ImportError("SQLite 文件在上次搬到一半之后变过；加 --restart 清掉已搬的内容从头搬");
    if (client.preflight && (!saved || options.restart)) await phase("preflight", () => client.preflight!(src, structure.plans, options.signal));
    const prepare = () => client.prepare(structure, identity, saved, !!options.restart, log);
    report.replication = !saved || options.restart ? await phase("prepare", prepare) : await prepare();
    if (saved) log(options.restart ? "清掉了上次搬到一半的内容，从头搬" : "接着上次停下的地方搬");

    const progress = new Map<string, TableProgress & { cursor: unknown[] | null }>();
    for (const r of await client.progress()) {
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

    report.sequences = await phase("sequences", () => advanceSequences(client, src, structure.plans));
    await phase("analyze", () => client.analyze());
    const check = await phase("check", () => verify(session, options.samples ?? 200));
    report.check = check;
    if (!check.ok) {
      report.state = "failed";
      throw new ImportError(`核对没有通过，没有改配置，库保持“没搬完”的状态：\n- ${check.problems.slice(0, 20).join("\n- ")}${check.problems.length > 20 ? `\n- ……共 ${check.problems.length} 处` : ""}`);
    }
    const ranking = await phase("finish", () => client.finish(structure.order, report.replication));
    if (!client.publish) {
      report.state = "verified";
      writeReport(home, report, backend);
      log("核对通过，结构版本已写回");
    }
    if (options.textIndex !== false || client.publish) {
      const start = performance.now();
      report.textIndex = { ranking, done: false, ms: 0 };
      try {
        const app = new App(home, { ...config, database }, client.db);
        report.textIndex.done = await phase("text", () => rebuildImportedText(app, () => {
          if (options.signal?.aborted) throw new ImportStopped();
        }, log));
      } catch (error) {
        if (client.publish) throw error;
        report.textIndex.note = error instanceof ImportStopped ? "停下了；服务启动后会在后台接着建" : `没建完：${(error as Error).message}；服务启动后会在后台接着建`;
      } finally { report.textIndex.ms = Math.round(performance.now() - start); }
    } else report.textIndex = { ranking, done: false, ms: 0, note: "留给服务首次启动时在后台建" };
    if (client.publish) {
      await client.publish();
      log("核对通过，结构版本已写回");
    }
    report.state = "done";
    return report;
  } catch (error) {
    if (report.state === "copying") report.state = error instanceof ImportStopped ? "stopped" : "failed";
    report.error = (error as Error).message;
    throw error;
  } finally {
    report.finishedAt = new Date().toISOString();
    try { writeReport(home, report, backend); } catch { /* The report is a convenience; the progress table is the record. */ }
    src.close(); await client.close();
  }
}

export function reportFile(backend: "postgres" | "mysql") {
  return backend === "mysql" ? "mysql-import-report.json" : REPORT_FILE;
}
function writeReport(home: string, report: ImportReport, backend: "postgres" | "mysql") {
  const path = join(home, reportFile(backend));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(report, null, 2));
}

export type Meta = { source: ReturnType<typeof sourceIdentity>; version: Record<string, unknown>; replication: ImportReport["replication"]; startedAt: string };

/**
 * Every identity column's sequence goes past the largest value copied, or past SQLite's AUTOINCREMENT
 * counter for the column that is the table's rowid (SQLite never reuses those ids, even after deletes).
 */
async function advanceSequences(client: ImportTarget, src: Db, plans: Plan[]): Promise<number> {
  const autoincrement = new Map(sqliteOne<{ n: number }>(src, "select count(*) as n from sqlite_schema where name = 'sqlite_sequence'")!.n
    ? sqliteAll<{ name: string; seq: number }>(src, "select name, seq from sqlite_sequence").map(r => [r.name, Number(r.seq)]) : []);
  let n = 0;
  for (const plan of plans) for (const { column, alias } of plan.identity) {
    const floor = alias ? autoincrement.get(plan.table) ?? 0 : 0;
    await client.advance(plan.table, column, floor);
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
    entry.targetRows = await client.count(plan.table);
    if (entry.sourceRows !== entry.targetRows) problems.push(`${plan.table}：SQLite ${entry.sourceRows} 行，${client.name} ${entry.targetRows} 行`);
    const rows = sampleRows(src, plan, samples);
    entry.sampled = rows.length; entry.mismatches = 0;
    if (!rows.length) continue;
    const sent = rows.map(row => plan.columns.map((c, i) => convertValue(row[`c${i}`] as SQLOutputValue, c.target)));
    const keyOf = (values: unknown[]) => JSON.stringify(plan.targetKey.map(i => values[i] === null ? null : Buffer.isBuffer(values[i]) ? (values[i] as Buffer).toString("hex") : String(values[i])));
    const found = await client.sample(plan, sent);
    const target = new Map(found.map(r => { const values = plan.columns.map(c => r[c.target.name]); return [keyOf(values), values]; }));
    for (const values of sent) {
      const got = target.get(keyOf(values));
      if (!got) { entry.mismatches++; problems.push(`${plan.table}：抽查的一行在 ${client.name} 里找不到`); continue; }
      const differ = plan.columns.filter((c, i) => !sameValue(values[i], got[i], c.target.udt)).map(c => c.target.name);
      if (differ.length) { entry.mismatches++; problems.push(`${plan.table}：抽查的一行列 ${differ.join("、")} 不一样`); }
    }
  }
  if (client.checkReferences) problems.push(...await client.checkReferences());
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
