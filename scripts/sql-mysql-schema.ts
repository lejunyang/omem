import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { tokenize, word } from "../src/kernel/db/sql-dialect/lexer.ts";
import {
  baselineFiles, columnCatalogue, foreignKeys, freshSchema, inspectSchema, moduleVersions,
  quoteName as q, type CheckTable,
} from "./sql-schema.ts";
import { generateTriggers } from "./sql-mysql-triggers.ts";

const root = resolve(import.meta.dirname, "..");
type Index = CheckTable["indexes"][number];
const collation = "utf8mb4_0900_bin";
// 只列有界的键。路径、名称、外部引用、哈希、JSON 维度和业务自定的 key 都按全文判重。
const bounded = new Set([
  "id", "root", "waits_for", "replaces", "read_by", "space_a", "space_b", "home_space", "origin_space", // 内部记录和空间标识
  "kind", "state", "type", "op", "origin", "entity", "outcome", "scope", "scope_kind", // 枚举值
  "target_kind", "target_type", "source_kind", "table_name", // 类型和表名来自声明
  "date", "day", "at", "started_at", // 固定日期或时间格式
  "sync_key", // 同步协议的随机标识
]);
function types(table: CheckTable) {
  const unique = table.indexes.filter(i => i.unique).flatMap(i => i.columns.map(c => c.name));
  return Object.fromEntries(table.columnInfo.map(c => {
    const key = c.pk || unique.includes(c.name) || table.foreignKeys.some(f => f.from === c.name);
    const fixed = bounded.has(c.name) || c.name.endsWith("_id"); // 实体标识和外键同宽
    const type = c.type === "INTEGER" ? "bigint" : c.type === "REAL" ? "double" : c.type !== "TEXT" ? "longblob"
      : key && fixed ? "varchar(191)" : "longtext";
    return [c.name, type];
  }));
}

