import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TOOL_GROUPS } from "../../../src/agents/tool-help.ts";
import { all } from "../../../src/core/db.ts";
import { contextDeclarations as items } from "../../../src/context/items/context.ts";
import { contextDeclarations as work } from "../../../src/context/work/context.ts";
import { contextDeclarations as flows } from "../../../src/loops/flows/context/declarations.ts";
import { contextDeclarations as asks } from "../../../src/kernel/asks/context.ts";
import { runKinds as coreRunKinds } from "../../../src/kernel/agent/run/run-kinds.ts";
import { moduleList } from "../../../src/app/module-list.ts";
import type { ContextDeclaration } from "../../../src/kernel/modules/context-types.ts";
// Core run kinds and the modules own (a kind named after its module is only in the manifest runKinds).
const runKinds = [...new Set([...coreRunKinds, ...moduleList.flatMap(m => [...(m.adopts?.runKinds ?? []), ...Object.keys(m.runKinds ?? {})])])];
import {
  clearContextRegistryForTests, contextDeclaration, contextDeclarations, contextKindsForTool,
  registerContext, validateContextRegistry,
} from "../../../src/kernel/modules/context-registry.ts";
import { sqliteTestApp } from "../../helpers.ts";

const providers = [
  { owner: "items", path: "src/context/items/context.ts", declarations: items },
  { owner: "work", path: "src/context/work/context.ts", declarations: work },
  { owner: "flows", path: "src/loops/flows/context/declarations.ts", declarations: flows },
  { owner: "asks", path: "src/kernel/asks/context.ts", declarations: asks },
];
const declarations = providers.flatMap(p => p.declarations);
const tools = new Set(TOOL_GROUPS.flatMap(g => g.tools));

/** 仅补本交办之外的种类，真实声明由其他提供方交办提供。 */
const dependency = (id: string): ContextDeclaration => ({
  id, label: id, switchable: false, scopes: [], storage: {},
  read: { search: false, injections: [] }, write: { tools: [] },
  origin: { refs: [], reader: "" }, version: [], maintenance: [], promotion: [],
});

let restore: () => void;
beforeEach(() => {
  restore = clearContextRegistryForTests();
  for (const p of providers) registerContext(p.owner, p.declarations);
});
afterEach(() => { restore(); });

