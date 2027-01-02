import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import type { Db } from "../../../../src/core/db.ts";
import { encodeValue, type ValueRow } from "../../../../src/kernel/db/sql-values.ts";
import { sqliteErrorKind } from "../../../../src/kernel/db/sql-record.ts";
import { findMysql, withMysql, type startMysql } from "../../../../scripts/sql-mysql-check.ts";
import type { CheckSchema, CheckTable } from "../../../../scripts/sql-schema.ts";
import { derivedIdentityRows, triggerValueComparison } from "../../../../scripts/sql-pg-trigger-values.ts";
import { triggerCases } from "../../../fixtures/sql-pg-triggers.fixture.ts";
import { tokenize, word } from "../../../../src/kernel/db/sql-dialect/lexer.ts";

import { translate } from "../../../../src/kernel/db/sql-dialect/index.ts";
import { checkStatic, readCases, runtime, writeCases } from "./translation.ts";

const { sqliteTestApp, all, dbTurn, exec, inspectSchema, quoteName: q } = runtime;
const { affectedTables, syncDefaultColumns } = await runtime.pgDiff;

type Client = Awaited<ReturnType<typeof startMysql>>["mysql"];
const tools = findMysql();
const skip = tools ? "" : "跳过，PATH 和 OMEM_MYSQL_BIN 中没找到 mysqld、mysql、mysqladmin";
const read = (file: string) => readFileSync("schema/mysql/" + file, "utf8");

it("MySQL 翻译按步骤重排参数，拒绝虚表和没有安全译法的写入",()=>{
  const t=translate("update kv set value=?1 where key=?2 returning key,value","mysql");
  expect(t.mysql?.write?.before?.slots).toEqual([2]);
  expect(t.mysql?.slots).toEqual([1,"keys"]);
  expect(t.mysql?.write?.after?.slots).toEqual(["keys"]);
  expect(t.mysql?.write?.changes).toBe("locked");
  for(const sql of ["select rowid from chunks_fts","select * from vec_chunks",
    "update kv set key=value,value=key","select json_extract(?, '$.a', '$.b')",
    "insert into kv values('a','b') on conflict do update set value='c'","replace into kv select key,'1' from kv"])
    expect(translate(sql,"mysql").unsupported,sql).not.toEqual([]);
});

it("MySQL 基线与迁移后空库逐字节一致", async () => {
  await promisify(execFile)(process.execPath, ["scripts/sql-mysql-schema.ts", "--check"]);
}, 60000);

it.skipIf(!tools)(`MySQL 空库、条件唯一键和全部 SQLite 触发器${skip}`, async () => {
  let dir = "", pid = 0;
  const { db } = await sqliteTestApp();
  try {
    const { schema } = await inspectSchema(db);
    await withMysql(tools!, async instance => {
      ({ dir, pid } = instance);
      const { mysql } = instance;
      const inventory=promisify(execFile)(process.execPath,["scripts/sql-inventory.ts","--check","--json",dir+"/inventory.json"]);
      mysql(read("compat.sql"));
      mysql(read("baseline.sql"));
      // 先核对索引，避免为执行计划的 6,000 行数据逐行维护派生表。
      checkRecentPlans(mysql);
      await readCases(mysql,db);
      await inventory;
      await checkStatic(mysql,schema,JSON.parse(readFileSync(dir+"/inventory.json","utf8")).statements);
      mysql("drop table omem_module_versions");
      mysql(read("triggers.sql"));
      checkCatalogue(mysql, schema);
      checkUnique(mysql, schema);
      await compareTriggers(mysql, db, schema);
      await writeCases(mysql,db);
    });
  } finally { db.close(); }
  expect(existsSync(dir)).toBe(false);
  expect(() => process.kill(pid, 0)).toThrow();
}, 90000);