function expression(sql: string, table: CheckTable) {
  // 9.7 在 LONGTEXT 表达式默认值生效前先计算索引。此时空串对应空对象，路径取值为 NULL。
  return tokenize(sql).tokens.map(t => table.columns.includes(word(t)) ? q(word(t)) : t.text).join("")
    .replace(/json_extract\(([^,]+),\s*('[^']+')\)/gi, "json_unquote(nullif(json_extract(nullif($1,''),$2),cast('null' as json))) collate utf8mb4_0900_bin")
    .replace(/\blength\(/gi, "char_length(");
}

function keyParts(index: Index) {
  if (!index.sql) return index.columns.map(c => c.name!);
  let depth = 0, start = 0;
  const parts: string[] = [];
  for (const t of tokenize(index.sql).tokens) {
    if (t.text === "(" && ++depth === 1) start = t.end;
    if (t.text === "," && depth === 1 || t.text === ")" && --depth === 0) {
      parts.push(index.sql.slice(start, t.start).trim());
      start = t.end;
      if (!depth) break;
    }
  }
  return parts;
}

function indexes(table: CheckTable, defs: string[]) {
  const keys = [];
  const types = table.columnTypes!;
  if (table.primaryKey.length && !table.indexes.some(i => i.origin === "pk")) {
    defs.push(`primary key (${table.primaryKey.map(q)})`);
  }
  for (const index of table.indexes) {
    const primary = index.origin === "pk";
    const condition = index.sql?.match(/\bwhere\s+([^]*)$/i)?.[1].trim();
    // runs_insights 是 SQLite 的 25 项覆盖索引。InnoDB 最多 16 项，保留最左侧过滤与排序列。
    const parts = keyParts(index).slice(0, 16).map((raw, n) => {
      const name = index.columns[n].name;
      const desc = /\s+desc$/i.test(raw) ? " desc" : "";
      const expr = raw.replace(/\s+(?:asc|desc)$/i, "").replace(/\s+collate nocase$/i, "");
      const sql = name ? q(name) : expression(expr, table);
      const numeric = name ? ["bigint","double"].includes(types[name]) : /^(?:length\(|\(case )/i.test(expr);
      const hash = !numeric && (!name || types[name] === "longtext");
      return { name, expr, sql, desc, numeric, hash, nocase: /collate nocase/i.test(raw) };
    });
    const digest = parts.some(p => p.hash);
    if (index.unique) {
      // InnoDB 主键不能有表达式。含长文本的逻辑主键由完整摘要唯一键实现。
      const label = primary && !digest ? "primary key" : `unique key ${q(index.name)}`;
      const terms = parts.map(p => {
        let sql = p.hash ? `unhex(sha2(${p.sql},256))` : p.sql;
        if (condition) sql = `case when ${expression(condition, table)} then ${sql} end`;
        return (condition || p.hash || !p.name ? `(${sql})` : sql) + p.desc;
      });
      defs.push(`${label} (${terms})`);
      keys.push({ name: index.name, columns: parts.map(p => p.name ?? p.expr), condition, terms });
      if (!digest) continue;
    }
    // 普通索引也计入 varchar 全长，宽联合键按剩余字节平分文本前缀。
    const count = parts.filter(p => !p.numeric).length;
    const width = Math.min(191, Math.floor((3072 - (parts.length - count) * 8) / (4 * count)));
    const terms = parts.map(p => {
      if (!p.name) {
        const col = p.nocase ? "utf8mb4_0900_as_ci" : collation;
        return (p.numeric ? `(${p.sql})` : `(cast(${p.sql} as char(${width}) character set utf8mb4) collate ${col})`) + p.desc;
      }
      return p.sql + (!p.numeric && (p.hash || width < 191) ? `(${width})` : "") + p.desc;
    });
    defs.push(`key ${q(index.name + (index.unique ? "_prefix" : ""))} (${terms})`);
  }
  return keys;
}

function createTable(table: CheckTable, constraints: string[]) {
  table.columnTypes = types(table);
  const defs = table.columnInfo.map(c => {
    const identity = table.rowid === c.name && c.pk;
    let sql = `${q(c.name)} ${table.columnTypes![c.name]}`;
    // 摘要唯一键保留 SQLite 的可空性，search_seen.ref 可由缺少 ref 的检索结果写入 NULL。
    if (c.notnull || c.pk && table.columnTypes![c.name] !== "longtext") sql += " not null";
    if (identity) sql += " auto_increment";
    if (c.dflt_value !== null) {
      const value = c.dflt_value.replace(/randomblob\(16\)/i, "random_bytes(16)");
      sql += ` default (${value})`;
    }
    return sql;
  });
  const addedRowid = table.rowid === "rowid" && !table.columns.includes("rowid");
  if (addedRowid) defs.push('"rowid" bigint not null auto_increment unique');
  for (const check of table.checks) defs.push(`check (${expression(check, table)})`);
  const uniqueIndexes = indexes(table, defs);
  defs.push(...constraints);
  const sql = `create table ${q(table.name)} (\n  ${defs.join(",\n  ")}\n) engine=InnoDB default charset=utf8mb4 collate=${collation};`;
  return { sql, metadata: { addedRowid, uniqueIndexes } };
}

function view(name: string, sql: string) {
  switch (name) {
    case "file_refs_messages":
      return `create view file_refs_messages as select m.rowid pos,m.id ref,
        omem_file_name(m.meta,'attachments',a.n,'name') name,m.id target
        from messages m,json_table(m.meta,'$.attachments[*]' columns(n for ordinality, obj json path '$')) a
        where m.role='user' and json_type(a.obj)=_utf8mb4'OBJECT' collate utf8mb4_bin`;
    case "file_refs_lark_messages":
      return `create view file_refs_lark_messages as select m.rowid pos,m.message_id ref,
        omem_file_name(m.resources,'',r.n,'file') name,coalesce(r.source_id,m.source_id,'') target
        from lark_messages m,json_table(m.resources,'$[*]' columns(n for ordinality, obj json path '$',source_id longtext path '$.sourceId')) r
        where json_type(r.obj)=_utf8mb4'OBJECT' collate utf8mb4_bin`;
    case "file_refs_run_events":
      return `create view file_refs_run_events as select rowid pos,concat(run_id,':',seq) ref,
        omem_file_name(data,'',0,'name') name,run_id target from run_events where type='image'`;
    case "file_refs_sources": {
      const visible = "(json_value(s.meta,'$.originKey') is null or json_value(s.meta,'$.capturedBy') is null)";
      return `create view file_refs_sources as select s.rowid pos,s.id ref,omem_file_name(s.meta,'',0,'original') name,s.id target
        from sources s where ${visible}
        union all select s.rowid,s.id,json_unquote(m.obj) collate utf8mb4_0900_bin,s.id from sources s,
        json_table(s.meta,'$.media[*]' columns(obj json path '$')) m where ${visible} and json_type(m.obj)=_utf8mb4'STRING' collate utf8mb4_bin`;
    }
    default:
      return sql.replace(/json_type\(([^,]+),('[^']+')\)='object'/g, "json_type(json_extract($1,$2))=_utf8mb4'OBJECT' collate utf8mb4_bin")
        .replaceAll("json_extract(r.", "json_value(r.").replaceAll("json_extract(p.", "json_value(p.")
        .replaceAll("json_extract(d.", "json_value(d.");
  }
}

async function generate() {
  const { schema, views, triggerOrder } = await freshSchema(inspectSchema);
  const statements = [`-- 由 node scripts/sql-mysql-schema.ts 生成，请先安装 compat.sql。\n-- SQLite 最终结构版本 ${schema.version}；MySQL 8.0.31+。\n${moduleVersions()}`];
  const extra = new Map<string, object>();
  // 父表先建，外键随表一次安装，避免 InnoDB 为每条外键重建整张表。
  const fks = foreignKeys(schema.tables);
  const tables = new Map(schema.tables.filter(t => !t.virtual).map(t => [t.name, t]));
  function add(table: CheckTable) {
    if (extra.has(table.name)) return;
    for (const fk of table.foreignKeys) if (fk.table !== table.name) add(tables.get(fk.table)!);
    const { sql, metadata } = createTable(table, fks.filter(f => f.table === table.name).map(f => f.clause));
    statements.push(sql);
    extra.set(table.name, metadata);
  }
  for (const table of tables.values()) add(table);
  // 版本裁剪通过父键级联删除，避免在触发器里直接写 mock_set_revisions。
  statements.push(`create table omem_mock_revision_keys (
  set_id varchar(191) not null, revision bigint not null, primary key(set_id,revision),
  foreign key(set_id) references mock_sets(id) on delete cascade
) engine=InnoDB default charset=utf8mb4 collate=${collation};
alter table mock_set_revisions add foreign key(set_id,revision) references omem_mock_revision_keys(set_id,revision) on delete cascade;`);
  for (const v of views) statements.push(view(v.name, v.sql!) + ";");
  const triggers = generateTriggers(schema, triggerOrder);
  return { "baseline.sql": statements.join("\n\n") + "\n", "columns.json": columnCatalogue(schema, extra), "triggers.sql": triggers };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const stale = baselineFiles(join(root, "schema/mysql"), await generate(), process.argv.includes("--check"));
  if (stale.length) throw new Error(`${stale.join("、")} 过期，请运行 node scripts/sql-mysql-schema.ts`);
}
