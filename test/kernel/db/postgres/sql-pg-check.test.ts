import { describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { openSqliteFile, exec } from "../../../../src/core/db.ts";
import { findPostgres, withPostgres, installSchema, checkEntries, errorKind, renderReport } from "../../../../scripts/sql-pg-check.ts";
import { splitStatements } from "../../../../src/kernel/db/sql-dialect/lexer.ts";
import { inspectSchema, pgType } from "../../../../scripts/sql-pg-schema.ts";
import { sqliteFeatures, type SqlEntry } from "../../../../scripts/sql-inventory.ts";
const tools = findPostgres();
const skip = !tools ? "没找到 PostgreSQL（PATH / OMEM_PG_BIN）" : process.getuid?.() === 0 ? "initdb 拒绝 root；测试不使用 sudo" : "";
function entry(sql: string, staticSql = true): SqlEntry {
  return { file: "src/example.ts", line: 1, origin: "helper", sql, static: staticSql, kind: /^insert/.test(sql) ? "insert" : /^select/.test(sql) ? "select" : "other", sqlite: sqliteFeatures(sql), fragments: [], unresolved: !staticSql };
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
// Reads every migration and source statement in one go: 40-65 s on a 4-core runner. In this process it
// would keep the worker from hearing back from Vitest, which gives up after a minute.
it("正式基线与完整迁移后的元数据逐字节一致（无需 PostgreSQL）", async () => {
  await promisify(execFile)(process.execPath, ["--no-warnings", "scripts/sql-pg-schema.ts", "--check"]);
}, 180_000);
describe.skipIf(!!skip)(`PostgreSQL 临时实例${skip ? `：跳过，${skip}` : ""}`, () => {
  it("大文本管道跨块保留 UTF-8 多字节字符", async () => {
    await withPostgres(tools!, async pg => {
      const text = "中文𠀀".repeat(30000);
      expect((await pg.psql("select repeat('中文𠀀',30000)", true)).stdout.trim()).toBe(text);
    });
  }, 30000);
  it("仓库基线从空库安装零报错，保留约束和 rowid 游标索引", async () => {
    await withPostgres(tools!, async pg => {
      await pg.psql(readFileSync(resolve("schema/postgres/compat.sql"), "utf8"), true);
      const result = await pg.psql(readFileSync(resolve("schema/postgres/baseline.sql"), "utf8"), true);
      expect(result.stderr).toBe("");
      const triggers = await pg.psql(readFileSync(resolve('schema/postgres/triggers.sql'), 'utf8'), true);
      expect(triggers.stderr).toBe('');
      // 生成时从 SQLite 的结构里列出来的每一个都装上了，没有多的。
      const { objects } = JSON.parse(readFileSync(resolve("schema/postgres/deferred.json"), "utf8")) as { objects: { name: string; postgres?: string }[] };
      expect((await pg.psql('select tgname from pg_trigger where not tgisinternal order by tgname collate "C"', true)).stdout.trim().split(/\r?\n/))
        .toEqual(objects.filter(o => o.postgres === "triggers.sql").map(o => o.name).sort());
      expect((await pg.psql('select count(*) from pg_trigger where not tgisinternal and (tgtype & 2) != 0', true)).stdout.trim()).toBe('0');
      expect((await pg.psql("select to_regclass('chunks_fts') is null;", true)).stdout.trim()).toBe("t");
      expect((await pg.psql("select count(*)>0 from pg_indexes where tablename='runs' and indexdef like '%UNIQUE%rowid%';", true)).stdout.trim()).toBe("t");
      expect((await pg.psql("select omem_compat.json_numeric('{\"a\":true}','$.a') is not distinct from 1, omem_compat.json_numeric('{\"a\":\"1\"}','$.a') is distinct from 1;", true)).stdout.trim()).toBe("t|t");
    });
  }, 30000);
  it("元数据、真实 PREPARE 和分类链路；结束后目录及进程消失", async () => {
    let dir = "", pid = 0;
    await withPostgres(tools!, async pg => {
      dir = pg.dir; pid = pg.pid;
      const db = openSqliteFile(join(pg.dir, "fixture.sqlite"));
      let schema;
      try {
        await exec(db, `create table things(id integer primary key, label text default '{}', n integer check(n>=0), unique(label));
          create index things_n on things(n) where n>0;
          create index things_json on things(json_extract(label,'$.a'));
          create table children(id text primary key, thing integer references things(id));
          create table keyed(code text); create unique index keyed_code on keyed(code);
          create table dependent(code text references keyed(code));
          create view thing_names as select id,label from things;`);
        schema = await inspectSchema(db);
      } finally { db.close(); }
      expect(schema.tables.find(t => t.name === "things")!.primaryKey).toEqual(["id"]);
      expect(schema.tables.find(t => t.name === "children")!.foreignKeys).toHaveLength(1);
      expect(schema.jsonColumns).toEqual([{ table: "things", column: "label" }]);
      expect(schema.objects.some(o => o.kind === "index" && o.sql.includes("omem_compat.json_extract"))).toBe(true);
      await pg.psql(readFileSync(resolve("src/kernel/db/sql-dialect/compat.sql"), "utf8"), true);
      const installed = await installSchema(pg, schema.objects);
      expect(installed.filter(r => r.error || r.unsupported)).toEqual([]);
      const sql = [
        "select id from things where id=?", "select '?' as label", "select id from things indexed by things_n",
        "select label is ? from things", "select instr(label,'a') from things", "select group_concat(id) from things",
        "select json_extract(label,'$.a') from things", "select value from json_each('[1,2]')",
        "select json_array_length(label) from things", "select json_valid(label) from things",
        "select json_type(label,'$.a') from things", "select json_set(label,'$.a',1) from things",
        "select datetime('now')", "select julianday('now')", "select * from things where label glob 'a*'",
        "select * from things limit -1", "select rowid from things", "select label collate nocase from things",
        "select json_extract(label,'$.a')=1 from things", "select 1+(id in (1,2)) from things",
        "select json_set(label,?,1) from things", "select id from missing_table", "select ? is null",
        "insert into things(id,n) values(?,1) on conflict(id) do update set n=n+1",
        "create table accidental(id integer); insert into accidental values(1)",
      ];
      const additionalRules = [
        { rule: "integer-predicate", sql: "select * from (select 1 as n where 1 and 1 order by n) q" },
        { rule: "unixepoch", sql: "select unixepoch('now')" },
        { rule: "date", sql: "select date('now')" },
        { rule: "json_insert", sql: "select json_insert(label,'$.a',1) from things" },
        { rule: "json_object", sql: "select json_object('a',1)" },
        { rule: "json_group_object", sql: "select json_group_object(id,label) from things" },
        { rule: "keyword-alias", sql: "select json_extract(label,'$.month') month from things" },
      ];
      const results = await checkEntries(pg, [...sql, ...additionalRules.map(r => r.sql)].map(s => entry(s)), schema);
      const categories = results.map(r => r.category);
      // label has a '{}' default, so it is jsonb: `label is ?` compares its compact text (jsonb-text, with a warning).
      expect(categories.slice(0, 4)).toEqual(["placeholders", "translated", "translated", "semantic"]);
      expect(categories.slice(4, 15).every(c => c === "semantic")).toBe(true);
      expect(categories[15]).toBe("translated"); expect(categories[16]).toBe("semantic");
      expect(results[18].category).toBe("semantic"); expect(results[19].category).toBe("semantic");
      expect(results[20].category).toBe("semantic"); expect(results[21].reason).toBe("missing-table");
      expect(results[22].category).toBe("translated"); expect(results[23].category).toBe("translated");
      expect(results[24].category).toBe("script");
      for (const [i, sample] of additionalRules.entries()) {
        const result = results[sql.length + i];
        expect(result.category, sample.rule).toBe("semantic");
        expect(result.translation!.rules).toContain(sample.rule);
      }
      expect((await pg.psql("select to_regclass('accidental') is null;", true)).stdout.trim()).toBe("t");
      const extra = await checkEntries(pg, [entry("select * from t where t match ?"), entry("create trigger t after insert on things begin select 1; end"), entry("select ${…}", false)], schema);
      expect(extra.map(r => r.reason)).toEqual(["全文检索", "触发器", "动态拼接"]);
      const ordinary = await checkEntries(pg, [entry("select 1 as trigger"), entry("drop trigger old_trigger")], schema);
      expect(ordinary.map(r => r.category)).toEqual(["translated", "out-of-scope"]);
      // A few actual executions verify that compatibility helpers are implementations, not compile stubs.
      vi.stubEnv("PGHOSTADDR", "198.51.100.1");
      let values;
      try { values = await pg.psql("select omem_compat.instr('abc','b'), omem_compat.glob('a*','abc'), omem_compat.json_extract('{\"a\":2}','$.a'), omem_compat.json_type('{\"a\":true}','$.a');", true); } finally { vi.unstubAllEnvs(); }
      expect(values.stdout.trim()).toBe("2|t|2|true");
      const patch = await pg.psql("select omem_compat.json_patch('{\"a\":{\"x\":1,\"y\":2}}','{\"a\":{\"x\":null}}') = '{\"a\":{\"y\":2}}'::jsonb;", true);
      expect(patch.stdout.trim()).toBe("t");
      const text = renderReport({ version: "PostgreSQL 16", date: "2026-12-05", results, schema, schemaResults: installed, durationMs: 1 });
      expect(text).toContain("PostgreSQL 报错"); expect(text).toContain("missing-table");
      expect(text).toContain("只换占位符"); expect(text).not.toContain("| version");
    });
    expect(existsSync(dir)).toBe(false); expect(alive(pid)).toBe(false);
  }, 30000);
  it("应用查询形状函数与 JavaScript 实现相同，typeof 保留列类型", async () => {
    const { knowledgeQuery } = await import("../../../../src/context/wiki/miss-leads.ts");
    const queries = ["", " abc ", "h2o", "1234", "123，45", "abcdef1", "abcd", "ABCD", "这是知识问题", "\u{20000}问题说明", "src:a", "id:123", "订单号 123", "abc-123", "查那条消息", "具体知识问题", "message id: 42", "file name demo.txt", "打开 demo.md", "demo/file.vue", "退款流程", "....", "a12345b", "\u00a0退款流程\u00a0"];
    await withPostgres(tools!, async pg => {
      await pg.psql(readFileSync(resolve("src/kernel/db/sql-dialect/compat.sql"), "utf8"), true);
      for (const query of queries) {
        const literal = "'" + query.replaceAll("'", "''") + "'";
        expect((await pg.psql(`select omem_compat.miss_knowledge_query(${literal});`, true)).stdout.trim(), query).toBe(knowledgeQuery(query) ? "1" : "0");
      }
      expect((await pg.psql("select omem_compat.typeof(null::text),omem_compat.typeof(1::bigint),omem_compat.typeof(1.2::float8),omem_compat.typeof('x'::text),omem_compat.typeof('\\x00'::bytea);", true)).stdout.trim()).toBe("null|integer|real|text|blob");
    });
  }, 30000);
  it("callback 抛错时也关闭实例并清理目录", async () => {
    let dir = "", pid = 0;
    await expect(withPostgres(tools!, async pg => { dir = pg.dir; pid = pg.pid; throw new Error("fixture failure"); })).rejects.toThrow("fixture failure");
    expect(existsSync(dir)).toBe(false); expect(alive(pid)).toBe(false);
  }, 30000);
  it("JSON 写入保留中间对象、追加/倒数、null 和嵌套构造；min/max 保持 NULL", async () => {
    await withPostgres(tools!, async pg => {
      await pg.psql(readFileSync(resolve("src/kernel/db/sql-dialect/compat.sql"), "utf8"), true);
      const result = await pg.psql(`select
        omem_compat.json_mutate('{}','$.a.b','1','set')='{"a":{"b":1}}'::jsonb,
        omem_compat.json_mutate('[1]','$[#]','2','insert')='[1,2]'::jsonb,
        omem_compat.json_mutate('[{"a":1}]','$[#-1].a','2','set')='[{"a":2}]'::jsonb,
        omem_compat.json_mutate('{}','$.a','null','set')='{"a":null}'::jsonb;`, true);
      expect(result.stdout.trim()).toBe("t|t|t|t");
      const { translate } = await import("../../../../src/kernel/db/sql-dialect/index.ts");
      const nested = await pg.psql(translate("select json_set('{}','$.a',json_object('b',1))", "postgres").sql + ";", true);
      expect(JSON.parse(nested.stdout.trim())).toEqual({ a: { b: 1 } });
      const nulls = await pg.psql(translate("select min(1,null) is null, max(1,null) is null", "postgres").sql + ";", true);
      expect(nulls.stdout.trim()).toBe("t|t");
    });
  }, 30000);
  it("收到 SIGTERM 时清理自己启动的实例", async () => {
    const source = `import {withPostgres,findPostgres} from './scripts/sql-pg-check.ts';
      await withPostgres(findPostgres(), async pg => { console.log(JSON.stringify({dir:pg.dir,pid:pg.pid})); process.stdin.resume(); await new Promise(()=>{}); });`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", source], { cwd: resolve("."), stdio: ["pipe", "pipe", "pipe"] });
    const closed = once(child, "exit"); let dir = "", pid = 0;
    try {
      const started = await new Promise<{ dir: string; pid: number }>((resolveStart, reject) => {
        let out = "", err = "";
        child.stdout.on("data", chunk => { out += chunk; if (out.includes("\n")) { try { resolveStart(JSON.parse(out.trim())); } catch (e) { reject(e); } } });
        child.stderr.on("data", chunk => { err += chunk; });
        child.on("error", reject); child.on("exit", () => reject(new Error(err || "子进程提前退出")));
      });
      dir = started.dir; pid = started.pid; child.kill("SIGTERM");
      if (process.platform === "win32") {
        // Windows cannot deliver SIGTERM: the process is terminated outright and the detached watchdog stops the cluster.
        await closed;
        for (const deadline = Date.now() + 25000; (existsSync(dir) || alive(pid)) && Date.now() < deadline;) await new Promise(r => setTimeout(r, 200));
      } else expect((await closed)[0]).toBe(143);
      expect(existsSync(dir)).toBe(false); expect(alive(pid)).toBe(false);
    } finally { if (child.exitCode === null) { child.kill("SIGTERM"); await closed; } }
  }, 60000);
  it("发现工具、分句与类型分类不依赖全量扫描", () => {
    expect(findPostgres({ PATH: "", OMEM_PG_BIN: join(resolve("."), "not-installed") })).toBeUndefined();
    expect(splitStatements("select ';'; -- ;\nselect 2 /* ; */; ")).toHaveLength(2);
    expect(pgType("INTEGER")).toBe("bigint"); expect(pgType("BLOB")).toBe("bytea"); expect(pgType("REAL")).toBe("double precision");
    expect(errorKind({ code: "42804", message: "could not determine polymorphic type because input has type unknown" })).toBe("ambiguity");
  });
});
