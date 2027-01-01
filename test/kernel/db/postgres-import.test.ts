import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "../../../src/core/app.ts";
import { loadConfig } from "../../../src/core/config.ts";
import { all, exec, one, openSqliteFile, run, SCHEMA_VERSION, sqliteExec } from "../../../src/core/db.ts";
import { setModulesForTests } from "../../../src/kernel/modules/host.ts";
import { initPostgres } from "../../../src/kernel/db/sql-driver/setup.ts";
import { setupDatabaseSection } from "../../../src/setup.ts";
import { postgresDriver } from "../../../src/kernel/db/sql-driver/open.ts";
import { POSTGRES_SEED, readSchemaState } from "../../../src/kernel/db/sql-driver/schema.ts";
import { convertValue, foreignKeyOrder, importSqlite, ImportError, ImportStopped, INIT_SEED, jsonProblem, mentions, REPORT_FILE, sameValue, type ImportReport } from "../../../src/kernel/db/sql-driver/import-sqlite.ts";
import { importText } from "../../../src/context/sources/import.ts";
import { remember, getMemory } from "../../../src/context/memory/store.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { queryText } from "../../../src/context/search/text-query.ts";
import { queryTerms } from "../../../src/context/search/tokenize.ts";
import { closeReadProcess } from "../../../src/context/search/read-process.ts";
import { MemoryIndex } from "../../../src/context/search/vectors/vectors.ts";
import { pack } from "../../../src/context/search/vectors/vector-codec.ts";
import { sqliteTestApp } from "../../helpers.ts";
import { postgresSkipReason, startPostgres, type TestPostgres } from "../../postgres-instance.ts";

describe("what the SQLite import converts", () => {
  it("knows which JSON texts json and jsonb columns refuse", () => {
    expect(jsonProblem('{"a":[1,"x"]}', true)).toBeUndefined();
    expect(jsonProblem("not json", false)).toBe("syntax");
    expect(jsonProblem("", false)).toBe("syntax");
    expect(jsonProblem('{"a":"\\u0000"}', true)).toBe("nul");
    expect(jsonProblem('{"a":"\\u0000"}', false)).toBeUndefined();
    expect(jsonProblem('"\\ud800"', false)).toBe("surrogate");
    expect(jsonProblem('{"\\udc00":1}', true)).toBe("surrogate");
    expect(jsonProblem('"\\ud83d\\ude00"', true)).toBeUndefined();
  });
  it("keeps every value, counting what PostgreSQL cannot hold as is", () => {
    const record = {};
    expect(convertValue("not json", "jsonb", { record, column: "detail" })).toBe('"not json"');
    expect(convertValue('{"a":1}', "jsonb", { record, column: "detail" })).toBe('{"a":1}');
    expect(convertValue("a\0b", "text", { record, column: "body" })).toBe("ab");
    expect(convertValue(new Uint8Array([104, 105]), "text", { record, column: "body" })).toBe("hi");
    expect(convertValue(5, "json", { record, column: "n" })).toBe("5");
    // Escapes jsonb refuses: dropped or replaced, the rest of the document kept as written.
    expect(convertValue('{"a": "x\\u0000y", "b": "\\\\u0000"}', "jsonb", { record, column: "detail" })).toBe('{"a": "xy", "b": "\\\\u0000"}');
    expect(convertValue('{"a":"\\u0000"}', "json", { record, column: "options" })).toBe('{"a":"\\u0000"}');
    expect(convertValue('["\\ud800"]', "json", { record, column: "options" })).toBe('["\\ufffd"]');
    // A text column read by a JSON expression index is cast to jsonb on every write.
    expect(convertValue('{"check":"\\u0000"}', { udt: "text", jsonBound: true }, { record, column: "data" })).toBe('{"check":""}');
    expect(convertValue('{"check":"\\u0000"}', "text")).toBe('{"check":"\\u0000"}');
    expect(convertValue("plain", { udt: "text", jsonBound: true })).toBe("plain");
    expect(record).toEqual({ detail: { invalidJson: 1, jsonEscape: 1 }, body: { nul: 1, blobAsText: 1 }, options: { jsonEscape: 1 }, data: { jsonEscape: 1 } });
    expect(Buffer.isBuffer(convertValue(new Uint8Array([1, 2]), "bytea"))).toBe(true);
    expect(convertValue(1, "bool")).toBe(true);
    expect(convertValue(null, "jsonb")).toBeNull();
  });
  it("compares JSON by value and bytes by bytes", () => {
    expect(sameValue('{"b":1,"a":[2]}', '{"a": [2], "b": 1}', "jsonb")).toBe(true);
    expect(sameValue('{"a":1}', '{"a": 2}', "jsonb")).toBe(false);
    expect(sameValue(Buffer.from([1, 2]), Buffer.from([1, 2]), "bytea")).toBe(true);
    expect(sameValue(Buffer.from([1, 2]), Buffer.from([1, 3]), "bytea")).toBe(false);
    expect(sameValue(42, "42", "int8")).toBe(true);
    expect(sameValue(0.1, "0.1", "float8")).toBe(true);
    expect(sameValue(null, null, "text")).toBe(true);
    expect(sameValue("", null, "text")).toBe(false);
  });
  it("finds the columns an index expression reads", () => {
    const expr = "run_id, omem_compat.json_extract(data, '$.check'::text) type = 'usage'::text";
    expect(["run_id", "data", "type"].map(c => mentions(expr, c))).toEqual([true, true, true]);
    expect(["check", "usage", "at"].map(c => mentions(expr, c))).toEqual([false, false, false]);
    expect(mentions('omem_compat.json("order")', "order")).toBe(true);
  });
  it("orders tables after the tables their foreign keys point to", () => {
    expect(foreignKeyOrder(["chunks", "sources", "spaces", "kv"], [{ child: "chunks", parent: "sources" }, { child: "sources", parent: "spaces" }, { child: "spaces", parent: "spaces" }]))
      .toEqual(["kv", "spaces", "sources", "chunks"]);
    // A cycle does not stop the order.
    expect(foreignKeyOrder(["a", "b"], [{ child: "a", parent: "b" }, { child: "b", parent: "a" }]).sort()).toEqual(["a", "b"]);
  });
  it("expects exactly the rows --init seeds", () => {
    for (const [table, seed] of Object.entries(INIT_SEED)) {
      expect(POSTGRES_SEED).toContain(`insert into ${table}(${seed.column}`);
      for (const value of seed.values) expect(POSTGRES_SEED).toContain(`'${value}'`);
    }
  });
});

