import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { findMysql, withMysql, type startMysql } from "../../../../scripts/sql-mysql-check.ts";
import { all, dbBackend, exec, iterate, one, run, sqlDriverDb, type SqlParams, type Db } from "../../../../src/core/db.ts";
import { MysqlDriver } from "../../../../src/kernel/db/sql-driver/mysql-driver.ts";
import { isDbBusy } from "../../../../src/kernel/db/busy.ts";
import { command, connectionFailures } from "./connection-failures.ts";
import { installDriver, mysqlManifest } from "../../../../src/kernel/db/sql-driver/dependencies.ts";
import { databaseSchema, mysqlOptions } from "../../../../src/kernel/db/sql-driver/config.ts";
import { checkMysql, initMysql, migrateMysql } from "../../../../src/kernel/db/sql-driver/mysql-schema.ts";
import { modules, setModulesForTests } from "../../../../src/kernel/modules/host.ts";
import { requiredVersion } from "../../../../src/kernel/db/sql-driver/schema.ts";
import { triggerCases } from "../../../fixtures/sql-pg-triggers.fixture.ts";
import { runtime } from "./translation.ts";

const tools = findMysql();
type Instance = Awaited<ReturnType<typeof startMysql>>;

it("连接设置只从环境或私有文件取密码", () => {
  expect(databaseSchema.safeParse({ mysql: { connectionString: "mysql://a:b@localhost/example" } }).success).toBe(false);
  expect(databaseSchema.safeParse({ mysql: { connectionString: "mysql://localhost/example?password=b" } }).success).toBe(false);
  const config = databaseSchema.parse({ backend: "mysql", mysql: { passwordEnv: "TEST_PASSWORD", ssl: true } });
  expect(mysqlOptions(config, ".", { OMEM_MYSQL_URL: "mysql://a@localhost:3911/example", TEST_PASSWORD: "example" }).connection)
    .toMatchObject({ host: "localhost", user: "a", port: 3911, database: "example", password: "example", ssl: true });
});

async function concurrent(driver: MysqlDriver, other: MysqlDriver) {
  let previous = performance.now(), gap = 0;
  const tick = () => { const now = performance.now(); gap = Math.max(gap, now - previous); previous = now; };
  const timer = setInterval(tick, 10);
  try {
    const order: string[] = [];
    const slow = driver.read("get", "select sleep(1) as n", []).then(() => order.push("slow"));
    await driver.read("get", "select 1 as n", []);
    order.push("fast");
    await slow;
    tick();
    expect(order).toEqual(["fast", "slow"]);
    expect(gap).toBeLessThan(100);
  } finally { clearInterval(timer); }
  await command(driver, "begin immediate");
  await driver.write("run", "insert into kv(key,value) values('pending','1')", [], "tx");
  expect(await driver.read("get", "select value from kv where key='pending'", [])).toBeUndefined();
  await command(other, "begin");
  await command(other, "rollback");
  const start = performance.now();
  const locked = await command(other, "begin immediate").catch(error => error);
  expect(locked).toMatchObject({ category: "timeout", errno: 1205 });
  expect(isDbBusy(locked)).toBe(true);
  expect(performance.now() - start).toBeGreaterThan(4000);
  await command(driver, "rollback");
  await command(other, "begin immediate");
  await command(other, "rollback");

  // MySQL undoes the whole transaction of the one it picks. What that one writes next must not be stored on its own.
  const put = (d: MysqlDriver, key: string) => d.write("run", "update kv set value='2' where key=?", [key], "tx");
  for (const key of ["d1", "d2", "d3"]) await driver.write("run", "insert into kv(key,value) values(?,'1')", [key], "alone");
  await command(driver, "begin");
  await command(other, "begin");
  await put(driver, "d1");
  await put(other, "d2");
  await put(other, "d3");
  const both = await Promise.allSettled([put(driver, "d2"), put(other, "d1")]);
  const lost = both.findIndex(r => r.status === "rejected");
  const [loser, winner] = lost ? [other, driver] : [driver, other];
  expect((both[lost] as PromiseRejectedResult).reason).toMatchObject({ category: "deadlock", errno: 1213 });
  expect(isDbBusy((both[lost] as PromiseRejectedResult).reason)).toBe(true);
  await expect(loser.write("run", "insert into kv(key,value) values('stray','1')", [], "tx")).rejects.toMatchObject({ category: "disconnected" });
  await expect(command(loser, "commit")).rejects.toThrow();
  await command(winner, "commit");
  expect(await driver.read("all", "select key from kv where key='stray'", [])).toEqual([]);
  await loser.write("run", "delete from kv where key in ('d1','d2','d3')", [], "alone");
}

