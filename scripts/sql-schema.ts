import { seqMap } from "../src/core/seq.ts";
import { openDb, sqliteAll, sqliteOne, type Db } from "../src/core/db.ts";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TableShape } from "../src/kernel/db/sql-dialect/index.ts";
import { tokenize, isCode, word } from "../src/kernel/db/sql-dialect/lexer.ts";
import { modules } from "../src/kernel/modules/host.ts";
import { MODULE_VERSIONS_TABLE } from "../src/kernel/modules/migrations.ts";
export const quoteName = (name: string) => `"${name.replaceAll('"', '""')}"`;
interface Column { name: string; type: string; notnull: number; dflt_value: string | null; pk: number }
interface Index { name: string; unique: number; origin: string; partial: number; columns: Array<{ seqno: number; cid: number; name: string | null }>; sql: string | null }
interface ForeignKey { id: number; seq: number; table: string; from: string; to: string | null; on_update: string; on_delete: string; match: string }
export interface CheckTable extends TableShape { sqliteSql: string; columnInfo: Column[]; indexes: Index[]; foreignKeys: ForeignKey[]; checks: string[]; virtual: boolean }
export interface SchemaObject { name: string; kind: "table" | "index" | "foreign-key" | "view"; sql: string; unsupported: string[] }
export interface DeferredObject { name: string; table: string; sql: string }
export interface CheckSchema { tables: CheckTable[]; views?: TableShape[]; objects: SchemaObject[]; jsonColumns: Array<{ table: string; column: string }>; notes: string[]; triggers: string[]; deferred: DeferredObject[]; version: number }
function checks(sql: string): string[] {
  const tokens = tokenize(sql).tokens.filter(isCode), result: string[] = [];
  for (let i = 0; i < tokens.length; i++) if (word(tokens[i]) === "check" && tokens[i + 1]?.text === "(") {
    let depth = 1, end = i + 2;
    for (; end < tokens.length; end++) { if (tokens[end].text === "(") depth++; else if (tokens[end].text === ")" && --depth === 0) break; }
    result.push(sql.slice(tokens[i + 1].end, tokens[end].start)); i = end;
  }
  return result;
}
/** Introspection of a fully migrated fresh SQLite file; no migration text parser. */
export async function inspectSchema(db: Db) {
  const catalogue = await sqliteAll<{ rowid: number; type: string; name: string; tbl_name: string; sql: string | null }>(db, "select rowid,type,name,tbl_name,sql from sqlite_schema order by type,name");
  const kinds = await sqliteAll<{ name: string; type: string }>(db, "pragma table_list");
  const tables: CheckTable[] = [], notes: string[] = [], jsonColumns: CheckSchema["jsonColumns"] = [];
  for (const row of catalogue.filter(r => r.type === "table" && r.name !== MODULE_VERSIONS_TABLE && !r.name.startsWith("sqlite_") && kinds.find(k => k.name === r.name)?.type !== "shadow")) {
    const columnInfo = await sqliteAll<Column>(db, `pragma table_info(${quoteName(row.name)})`);
    const indexes = await seqMap(await sqliteAll<Omit<Index, "columns" | "sql">>(db, `pragma index_list(${quoteName(row.name)})`), async index => ({ ...index,
      columns: await sqliteAll<Index["columns"][number]>(db, `pragma index_info(${quoteName(index.name)})`), sql: catalogue.find(r => r.name === index.name)?.sql ?? null,
    }));
    const primaryKey = columnInfo.filter(c => c.pk).sort((a, b) => a.pk - b.pk).map(c => c.name);
    const virtual = kinds.find(k => k.name === row.name)?.type === "virtual";
    const noRowid = tokenize(row.sql ?? "").tokens.filter(isCode).some((t, n, ts) => word(t) === "without" && word(ts[n + 1]) === "rowid");
    const alias = primaryKey.length === 1 && columnInfo.find(c => c.name === primaryKey[0])?.type.toUpperCase() === "INTEGER" && !noRowid && !indexes.some(i => i.origin === "pk") ? primaryKey[0] : "rowid";
    const uniqueKeys = indexes.filter(i => i.unique && !i.partial && i.columns.every(c => c.name !== null)).map(i => i.columns.map(c => c.name!));
    tables.push({ name: row.name, columns: columnInfo.map(c => c.name), columnTypes: Object.fromEntries(columnInfo.map(c => [c.name, pgType(c.type)])), primaryKey, uniqueKeys, rowid: noRowid ? undefined : alias,
      sqliteSql: row.sql ?? "", columnInfo, indexes, foreignKeys: await sqliteAll<ForeignKey>(db, `pragma foreign_key_list(${quoteName(row.name)})`), checks: checks(row.sql ?? ""), virtual });
    for (const c of columnInfo) if (isJsonColumn(row.name, c)) { jsonColumns.push({ table: row.name, column: c.name }); tables.at(-1)!.columnTypes![c.name] = "jsonb"; }
    const jsonText = columnInfo.filter(c => JSON_TEXT_COLUMNS[row.name]?.[c.name]).map(c => c.name);
    if (jsonText.length) tables.at(-1)!.jsonText = jsonText;
  }
  // REPLACE's translation depends on the table's triggers and on foreign keys pointing at it.
  for (const row of catalogue.filter(r => r.type === "trigger")) {
    const table = tables.find(t => t.name === row.tbl_name), event = tokenize(row.sql ?? "").tokens.filter(isCode).map(t => word(t)).find(w => ["insert", "update", "delete"].includes(w));
    if (table && event && !table.triggers?.includes(event)) (table.triggers ??= []).push(event);
  }
  for (const child of tables) for (const fk of child.foreignKeys) {
    const parent = tables.find(t => t.name === fk.table);
    if (parent && !parent.referencedBy?.some(r => r.table === child.name && r.onDelete === fk.on_delete.toLowerCase())) (parent.referencedBy ??= []).push({ table: child.name, onDelete: fk.on_delete.toLowerCase() });
  }
  for (const table of tables) table.triggers?.sort();
  const schema: CheckSchema = { tables, objects: [], jsonColumns, notes, triggers: catalogue.filter(r => r.type === "trigger").map(r => r.name),
    deferred: catalogue.filter(r => r.type === "trigger" || tables.some(t => t.virtual && t.name === r.name)).map(r => ({ name: r.name, table: r.tbl_name, sql: r.sql! })),
    version: (await sqliteOne<{ user_version: number }>(db, "pragma user_version"))!.user_version };
  schema.views = await seqMap(catalogue.filter(r => r.type === "view"), async r => ({ name: r.name, columns: (await sqliteAll<Column>(db, `pragma table_info(${quoteName(r.name)})`)).map(c => c.name), primaryKey: [], uniqueKeys: [] }));
  const views = catalogue.filter(r => r.type === "view");
  const triggerOrder = catalogue.filter(r => r.type === "trigger").sort((a, b) => b.rowid - a.rowid).map(r => r.name);
  return { schema, views, triggerOrder };
}
/**
 * JSON columns are jsonb on PostgreSQL. A TEXT column with a '{}' / '[]' default is one, as are the columns
 * below that have no such default but only ever hold JSON (checked against the writing code and a real
 * database: no value that is not JSON). Two JSON columns stay text (JSON_TEXT_COLUMNS): agent and tool output,
 * which had the escapes jsonb refuses; writes into any JSON column take those out (driver `jsonbSafe`).
 */
