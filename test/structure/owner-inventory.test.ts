import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { classifySource, collectInventory, estimateDefaultCalls, renderMarkdown, summarize } from "../../scripts/owner-inventory.ts";

const entries = (code: string) => classifySource(code, "src/example.ts", []);
describe("OWNER 盘点", () => {
  it("模块下的 jobs 目录沿用原来 jobs.ts 的后台任务标记", () => {
    const background = (file: string) => classifySource("read(OWNER);", file, [])[0].background;
    expect(background("src/agents/jobs.ts")).toBe(true);
    expect(background("src/context/sources/jobs/ingest.ts")).toBe(true);
    expect(background("src/kernel/agent/jobs/periodic.ts")).toBe(true);
    expect(background("src/kernel/agent/http/jobs-list.ts")).toBe(false);
  });

  it.each([
    ["default", "function read(user = OWNER) {}"],
    ["default", "const user = input ?? OWNER;"],
    ["default", "const user = input || OWNER;"],
    ["default", "function read({user = OWNER} = {}) {}"],
    ["default", "function routes(who = () => OWNER) {}"],
    ["literal", "startRun({userId: OWNER});"],
    ["literal", "read(app, OWNER);"],
    ["gate", "function editSettings(user) { if (user !== OWNER) throw new Error(); }"],
    ["gate", "function confirm(user) { return user === OWNER; }"],
    ["owner-of", "if (connection.userId !== OWNER) return;"],
    ["recipient", "notifyUser(app, OWNER, message);"],
    ["payer", "selectAccount(app, OWNER);"],
    ["other", "import { OWNER } from './users.ts';"],
    ["other", "const { OWNER } = await import('./users.ts');"],
    ["other", "type User = typeof OWNER;"],
    ["other", "userName(app, OWNER);"],
    ["pending", "const selected = flag ? OWNER : user;"],
  ])("%s：%s", (category, code) => {
    expect(entries(code).map(e => e.category)).toEqual([category]);
  });
  it("缺省优先于通知和账号上下文；比较归属优先于退出分支", () => {
    expect(entries("notifyUser(app, user ?? OWNER); selectAccount(app, user || OWNER);").map(e => e.category)).toEqual(["default", "default"]);
    expect(entries("function confirmConnection(user) { if (connection.userId !== OWNER) return; }")[0].category).toBe("owner-of");
    expect(entries("function confirm(user) { if (user !== OWNER) return; }")[0].gateKind).toBe("decision");
    expect(entries("function editSettings(user) { if (user !== OWNER) return; }")[0].gateKind).toBe("admin");
    expect(entries("function read(user) { if (user !== OWNER) return; }")[0].gateKind).toBeUndefined();
  });
  it("括号和类型断言仍保留语法类别；注释与字符串不计数", () => {
    const found = entries("// OWNER\nconst text = 'OWNER';\nread((OWNER as string));\nconst user = input ?? (OWNER);");
    expect(found.map(e => [e.line, e.category])).toEqual([[3, "literal"], [4, "default"]]);
  });
  it("缺省回调中的资源比较保持归属分类", () => {
    expect(entries("function credentialSharing(scope = user => user === OWNER) {}")[0].category).toBe("owner-of");
  });
  it("同一行逐个定位；按文件、函数、行、列与原类别应用人工覆盖", () => {
    const code = "function read() { const a = yes ? OWNER : no; const b = no ? OWNER : yes; }";
    const found = entries(code);
    const overrides = [{ file: "src/example.ts", function: "read", line: 1, column: found[0].column, from: "pending" as const, category: "recipient" as const, reason: "复核为收件人" }];
    expect(classifySource(code, "src/example.ts", overrides).map(e => e.category)).toEqual(["recipient", "pending"]);
    expect(classifySource(code, "src/other.ts", overrides).map(e => e.category)).toEqual(["pending", "pending"]);
    expect(classifySource("function read(user = OWNER) {}", "src/example.ts", [{ file: "src/example.ts", category: "literal", reason: "不能覆盖缺省" }])[0].category).toBe("default");
  });
  it("按具名函数估算漏传和显式 undefined；带展开参数时写没数", () => {
    const code = "function read(app, user = OWNER) {} read(app); read(app, user); read(app, undefined); read(app, void 0);";
    const found = entries(code);
    estimateDefaultCalls(found, [{ file: "src/example.ts", code }]);
    expect(found[0].parameter).toEqual({ name: "user", index: 1, omittedCalls: 1, explicitUndefinedCalls: 2 });
    const spread = entries(code);
    estimateDefaultCalls(spread, [{ file: "src/example.ts", code: code + "read(...args);" }]);
    expect(spread[0].parameter?.omittedCalls).toBeNull();
  });
  it("统计按引用计数、按类别去重文件，Markdown 与 JSON 共用统计", () => {
    const found = [...classifySource("function editSettings(u) { if (u !== OWNER) return; } read(OWNER); read(OWNER);", "src/core/example.ts", []), ...entries("function confirm(u) { return u === OWNER; }")];
    const inventory = summarize(found, 2);
    expect(inventory.counts.literal).toEqual({ references: 2, files: 1 });
    expect(inventory.directories.core.literal).toBe(2);
    expect(inventory.gates).toEqual({ admin: 1, decision: 1, pending: 0 });
    expect(renderMarkdown(inventory)).toContain("| literal | 2 | 1 |");
    expect(JSON.parse(JSON.stringify(inventory)).entries).toHaveLength(4);
  });
  it("定时任务标记只取后台文件形状", () => {
    expect(classifySource("run(OWNER)", "src/agents/jobs.ts")[0].background).toBe(true);
    expect(classifySource("run(OWNER)", "src/agents/sample-job.ts")[0].background).toBe(true);
    expect(classifySource("run(OWNER)", "src/core/scheduler.ts")[0].background).toBe(true);
    expect(classifySource("run(OWNER)", "src/agents/job-options.ts")[0].background).toBe(false);
  });
  it("递归扫描 src 下的 TypeScript，其他目录和字符串不混入", () => {
    const root = mkdtempSync(join(tmpdir(), "omem-owner-inventory-"));
    try {
      mkdirSync(join(root, "src", "core", "nested"), { recursive: true });
      mkdirSync(join(root, "test"));
      writeFileSync(join(root, "src", "core", "nested", "sample.ts"), "read(OWNER);");
      writeFileSync(join(root, "src", "empty.ts"), "const text = 'OWNER';");
      writeFileSync(join(root, "test", "ignored.ts"), "read(OWNER);");
      const inventory = collectInventory(root, []);
      expect(inventory.filesScanned).toBe(2);
      expect(inventory.entries.map(e => [e.file, e.category])).toEqual([["src/core/nested/sample.ts", "literal"]]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