const reason = postgresSkipReason();
if (reason) console.log(`跳过 SQLite 搬进 PostgreSQL 的测试：${reason}`);
describe.skipIf(!!reason)("importing a SQLite database into PostgreSQL", () => {
  let pg: TestPostgres, source: string, sqliteHome: string;
  const dirs: string[] = [], apps: App[] = [];
  const counts: Record<string, number> = {};
  let embedded = 0, autoincrementFloor = 0, memoryId = "";
  const port = 20000 + Math.floor(Math.random() * 20000);
  /** A data directory whose config still selects SQLite but names the PostgreSQL database, as a user's would before switching. */
  const home = (database: string, extra: Record<string, unknown> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "omem-pg-import-")); dirs.push(dir);
    writeFileSync(join(dir, "config.json"), JSON.stringify({ port, embeddings: { provider: "none" }, database: { backend: "sqlite", postgres: { ...pg.connection, database, connectionTimeoutMillis: 5000, ...extra } } }));
    return dir;
  };
  const initialized = async (label: string, extra: Record<string, unknown> = {}) => {
    const database = pg.createDatabase(label);
    const dir = home(database, extra);
    await initPostgres(loadConfig(dir), dir);
    return { dir, database };
  };
  // JSON columns typed json / jsonb in the target: the import reads the column types at run time.
  const jsonColumns = (database: string) => pg.psql(`alter table audit_events alter column detail drop default, alter column detail type jsonb using detail::jsonb, alter column detail set default '{}';
    alter table asks alter column options drop default, alter column options type json using options::json, alter column options set default '[]';`, database);
  const switchTo = async (dir: string) => {
    const config = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
    config.database.backend = "postgres";
    writeFileSync(join(dir, "config.json"), JSON.stringify(config));
    const app = await App.open(dir); apps.push(app); return app;
  };
  const sqliteCount = async (table: string) => { const db = openSqliteFile(source, { readOnly: true }); try { return Number((await one<{ n: number }>(db, `select count(*) n from ${table}`))!.n); } finally { db.close(); } };

  beforeAll(async () => {
    pg = await startPostgres();
    if (pg.password) vi.stubEnv("OMEM_POSTGRES_PASSWORD", pg.password);
    // A SQLite library with the kinds of tables the import has to get right.
    const app = await sqliteTestApp(); sqliteHome = app.home;
    for (let i = 0; i < 12; i++) await importText(app, "personal", { title: `退款流程 ${i}`, text: `退款审批第 ${i} 步：财务复核，超过五千元还要主管签字。`.repeat(3) });
    const first = await importText(app, "personal", { title: "向量样例", text: "只用来检查向量列" });
    embedded = Number((await one<{ id: number }>(app.db, "select id from chunks where source_id=? order by id limit 1", first.id))!.id);
    await run(app.db, "update chunks set embedding=? where id=?", pack(new Float32Array([1, 0, 0, 0])), embedded);
    memoryId = (await remember(app, { spaceId: "personal", kind: "experience", content: "退款超过五千元找主管签字", createdBy: "user" })).id;
    const asked = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "退款怎么审批" });
    // JSON that SQLite indexes but PostgreSQL's jsonb cast in the run_events expression index refuses.
    await run(app.db, "insert into run_events(run_id, seq, at, type, data) values (?, 900, '2026-01-01', 'status', ?)", asked.id, '{"check":"a\\u0000b"}');
    await run(app.db, "insert into run_events(run_id, seq, at, type, data) values (?, 901, '2026-01-01', 'status', ?)", asked.id, '{"check":"fine"}');
    // AUTOINCREMENT: the last ids were deleted, SQLite will not reuse them and neither may PostgreSQL.
    for (let i = 0; i < 6; i++) await run(app.db, "insert into audit_events(at, actor, action, target, detail) values (?, 'owner', 'test', 't', ?)", new Date().toISOString(), i === 0 ? "not json" : i === 1 ? '{"a":"\\u0000"}' : JSON.stringify({ i }));
    autoincrementFloor = Number((await one<{ id: number }>(app.db, "select max(id) id from audit_events"))!.id);
    await run(app.db, "delete from audit_events where id > ?", autoincrementFloor - 2);
    // A table whose PostgreSQL copy carries SQLite's rowid in a hidden column; a WITHOUT ROWID table.
    for (let i = 0; i < 5; i++) await run(app.db, "insert into card_reviews(card_id, at, rating) values (?, ?, ?)", `c${i}`, "2026-01-01", i);
    await run(app.db, "delete from card_reviews where rating = 0");
    for (let i = 0; i < 7; i++) await run(app.db, "insert into stored_file_refs(origin, ref, name, target) values ('run', ?, 'a.txt', 'files/a')", `r${i}`);
    // An integer JS cannot hold exactly, and a NUL inside text.
    await exec(app.db, "insert into archive_recheck(source_id, reason, priority, queued_at) values ('big', 'test', 9007199254740993, '2026-01-01')");
    await run(app.db, "insert into kv(key, value) values ('import-nul', ?)", "a\0b");
    await run(app.db, "insert into asks(id, kind, options, created_at) values ('ask-bad-json', 'choice', 'not json either', '2026-01-01')");
    for (const table of ["sources", "chunks", "vector_log", "change_log", "memories", "runs", "audit_events", "card_reviews", "stored_file_refs", "kv", "users", "spaces"])
      counts[table] = Number((await one<{ n: number }>(app.db, `select count(*) n from ${table}`))!.n);
    app.db.close();
    source = join(sqliteHome, "omem.db");
  }, 180000);
  afterAll(() => {
    for (const app of apps) { closeReadProcess(app); if (app.db.isOpen) app.db.close(); }
    pg?.stop();
    vi.unstubAllEnvs();
    for (const dir of [...dirs, sqliteHome]) if (dir) rmSync(dir, { recursive: true, force: true });
  }, 60000);

  it("refuses what it must not copy into or from", async () => {
    const empty = home(pg.createDatabase("empty"));
    await expect(importSqlite({ home: empty, config: loadConfig(empty), source })).rejects.toThrow(/库是空的.*--init/);
    const { dir } = await initialized("refuse");
    await expect(importSqlite({ home: dir, config: loadConfig(dir), source, sourceVersion: SCHEMA_VERSION + 1 })).rejects.toThrow(/结构版本是 \d+，这一版 omem 是 \d+.*先用这一版 omem 打开一次/);
    // A column only the SQLite file has would be lost: nothing starts.
    const extra = join(mkdtempSync(join(tmpdir(), "omem-pg-import-src-")), "omem.db"); dirs.push(join(extra, ".."));
    copyFileSync(source, extra);
    const db = openSqliteFile(extra);
    try { await sqliteExec(db, "alter table kv add column note text"); } finally { db.close(); }
    await expect(importSqlite({ home: dir, config: loadConfig(dir), source: extra })).rejects.toThrow(/表 kv 的列 note 在 PostgreSQL 里没有/);
    const old = openSqliteFile(extra);
    try { await sqliteExec(old, "pragma user_version=295"); } finally { old.close(); }
    await expect(importSqlite({ home: dir, config: loadConfig(dir), source: extra })).rejects.toThrow(/第 295 版.*dbece9793.*升到 296/);
    // A module's tables are older than this omem's: their versions are not copied, so they have to agree.
    const behind = openSqliteFile(extra);
    try {
      await sqliteExec(behind, `pragma user_version=${SCHEMA_VERSION}; alter table kv drop column note;
        insert into omem_module_versions(module,version,updated_at) values ('fixture',1,'1')`);
    } finally { behind.close(); }
    setModulesForTests([{ id: "fixture", label: "测试模块", migrations: ["select 1;", "select 1;"] }]);
    try { await expect(importSqlite({ home: dir, config: loadConfig(dir), source: extra })).rejects.toThrow(/模块 fixture 的结构版本是 1.*打开一次/); }
    finally { setModulesForTests(null); }
    // A running service on this data directory's port.
    const server: Server = createServer((_, res) => { res.end("{}"); });
    await new Promise<void>(resolve => server.listen(port, "127.0.0.1", resolve));
    try { await expect(importSqlite({ home: dir, config: loadConfig(dir), source })).rejects.toThrow(/有 omem 服务在运行/); }
    finally { await new Promise(resolve => server.close(resolve)); }
    // Rows already there: only an --init database is a target.
    const busy = await initialized("busy");
    pg.psql("insert into kv(key, value) values ('mine', '1')", busy.database);
    await expect(importSqlite({ home: busy.dir, config: loadConfig(busy.dir), source })).rejects.toThrow(/表 kv 里已经有数据/);
  }, 180000);

  it("stops between batches, refuses service and --init meanwhile, then continues where it stopped", async () => {
    const { dir, database } = await initialized("main");
    jsonColumns(database);
    const config = loadConfig(dir);
    // Stops in the middle of the chunks table, two rows at a time.
    const stop = new AbortController();
    await expect(importSqlite({ home: dir, config, source, batchRows: 2, signal: stop.signal, onBatch: (table, rows) => { if (table === "chunks" && rows >= 6) stop.abort(); } }))
      .rejects.toBeInstanceOf(ImportStopped);
    const stopped = JSON.parse(readFileSync(join(dir, REPORT_FILE), "utf8")) as ImportReport;
    expect(stopped.state).toBe("stopped");
    expect(stopped.tables.find(t => t.table === "chunks")).toMatchObject({ state: "copying", rows: 6 });
    expect(stopped.tables.find(t => t.table === "sources")).toMatchObject({ state: "done", rows: counts.sources });
    expect(Number(pg.psql("select count(*) from chunks", database).trim())).toBe(6);
    const driver = postgresDriver(dir, { database: { ...config.database, backend: "postgres" } });
    try { expect(await readSchemaState(driver)).toEqual({ kind: "importing" }); } finally { await driver.close(); }
    await expect(() => switchTo(dir)).rejects.toThrow(/正在从 SQLite 搬入.*--import-sqlite/);
    await expect(() => initPostgres(config, dir)).rejects.toThrow(/没搬完的 SQLite 导入/);
    // Back to SQLite in the config file for the next run (switchTo wrote postgres).
    writeFileSync(join(dir, "config.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(dir, "config.json"), "utf8")), database: config.database }));

    const lines: string[] = [];
    const report = await importSqlite({ home: dir, config: loadConfig(dir), source, batchRows: 3, log: line => lines.push(line) });
    expect(lines).toContain("接着上次停下的地方搬");
    expect(report.state).toBe("done");
    expect(report.check).toEqual({ ok: true, problems: [] });
    expect(report.textIndex).toMatchObject({ done: true });
    const table = (name: string) => report.tables.find(t => t.table === name)!;
    expect(table("audit_events").columns.detail).toEqual({ invalidJson: 1, jsonEscape: 1 });
    expect(table("run_events").columns.data).toEqual({ jsonEscape: 1 });
    expect(table("asks").columns.options).toEqual({ invalidJson: 1 });
    expect(table("kv").columns.value).toEqual({ nul: 1 });
    expect(report.skipped.source.map(s => s.table)).toEqual(expect.arrayContaining(["chunks_fts", "sqlite_sequence"]));
    expect(report.skipped.source.map(s => s.table)).toContain("omem_module_versions");
    expect(report.skipped.target).toEqual(expect.arrayContaining(["omem_schema_version", "text_index_state"]));
    for (const t of report.tables) { expect(t.sourceRows).toBe(t.targetRows); expect(t.mismatches).toBe(0); }
    expect(existsSync(join(dir, REPORT_FILE))).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, REPORT_FILE), "utf8")).state).toBe("done");

    // The service opens it like any database it initialized itself.
    const main = await switchTo(dir);
    for (const [name, n] of Object.entries(counts)) if (name !== "kv") expect(Number((await one<{ n: number }>(main.db, `select count(*) n from ${name}`))!.n), name).toBe(n);
    expect(await one(main.db, "select value from kv where key='import-nul'")).toEqual({ value: "ab" });
    expect(pg.psql("select priority from archive_recheck where source_id='big'", database).trim()).toBe("9007199254740993");
    expect(pg.psql("select detail::text from audit_events order by id limit 1", database).trim()).toBe('"not json"');
    // Derived rows came from the file, not from PostgreSQL's triggers firing again.
    expect(Number((await one<{ n: number }>(main.db, "select count(*) n from change_log"))!.n)).toBe(await sqliteCount("change_log"));
    expect(Number((await one<{ n: number }>(main.db, "select count(*) n from vector_log"))!.n)).toBe(await sqliteCount("vector_log"));
    // Sequences: past the largest id, and past SQLite's AUTOINCREMENT counter.
    await run(main.db, "insert into audit_events(at, actor, action, target, detail) values ('2026-02-01', 'owner', 'after', 't', '{}')");
    expect(Number((await one<{ id: number }>(main.db, "select max(id) id from audit_events"))!.id)).toBe(autoincrementFloor + 1);
    const maxRowid = Number(pg.psql("select max(rowid) from card_reviews", database).trim());
    await run(main.db, "insert into card_reviews(card_id, at, rating) values ('new', '2026-02-01', 3)");
    expect(Number(pg.psql("select rowid from card_reviews where card_id = 'new'", database).trim())).toBeGreaterThan(maxRowid);
    // Typical reads and writes.
    expect((await getMemory(main, memoryId)).content).toBe("退款超过五千元找主管签字");
    const memory = await remember(main, { spaceId: "personal", kind: "experience", content: "搬家后写的第一条", createdBy: "user" });
    expect((await getMemory(main, memory.id)).content).toBe("搬家后写的第一条");
    const runRow = await createRun(main, { userId: "owner", kind: "ask", spaceId: "personal", title: "搬家后的第一个运行" });
    expect(await one(main.db, "select title from runs where id=?", runRow.id)).toEqual({ title: "搬家后的第一个运行" });
    const added = await importText(main, "personal", { title: "搬家后的材料", text: "搬家以后新导入的材料" });
    expect(Number((await one<{ n: number }>(main.db, "select count(*) n from chunks where source_id=?", added.id))!.n)).toBeGreaterThan(0);
    const hits = await queryText(main, "pg-import", "chunk", { terms: queryTerms("退款审批"), spaces: ["personal"], limit: 50 });
    expect(hits.length).toBeGreaterThan(0);
    expect((await queryText(main, "pg-import", "row", { terms: queryTerms("主管签字"), spaces: ["personal"], limit: 5, visibility: { rowKinds: ["memory"] } })).map(m => m.data.item)).toContain(memoryId);
    const index = new MemoryIndex();
    await index.prepare(main, ["personal"]);
    expect((await index.search(main, new Float32Array([1, 0, 0, 0]), ["personal"], 3)).map(h => h.chunkId)).toContain(embedded);
    // Done means done: a second run does not copy anything again.
    closeReadProcess(main); main.db.close();
    // The readers exit asynchronously. Check the nonempty target only after PostgreSQL sees them leave.
    await expect.poll(() => pg.psql(
      "select count(*) from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and backend_type = 'client backend'",
      database,
    ).trim(), { timeout: 10_000 }).toBe("0");
    writeFileSync(join(dir, "config.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(dir, "config.json"), "utf8")), database: config.database }));
    await expect(importSqlite({ home: dir, config: loadConfig(dir), source })).rejects.toThrow(/已经有数据/);
  }, 300000);

  it("starts over with --restart, and refuses to continue from a file that changed", async () => {
    const { dir } = await initialized("restart");
    const copy = join(mkdtempSync(join(tmpdir(), "omem-pg-import-src-")), "omem.db"); dirs.push(join(copy, ".."));
    copyFileSync(source, copy);
    const stop = new AbortController();
    await expect(importSqlite({ home: dir, config: loadConfig(dir), source: copy, batchRows: 2, signal: stop.signal, onBatch: table => { if (table === "chunks") stop.abort(); } })).rejects.toBeInstanceOf(ImportStopped);
    const db = openSqliteFile(copy);
    try { await run(db, "insert into kv(key, value) values ('later', '1')"); } finally { db.close(); }
    await expect(importSqlite({ home: dir, config: loadConfig(dir), source: copy })).rejects.toThrow(/上次搬到一半之后变过.*--restart/);
    const report = await importSqlite({ home: dir, config: loadConfig(dir), source: copy, restart: true, textIndex: false });
    expect(report.check?.ok).toBe(true);
    expect(report.tables.find(t => t.table === "kv")!.targetRows).toBe(counts.kv + 1);
  }, 240000);

  it("omem setup database --import-sqlite switches the backend only with --switch and a passed check", async () => {
    const empty = home(pg.createDatabase("cli-empty"));
    const refused = loadConfig(empty);
    await expect(setupDatabaseSection(refused, empty, { importSqlite: source, switch: true })).rejects.toThrow(/库是空的/);
    expect(refused.database.backend).toBe("sqlite");
    const { dir } = await initialized("cli");
    const kept = loadConfig(dir);
    expect(await setupDatabaseSection(kept, dir, { importSqlite: source })).toBe(true);
    expect(kept.database.backend).toBe("sqlite");
    const { dir: other } = await initialized("cli-switch");
    const switched = loadConfig(other);
    expect(await setupDatabaseSection(switched, other, { importSqlite: source, switch: true })).toBe(true);
    expect(switched.database).toMatchObject({ backend: "postgres", postgres: { database: expect.any(String) } });
    expect(existsSync(source)).toBe(true);
  }, 240000);

  it("works for an account that may not set session_replication_role", async () => {
    const password = "import-test-pw";
    const role = `omem_importer_${process.pid}_${Math.floor(Math.random() * 1e6)}`;
    pg.psql(`create role ${role} login password '${password}'`);
    const database = pg.createDatabase("owned");
    pg.psql(`alter database "${database}" owner to ${role}; alter schema public owner to ${role};`, database);
    vi.stubEnv("OMEM_IMPORT_TEST_PASSWORD", password);
    const dir = home(database, { user: role, passwordEnv: "OMEM_IMPORT_TEST_PASSWORD" });
    await initPostgres(loadConfig(dir), dir);
    const report = await importSqlite({ home: dir, config: loadConfig(dir), source, textIndex: false });
    expect(report.replication).toBe("triggers-disabled");
    expect(report.check?.ok).toBe(true);
    expect(pg.psql("select count(*) from pg_trigger t join pg_class c on c.oid = t.tgrelid where not t.tgisinternal and t.tgenabled = 'D'", database).trim()).toBe("0");
    expect(Number(pg.psql("select count(*) from change_log", database).trim())).toBe(await sqliteCount("change_log"));
  }, 240000);

  it("says so when a value does not fit its PostgreSQL column", async () => {
    const { dir, database } = await initialized("misfit");
    pg.psql("alter table archive_recheck alter column reason type bigint using 0", database);
    await expect(importSqlite({ home: dir, config: loadConfig(dir), source })).rejects.toThrow(ImportError);
    await expect(importSqlite({ home: dir, config: loadConfig(dir), source })).rejects.toThrow(/表 archive_recheck 的一行（rowid=\d+）列 reason 的值写不进 PostgreSQL 的 int8/);
    // Every value fits, but a constraint refuses one row: the message names that row.
    const checked = await initialized("misfit-check");
    pg.psql("alter table card_reviews add constraint no_three check (rating <> 3)", checked.database);
    await expect(importSqlite({ home: checked.dir, config: loadConfig(checked.dir), source })).rejects.toThrow(/表 card_reviews 的一行（rowid=\d+）写不进 PostgreSQL（23514）.*拒绝它的是表达式索引、约束或触发器/);
  }, 120000);
});
