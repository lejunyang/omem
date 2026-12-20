import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { App } from "../../../src/core/app.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { all, dbBackend, inTx, migrations, one, openDb, run, sqliteAll, SqliteOnlyError, tx, type Db } from "../../../src/core/db.ts";
import { databaseTarget } from "../../../src/kernel/db/database.ts";
import { ensurePersonalSpace, createSpace, spaceContent } from "../../../src/core/spaces.ts";
import { closeReadProcess } from "../../../src/context/search/read-process.ts";
import { refTables } from "../../../src/context/sources/links/duplicates.ts";
import { postgresDriver } from "../../../src/kernel/db/sql-driver/open.ts";
import { initPostgres } from "../../../src/kernel/db/sql-driver/setup.ts";
import { baselineVersion, migrateSchema, missingMigrationScripts, POSTGRES_FIRST_VERSION, POSTGRES_SEED, readSchemaState, schemaDir, MIGRATION_GENERATOR } from "../../../src/kernel/db/sql-driver/schema.ts";
import { importText } from "../../../src/context/sources/import.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { remember, getMemory } from "../../../src/context/memory/store.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { queryText } from "../../../src/context/search/text-index.ts";
import { queryTerms } from "../../../src/context/search/tokenize.ts";
import { readProcessPids } from "../../../src/context/search/read-process.ts";
import { queryBrowserSkills, queryBrowserSources, type BrowserContextScope } from "../../../src/context/search/browser/browser-context-query.ts";
import { knowledgeQuery } from "../../../src/context/wiki/miss-leads.ts";
import { buildSnapshot } from "../../../src/kernel/peers/pull-transfer.ts";
import { MemoryIndex } from "../../../src/context/search/vectors/vectors.ts";
import { pack } from "../../../src/context/search/vectors/vector-codec.ts";
import { inspectSchema } from "../../../scripts/sql-pg-schema.ts";
import { generateMigration } from "../../../scripts/sql-pg-migration.ts";
import { postgresSkipReason, startPostgres, type TestPostgres } from "../../postgres-instance.ts";

