import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { afterEach, describe, expect, it } from "vitest";
import {
  baselineFile, collectContracts, compareBaseline, createBaseline, renderReport, repositoryInput, sqlAccesses, summary,
  type Baseline, type Consumer, type Input, type Kind,
} from "../../scripts/restructure/context-contracts.ts";
import { CORE_TOOLS, ROLE_TOOLS, expandTools } from "../../src/agents/tool-help.ts";

const root = new URL("../../", import.meta.url);
const fixture = (name: string) => readFileSync(new URL(`context-contracts-fixtures/${name}`, import.meta.url), "utf8");
const kind = (id: string, tables: string[] = [], read: string[] = [], write: string[] = [], files: string[] = []): Kind => ({
  id, storage: { tables, files }, read: { tools: read }, write: { tools: write },
});
const consumer = (id = "demo", reads: string[] = [], writes: string[] = [], roles: string[] = []): Consumer => ({
  directory: "src/loops/demo", declaration: { id, roles, runs: ["demo"], reads: reads.map(kind => ({ kind, required: false })), writes: writes.map(kind => ({ kind, required: false })) },
});
const input = (name?: string): Input => ({ kinds: [kind("memory", ["memories"])], consumers: [consumer()], roles: [],
  sources: name ? [{ file: `src/loops/demo/${name}.ts`, text: fixture(`${name}.ts.txt`) }] : [] });
function role(name: string, file: string) {
  const raw = fixture(file), meta = YAML.parse(raw.split("---")[1]) as { tools: string[] };
  return { name, file: `src/loops/demo/roles/${name}.md`, tools: meta.tools };
}

// 整份同步、跑真实仓库和 CLI：用例之间让出事件循环。
afterEach(() => new Promise<void>(r => setImmediate(r)));

