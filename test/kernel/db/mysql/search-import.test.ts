import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findMysql, startMysql } from "../../../../scripts/sql-mysql-check.ts";
import { freeLoopbackPort } from "../../../../scripts/sql-temp-server.ts";
import { checkUpgraded, mysqlBefore, oldLibrary } from "../../../context/search/rows/old-tables.ts";
import { sqliteTestApp } from "../../../helpers.ts";
import { structure } from "../../../mysql-test-db.ts";
import { App } from "../../../../src/core/app.ts";
import { dbTurn, exec, openSqliteFile, mysqlRows, one, run, sqlDriverDb, tx } from "../../../../src/core/db.ts";
import { sqliteRun } from "../../../../src/kernel/db/sync.ts";
import { setModulesForTests } from "../../../../src/kernel/modules/host.ts";
import { databaseSchema } from "../../../../src/kernel/db/sql-driver/config.ts";
import { installDriver, mysqlManifest } from "../../../../src/kernel/db/sql-driver/dependencies.ts";
import { importSqlite, ImportStopped } from "../../../../src/kernel/db/sql-driver/import-sqlite.ts";
import { initMysql, migrateMysql } from "../../../../src/kernel/db/sql-driver/mysql-schema.ts";
import { mysqlDriver } from "../../../../src/kernel/db/sql-driver/open.ts";
import { requiredVersion, schemaDir } from "../../../../src/kernel/db/sql-driver/schema.ts";
import { reindexReqs } from "../../../../src/context/items/work/requirements.ts";
import { remember } from "../../../../src/context/memory/store.ts";
import { importText } from "../../../../src/context/sources/import.ts";
import { textIndex, type TextIndex } from "../../../../src/context/search/text-index.ts";
import { closeReadProcess, ReadProcess, SearchTimeout } from "../../../../src/context/search/read-process.ts";
import { nextChunks } from "../../../../src/context/search/vectors/chunk-backlog.ts";
import { Refused } from "../../../../src/context/search/vectors/encode-refused.ts";
import { pack } from "../../../../src/context/search/vectors/vector-codec.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";

