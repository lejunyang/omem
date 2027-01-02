import { seqFilter } from "../../../src/core/seq.ts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { App } from "../../../src/core/app.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { all, dbBackend, dbThreads, inTx, migrations, one, openDb, run, SCHEMA_VERSION, sqliteAll, SqliteOnlyError, tx, type Db } from "../../../src/core/db.ts";
import { databaseTarget } from "../../../src/kernel/db/database.ts";
import { ensurePersonalSpace, createSpace, spaceContent } from "../../../src/core/spaces.ts";
import { closeReadProcess } from "../../../src/context/search/read-process.ts";
import { postgresTextSwitch } from "../../../src/context/search/postgres/postgres-text-switch.ts";
import { refTables } from "../../../src/context/sources/links/duplicates.ts";
import { postgresDriver } from "../../../src/kernel/db/sql-driver/open.ts";
import { initPostgres } from "../../../src/kernel/db/sql-driver/setup.ts";
import { baselineModuleVersions, baselineVersion, initSchema, migrateSchema, migrationPath, missingMigrationScripts, POSTGRES_FIRST_VERSION, POSTGRES_SEED, readSchemaState, schemaDir, MIGRATION_GENERATOR } from "../../../src/kernel/db/sql-driver/schema.ts";
import { importText } from "../../../src/context/sources/import.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { remember, getMemory } from "../../../src/context/memory/store.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { queryText } from "../../../src/context/search/text-query.ts";
import { queryTerms } from "../../../src/context/search/tokenize.ts";
import { readProcessPids } from "../../../src/context/search/read-process.ts";
import { queryBrowserSkills, queryBrowserSources, type BrowserContextScope } from "../../../src/context/search/browser/browser-context-query.ts";
import { knowledgeQuery } from "../../../src/context/wiki/miss-leads.ts";
import { holdSnapshot } from "../../../src/kernel/peers/pull-held.ts";
import { MemoryIndex } from "../../../src/context/search/vectors/vectors.ts";
import { pack } from "../../../src/context/search/vectors/vector-codec.ts";
import { generateMigration } from "../../../scripts/sql-pg-migration.ts";
import { checkUpgraded, oldLibrary, postgresBefore, postgresShape, sinceRows } from "../../context/search/rows/old-tables.ts";
import { rested } from "../../helpers.ts";
import { postgresSkipReason, startPostgres, type TestPostgres } from "../../postgres-instance.ts";

