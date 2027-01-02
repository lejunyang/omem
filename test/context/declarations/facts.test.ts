import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TOOL_GROUPS } from "../../../src/agents/tool-help.ts";
import { configSchema } from "../../../src/core/config.ts";
import { all, openDb } from "../../../src/core/db.ts";
import { runKinds as coreRunKinds } from "../../../src/kernel/agent/run/run-kinds.ts";
import { moduleList } from "../../../src/app/module-list.ts";
// Core run kinds and the modules own (a kind named after its module is only in the manifest runKinds).
const runKinds = [...new Set([...coreRunKinds, ...moduleList.flatMap(m => [...(m.adopts?.runKinds ?? []), ...Object.keys(m.runKinds ?? {})])])];
import {
  clearContextRegistryForTests, contextDeclaration, contextDeclarations, contextKindsForTool,
  registerContext, validateContextRegistry,
} from "../../../src/kernel/modules/context-registry.ts";
import { contextDeclarations as sources } from "../../../src/context/sources/context.ts";
import { contextDeclarations as pages } from "../../../src/context/wiki/context.ts";
import { contextDeclarations as memory } from "../../../src/context/memory/context.ts";
import { contextDeclarations as metrics } from "../../../src/context/metrics/context.ts";
import { contextDeclarations as search } from "../../../src/context/search/context.ts";
import { contextDeclarations as items } from "../../../src/context/items/context.ts";
import { contextDeclarations as work } from "../../../src/context/work/context.ts";
import { contextDeclarations as skills } from "../../../src/context/skills/context.ts";
import { contextDeclarations as profiles } from "../../../src/context/profiles/context.ts";
import { contextDeclarations as agents } from "../../../src/kernel/agent/prompt/context.ts";
import { contextDeclarations as asks } from "../../../src/kernel/asks/context.ts";
import { contextDeclarations as flows } from "../../../src/loops/flows/context/declarations.ts";
import { contextDeclarations as cases } from "../../../src/loops/intake/context.ts";
import { contextDeclarations as repoLessons } from "../../../src/loops/coding/context.ts";

// §2.2 首批完整集合；与提供方声明独立维护，连同逐槽 input 名一起核对。
const firstBatch = [
  ["memory.lessons", "environment", "LessonsInput"],
  ["memory.passive", "task", "PassiveTaskInput"],
  ["memory.passive", "turn", "PassiveTurnInput"],
  ["people.context", "task", "PeopleContextTaskInput"],
  ["people.context", "cold", "PeopleContextColdInput"],
  ["metrics.focus", "turn", "MetricsFocusTurnInput"],
  ["work.summary", "cold", "WorkSummaryColdInput"],
  ["work.summary", "turn", "WorkSummaryTurnInput"],
  // 空间 Wiki 的目录提纲目录，不在首批里。
  ["pages.outline", "environment", "WikiOutlineEnvironmentInput"],
  ["items.focus", "turn", "ItemsFocusTurnInput"],
  ["items.ingest", "task", "IngestItemsTaskInput"],
  ["skills.mounted", "environment", "SkillsMountedEnvironmentInput"],
  ["skills.index", "environment", "SkillsIndexEnvironmentInput"],
  ["skills.personal", "environment", "SkillsPersonalEnvironmentInput"],
  ["skills.suggest", "task", "SkillsSuggestTaskInput"],
  ["skills.suggest", "turn", "SkillsSuggestTurnInput"],
  ["agents.index", "environment", "AgentsIndexEnvironmentInput"],
  // 技能种类关着时角色或档案自己点名的技能（N8b），不在首批里。
  ["agents.skills", "environment", "AgentsSkillsEnvironmentInput"],
  ["cases.focus", "turn", "CasesFocusTurnInput"],
  // 对话前列出可能用得上的材料和页面，不在首批里。
  ["search.opening", "task", "OpeningTaskInput"], ["search.opening", "turn", "OpeningTurnInput"],
  ["cases.near", "task", "CasesNearTaskInput"], ["cases.near", "turn", "CasesNearTurnInput"],
  ["cases.playbook", "task", "CasesPlaybookTaskInput"], ["cases.playbook", "turn", "CasesPlaybookTurnInput"],
  ["repo.lessons", "task", "RepoLessonsTaskInput"],
] as const;


const providers = [
  { owner: "sources", declarations: sources }, { owner: "wiki", declarations: pages },
  { owner: "memory", declarations: memory }, { owner: "metrics", declarations: metrics },
  { owner: "search", declarations: search },
];
const facts = providers.flatMap(provider => provider.declarations);

