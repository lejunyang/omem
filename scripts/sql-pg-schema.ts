import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { seqMap } from "../src/core/seq.ts";
import { openDb, sqliteAll, sqliteOne, type Db } from "../src/core/db.ts";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { collectInventory } from "./sql-inventory.ts";
import { translate, type TableShape } from "../src/kernel/db/sql-dialect/index.ts";
import { tokenize, isCode, word, identifier } from "../src/kernel/db/sql-dialect/lexer.ts";
import { generateTriggers } from './sql-pg-triggers.ts';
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
export async function inspectSchema(db: Db): Promise<CheckSchema> {
  const catalogue = await sqliteAll<{ type: string; name: string; tbl_name: string; sql: string | null }>(db, "select type,name,tbl_name,sql from sqlite_schema order by type,name");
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
  schema.objects = schemaObjects(schema);
  schema.views = await seqMap(catalogue.filter(r => r.type === "view"), async r => ({ name: r.name, columns: (await sqliteAll<Column>(db, `pragma table_info(${quoteName(r.name)})`)).map(c => c.name), primaryKey: [], uniqueKeys: [] }));
  for (const row of catalogue.filter(r => r.type === "view")) {
    const result = translate(row.sql!, "postgres", { tables: [...tables, ...schema.views] });
    schema.objects.push({ name: row.name, kind: "view", sql: result.sql, unsupported: result.unsupported.map(e => e.code) });
  }
  notes.push(`INTEGER→bigint，REAL/FLOAT/DOUBLE→double precision，BLOB→bytea，NUMERIC→numeric，TEXT→text；${jsonColumns.length} 个 JSON 列→jsonb（见 isJsonColumn）。`);
  notes.push("随机标识默认值使用去横线的 gen_random_uuid：保留 32 位十六进制格式，接受 122 位随机熵；用途是唯一同步标识，不是密钥。");
  notes.push("主键、NOT NULL、默认值、CHECK 和外键来自最终结构；SQLite 文本主键允许 NULL 与 PostgreSQL 的差别需迁移前审计。");
  notes.push("普通表隐含 rowid→同名 bigint identity 加唯一索引；INTEGER PRIMARY KEY 的 rowid 读别名由翻译层改写，WITHOUT ROWID 不补列。导入保留原 rowid 并校准 identity 序列。");
  notes.push("索引使用最终 sqlite_schema 定义，表达式/条件索引和视图走翻译；安装失败逐项保留，绝不补占位视图掩盖缺失。");
  notes.push("FTS5 虚拟表和影子表不建；80 个 AFTER 行级触发器由 triggers.sql 安装，完整来源与状态列入 deferred.json。检查不创建占位 FTS 表。");
  return schema;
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
/** `jsonb = false` renders the JSON columns as text: the static check's comparison (`sql-pg-check.ts --jsonb`). */
export function schemaObjects(schema: CheckSchema, jsonb = true): SchemaObject[] {
  const objects: SchemaObject[] = [], { tables } = schema;
  for (const table of tables.filter(t => !t.virtual)) {
    const unsupported: string[] = [];
    const defs = table.columnInfo.map(c => {
      const json = schema.jsonColumns.some(j => j.table === table.name && j.column === c.name);
      const type = json ? (jsonb ? "jsonb" : "text") : table.virtual ? "text" : pgType(c.type);
      const identity = table.rowid === c.name && table.primaryKey.length === 1 && type === "bigint";
      let def = `${quoteName(c.name)} ${type}${identity ? " generated by default as identity" : ""}${c.notnull ? " not null" : ""}`;
      if (c.dflt_value !== null && !identity) {
        const signature = tokenize(c.dflt_value).tokens.filter(isCode).map(t => t.text.toLowerCase()).join("");
        const value = signature === "lower(hex(randomblob(16)))" ? "replace(gen_random_uuid()::text,'-','')" : c.dflt_value;
        const result = translate(value, "postgres", { tables }); unsupported.push(...result.unsupported.map(e => e.code));
        def += ` default ${result.sql}`;
      }
      return def;
    });
    if (table.rowid === "rowid" && !table.columns.includes("rowid")) defs.push('"rowid" bigint generated by default as identity unique');
    if (!table.virtual) {
      if (table.primaryKey.length) defs.push(`primary key (${table.primaryKey.map(quoteName).join(",")})`);
      for (const check of table.checks) { const result = translate(check, "postgres", { tables }); unsupported.push(...result.unsupported.map(e => e.code)); defs.push(`check (${result.sql})`); }
      // Inline UNIQUE constraints are emitted separately from named/expression indexes.
      for (const index of table.indexes.filter(i => i.origin === "u")) defs.push(`unique (${index.columns.map(c => quoteName(c.name!)).join(",")})`);
    }
    objects.push({ name: table.name, kind: "table", sql: `create table ${quoteName(table.name)} (${defs.join(",")})`, unsupported });
  }
  for (const table of tables.filter(t => !t.virtual)) {
    for (const index of table.indexes.filter(i => i.sql)) {
      const result = translate(index.sql!, "postgres", { tables }); objects.push({ name: index.name, kind: "index", sql: result.sql, unsupported: result.unsupported.map(e => e.code) });
    }
  }
  for (const table of tables.filter(t => !t.virtual)) {
    for (const id of new Set(table.foreignKeys.map(f => f.id))) {
      const group = table.foreignKeys.filter(f => f.id === id).sort((a, b) => a.seq - b.seq), first = group[0];
      const target = tables.find(t => t.name === first.table);
      const to = group.map((f, n) => f.to ?? target?.primaryKey[n]);
      const sql = `alter table ${quoteName(table.name)} add foreign key (${group.map(f => quoteName(f.from)).join(",")}) references ${quoteName(first.table)}${to.every(Boolean) ? ` (${to.map(c => quoteName(c!)).join(",")})` : ""} on update ${first.on_update} on delete ${first.on_delete}`;
      objects.push({ name: `${table.name}.fk${id}`, kind: "foreign-key", sql, unsupported: [] });
    }
  }
  return objects;
}
function rowidReferences(sql: string, tables: CheckTable[]): { names: Set<string>; unresolved: boolean } {
  const code = tokenize(sql).tokens.filter(isCode), levels: number[] = []; let depth = 0;
  for (const t of code) { if (t.text === ")") depth--; levels.push(depth); if (t.text === "(") depth++; }
  const names = new Set<string>(); let unresolved = false;
  for (let n = 0; n < code.length; n++) if (word(code[n]) === "rowid" && word(code[n - 1]) !== "as") {
    let start = n;
    while (start > 0 && !(word(code[start]) === "select" && levels[start] <= levels[n]) && code[start - 1].text !== ";") start--;
    const level = levels[start]; let end = start + 1;
    while (end < code.length && levels[end] >= level && code[end].text !== ";" && !(word(code[end]) === "union" && levels[end] === level)) end++;
    const refs = new Map<string, string>();
    for (let i = start; i < end; i++) if (levels[i] === level && ["from", "join", "into", "update"].includes(word(code[i - 1]))) {
      const table = tables.find(t => t.name.toLowerCase() === identifier(code[i]).toLowerCase());
      if (!table) continue;
      refs.set(table.name.toLowerCase(), table.name);
      const alias = word(code[i + 1]) === "as" ? code[i + 2] : code[i + 1];
      if (alias?.kind === "identifier" || alias?.kind === "quoted") refs.set(identifier(alias).toLowerCase(), table.name);
    }
    const unique = [...new Set(refs.values())];
    const table = code[n - 1]?.text === "." ? refs.get(identifier(code[n - 2]).toLowerCase()) : unique.length === 1 ? unique[0] : undefined;
    if (table) names.add(table); else unresolved = true;
  }
  return { names, unresolved };
}

/** Deliverable baseline, generated solely from the final catalogue of a fresh migrated file. */
export async function generateBaseline(root: string): Promise<Record<string, string>> {
  const dir = mkdtempSync(join(tmpdir(), "omem-pg-schema-"));
  let schema: CheckSchema;
  try {
    const db = openDb(join(dir, "fresh.sqlite"));
    try { schema = await inspectSchema(db); } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const unsupported = schema.objects.filter(o => o.unsupported.length);
  if (unsupported.length) throw new Error(`基线仍有未翻译对象：${JSON.stringify(unsupported)}`);
  const header = `-- 由 node scripts/sql-pg-schema.ts 生成；不要手改。\n-- SQLite 最终结构版本 ${schema.version}；PostgreSQL 16+。先安装 compat.sql。\n`;
  const baseline = header + "begin;\n" + schema.objects.map(o => `\n-- ${o.kind}: ${o.name}\n${o.sql};\n`).join("") + "\ncommit;\n"
    + `-- 模块结构版本 ${modules().map(m => `${m.id}=${m.migrations?.length ?? 0}`).join(",")}\n`;
  const inventory = collectInventory(root);
  const uses = inventory.statements.filter(e => e.origin !== "migration" && e.kind !== "ddl" && e.sqlite.includes("rowid"));
  const mapped = uses.map(entry => ({ entry, ...rowidReferences(entry.sql, schema.tables) }));
  const rowids = schema.tables.filter(t => !t.virtual && t.rowid).map(t => ({ table: t.name, column: t.rowid,
    references: mapped.filter(e => e.names.has(t.name)).map(({ entry: e }) => ({ file: e.file, line: e.line, static: e.static })) }));
  const deferred = JSON.stringify({ sqliteVersion: schema.version, objects: schema.deferred.map(o => ({ ...o, ...deferredPurpose(o.name, o.table), status: schema.triggers.includes(o.name) ? 'implemented' : 'deferred', ...(schema.triggers.includes(o.name) ? { postgres: 'triggers.sql' } : {}) })), rowids,
    unresolvedRowidReferences: mapped.filter(e => e.unresolved).map(({ entry: e }) => ({ file: e.file, line: e.line, sql: e.sql })) }, null, 2) + "\n";
  // One relation per line: adding a column changes one line, and the file stays a third of the indented size.
  const columns = "[\n" + [...schema.tables, ...(schema.views ?? [])].map(({ name, columns, primaryKey, uniqueKeys, rowid, columnTypes, columnInfo, checks, indexes, triggers, referencedBy, jsonText }) => JSON.stringify({ name, columns, primaryKey, uniqueKeys, rowid, columnTypes, ...(jsonText ? { jsonText } : {}),
    ...(columnInfo ? { columnInfo: columnInfo.map(({name,notnull}) => ({name,notnull})), checks } : {}),
    ...(indexes ? { indexes: indexes.map(({ unique, partial, columns, sql }) => ({ unique, partial, columns, ...(unique ? {sql} : {}) })) } : {}),
    ...(triggers?.length ? { triggers } : {}), ...(referencedBy?.length ? { referencedBy } : {}) })).join(",\n") + "\n]\n";
  return { "baseline.sql": baseline, "triggers.sql": generateTriggers(root, schema), "compat.sql": "-- 由 node scripts/sql-pg-schema.ts 从翻译层兼容函数生成；不要手改。\n" + readFileSync(join(root, "src/kernel/db/sql-dialect/compat.sql"), "utf8"), "deferred.json": deferred, "columns.json": columns };
}
function deferredPurpose(name: string, table: string): { module: string; purpose: string } {
  if (name.includes("_sync_")) return { module: "core/pull-data（设备同步）", purpose: name.endsWith("_insert") ? "插入时补 sync_key 和 sync_updated_at" : "调用者未改同步键和同步时间时，更新 sync_updated_at（不保证严格递增）" };
  if (name.startsWith("file_refs_")) return { module: "core/file-refs（附件引用）", purpose: name.endsWith("_delete") ? "删除原记录时清除 stored_file_refs" : "按附件视图重建原记录的 stored_file_refs" };
  if (name.startsWith("asks_")) return { module: "search/ask-vectors（问题向量）", purpose: name.endsWith("_delete") ? "删除目标的问题向量" : "同步目标的问题列表与空间，保留仍有效的向量" };
  if (name.startsWith("change_")) return { module: "core/federation（跨服务同步）", purpose: name.endsWith("_delete") ? "追加删除变更到 change_log" : table === "sources" ? "按墓碑状态追加更新/删除；跨空间更新时同时记旧空间删除" : "追加更新到 change_log" };
  if (name.startsWith("vector_log_")) return { module: "search/embedding-index（向量更新）", purpose: name.endsWith("_update") ? "追加向量变化；跨空间通知两边，纯量化格式转换跳过" : "插入/删除非空向量时追加 vector_log 增量" };
  const purposes: Record<string, [string, string]> = {
    chunks_fts: ["search/search", "材料片段标题与正文全文检索；id 对应 chunks.id"],
    memories_fts: ["memory/store", "记忆主题与内容全文检索；rowid 经 memory_rowids 映射"],
    pages_fts: ["wiki/store", "Wiki 标题与正文全文检索；rowid 经 page_rowids 映射"],
    reqs_fts: ["items/requirements", "需求标题与正文全文检索；rowid 经 req_rowids 映射"],
    code_task_reassigned: ["agents/code-works", "编码任务换人时保存旧运行到 code_task_run_history"],
    credential_grant_end: ["agents/credentials", "整棵运行树结束后删除 credential_run_grants"],
    mock_revisions_trim: ["mocks/store", "每套 Mock 只保留最近 50 版"],
    mock_sites_insert: ["mocks/store", "激活的 Mock 集展开 sites 到 mock_set_sites"],
    mock_sites_update: ["mocks/store", "sites 或状态变化时重建有效站点映射"],
    pages_created_at: ["wiki/store", "未提供 created_at 时以 updated_at 补齐"],
    search_log_seen: ["search/search-log", "检索结果首次出现时补 search_seen"],
    situation_human_insert: ["situations/instances", "真人发言按 quietDays 延长活跃态势的 quiet_until"],
    situation_item_change: ["situations/schema", "事项新变化转成活跃态势反馈"],
    situation_item_change_added: ["situations/schema", "变化追加来源时用最新来源生成反馈"],
    situation_item_event: ["situations/schema", "非空事项事件转成活跃态势反馈"],
    sources_attention_timestamp: ["sources/attention", "关注度或操作者变化时递增时间，清除旧理由与运行"],
  };
  const info = purposes[name];
  if (!info) throw new Error(`需说明新延后对象的模块与职责：${name} (${table})`);
  return { module: info[0], purpose: info[1] };
}
export async function writeBaseline(root: string): Promise<void> {
  const files = await generateBaseline(root), dir = join(root, "schema/postgres"); mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  // The setup program ships a small list of required objects, independent of the schema files.
  const tables = [...files["baseline.sql"].matchAll(/^create table "([^"]+)"/gm)].map(m => m[1]);
  const functions = [...new Set([...files["compat.sql"].matchAll(/^create function omem_compat\.([a-z_]+)/gm)].map(m => m[1]))];
  const driver = join(root, "drivers/postgres");
  mkdirSync(driver, { recursive: true });
  writeFileSync(join(driver, "baseline-check.json"), JSON.stringify({ tables, functions }, null, 2) + "\n");
}
/** The same in a process of its own: reading the whole repository takes long enough, on a busy machine over a minute, to leave a test runner unanswered. */
export async function generateBaselineApart(root: string): Promise<Record<string, string>> {
  const { stdout } = await promisify(execFile)(process.execPath, ["--no-warnings", fileURLToPath(import.meta.url), "--print"], { cwd: root, maxBuffer: 1 << 28 });
  return JSON.parse(stdout);
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv[2] === "--print") process.stdout.write(JSON.stringify(await generateBaseline(resolve(dirname(fileURLToPath(import.meta.url)), ".."))));
  else { await writeBaseline(resolve(dirname(fileURLToPath(import.meta.url)), "..")); console.log("已生成 schema/postgres/ 和 drivers/postgres/baseline-check.json"); }
}
