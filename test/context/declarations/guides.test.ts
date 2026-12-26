import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CORE_TOOLS, TOOL_GROUPS } from "../../../src/agents/tool-help.ts";
import { callTool } from "../../../src/agents/tools.ts";
import { configSchema } from "../../../src/core/config.ts";
import { all, one, openDb, run } from "../../../src/core/db.ts";
import * as dbEntry from "../../../src/core/db.ts";
import { contextDeclarations as skills } from "../../../src/context/skills/context.ts";
import { contextDeclarations as profiles } from "../../../src/context/profiles/context.ts";
import { skillBlock } from "../../../src/context/skills/skill-suggest.ts";
import { contextDeclarations as agents } from "../../../src/kernel/agent/prompt/context.ts";
import { roleOverlay } from "../../../src/kernel/agent/prompt/builtin-roles.ts";
import { findSkill, readAgentSpec, saveAgentSpec } from "../../../src/kernel/agent/prompt/specs.ts";
import { runKinds as coreRunKinds } from "../../../src/kernel/agent/run/run-kinds.ts";
import { moduleList } from "../../../src/app/module-list.ts";
// Core run kinds and the modules own (a kind named after its module is only in the manifest runKinds).
const runKinds = [...new Set([...coreRunKinds, ...moduleList.flatMap(m => [...(m.adopts?.runKinds ?? []), ...Object.keys(m.runKinds ?? {})])])];
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { addMessage, createThread } from "../../../src/kernel/agent/session/threads.ts";
import {
  clearContextRegistryForTests, contextDeclarations, contextKindsForTool, registerContext, validateContextRegistry,
} from "../../../src/kernel/modules/context-registry.ts";
import type { ContextDeclaration } from "../../../src/kernel/modules/context-types.ts";
import { contextDeclarations as cases } from "../../../src/loops/intake/context.ts";
import { contextDeclarations as repoLessons } from "../../../src/loops/coding/context.ts";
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
  // 案例是材料和页面的子类（subsetOf），页面由 F0 声明，这里同样只补最小声明。
  registerContext("sources", [source, { ...source, id: "pages", label: "页面" }]);
});
afterEach(() => { restore(); });