function checkCatalogue(mysql: Client, schema: CheckSchema) {
  const rows = (sql: string) => mysql(sql).stdout.trim().split("\n");
  const names = rows("select table_name from information_schema.tables where table_schema=database() and table_type='BASE TABLE'");
  const tables = schema.tables.filter(t => !t.virtual);
  expect(names.sort()).toEqual([...tables.map(t => t.name), "omem_mock_revision_keys"].sort());
  expect(rows("select table_name from information_schema.views where table_schema=database()").sort()).toEqual(schema.views!.map(v => v.name).sort());
  const triggers = rows("select trigger_name from information_schema.triggers where trigger_schema=database()");
  expect(triggers.sort()).toEqual([...schema.triggers, "mock_revision_key", "cascade_runs", "cascade_sources", "cascade_conversations"].sort());
  const columns = rows("select table_name,column_name from information_schema.columns where table_schema=database() order by table_name,ordinal_position");
  const keys = rows("select table_name,index_name,group_concat(column_name order by seq_in_index) from information_schema.statistics where table_schema=database() group by table_name,index_name");
  const fks = rows("select table_name,column_name,referenced_table_name,referenced_column_name from information_schema.key_column_usage where table_schema=database() and referenced_table_name is not null");
  expect(mysql(`select k.table_name,k.column_name from information_schema.key_column_usage k
    join information_schema.columns c on c.table_schema=k.table_schema and c.table_name=k.table_name and c.column_name=k.column_name
    join information_schema.columns p on p.table_schema=k.referenced_table_schema and p.table_name=k.referenced_table_name
      and p.column_name=k.referenced_column_name
    where k.table_schema=database() and (c.column_type<>p.column_type or not(c.collation_name<=>p.collation_name))`).stdout).toBe("");
  const checks = rows("select table_name from information_schema.table_constraints where table_schema=database() and constraint_type='CHECK'");
  const forTable = (rows: string[], t: string) => rows.filter(r => r.startsWith(t + "\t")).map(r => r.slice(t.length + 1));
  const catalogue = JSON.parse(read("columns.json")) as Array<{name:string; addedRowid:boolean; maxLengths:Record<string,number|null>; uniqueIndexes:{name:string;terms:string[];condition?:string}[]}>;
  const varchar = rows(`select table_name,column_name,character_maximum_length,collation_name
    from information_schema.columns where table_schema=database() and data_type='varchar'`);
  const prefixes = rows(`select distinct concat(table_name,'.',column_name),sub_part from information_schema.statistics
    where table_schema=database() and sub_part is not null`);
  const allowed = [
    "audit_events.target", "browser_watches.url_key", "capture_settings.target",
    "code_refs.from_qname", "code_refs.to_name", "code_refs.to_qname", "credential_access.resource", "eval_cohorts.name",
    "external_item_links.external_key", "external_item_links.subjects", "flow_objects.key",
    "git_commit_cursors.branch", "holiday_days.source_key", "holiday_fetches.source_key",
    "item_changes.source_key", "item_provider_targets.target", "kv.value", "lark_doc_subscriptions.link",
    "lark_kb_failures.url", "lark_people.name", "learned_command_troubles.pattern", "memory_folders.path",
    "metric_points.dims", "mock_set_sites.host_pattern", "mock_set_sites.path_prefix", "operation_facts.op",
    "outlet_deliveries.ref", "owner_choices.target", "pair_notes.ref", "peer_grants.name",
    "platform_watches.target", "plugin_hook_deliveries.key", "plugin_hook_deliveries.name", "plugin_records.id",
    "plugin_records.key", "pulled_repositories.checkout", "rules.name",
    "sandbox_grants.path", "script_checks.args", "search_rows.text", "search_uses.text", "source_locations.uri",
    "source_reads.origin_key", "sources.origin_key", "sources.title", "sources.uri", "stored_file_refs.name",
    "stored_file_uploads.name", "symbols.name", "symbols.qname", "uidesign_briefs.title",
    "uidesign_checks.target", "uidesign_pairs.page", "uidesign_pairs.root",
  ];
  expect(prefixes.sort()).toEqual([...allowed.map(k => k + "\t191"), "pages.asks\t2", "memories.asks\t2", "search_rows.part\t8"].sort());
  for (const t of tables) {
    const meta = catalogue.find(m => m.name === t.name)!;
    expect(Object.keys(meta.maxLengths), t.name).toEqual(t.columns);
    expect(forTable(varchar, t.name).sort(), t.name).toEqual(t.columns.filter(k => meta.maxLengths[k] !== null)
      .map(k => [k,meta.maxLengths[k],"utf8mb4_0900_bin"].join("\t")).sort());
    const rowid = t.rowid === "rowid" && !t.columns.includes("rowid");
    expect(meta.addedRowid, t.name).toBe(rowid);
    expect(forTable(columns, t.name), t.name).toEqual([...t.columns, ...(rowid ? ["rowid"] : [])]);
    expect(checks.filter(n => n === t.name), t.name).toHaveLength(t.checks.length);
    const refs = t.foreignKeys.map(f => [f.from, f.table, f.to].join("\t"));
    if (t.name === "mock_set_revisions") refs.push("set_id\tomem_mock_revision_keys\tset_id","revision\tomem_mock_revision_keys\trevision");
    expect(forTable(fks, t.name).sort(), t.name).toEqual(refs.sort());
    const indexes = new Map(forTable(keys, t.name).map(row => row.split("\t") as [string,string]));
    if (rowid) expect(indexes.delete("rowid"), t.name).toBe(true);
    if (t.primaryKey.length && !t.indexes.some(i => i.origin === "pk")) expect(indexes.delete("PRIMARY"), t.name).toBe(true);
    for (const index of t.indexes) {
      const name = index.origin === "pk" && indexes.has("PRIMARY") ? "PRIMARY" : index.name;
      expect(indexes.delete(name), t.name + "." + name).toBe(true);
      if (index.unique) {
        const key = meta.uniqueIndexes.find(k => k.name === index.name)!;
        expect(!!key.condition, index.name).toBe(!!index.partial);
        if (key.terms.some(s => s.includes("sha2("))) expect(indexes.delete(index.name + "_prefix"), index.name).toBe(true);
      }
    }
    if (indexes.has("recent_"+t.name)) {
      expect(indexes.get("recent_"+t.name)).toMatch(/^(updated_at|checked_at|at|created_at|sync_updated_at)$/);
      indexes.delete("recent_"+t.name);
    }
    if (t.name==="runs") {
      expect(indexes.get("runs_kind_time")).toBe("kind,created_at");
      indexes.delete("runs_kind_time");
    }
    // InnoDB 为缺少左前缀索引的外键自动建索引。
    for (const [name, cols] of indexes) {
      const group = t.foreignKeys.find(f => f.seq === 0 && f.from === name);
      expect(t.foreignKeys.filter(f => f.id === group?.id).map(f => f.from).join(","), t.name + "." + name).toBe(cols);
    }
  }
}

