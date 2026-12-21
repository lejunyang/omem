import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { collectInventory, compareBaseline, createBaseline, renderMarkdown, sqliteFeatures, SQLITE_FILE_MODULES, DIRECT_SQL_EXCEPTIONS } from "../../../../scripts/sql-inventory.ts";
import type { Baseline } from "../../../../scripts/sql-inventory.ts";
import { inspectRecordedPlans, inspectSqlPlans, newSqlPlanIssues } from "../../../../scripts/sql-plan-guard.ts";

// 每次清点都会同步创建 TypeScript 程序。两次之间让 Vitest 收到上一条结果的回执。
afterEach(() => setImmediate());

function fixture(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "omem-sql-inventory-"));
  try {
    for (const [path, code] of Object.entries(files)) {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), code);
    }
    return collectInventory(root);
  } finally { rmSync(root, { recursive: true, force: true }); }
}
const database = `import { DatabaseSync } from "node:sqlite";
export type Db = DatabaseSync;
export function all(db: Db, sql: string) { return db.prepare(sql).all(); }
export function one(db: Db, sql: string) { return db.prepare(sql).get(); }
export function run(db: Db, sql: string) { return db.prepare(sql).run(); }
export function tx(db: Db, fn: () => void) { db.exec("begin"); fn(); }
export const migrationSql = "create index partial on things(id) where id > 0;";
export const migrations = [migrationSql, ["things"].map(table => \`create trigger t after insert on \${table} begin select json_each(new.data); end;\`).join("\\n")];`;