describe("H0 指南声明", () => {
  it("四个种类各登记一次，profiles 不增加种类，依赖校验通过", () => {
    expect(guides.map(d => d.id).sort()).toEqual(["agents", "cases", "repo-lessons", "skills"]);
    expect(new Set(guides.map(d => d.id)).size).toBe(guides.length);
    expect(profiles).toEqual([]);
    expect(contextDeclarations().map(r => r.declaration.id).sort()).toEqual(["agents", "cases", "pages", "repo-lessons", "skills", "sources"]);
    expect(validateContextRegistry).not.toThrow();
    expect(guides.every(d => d.switchable)).toBe(true);
  });

  it("注入按逻辑 ID 唯一声明，案例和仓库经验保留种类元信息", () => {
    expect(Object.fromEntries(guides.map(d => [d.id, d.read.injections.map(i => i.id)]))).toEqual({
      skills: ["skills.mounted", "skills.index", "skills.personal", "skills.suggest"],
      agents: ["agents.index", "agents.skills"], cases: ["cases.focus", "cases.near", "cases.playbook"], "repo-lessons": ["repo.lessons"],
    });
    expect(new Set(injections.map(i => i.id)).size).toBe(injections.length);
    expect(skills[0].read.injections.map(i => [i.slots, i.inputs])).toEqual([
      [["environment"], { environment: "SkillsMountedEnvironmentInput" }],
      [["environment"], { environment: "SkillsIndexEnvironmentInput" }],
      [["environment"], { environment: "SkillsPersonalEnvironmentInput" }],
      [["task", "turn"], { task: "SkillsSuggestTaskInput", turn: "SkillsSuggestTurnInput" }],
    ]);
    expect(skills[0].read.injections.map(i => i.order)).toEqual([10, 20, 30, 20]);
    expect(agents[0].read.injections[0]).toMatchObject({
      slots: ["environment"], inputs: { environment: "AgentsIndexEnvironmentInput" }, order: 40,
      condition: { tools: [["run_agent", "ask_agent"]], predicate: "agents.index" },
    });
    // 技能种类关着时角色或档案自己点名的技能：不靠 read_skill，由 predicate 看入口给的名单。
    expect(agents[0].read.injections[1]).toEqual({
      id: "agents.skills", slots: ["environment"], inputs: { environment: "AgentsSkillsEnvironmentInput" }, order: 20,
      condition: { predicate: "agents.skills" },
    });
    expect(skills[0].read.injections.every(i => i.condition?.tools?.[0].includes("read_skill"))).toBe(true);
    for (const d of guides) for (const i of d.read.injections) {
      if (i.condition?.predicate) expect(i.condition.predicate).toMatch(new RegExp(`^${d.id}\\.`));
    }
    expect(repoLessons[0]).toMatchObject({
      storage: { tables: ["repo_lessons"] }, read: { tools: ["review_task"], search: false },
      write: { tools: ["propose_repo_lesson"] },
    });
    expect(cases[0].write.tools).toEqual(["write_page", "write_file", "submit_playbook", "reply_to_asker"]);
  });

  it("skills.suggest 用一个逻辑 ID 声明 task 和 turn", () => {
    expect(injections.filter(i => i.id === "skills.suggest")).toHaveLength(1);
    expect(injections.find(i => i.id === "skills.suggest")!.slots).toEqual(["task", "turn"]);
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
    const app = await testApp();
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

  it("存储表在经过现有迁移的临时数据库中存在", async () => {
    const db = openDb(":memory:");
    try {
      const tables = new Set((await all<{ name: string }>(db, "select name from sqlite_master where type = 'table'")).map(r => r.name));
      for (const d of guides) for (const table of [...d.storage.tables ?? [], ...(d.storage.subsetOf ?? []).flatMap(s => s.tables)]) expect(tables.has(table), `${d.id}: ${table}`).toBe(true);
    } finally { db.close(); }
  });

  it("通用回复改判和 outcome-review 的真实写表不归 cases", async () => {
    const app = await testApp();
    const writes = vi.spyOn(dbEntry, "run");
    const writtenTables = () => [...new Set(writes.mock.calls.flatMap(([, sql]) =>
      [...sql.matchAll(/\b(?:update|insert into)\s+(reply_\w+)/gi)].map(m => m[1])))].sort();
    try {
      const thread = await createThread(app, { userId: "owner", spaceId: "personal", channel: "web" });
      await addMessage(app, thread.id, "user", "项目 A 的排期在哪？");
      const answer = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "查排期", input: { conversationId: thread.id } });
      await addMessage(app, thread.id, "assistant", "排期在项目 A 的文档里。", answer.id);
      await run(app.db, 'update reply_outcomes set label = ?, "by" = ?, confidence = ? where run_id = ?', "unrelated", "示例判官", 0.9, answer.id);
      writes.mockClear();
      const ctx = { app, runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent", userId: "owner" } as const;
      const revised = await callTool(ctx, "revise_reply_outcome", { run_id: answer.id, label: "resolved", why: "提问的人确认找到了排期。" });
      expect(revised.isError, revised.text).toBe(false);
      expect(writtenTables()).toEqual(["reply_outcomes"]);
      expect((await one<{ revised_label: string }>(app.db, "select revised_label from reply_outcomes where run_id = ?", answer.id))?.revised_label).toBe("resolved");
      expect(contextKindsForTool("revise_reply_outcome", "write")).not.toContain("cases");

      const sweep = await createRun(app, { userId: "owner", kind: "outcome-review", spaceId: "personal", title: "回扫排期答复", input: { picks: [{ runId: answer.id }] } });
      writes.mockClear();
      const reviewed = await callTool({ ...ctx, runId: sweep.id, role: "outcome-reviewer" }, "review_reply_outcomes", { tasks: [{
        title: "查项目 A 排期", type: "排期查询", new_type: { description: "查项目排期的文档位置" }, outcome: "done",
        answers: [{ run_id: answer.id, label: "resolved", why: "提问的人确认找到了排期。" }],
      }] });
      expect(reviewed.isError, reviewed.text).toBe(false);
      expect(writtenTables()).toEqual(["reply_outcomes", "reply_tasks"]);
      const task = await one<{ title: string }>(app.db, "select title from reply_tasks where run_id = ?", sweep.id);
      expect(task?.title).toBe("查项目 A 排期");
      expect(contextKindsForTool("review_reply_outcomes", "write")).not.toContain("cases");
      expect(cases[0].maintenance).not.toContain(sweep.kind);
      for (const table of writtenTables()) {
        const owners = contextDeclarations().filter(r => r.declaration.storage.tables?.includes(table)).map(r => r.declaration.id);
        expect(owners, table).not.toContain("cases");
      }
    } finally { writes.mockRestore(); app.db.close(); }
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
    const suggestions = injections.filter(i => i.id === "skills.suggest");
    const defaults = configSchema.parse({});
    const implementation = readFileSync(new URL("../../../src/context/skills/skill-suggest.ts", import.meta.url), "utf8");
    const constant = implementation.match(/const DESCRIPTION_CHARS = (\d+);/);
    expect(constant).not.toBeNull();
    expect(defaults.agents.skillSuggest.limit).toBe(4);
    expect(Number(constant![1])).toBe(120);
    for (const suggest of suggestions) expect(suggest.budgets).toEqual([
      { unit: "items", max: defaults.agents.skillSuggest.limit, setting: "agents.skillSuggest.limit" },
      { unit: "chars", max: Number(constant![1]) },
    ]);
    const chars = suggestions[0].budgets!.find(b => b.unit === "chars")!.max;
    const exact = skillBlock([{ name: "sample", description: "字".repeat(chars), score: 1 }]);
    expect(exact).toContain(`- sample：${"字".repeat(chars)}`);
    expect(exact).not.toContain("…");
    expect(skillBlock([{ name: "sample", description: "字".repeat(chars + 1), score: 1 }])).toContain(`- sample：${"字".repeat(chars)}…`);
  });

  it("repo.lessons 只在任务正文按原预算登记", () => {
    expect(repoLessons[0].read.injections).toEqual([{
      id: "repo.lessons", slots: ["task"], inputs: { task: "RepoLessonsTaskInput" }, order: 30,
      budgets: [{ unit: "items", max: 30, setting: "review.lessons.max" }],
    }]);
  });

  it("cases.focus 保留关注组合的槽、条件和 200 字预算", () => {
    expect(cases[0].read.injections.filter(i => i.id === "cases.focus")).toEqual([{
      id: "cases.focus", slots: ["turn"], inputs: { turn: "CasesFocusTurnInput" }, order: 20,
      condition: { when: [["chat"]], predicate: "cases.focus" }, group: "focus",
      budgets: [{ unit: "chars", max: 200 }],
    }]);
    const focus = readFileSync("src/kernel/agent/session/turn-focus.ts", "utf8");
    expect(focus).toMatch(/block\("关注",[\s\S]+?, 200\);/);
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