function checkRecentPlans(mysql: Client) {
  const { stdout } = mysql(`
    begin;
    insert into runs(id,kind,created_at)
      with recursive numbers(n) as (select 1 union all select n+1 from numbers where n<2000)
      select concat('run-',n),'code',date_format(timestampadd(second,n,'2026-01-01'),'%Y-%m-%dT%H:%i:%s.000Z') from numbers;
    insert into spaces(id,name,created_at,updated_at) values('a','项目 A','2026-01-01','2026-01-01');
    insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at)
      select id,'a','note',concat('fixture:',id),id,'','',created_at,created_at from runs;
    insert into run_events(run_id,seq,at,type,data) select id,1,created_at,'log','{}' from runs;
    explain format=tree select id from runs order by created_at desc limit 20;
    explain format=tree select id from sources where space_id='a' order by updated_at desc limit 20;
    explain format=tree select run_id,seq from run_events order by run_id desc,seq desc limit 20;
    rollback;`);
  for (const table of ["runs", "sources", "run_events"]) {
    expect(stdout).toMatch(new RegExp(`index (?:scan|lookup) on ${table} using`, "i"));
  }
  expect(stdout).not.toMatch(/\bsort\b|table scan/i);
  for (const [column, length] of [["created_at",40],["kind",64],["id",191]] as const) {
    const values = { id: "'long'", kind: "'code'", created_at: "'2026-01-01'" };
    values[column] = `repeat('例',${length + 1})`;
    expect(() => mysql(`insert into runs(id,kind,created_at) values(${Object.values(values)});`))
      .toThrow(new RegExp(`ERROR 1406 .*${column}`));
  }
}