async function install(server: Instance, driver: MysqlDriver) {
  const dir = server.dir, version = requiredVersion();
  expect(await checkMysql(driver)).toMatchObject({ empty: true, problems: [] });
  writeFileSync(join(dir, "baseline.sql"), `-- SQLite 最终结构版本 ${version}\ncreate table unfinished(id int); create table unfinished(id int);`);
  for (const name of ["compat", "triggers"]) writeFileSync(join(dir, name + ".sql"), "");
  await expect(initMysql(driver, dir)).rejects.toMatchObject({ errno: 1050 });
  server.mysql("create table unrelated(id int); insert into unrelated values(11)");
  await expect(initMysql(driver)).rejects.toThrow("以外");
  expect(server.mysql("select id from unrelated;select count(*) from unfinished").stdout.trim()).toBe("11\n0");
  server.mysql("drop table unrelated");
  expect(await initMysql(driver)).toBe(version);
  await expect(initMysql(driver)).rejects.toThrow("已经初始化");
  expect(await checkMysql(driver)).toMatchObject({ version, missingTables: [], missingFunctions: [], problems: [] });
  server.mysql(`update omem_schema_version set version=${version - 1}`);
  mkdirSync(join(dir, "migrations"));
  const migration = join(dir, "migrations", version + "-example.sql");
  const first = "create table example(id int); insert into example values(1);";
  writeFileSync(migration, first + "insert into absent values(2);");
  await expect(migrateMysql(driver, dir)).rejects.toMatchObject({ errno: 1146 });
  writeFileSync(migration, first + "insert into example values(2);");
  expect((await migrateMysql(driver, dir)).to).toBe(version);
  expect((await migrateMysql(driver)).applied).toEqual([]);
  expect(server.mysql("select sum(id) from example").stdout.trim()).toBe("3");

  // Older installs only tracked core steps. A module can use the same version number.
  server.mysql(`alter table omem_schema_progress drop primary key, drop column module, add primary key(version,step);
    insert into omem_schema_progress(version,step) values(1,1);`);
  const path = join(dir, "modules", "sample"), file = join(path, "0001.sql");
  mkdirSync(path, { recursive: true });
  setModulesForTests([...modules(), { id: "sample", label: "示例", migrations: ["create table module_rows(id integer)"] }]);
  try {
    await expect(migrateMysql(driver, dir)).rejects.toThrow("modules/sample/0001.sql");
    const table = "create table module_rows(id int);";
    writeFileSync(file, table + "insert into absent values(1);");
    await expect(migrateMysql(driver, dir)).rejects.toMatchObject({ errno: 1146 });
    expect(server.mysql("select count(*) from omem_module_versions where module='sample'").stdout.trim()).toBe("0");
    writeFileSync(file, table + "insert into module_rows values(1);");
    expect(await migrateMysql(driver, dir)).toEqual({ from: version, to: version, applied: ["modules/sample/0001.sql"] });
    expect((await migrateMysql(driver, dir)).applied).toEqual([]);
    expect(server.mysql("select count(*) from module_rows; select count(*) from omem_schema_progress where version=1").stdout.trim()).toBe("1\n3");
    server.mysql("update omem_module_versions set version=2 where module='sample'");
    await expect(migrateMysql(driver, dir)).rejects.toThrow(/模块 sample.*比这一版/);
  } finally { setModulesForTests(null); }
}

