import { readFileSync } from "node:fs";
import type { CheckSchema, DeferredObject } from "./sql-schema.ts";

const now = "concat(left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23),'Z')";
const manual = new Map(readFileSync(new URL("sql-mysql-triggers.sql", import.meta.url), "utf8")
  .replaceAll("\r\n", "\n").trim().split(/^-- /m).slice(1).map(block => {
    const [name, ...body] = block.split("\n");
    return [name, body.join("\n").trim()];
  }));

function body(t: DeferredObject, source: string, sourceRefs: string) {
  const { name, table } = t;
  if (manual.has(name)) return manual.get(name)!;
  if (name.includes("_sync_")) {
    const key = name.endsWith("_insert") ? "new.sync_key=lower(hex(random_bytes(16))), " : "";
    return `set ${key}new.sync_updated_at=${now};`;
  }
  if (name === "mock_sites_update") return "delete from mock_set_sites where set_id=new.id;\n" + manual.get("mock_sites_insert");
  if (name.startsWith("file_refs_")) {
    const clear = source.split(";")[0] + ";";
    if (name.endsWith("_delete")) return clear;
    const refs = table === "sources" ? `(${sourceRefs}) files` : `file_refs_${table}`;
    const fill = `insert into stored_file_refs(origin,ref,name,target)
select distinct '${table}',ref,name,target from ${refs}
where pos=new.rowid and name!='' and target is not null
on duplicate key update origin='${table}';`;
    // 先清掉旧引用。纯文本消息和没有原件或插图的材料都省去附件视图的查询。
    const hasFiles = table === "sources" ? "json_contains_path(new.meta,'one','$.original','$.media')"
      : table === "lark_messages" ? "json_length(new.resources)>0" : undefined;
    if (hasFiles) return `${clear}
if ${hasFiles} then
  ${fill.replaceAll("\n", "\n  ")}
end if;`;
    return `${clear}\n${fill}`;
  }
  if (name.startsWith("asks_")) {
    return source.replaceAll("json_each(new.asks)", () => "json_table(new.asks,'$[*]' columns(value longtext path '$'))")
      .replace("))); update", ")) j); update");
  }
  return source.replaceAll("strftime('%Y-%m-%dT%H:%M:%fZ', 'now')", now)
    .replaceAll("json_array_length(", "json_length(").replaceAll("json_extract(new.added,'$[#-1]", "json_value(new.added,'$[last]")
    .replaceAll("new.next", 'new."next"');
}

function cascades(schema: CheckSchema) {
  const deletes = new Map<string, Set<string>>();
  const needed = new Set(schema.tables.filter(t => t.triggers?.includes("delete")).map(t => t.name));
  // 由叶子向上找，直到显式删除也能从最上层父表一路触发。
  for (const name of needed) {
    const table = schema.tables.find(t => t.name === name)!;
    for (const fk of table.foreignKeys.filter(f => f.on_delete === "CASCADE" && f.seq === 0)) {
      const where = table.foreignKeys.filter(f => f.id === fk.id).map(f => `${f.from}=old.${f.to}`).join(" and ");
      if (!deletes.has(fk.table)) deletes.set(fk.table, new Set());
      deletes.get(fk.table)!.add(`delete from ${name} where ${where};`);
      needed.add(fk.table);
    }
  }
  return deletes;
}

// 这些触发器会追加日志或收回授权，显式写回同值也要执行。
export const updateEvents = new Set(["change_memory_update","change_page_update","change_source_update","vector_log_update","credential_grant_end"]);

export function generateTriggers(schema: CheckSchema, order: string[], sourceRefs: string) {
  const lines = ["-- 由 node scripts/sql-mysql-schema.ts 生成，请先安装 compat.sql 和 baseline.sql。\ndelimiter //"];
  const previous = new Map<string, string>();
  function add(table: string, name: string, event: string, sql: string) {
    const key = `${event} on ${table}`;
    const follows = previous.has(key) ? ` follows ${previous.get(key)}` : "";
    lines.push(`create trigger ${name} ${key} for each row${follows}\nbegin\n  ${sql.replaceAll("\n", "\n  ")}\nend//`);
    previous.set(key, name);
  }
  add("mock_set_revisions", "mock_revision_key", "before insert",
    "insert into omem_mock_revision_keys(set_id,revision) values(new.set_id,new.revision) on duplicate key update revision=new.revision;");
  for (const name of order) {
    const t = schema.deferred.find(t => t.name === name)!;
    const [, event, fields, predicate, source] = /after (insert|update|delete)(?: of (.+?))? on \w+(?: when (.+?))? begin (.*) end$/i.exec(t.sql.replace(/\s+/g, " "))!;
    const timing = name.includes("_sync_") || ["pages_created_at","sources_attention_timestamp"].includes(name) ? "before" : "after";
    const conditions = [];
    // MySQL 没有 UPDATE OF，按 OLD / NEW 的空值安全比较确定变化列。
    if (fields) {
      const changed=fields.split(/,\s*/).map(c => `not (old.${c} <=> new.${c})`);
      if (updateEvents.has(name)) changed.push(`find_in_set('${name}',@omem_update_of)`);
      conditions.push(changed.join(" or "));
    }
    if (predicate) conditions.push(predicate.replace(/(\w+\.\w+) is (not )?(\w+\.\w+)/gi,
      (_, a, not, b) => `${not ? "not " : ""}(${a} <=> ${b})`));
    let sql = body(t, source, sourceRefs);
    if (conditions.length) sql = `if (${conditions.join(") and (")}) then\n  ${sql.replaceAll("\n", "\n  ")}\nend if;`;
    add(t.table, name, `${timing} ${event}`, sql);
  }
  for (const [parent, statements] of cascades(schema)) {
    add(parent, `cascade_${parent}`, "before delete", [...statements].join("\n"));
    const table = schema.tables.find(t => t.name === parent)!;
    if (!table.triggers?.includes("delete")) (table.triggers ??= []).push("delete");
  }
  return lines.join("\n\n") + "\n\ndelimiter ;\n";
}
