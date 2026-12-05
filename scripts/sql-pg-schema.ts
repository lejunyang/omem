import { sqliteAll, type Db } from "../src/core/db.ts";
import { translate, type TableShape } from "../src/core/sql-dialect/index.ts";
import { tokenize, isCode, word } from "../src/core/sql-dialect/lexer.ts";
export const quoteName = (name: string) => `"${name.replaceAll('"', '""')}"`;
interface Column { name: string; type: string; notnull: number; dflt_value: string | null; pk: number }
interface Index { name: string; unique: number; origin: string; partial: number; columns: Array<{ seqno: number; cid: number; name: string | null }>; sql: string | null }
interface ForeignKey { id: number; seq: number; table: string; from: string; to: string | null; on_update: string; on_delete: string; match: string }
export interface CheckTable extends TableShape { sqliteSql: string; columnInfo: Column[]; indexes: Index[]; foreignKeys: ForeignKey[]; checks: string[]; virtual: boolean }
export interface SchemaObject { name: string; kind: "table" | "index" | "foreign-key" | "view"; sql: string; unsupported: string[] }
export interface CheckSchema { tables: CheckTable[]; objects: SchemaObject[]; jsonColumns: Array<{ table: string; column: string }>; notes: string[]; triggers: string[] }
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
export function inspectSchema(db: Db): CheckSchema {
  const catalogue = sqliteAll<{ type: string; name: string; tbl_name: string; sql: string | null }>(db, "select type,name,tbl_name,sql from sqlite_schema order by type,name");
  const kinds = sqliteAll<{ name: string; type: string }>(db, "pragma table_list");
  const tables: CheckTable[] = [], notes: string[] = [], jsonColumns: CheckSchema["jsonColumns"] = [];
  for (const row of catalogue.filter(r => r.type === "table" && !r.name.startsWith("sqlite_") && kinds.find(k => k.name === r.name)?.type !== "shadow")) {
    const columnInfo = sqliteAll<Column>(db, `pragma table_info(${quoteName(row.name)})`);
    const indexes = sqliteAll<Omit<Index, "columns" | "sql">>(db, `pragma index_list(${quoteName(row.name)})`).map(index => ({ ...index,
      columns: sqliteAll<Index["columns"][number]>(db, `pragma index_info(${quoteName(index.name)})`), sql: catalogue.find(r => r.name === index.name)?.sql ?? null,
    }));
    const primaryKey = columnInfo.filter(c => c.pk).sort((a, b) => a.pk - b.pk).map(c => c.name);
    const virtual = kinds.find(k => k.name === row.name)?.type === "virtual";
    const noRowid = tokenize(row.sql ?? "").tokens.filter(isCode).some((t, n, ts) => word(t) === "without" && word(ts[n + 1]) === "rowid");
    const alias = primaryKey.length === 1 && columnInfo.find(c => c.name === primaryKey[0])?.type.toUpperCase() === "INTEGER" && !noRowid && !indexes.some(i => i.origin === "pk") ? primaryKey[0] : "rowid";
    const uniqueKeys = indexes.filter(i => i.unique && !i.partial && i.columns.every(c => c.name !== null)).map(i => i.columns.map(c => c.name!));
    tables.push({ name: row.name, columns: columnInfo.map(c => c.name), primaryKey, uniqueKeys, rowid: noRowid ? undefined : alias,
      sqliteSql: row.sql ?? "", columnInfo, indexes, foreignKeys: sqliteAll<ForeignKey>(db, `pragma foreign_key_list(${quoteName(row.name)})`), checks: checks(row.sql ?? ""), virtual });
    for (const c of columnInfo) if (c.type.toLowerCase().includes("text") && ["'{}'", "'[]'"].includes(c.dflt_value ?? "")) jsonColumns.push({ table: row.name, column: c.name });
  }
  const schema: CheckSchema = { tables, objects: [], jsonColumns, notes, triggers: catalogue.filter(r => r.type === "trigger").map(r => r.name) };
  schema.objects = schemaObjects(schema);
  for (const row of catalogue.filter(r => r.type === "view")) {
    const result = translate(row.sql!, "postgres", { tables });
    schema.objects.push({ name: row.name, kind: "view", sql: result.sql, unsupported: result.unsupported.map(e => e.code) });
  }
  notes.push("INTEGER→bigint，REAL/FLOAT/DOUBLE→double precision，BLOB→bytea，NUMERIC→numeric，TEXT→text；JSON 文本列保持 text。");
  notes.push("随机 16 字节的十六进制默认值检查时用去横线的 gen_random_uuid；格式相同、随机位数 122/128 不同，正式迁移需决定。");
  notes.push("主键、NOT NULL、默认值、CHECK 和外键来自最终结构；SQLite 文本主键允许 NULL 与 PostgreSQL 的差别需迁移前审计。");
  notes.push("普通表隐含 rowid→同名 bigint identity；INTEGER PRIMARY KEY 的 rowid 读别名由翻译层改写，WITHOUT ROWID 不补列。");
  notes.push("索引使用最终 sqlite_schema 定义，表达式/条件索引和视图走翻译；安装失败逐项保留，绝不补占位视图掩盖缺失。");
  notes.push("虚拟表只建列名占位（含 rowid），影子表不建；触发器不装。所有引用虚拟表的执行点归全文检索。");
  return schema;
}
export function pgType(type: string): string {
  const upper = type.toUpperCase();
  if (upper.includes("INT")) return "bigint";
  if (/CHAR|CLOB|TEXT/.test(upper)) return "text";
  if (upper.includes("BLOB") || !upper) return "bytea";
  if (/REAL|FLOA|DOUB/.test(upper)) return "double precision";
  return "numeric";
}
export function schemaObjects(schema: CheckSchema, jsonb = false): SchemaObject[] {
  const objects: SchemaObject[] = [], { tables } = schema;
  for (const table of tables) {
    const unsupported: string[] = [];
    const defs = table.columnInfo.map(c => {
      const type = jsonb && schema.jsonColumns.some(j => j.table === table.name && j.column === c.name) ? "jsonb" : table.virtual ? "text" : pgType(c.type);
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
    if (table.rowid === "rowid" && !table.columns.includes("rowid")) defs.push('"rowid" bigint generated by default as identity');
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