export const JSON_COLUMNS_WITHOUT_DEFAULT: Readonly<Record<string, readonly string[]>> = {
  archive_rules: ["body"], asks: ["args", "context", "ui", "value"], attention_rules: ["body"], code_checkpoints: ["heads"],
  code_refs: ["bindings"], code_tasks: ["options"], design_revisions: ["body"], digest_jobs: ["body"],
  item_changes: ["refs", "sources", "added"], item_flow_reviews: ["review"], item_flow_rounds: ["stages"], item_flows: ["definition", "changes"],
  item_repairs: ["snapshot"], item_update_proposals: ["source_refs"], items: ["watch", "now"], metrics: ["view"],
  plugin_records: ["data"], profile_proposals: ["body"], review_findings: ["revised", "external"], reviews: ["change_points"],
  rules: ["trigger", "conditions", "actions", "temporary", "origin"], runs: ["ai", "scope", "trigger"], study_findings: ["trials"],
  ui_views: ["components"], wiki_spaces: ["sample", "proposal"],
};
/** JSON in text on purpose, with the reason. */
export const JSON_TEXT_COLUMNS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  runs: { output: "回答和工具输出原样写进来，备份库里有 jsonb 拒收的 \\u0000；写入时已按 jsonbSafe 处理，列留 text，升级时不重写这张大表" },
  run_events: { data: "工具输出原样写进来，备份库里有 jsonb 拒收的 \\u0000 和落单的代理项；写入时已按 jsonbSafe 处理，列留 text，升级时不重写这张最大的表" },
};
export function isJsonColumn(table: string, c: { name: string; type: string; dflt_value: string | null }): boolean {
  if (!c.type.toLowerCase().includes("text") || JSON_TEXT_COLUMNS[table]?.[c.name]) return false;
  return ["'{}'", "'[]'"].includes(c.dflt_value ?? "") || !!JSON_COLUMNS_WITHOUT_DEFAULT[table]?.includes(c.name);
}
export function pgType(type: string): string {
  const upper = type.toUpperCase();
  if (upper.includes("INT")) return "bigint";
  if (/CHAR|CLOB|TEXT/.test(upper)) return "text";
  if (upper.includes("BLOB") || !upper) return "bytea";
  if (/REAL|FLOA|DOUB/.test(upper)) return "double precision";
  return "numeric";
}

