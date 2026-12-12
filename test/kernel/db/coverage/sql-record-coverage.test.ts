import { expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importedFiles, rankTests, initialClass, coverageSummary } from "../../../../scripts/sql-record-coverage.ts";
import type { SqlEntry } from "../../../../scripts/sql-inventory.ts";
import { recordingCoverage } from "../../../../scripts/sql-record-check.ts";

const point = (file: string, sql: string, origin: SqlEntry["origin"] = "helper"): SqlEntry => ({
  file, line: 1, sql, origin, static: false, kind: "select", sqlite: [], fragments: [], unresolved: true,
});
it("候选排序沿静态导入和 re-export 走过循环，跳过类型导入与动态导入", () => {
  const root = mkdtempSync(join(tmpdir(), "sql-coverage-"));
  try {
    mkdirSync(join(root, "test")); mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src/a.ts"), 'export { b } from "./b.ts";');
    writeFileSync(join(root, "src/b.ts"), 'import "./a.ts"; export const b = 1;');
    writeFileSync(join(root, "src/types.ts"), 'export type T = string;');
    writeFileSync(join(root, "test/a.test.ts"), 'import "../src/a.ts"; import type { T } from "../src/types.ts"; import { type T } from "../src/types.ts"; export { type T } from "../src/types.ts"; import("../src/types.ts");');
    writeFileSync(join(root, "test/b.test.ts"), 'import "../src/b.ts";');
    expect(importedFiles(join(root, "test/a.test.ts"))).toEqual([join(root, "src/a.ts")]);
    const ranked = rankTests(root, [point("src/a.ts", "select ${…}"), point("src/b.ts", "select ${…}"), point("src/b.ts", "select ${…}")]);
    expect(ranked.map(t => [t.file, t.direct, t.reachable])).toEqual([["test/b.test.ts", 2, 3], ["test/a.test.ts", 1, 3]]);
    expect(ranked[0].modules).toEqual(["src/a.ts", "src/b.ts"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
it("模块里的测试与顶层同名时，按相对路径分别统计并列出它经夹具访问的源码", () => {
  const root = mkdtempSync(join(tmpdir(), "sql-coverage-"));
  try {
    const dir = join(root, "test/loops/studies");
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src/store.ts"), "export const n = 1;");
    writeFileSync(join(root, "test/store.test.ts"), 'import "../src/store.ts";');
    writeFileSync(join(dir, "fixture.ts"), 'import "../../../src/store.ts";');
    writeFileSync(join(dir, "store.test.ts"), 'import "./fixture.ts";');
    const ranked = rankTests(root, [point("src/store.ts", "select 1")]);
    expect(ranked).toEqual([
      { file: "test/store.test.ts", direct: 1, reachable: 1, modules: ["src/store.ts"] },
      { file: "test/loops/studies/store.test.ts", direct: 0, reachable: 1, modules: ["src/store.ts"] },
    ]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
it("总覆盖率保留历史分母，骨架估计和位置确认分开", () => {
  const statements = [point("src/a.ts", "select ${…}"), { ...point("src/core/db.ts", "${…}", "migration"), function: "openDb" }];
  const coverage = recordingCoverage({ version: 2, filesScanned: 2, sqlExports: [], functions: { sync: 0, async: 0 }, statements,
    literals: [], connections: [], direct: [], entryCalls: [] }, [{ id: "sql", sql: "select 1", sites: [{ entry: "all", frames: [{ file: "src/a.ts", line: 1, column: 1 }] }] }]);
  expect(coverageSummary(coverage)).toMatchObject({ dynamic: 2, covered: 1, percent: 50, confirmed: 1, skeleton: 0, historical: 1 });
  expect(initialClass(statements[1])).toBe("历史初始化");
  expect(initialClass(point("src/a.ts", "${…}", "forwarded"))).toBe("转发或完整模板待定");
});
it("转发查询带包装 CTE 时按生成位置和片段骨架估计，未知模板及别处生成的同形 SQL 留作缺口", () => {
  const statements = [
    { ...point("src/build.ts", "select id from things where ready=${…}", "forwarded"), line: 20 },
    { ...point("src/build.ts", "${…}", "forwarded"), line: 30 },
    { ...point("src/build.ts", "select id from things where ready=${…}", "forwarded"), line: 40 },
  ];
  const coverage = recordingCoverage({ version: 2, filesScanned: 1, sqlExports: [], functions: { sync: 0, async: 0 }, statements,
    literals: [], connections: [], direct: [], entryCalls: [] }, [{ id: "cte", sql: "with scope as (select 1) select id from things where ready=1",
    sites: [{ entry: "all", frames: [{ file: "src/build.ts", line: 10, column: 1 }, { file: "src/build.ts", line: 20, column: 1 }, { file: "src/build.ts", line: 30, column: 1 }] }] }]);
  expect(coverage.points.map(p => [p.ids, p.method])).toEqual([[['cte'], "skeleton"], [[], undefined], [[], undefined]]);
});