// No PostgreSQL needed: what keeps the PostgreSQL structure in step with the SQLite migrations.
describe("PostgreSQL structure versions", () => {
  it("has the baseline at the current SQLite version and an upgrade script for every later migration", () => {
    expect(baselineVersion(), "schema/postgres/baseline.sql 落后于 SQLite 结构版本：运行 node scripts/sql-pg-schema.ts").toBe(SCHEMA_VERSION);
    const missing = missingMigrationScripts();
    expect(missing, `缺 PostgreSQL 升级脚本：${missing.map(v => `${MIGRATION_GENERATOR} ${v}`).join("；")}，补完 TODO 后提交 schema/postgres/migrations/`).toEqual([]);
    expect(POSTGRES_FIRST_VERSION).toBeLessThanOrEqual(SCHEMA_VERSION);
  });
  it("reports the missing version even if a later script exists", () => {
    const dir = mkdtempSync(join(tmpdir(), "omem-pg-gap-"));
    try {
      const first = POSTGRES_FIRST_VERSION + 1;
      expect(missingMigrationScripts(dir, first)).toEqual([first]);
      mkdirSync(join(dir, "migrations"));
      writeFileSync(migrationPath(first + 1, dir), "select 2;");
      expect(missingMigrationScripts(dir, first + 1)).toEqual([first]);
      writeFileSync(migrationPath(first, dir), "select 1;");
      expect(missingMigrationScripts(dir, first + 1)).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("seeds the rows a freshly migrated SQLite file starts with", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omem-pg-seed-"));
    const db = openDb(join(dir, "fresh.sqlite"));
    try {
      const tables = await seqFilter((await sqliteAll<{ name: string }>(db, "select name from pragma_table_list where schema='main' and type='table' and name not like 'sqlite_%'")).map(r => r.name), async name => (await one<{ n: number }>(db, `select count(*) n from "${name}"`))!.n > 0);
      expect(tables.sort()).toEqual(["kv", "users"]);
      const modules = Object.fromEntries(Object.entries(baselineModuleVersions()).filter(([, version]) => version > 0));
      expect(Object.fromEntries((await all<{ module: string; version: number }>(db,
        "select module, version from omem_module_versions")).map(m => [m.module, m.version]))).toEqual(modules);
      expect((await all(db, "select id from users")).map(r => r.id)).toEqual(["owner"]);
      expect((await all(db, "select key from kv order by key")).map(r => r.key)).toEqual(["item_expiry_since"]);
      expect(POSTGRES_SEED).toContain("'owner'");
      expect(POSTGRES_SEED).toContain("'item_expiry_since'");
      expect(POSTGRES_SEED).not.toContain("'asks_fts_cursor'");
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("derives an upgrade script from two generated structures and the translated data statements", async () => {
    const chain = migrations as string[];
    chain.push("alter table session_cleanup add column note text; update session_cleanup set attempts = 0 where note is null;");
    try {
      const { sql, manual } = await generateMigration(SCHEMA_VERSION + 1);
      expect(manual).toEqual([]);
      expect(sql).toContain('alter table "session_cleanup" add column "note" text;');
      expect(sql).toMatch(/update session_cleanup set attempts = 0/);
    } finally { chain.pop(); }
  }, 60000);
});

const reason = postgresSkipReason(), driverDir = process.env.OMEM_SQL_DRIVER_DIR ?? "";
if (reason) console.log(`跳过 PostgreSQL 服务入口测试：${reason}`);
describe.skipIf(!!reason)("service entry on PostgreSQL", () => {
  let pg: TestPostgres;
  const db = { entry: "", spare: "", browser: "" };
  const homes: string[] = [], apps: App[] = [];
  const config = (database: string, extra: Record<string, unknown> = {}) => ({ backend: "postgres", postgres: { ...pg.connection, database, connectionTimeoutMillis: 3000, ...extra } });
  const home = (database: string, extra: Record<string, unknown> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "omem-pg-home-")); homes.push(dir);
    writeFileSync(join(dir, "config.json"), JSON.stringify({ database: config(database, extra), embeddings: { provider: "none" } }));
    return dir;
  };
  const open = async (dir: string) => { const app = await App.open(dir); apps.push(app); return app; };
  let main: App, mainHome: string;
  beforeAll(async () => {
    pg = await startPostgres();
    if (pg.password) vi.stubEnv("OMEM_POSTGRES_PASSWORD", pg.password);
    for (const name of ["entry", "spare", "browser"] as const) db[name] = pg.createDatabase(name);
  }, 120000);
  afterAll(() => {
    for (const app of apps) { closeReadProcess(app); if (app.db.isOpen) app.db.close(); }
    pg?.stop();
    vi.unstubAllEnvs();
    for (const dir of homes) rmSync(dir, { recursive: true, force: true });
  }, 60000);

  it("refuses to start without the driver, the server or the tables, and never falls back to SQLite", async () => {
    const empty = home(db.entry);
    await expect(() => App.open(empty)).rejects.toThrow(/PostgreSQL 库是空的.*omem setup database --init.*不会改用 SQLite/);
    const port = pg.connection.port ?? 5432, closed = home(db.entry, { port: port === 65535 ? 1 : port + 1 });
    await expect(() => App.open(closed)).rejects.toThrow(/连不上 PostgreSQL.*omem setup database --check/);
    vi.stubEnv("OMEM_SQL_DRIVER_DIR", join(empty, "missing-driver"));
    try { await expect(() => App.open(empty)).rejects.toThrow(/驱动依赖没有装好.*omem setup database --install-driver/); }
    finally { vi.stubEnv("OMEM_SQL_DRIVER_DIR", driverDir); }
    for (const dir of [empty, closed]) expect(existsSync(join(dir, "omem.db"))).toBe(false);
  }, 60000);

  it("initializes an empty database once, then the service opens it", async () => {
    mainHome = home(db.entry);
    const result = await initPostgres(loadConfig(mainHome), mainHome);
    expect(result).toMatchObject({ version: SCHEMA_VERSION, ranking: { ranking: "bm25" } });
    await expect(() => initPostgres(loadConfig(mainHome), mainHome)).rejects.toThrow(/已经初始化过/);
    main = await open(mainHome);
    expect(dbBackend(main.db)).toBe("postgres");
    await ensurePersonalSpace(main);
    expect((await all(main.db, "select id from users")).map(r => r.id)).toEqual(["owner"]);
    expect((await all(main.db, "select key from kv where key in ('asks_fts_cursor','item_expiry_since') order by key")).map(r => r.key)).toEqual(["item_expiry_since"]);
    expect(await one(main.db, "select id from spaces where id='personal'")).toEqual({ id: "personal" });
    expect(await one(main.db, "select active, building from text_index_state")).toEqual({ active: "bm25", building: null });
    // A database with tables but no version record is not taken over.
    pg.psql("create table stray(id integer)", db.spare);
    const spare = home(db.spare);
    await expect(() => App.open(spare)).rejects.toThrow(/已有 1 张表，但没有 omem 的结构版本记录/);
    await expect(() => initPostgres(loadConfig(spare), spare)).rejects.toThrow(/不是空的/);
    pg.psql("drop table stray", db.spare);
  }, 120000);

  it("慢查询时定时器和其他读照常执行，写事务不挡住独立的读", async () => {
    const db = main.db;
    let last = performance.now(), longest = 0, ticks = 0;
    const tick = () => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
      ticks++;
    };
    const timer = setInterval(tick, 10);
    try {
      const order: string[] = [];
      const slow = one(db, "select pg_sleep(1)").then(() => order.push("slow"));
      await new Promise(resolve => setTimeout(resolve, 50));
      await one(db, "select 1 as n").then(() => order.push("fast"));
      await slow;
      tick();
      expect(order).toEqual(["fast", "slow"]);
      expect(ticks).toBeGreaterThan(10);
      expect(longest).toBeLessThan(100);
    } finally { clearInterval(timer); }

    const slowReads = [1, 2, 3].map(() => one(db, "select pg_sleep(1)"));
    await one(db, "select 1 as n");
    expect(dbThreads(db)!.queued().readers).toHaveLength(4);
    await Promise.all(slowReads);

    // The reader starts outside the writer's turn. It sees only committed rows.
    let inserted!: () => void;
    const ready = new Promise<void>(resolve => { inserted = resolve; });
    const writer = tx(db, async () => {
      await run(db, "insert into kv(key,value) values('pg-open-write','pending')");
      inserted();
      await one(db, "select pg_sleep(0.5)");
    });
    await ready;
    const before = await one(db, "select value from kv where key='pg-open-write'");
    await writer;
    expect(before).toBeUndefined();
    expect(await one(db, "select value from kv where key='pg-open-write'")).toEqual({ value: "pending" });
  });

  it("逐版提交，失败只回滚该版，两个升级者读到同一版本时只执行一次", async () => {
    const dir = home(db.spare), settings = loadConfig(dir);
    const driver = postgresDriver(dir, settings), other = postgresDriver(dir, settings);
    const base = SCHEMA_VERSION, first = base + 1, second = base + 2;
    mkdirSync(join(dir, "migrations"));
    copyFileSync(join(schemaDir(), "compat.sql"), join(dir, "compat.sql"));
    writeFileSync(migrationPath(first, dir), "create table probe(n integer); insert into probe values (1);");
    const update = "update probe set n = n + 1;";
    writeFileSync(migrationPath(second, dir), update + " insert into missing_table values (1);");
    try {
      await initSchema(driver, "ts_rank");
      const versions = async () => (await driver.native("select version from omem_schema_migrations order by version")).map(row => row.version);
      await expect(() => migrateSchema(driver, { dir, required: second })).rejects.toThrow(/missing_table/);
      expect(await readSchemaState(driver)).toMatchObject({ version: first, baselineVersion: base });
      expect(await versions()).toEqual([first]);
      expect(await driver.native("select n from probe")).toEqual([{ n: 1 }]);

      writeFileSync(migrationPath(second, dir), update);
      // 两处都读到第一版。让另一处先拿锁并提交，再让这一处继续取锁。
      const nativeScript = driver.nativeScript.bind(driver);
      vi.spyOn(driver, "nativeScript").mockImplementationOnce(async sql => {
        expect(await migrateSchema(other, { dir, required: second })).toEqual({ from: first, to: second, applied: [second] });
        await nativeScript(sql);
      });
      expect(await migrateSchema(driver, { dir, required: second })).toEqual({ from: first, to: second, applied: [] });
      expect(await readSchemaState(driver)).toMatchObject({ version: second, baselineVersion: base });
      expect(await versions()).toEqual([first, second]);
      expect(await driver.native("select n from probe")).toEqual([{ n: 2 }]);
    } finally { await driver.close(); await other.close(); }
  }, 120000);

  it("writes and reads through the SQL entry: sources, memories, runs, full text, rollback", async () => {
    const source = await importText(main, "personal", { title: "退款审批流程", text: "退款审批需要财务复核，超过五千元还要主管签字。" });
    expect(Number((await one<{ n: number }>(main.db, "select count(*) n from chunks where source_id=?", source.id))!.n)).toBeGreaterThan(0);
    const memory = await remember(main, { spaceId: "personal", kind: "experience", content: "退款超过五千元找主管签字", createdBy: "user" });
    expect((await getMemory(main, memory.id)).content).toBe("退款超过五千元找主管签字");
    const runRow = await createRun(main, { userId: "owner", kind: "ask", spaceId: "personal", title: "退款怎么审批" });
    expect(await one(main.db, "select title, status from runs where id=?", runRow.id)).toMatchObject({ title: "退款怎么审批" });
    // The full-text query goes through the search process, which opens its own PostgreSQL connection.
    const chunks = await queryText(main, "pg-entry", "chunk", { terms: queryTerms("退款审批"), spaces: ["personal"], limit: 5 });
    expect(chunks.map(c => c.data.source_id)).toContain(source.id);
    const memories = await queryText(main, "pg-entry", "row", { terms: queryTerms("主管签字"), spaces: ["personal"], limit: 5, visibility: { rowKinds: ["memory"] } });
    expect(memories.map(m => m.data.item)).toContain(memory.id);
    expect(readProcessPids(main).map(p => p.lane)).toContain("sql");
    expect(Number((await one<{ n: number }>(main.db, "select count(*) n from pg_stat_activity where datname = current_database()"))!.n)).toBeGreaterThanOrEqual(2);
    await expect(() => tx(main.db, async () => {
      expect(inTx(main.db)).toBe(true);
      await run(main.db, "insert into kv(key, value) values('pg-entry-rollback', '1')");
      throw new Error("回滚");
    })).rejects.toThrow("回滚");
    expect(inTx(main.db)).toBe(false);
    expect(await one(main.db, "select 1 from kv where key='pg-entry-rollback'")).toBeUndefined();
  }, 120000);

  it("runs the file-reference worker on its own connection", async () => {
    const code = await new Promise<number>((resolve, reject) => {
      const worker = new Worker(new URL("../../../src/kernel/db/file-refs-worker.ts", import.meta.url), { workerData: databaseTarget(main) });
      worker.once("error", reject); worker.once("exit", resolve);
    });
    expect(code).toBe(0);
  }, 60000);

  it("keeps vectors in chunks.embedding and loads them into the in-memory index", async () => {
    const source = await importText(main, "personal", { title: "向量样例", text: "只用来检查向量列" });
    const id = Number((await one<{ id: number }>(main.db, "select id from chunks where source_id=? order by id limit 1", source.id))!.id);
    const vector = new Float32Array([1, 0, 0, 0]);
    await run(main.db, "update chunks set embedding=? where id=?", pack(vector), id);
    expect(Number((await one<{ n: number }>(main.db, "select count(*) n from vector_log where chunk_id=?", id))!.n)).toBeGreaterThan(0);
    const index = new MemoryIndex();
    await index.prepare(main, ["personal"]);
    expect((await index.search(main, vector, ["personal"], 3)).map(h => h.chunkId)).toContain(id);
  }, 60000);

  it("refuses SQLite-file features with a reason instead of an SQL error", async () => {
    await expect(() => sqliteAll(main.db, "pragma table_list")).rejects.toThrow(SqliteOnlyError);
    await expect(holdSnapshot(main, "", "", { selection: { parts: [] } })).rejects.toThrow(/设备间拉取.*只在 SQLite 数据库上可用/);
    await expect((() => run(main.db, "select 1"))()).resolves.not.toThrow();
    // Catalogue reads (sqlite_master, pragma table_info) go through the compatibility functions.
    expect((await spaceContent(main, "personal")).map(c => c.table)).toContain("sources");
    expect(await refTables(main)).toContain("page_cites");
    expect(Number((await all<{ x: number }>(main.db, "select miss_knowledge_query(?) x", "退款怎么审批"))[0].x)).toBe(knowledgeQuery("退款怎么审批") ? 1 : 0);
    expect(Number((await all<{ x: number }>(main.db, "select miss_knowledge_query(?) x", "report.pdf"))[0].x)).toBe(knowledgeQuery("report.pdf") ? 1 : 0);
  });

  it("checks the structure version at start and upgrades with the scripts", async () => {
    main.db.close();
    pg.psql(`update omem_schema_version set version = ${SCHEMA_VERSION - 1}`, db.entry);
    await expect(() => App.open(mainHome)).rejects.toThrow(new RegExp(`结构版本是 ${SCHEMA_VERSION - 1}，这一版 omem 需要 ${SCHEMA_VERSION}.*omem setup database --migrate`));
    const dir = mkdtempSync(join(tmpdir(), "omem-pg-scripts-")); homes.push(dir);
    mkdirSync(join(dir, "migrations"));
    copyFileSync(join(schemaDir(), "compat.sql"), join(dir, "compat.sql"));
    const bare = postgresDriver(mainHome, loadConfig(mainHome));
    try { await expect(() => migrateSchema(bare, { dir })).rejects.toThrow(/缺少 PostgreSQL 升级脚本/); } finally { await bare.close(); }
    writeFileSync(migrationPath(SCHEMA_VERSION, dir), "begin;\ncreate table pg_entry_probe(id integer);\ncommit;\n");
    // A database from an older release: a compat function this one added is missing, another has an old body.
    pg.psql("drop function omem_compat.truth(text); create or replace function omem_compat.now_ms() returns text language sql stable as $$ select 'old' $$;", db.entry);
    const driver = postgresDriver(mainHome, loadConfig(mainHome));
    try {
      expect(await migrateSchema(driver, { dir })).toEqual({ from: SCHEMA_VERSION - 1, to: SCHEMA_VERSION, applied: [SCHEMA_VERSION] });
      expect((await driver.native("select omem_compat.truth('1') as t, omem_compat.now_ms() <> 'old' as fresh"))[0]).toEqual({ t: 1, fresh: 1 });
      expect((await migrateSchema(driver, { dir })).applied).toEqual([]);
      expect(await readSchemaState(driver)).toMatchObject({ kind: "versioned", version: SCHEMA_VERSION });
      expect((await driver.native("select version from omem_schema_migrations")).map(r => r.version)).toEqual([SCHEMA_VERSION]);
      expect((await driver.native("select to_regclass('pg_entry_probe') is not null as present"))[0].present).toBe(1);
    } finally { await driver.close(); }
    pg.psql(`update omem_schema_version set version = ${SCHEMA_VERSION + 1}`, db.entry);
    await expect(() => App.open(mainHome)).rejects.toThrow(/比这一版 omem（\d+）新；先升级 omem/);
    pg.psql(`update omem_schema_version set version = ${SCHEMA_VERSION}`, db.entry);
    main = await open(mainHome);
    expect(await one(main.db, "select id from spaces where id='personal'")).toEqual({ id: "personal" });
  }, 120000);

  it("并成一份索引的那两版：原来有的向量都搬过来，换到一半的全文接着建", async () => {
    // 开库后在后台按“有没有向量”挑排法，和下面装上假的向量服务不分先后，所以写明用哪种。
    const dir = home(pg.createDatabase("rows"), { textRanking: "bm25" }), driver = postgresDriver(dir, loadConfig(dir));
    try {
      await initSchema(driver, "ts_rank");
      await driver.nativeScript(readFileSync(join(schemaDir(), "text-index-bm25.sql"), "utf8"));
      const shape = async () => (await driver.native(postgresShape)).map(row => row.x), installed = await shape();
      await driver.nativeScript([...postgresBefore, ...oldLibrary("'\\x0000803f00000000'"), "update omem_schema_version set version = 345"].join(";\n"));
      const scripts = mkdtempSync(join(tmpdir(), "omem-pg-scripts-")); homes.push(scripts);
      mkdirSync(join(scripts, "migrations"));
      copyFileSync(join(schemaDir(), "compat.sql"), join(scripts, "compat.sql"));
      for (let version = 346; version <= SCHEMA_VERSION; version++) writeFileSync(migrationPath(version, scripts), sinceRows(readFileSync(migrationPath(version), "utf8")));
      expect(await migrateSchema(driver, { dir: scripts })).toMatchObject({ from: 345, to: SCHEMA_VERSION });
      expect(await shape()).toEqual(installed);
      expect(await driver.native("select active, building, kind, cursor from text_index_state")).toEqual([{ active: "ts_rank", building: "bm25", kind: "row", cursor: "" }]);
    } finally { await driver.close(); }
    const app = await open(dir);
    await checkUpgraded(app);
    const index = await postgresTextSwitch(app);
    await index.rebuild();
    expect(await index.state()).toMatchObject({ active: "bm25", building: null });
    expect((await index.query("row", { terms: ["证书"], limit: 9 })).map(h => h.data.item).sort()).toEqual(["m1", "personal/people/wang", "r"]);
  }, 120000);

  it("immediate transactions exclude each other across connections; deferred ones do not wait", async () => {
    const settings = loadConfig(mainHome);
    const first = postgresDriver(mainHome, settings);
    const second = postgresDriver(mainHome, { database: config(db.entry, { lock_timeout: 300 }) as typeof settings.database });
    try {
      await rested();
      await first.begin();
      const blocked = await (async () => { try { await second.begin(); return undefined; } catch (error) { return error as { sqlState?: string }; } })();
      expect(blocked?.sqlState).toBe("55P03");
      expect(second.inTx).toBe(false);
      await second.begin({ mode: "deferred" });
      expect(await second.native("select 1 as one")).toEqual([{ one: 1 }]);
      await second.rollback();
      await first.commit();
      await second.begin(); await second.commit();
      // The same through the SQL entry: tx() defaults to immediate.
      expect(dbBackend(main.db)).toBe("postgres");
      await tx(main.db, async () => {
        const other = postgresDriver(mainHome, { database: config(db.entry, { lock_timeout: 300 }) as typeof settings.database });
        try { await expect(() => other.tx(() => 1)).rejects.toThrow(); expect(await other.tx(() => 2, { mode: "deferred" })).toBe(2); }
        finally { await other.close(); }
      });
    } finally { await first.close(); await second.close(); }
  }, 60000);

  it("matches browser addresses the same way as SQLite", async () => {
    const dir = home(db.browser);
    await initPostgres(loadConfig(dir), dir);
    // The SQLite side on purpose, also when the whole run is on PostgreSQL.
    const pgApp = await open(dir), sqlite = await App.open(mkdtempSync(join(tmpdir(), "omem-sqlite-home-")));
    try {
      for (const app of [pgApp, sqlite]) {
        await ensurePersonalSpace(app); await createSpace(app, { id: "project-a", name: "项目 A" });
        const add = async (uri: string, title: string, at: string, meta = {}) => {
          const id = (await upsertSource(app, { spaceId: "project-a", uri, title, text: "退款处理流程和操作步骤", meta, kind: "web" })).id;
          await run(app.db, "update sources set updated_at=? where id=?", at, id);
        };
        await add("https://shop.example.com/refund?utm_source=mail", "同一页（带跟踪参数）", "2026-01-03T00:00:00.000Z");
        await add("https://shop.example.com/refund/", "同一页（末尾斜杠）", "2026-01-02T00:00:00.000Z");
        await add("https://shop.example.com/orders", "同站另一页", "2026-01-04T00:00:00.000Z");
        await add("https://shop.example.com.evil.test/refund", "相似的另一个站", "2026-01-05T00:00:00.000Z");
        await add("note:clip-1", "剪藏的页面", "2026-01-01T00:00:00.000Z", { pageUrl: "https://SHOP.example.com/refund#top" });
        for (const [n, target] of [[1, "https://shop.example.com/refund"], [2, "https://shop.example.com.evil.test/x"], [3, "https://shop.example.com/a"]] as const)
          await run(app.db, "insert into remote_recordings(id, kind, target, status, dir, skill, user_id, created_at) values(?, 'browser', ?, 'done', '', ?, 'owner', ?)", `rec${n}`, target, `skill-${n % 2}`, `2026-01-0${n}T00:00:00.000Z`);
      }
      const shape = async (db: Db, scope: BrowserContextScope) => (await queryBrowserSources(db, "https://shop.example.com/refund?b=2", scope)).groups
        .map(g => ({ id: g.id, total: g.total, items: g.items.map(i => "title" in i ? i.title : "") }));
      for (const scope of [{ sources: null, pages: null, manages: null, userId: "owner", privateOf: "owner" }, { sources: ["project-a"], pages: ["project-a"], manages: [], userId: "member-a", privateOf: "member-a" }] as BrowserContextScope[]) {
        const expected = await shape(sqlite.db, scope);
        expect(expected.length).toBeGreaterThan(0);
        expect(await shape(pgApp.db, scope)).toEqual(expected);
      }
      expect(await queryBrowserSkills(pgApp.db, "https://shop.example.com/page", "owner")).toEqual(await queryBrowserSkills(sqlite.db, "https://shop.example.com/page", "owner"));
      expect((await queryBrowserSkills(sqlite.db, "https://shop.example.com/page", "owner")).map(s => s.name)).toEqual(["skill-1"]);
    } finally { sqlite.db.close(); rmSync(sqlite.home, { recursive: true, force: true }); }
  }, 120000);
});


