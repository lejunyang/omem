import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { collectInventory } from "../../scripts/sql-inventory.ts";
import { inspectRecordedPlans, inspectSqlPlans, newSqlPlanIssues } from "../../scripts/sql-plan-guard.ts";

describe("大表查询计划", () => {
  it("仓库的查询没有新增扫描或无法生成计划的语句", async () => {
    const inventory = collectInventory();
    const plans = await inspectSqlPlans(inventory.statements);
    const errors = newSqlPlanIssues(plans.issues);
    expect(errors, "新增大表扫描或无法生成计划的 SQL。检查索引和过滤条件，详见 docs/v2/dev-conventions.md\n" + errors.join("\n")).toEqual([]);
  }, 60_000);
  it("按语句和出现次数检查整表、整索引遍历和只按可见性找材料，放过索引定位和只读一行的存在性检查", async () => {
    const entry = { file: "src/query.ts", line: 10, function: "example", origin: "helper", kind: "select", unresolved: false } as const;
    const check = (sql: string) => inspectSqlPlans([{ ...entry, sql }]);
    const scan = (await check("select a.id from sources as a where length(a.title) > ? limit 1")).issues;
    expect(scan).toHaveLength(1);
    expect(scan[0].message).toContain("src/query.ts:10  sources  SCAN a");
    const baseline = [scan[0].key];
    expect(newSqlPlanIssues(scan, baseline)).toEqual([]);
    expect(newSqlPlanIssues([...scan, ...scan], baseline)).toEqual([scan[0].message]);
    const changed = (await check("select a.id from sources as a where length(a.uri) > ? limit 1")).issues;
    expect(newSqlPlanIssues(changed, baseline)).toHaveLength(1);
    const walk = (await check("select f.target from stored_file_refs f indexed by stored_files_by_target order by f.target")).issues;
    expect(walk[0].message).toContain("SCAN f USING COVERING INDEX");
    const broad = (await check("select f.name from stored_file_refs as f where f.origin in ('sources','lark_messages')")).issues;
    expect(broad[0].message).toContain("SEARCH f USING PRIMARY KEY (origin=?)");
    expect((await check("select 1 from stored_file_refs where origin in ('sources','lark_messages') limit 1")).issues).toEqual([]);
    expect(await check("select f.name from stored_file_refs f where f.target=? and f.origin=?")).toMatchObject({ explained: 1, issues: [] });
    const open = (await check("select s.title from sources s where s.id in (select value from json_each(?)) and s.visibility = 'space'")).issues;
    expect(open[0].message).toContain("SEARCH s USING INDEX sources_visibility (visibility=?)");
    expect((await check("select s.title from sources s where s.id in (select value from json_each(?)) and +s.visibility = 'space'")).issues).toEqual([]);
    expect((await check("select 1 from run_artifacts limit 1")).issues).toEqual([]);
    expect((await check("select missing_column from runs")).issues[0].key).toMatch(/^unplanned /);
    expect((await inspectSqlPlans([{ ...entry, sql: "select * from runs", unresolved: true }])).explained).toBe(0);
  });
  it("检查测试录到的动态 SQL，忽略只由夹具调用的语句", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omem-sql-plans-"));
    try {
      const path = join(dir, "statements.jsonl");
      const query = async (sql: string) => {
        writeFileSync(path, [
          { kind: "sql", id: "a", sql },
          { kind: "site", id: "a", entry: "all", frames: [{ file: "src/query.ts", line: 7, column: 5 }] },
          { kind: "sql", id: "b", sql: "select * from runs" },
          { kind: "site", id: "b", entry: "all", frames: [] },
        ].map(row => JSON.stringify(row)).join("\n"));
        return inspectRecordedPlans(path);
      };
      const before = await query("select id from sources where space_id in (?, ?)");
      expect(before).toMatchObject({ explained: 1, issues: [] });
      const after = await query("select id from sources where lower(title) in (?, ?)");
      expect(after.explained).toBe(1);
      expect(newSqlPlanIssues(after.issues, before.issues.map(i => i.key))[0]).toContain("src/query.ts:7  sources  SCAN");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