function checkUnique(mysql: Client, schema: CheckSchema) {
  const predicates: Record<string, [Record<string,string>,Record<string,string>]> = {
    distill_nominations_finding: [{ finding_id: "1" }, { finding_id: "null" }],
    distill_nominations_query: [{ query_id: "1" }, { query_id: "null" }],
    eval_cases_run: [{ kind: "'ask'", status: "'active'" }, { status: "'deleted'" }],
    improve_one_running: [{ state: "'running'", direction: "'up'" }, { state: "'done'" }],
    item_changes_source: [{ source_key: "'source'" }, { source_key: "null" }],
    lark_people_email: [{email:"'a@example.test'"}, { email: "null" }],
    long_tasks_source: [{ source_kind: "'note'",source_id:"'example'" }, { source_kind: "null" }],
    outlet_ask_ref: [{ op: "'ask'",ref:"'example'" }, { op: "'other'" }],
    remote_grants_member: [{ mode: "'view'" }, { revoked_at: "'2026-01-01'" }],
    peer_work_attempt: [{ kind: "'peer-work'", input: `'{"pair":"a","request":{"key":"b"}}'` }, { kind: "'code'" }],
    situation_escalation_pending: [{ status: "'waiting'" }, { status: "'done'" }],
    situation_first_response: [{ kind: "'first-response'" }, { kind: "'other'" }],
    source_entries_live: [{}, { revoked_at: "'2026-01-01'" }],
    decision_plan_active: [{ status: "'active'" }, { status: "'inactive'" }],
  };
  // 本批只测各表自己的唯一键。级联、非空和触发器对照另用开启外键的连接。
  const batch = ["set foreign_key_checks=0;"];
  const conflicts: string[] = [];
  for (const t of schema.tables) for (const index of t.indexes.filter(i => i.unique && (i.partial || i.name === "decision_plan_active"))) {
    const [inside, outside] = index.name.endsWith("_sync") ? [{sync_key:"'same'"}, {sync_key:"''"}] : predicates[index.name];
    const keys = new Set(index.columns.map(c => c.name));
    batch.push("begin;");
    for (let n = 1; n <= 4; n++) {
      const values: Record<string,string> = {};
      for (const c of t.columnInfo) {
        if (c.name === t.rowid || !keys.has(c.name) && !c.pk && (!c.notnull || c.dflt_value !== null)) continue;
        const v = keys.has(c.name) ? 1 : n;
        values[c.name] = c.type !== "TEXT" ? String(v) : schema.jsonColumns.some(j => j.table === t.name && j.column === c.name) ? "'{}'" : `'a${v}'`;
      }
      Object.assign(values, inside, n > 2 ? outside : {});
      batch.push(`insert into ${q(t.name)}(${Object.keys(values).map(q)}) values(${Object.values(values)});`);
    }
    // 同步列插入空键时会自动补键，更新回空串才能验证条件外允许重复。
    if (index.name.endsWith("_sync")) batch.push(`update ${t.name} set sync_key='' where sync_key!='same';`);
    batch.push(`select count(*) from ${q(t.name)};rollback;`);
    conflicts.push(index.name);
  }
  const { stdout, stderr } = mysql(batch.join("\n"), true);
  expect(stderr.trim().split(/\r?\n/).map(s => s.match(/ERROR 1062 .*for key ['"](?:\w+\.)?(\w+)/)?.[1] ?? s)).toEqual(conflicts);
  expect(stdout.trim().split("\n")).toEqual(conflicts.map(() => "3"));
}

// 夹具只用简单的单表写入。引号保护 MySQL 保留字，RETURNING 由后续引擎处理。
function fixtureSql(sql: string, table: CheckTable) {
  return tokenize(sql).tokens.map(t => table.columns.includes(word(t)) ? q(word(t)) : t.text).join("");
}
function snapshot(table: CheckTable) {
  const fields = table.columnInfo.map(c => `'${c.name}',${c.type === "BLOB" ? `lower(hex(${q(c.name)}))` : q(c.name)}`);
  return `select coalesce(json_arrayagg(json_object(${fields})),json_array()) from ${q(table.name)};`;
}

async function compareTriggers(mysql: Client, db: Db, schema: CheckSchema) {
  const cases = triggerCases(schema);
  cases.push({ group: "附件引用", name: "按资源名保存的附件和插图", seed: cases[0].seed, tables: ["lark_messages", "sources", "stored_file_refs"], writes: [
    `update sources set meta='{"media":{"cover":"cover.png"}}' where id='source-a'`,
    `insert into lark_messages(message_id,chat_id,create_ms,source_id,resources)
      values('m','c',1,'source-a','{"image":{"file":"a.png"},"attachment":{"file":"b.txt","sourceId":"source-b"}}')`,
  ] });
  cases.push({ group: "附件引用", name: "消息移除最后一个附件", seed: cases[0].seed, tables: ["lark_messages", "stored_file_refs"], writes: [
    `insert into lark_messages(message_id,chat_id,create_ms,source_id,resources) values('m','c',1,'source-a','[{"file":"a.png"}]')`,
    `update lark_messages set resources='{}' where message_id='m'`,
  ] });
  const cascade = cases.find(c => c.group === "向量日志" && c.name === "级联删除与回滚")!;
  cases.push({ ...cascade, name: "级联删除保留向量日志", writes: cascade.writes.filter(s => !["begin","rollback"].includes(s)) });
  const prefix = "例".repeat(270);
  cases.push({ group: "长键", name: "相同前缀按全文判重", seed: cases[0].seed, tables: ["source_locations","sources"], writes: [
    ...["a","b"].map(id => `insert into source_locations(origin_space,source_id,uri) values('space-a','source-${id}','${prefix}${id}')`),
    `update sources set uri='${prefix}a',title='${prefix}' where id='source-a'`,
    `update sources set uri='${prefix}b',title='${prefix}' where id='source-b'`,
    `update runs set ai='{"model":"${prefix}"}' where id='root'`,
    "insert into metrics(id,name,created_at,updated_at) values('m','指标','2026-01-01','2026-01-01')",
    ...["a","b"].map(id => `insert into metric_points(metric_id,at,value,dims,created_at) values('m','2026-01-01',1,'{"label":"${prefix}${id}"}','2026-01-01')`),
  ] });
  const batch: string[] = [];
  const states: { label: string; table: CheckTable; expected: ValueRow[] }[] = [];
  const start = Date.now() - 5;
  const events = new Set<string>();
  const errors: string[] = [];
  await dbTurn(async () => {
    for (const c of cases) {
      const label = c.group + " / " + c.name;
      await exec(db, "savepoint fixture");
      batch.push("begin;");
      const affected = new Set(c.tables);
      await exec(db, c.seed.join(";"));
      for (const [position,input] of [...c.seed,...c.writes].entries()) {
        let sql = input.replace(/ returning .+$/i, "");
        if (sql.startsWith("select ")) continue;
        if (sql === "begin") sql = "savepoint nested";
        if (sql === "rollback") sql = "rollback to nested";
        const match = /^(insert into|update|delete from) (\w+)/.exec(sql);
        if (match) {
          const [, op, name] = match;
          events.add(name + "." + op.split(" ")[0]);
          if (position >= c.seed.length) affected.add(name);
          batch.push(fixtureSql(sql, schema.tables.find(t => t.name === name)!) + ";");
        } else batch.push(sql + ";");
        if (position < c.seed.length) continue;
        try { await exec(db, sql); }
        catch (error) { expect(sqliteErrorKind(error), label).toBe(c.error); errors.push("1062"); }
      }
      for (const name of affectedTables(schema, affected)) {
        const table = schema.tables.find(t => t.name === name && !t.virtual);
        if (!table) continue;
        const rows = await all(db, `select ${table.columns.map(q)} from ${q(name)}`);
        const expected = rows.map(row => Object.fromEntries(Object.entries(row).map(([k,v]) => [k,encodeValue(v)])));
        states.push({label,table,expected});
        batch.push(snapshot(table));
      }
      await exec(db, "rollback to fixture;release fixture");
      batch.push("rollback;");
    }
  });
  const { stdout, stderr } = mysql(batch.join("\n"), true);
  const end = Date.now() + 5;
  const lines = stdout.trim().split("\n");
  expect(stderr.trim().split(/\r?\n/).map(s => s.match(/^ERROR (1062) /)?.[1] ?? s)).toEqual(errors);
  expect(lines).toHaveLength(states.length);
  for (const [i,{label,table,expected}] of states.entries()) {
    const actual: ValueRow[] = JSON.parse(lines[i]);
    for (const row of actual) for (const c of table.columnInfo) {
      if (c.type === "BLOB" && row[c.name] !== null) row[c.name] = {blob: String(row[c.name])};
    }
    const ordered = ["change_log","vector_log","situation_feedback"].includes(table.name);
    const columns = syncDefaultColumns(schema,table.name);
    if (table.name === "change_log") columns.add("at");
    // MySQL 的自增序列跨回滚继续。按分配次序比对行，同时核对每个 id 都是唯一正整数。
    function identities(rows: ValueRow[]) {
      if (!table.rowid || !table.columns.includes(table.rowid) || table.name === "chunks") return rows;
      const result = derivedIdentityRows(rows,table.rowid,[]);
      expect(result.valid,label).toBe(true);
      return result.rows;
    }
    const compared = triggerValueComparison(identities(expected),identities(actual),columns,{start,end},ordered);
    expect(compared.category, label + " " + table.name + JSON.stringify({ expected,actual,errors:compared.errors })).not.toBe("different");
  }
  for (const t of schema.deferred.filter(t => schema.triggers.includes(t.name))) {
    expect(events.has(t.table + "." + /after (\w+)/i.exec(t.sql)![1]), t.name).toBe(true);
  }
}