describe("context V0 静态契约", () => {
  it.each(["explicit-read", "explicit-write"])("%s：显式读写未声明会失败，声明后消失", name => {
    const data = input(name), report = collectContracts(data), direction = name === "explicit-read" ? "read" : "write";
    expect(report.gaps).toHaveLength(1);
    expect(report.gaps[0]).toMatchObject({ consumer: "demo", direction, kind: "memory", category: "implementation", line: 3 });
    const baseline = createBaseline(report, data.sources);
    expect(compareBaseline(baseline, { version: 1, gaps: {}, ambiguities: 0 }).errors).toHaveLength(1);
    data.consumers = [consumer("demo", direction === "read" ? ["memory"] : [], direction === "write" ? ["memory"] : [])];
    expect(collectContracts(data).gaps).toEqual([]);
  });

  it("共享读工具缺一个种类就失败；角色 writes:false 不过滤知识写工具", () => {
    const data = input();
    data.kinds = [kind("pages", [], ["read_page"], ["write_page"]), kind("people", [], ["read_page"], ["write_page"])];
    data.roles = [role("reader", "shared-read-tool.md")];
    data.roles[0].tools.push("write_page");
    data.consumers = [consumer("demo", ["pages"], ["pages"], ["reader"])];
    const report = collectContracts(data);
    expect(report.gaps.map(g => [g.direction, g.kind])).toEqual([["read", "people"], ["write", "people"]]);
    expect(report.consumers[0].inferred).toEqual({ read: ["pages", "people"], write: ["pages", "people"] });
    data.consumers = [consumer("demo", ["pages", "people"], ["pages", "people"], ["reader"])];
    expect(collectContracts(data).gaps).toEqual([]);
  });

  it("复用工具组展开和排除，CORE/ROLE 标记不额外授权", () => {
    const data = input();
    data.kinds = [kind("memory", [], ["recall"]), kind("items", [], ["list_items"]), kind("findings", [], [], ["record_findings"])];
    data.roles = [{ name: "reader", file: "roles/reader.md", tools: ["group:read", "-recall", "record_findings"] }];
    data.consumers = [consumer("demo", [], [], ["reader"])];
    const report = collectContracts(data);
    expect(report.consumers[0].tools).toEqual(expandTools(data.roles[0].tools).sort());
    expect(report.consumers[0].tools).not.toContain("recall");
    expect(report.consumers[0].tools).toContain("record_findings");
    expect(report.tools.find(t => t.name === "record_findings")).toMatchObject({ core: CORE_TOOLS.has("record_findings"), role: ROLE_TOOLS.includes("record_findings") });
    expect(report.gaps.some(g => g.kind === "findings" && g.direction === "write")).toBe(true);
  });

  it("按运行入口展开新增/拒绝工具，不遗漏角色外的交结果工具", () => {
    const data = input("run-tools");
    data.kinds = [kind("memory", [], ["recall"]), kind("findings", [], [], ["record_findings"])];
    data.roles = [{ name: "reader", file: "roles/reader.md", tools: ["recall"] }];
    data.consumers = [consumer("demo", [], [], ["reader"])];
    const report = collectContracts(data);
    expect(report.consumers[0].tools).toEqual(["record_findings"]);
    expect(report.gaps).toHaveLength(1);
    expect(report.gaps[0]).toMatchObject({ kind: "findings", direction: "write", file: "src/loops/demo/run-tools.ts", line: 3 });
  });

  it("动态拒绝工具进入歧义，不把可能已经拒绝的角色工具算成缺口", () => {
    const data = input("run-tools");
    data.kinds = [kind("memory", [], ["recall"]), kind("findings", [], [], ["record_findings"])];
    data.roles = [{ name: "reader", file: "roles/reader.md", tools: ["recall"] }];
    data.consumers = [consumer("demo", [], ["findings"], ["reader"])];
    data.sources[0].text = data.sources[0].text.replace('denyTools: ["recall"]', 'denyTools: dynamicTools()');
    const report = collectContracts(data);
    expect(report.gaps).toEqual([]);
    expect(report.consumers[0].uncertainTools).toEqual(["recall"]);
    expect(report.consumers[0].inferred).toEqual({ read: [], write: ["findings"] });
    expect(report.ambiguities.some(a => a.detail.includes("动态运行工具配置"))).toBe(true);
  });

  it.each(["aliases", "unknown-call"])("%s：逐行列入歧义，不伪造覆盖", name => {
    const report = collectContracts(input(name));
    expect(report.gaps).toEqual([]);
    expect(report.accesses).toEqual([]);
    expect(report.ambiguities.length).toBeGreaterThanOrEqual(2);
    expect(report.ambiguities.every(a => a.file === `src/loops/demo/${name}.ts` && a.line >= 3)).toBe(true);
  });

  it("字面量动态 import 解析到数据库入口，动态表名仍列歧义", () => {
    const report = collectContracts(input("dynamic-import"));
    expect(report.gaps).toEqual([]);
    expect(report.accesses).toEqual([]);
    expect(report.ambiguities.map(a => [a.line, a.detail])).toEqual([[3, "动态 SQL 表名"]]);
  });

  // 规则变了：V0 把同表的子类一起展开；现在没声明 where 的子类只算父种类，记进“子类没判定”。
  it("没声明 where 的子类不会被猜成子类，只算父种类", () => {
    const data = input("shared-table");
    data.kinds = [kind("pages", ["pages"]), { ...kind("people"), storage: { subsetOf: [{ kind: "pages", tables: ["pages"] }] } }];
    data.consumers = [consumer("demo", ["pages"], ["pages"])];
    const report = collectContracts(data);
    expect(report.gaps).toEqual([]);
    expect(report.consumers[0].inferred).toEqual({ read: ["pages"], write: ["pages"] });
    expect(report.subsetUndetermined.map(e => e.line)).toEqual([3, 4]);
  });

  it("无工具角色的任务输入可以多声明，不虚构工具或缺口", () => {
    const data = input();
    data.roles = [role("summary", "no-tools.md")];
    data.consumers = [consumer("demo", ["memory"], ["memory"], ["summary"])];
    const report = collectContracts(data);
    expect(report.gaps).toEqual([]);
    expect(report.consumers[0].tools).toEqual([]);
    expect(report.consumers[0].extra).toEqual({ read: ["memory"], write: ["memory"] });
    expect(renderReport(report)).toContain("多声明：memory");
  });

  it("文件存储目录识别显式读写，复制源读、目标写", () => {
    const data = input("files");
    data.kinds = [kind("skills", [], [], [], ["library/_skills/**"])];
    const report = collectContracts(data);
    expect(report.accesses.map(a => a.direction)).toEqual(["read", "write", "read", "read", "write"]);
    expect(report.gaps).toHaveLength(5);
    data.consumers = [consumer("demo", ["skills"], ["skills"])];
    expect(collectContracts(data).gaps).toEqual([]);
  });

  it("动态 SQL 表名列歧义，where 模板仍可识别静态表", () => {
    const report = collectContracts(input("dynamic-sql"));
    expect(report.gaps).toHaveLength(1);
    expect(report.gaps[0]).toMatchObject({ direction: "read", kind: "memory", line: 4 });
    expect(report.ambiguities.map(a => a.line)).toEqual([3, 5]);
  });

  it("词法遮蔽不误认数据库入口，块外仍可读取", () => {
    const report = collectContracts(input("scopes"));
    expect(report.accesses).toHaveLength(1);
    expect(report.accesses[0].line).toBe(10);
  });

  it("SQL 子查询分别识别写目标与读表，跳过注释/值/CTE 名", () => {
    expect(sqlAccesses(`with chosen as (select * from memories) update pages set body = 'from fake' where id in (select id from chosen join items on 1=1) -- from fake`)).toEqual([
      { direction: "write", table: "pages" }, { direction: "read", table: "memories" }, { direction: "read", table: "items" },
    ]);
    expect(sqlAccesses("select * from pages p, memories m where p.id=m.id")).toEqual([{ direction: "read", table: "pages" }, { direction: "read", table: "memories" }]);
    expect(sqlAccesses('delete from "pages" where id in (select id from [items])')).toEqual([
      { direction: "write", table: "pages" }, { direction: "read", table: "items" },
    ]);
  });

  it("静态知识封装和工具 handler 提供未映射工具依据", () => {
    const data = input();
    data.kinds = [{ ...kind("memory", ["memories"]), directory: "src/context/demo" }];
    data.sources = [
      { file: "src/context/demo/api.ts", text: 'import { all } from "../../core/db.ts"; export function inspect(db) { return all(db, "select * from memories"); }' },
      { file: "src/loops/demo/use.ts", text: 'import { inspect } from "../../context/demo/api.ts"; import { def } from "../../kernel/tools/registry.ts"; def({ name: "inspect_memory", handler: ctx => inspect(ctx.db) });' },
    ];
    const report = collectContracts(data);
    expect(report.unmapped).toContain("inspect_memory");
    expect(report.gaps.some(g => g.consumer === "demo" && g.kind === "memory")).toBe(true);
    // api.ts 在 memory 的提供方目录里，读 memories 是它自己的存储实现。
    expect(report.providerOwn).toBe(1);
    expect(report.ambiguities).toEqual([]);
  });

  it("多个同目录消费者不批量分摊，文件定位可消歧", () => {
    const data = input("explicit-read");
    data.consumers = [consumer("a"), consumer("b", ["memory"])];
    let report = collectContracts(data);
    expect(report.gaps).toEqual([]);
    expect(report.ambiguities[0].detail).toContain("消费者归属无法确定");
    data.consumers[0].declaration = { ...data.consumers[0].declaration, files: ["explicit-read.ts"] };
    report = collectContracts(data);
    expect(report.gaps[0].consumer).toBe("a");
  });

  it("基线按对象只减不增，不用一个消失的缺口兑换另一个", () => {
    const data = input("explicit-read"), before = createBaseline(collectContracts(data), data.sources);
    const moved = structuredClone(data);
    moved.sources[0].text = "\n" + moved.sources[0].text;
    expect(compareBaseline(createBaseline(collectContracts(moved), moved.sources), before).errors).toEqual([]);
    moved.sources[0].text += '\nimport { run } from "../../core/db.ts"; run(null, "delete from memories");';
    expect(compareBaseline(createBaseline(collectContracts(moved), moved.sources), before).errors).toHaveLength(1);
    const removed: Baseline = { version: 1, gaps: {}, ambiguities: 0 };
    expect(compareBaseline(removed, before).decreases).toHaveLength(1);
    expect(compareBaseline({ ...removed, ambiguities: 1 }, removed).errors).toEqual([]);
  });

  it("新扫描器可以独立原生加载", () => {
    execFileSync(process.execPath, ["--input-type=module", "-e", "await import('./scripts/restructure/context-contracts.ts')"], { cwd: fileURLToPath(root), timeout: 20_000, stdio: "pipe" });
  });

  it("真实 CLI 空基线报错；--update-baseline 列出新增并写入，之后检查通过", async () => {
    const directory = mkdtempSync(join(tmpdir(), "context-contracts-")), file = join(directory, "baseline.json");
    // 异步等子进程：三次加上后面的整仓扫描要一分多钟，同步等会让 vitest 以为这个进程没回应。
    const cli = (args: string[]) => new Promise<{ status: unknown; stdout: string; stderr: string; error: Error | null }>(done => {
      const child = execFile(process.execPath, ["scripts/restructure/context-contracts.ts", ...args, `--baseline=${file}`], {
        cwd: fileURLToPath(root), encoding: "utf8", timeout: 60_000, maxBuffer: 8 * 1024 * 1024,
      }, (error, stdout, stderr) => done({ status: child.exitCode, stdout, stderr, error }));
    });
    try {
      const empty = JSON.stringify({ version: 1, gaps: {}, ambiguities: 0 });
      writeFileSync(file, empty);
      const red = await cli([]);
      expect(red.status, red.error?.message).toBe(1);
      expect(red.stdout).toContain("条新增缺口");
      const updated = await cli(["--update-baseline"]);
      expect(updated.status, updated.stderr || updated.error?.message).toBe(0);
      expect(updated.stdout).toContain("新增：");
      expect(updated.stdout).toContain("已更新");
      expect(readFileSync(file, "utf8")).toBe(readFileSync(new URL(baselineFile, root), "utf8"));
      const green = await cli([]);
      expect(green.status, green.stderr || green.error?.message).toBe(0);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }, 120_000);

  it("真实仓库现有缺口留基线，扫描 60 秒内完成", async () => {
    const started = performance.now(), data = await repositoryInput(), report = collectContracts(data);
    const reviewer = report.consumers.find(c => c.id === "memory-review")!;
    expect(reviewer.tools).toContain("wait_answer");
    expect(reviewer.declared.read).not.toContain("asks");
    // 宿主统一授出的 wait_answer 只映射不可关的待决，不算缺口。
    expect(data.kinds.find(k => k.id === "asks")!.switchable).toBe(false);
    expect(report.gaps.some(g => g.consumer === "memory-review" && g.tool === "wait_answer")).toBe(false);
    const uncertain = report.consumers.filter(c => c.uncertainTools.includes("wait_answer"));
    expect(uncertain).toHaveLength(10);
    for (const c of uncertain) {
      expect(c.tools).toContain("wait_answer");
      expect(report.gaps.some(g => g.consumer === c.id && g.tool === "wait_answer")).toBe(false);
    }
    for (const name of ["guest", "gatekeeper"]) expect(data.roles.find(r => r.name === name)!.tools).not.toContain("wait_answer");
    const baseline = JSON.parse(readFileSync(new URL(baselineFile, root), "utf8")) as Baseline;
    const comparison = compareBaseline(createBaseline(report, data.sources), baseline);
    expect(comparison.errors, comparison.errors.join("\n")).toEqual([]);
    expect(new Set(data.kinds.map(k => k.id)).size).toBe(19);
    expect(summary(report).consumers).toBeGreaterThan(100);
    expect(performance.now() - started).toBeLessThan(60_000);
  }, 120_000);
});
