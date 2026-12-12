import { expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRecording, recordingCoverage, canonicalSql, recordedEntry } from "../../../../scripts/sql-record-check.ts";
import type { Inventory, SqlEntry } from "../../../../scripts/sql-inventory.ts";

const entry = (sql: string, line: number, staticSql = false): SqlEntry => ({ file: "src/build.ts", line, origin: "helper", sql, static: staticSql, kind: "select", sqlite: [], fragments: [], unresolved: !staticSql });
it.each([
  ["with sample as (select 1) select * from sample", "select"],
  ["with recursive sample(n) as (select 1 union all select n+1 from sample where n<3) select n from sample", "select"],
  ["with sample as (select 1) insert into things select * from sample", "insert"],
  ["with sample as (select 1) update things set ready=1", "update"],
  ["with sample as (select 1) delete from things", "delete"],
  ["-- select is a comment\npragma table_info(things)", "pragma"],
  ["/* with */ create table things(id text)", "ddl"],
] as const)("录制分类识别外层操作：%s → %s", (sql, kind) => {
  expect(recordedEntry({ id: "recorded", sql, sites: [] }).kind).toBe(kind);
});
it("录制去重；按调用位置和骨架分开计数，不把完全未知模板算覆盖", () => {
  const dir = mkdtempSync(join(tmpdir(), "omem-record-check-")), file = join(dir, "sql.jsonl");
  try {
    const rows = [
      { kind: "sql", id: "a", sql: "select id from things where id in (?,?)" },
      { kind: "site", id: "a", entry: "all", frames: [{ file: "src/build.ts", line: 10, column: 1 }, { file: "src/build.ts", line: 30, column: 1 }] },
      { kind: "sql", id: "a", sql: "select id from things where id in (?,?)" },
      { kind: "sql", id: "b", sql: "update things set ready=1 where id=?" },
      { kind: "site", id: "b", entry: "run", frames: [{ file: "src/build.ts", line: 50, column: 1 }] },
      { kind: "sql", id: "fixture", sql: "create table fixture(id text)" },
      { kind: "site", id: "fixture", entry: "exec", frames: [] },
    ];
    writeFileSync(file, rows.map(r => JSON.stringify(r)).join("\n") + "\n");
    const queries = readRecording(file); expect(queries).toHaveLength(3);
    const inventory: Inventory = { version: 2, filesScanned: 1, sqlExports: [], functions: { sync: 0, async: 0 }, connections: [], direct: [], entryCalls: [], literals: [], statements: [
      entry("select ${…}", 10), entry("select id from things where id in (${…})", 20), entry("${…}", 30), entry("ready=1", 40, true),
    ] };
    const result = recordingCoverage(inventory, queries);
    expect(result.points.map(p => [p.ids, p.method])).toEqual([[['a'], "location"], [['a'], "skeleton"], [[], undefined]]);
    expect(result.fragments[0].ids).toEqual(["b"]); expect(result.fragments[0].method).toBe("skeleton");
    expect(result.additional).toHaveLength(2); expect(result.fixtures).toBe(1);
    expect(canonicalSql("select \"id\" from things where id = ?2 -- comment")).toBe(canonicalSql("SELECT id FROM things WHERE id=?"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