let restore: () => void;
beforeEach(() => { restore = clearContextRegistryForTests(); });
afterEach(() => { restore(); });

describe("事实种类声明", () => {
  it("八个种类 ID 唯一，登记保留归属且硬依赖可校验", () => {
    expect(facts.map(fact => fact.id).sort()).toEqual(["chats", "definitions", "memory", "metrics", "pages", "people", "search", "sources"]);
    for (const { owner, declarations } of providers) registerContext(owner, declarations);
    expect(contextDeclarations()).toHaveLength(8);
    for (const { owner, declarations } of providers)
      for (const declaration of declarations) expect(contextDeclaration(declaration.id)).toEqual({ owner, declaration });
    expect(validateContextRegistry).not.toThrow();
  });

  it("共享读工具聚合材料、聊天和记忆，保留读写方向", () => {
    for (const { owner, declarations } of providers) registerContext(owner, declarations);
    expect(contextKindsForTool("read_source", "read")).toEqual(expect.arrayContaining(["sources", "chats", "memory"]));
    expect(contextKindsForTool("read_source", "write")).toEqual([]);
    expect(contextKindsForTool("write_file", "write")).toEqual(["sources", "definitions"]);
  });

  it("材料和检索不可关，检索支撑没有独立事实参加检索", () => {
    expect(facts.filter(fact => !fact.switchable).map(fact => fact.id).sort()).toEqual(["search", "sources"]);
    expect(facts.filter(fact => fact.read.search).map(fact => fact.id).sort()).toEqual(["chats", "definitions", "memory", "pages", "people", "sources"]);
    for (const fact of facts) {
      expect(fact.promotion).toEqual([]);
      expect(fact.scopes).not.toContain("library");
    }
  });

  it("声明中的读写与条件工具都在现有工具分组内", () => {
    const known = new Set(TOOL_GROUPS.flatMap(group => group.tools));
    for (const fact of facts) {
      const tools = [
        ...fact.read.tools ?? [], ...fact.write.tools,
        ...fact.read.injections.flatMap(injection => injection.condition?.tools?.flat() ?? []),
      ];
      for (const tool of tools) expect(known.has(tool), `${fact.id}: ${tool}`).toBe(true);
    }
  });

  it("声明的存储表都在临时库的迁移结果中", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omem-facts-"));
    const db = openDb(join(dir, "facts.db"));
    try {
      const tables = new Set((await all<{ name: string }>(db, "select name from sqlite_master where type = 'table'")).map(table => table.name));
      for (const fact of facts)
        for (const table of [...fact.storage.tables ?? [], ...(fact.storage.subsetOf ?? []).flatMap(s => s.tables)]) expect(tables.has(table), `${fact.id}: ${table}`).toBe(true);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("口径共用 sources 存储，画像的页面输入不成为硬依赖", () => {
    expect(metrics.find(fact => fact.id === "definitions")).toMatchObject({ storage: { subsetOf: [{ kind: "sources", tables: ["sources"], where: ["uri like 'work/数据/口径/%'"] }] }, version: ["latest"], requires: ["sources"] });
    expect(metrics.find(fact => fact.id === "definitions")?.storage.files).toBeUndefined();
    expect(sources.find(fact => fact.id === "people")?.scopes).toEqual(["space"]);
    expect(sources.find(fact => fact.id === "people")?.requires).toEqual(["sources"]);
    expect(sources.find(fact => fact.id === "chats")?.write.tools).toEqual([]);
    expect(pages[0].version).toEqual(["git"]);
    expect(memory[0].version).toEqual(["supersede"]);
    const known = new Set<string>(runKinds);
    for (const fact of facts)
      for (const consumer of fact.maintenance) expect(known.has(consumer), `${fact.id}: ${consumer}`).toBe(true);
  });

  it("事实注入按逻辑 ID 唯一声明，slots 和 inputs 保留每个槽", () => {
    const injections = facts.flatMap(fact => fact.read.injections.map(injection => ({ kind: fact.id, injection })));
    expect(injections.map(({ kind, injection }) => [kind, injection.id, injection.slots, injection.inputs])).toEqual([
      ["people", "people.context", ["task", "cold"], { task: "PeopleContextTaskInput", cold: "PeopleContextColdInput" }],
      ["pages", "pages.outline", ["environment"], { environment: "WikiOutlineEnvironmentInput" }],
      ["memory", "memory.lessons", ["environment"], { environment: "LessonsInput" }],
      ["memory", "memory.passive", ["task", "turn"], { task: "PassiveTaskInput", turn: "PassiveTurnInput" }],
      ["metrics", "metrics.focus", ["turn"], { turn: "MetricsFocusTurnInput" }],
      ["search", "search.opening", ["task", "turn"], { task: "OpeningTaskInput", turn: "OpeningTurnInput" }],
    ]);
    for (const { kind, injection } of injections) expect(injection.condition?.predicate).toMatch(new RegExp(`^${kind}\\.`));
    expect(new Set(injections.map(({ injection }) => injection.id)).size).toBe(injections.length);
    expect(sources.find(fact => fact.id === "sources")!.read.injections).toEqual([]);
    expect(metrics.find(fact => fact.id === "metrics")!.read.injections[0]).toMatchObject({
      order: 10, condition: { when: [["chat"]], predicate: "metrics.focus" },
      group: "focus", budgets: [{ unit: "chars", max: 235 }],
    });
  });

  it("全部声明登记后的 ID/槽集合恰好等于首批表，inputs 精确覆盖且逻辑 ID 不重复", () => {
    const allProviders = [...providers,
      { owner: "items", declarations: items }, { owner: "work", declarations: work },
      { owner: "skills", declarations: skills }, { owner: "profiles", declarations: profiles },
      { owner: "agents", declarations: agents }, { owner: "asks", declarations: asks },
      { owner: "flows", declarations: flows }, { owner: "intake", declarations: cases },
      { owner: "coding", declarations: repoLessons },
    ];
    expect(contextDeclarations()).toEqual([]);
    for (const { owner, declarations } of allProviders) registerContext(owner, declarations);
    expect(validateContextRegistry).not.toThrow();
    const injections = contextDeclarations().flatMap(({ declaration }) => declaration.read.injections);
    expect(new Set(injections.map(injection => injection.id)).size).toBe(injections.length);
    for (const injection of injections) {
      expect(injection.slots.length, injection.id).toBeGreaterThan(0);
      expect(new Set(injection.slots).size, injection.id).toBe(injection.slots.length);
      expect(Object.keys(injection.inputs).sort(), injection.id).toEqual([...injection.slots].sort());
    }
    const actual = injections.flatMap(injection => injection.slots.map(slot =>
      [injection.id, slot, injection.inputs[slot]].join(":")));
    expect(actual.sort()).toEqual(firstBatch.map(row => row.join(":")).sort());
  });

  it("注入预算与现有常量和设置默认值一致", () => {
    const lessons = readFileSync("src/kernel/agent/run/lessons.ts", "utf8");
    const limits = ["STANDING_PREFS", "OWN_TOLD", "OWN_PREFS", "OWN_TOLD", "TASK_LESSONS"]
      .map(name => Number(new RegExp(`const ${name} = (\\d+);`).exec(lessons)![1]));
    expect(memory[0].read.injections.find(injection => injection.id === "memory.lessons")?.budgets?.map(budget => budget.max)).toEqual(limits);
    for (const injection of memory[0].read.injections.filter(injection => injection.id === "memory.passive"))
      expect(injection.budgets).toEqual([{ unit: "items", max: configSchema.parse({}).memory.passive.limit, setting: "memory.passive.limit" }]);
    const people = readFileSync("src/context/sources/run-context.ts", "utf8");
    const defaults = /const LIMITS = \{([^}]+)\}/.exec(people)![1];
    const caps = ["chars", "chats", "people", "lines"].map(name => Number(new RegExp(`\\b${name}: (\\d+)`).exec(defaults)![1]));
    for (const injection of sources.find(fact => fact.id === "people")!.read.injections)
      expect(injection.budgets?.map(budget => budget.max)).toEqual(caps);
    expect(sources.find(fact => fact.id === "sources")!.read.injections).toEqual([]);
  });

  it.each(providers)("$owner 声明只导入类型，能作为原生入口加载且不自动登记", ({ owner }) => {
    const path = `src/context/${owner}/context.ts`;
    const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
    const imports = source.statements.filter(ts.isImportDeclaration);
    expect(imports).toHaveLength(1);
    expect(imports[0].importClause?.isTypeOnly).toBe(true);
    expect(execFileSync(process.execPath, ["--input-type=module", "-e", `
      const registry = await import('./src/kernel/modules/context-registry.ts');
      const declarations = await import('./${path}');
      if (!declarations.contextDeclarations.length || registry.contextDeclarations().length) throw new Error('unexpected registration');
      console.log('loaded');
    `], { encoding: "utf8", windowsHide: true }).trim()).toBe("loaded");
  });
});
