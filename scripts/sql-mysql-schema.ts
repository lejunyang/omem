import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { tokenize, word } from "../src/kernel/db/sql-dialect/lexer.ts";
import {
  baselineFiles, columnCatalogue, foreignKeys, freshSchema, inspectSchema, moduleVersions,
  quoteName as q, type CheckTable,
} from "./sql-schema.ts";
import { generateTriggers, updateEvents } from "./sql-mysql-triggers.ts";

import { fold } from "../src/kernel/db/sql-dialect/mysql/functions.ts";
import { jsonIndexValue, scalar } from "../src/kernel/db/sql-dialect/mysql/json.ts";
const root = resolve(import.meta.dirname, "..");
type Index = CheckTable["indexes"][number];
const collation = "utf8mb4_0900_bin";
// 这里只处理直接参与键的列。JSON 函数索引给取出的字段定宽，原文仍存 longtext。
const widths = { time: 40, fixed: 64, other: 191 };
const timeColumn = /(_at|^at|_day|^day|^date|_until|valid_to|valid_from|not_before)$/;
const fixed = new Set([
  "status", "state", "visibility", "outcome", "area", "scope_kind", "target_kind", "target_type", "source_kind",
  "distill_leads.kind", "distill_nominations.kind", "erasure_items.kind", "item_materials.kind", "owner_choices.kind", "peer_grants.kind",
  "learned_command_troubles.kind", "run_scope.kind", "runs.kind", "situation_marks.kind", "sources.kind",
  "decision_plan_layers.scope", "item_changes.type", "model_sends.site", "model_sends.lane", "outlet_deliveries.op",
  "card_interactions.purpose", "uidesign_findings.level", "material_decisions.result",
  "peer_aliases.entity", "stored_file_backfill.origin", "stored_file_refs.origin", "injection_renders.slot",
]);
// 写入来源、同名列的区别见 docs/v2/kernel/db/mysql.md 第 2 节。
const unbounded = new Set([
  "title", "dims", "ai", "uri", "to_name", "qname", "origin_key", "roles", "name", "from_qname", "to_qname",
  "path", "args", "resource", "url", "url_key", "source_key", "lark_doc_subscriptions.link",
  "git_commit_cursors.branch", "pulled_repositories.checkout", "mock_set_sites.host_pattern", "mock_set_sites.path_prefix",
  "uidesign_pairs.page", "uidesign_pairs.root", "learned_command_troubles.pattern", "external_item_links.subjects",
  "search_uses.text", "search_rows.text", "operation_facts.op", "outlet_deliveries.ref", "kv.value",
  "audit_events.target", "remote_recordings.target", "uidesign_checks.target", "pair_notes.ref",
  "platform_watches.target", "item_provider_targets.target", "external_item_links.external_key",
  "capture_settings.target", "owner_choices.target", "flow_objects.key", "plugin_hook_deliveries.key",
  "plugin_records.key", "plugin_records.id",
]);

const recent: Record<string,string> = {
  sources:"updated_at", source_access:"checked_at", source_reads:"at", source_viewers:"at",
  file_variants:"created_at", run_artifacts:"created_at", source_locations:"sync_updated_at",
};
function columnLengths(table: CheckTable, tables: Map<string, CheckTable>) {
  const indexed = new Set(table.indexes.flatMap(i => i.columns.map(c => c.name)));
  const lengths: Record<string, number | null> = {};
  let bytes = 0;
  for (const c of table.columnInfo) {
    const fk = table.foreignKeys.find(f => f.from === c.name);
    const parent = fk && tables.get(fk.table)!;
    const name = fk ? fk.to ?? parent!.primaryKey[fk.seq] : c.name;
    const qualified = `${parent?.name ?? table.name}.${name}`;
    const key = c.pk || indexed.has(c.name) || fk;
    const length = c.type !== "TEXT" || !key && recent[table.name] !== c.name || unbounded.has(name) || unbounded.has(qualified) ? null
      : timeColumn.test(name) ? widths.time : fixed.has(name) || fixed.has(qualified) ? widths.fixed : widths.other;
    lengths[c.name] = length;
    if (length) bytes += 4 * length + (4 * length > 255 ? 2 : 1);
  }
  if (bytes > 65535) throw new Error(`${table.name} 的 varchar 合计 ${bytes} 字节，超过 65535`);
  return lengths;
}

