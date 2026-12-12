import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CORE_TOOLS, TOOL_GROUPS } from "../../../src/agents/tool-help.ts";
import { callTool } from "../../../src/agents/tools.ts";
import { configSchema } from "../../../src/core/config.ts";
import { all, openDb } from "../../../src/core/db.ts";
import { contextDeclarations as skills } from "../../../src/context/skills/context.ts";
import { contextDeclarations as profiles } from "../../../src/context/profiles/context.ts";
import { skillBlock } from "../../../src/context/skills/skill-suggest.ts";
import { contextDeclarations as agents } from "../../../src/kernel/agent/prompt/context.ts";
import { roleOverlay } from "../../../src/kernel/agent/prompt/builtin-roles.ts";
import { findSkill, readAgentSpec, saveAgentSpec } from "../../../src/kernel/agent/prompt/specs.ts";
import { runKinds } from "../../../src/kernel/agent/run/run-kinds.ts";
import {
  clearContextRegistryForTests, contextDeclarations, contextKindsForTool, registerContext, validateContextRegistry,
} from "../../../src/kernel/modules/context-registry.ts";
import type { ContextDeclaration } from "../../../src/kernel/modules/context-types.ts";
import { contextDeclarations as cases } from "../../../src/loops/intake/context.ts";
import { contextDeclarations as repoLessons } from "../../../src/loops/coding/context.ts";
import { WATCH_EXPERIENCE } from "../../../src/loops/intake/watch-trial.ts";
import { testApp } from "../../helpers.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const providers = [
  { owner: "skills", file: "src/context/skills/context.ts", declarations: skills },
  { owner: "profiles", file: "src/context/profiles/context.ts", declarations: profiles },
  { owner: "agents", file: "src/kernel/agent/prompt/context.ts", declarations: agents },
  { owner: "intake", file: "src/loops/intake/context.ts", declarations: cases },
  { owner: "coding", file: "src/loops/coding/context.ts", declarations: repoLessons },
];
const guides = providers.flatMap(p => p.declarations);
const injections = guides.flatMap(d => d.read.injections);
// F0 的材料声明由另一交办提供；这里仅补登记依赖需要的最小声明。
const source: ContextDeclaration = {
  id: "sources", label: "材料", switchable: false, scopes: ["space"], storage: {},
  read: { search: false, injections: [] }, write: { tools: [] },
  origin: { refs: [], reader: "" }, version: [], maintenance: [], promotion: [],
};

let restore: () => void;
beforeEach(() => {
  restore = clearContextRegistryForTests();
  for (const p of providers) registerContext(p.owner, p.declarations);
  registerContext("sources", [source]);
});
afterEach(() => { restore(); });