describe("状态类种类声明", () => {
  it("六个固定种类各登记一次，保留提供方和真实的无环硬依赖", () => {
    expect(contextDeclarations().map(d => d.declaration.id).sort()).toEqual(["asks", "flows", "items", "lines", "requirements", "work"]);
    expect(new Set(declarations.map(d => d.id)).size).toBe(declarations.length);
    for (const p of providers) for (const d of p.declarations) expect(contextDeclaration(d.id)?.owner).toBe(p.owner);
    expect(contextDeclaration("lines")?.declaration.requires).toEqual(["items"]);
    expect(contextDeclaration("requirements")?.declaration.requires).toEqual(["search"]);
    expect(contextDeclaration("flows")?.declaration.requires).toEqual(["items", "asks"]);
    expect(contextDeclaration("work")?.declaration.requires).toEqual(["pages"]);
    expect(contextDeclaration("items")?.declaration.requires).toEqual([]);
    expect(contextDeclaration("asks")?.declaration.requires).toEqual([]);
    // 没有把遗漏或拼错的依赖自动补成假声明。
    registerContext("other-providers", [dependency("search"), dependency("pages")]);
    expect(validateContextRegistry).not.toThrow();
  });

  it("所有读写工具和条件工具都存在，维护者只使用真实运行种类", () => {
    for (const d of declarations) {
      for (const tool of [...(d.read.tools ?? []), ...d.write.tools, ...d.read.injections.flatMap(i => i.condition?.tools?.flat() ?? [])]) {
        expect(tools.has(tool), `${d.id} 的工具 ${tool}`).toBe(true);
      }
      for (const kind of d.maintenance) expect(runKinds as readonly string[]).toContain(kind);
      expect(d.promotion).toEqual([]);
      expect(new Set(d.write.tools).size).toBe(d.write.tools.length);
    }
  });

  it("声明的每张表都在临时 SQLite 库中真实存在", async () => {
    const app = await sqliteTestApp();
    try {
      const tables = new Set((await all<{ name: string }>(app.db, "select name from sqlite_master where type = 'table'")).map(t => t.name));
      for (const d of declarations) for (const table of [...d.storage.tables ?? [], ...(d.storage.subsetOf ?? []).flatMap(s => s.tables)]) expect(tables.has(table), `${d.id} 的表 ${table}`).toBe(true);
      expect(items.find(d => d.id === "items")?.storage.tables).toContain("items");
      // 工作线是 items 的子类：共用表写在 subsetOf，独占的只有下一步、跟进的人和里程碑。
      expect(items.find(d => d.id === "lines")?.storage.subsetOf?.[0]).toMatchObject({ kind: "items", where: ["kind = 'line'"] });
      expect(items.find(d => d.id === "lines")?.storage.subsetOf?.[0].tables).toContain("items");
      expect(items.find(d => d.id === "lines")?.storage.tables).toEqual(["item_next", "item_people", "item_milestones"]);
      expect(items.find(d => d.id === "requirements")?.storage.tables).toContain("req_nodes");
      expect(items.find(d => d.id === "requirements")?.storage.tables).not.toContain("items");
    } finally { app.db.close(); }
  });

  it("共用事项写工具按实际目标同时登记事项和线，需求写工具单独归需求", () => {
    for (const tool of ["upsert_item", "note_item_change", "settle_items", "propose_item_update", "resolve_item_proposal", "sync_assigned_item", "propose_lines", "submit_line_state"]) {
      expect(contextKindsForTool(tool, "write").filter(k => items.some(d => d.id === k)).sort()).toEqual(["items", "lines"]);
    }
    for (const tool of ["save_requirements", "report_tests"]) expect(contextKindsForTool(tool, "write")).toEqual(["requirements"]);
    expect(contextKindsForTool("split_requirements", "write")).toEqual(["items", "lines", "requirements"]);
    expect(contextKindsForTool("line_people", "write")).toEqual(["lines"]);
    expect(contextKindsForTool("upsert_item", "read")).toEqual([]);
    // 个人复查要核实本人的原提问和答复，提议和决定仍走待决。
    expect(contextKindsForTool("read_item", "read")).toEqual(["items", "lines", "flows", "asks"]);
    expect(contextKindsForTool("propose_item_commitment", "write")).toEqual(["items", "lines", "asks"]);
  });

  it("核心待决不可关闭，草稿仍存 asks，不新增知识晋升", () => {
    expect(asks).toHaveLength(1);
    expect(asks[0]).toMatchObject({ id: "asks", switchable: false, scopes: ["personal"], read: { search: false, injections: [] }, promotion: [] });
    expect(asks[0].storage.tables).toContain("asks");
    expect(contextKindsForTool("ask_user", "write")).toEqual(["asks"]);
    expect(contextKindsForTool("wait_answer", "read")).toEqual(["asks"]);
    for (const d of declarations.filter(d => d.id !== "asks")) expect(d.switchable).toBe(true);
  });

  it("会后整理同时登记事项时间线、工作线和关联确认待决", () => {
    expect(contextKindsForTool("meeting_outcomes", "write")).toEqual(["items", "lines", "asks"]);
  });

  it("流程工具按调用链登记待决写入，包含启动和重开时推进产生的卡片", () => {
    for (const tool of ["flow_start", "stage_report", "stage_reopen", "submit_flow_reconcile"]) {
      expect(contextKindsForTool(tool, "write"), tool).toEqual(["items", "lines", "flows", "asks"]);
    }
    expect(contextKindsForTool("save_flow", "write")).toEqual(["flows", "asks"]);
  });

  it("焦点只在事项声明组合，预算沿用设置，近况覆盖冷启动和续轮", async () => {
    const app = await sqliteTestApp();
    try {
      const focus = declarations.flatMap(d => d.read.injections.map(i => ({ kind: d.id, injection: i }))).filter(i => i.injection.id === "items.focus");
      expect(focus).toHaveLength(1);
      expect(focus[0]).toEqual({ kind: "items", injection: {
        id: "items.focus", slots: ["turn"], inputs: { turn: "ItemsFocusTurnInput" }, order: 20, group: "focus",
        condition: { when: [["chat"]], predicate: "items.focus" },
        budgets: [{ unit: "chars", max: app.config.sessions.turnContextChars, setting: "sessions.turnContextChars" }],
      } });
      const summary = work[0].read.injections;
      expect(summary).toHaveLength(1);
      expect(summary[0]).toMatchObject({
        slots: ["cold", "turn"], inputs: { cold: "WorkSummaryColdInput", turn: "WorkSummaryTurnInput" }, order: 10,
      });
      for (const i of summary) expect(i).toMatchObject({
        id: "work.summary", condition: { when: [["chat"]], predicate: "work.summary" },
        budgets: [{ unit: "chars", max: app.config.workState.briefChars, setting: "workState.briefChars" }],
      });
      expect(app.config.sessions.turnContextChars).toBe(1800);
      expect(app.config.workState.briefChars).toBe(500);
      // 跟进用 note_item_change，单独在等回音的事项用 notify。两者共用“关联的事项”。
      const byTool = declarations.flatMap(d => d.read.injections).filter(i => !i.condition?.predicate);
      expect(byTool.map(i => [i.id, i.condition?.tools])).toEqual([["items.ingest", [["note_item_change", "notify"]]]]);
      for (const d of declarations) for (const i of d.read.injections) if (!byTool.includes(i)) expect(i.condition?.predicate).toMatch(new RegExp(`^${d.id}\\.`));
      expect(declarations.flatMap(d => d.read.injections.flatMap(i => i.slots.map(slot => `${i.id}:${slot}`)))).toHaveLength(4);
    } finally { app.db.close(); }
  });

  it.each(providers)("$path 只引入类型且能作为原生 Node 独立入口加载", ({ path }) => {
    const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const imports = source.statements.filter(ts.isImportDeclaration);
    expect(imports).toHaveLength(1);
    expect(imports[0].importClause?.isTypeOnly).toBe(true);
    const values = source.statements.filter(s => !ts.isImportDeclaration(s));
    expect(values).toHaveLength(1);
    expect(ts.isVariableStatement(values[0])).toBe(true);
    expect(execFileSync(process.execPath, ["--input-type=module", "-e", `await import('./${path}'); console.log('loaded')`], {
      encoding: "utf8", windowsHide: true,
    }).trim()).toBe("loaded");
  });
});
