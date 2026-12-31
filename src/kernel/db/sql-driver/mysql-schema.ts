import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { mysqlRows, sqlDriverDb, tx } from "../../../core/db.ts";
import { tokenize } from "../sql-dialect/lexer.ts";
import type { MysqlDriver } from "./mysql-driver.ts";
import { modules } from "../../modules/host.ts";
import { baselineModuleVersions, baselineVersion, checkModuleVersions, migrationName, requiredVersion, schemaDir } from "./schema.ts";
import { SqlDriverError } from "./errors.ts";
import { mysqlTextDdl } from "./mysql-text.ts";

const progress = "omem_schema_progress";
const marker = "omem MySQL installation";
const now = "left(date_format(utc_timestamp(3),'%Y-%m-%dT%H:%i:%s.%f'),23)";
const extra = [
  "create table omem_writer (singleton int primary key)",
  "insert into omem_writer values (1)",
  "create table omem_schema_version (singleton int primary key, version int not null)",
  "create table omem_module_versions (module varchar(191) primary key, version bigint not null, updated_at longtext not null)",
  `create table omem_import_progress (item varchar(191) primary key,state varchar(16) not null, "cursor" longtext,
    copied bigint not null default 0, detail longtext not null default ('{}')) engine=InnoDB`,
];
const seeds = [
  `insert into users(id,name,role,created_at) values ('owner','本人','owner',concat(${now},'Z'))`,
  `insert into kv("key",value) values ('item_expiry_since',concat(${now},'Z'))`,
];