const tools = findMysql();
describe.skipIf(!tools)("MySQL 搬入与检索", () => {
  let server: Awaited<ReturnType<typeof startMysql>>, driver: ReturnType<typeof mysqlDriver>, app: App, index: TextIndex;
  const vector = new Float32Array([1, 0, 0, 0]), bytes = pack(vector);
  let chunk: number, memory: string, page: string, row: string;
  beforeAll(async () => {
    server = await startMysql(tools!);
    const dir = process.env.OMEM_MYSQL_DRIVER_DIR ?? join(server.dir, "driver");
    if (!process.env.OMEM_MYSQL_DRIVER_DIR) installDriver(dir, { manifest: mysqlManifest });
    const { password, ...mysql } = server.connection;
    vi.stubEnv("OMEM_SQL_DRIVER_DIR", dir);
    vi.stubEnv("OMEM_MYSQL_PASSWORD", password);
    const src = await sqliteTestApp();
    const { home, config, db } = src;
    config.port = await freeLoopbackPort();
    config.database = databaseSchema.parse({ backend: "mysql", mysql });
    const initial = mysqlDriver(home, config);
    try { await initMysql(initial); } finally { await initial.close(); }
    const source = await importText(src, "personal", { title: "说明", text: "操作步骤" });
    chunk = (await one<{ id: number }>(db, "select id from chunks where source_id=?", source.id))!.id;
    await run(db, "update chunks set embedding=? where id=?", bytes, chunk);
    memory = (await remember(src, { spaceId: "personal", kind: "fact", content: "报销 payment", asks: ["怎么报销"], createdBy: "user" })).id;
    // 向量有两种存法：压过的，和以前按浮点数原样存的。
    await run(db, "update search_rows set embedding=? where item=? and part='ask'", new Uint8Array(vector.buffer), memory);
    await run(db, "update search_rows set embedding=? where item=? and part='body'", bytes, memory);
    await writePage(src, "personal", "expense", { meta: { title: "差旅" }, body: "报销" }, { commit: false });
    page = (await one<{ id: string }>(db, "select id from pages where slug='expense'"))!.id;
    await run(db, "update search_rows set embedding=? where item=? and part='body'", bytes, page);
    await exec(db, `insert into req_nodes(id,space_id,kind,title,created_at,updated_at) values ('r','personal','feature','结算','1','1');
      insert into audit_events(id,at,actor,action,target,detail) values (900,'1','test','x','t','{}'),(901,'1','test','x','t','{}');
      delete from audit_events where id=901;`);
    await reindexReqs(src, ["r"]);
    await run(db, "insert into kv(key,value) values (?,cast(x'ff' as text))", "长".repeat(192));
    await run(db, "insert into audit_events(at,actor,action,target,detail) values ('1','test',?,'t','bad')", "x".repeat(192));
    await expect(importSqlite({ home, config })).rejects.toThrow(/audit_events.action.*rowid=.*[\s\S]+audit_events.detail.*JSON[\s\S]+kv.key.*191[\s\S]+kv.value.*UTF-8/);
    expect(server.mysql("select count(*) from memories").stdout.trim()).toBe("0");
    await exec(db, "delete from kv where length(key)>191; delete from audit_events where id>900");
    db.close();
    const other = mysqlDriver(home, config);
    try {
      await other.native("select 1", []);
      await expect(importSqlite({ home, config })).rejects.toThrow(/还有别的连接/);
    } finally { await other.close(); }
    // 模块的结构版本是建库时记下的，不算已有数据，也不从源库搬。源库的模块没升到这一版时，表结构对不上，不能搬。
    // 现在没有模块自带迁移，用一个替身。
    server.mysql("insert into omem_module_versions(module,version,updated_at) values ('fixture',2,'建库的时间')");
    const versions = () => server.mysql("select module,version from omem_module_versions order by module").stdout;
    const installed = versions();
    expect(installed).toContain("fixture\t");
    const older = openSqliteFile(join(home, "omem.db"));
    sqliteRun(older, "insert into omem_module_versions(module,version,updated_at) values ('fixture',1,'源库的时间')");
    setModulesForTests([{ id: "fixture", label: "测试模块", migrations: ["select 1;", "select 1;"] }]);
    try { await expect(importSqlite({ home, config })).rejects.toThrow(/模块 fixture 的结构版本是 1.*打开一次/); }
    finally { setModulesForTests(null); }
    sqliteRun(older, "update omem_module_versions set version=2 where module='fixture'");
    older.close();
    const stop = new AbortController();
    await expect(importSqlite({ home, config, signal: stop.signal, onBatch: table => {
      if (table === "audit_events") stop.abort();
    } })).rejects.toBeInstanceOf(ImportStopped);
    server.mysql(`delete from audit_events where id=900;
      set foreign_key_checks=0;
      insert into chunks(id,source_id,space_id,ord,kind,line_start,line_end,text) values (999,'missing','personal',1,'doc',1,1,'孤行')`);
    await expect(importSqlite({ home, config })).rejects.toThrow(/audit_events：SQLite[\s\S]+chunks.*找不到 sources/);
    const text = new AbortController();
    await expect(importSqlite({ home, config, restart: true, signal: text.signal, log: line => {
      if (line.includes("正在建 row")) text.abort();
    } })).rejects.toBeInstanceOf(ImportStopped);
    const report = await importSqlite({ home, config });
    expect(report.check?.ok).toBe(true);
    expect(report.textIndex?.done).toBe(true);
    expect(report.skipped.source.map(t => t.table)).toContain("omem_module_versions");
    expect(versions()).toBe(installed);
    expect(server.mysql("select count(*) from omem_module_versions where updated_at='源库的时间'").stdout.trim()).toBe("0");
    await expect(importSqlite({ home, config })).rejects.toThrow(/已经有数据/);
    driver = mysqlDriver(home, config);
    app = new App(home, config, sqlDriverDb(driver));
    index = await textIndex(app);
    row = String((await one<{ id: number }>(app.db, "select id from search_rows where item=? and part='body'", memory))!.id);
  }, 90000);

  afterAll(async () => {
    await driver?.close();
    await server?.stop();
    vi.unstubAllEnvs();
  });

  const find = (word: string) => index.query("row", { terms: [word], limit: 1, visibility: { rowKinds: ["memory"] } });
  it("按源计数继续分配自增值，片段和每一类内容的全文都能查到", async () => {
    expect((await run(app.db, "insert into audit_events(at,actor,action,target,detail) values ('1','test','x','t','{}')")).lastInsertRowid).toBe(903);
    expect((await index.query("chunk", { terms: ["步骤"], limit: 1 }))[0]?.id).toBe(String(chunk));
    for (const [kind, word, item] of [["pages", "差旅", page], ["memory", "payment", memory], ["requirements", "结算", "r"]] as const)
      expect((await index.query("row", { terms: [word], limit: 1, visibility: { rowKinds: [kind] } }))[0]?.data).toMatchObject({ kind, item });
  });
  const put = async (...terms: string[]) => index.put("row", [{ id: row, spaceId: "personal", titleTerms: [], bodyTerms: terms }]);
  it("单字、双字、英文停用词都能命中", async () => {
    await put("字", "短词", "a", "the");
    for (const word of ["字", "短词", "a", "the"]) expect((await find(word))[0]?.id).toBe(row);
  });
  it("转义词字符，按前缀在内的 84 字符截断", async () => {
    await put("é_$", "长".repeat(100));
    expect(await find("é_$")).toHaveLength(1);
    expect(await find("长".repeat(82))).toHaveLength(1);
    expect(await find("长".repeat(81))).toHaveLength(0);
  });
  it("布尔操作符按字面查，不能组成表达式", async () => {
    const word = '+-*"()~@<>';
    await put(word, "abc");
    expect(await find(word)).toHaveLength(1);
    expect(await find("+abc")).toHaveLength(0);
  });
  it("提交后可见，回滚和删除同步更新计数", async () => {
    await tx(app.db, async () => {
      await put("交付");
      expect(await find("交付")).toHaveLength(0);
    });
    expect(await find("交付")).toHaveLength(1);
    await expect(tx(app.db, async () => { await index.remove("row", [row]); throw new Error("撤回"); })).rejects.toThrow("撤回");
    expect(await find("交付")).toHaveLength(1);
    // 回滚以后 InnoDB 以为表里一行也没有，相关度是无穷大。标题和正文都命中时两个相加。
    await index.put("row", [{ id: row, spaceId: "personal", titleTerms: ["交付"], bodyTerms: ["交付"] }]);
    await expect(tx(app.db, async () => { await index.remove("row", [row]); throw new Error("撤回"); })).rejects.toThrow("撤回");
    expect(await find("交付")).toHaveLength(1);
    await index.remove("row", [row]);
    expect(await find("交付")).toHaveLength(0);
    await index.rebuild("row");
  });
  it("超过两百个高分候选时先过滤空间、历史和限定的条目", async () => {
    await mysqlRows(app.db, `insert into search_rows(id,kind,item,part,space_id,live,at,version,title,text)
      with recursive seq(n) as (select 1 union all select n+1 from seq where n<205)
      select 1000+n,'memory',concat('m',n),'body',if(n<203,'other','personal'),if(n=203,0,1),'1','1','','报销' from seq`);
    await index.put("row", Array.from({ length: 205 }, (_, i) => ({ id: String(1001 + i), spaceId: i < 202 ? "other" : "personal", titleTerms: ["报销", "报销"], bodyTerms: [] })));
    const hits = await index.query("row", { terms: ["报销"], spaces: ["personal"], visibility: { rowKinds: ["memory"], among: { sql: "select id from memories where space_id=? and id not in (select value from json_each(?))", params: ["personal", '["另一条"]'] } }, limit: 1 });
    expect(hits.map(h => h.data.item)).toEqual([memory]);
    expect(await index.query("row", { terms: ["报销"], spaces: ["other"], limit: 300 })).toHaveLength(202);
  });
  it("一类材料都不要时，点名留下的那几份照样找得到", async () => {
    const { source_id: source } = (await one<{ source_id: string }>(app.db, "select source_id from chunks where id=?", chunk))!;
    const left = (keep: string[]) => index.query("chunk", { terms: ["步骤"], limit: 1, visibility: { skip: [{ kind: "note", keep }] } });
    expect(await left([source])).toHaveLength(1);
    expect(await left(["另一份"])).toHaveLength(0);
  });
  it("一个空间的积压先算新写的，另留一份给最旧的", async () => {
    await driver.native(`insert into chunks(source_id,space_id,ord,kind,line_start,line_end,text)
      with recursive seq(n) as (select 1 union all select n+1 from seq where n<200)
      select c.source_id,c.space_id,n,'window',1,1,'' from seq join chunks c on c.id=${chunk}`);
    const waiting = (await driver.native("select id from chunks where embedding is null order by id", [])).map(r => r.id);
    const next = (await nextChunks(app, 32, new Refused())).map(r => r.id).sort((a, b) => a - b);
    expect(next).toEqual([...waiting.slice(0, 4), ...waiting.slice(-28)]);
    await driver.native("delete from chunks where embedding is null");
  });
  it("别处正占着写入的这一轮时，照样能查全文", async () => {
    let release = () => {};
    const writing = dbTurn(async () => {
      await one(app.db, "select 1");
      await new Promise<void>(go => { release = go; });
    });
    try { expect(await find("报销")).toHaveLength(1); }
    finally { release(); await writing; }
  });
  it("只读进程按字节取向量，同一进程超时后可继续查", async () => {
    const worker = new ReadProcess(JSON.stringify({ home: app.home, database: app.config.database }));
    const sql = (sql: string, ms = 30000) => worker.request({ op: "sql", sql, params: [] }, ms);
    try {
      expect(await sql("select embedding from chunks where embedding is not null")).toEqual([{ embedding: bytes }]);
      await expect(sql("delete from memories")).rejects.toThrow();
      const pid = worker.pid;
      // 不用 sleep()：它被服务器打断时可能照常返回 1，不报错。
      const all = "information_schema.collations";
      await expect(sql(`select count(*) from ${all} a, ${all} b, ${all} c, ${all} d`, 100)).rejects.toBeInstanceOf(SearchTimeout);
      const spaces = ["personal"], near = expect.closeTo(1, 5);
      expect(await worker.request({ op: "near-rows", vector, query: { spaces, lanes: [
        { kinds: ["pages", "memory"], parts: ["title", "body"], limit: 2 }, { kinds: ["pages", "memory"], parts: ["ask"], limit: 2 },
      ] } }, 30000)).toMatchObject([[{ item: memory, part: "body", score: near }, { item: page, part: "body", score: near }], [{ item: memory, part: "ask", text: "怎么报销", score: near }]]);
      expect(worker.pid).toBe(pid);
      expect(await worker.request({ op: "near-rows", vector, query: {
        lanes: [{ kinds: ["pages", "memory"], parts: ["body", "ask"], limit: 5 }], among: { sql: "select id from memories where id=?", params: [memory] }, floor: 0.8,
      } })).toMatchObject([[{ kind: "memory", item: memory, score: near }]]);
      expect(await worker.request({ op: "vector", query: "", vector, config: app.config, spaces, limit: 2 }, 30000)).toMatchObject([{ chunkId: chunk }]);
    } finally { worker.stop(); }
  }, 60000);
  // 放在最后：前面的表和数据都改掉了。
  it("并成一份索引的那两版：向量都搬过来，搬到一半断了接着搬，不搬成两份", async () => {
    for (const table of ["memories", "pages", "req_nodes"]) await driver.native(`delete from ${table}`);
    const installed = await structure(driver), dir = join(server.dir, "migrations");
    for (const sql of [...mysqlBefore, ...oldLibrary("x'0000803f00000000'"), "update omem_schema_version set version=345"]) await driver.native(sql);
    const write = (name: string, sql: string) => writeFileSync(join(dir, name), sql);
    // 每版建了几样、搬完数据以后做什么。
    const versions = [["346-search-rows.sql", 1, 'create table "rows_text"'], ["347-findings-and-uses.sql", 0, "alter table"]] as const;
    const script = (name: string) => readFileSync(join(schemaDir("mysql"), "migrations", name), "utf8");
    mkdirSync(dir);
    for (const [name] of versions) write(name, script(name));
    // 这以后的版本，新装的库里已经有了。
    for (let version = 348; version <= requiredVersion(); version++) write(`${version}-later.sql`, "select 1;");
    for (const [name, made, next] of versions) {
      write(name, script(name).slice(0, script(name).indexOf(next)) + "select 1 from absent;");
      await expect(migrateMysql(driver, server.dir)).rejects.toMatchObject({ errno: 1146 });
      // 搬数据的两句做完了，还没来得及记下。
      await driver.native(`delete from omem_schema_progress where version=${parseInt(name)} and step>${made}`);
      write(name, script(name));
    }
    expect((await migrateMysql(driver, server.dir)).applied[0]).toBe(versions[1][0]);
    expect(await structure(driver)).toBe(installed);
    expect(await driver.native("select distinct kind as k from text_df", [])).toEqual([{ k: "chunk" }]);
    try { await checkUpgraded(app); } finally { closeReadProcess(app); }
  }, 60000);
});