export async function freshSchema<T>(inspect: (db: Db) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "omem-schema-"));
  try {
    const db = openDb(join(dir, "fresh.sqlite"));
    try { return await inspect(db); } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export const moduleVersions = () => `-- 模块结构版本 ${modules().map(m => `${m.id}=${m.migrations?.length ?? 0}`).join(",")}\n`;

export function columnCatalogue(schema: CheckSchema, extra?: Map<string, object>) {
  // One relation per line: adding a column changes one line, and the file stays a third of the indented size.
  return "[\n" + [...schema.tables, ...(schema.views ?? [])].map(({ name, columns, primaryKey, uniqueKeys, rowid, columnTypes, columnInfo, checks, indexes, triggers, referencedBy, jsonText }) => JSON.stringify({ name, columns, primaryKey, uniqueKeys, rowid, columnTypes, ...(jsonText ? { jsonText } : {}),
    ...(columnInfo ? { columnInfo: columnInfo.map(({name,notnull}) => ({name,notnull})), checks } : {}),
    ...(indexes ? { indexes: indexes.map(({ unique, partial, columns, sql }) => ({ unique, partial, columns, ...(unique ? {sql} : {}) })) } : {}),
    ...(triggers?.length ? { triggers } : {}), ...(referencedBy?.length ? { referencedBy } : {}), ...extra?.get(name) })).join(",\n") + "\n]\n";
}

export function baselineFiles(dir: string, files: Record<string,string>, check: boolean) {
  if (!check) mkdirSync(dir, { recursive: true });
  const stale: string[] = [];
  for (const [name, content] of Object.entries(files)) {
    const path = join(dir, name);
    if (!check) writeFileSync(path, content);
    else if (!readFileSync(path).equals(Buffer.from(content))) stale.push(name);
  }
  return stale;
}

export function foreignKeys(tables: CheckTable[]) {
  const objects: { table: string; name: string; clause: string }[] = [];
  for (const table of tables.filter(t => !t.virtual)) {
    for (const id of new Set(table.foreignKeys.map(f => f.id))) {
      const group = table.foreignKeys.filter(f => f.id === id).sort((a, b) => a.seq - b.seq), first = group[0];
      const target = tables.find(t => t.name === first.table);
      const to = group.map((f, n) => f.to ?? target?.primaryKey[n]);
      const clause = `foreign key (${group.map(f => quoteName(f.from)).join(",")}) references ${quoteName(first.table)}${to.every(Boolean) ? ` (${to.map(c => quoteName(c!)).join(",")})` : ""} on update ${first.on_update} on delete ${first.on_delete}`;
      objects.push({ table: table.name, name: `${table.name}.fk${id}`, clause });
    }
  }
  return objects;
}