// No PostgreSQL needed: what keeps the PostgreSQL structure in step with the SQLite migrations.
describe("PostgreSQL structure versions", () => {
  it("has the baseline at the current SQLite version and an upgrade script for every later migration", () => {
    expect(baselineVersion(), "schema/postgres/baseline.sql 落后于 migrations：运行 node scripts/sql-pg-schema.ts").toBe(migrations.length);
    const missing = missingMigrationScripts();
    expect(missing, `缺 PostgreSQL 升级脚本：${missing.map(v => `${MIGRATION_GENERATOR} ${v}`).join("；")}，补完 TODO 后提交 schema/postgres/migrations/`).toEqual([]);
    expect(POSTGRES_FIRST_VERSION).toBeLessThanOrEqual(migrations.length);
  });
  it("seeds the rows a freshly migrated SQLite file starts with", () => {
    const dir = mkdtempSync(join(tmpdir(), "omem-pg-seed-"));
    const db = openDb(join(dir, "fresh.sqlite"));
    try {
      const tables = sqliteAll<{ name: string }>(db, "select name from pragma_table_list where schema='main' and type='table' and name not like 'sqlite_%'").map(r => r.name)
        .filter(name => one<{ n: number }>(db, `select count(*) n from "${name}"`)!.n > 0);
      expect(tables.sort()).toEqual(["kv", "users"]);
      expect(all(db, "select id from users").map(r => r.id)).toEqual(["owner"]);
      expect(all(db, "select key from kv order by key").map(r => r.key)).toEqual(["asks_fts_cursor", "item_expiry_since"]);
      expect(POSTGRES_SEED).toContain("'owner'");
      for (const key of ["asks_fts_cursor", "item_expiry_since"]) expect(POSTGRES_SEED).toContain(`'${key}'`);
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("derives an upgrade script from two generated structures and the translated data statements", () => {
    const { sql, manual } = generateMigration(264);
    expect(manual).toEqual([]);
    expect(sql).toContain('alter table "session_cleanup" add column "command" text;');
    expect(sql).toMatch(/update session_cleanup set attempts = 0/);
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
  const open = (dir: string) => { const app = App.open(dir); apps.push(app); return app; };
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

  it("refuses to start without the driver, the server or the tables, and never falls back to SQLite", () => {
    const empty = home(db.entry);
    expect(() => App.open(empty)).toThrow(/PostgreSQL 库是空的.*omem setup database --init.*不会改用 SQLite/);
    const port = pg.connection.port ?? 5432, closed = home(db.entry, { port: port === 65535 ? 1 : port + 1 });
    expect(() => App.open(closed)).toThrow(/连不上 PostgreSQL.*omem setup database --check/);
    vi.stubEnv("OMEM_SQL_DRIVER_DIR", join(empty, "missing-driver"));
    try { expect(() => App.open(empty)).toThrow(/驱动依赖没有装好.*omem setup database --install-driver/); }
    finally { vi.stubEnv("OMEM_SQL_DRIVER_DIR", driverDir); }
    for (const dir of [empty, closed]) expect(existsSync(join(dir, "omem.db"))).toBe(false);
  }, 60000);

  it("initializes an empty database once, then the service opens it", () => {
    mainHome = home(db.entry);
    const result = initPostgres(loadConfig(mainHome), mainHome);
    expect(result).toMatchObject({ version: migrations.length, ranking: { ranking: "bm25" } });
    expect(() => initPostgres(loadConfig(mainHome), mainHome)).toThrow(/已经初始化过/);
    main = open(mainHome);
    expect(dbBackend(main.db)).toBe("postgres");
    ensurePersonalSpace(main);
    expect(all(main.db, "select id from users").map(r => r.id)).toEqual(["owner"]);
    expect(all(main.db, "select key from kv where key in ('asks_fts_cursor','item_expiry_since') order by key").map(r => r.key)).toEqual(["asks_fts_cursor", "item_expiry_since"]);
    expect(one(main.db, "select id from spaces where id='personal'")).toEqual({ id: "personal" });
    expect(one(main.db, "select active, building from text_index_state")).toEqual({ active: "bm25", building: null });
    // A database with tables but no version record is not taken over.
    pg.psql("create table stray(id integer)", db.spare);
    const spare = home(db.spare);
    expect(() => App.open(spare)).toThrow(/已有 1 张表，但没有 omem 的结构版本记录/);
    expect(() => initPostgres(loadConfig(spare), spare)).toThrow(/不是空的/);
  }, 120000);

  it("从 0279 升到当前结构，保留旧数据并在版本相同时换掉旧表达式索引", () => {
    const old = openDb(":memory:", { through: 279 });
    const { objects } = inspectSchema(old);
    old.close();
    const dir = home(db.spare);
    const driver = postgresDriver(dir, loadConfig(dir));
    try {
      driver.nativeScript(readFileSync(join(schemaDir(), "compat.sql"), "utf8"));
      driver.nativeScript(objects.map(o => o.sql + ";").join("\n"));
      const indexes = () => driver.native(`select indexrelid::integer as id, pg_get_indexdef(indexrelid) as ddl from pg_index
        where indexrelid in ('rules_full_access'::regclass,'flow_runner_deadlines'::regclass) order by indexrelid::regclass::text`);
      const fresh = indexes().map(row => row.ddl);
      driver.nativeScript(`create table omem_schema_version (
          singleton integer primary key, dialect text, version integer, baseline_version integer, updated_at text);
        insert into omem_schema_version values (1,'postgres',279,279,'t');
        create table omem_schema_migrations (version integer primary key, sha256 text not null, applied_at text not null);
        insert into spaces(id,name,created_at,updated_at) values ('a','项目 A','t','t');
        insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at) values ('s','a','doc','doc:a','项目 A','h','正文','t','t');
        insert into profile_facts(id,subject,aspect,text,"by",created_at,updated_at) values ('f','小林','工作','项目 A','user','t','t');
        insert into decisions(id,at,scene,"by",question,material,probabilities,choice,taken,threshold)
          values ('d','t','heartbeat','model','{}','项目 A','{}','看','看',0.5);
        insert into page_writes(space_id,slug,at,actor) values ('a','p','t','user');
        insert into memory_recalls(memory_id,at) values ('m','t');`);

      expect(migrateSchema(driver, { required: 288 }).applied).toEqual([280, 281, 282, 283, 284, 285, 286, 287, 288]);
      driver.native(`insert into model_sends(day,site,task,provider,model,outcome,sends,tokens_in,tokens_out)
        values ('2026-12-19','agent','ask','demo','m1','ok',2,20,4)`);
      const current = migrations.length;
      expect(migrateSchema(driver)).toEqual({ from: 288, to: current, applied: migrations.slice(288).map((_, i) => i + 289) });
      expect(readSchemaState(driver)).toMatchObject({ kind: "versioned", version: current, baselineVersion: 279 });
      expect(driver.native("select version from omem_schema_migrations order by version").map(row => row.version))
        .toEqual(migrations.slice(279).map((_, i) => i + 280));
      expect(driver.native("select slug,origin from page_writes")).toEqual([{ slug: "p", origin: null }]);
      expect(driver.native("select id,reading_tier,reading_tier_by from sources")).toEqual([{ id: "s", reading_tier: null, reading_tier_by: null }]);
      expect(driver.native("select id,reading_empty,reading_digest_empty,reading_store_hint from sources"))
        .toEqual([{ id: "s", reading_empty: 0, reading_digest_empty: 0, reading_store_hint: null }]);
      expect(driver.native("select source_id from source_reading_pace")).toEqual([]);
      expect(driver.native("select id from decision_plan_layers")).toEqual([]);
      expect(driver.native("select id,kind_code from profile_facts")).toEqual([{ id: "f", kind_code: null }]);
      expect(driver.native("select id,group_id,tier,shadow,adopted,task,stop_choice from decisions"))
        .toEqual([{ id: "d", group_id: null, tier: null, shadow: 0, adopted: 1, task: null, stop_choice: null }]);
      expect(driver.native("select memory_id,helped from memory_recalls")).toEqual([{ memory_id: "m", helped: 0 }]);
      expect(driver.native("select lane,sends,tokens_in,tokens_out from model_sends")).toEqual([{ lane: "", sends: 2, tokens_in: 20, tokens_out: 4 }]);

      driver.nativeScript(`drop index rules_full_access;
        create index rules_full_access on rules(id,name) where omem_compat.instr(((actions)::jsonb)::text, '"fullAccess":true') > 0;
        drop index flow_runner_deadlines;
        create index flow_runner_deadlines on item_stages(omem_compat.json_extract(control,'$.runnerDeadline'))
          where state='doing' and omem_compat.json_numeric(control,'$.reported') is distinct from 1;`);
      indexes().forEach((row, i) => expect(row.ddl).not.toBe(fresh[i]));
      expect(migrateSchema(driver).applied).toEqual([]);
      const upgraded = indexes();
      expect(upgraded.map(row => row.ddl)).toEqual(fresh);
      expect(migrateSchema(driver).applied).toEqual([]);
      expect(indexes()).toEqual(upgraded);
    } finally { driver.close(); }
  }, 120000);

  it("writes and reads through the SQL entry: sources, memories, runs, full text, rollback", async () => {
    const source = importText(main, "personal", { title: "退款审批流程", text: "退款审批需要财务复核，超过五千元还要主管签字。" });
    expect(Number(one<{ n: number }>(main.db, "select count(*) n from chunks where source_id=?", source.id)!.n)).toBeGreaterThan(0);
    const memory = remember(main, { spaceId: "personal", kind: "experience", content: "退款超过五千元找主管签字", createdBy: "user" });
    expect(getMemory(main, memory.id).content).toBe("退款超过五千元找主管签字");
    const runRow = createRun(main, { userId: "owner", kind: "ask", spaceId: "personal", title: "退款怎么审批" });
    expect(one(main.db, "select title, status from runs where id=?", runRow.id)).toMatchObject({ title: "退款怎么审批" });
    // The full-text query goes through the search process, which opens its own PostgreSQL connection.
    const chunks = await queryText(main, "pg-entry", "chunk", { terms: queryTerms("退款审批"), spaces: ["personal"], limit: 5 });
    expect(chunks.map(c => c.data.source_id)).toContain(source.id);
    const memories = await queryText(main, "pg-entry", "memory", { terms: queryTerms("主管签字"), spaces: ["personal"], limit: 5 });
    expect(memories.map(m => m.id)).toContain(memory.id);
    expect(readProcessPids(main).map(p => p.lane)).toContain("sql");
    expect(Number(one<{ n: number }>(main.db, "select count(*) n from pg_stat_activity where datname = current_database()")!.n)).toBeGreaterThanOrEqual(2);
    expect(() => tx(main.db, () => {
      expect(inTx(main.db)).toBe(true);
      run(main.db, "insert into kv(key, value) values('pg-entry-rollback', '1')");
      throw new Error("回滚");
    })).toThrow("回滚");
    expect(inTx(main.db)).toBe(false);
    expect(one(main.db, "select 1 from kv where key='pg-entry-rollback'")).toBeUndefined();
  }, 120000);

  it("runs the file-reference worker on its own connection", async () => {
    const code = await new Promise<number>((resolve, reject) => {
      const worker = new Worker(new URL("../../../src/kernel/db/file-refs-worker.ts", import.meta.url), { workerData: databaseTarget(main) });
      worker.once("error", reject); worker.once("exit", resolve);
    });
    expect(code).toBe(0);
  }, 60000);

  it("keeps vectors in chunks.embedding and loads them into the in-memory index", async () => {
    const source = importText(main, "personal", { title: "向量样例", text: "只用来检查向量列" });
    const id = Number(one<{ id: number }>(main.db, "select id from chunks where source_id=? order by id limit 1", source.id)!.id);
    const vector = new Float32Array([1, 0, 0, 0]);
    run(main.db, "update chunks set embedding=? where id=?", pack(vector), id);
    expect(Number(one<{ n: number }>(main.db, "select count(*) n from vector_log where chunk_id=?", id)!.n)).toBeGreaterThan(0);
    const index = new MemoryIndex();
    await index.prepare(main, ["personal"]);
    expect(index.search(main, vector, ["personal"], 3).map(h => h.chunkId)).toContain(id);
  }, 60000);

  it("refuses SQLite-file features with a reason instead of an SQL error", async () => {
    expect(() => sqliteAll(main.db, "pragma table_list")).toThrow(SqliteOnlyError);
    await expect(buildSnapshot(main)).rejects.toThrow(/设备间拉取.*只在 SQLite 数据库上可用/);
    expect(() => run(main.db, "select 1")).not.toThrow();
    // Catalogue reads (sqlite_master, pragma table_info) go through the compatibility functions.
    expect((await spaceContent(main, "personal")).map(c => c.table)).toContain("sources");
    expect(refTables(main)).toContain("page_cites");
    expect(Number(all<{ x: number }>(main.db, "select miss_knowledge_query(?) x", "退款怎么审批")[0].x)).toBe(knowledgeQuery("退款怎么审批") ? 1 : 0);
    expect(Number(all<{ x: number }>(main.db, "select miss_knowledge_query(?) x", "report.pdf")[0].x)).toBe(knowledgeQuery("report.pdf") ? 1 : 0);
  });

  it("checks the structure version at start and upgrades with the scripts", () => {
    main.db.close();
    pg.psql(`update omem_schema_version set version = ${migrations.length - 1}`, db.entry);
    expect(() => App.open(mainHome)).toThrow(new RegExp(`结构版本是 ${migrations.length - 1}，这一版 omem 需要 ${migrations.length}.*omem setup database --migrate`));
    const dir = mkdtempSync(join(tmpdir(), "omem-pg-scripts-")); homes.push(dir);
    mkdirSync(join(dir, "migrations"));
    for (const file of ["compat.sql", "migrations/0297-compat-indexes.sql"]) copyFileSync(join(schemaDir(), file), join(dir, file));
    // The repository ships the real scripts; a directory without the one needed refuses to upgrade.
    const bare = postgresDriver(mainHome, loadConfig(mainHome));
    try { expect(() => migrateSchema(bare, { dir })).toThrow(/缺少 PostgreSQL 升级脚本/); } finally { bare.close(); }
    writeFileSync(join(dir, "migrations", `${String(migrations.length).padStart(4, "0")}.sql`), "begin;\ncreate table pg_entry_probe(id integer);\ncommit;\n");
    // A database from an older release: a compat function this one added is missing, another has an old body.
    pg.psql("drop function omem_compat.truth(text); create or replace function omem_compat.now_ms() returns text language sql stable as $$ select 'old' $$;", db.entry);
    const driver = postgresDriver(mainHome, loadConfig(mainHome));
    try {
      expect(migrateSchema(driver, { dir })).toEqual({ from: migrations.length - 1, to: migrations.length, applied: [migrations.length] });
      expect(driver.native("select omem_compat.truth('1') as t, omem_compat.now_ms() <> 'old' as fresh")[0]).toEqual({ t: 1, fresh: 1 });
      expect(migrateSchema(driver, { dir }).applied).toEqual([]);
      expect(readSchemaState(driver)).toMatchObject({ kind: "versioned", version: migrations.length });
      expect(driver.native("select version from omem_schema_migrations").map(r => r.version)).toEqual([migrations.length]);
      expect(driver.native("select to_regclass('pg_entry_probe') is not null as present")[0].present).toBe(1);
    } finally { driver.close(); }
    pg.psql(`update omem_schema_version set version = ${migrations.length + 1}`, db.entry);
    expect(() => App.open(mainHome)).toThrow(/比这一版 omem（\d+）新；先升级 omem/);
    pg.psql(`update omem_schema_version set version = ${migrations.length}`, db.entry);
    main = open(mainHome);
    expect(one(main.db, "select id from spaces where id='personal'")).toEqual({ id: "personal" });
  }, 120000);

  it("immediate transactions exclude each other across connections; deferred ones do not wait", () => {
    const settings = loadConfig(mainHome);
    const first = postgresDriver(mainHome, settings);
    const second = postgresDriver(mainHome, { database: config(db.entry, { lock_timeout: 300 }) as typeof settings.database });
    try {
      first.begin();
      const blocked = (() => { try { second.begin(); return undefined; } catch (error) { return error as { sqlState?: string }; } })();
      expect(blocked?.sqlState).toBe("55P03");
      expect(second.inTx).toBe(false);
      second.begin({ mode: "deferred" });
      expect(second.native("select 1 as one")).toEqual([{ one: 1 }]);
      second.rollback();
      first.commit();
      second.begin(); second.commit();
      // The same through the SQL entry: tx() defaults to immediate.
      expect(dbBackend(main.db)).toBe("postgres");
      tx(main.db, () => {
        const other = postgresDriver(mainHome, { database: config(db.entry, { lock_timeout: 300 }) as typeof settings.database });
        try { expect(() => other.tx(() => 1)).toThrow(); expect(other.tx(() => 2, { mode: "deferred" })).toBe(2); }
        finally { other.close(); }
      });
    } finally { first.close(); second.close(); }
  }, 60000);

  it("matches browser addresses the same way as SQLite", async () => {
    const dir = home(db.browser);
    initPostgres(loadConfig(dir), dir);
    // The SQLite side on purpose, also when the whole run is on PostgreSQL.
    const pgApp = open(dir), sqlite = App.open(mkdtempSync(join(tmpdir(), "omem-sqlite-home-")));
    try {
      for (const app of [pgApp, sqlite]) {
        ensurePersonalSpace(app); createSpace(app, { id: "project-a", name: "项目 A" });
        const add = (uri: string, title: string, at: string, meta = {}) => {
          const id = upsertSource(app, { spaceId: "project-a", uri, title, text: "退款处理流程和操作步骤", meta, kind: "web" }).id;
          run(app.db, "update sources set updated_at=? where id=?", at, id);
        };
        add("https://shop.example.com/refund?utm_source=mail", "同一页（带跟踪参数）", "2026-01-03T00:00:00.000Z");
        add("https://shop.example.com/refund/", "同一页（末尾斜杠）", "2026-01-02T00:00:00.000Z");
        add("https://shop.example.com/orders", "同站另一页", "2026-01-04T00:00:00.000Z");
        add("https://shop.example.com.evil.test/refund", "相似的另一个站", "2026-01-05T00:00:00.000Z");
        add("note:clip-1", "剪藏的页面", "2026-01-01T00:00:00.000Z", { pageUrl: "https://SHOP.example.com/refund#top" });
        for (const [n, target] of [[1, "https://shop.example.com/refund"], [2, "https://shop.example.com.evil.test/x"], [3, "https://shop.example.com/a"]] as const)
          run(app.db, "insert into remote_recordings(id, kind, target, status, dir, skill, user_id, created_at) values(?, 'browser', ?, 'done', '', ?, 'owner', ?)", `rec${n}`, target, `skill-${n % 2}`, `2026-01-0${n}T00:00:00.000Z`);
      }
      const shape = (db: Db, scope: BrowserContextScope) => queryBrowserSources(db, "https://shop.example.com/refund?b=2", scope).groups
        .map(g => ({ id: g.id, total: g.total, items: g.items.map(i => "title" in i ? i.title : "") }));
      for (const scope of [{ sources: null, pages: null, manages: null, userId: "owner" }, { sources: ["project-a"], pages: ["project-a"], manages: [], userId: "member-a" }] as BrowserContextScope[]) {
        const expected = shape(sqlite.db, scope);
        expect(expected.length).toBeGreaterThan(0);
        expect(shape(pgApp.db, scope)).toEqual(expected);
      }
      expect(queryBrowserSkills(pgApp.db, "https://shop.example.com/page", "owner")).toEqual(queryBrowserSkills(sqlite.db, "https://shop.example.com/page", "owner"));
      expect(queryBrowserSkills(sqlite.db, "https://shop.example.com/page", "owner").map(s => s.name)).toEqual(["skill-1"]);
    } finally { sqlite.db.close(); rmSync(sqlite.home, { recursive: true, force: true }); }
  }, 120000);
});