function statements(text: string) {
  const result: string[] = [];
  let delimiter = ";";
  for (const [index, body] of text.split(/^\s*delimiter\s+(\S+)\s*$/gim).entries()) {
    if (index % 2) { delimiter = body; continue; }
    let start = 0;
    for (const token of tokenize(body).tokens) {
      if (token.start < start || token.kind !== "punctuation" || !body.startsWith(delimiter, token.start)) continue;
      result.push(body.slice(start, token.start));
      start = token.start + delimiter.length;
    }
    result.push(body.slice(start));
  }
  return result.map(s => s.replace(/^\s*--[^\n]*/gm, "").trim()).filter(Boolean);
}
export function mysqlTriggers(dir = schemaDir("mysql")) {
  return statements(readFileSync(join(dir, "triggers.sql"), "utf8"));
}
function baseline(dir: string, importing = false) {
  const tables = ["compat.sql", "baseline.sql"].flatMap(file => statements(readFileSync(join(dir, file), "utf8")));
  return [...tables, ...mysqlTextDdl, ...extra, ...(importing ? [] : [...mysqlTriggers(dir), ...seeds])];
}
function created(sql: string) {
  const m = /^create (table|view|function|trigger) ["`]?([a-z0-9_]+)/i.exec(sql);
  return m && { kind: m[1].toLowerCase(), name: m[2] };
}

export async function mysqlVersion(driver: MysqlDriver, importing = false) {
  const server = String((await driver.native("select version() as server", []))[0].server);
  const [major, minor, patch] = server.split(/[.-]/).map(Number);
  if (major < 8 || major === 8 && !minor && patch < 31 || /mariadb/i.test(server))
    throw new Error(`当前版本 ${server}，需要 MySQL 8.0.31 或更新版`);
  let version: number | undefined;
  try { version = (await driver.native("select version from omem_schema_version where singleton=1", []))[0]?.version as number | undefined; }
  catch (error) { if (!(error instanceof SqlDriverError && error.errno === 1146)) throw error; }
  if (version === undefined && !importing) {
    const [table] = await driver.native("select 1 from information_schema.tables where table_schema=database() and table_name='omem_import_progress'", []);
    if (table && (await driver.native("select 1 from omem_import_progress where item='@meta'", [])).length)
      throw new Error("MySQL 正在从 SQLite 搬入，运行 omem setup database --import-sqlite 接着搬");
  }
  return { server, version };
}

async function catalogue(driver: MysqlDriver) {
  const objects = await driver.native(`select lower(if(table_type='VIEW','view','table')) as kind,table_name as obj,table_comment as note
    from information_schema.tables where table_schema=database()
    union all select lower(routine_type),routine_name,'' from information_schema.routines where routine_schema=database()
    union all select 'trigger',trigger_name,'' from information_schema.triggers where trigger_schema=database()`, []);
  return new Map(objects.map(r => [r.kind + ":" + r.obj, r.note]));
}

export async function checkMysql(driver: MysqlDriver) {
  const { server, version } = await mysqlVersion(driver);
  const objects = await catalogue(driver);
  const missingTables: string[] = [], missingFunctions: string[] = [];
  for (const sql of baseline(schemaDir("mysql"))) {
    const obj = created(sql);
    if (!obj || objects.has(obj.kind + ":" + obj.name)) continue;
    if (obj.kind === "function") missingFunctions.push(obj.name);
    else if (obj.kind !== "trigger") missingTables.push(obj.name);
  }
  if (!objects.has("table:" + progress)) missingTables.push(progress);
  const [settings] = await driver.native("select @@global.log_bin as logging, @@global.log_bin_trust_function_creators as trusted", []);
  const grants = await driver.native(`select privilege_type as priv from information_schema.user_privileges
    where grantee=concat(quote(substring_index(current_user(),'@',1)),'@',quote(substring_index(current_user(),'@',-1)))
    union select privilege_type from information_schema.schema_privileges where database() like table_schema escape '\\'
    and grantee=concat(quote(substring_index(current_user(),'@',1)),'@',quote(substring_index(current_user(),'@',-1)))`, []);
  // 经角色拿到的权限不在这两张表里，有角色时不猜。
  const [roles] = await driver.native("select count(*) as n from information_schema.enabled_roles", []);
  const permissions = new Set(grants.map(r => r.priv));
  const problems: string[] = [];
  const missing = ["CREATE ROUTINE", "TRIGGER"].filter(p => !permissions.has(p));
  if (missing.length && !roles.n) problems.push(`请让管理员在当前库给安装账号授予 ${missing.join("、")} 权限`);
  if (settings.logging && !settings.trusted && !permissions.has("SUPER"))
    problems.push("二进制日志已开启，建函数和触发器需要管理员设置 SET GLOBAL log_bin_trust_function_creators=1，或由有 SUPER 权限的账号安装");
  return { server, version, missingTables, missingFunctions, problems, empty: !objects.size };
}

async function record(driver: MysqlDriver, version: number, step: number, sql: string, module = "") {
  const obj = created(sql);
  await driver.native(`insert into omem_schema_progress(module,version,step,kind,obj) values(?,?,?,?,?)`,
    [module, version, step, obj?.kind ?? null, obj?.name ?? null]);
}

// 先比对整个目录，再按相反顺序撤销已登记的创建语句。触发器随表删除。
async function resetInit(driver: MysqlDriver) {
  const objects = await catalogue(driver);
  if (!objects.size) return;
  if (objects.get("table:" + progress) !== marker) throw new Error("MySQL 初始化只在空库上做，请换一个空库");
  objects.delete("table:" + progress);
  const log = await driver.native("select kind,obj from omem_schema_progress where version=0 and kind is not null order by step desc", []);
  for (const { kind, obj } of log) objects.delete(kind + ":" + obj);
  if (objects.size) throw new Error("库里有 omem 初始化以外的对象，已停止，" + [...objects.keys()].join("、"));
  await driver.native("set foreign_key_checks=0");
  try {
    for (const { kind, obj } of log) {
      if (kind === "table" || kind === "view" || kind === "function")
        await driver.native(`drop ${kind} if exists "${String(obj).replaceAll('"', '""')}"`);
    }
    await driver.native("drop table omem_schema_progress");
  } finally { await driver.native("set foreign_key_checks=1"); }
}

export async function initMysql(driver: MysqlDriver, dir = schemaDir("mysql"), importing = false) {
  const { version } = await mysqlVersion(driver);
  if (version !== undefined) throw new Error(`MySQL 已经初始化过，结构版本 ${version}，升级请用 --migrate`);
  const target = baselineVersion(dir);
  if (target !== requiredVersion()) throw new Error(`MySQL 基线版本 ${target}，需要 ${requiredVersion()}`);
  const script = baseline(dir, importing);
  await resetInit(driver);
  await driver.native(`create table omem_schema_progress (module varchar(24) not null default '', version int, step int, kind varchar(16), obj varchar(64),
    primary key(module,version,step)) engine=InnoDB comment='${marker}'`);
  for (const [i, sql] of script.entries()) {
    // 先记再建：恰好在两步之间被强杀，下一次也知道这个对象是自己建的。
    await record(driver, 0, i + 1, sql);
    await driver.native(sql);
  }
  for (const [id, moduleVersion] of Object.entries(baselineModuleVersions(dir))) if (moduleVersion > 0)
    await driver.native(`insert into omem_module_versions values(?,?,concat(${now},'Z'))`, [id, moduleVersion]);
  if (importing) return target;
  // 版本生效时一并结束初始化。以后即使缺了版本表，也不能按中断的初始化清库。
  const db = sqlDriverDb(driver);
  await tx(db, async () => {
    await mysqlRows(db, "insert into omem_schema_version values(1,?)", [target]);
    await mysqlRows(db, "delete from omem_schema_progress where version=0", []);
  }, { mode: "deferred" });
  return target;
}

export async function migrateMysql(driver: MysqlDriver, dir = schemaDir("mysql")) {
  const { version: from } = await mysqlVersion(driver);
  if (from === undefined) throw new Error("MySQL 还没初始化，请运行 omem setup database --init");
  const to = requiredVersion(), applied: string[] = [];
  if (from > to) throw new Error(`MySQL 结构版本 ${from}，请先升级 omem`);
  const rows = await driver.native("select module,version from omem_module_versions", []);
  const versions = Object.fromEntries(rows.map(r => [String(r.module), Number(r.version)]));
  checkModuleVersions(versions, true, "MySQL");
  const path = join(dir, "migrations");
  const plan: { module: string; version: number; name: string; script: string[] }[] = [];
  function prepare(module: string, version: number, name: string, file: string) {
    if (!existsSync(file)) throw new Error(`缺少 schema/mysql/${name}`);
    const script = statements(readFileSync(file, "utf8"));
    if (!script.length) throw new Error(`MySQL 升级脚本为空：${name}`);
    plan.push({ module, version, name, script });
  }
  for (let version = from + 1; version <= to; version++) {
    const file = existsSync(path) && readdirSync(path).find(f => Number(/^(\d+)-.+\.sql$/.exec(f)?.[1]) === version);
    if (!file) throw new Error(`缺少 schema/mysql/migrations/${version}-<名字>.sql`);
    prepare("", version, file, join(path, file));
  }
  // A module can acquire a new version without a change to the core. Disabled modules keep their data.
  for (const m of modules()) {
    for (let version = (versions[m.id] ?? 0) + 1; version <= (m.migrations?.length ?? 0); version++) {
      const name = `modules/${m.id}/${migrationName(version)}`;
      prepare(m.id, version, name, join(dir, name));
    }
  }
  if (!plan.length) return { from, to, applied };
  // Before the first module migration, existing progress records belonged to the core.
  const [scoped] = await driver.native(`select 1 from information_schema.columns where table_schema=database()
    and table_name='omem_schema_progress' and column_name='module'`, []);
  if (!scoped) await driver.native(`alter table omem_schema_progress add column module varchar(24) not null default '' first,
    drop primary key, add primary key(module,version,step)`);
  for (const { module, version, name, script } of plan) {
    const [done] = await driver.native("select coalesce(max(step),0) as n from omem_schema_progress where module=? and version=?", [module, version]);
    if (Number(done.n) > script.length) throw new Error(`MySQL 升级记录与脚本不符：${name}`);
    for (let i = Number(done.n); i < script.length; i++) {
      await driver.native(script[i]);
      await record(driver, version, i + 1, script[i], module);
    }
    if (module) {
      await driver.native(`insert into omem_module_versions(module,version,updated_at) values(?,?,concat(${now},'Z'))
        on duplicate key update version=?, updated_at=concat(${now},'Z')`, [module, version, version]);
    } else await driver.native("update omem_schema_version set version=? where singleton=1", [version]);
    applied.push(name);
  }
  return { from, to, applied };
}