describe("SQL AST 清点", () => {
  it("核心迁移从基线的下一版起算，基线 SQL 单独存放", () => {
    const inventory = fixture({
      "src/core/db.ts": `import { v297 } from "../kernel/db/migrations/0297.ts";
        export const BASELINE_VERSION = 296;
        export const migrations = [...v297];`,
      "src/kernel/db/baseline.sql": "create table t(id integer primary key autoincrement);",
      "src/kernel/db/migrations/0297.ts": 'export const v297 = ["alter table t add column x text;"];',
    });
    expect(inventory.statements.filter(e => e.origin === "migration")).toMatchObject([
      { migration: 297, file: "src/kernel/db/migrations/0297.ts" },
    ]);
    expect(inventory.literals.map(e => e.file)).toEqual(["src/kernel/db/migrations/0297.ts"]);
  });
  it("模块迁移里的 SQL 同样计入方言基线", () => {
    const inventory = fixture({ "src/core/db.ts": database,
      "src/kernel/example/module.ts": `export const module = { id: "example", migrations: ["create index example_partial on things(id) where id > 0;"] };`,
    });
    expect(inventory.literals.filter(e => e.file === "src/kernel/example/module.ts")).toMatchObject([
      { kind: "ddl", sqlite: ["partial-index"] },
    ]);
    const baseline = createBaseline(fixture({ "src/core/db.ts": database }));
    expect(compareBaseline(inventory, baseline).errors.join("\n")).toContain("partial-index: 从 1 到 2");
  });
  it("展开跨文件的迁移数组，沿用全局版本号并指向每段 SQL 所在的文件", () => {
    const inventory = fixture({
      "src/core/db.ts": `import { early as versions } from "../kernel/db/early.ts";
        const tail = ['alter table t add column x text;'];
        export const migrations = [...versions, "select 1", ...tail, ...unknown()];`,
      "src/kernel/db/early.ts": `const indexes = ["create index partial on t(id) where id > 0;"];
export const early = [
  "create table t(id text);",
  ...indexes,
] as const;`,
    });
    expect(inventory.statements.filter(e => e.origin === "migration")).toMatchObject([
      { migration: 1, static: true, file: "src/kernel/db/early.ts", line: 3, sql: "create table t(id text);" },
      { migration: 2, static: true, file: "src/kernel/db/early.ts", line: 1, sqlite: ["partial-index"] },
      { migration: 3, file: "src/core/db.ts", sql: "select 1" },
      { migration: 4, file: "src/core/db.ts", sql: "alter table t add column x text;" },
      { migration: 5, static: false, unresolved: true },
    ]);
  });
  it("仓库的连接、直接调用、动态 SQL、SQLite 写法和大表扫描只减不增", () => {
    const inventory = collectInventory();
    const baseline = JSON.parse(readFileSync(new URL("../../../../scripts/sql-baseline.json", import.meta.url), "utf8")) as Baseline;
    const comparison = compareBaseline(inventory, baseline);
    for (const note of comparison.decreases) console.warn(note);
    expect(comparison.errors, comparison.errors.join("\n")).toEqual([]);
    const plans = inspectSqlPlans(inventory.statements);
    const errors = newSqlPlanIssues(plans.issues);
    expect(errors, "新增大表扫描或无法生成计划的 SQL。检查索引和过滤条件，详见 docs/v2/dev-conventions.md\n" + errors.join("\n")).toEqual([]);
  }, 60_000);
  it("按语句和出现次数检查整表、整索引遍历，放过索引定位和只读一行的存在性检查", () => {
    const entry = { file: "src/query.ts", line: 10, function: "example", origin: "helper", kind: "select", unresolved: false } as const;
    const check = (sql: string) => inspectSqlPlans([{ ...entry, sql }]);
    const scan = check("select a.id from sources as a where length(a.title) > ? limit 1").issues;
    expect(scan).toHaveLength(1);
    expect(scan[0].message).toContain("src/query.ts:10  sources  SCAN a");
    const baseline = [scan[0].key];
    expect(newSqlPlanIssues(scan, baseline)).toEqual([]);
    expect(newSqlPlanIssues([...scan, ...scan], baseline)).toEqual([scan[0].message]);
    const changed = check("select a.id from sources as a where length(a.uri) > ? limit 1").issues;
    expect(newSqlPlanIssues(changed, baseline)).toHaveLength(1);
    const walk = check("select f.target from stored_file_refs f indexed by stored_files_by_target order by f.target").issues;
    expect(walk[0].message).toContain("SCAN f USING COVERING INDEX");
    const broad = check("select f.name from stored_file_refs as f where f.origin in ('sources','lark_messages')").issues;
    expect(broad[0].message).toContain("SEARCH f USING PRIMARY KEY (origin=?)");
    expect(check("select 1 from stored_file_refs where origin in ('sources','lark_messages') limit 1").issues).toEqual([]);
    expect(check("select f.name from stored_file_refs f where f.target=? and f.origin=?")).toEqual({ explained: 1, issues: [] });
    expect(check("select 1 from run_artifacts limit 1").issues).toEqual([]);
    expect(check("select missing_column from runs").issues[0].key).toMatch(/^unplanned /);
    expect(inspectSqlPlans([{ ...entry, sql: "select * from runs", unresolved: true }]).explained).toBe(0);
  });
  it("检查测试录到的动态 SQL，忽略只由夹具调用的语句", () => {
    const dir = mkdtempSync(join(tmpdir(), "omem-sql-plans-"));
    try {
      const path = join(dir, "statements.jsonl");
      const query = (sql: string) => {
        writeFileSync(path, [
          { kind: "sql", id: "a", sql },
          { kind: "site", id: "a", entry: "all", frames: [{ file: "src/query.ts", line: 7, column: 5 }] },
          { kind: "sql", id: "b", sql: "select * from runs" },
          { kind: "site", id: "b", entry: "all", frames: [] },
        ].map(row => JSON.stringify(row)).join("\n"));
        return inspectRecordedPlans(path);
      };
      const before = query("select id from sources where space_id in (?, ?)");
      expect(before).toEqual({ explained: 1, issues: [] });
      const after = query("select id from sources where lower(title) in (?, ?)");
      expect(after.explained).toBe(1);
      expect(newSqlPlanIssues(after.issues, before.issues.map(i => i.key))[0]).toContain("src/query.ts:7  sources  SCAN");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("普通模块绕过入口即使更新基线也失败，专用连接同样必须经过入口", () => {
    const inventory = fixture({ "src/core/db.ts": database,
      "src/query.ts": `import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(":memory:");
db.prepare("select 1"); db.exec("begin");
if (db.isTransaction) db.function("value", v => v);`,
      "src/kernel/db/storage-scan.ts": `import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync(":memory:"); db.prepare("select 1");`,
    });
    const comparison = compareBaseline(inventory, createBaseline(inventory));
    expect(inventory.direct.filter(e => e.scope === "other").map(e => e.kind)).toEqual(["connection", "prepare", "exec", "isTransaction", "driver"]);
    expect(comparison.errors.join("\n")).toContain("src/query.ts:3 直接 prepare：改用 one / all / run / iterate；循环复用用 stmt");
    expect(comparison.errors.join("\n")).toContain("src/query.ts:4 直接 isTransaction：改用 inTx / withinTx");
    expect(comparison.errors.join("\n")).toContain("src/kernel/db/storage-scan.ts:1 直接 connection：改用 openSqliteFile");
  });
  it("括号调用和借出驱动方法同样算绕过入口", () => {
    const inventory = fixture({ "src/core/db.ts": database,
      "src/query.ts": `import type { Db } from "./core/db.ts"; declare const db: Db;
db["prepare"]("select 1"); db["exec"]("vacuum");
const bound = db.prepare.bind(db); const active = db["isTransaction"];
declare const app: { db: Db };
const { prepare } = app.db;
const { prepare: p } = app.db;
const { exec } = app.db;
const { exec: execute } = app.db;
function f({ prepare, exec }: Db) {}
const { exec: regexExec } = /select/;
const { prepare: otherPrepare, exec: otherExec } = { prepare(n: number) {}, exec(n: number) {} };`,
    });
    const accesses = inventory.direct.filter(e => e.file === "src/query.ts");
    expect(accesses).toMatchObject([
      { line: 2, kind: "prepare" }, { line: 2, kind: "exec" }, { line: 3, kind: "prepare" }, { line: 3, kind: "isTransaction" },
      { line: 5, kind: "prepare" }, { line: 6, kind: "prepare" }, { line: 7, kind: "exec" }, { line: 8, kind: "exec" },
      { line: 9, kind: "prepare" }, { line: 9, kind: "exec" },
    ]);
    expect(inventory.direct.some(e => e.file === "src/core/db.ts")).toBe(false);
    const errors = compareBaseline(inventory, createBaseline(inventory)).errors;
    expect(errors).toHaveLength(10);
    for (const { line, kind } of accesses) {
      expect(errors.some(e => e.includes(`src/query.ts:${line} 直接 ${kind}：改用`) && e.includes("其余模块必须为 0"))).toBe(true);
    }
  });
  it("沿 SQLite 方法声明识别匿名、映射、泛型及计算键解构", () => {
    const inventory = fixture({ "src/core/db.ts": database,
      "src/query.ts": `import type { Db } from "./core/db.ts"; declare const db: Db;
function anonymous({ prepare }: { prepare: Db["prepare"] }) {}
function mapped({ exec }: Pick<Db, "exec">) {}
function generic<T extends Db>({ prepare, exec }: T) {}
const { ["prepare"]: p } = db;
const key = "exec"; const { [key]: execute } = db;
declare const app: { db: Db }; const { db: { prepare } } = app;
for (const { exec } of [db]) {}
const { prepare: fallback = db.prepare } = db;
try {} catch ({ prepare, exec }) {}
class DatabaseSync { prepare(n: number) {} exec(n: number) {} }
declare const other: DatabaseSync; const { prepare: otherPrepare, exec: otherExec } = other;`,
    });
    const accesses = inventory.direct.filter(e => e.file === "src/query.ts");
    expect(accesses.map(({ line, kind, scope }) => ({ line, kind, scope }))).toEqual([
      { line: 2, kind: "prepare", scope: "other" }, { line: 3, kind: "exec", scope: "other" },
      { line: 4, kind: "prepare", scope: "other" }, { line: 4, kind: "exec", scope: "other" },
      { line: 5, kind: "prepare", scope: "other" }, { line: 6, kind: "exec", scope: "other" },
      { line: 7, kind: "prepare", scope: "other" }, { line: 8, kind: "exec", scope: "other" },
      { line: 9, kind: "prepare", scope: "other" }, { line: 9, kind: "prepare", scope: "other" },
    ]);
    const errors = compareBaseline(inventory, createBaseline(inventory)).errors;
    for (const { line, kind } of accesses) expect(errors.some(e => e.includes(`src/query.ts:${line} 直接 ${kind}：改用`) && e.includes("其余模块必须为 0"))).toBe(true);
  });
  it("结构与交叉类型解构和直接调用共用口径，其他驱动能力借出也失败", () => {
    const inventory = fixture({ "src/core/db.ts": database,
      "src/query.ts": `import type { Db } from "./core/db.ts";
type Store = { prepare(sql: string): unknown; exec(sql: string): void };
declare const structural: Store; const { prepare, exec } = structural;
function nested({ db: { prepare, exec } }: { db: Store }) {}
declare const mixed: Db & { tag: string }; const { prepare: p, exec: e } = mixed;
function generic<T extends Store>({ prepare, exec }: T) {}
declare const db: Db; const { isTransaction, location, function: register, aggregate, loadExtension } = db;
function mapped({ isTransaction, location, function: register }: Pick<Db, "isTransaction" | "location" | "function">) {}
const key = "function"; const { [key]: computedRegister } = mixed;
function anonymous({ function: register }: { function: Db["function"] }) {}
declare const statement: ReturnType<Db["prepare"]>; const { setReadBigInts, setAllowBareNamedParameters } = statement;
const { exec: regexExec } = /select/;
declare const taggedRegex: RegExp & { tag: string }; const { exec: taggedExec } = taggedRegex;
const { prepare: otherPrepare, exec: otherExec } = { prepare(n: number) {}, exec(n: number) {} };
const { isTransaction: otherState, location: otherLocation, function: otherFunction } = { isTransaction: true, location: "value", function(sql: string) {} };`,
    });
    const accesses = inventory.direct.filter(e => e.file === "src/query.ts");
    expect(accesses.map(({ line, kind, scope }) => ({ line, kind, scope }))).toEqual([
      { line: 3, kind: "prepare", scope: "other" }, { line: 3, kind: "exec", scope: "other" },
      { line: 4, kind: "prepare", scope: "other" }, { line: 4, kind: "exec", scope: "other" },
      { line: 5, kind: "prepare", scope: "other" }, { line: 5, kind: "exec", scope: "other" },
      { line: 6, kind: "prepare", scope: "other" }, { line: 6, kind: "exec", scope: "other" },
      { line: 7, kind: "isTransaction", scope: "other" }, ...Array.from({ length: 4 }, () => ({ line: 7, kind: "driver", scope: "other" })),
      { line: 8, kind: "isTransaction", scope: "other" }, ...Array.from({ length: 2 }, () => ({ line: 8, kind: "driver", scope: "other" })),
      { line: 9, kind: "driver", scope: "other" }, { line: 10, kind: "driver", scope: "other" },
      ...Array.from({ length: 2 }, () => ({ line: 11, kind: "driver", scope: "other" })),
    ]);
    const errors = compareBaseline(inventory, createBaseline(inventory)).errors;
    expect(errors).toHaveLength(accesses.length);
    for (const { line, kind, replacement } of accesses) expect(errors.some(e => e.includes(`src/query.ts:${line} 直接 ${kind}：改用 ${replacement}`) && e.includes("其余模块必须为 0"))).toBe(true);
  });
  it("专用模块与例外清单有明确理由，新增文件或转移直接调用仍失败", () => {
    expect(new Set(SQLITE_FILE_MODULES.map(e => e.file)).size).toBe(SQLITE_FILE_MODULES.length);
    expect(SQLITE_FILE_MODULES.every(e => e.reason.trim())).toBe(true);
    expect(DIRECT_SQL_EXCEPTIONS.every(e => e.reason.trim() && !!e.function !== !!e.marker)).toBe(true);
    const inventory = fixture({ "src/core/db.ts": database,
      "src/kernel/db/storage-scan.ts": `import type { Db } from "../../core/db.ts"; declare const db: Db; db.prepare("select 1");`,
    });
    const baseline = createBaseline(inventory);
    delete baseline.metrics["sqlite-file-modules"].files["src/kernel/db/storage-scan.ts"];
    expect(compareBaseline(inventory, baseline).errors.join("\n")).toContain("sqlite-file-modules: src/kernel/db/storage-scan.ts 从 0 到 1");
    baseline.metrics["sqlite-file-modules"] = createBaseline(inventory).metrics["sqlite-file-modules"];
    baseline.metrics["sqlite-file-prepare"].files = { "src/kernel/peers/pull.ts": 1 };
    expect(compareBaseline(inventory, baseline).errors.join("\n")).toContain("sqlite-file-prepare: src/kernel/db/storage-scan.ts 从 0 到 1");
  });
  it("显式例外按函数匹配，条数进基线且只减不增", () => {
    const baseline = createBaseline(fixture({ "src/core/db.ts": database }));
    const exceptions = DIRECT_SQL_EXCEPTIONS as Array<(typeof DIRECT_SQL_EXCEPTIONS)[number]>;
    exceptions.push({ file: "src/query.ts", kind: "exec", function: "preserve", reason: "示例异步事务要保留跨 await 的边界" });
    try {
      const inventory = fixture({ "src/core/db.ts": database,
        "src/query.ts": `import type { Db } from "./core/db.ts";
export async function preserve(db: Db) { db.exec("begin"); await Promise.resolve(); db.exec("commit"); }`,
      });
      expect(inventory.direct.filter(e => e.file === "src/query.ts").every(e => e.scope === "exception")).toBe(true);
      expect(createBaseline(inventory).metrics.exceptions.count).toBe(1);
      expect(compareBaseline(inventory, baseline).errors.join("\n")).toContain("exceptions: 从 0 到 1");
      expect(compareBaseline(inventory, createBaseline(inventory)).errors).toEqual([]);
      const unmatched = fixture({ "src/core/db.ts": database,
        "src/query.ts": `import type { Db } from "./core/db.ts"; export function other(db: Db) { db.exec("begin"); }`,
      });
      expect(compareBaseline(unmatched, createBaseline(unmatched)).errors.join("\n")).toContain("其余模块必须为 0");
    } finally { exceptions.pop(); }
  });
  it("嵌入快照属于专用模块，句柄和管理入口识别为 helper", () => {
    const inventory = fixture({ "src/core/db.ts": database + `
export function stmt(db: Db, sql: string) { return db.prepare(sql); }
export function sqliteExec(db: Db, sql: string) { db.exec(sql); }`,
      "src/kernel/peers/pull-snapshot.ts": `export const script = String.raw\`
const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
const db = new DatabaseSync('snapshot.db');
db.exec('vacuum');
\`;`,
      "src/read.ts": `import { stmt, sqliteExec, type Db } from "./core/db.ts"; declare const db: Db;
stmt(db, "select 1").get(); sqliteExec(db, "pragma query_only=on");`,
    });
    expect(inventory.direct.filter(e => e.file === "src/kernel/peers/pull-snapshot.ts")).toMatchObject([{ kind: "connection", scope: "sqlite-file", embedded: true }, { kind: "exec", scope: "sqlite-file", embedded: true }]);
    expect(inventory.statements.filter(e => e.file === "src/read.ts").map(e => e.origin)).toEqual(["helper", "helper"]);
    expect(compareBaseline(inventory, createBaseline(inventory)).errors).toEqual([]);
  });
  it("追踪入口别名与命名空间，排除同名函数、正则 exec 和测试文件", () => {
    const inventory = fixture({
      "src/core/db.ts": database,
      "src/query.ts": `import { DatabaseSync as Connection } from "node:sqlite";
import { all as query, type Db } from "./core/db.ts";
import * as store from "./core/db.ts";
const db = new Connection(":memory:");
export function read() { query(db, "select id from things"); store.one(db, \`select id from things\`); db.prepare("select 1"); db.exec("pragma foreign_keys = on"); }
function unrelated(all: (x: string) => void) { all("hello"); /select/.exec("select 1"); const re = new RegExp("pragma"); re.exec("select 1"); }
const other = { prepare(s: number) {}, exec(s: number) {} }; other.exec(1);`,
      "src/query.test.ts": `new DatabaseSync("ignored");`,
      "plugins/example/query.ts": `import { run } from "../../src/core/db.ts"; import type { Db } from "../../src/core/db.ts"; export function insert(db: Db) { run(db, "insert into things values (?)"); }`,
      "packages/example/test/fixture.ts": `new DatabaseSync("ignored");`,
    });
    expect(inventory.sqlExports).toEqual(["all", "one", "run"]);
    expect(inventory.filesScanned).toBe(3);
    expect(inventory.connections).toMatchObject([{ file: "src/query.ts", line: 4 }]);
    const queries = inventory.statements.filter(e => e.file === "src/query.ts");
    expect(queries.map(e => e.origin)).toEqual(["helper", "helper", "prepare", "exec"]);
    expect(inventory.entryCalls.filter(e => e.file === "src/query.ts").map(e => e.name)).toEqual(["all", "one"]);
    expect(queries.every(e => e.function === "read" && e.static)).toBe(true);
    expect(inventory.statements.some(e => e.file.startsWith("plugins/"))).toBe(true);
    const migrations = inventory.statements.filter(e => e.origin === "migration");
    expect(migrations).toHaveLength(2);
    expect(migrations[0]).toMatchObject({ static: false, kind: "ddl", sqlite: ["partial-index"] });
    expect(migrations[1].sql).toContain("create trigger t");
    expect(migrations[1].sqlite).toEqual(["create trigger", "json_each"]);
  });
  it("结构类型和 SQL 前缀识别直接调用，正则 exec 始终排除", () => {
    const original = fixture({ "src/core/db.ts": database });
    const inventory = fixture({ "src/core/db.ts": database, "src/probe.ts": `
type Store = { db: { prepare(sql: string): { get(): unknown }; exec(sql: string): void } };
function read(app: Store) { return app.db.prepare("select value from json_each(?)").get(); }
function write(app: Store, sql: string) { app.db.exec(sql); }
declare const untyped: any;
untyped.prepare(\`select json_each(\${input})\`);
untyped.exec("pragma user_version");
const nonSql = { exec(value: number) {} }; nonSql.exec(1);
const regex = /select/; regex.exec("select json_each(?)");
declare const taggedRegex: RegExp & { tag: string }; taggedRegex.exec("select json_each(?)");
` });
    expect(inventory.statements.filter(e => e.file === "src/probe.ts").map(e => e.origin)).toEqual(["prepare", "exec", "prepare", "exec"]);
    const errors = compareBaseline(inventory, createBaseline(original)).errors.join("\n");
    expect(errors).toContain("direct-prepare: 从 0 到 2；新增在 src/probe.ts (+2)");
    expect(errors).toContain("direct-exec: 从 0 到 2；新增在 src/probe.ts (+2)");
  });
  it("保留动态骨架、追加和分支片段，不把数据参数里的文字当方言", () => {
    const inventory = fixture({ "src/core/db.ts": database, "src/query.ts": `import { all, run, type Db } from "./core/db.ts";
export function read(db: Db, table: string, flag: boolean) {
  let sql = \`select id from \${table}\`;
  sql += flag ? " where json_extract(data, '$.id') = ?" : " where id = ?";
  all(db, sql);
  run(db, "insert into things values (?)", "json_each(rowid)");
  all(db, "select " + table + " from things");
  all(db, \`select id from things where id in (\${table})\`);
  all(db, opaque());
}
function opaque() { return "runtime data"; }` });
    const entries = inventory.statements.filter(e => e.file === "src/query.ts");
    expect(entries.map(e => e.static)).toEqual([false, true, false, false, false]);
    expect(entries[0].sql).toBe("select id from ${…}${…}");
    expect(entries[0].sqlite).toEqual(["json_extract"]);
    expect(entries[1].sqlite).toEqual([]);
    expect(entries[2].sql).toBe("select ${…} from things");
    expect(entries[4]).toMatchObject({ sql: "${…}", unresolved: true, kind: "other" });
  });
  it("沿 SQL 参数追踪转发函数、导入别名和工作进程的任务对象", () => {
    const inventory = fixture({ "src/core/db.ts": database,
      "src/jobs.ts": `import { one, type Db } from "./core/db.ts";
type Job = { op: "sql"; sql: string } | { op: "other"; text: string };
declare function request(job: Job): void;
export function rows(db: Db, sql: string) { request({ op: "sql", sql }); }
export function local(db: Db, sql: string) { return one(db, sql); }`,
      "src/query.ts": `import { rows as query, local } from "./jobs.ts"; import type { Db } from "./core/db.ts";
export function search(db: Db) { query(db, \`select rowid from things where things match ? order by bm25(things)\`); local(db, "select json_each(data) from things"); }`,
    });
    expect(inventory.statements.filter(e => e.file === "src/query.ts")).toMatchObject([
      { origin: "forwarded", sqlite: ["bm25", "match", "rowid"] }, { origin: "forwarded", sqlite: ["json_each"] },
    ]);
    expect(inventory.statements.filter(e => e.origin === "job")).toMatchObject([{ file: "src/jobs.ts", static: false }]);
  });
  it("方言按来源位置计数，覆盖 push、数组 join、对象字段和加前缀的转发", () => {
    const files = { "src/core/db.ts": database, "src/query.ts": `import { all, type Db } from "./core/db.ts";
function scoped(db: Db) { const rows = (sql: string) => all(db, \`with scope as (select 1) \${sql}\`); return { rows }; }
function count(db: Db, table: string) { return all(db, "select count(*) from " + table); }
function read(db: Db) {
  const { rows } = scoped(db);
  const label = "match 和 read；路径 glob；strict-route";
  const script = "fetch(url).then(response => response.json())";
  const where = ["id > 0"];
  where.push("id in (select value from items)");
  all(db, \`select id from items where \${where.join(" and ")}\`);
  const parts = ["select value from items"];
  all(db, parts.join(" "));
  const queries = { sql: "select value from items" };
  all(db, queries.sql); all(db, queries.sql);
  rows("select value from items");
  count(db, "items indexed by items_id");
}` };
    const original = fixture(files);
    const baseline = createBaseline(original);
    const changed = fixture({ ...files, "src/query.ts": files["src/query.ts"].replaceAll("select value from items", "select value from json_each(?)") });
    const sources = changed.literals.filter(e => e.file === "src/query.ts" && e.sqlite.includes("json_each"));
    expect(sources).toHaveLength(4);
    expect(new Set(sources.map(e => `${e.line}:${e.column}`)).size).toBe(4);
    expect(original.literals.some(e => e.sql.startsWith("match 和") || e.sql.startsWith("fetch(url)"))).toBe(false);
    expect(compareBaseline(changed, baseline).errors.join("\n")).toContain("json_each: 从 1 到 5；新增在 src/query.ts (+4)");
    const forwarded = changed.statements.filter(e => e.file === "src/query.ts" && e.origin === "forwarded");
    expect(forwarded).toMatchObject([{ sqlite: ["json_each"] }, { sqlite: ["indexed by"] }]);
  });
  it("解析嵌入的 SQLite 脚本，保持原文件行号并单列连接", () => {
    const inventory = fixture({ "src/core/db.ts": database, "src/snapshot.ts": `export const script = String.raw\`
const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
const db = new DatabaseSync('copy.db');
const re = /\\n/;
db.prepare('select rowid from things');
db.exec('vacuum');
\`;` });
    expect(inventory.connections).toMatchObject([{ file: "src/snapshot.ts", line: 3, embedded: true }]);
    expect(inventory.statements.filter(e => e.embedded)).toMatchObject([
      { line: 5, origin: "prepare", sqlite: ["rowid"] }, { line: 6, origin: "exec", sqlite: ["vacuum"] },
    ]);
    expect(inventory.literals.filter(e => e.file === "src/snapshot.ts")).toMatchObject([
      { line: 5, embedded: true, sqlite: ["rowid"] }, { line: 6, embedded: true, sqlite: ["vacuum"] },
    ]);
  });
  it("写法按语句去重，忽略注释和数据字面量，并分类未知 JSON 写法", () => {
    expect(sqliteFeatures("SELECT JSON_EXTRACT(x, '$.rowid'), json_extract(x, '$.id'), json_each(x), json_object('a', 1) FROM t ON CONFLICT DO NOTHING RETURNING id")).toEqual(["json_extract", "json_each", "json_object", "on conflict", "returning"]);
    expect(sqliteFeatures("select 'rowid json_each(x)' as label -- pragma\n from t /* json_set(x) */")).toEqual([]);
    expect(sqliteFeatures("select json_future(x) from t")).toEqual(["other-sqlite"]);
    expect(sqliteFeatures("create unique index x on t(id) where id > 0; create trigger y after insert on t begin select 1; end;")).toEqual(["create trigger", "partial-index"]);
    expect(sqliteFeatures("create index x on t(id); select id from t where id > 0")).toEqual([]);
  });
  it("基线指出增长项和新增文件，下降只提示，新增识别类别按零比较", () => {
    const inventory = fixture({ "src/core/db.ts": database });
    const baseline = createBaseline(inventory);
    expect(compareBaseline(inventory, baseline)).toEqual({ errors: [], decreases: [] });
    const changed = structuredClone(inventory);
    changed.statements.push({ file: "src/new.ts", line: 1, origin: "prepare", sql: "select json_each(data) from t", static: true, kind: "select", sqlite: ["json_each"], fragments: [], unresolved: false });
    changed.literals.push({ file: "src/new.ts", line: 1, column: 1, sql: "select json_each(data) from t", static: true, kind: "select", sqlite: ["json_each"] });
    const comparison = compareBaseline(changed, baseline);
    expect(comparison.errors.join("\n")).toContain("direct-prepare: 从 0 到 1；新增在 src/new.ts (+1)");
    expect(comparison.errors.join("\n")).toContain("json_each: 从 1 到 2");
    expect(comparison.errors.join("\n")).toContain("--update-baseline");
    expect(comparison.errors.join("\n")).toContain("提交说明写原因");
    delete baseline.metrics.json_each;
    expect(compareBaseline(inventory, baseline).errors.join("\n")).toContain("json_each: 从 0 到 1");
    const smaller = structuredClone(inventory); smaller.statements = []; smaller.literals = [];
    expect(compareBaseline(smaller, createBaseline(inventory)).errors).toEqual([]);
    expect(compareBaseline(smaller, createBaseline(inventory)).decreases.length).toBeGreaterThan(0);
    expect(renderMarkdown(inventory)).toContain("## SQLite 特有写法");
  });
});
