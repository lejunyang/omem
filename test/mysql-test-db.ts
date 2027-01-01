import { MysqlDriver } from "../src/kernel/db/sql-driver/mysql-driver.ts";
import { mysqlTextTables } from "../src/kernel/db/sql-driver/mysql-text.ts";
import { initMysql } from "../src/kernel/db/sql-driver/mysql-schema.ts";
import { claimTestDatabase, POOL } from "./test-database.ts";

type Address = { host: string; user: string; port: number };
type Shared = { address: Address; schema: string; nonempty: string[]; sequences: Record<string, number> };
let admin: MysqlDriver | undefined;
const idle: string[] = [];
let inUse: string[] | undefined;

// 只回收用例自己开的库。文件顶层和 beforeAll 开的库要用到整份文件结束。
export function mysqlTest() {
  const claimed: string[] = [];
  inUse = claimed;
  return () => { idle.push(...claimed); inUse = undefined; };
}

function driverFor(address: Address, database: string) {
  return new MysqlDriver({ dir: process.env.OMEM_SQL_DRIVER_DIR!,
    connection: { ...address, database, password: process.env.OMEM_MYSQL_PASSWORD } });
}

// 忽略行数、更新时间和自增值。视图定义里的库名随测试目录变化。
export async function structure(driver: MysqlDriver) {
  const parts = [];
  for (const [source, scope, columns] of [
    ["tables", "table", "table_name,table_type,engine,table_collation,create_options,table_comment"],
    ["columns", "table", "table_name,ordinal_position,column_name,column_type,is_nullable,column_default,extra,generation_expression,collation_name"],
    ["statistics", "table", "table_name,index_name,seq_in_index,column_name,expression,sub_part,non_unique,collation,index_type,is_visible"],
    ["key_column_usage", "table", "table_name,constraint_name,column_name,ordinal_position,referenced_table_name,referenced_column_name"],
    ["referential_constraints", "constraint", "table_name,constraint_name,delete_rule,update_rule"],
    ["check_constraints", "constraint", "constraint_name,check_clause"],
    ["triggers", "trigger", "trigger_name,event_object_table,action_timing,event_manipulation,action_order,action_statement"],
    ["routines", "routine", "routine_name,routine_type,dtd_identifier,routine_definition"],
    ["views", "table", "table_name,replace(view_definition,concat(char(96),database(),char(96),'.'),'')"],
  ]) {
    // MySQL 9.7 在基表重置自增值后会把视图表达式的默认值从 NULL 改成空串。视图单独比较定义。
    const base = source === "columns" ? "and table_name not in (select table_name from information_schema.views where table_schema=database())" : "";
    const [row] = await driver.native(`select sha2(group_concat(x order by binary x),256) as fp from
      (select json_array(${columns}) as x from information_schema.${source} where ${scope}_schema=database() ${base}) s`, []);
    parts.push(row.fp);
  }
  return parts.join("/");
}

// InnoDB 的 table_rows 是估值。一次往返逐表看第一行，也查出删光数据后仍须复位的自增列。
async function populated(driver: MysqlDriver) {
  await driver.native("set session information_schema_stats_expiry=0");
  const tables = await driver.native(`select table_name as t, auto_increment as seq from information_schema.tables
    where table_schema=database() and table_type='BASE TABLE'`, []);
  const sql = tables.map(({ t }) => `select '${t}' as t where exists(select 1 from "${t}")`);
  const nonempty = (await driver.native(sql.join(" union all "), [])).map(row => String(row.t));
  const sequences = Object.fromEntries(tables.filter(r => Number(r.seq) > 1).map(r => [String(r.t), Number(r.seq)]));
  return { nonempty, sequences };
}

// 只读的 omem 保存 --init 原始行。所有进程从它恢复种子数据。
export async function mysqlTemplate(address: Address): Promise<Shared> {
  const driver = driverFor(address, "omem");
  try {
    await initMysql(driver);
    return { address, schema: await structure(driver), ...await populated(driver) };
  } finally { await driver.close(); }
}

async function reset(driver: MysqlDriver, shared: Shared) {
  if (await structure(driver) !== shared.schema) return false;
  const { nonempty, sequences } = await populated(driver);
  const tables = new Set(nonempty);
  await driver.native("set foreign_key_checks=0");
  // 删除页会写 change_log，逐条删除材料和消息还会查附件。整库复用时直接清空这些表，
  // 免得上一个用例的几万条材料和消息都在下一个用例的建库阶段执行删除触发器。
  // 全文表也重建索引，让下一组数据的 MATCH 只使用本次测试的统计。
  for (const table of ["chunks", "pages", "sources", "lark_messages", ...Object.values(mysqlTextTables)]) {
    if (!tables.delete(table)) continue;
    await driver.native(`truncate table "${table}"`);
    delete sequences[table];
  }
  for (const table of tables) await driver.native(`delete from "${table}"`);
  for (const [table, next] of Object.entries(sequences)) {
    const start = shared.sequences[table] ?? 1;
    if (next !== start) await driver.native(`alter table "${table}" auto_increment=${start}`);
  }
  for (const table of shared.nonempty) await driver.native(`insert into "${table}" select * from omem."${table}"`);
  await driver.native("set foreign_key_checks=1");
  return true;
}

async function claim(driver: MysqlDriver) {
  if (idle.length) return { name: idle.pop()!, fresh: false };
  const names = await driver.native("select schema_name as db from information_schema.schemata where left(schema_name,?)=? order by schema_name", [POOL.length, POOL]);
  return claimTestDatabase(names.map(row => String(row.db)),
    async name => Boolean((await driver.native("select get_lock(?,0) as ok", [name]))[0].ok));
}

export async function mysqlDatabase() {
  const test = inUse;
  const { name, database } = await prepared();
  // 用例等超时了，库还在建：建完才能给下一条用。
  if (test) (test === inUse ? test : idle).push(name);
  return database;
}

async function prepared() {
  const shared: Shared = JSON.parse(process.env.OMEM_TEST_MYSQL!);
  const driver = admin ??= driverFor(shared.address, "omem");
  const { name, fresh } = await claim(driver);
  const database = { backend: "mysql", mysql: { ...shared.address, database: name } };
  if (!fresh) {
    // 上一进程退出时，它启动的检索进程可能还连着。
    // 不查 information_schema.processlist：别的连接正在变化时，它会读到写了一半的文字，报 3854。
    for (const { Id } of (await driver.native("show processlist", [])).filter(row => row.db === name))
      await driver.native(`kill connection ${Id}`).catch(error => { if (error.errno !== 1094) throw error; }); // 自己先断开了
    const old = driverFor(shared.address, name);
    try {
      if (await reset(old, shared)) return { name, database };
    } finally { await old.close(); }
    await driver.native(`drop database "${name}"`);
  }
  await driver.native(`create database "${name}" character set utf8mb4 collate utf8mb4_0900_bin`);
  const next = driverFor(shared.address, name);
  try { await initMysql(next); } finally { await next.close(); }
  return { name, database };
}