function expression(sql: string, table: CheckTable, prefix?: {width:number;collation:string}) {
  // 9.7 在 LONGTEXT 表达式默认值生效前先计算索引。此时空串对应空对象，路径取值为 NULL。
  return tokenize(sql).tokens.map(t => table.columns.includes(word(t)) ? q(word(t)) : t.text).join("")
    .replace(/json_extract\(([^,]+),\s*('[^']+')\)/gi, (_, doc, path) => jsonIndexValue(doc, path, prefix))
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

function indexes(table: CheckTable, defs: string[], lengths: Record<string, number | null>) {
  const keys = [];
  const types = table.columnTypes!;
  if (table.primaryKey.length && !table.indexes.some(i => i.origin === "pk")) {
    defs.push(`primary key (${table.primaryKey.map(q)})`);
  }
  for (const index of table.indexes) {
    const primary = index.origin === "pk";
    const condition = index.sql?.match(/\bwhere\s+([^]*)$/i)?.[1].trim();
    const parts = keyParts(index).map((raw, n) => {
      const name = index.columns[n].name;
      const desc = /\s+desc$/i.test(raw) ? " desc" : "";
      const expr = raw.replace(/\s+(?:asc|desc)$/i, "").replace(/\s+collate nocase$/i, "");
      const sql = name ? q(name) : expression(expr, table);
      const numeric = name ? ["bigint","double"].includes(types[name]) : /^(?:length\(|\(case )/i.test(expr);
      const hash = !numeric && (!name || types[name] === "longtext");
      // JSON 取值都是同一个宽度，查询侧要写同一个表达式才用得上。
      const width = name && lengths[name] || widths.other;
      return { name, expr, sql, desc, numeric, hash, width, bytes: numeric ? 8 : width * 4, nocase: /collate nocase/i.test(raw) };
    });
    if (index.unique) {
      // 唯一键保留全部项。先算入无界文本的 32 字节摘要，再从末项起把超宽的文本换成摘要。
      let size = parts.reduce((n, p) => n + (p.hash ? 32 : p.bytes), 0);
      for (let i = parts.length - 1; size > 3072; i--) {
        const part = parts[i];
        if (!part.numeric && !part.hash) {
          part.hash = true;
          size -= part.bytes - 32;
        }
      }
      const digest = parts.some(p => p.hash);
      // InnoDB 主键不能有表达式。含长文本的逻辑主键由完整摘要唯一键实现。
      const label = primary && !digest && table.name !== "search_seen" ? "primary key" : `unique key ${q(index.name)}`;
      const terms = parts.map(p => {
        let sql = p.hash ? `unhex(sha2(${p.sql},256))` : p.sql;
        // UNHEX 的声明宽度会超过实际摘要长度。列摘要显式定宽，JSON 表达式沿用原函数索引。
        if (p.hash && p.name) sql = `cast(${sql} as binary(32))`;
        if (condition) sql = `case when ${expression(condition, table)} then ${sql} end`;
        return (condition || p.hash || !p.name ? `(${sql})` : sql) + p.desc;
      });
      defs.push(`${label} (${terms})`);
      keys.push({ name: index.name, columns: parts.map(p => p.name ?? p.expr), condition, terms });
      if (!digest) continue;
    }
    // 只有名字那些行按原文找。MySQL 的普通索引包含全表，正文的行也在里面，所以先按哪一种行分开，文字只留短前缀。
    if (index.name === "search_rows_name") { defs.push(`key ${q(index.name)} ("part"(8),"text"(191))`); continue; }
    // 普通索引保留能放下的连续左侧列，只有无界文本用前缀。
    // MySQL 的普通索引包含全表。找还没有向量的行、统计有多少，都先按有无向量取行，再按空间、状态等原来的键筛选。
    const vector = ["chunks", "search_rows"].includes(table.name)
      && ["space_id", "status", "kind"].includes(parts[0].name!) && condition?.match(/\bembedding is (?:not )?null\b/i)?.[0];
    const terms: string[] = vector ? [`(${vector})`] : [];
    let bytes = vector ? 4 : 0;
    // 问法存成 JSON 文本，前两个字符足以定位空数组，原查询仍比较全文。
    if (index.name === "pages_without_asks" || index.name === "memories_without_asks") {
      terms.push('"asks"(2)');
      bytes += 8;
      if (table.name === "memories") { terms.push('"status"'); bytes += widths.fixed * 4; }
    }
    for (const p of parts) {
      bytes += p.bytes;
      if (bytes > 3072 || terms.length === 16) break;
      if (p.nocase) {
        // 与查询一起只折叠 ASCII，保留 SQLite NOCASE 的顺序。
        const value = p.name ? p.sql : p.expr.replace(/json_extract\(([^,]+),\s*('[^']+')\)/i,
          (_, doc, path) => scalar(`json_extract(nullif(${q(doc)},_utf8mb4''),${path})`));
        terms.push(`(left(${fold(value)},191))` + p.desc);
      } else if (p.name) {
        const prefix = types[p.name] === "longtext" ? `(${p.width})` : "";
        terms.push(p.sql + prefix + p.desc);
      } else {
        terms.push((p.numeric ? `(${p.sql})` : `(${expression(p.expr, table, {width:p.width,collation})})`) + p.desc);
      }
    }
    defs.push(`key ${q(index.name + (index.unique ? "_prefix" : ""))} (${terms})`);
  }
  return keys;
}

function createTable(table: CheckTable, constraints: string[], tables: Map<string, CheckTable>) {
  const maxLengths = columnLengths(table, tables);
  table.columnTypes = {};
  const defs = table.columnInfo.map(c => {
    const identity = table.rowid === c.name && c.pk;
    const length = maxLengths[c.name];
    const type = c.type === "INTEGER" ? "bigint" : c.type === "REAL" ? "double" : c.type !== "TEXT" ? "longblob"
      : length ? `varchar(${length})` : "longtext";
    table.columnTypes![c.name] = type;
    let sql = `${q(c.name)} ${type}`;
    // 检索结果可缺少 ref。保留 search_seen.ref 的可空唯一键。
    if (c.notnull || c.pk && table.name !== "search_seen") sql += " not null";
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
  const uniqueIndexes = indexes(table, defs, maxLengths);
  if (recent[table.name]) defs.push(`key "recent_${table.name}" (${q(recent[table.name])})`);
  if (table.name==="runs") defs.push('key "runs_kind_time" ("kind","created_at")');
  defs.push(...constraints);
  const sql = `create table ${q(table.name)} (\n  ${defs.join(",\n  ")}\n) engine=InnoDB default charset=utf8mb4 collate=${collation};`;
  return { sql, metadata: { addedRowid, uniqueIndexes, maxLengths } };
}

// SQLite 的 json_each 同时接受对象和数组。MySQL 的 $[*] 会把整个对象当成一个元素。
function jsonValues(doc: string) {
  return `if(json_type(${doc})=_utf8mb4'OBJECT' collate utf8mb4_bin,json_extract(${doc},'$.*'),cast(${doc} as json))`;
}

// 视图读整张表。触发器里的 pos=new.rowid 无法下推到 UNION 的两边，直接投影本行。
function sourceFileRefs(source: string) {
  const visible = "(json_value(s.meta,'$.originKey') is null or json_value(s.meta,'$.capturedBy') is null)";
  return `select s.rowid pos,s.id ref,omem_file_name(s.meta,'',0,'original') name,s.id target
        from ${source} s where ${visible}
        union all select s.rowid,s.id,json_unquote(m.obj) collate utf8mb4_0900_bin,s.id from ${source} s,
        json_table(${jsonValues("json_extract(s.meta,'$.media')")},'$[*]' columns(obj json path '$')) m
        where ${visible} and json_type(m.obj)=_utf8mb4'STRING' collate utf8mb4_bin`;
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
        if(json_type(m.resources)=_utf8mb4'OBJECT' collate utf8mb4_bin,omem_file_name(r.obj,'',0,'file'),omem_file_name(m.resources,'',r.n,'file')) name,
        coalesce(r.source_id,m.source_id,'') target
        from lark_messages m,json_table(${jsonValues("m.resources")},
          '$[*]' columns(n for ordinality, obj json path '$',source_id longtext path '$.sourceId')) r
        where json_type(r.obj)=_utf8mb4'OBJECT' collate utf8mb4_bin`;
    case "file_refs_run_events":
      return `create view file_refs_run_events as select rowid pos,concat(run_id,':',seq) ref,
        omem_file_name(data,'',0,'name') name,run_id target from run_events where type='image'`;
    case "file_refs_sources":
      return "create view file_refs_sources as " + sourceFileRefs("sources");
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
    const { sql, metadata } = createTable(table, fks.filter(f => f.table === table.name).map(f => f.clause), tables);
    statements.push(sql);
    const updateOf = Object.fromEntries(schema.deferred.filter(t=>t.table===table.name && updateEvents.has(t.name))
      .map(t=>[t.name,/after update of (.+?) on /i.exec(t.sql)![1].split(/,\s*/)]));
    const defaults = Object.fromEntries(table.columnInfo.filter(c=>c.dflt_value!==null).map(c=>[c.name,c.dflt_value]));
    const jsonColumns = schema.jsonColumns.filter(c => c.table === table.name).map(c => c.column);
    extra.set(table.name, {...metadata,...(jsonColumns.length ? {jsonColumns} : {}),...(Object.keys(updateOf).length ? {updateOf} : {}),...(Object.keys(defaults).length ? {defaults} : {})});
  }
  for (const table of tables.values()) add(table);
  // 版本裁剪通过父键级联删除，避免在触发器里直接写 mock_set_revisions。
  statements.push(`create table omem_mock_revision_keys (
  set_id ${tables.get("mock_sets")!.columnTypes!.id} not null, revision bigint not null, primary key(set_id,revision),
  foreign key(set_id) references mock_sets(id) on delete cascade
) engine=InnoDB default charset=utf8mb4 collate=${collation};
alter table mock_set_revisions add foreign key(set_id,revision) references omem_mock_revision_keys(set_id,revision) on delete cascade;`);
  for (const v of views) statements.push(view(v.name, v.sql!) + ";");
  const triggers = generateTriggers(schema, triggerOrder, sourceFileRefs("(select new.rowid, new.id, new.meta)"));
  return { "baseline.sql": statements.join("\n\n") + "\n", "columns.json": columnCatalogue(schema, extra), "triggers.sql": triggers };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const stale = baselineFiles(join(root, "schema/mysql"), await generate(), process.argv.includes("--check"));
  if (stale.length) throw new Error(`${stale.join("、")} 过期，请运行 node scripts/sql-mysql-schema.ts`);
}