describe("H0 指南声明", () => {
  it("四个种类各登记一次，profiles 不增加种类，依赖校验通过", () => {
    expect(guides.map(d => d.id).sort()).toEqual(["agents", "cases", "repo-lessons", "skills"]);
    expect(new Set(guides.map(d => d.id)).size).toBe(guides.length);
    expect(profiles).toEqual([]);
    expect(contextDeclarations().map(r => r.declaration.id).sort()).toEqual(["agents", "cases", "repo-lessons", "skills", "sources"]);
    expect(validateContextRegistry).not.toThrow();
    expect(guides.every(d => d.switchable)).toBe(true);
  });

  it("注入段只归属一个种类，目录槽和建议槽保持草案约定", () => {
    expect(Object.fromEntries(guides.map(d => [d.id, d.read.injections.map(i => i.id)]))).toEqual({
      skills: ["skills.mounted", "skills.index", "skills.personal", "skills.suggest"],
      agents: ["agents.index"], cases: ["cases.near", "cases.playbook"], "repo-lessons": ["repo.lessons"],
    });
    expect(new Set(injections.map(i => i.id)).size).toBe(injections.length);
    expect(skills[0].read.injections.map(i => i.slot)).toEqual(["environment", "environment", "environment", "task"]);
    expect(agents[0].read.injections[0]).toMatchObject({ slot: "environment", condition: { tools: [["run_agent", "ask_agent"]] } });
    expect(skills[0].read.injections.every(i => i.condition?.tools?.[0].includes("read_skill"))).toBe(true);
    for (const d of guides) for (const i of d.read.injections) {
      if (i.condition?.predicate) expect(i.condition.predicate).toMatch(new RegExp(`^${d.id}\\.`));
    }
  });

  it("读写和条件中的每个工具名都在实际工具清单里", () => {
    const tools = new Set([...CORE_TOOLS, ...TOOL_GROUPS.flatMap(g => g.tools)]);
    for (const d of guides) {
      const declared = [...d.read.tools ?? [], ...d.write.tools, ...d.read.injections.flatMap(i => i.condition?.tools?.flat() ?? [])];
      for (const name of declared) expect(tools.has(name), `${d.id}: ${name}`).toBe(true);
    }
  });

  it.each([
    { target: "sample-profile", spec: "sample-profile", role: undefined, agent: undefined },
    { target: "reviewer", spec: undefined, role: "reviewer", agent: undefined },
    { target: "sample-profile", spec: undefined, role: undefined, agent: "sample-profile" },
  ])("save_skill 默认挂到 $target，写种类同时覆盖技能和档案", async ({ target, spec, role, agent }) => {
    const app = testApp();
    try {
      saveAgentSpec(app, { name: "sample-profile", description: "示例档案", prompt: "按材料回答。" }, "user");
      const result = await callTool({
        app, runId: null, spaceId: "personal", spaces: null, tools: null,
        actor: "agent", userId: "owner", spec, role,
      }, "save_skill", { name: "sample-method", description: "示例做法", body: "先查材料，再写结论。", agent });
      expect(result.isError, result.text).toBe(false);
      expect(result.text).toContain(`并挂到 ${target}`);
      expect(findSkill(app, "sample-method")?.body).toBe("先查材料，再写结论。");
      const mounted = role ? roleOverlay(app, role).skills.add : readAgentSpec(app, target).skills;
      expect(mounted).toContain("sample-method");
      expect(contextKindsForTool("save_skill", "write").slice().sort()).toEqual(["agents", "skills"]);
    } finally { app.db.close(); }
  });

  it("存储表在经过现有迁移的临时数据库中存在", () => {
    const db = openDb(":memory:");
    try {
      const tables = new Set(all<{ name: string }>(db, "select name from sqlite_master where type = 'table'").map(r => r.name));
      for (const d of guides) for (const table of d.storage.tables ?? []) expect(tables.has(table), `${d.id}: ${table}`).toBe(true);
    } finally { db.close(); }
  });

  it("技能支持三层，个人技能可提给空间或全库，其他种类没有晋升通路", () => {
    expect(skills[0].scopes).toEqual(["personal", "space", "library"]);
    expect(skills[0].promotion).toEqual([{ from: "personal", to: "space" }, { from: "personal", to: "library" }]);
    expect(agents[0].scopes).toEqual(["space", "library"]);
    expect(cases[0].scopes).toEqual(["space"]);
    expect(repoLessons[0].scopes).toEqual(["space"]);
    for (const d of [...agents, ...cases, ...repoLessons]) expect(d.promotion).toEqual([]);
    for (const d of guides) for (const id of d.maintenance) expect(runKinds).toContain(id);
  });

  it("skills.suggest 与建议代码保持默认最多 4 条、每条描述 120 字", () => {
    const suggest = injections.find(i => i.id === "skills.suggest")!;
    const defaults = configSchema.parse({});
    const implementation = readFileSync(new URL("../../../src/context/skills/skill-suggest.ts", import.meta.url), "utf8");
    const constant = implementation.match(/const DESCRIPTION_CHARS = (\d+);/);
    expect(constant).not.toBeNull();
    expect(defaults.agents.skillSuggest.limit).toBe(4);
    expect(Number(constant![1])).toBe(120);
    expect(suggest.budgets).toEqual([
      { unit: "items", max: defaults.agents.skillSuggest.limit, setting: "agents.skillSuggest.limit" },
      { unit: "chars", max: Number(constant![1]) },
    ]);
    const chars = suggest.budgets!.find(b => b.unit === "chars")!.max;
    const exact = skillBlock([{ name: "sample", description: "字".repeat(chars), score: 1 }]);
    expect(exact).toContain(`- sample：${"字".repeat(chars)}`);
    expect(exact).not.toContain("…");
    expect(skillBlock([{ name: "sample", description: "字".repeat(chars + 1), score: 1 }])).toContain(`- sample：${"字".repeat(chars)}…`);
  });

  it("案例预算与关注入口一致，仓库经验预算沿用配置默认值", () => {
    expect(cases[0].read.injections.find(i => i.id === "cases.near")!.budgets).toEqual([{ unit: "items", max: WATCH_EXPERIENCE.cases }]);
    expect(cases[0].read.injections.find(i => i.id === "cases.playbook")!.budgets).toEqual([{ unit: "chars", max: WATCH_EXPERIENCE.playbook }]);
    expect(repoLessons[0].read.injections[0].budgets).toEqual([{ unit: "items", max: configSchema.parse({}).review.lessons!.max, setting: "review.lessons.max" }]);
  });

  it("repo.lessons 的 when 仅匹配真实的 code 和 review 运行种类", () => {
    const condition = repoLessons[0].read.injections[0].condition!;
    expect(condition.when).toEqual([["code"], ["review"]]);
    expect(condition.predicate).toBeUndefined();
    for (const word of condition.when!.flat()) expect(runKinds).toContain(word);
    const accepted = runKinds.filter(kind => condition.when!.some(row => row.every(word => word.startsWith("!") ? kind !== word.slice(1) : kind === word)));
    expect(accepted).toEqual(["code", "review"]);
  });

  it.each(providers)("$file 只有类型导入与 contextDeclarations 声明", ({ file }) => {
    const text = readFileSync(new URL(`../../../${file}`, import.meta.url), "utf8");
    expect([...text.matchAll(/^import .*$/gm)].map(m => m[0])).toEqual([expect.stringMatching(/^import type \{ ContextDeclaration \} from ".+\.ts";$/)]);
    expect(text).toMatch(/export const contextDeclarations: readonly ContextDeclaration\[\]/);
    expect(text).not.toMatch(/\b(?:function|class|await|require)\b|\bimport\s*\(/);
  });

  it.each(providers)("$file 能单独作为原生入口加载", ({ file }) => {
    expect(() => execFileSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(`./${file}`)})`], {
      cwd: root, encoding: "utf8", timeout: 15_000,
    })).not.toThrow();
  }, 20_000);
});