async function compare(db: Db, sqlite: Db) {
  await run(db, "begin");
  await run(db, "insert into kv values('manual','1')");
  expect(await one(db, "select value from kv where key='manual'")).toEqual({ value: "1" });
  await run(db, "rollback");
  expect(await one(db, "select value from kv where key='manual'")).toBeUndefined();
  expect(await all(db, "select name from sqlite_master where name='kv' and name not like '%\\_fts%' escape '\\'")).toEqual([{ name: "kv" }]);
  expect(await all(db, "select * from omem_writer")).toEqual([{ singleton: 1 }]);
  expect(await all(db, "pragma table_info(omem_writer)")).toMatchObject([{ name: "singleton" }]);
  await expect(one(db, "select missing_column from kv")).rejects.toMatchObject({ errno: 1054, column: "missing_column" });
  await expect(one(db, "select 1 from missing_table")).rejects.toMatchObject({ errno: 1146, table: "missing_table" });
  await exec(db, "insert or ignore into kv values('script',';'); -- ;\n update kv set value=value||'!' where key='script';");
  expect(await one(db, "select value from kv where key='script'")).toEqual({ value: ";!" });
  await exec(db, "delete from kv where key='script'");
  const insert = "insert into kv(key,value) values(?,?)";
  const upsert = insert + " on conflict(key) do update set value=excluded.value";
  const check = async (sql: string, ...params: SqlParams) => {
    const a = await runtime.run(sqlite, sql, ...params), b = await run(db, sql, ...params);
    expect(b.changes, sql).toBe(a.changes);
    return b.lastInsertRowid;
  };
  await check(insert, "z", "1");
  const last = await check(insert, "x", "1");
  expect(await check(upsert, "z", "1")).toBe(last);
  expect(await check(upsert, "z", "2")).toBe(last);
  expect(await check(upsert + " where value='3'", "z", "4")).toBe(last);
  expect(await check(insert + " on conflict(key) do nothing", "z", "1")).toBe(last);
  expect(await check("insert or ignore into kv values('z','1')")).toBe(last);
  await check("update kv set value=value where key in ('x','z')");
  await check("update kv set value='3' where key='missing'");
  await check("update kv set value='3' where key='z'");
  for (const sql of ["update kv set value=value where key in ('x','z') returning key,value",
    "delete from kv where key in ('x','z') returning key,value",
    "insert into kv(key,value) values('b','1') returning key,value",
    "insert into kv(key,value) values('b','2') on conflict(key) do update set value=excluded.value returning key,value",
    "insert or ignore into kv values('b','4') returning key"]) {
    expect(await all(db, sql), sql).toEqual(await runtime.all(sqlite, sql));
  }
  await check("insert or replace into kv values('b','3')");
  await check("insert or replace into kv select 'b','4' where 0");
  await check("insert or ignore into kv select 'b','5' union all select 'c','6'");
  await check("delete from kv where key in ('b','c')");
  await expect(all(db, "insert into kv values('a','1'),('b','2') returning key")).rejects.toThrow("单行");
}

async function valuesAndPlans(driver: MysqlDriver, db: Db, sqlite: Db) {
  const bytes = new Uint8Array([3, 0, 255, 40]).subarray(1);
  expect(await one(db, "select ? as yes,? as no,? as n,? as b,? as v,? as f",
    ...[true, false, null, bytes, 9007199254740991n, 1.25] as unknown as SqlParams))
    .toEqual({ yes: 1, no: 0, n: null, b: bytes, v: Number.MAX_SAFE_INTEGER, f: 1.25 });
  expect(await one(db, "select cast(1.25 as decimal(8,2)) as d, cast('2026-01-02' as date) as day1"))
    .toEqual({ d: 1.25, day1: "2026-01-02" });
  await expect(one(db, "select ? as n", 9007199254740992n)).rejects.toMatchObject({ category: "range" });
  await expect(one(db, "select cast(9007199254740992 as integer) as n")).rejects.toMatchObject({ category: "range" });
  expect(await one(db, "select json_extract(?1,'$.a') as a,json_extract(?1,'$.b') as b,json_array(1,2) as c", '{"a":true,"b":[2,3]}'))
    .toEqual({ a: 1, b: "[2,3]", c: "[1,2]" });
  expect(await one(db, "select json(?) j", '{"n": 1, "a": "x, y"}')).toEqual({ j: '{"n":1,"a":"x, y"}' });
  // 回答可以有几十万字。更新它旁边的字段不能因为去空格的正则超限而失败。
  const long = JSON.stringify({ text: "没有转义的长文字，换行\n".repeat(40_000), n: 1 });
  await run(db, "insert into kv values('long',?)", long);
  await run(db, "update kv set value=json_set(value,'$.n',json(?)) where key='long'", "[2]");
  expect(JSON.parse((await one<{ value: string }>(db, "select value from kv where key='long'"))!.value)).toEqual({ ...JSON.parse(long), n: [2] });
  await run(db, "delete from kv where key='long'");
  const twice = "with ids as (select value from json_each(?)) select value from ids union all select value from ids";
  expect(await all(db, twice, '["a"]')).toEqual([{ value: "a" }, { value: "a" }]);
  const { schema } = await runtime.inspectSchema(sqlite);
  const cases = triggerCases(schema);
  for (const fixture of cases.filter(c => ["向量日志", "凭据撤销"].includes(c.group))) {
    await command(driver, "begin");
    await runtime.exec(sqlite, "savepoint fixture");
    try {
      for (const sql of [...fixture.seed, ...fixture.writes]) {
        const statement = sql === "begin" ? "savepoint nested" : sql === "rollback" ? "rollback to nested" : sql;
        await runtime.exec(sqlite, statement);
        await driver.write("exec", statement, [], "tx");
      }
      for (const check of fixture.checks ?? []) expect(await driver.write("all", check.sql, [], "tx")).toEqual(check.rows);
      const log = "select space_id,chunk_id from vector_log order by seq";
      expect(await driver.write("all", log, [], "tx"), fixture.name).toEqual(await runtime.all(sqlite, log));
    } finally {
      await runtime.exec(sqlite, "rollback to fixture;release fixture");
      await command(driver, "rollback");
    }
  }
  for (const sql of cases[0].seed) await run(db, sql);
  await expect(run(db, "update sources set title=null where id='source-a'")).rejects.toMatchObject({ category: "not-null" });
  expect(await driver.native("select @omem_update_of as v", [])).toEqual([{ v: null }]);
  await run(db, "update sources set title=title where id='source-a'");
  expect(await one(db, "select count(*) as n from change_log where entity_id='source-a'")).toEqual({ n: 2 });
  expect(await all(db, `insert into chunks(source_id,space_id,ord,kind,line_start,line_end,text)
    values('source-a','space-a',0,'text',1,1,'a') returning id,text`)).toMatchObject([{ id: expect.any(Number), text: "a" }]);
  await driver.native(`insert into chunks(source_id,space_id,ord,kind,line_start,line_end,text)
    with recursive n(i) as (select 1 union all select i+1 from n where i<500)
    select 'source-a','space-a',i,'text',1,1,repeat('x',i) from n`);
  await driver.native(`insert into runs(id,kind,created_at) select concat('r',ord),'code',concat('2026-',1000+ord) from chunks`);
  for (const [sql, arg, key] of [
    ["select id from chunks where id=?", 30, "PRIMARY"],
    ["select id from chunks where length(text)=?", 31, "chunks_text_head"],
    ["select id from runs where created_at=?", "2026-1100", "runs_insights"],
  ] as const) {
    const plan = await all(db, "explain format=traditional " + sql, arg);
    expect(plan, sql).toContainEqual(expect.objectContaining({ key }));
  }
  const ids = "select id from chunks order by id";
  for await (const row of iterate(db, ids)) { expect(row.id).toBeGreaterThan(0); break; }
  const rows = [];
  for await (const row of iterate(db, ids)) rows.push(row);
  expect(rows).toEqual(await all(db, ids));
  const prepared = async () => Number((await driver.native("show global status like 'Prepared_stmt_count'", []))[0].Value);
  for (let i = 0; i < 300; i++) await driver.native(`select ${i} as n`, []);
  const before = await prepared();
  expect(before).toBeGreaterThan(0);
  for (let i = 300; i < 400; i++) await driver.native(`select ${i} as n`, []);
  // mysql2 closes the evicted ones without waiting: one or two may still be on their way.
  expect(Math.abs(await prepared() - before)).toBeLessThan(10);
}

it.skipIf(!tools)("MySQL 初始化恢复、升级续跑、写入对照、触发器、索引和异步连接", async () => {
  await withMysql(tools!, async server => {
    const dir = process.env.OMEM_MYSQL_DRIVER_DIR ?? join(server.dir, "driver");
    if (!process.env.OMEM_MYSQL_DRIVER_DIR) installDriver(dir, { manifest: mysqlManifest });
    const options = { dir, connection: server.connection };
    server.mysql("create user 'example'@'localhost' identified by '" + server.connection.password + "'; grant select on omem.* to 'example'@'localhost'");
    const connection = { ...server.connection, user: "example", serverPublicKey: readFileSync(join(server.dir, "data", "public_key.pem")) };
    const limited = new MysqlDriver({ dir, connection });
    try {
      const { problems } = await checkMysql(limited);
      expect(problems.join()).toMatch(/CREATE ROUTINE.*TRIGGER.*log_bin_trust_function_creators/);
    } finally { await limited.close(); }
    const driver = new MysqlDriver(options), other = new MysqlDriver(options);
    const db = sqlDriverDb(driver), { db: sqlite } = await runtime.sqliteTestApp();
    try {
      expect(dbBackend(db)).toBe("mysql");
      await install(server, driver);
      await runtime.dbTurn(async () => {
        await compare(db, sqlite);
        await valuesAndPlans(driver, db, sqlite);
      });
      await concurrent(driver, other);
      await connectionFailures(new MysqlDriver({ ...options, deadlineMillis: 500 }), "select sleep(1)", "select connection_id() as pid",
        async id => server.mysql("kill " + id));
    } finally { await driver.close(); await other.close(); sqlite.close(); }
  }, true);
}, 60000);
