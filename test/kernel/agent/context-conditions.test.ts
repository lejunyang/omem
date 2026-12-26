import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { matchesContextCondition, matchesStaticCondition, parseContextConditions, UnknownScene } from "../../../src/kernel/modules/context-conditions.ts";
import { clearContextRegistryForTests, contextInjection, registerContext, registerContextInjection, registerContextPredicate } from "../../../src/kernel/modules/context-registry.ts";
import type { Condition, ContextDeclaration, InjectionInput, InjectionPredicate, Slot } from "../../../src/kernel/modules/context-types.ts";
import { disabledModuleIds, modules, setModulesForTests, syncModules } from "../../../src/kernel/modules/host.ts";
import { sceneWords, toolSections, UnknownScene as InstructionUnknownScene } from "../../../src/kernel/agent/prompt/instruction-sections.ts";
import { prepareRun } from "../../../src/kernel/agent/run/runner.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { agentSpecSchema } from "../../../src/kernel/agent/prompt/specs.ts";
import { revokeToolToken } from "../../../src/agents/tools.ts";
import { confirmProbe, probeCloud } from "../../../src/kernel/agent/backends/cloud-probe.ts";
import { fakeCloudReceipt } from "../../fake-cloud-probe.ts";
import { testApp } from "../../helpers.ts";

function kind(id: string): ContextDeclaration {
  return {
    id, label: id, switchable: true, scopes: ["space"], storage: {},
    read: { search: false, injections: [] }, write: { tools: [] },
    origin: { refs: [], reader: "sampleReader" }, version: ["latest"], maintenance: [], promotion: [],
  };
}

const input = (scene: string[] = ["chat"], tools: string[] = ["search"], localTools = true) =>
  ({ scene, tools: new Set(tools), localTools });
const section = (comments: string) => `## 条件\n${comments}正文\n`;

let restore: () => void;
beforeEach(() => { restore = clearContextRegistryForTests(); });
afterEach(() => { restore(); vi.restoreAllMocks(); });

describe("角色小节解析和静态条件", () => {
  it("tools 行内任一、行间全部；when 行内全部、行间任一，needs 仍须满足", () => {
    const comments = "<!-- tools: search scan -->\n<!-- tools: read_source read_page -->\n"
      + "<!-- when: chat !awareness -->\n<!-- when: background code -->\n<!-- needs: local -->\n";
    const conditions = parseContextConditions(comments, "## 条件");
    expect(conditions).toEqual([
      { tools: [["search", "scan"], ["read_source", "read_page"]], when: [["chat", "!awareness"], ["background", "code"]] },
      { needs: "local" },
    ]);
    const text = section(comments);
    expect(toolSections(text, new Set(["scan", "read_page"]), true, ["chat"])).toBe("## 条件\n正文");
    expect(toolSections(text, new Set(["search", "read_source"]), true, ["background", "code"])).toBe("## 条件\n正文");
    expect(toolSections(text, new Set(["search"]), true, ["chat"])).toBe("");
    expect(toolSections(text, new Set(["search", "read_source"]), true, ["chat", "awareness"])).toBe("");
    expect(toolSections(text, new Set(["search", "read_source"]), true, ["background", "review"])).toBe("");
    expect(toolSections(text, new Set(["search", "read_source"]), false, ["chat"])).toBe("");
  });

  it.each(["context:missing", "!context:missing", "typo", "!typo"])("隐藏的备选里未知场景 %s 仍报错", word => {
    const comments = `<!-- tools: search -->\n<!-- needs: local -->\n<!-- when: chat -->\n<!-- when: ${word} -->\n`;
    expect(() => parseContextConditions(comments, "## 条件")).toThrow(`## 条件 有未知场景词：${word}`);
    expect(() => toolSections(section(comments), new Set(), false, ["chat"])).toThrow(UnknownScene);
    expect(InstructionUnknownScene).toBe(UnknownScene);
    expect(() => matchesStaticCondition({ when: [["chat"], [word]], tools: [["search"]] }, input())).toThrow(UnknownScene);
  });

  it("关闭种类及模块运行词仍能解析，重新开启后沿用同一份条件", () => {
    const previous = modules();
    const declaration = kind("sample.entries");
    registerContext("samplectx", [declaration]);
    try {
      setModulesForTests([...previous, { id: "samplectx", label: "示例", context: [declaration], runKinds: { "samplectx-check": async () => {} } }]);
      syncModules({ modules: { disabled: ["samplectx"] } });
      expect(disabledModuleIds()).toContain("samplectx");
      const comments = "<!-- when: context:sample.entries -->\n<!-- when: samplectx-check -->\n";
      const conditions = parseContextConditions(comments);
      expect(conditions).toEqual([{ when: [["context:sample.entries"], ["samplectx-check"]] }]);
      expect(toolSections(section(comments), new Set(), true, ["chat"])).toBe("");
      syncModules({});
      expect(disabledModuleIds()).not.toContain("samplectx");
      expect(matchesStaticCondition(conditions[0], input(["context:sample.entries"]))).toBe(true);
      expect(toolSections(section(comments), new Set(), true, ["samplectx-check"])).toBe("## 条件\n正文");
    } finally {
      setModulesForTests(previous);
      syncModules({});
    }
  });

  it("context 条件支持取反，和 when/tools/needs 一起生效，sceneWords 输出不加种类", () => {
    registerContext("sample", [kind("sample.entries")]);
    const comments = "<!-- when: chat !context:sample.entries -->\n<!-- tools: search -->\n<!-- needs: tools -->\n";
    expect(toolSections(section(comments), new Set(["search"]), true, ["chat"])).toBe("## 条件\n正文");
    expect(toolSections(section(comments), new Set(["search"]), true, ["chat", "context:sample.entries"])).toBe("");
    expect(toolSections(section(comments), new Set(), true, ["chat"])).toBe("");
    expect(sceneWords({ chat: true, kind: "ask", awareness: true, situation: true, data: true }, new Set(["remember"])))
      .toEqual(["chat", "ask", "memory-write", "awareness", "situation", "data"]);
    expect(sceneWords({ chat: false, kind: "code" }, new Set(["supersede"]))).toEqual(["background", "code", "memory-write"]);
    expect(sceneWords({ chat: true }, new Set())).toEqual(["chat"]);
  });

  it.each([true, false])("多行 needs 全部满足才保留，localTools=%s", localTools => {
    for (const comments of ["<!-- needs: local -->\n<!-- needs: tools -->\n", "<!-- needs: tools -->\n<!-- needs: local -->\n"]) {
      expect(toolSections(section(comments), new Set(["search"]), localTools)).toBe(localTools ? "## 条件\n正文" : "");
      expect(toolSections(section(comments), new Set(), localTools)).toBe("");
    }
    expect(toolSections(section("<!-- needs: local -->\n"), new Set(), localTools)).toBe(localTools ? "## 条件\n正文" : "");
  });

  it.each(["unknown", "local ", " tools", ""])("沿用未知或带额外空白的 needs 值 %j 不满足", value => {
    expect(toolSections(section(`<!-- needs: ${value} -->\n`), new Set(["search"]))).toBe("");
  });

  it("保留 LF、trim、matched 和 HTTP unavailable 对有/无条件小节的过滤", () => {
    const matched: string[] = [];
    const text = "  intro\r\n## 可读\r\n<!-- when: chat -->\r\n正文 \r\n\r\n"
      + "## 条件隐藏\r\n<!-- tools: search -->\r\n调用 stage_report\r\n"
      + "## 无条件隐藏\r\n调用 attach_artifact\r\n## 其余\r\n保留 \r\n";
    expect(toolSections(text, new Set(["search"]), false, ["chat"], matched, new Set(["stage_report", "attach_artifact"])))
      .toBe("intro\n## 可读\n正文 \n\n## 其余\n保留");
    expect(matched).toEqual(["## 可读\n正文"]);
    expect(toolSections(section("<!-- when: chat -->\n<!-- tools: search -->\n"), new Set(), true, ["chat"], matched)).toBe("");
    expect(matched).toHaveLength(1);
  });

  it("HTTP prepareRun 中 local needs 不满足，工具关闭后 tools needs 不满足，unavailable 正文被过滤", async () => {
    const app = await testApp();
    app.baseUrl = "http://127.0.0.1:1";
    app.config.webUrl = "https://8.8.8.8";
    const cfg = app.config.agents.cloudTools;
    cfg.backends = ["doubao"];
    cfg.tools = ["search", "read_source"];
    cfg.credentialIn = "message";
    const probe = await probeCloud(app, "doubao", async (_app, _profile, request) => {
      const nonce = request.prompt.match(/challenge\/([\w-]+)/)![1];
      return { text: fakeCloudReceipt(app, nonce, "header"), agent: "fake", stopReason: "end_turn" };
    }, "owner");
    await confirmProbe(app, "doubao", probe.id, "owner");
    const spec = {
      ...agentSpecSchema.parse({ name: "sample", description: "核对材料", tools: ["search", "stage_report"] }),
      prompt: "## 本地\n<!-- needs: local -->\n本地能力正文\n## 有工具\n<!-- needs: tools -->\n有工具正文\n"
        + "## 不可用\n<!-- tools: search -->\n调用 stage_report\n",
    };
    const run = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "核对材料" });
    try {
      for (const enabled of [true, false]) {
        cfg.enabled = enabled;
        const prep = await prepareRun(app, { actor: { spec }, profileId: "doubao", spaceId: "personal", runId: run.id, scene: { chat: true } });
        try {
          expect(prep.capabilities.localTools).toBe(false);
          expect(prep.capabilities.omemAccess).toBe(enabled ? "http" : "none");
          expect(prep.tools.has("stage_report")).toBe(false);
          expect(prep.system).not.toContain("本地能力正文");
          expect(prep.system.includes("有工具正文")).toBe(enabled);
          expect(prep.system).not.toContain("调用 stage_report");
        } finally { await revokeToolToken(prep.token); }
      }
    } finally { app.db.close(); }
  });
});

describe("逐槽 predicate 判定", () => {
  function payload<S extends Slot>(slot: S, app: Awaited<ReturnType<typeof testApp>>): InjectionInput<S> & { localTools: boolean } {
    return { slot, app, runId: null, beneficiary: "demo-user", spaceId: "personal", readable: ["personal"], ...input() };
  }

  it.each([true, false])("没有 predicate 只判静态条件，结果 %s", async allowed => {
    const app = await testApp();
    const predicate = vi.fn(() => true);
    registerContextPredicate("sample", "unused", "task", "SampleTaskInput", predicate);
    try {
      expect(await matchesContextCondition({ tools: [[allowed ? "search" : "scan"]] }, "task", payload("task", app))).toBe(allowed);
      expect(await matchesContextCondition({}, "task", payload("task", app))).toBe(true);
      expect(predicate).not.toHaveBeenCalled();
    } finally { app.db.close(); }
  });

  it("同一 predicate ID 的 task/turn 接收不同完整 payload，各自返回 true 和 false", async () => {
    const app = await testApp();
    type TaskInput = InjectionInput<"task"> & { localTools: boolean; title: string };
    type TurnInput = InjectionInput<"turn"> & { localTools: boolean; seen: ReadonlySet<string> };
    const taskPredicate: InjectionPredicate<TaskInput> = vi.fn(p => p.title.length > 0);
    const turnPredicate: InjectionPredicate<TurnInput> = vi.fn(p => p.seen.size === 0);
    registerContextPredicate("sample", "sample.condition", "task", "SampleTaskInput", taskPredicate);
    registerContextPredicate("sample", "sample.condition", "turn", "SampleTurnInput", turnPredicate);
    const condition: Condition = { predicate: "sample.condition" };
    const task: TaskInput = { ...payload("task", app), title: "项目 A" };
    const turn: TurnInput = { ...payload("turn", app), seen: new Set(["previous"]) };
    try {
      expect(await matchesContextCondition(condition, "task", task)).toBe(true);
      expect(await matchesContextCondition(condition, "turn", turn)).toBe(false);
      expect(await matchesContextCondition(condition, "task", { ...task, title: "" })).toBe(false);
      expect(await matchesContextCondition(condition, "turn", { ...turn, seen: new Set() })).toBe(true);
      expect(taskPredicate).toHaveBeenNthCalledWith(1, task);
      expect(turnPredicate).toHaveBeenNthCalledWith(1, turn);
      expect(vi.mocked(taskPredicate).mock.calls[0][0]).toBe(task);
      expect(vi.mocked(turnPredicate).mock.calls[0][0]).toBe(turn);
      expect(taskPredicate).toHaveBeenCalledTimes(2);
      expect(turnPredicate).toHaveBeenCalledTimes(2);
    } finally { app.db.close(); }
  });

  it.each([
    { when: [["background"]] }, { tools: [["scan"]] }, { needs: "local" }, { needs: "tools" },
  ] satisfies Condition[])("静态条件 %j 为 false 时 predicate 和 renderer 都不调用", async condition => {
    const app = await testApp();
    const predicate = vi.fn(() => true);
    const renderer = vi.fn((_input: InjectionInput<"task">) => "正文");
    registerContextPredicate("sample", "sample.condition", "task", "SampleTaskInput", predicate);
    registerContextInjection("sample", "sample.block", "task", "SampleTaskInput", { mode: "sync", render: renderer });
    const p = { ...payload("task", app), localTools: false, tools: new Set<string>() };
    try {
      const allowed = await matchesContextCondition({ ...condition, predicate: "sample.condition" }, "task", p);
      if (allowed) await contextInjection("sample.block", "task")!.value.render(p);
      expect(allowed).toBe(false);
      expect(predicate).not.toHaveBeenCalled();
      expect(renderer).not.toHaveBeenCalled();
    } finally { app.db.close(); }
  });

  it("静态条件通过后调用 predicate，false 时跳过 renderer，true 时传同一 payload", async () => {
    const app = await testApp();
    const predicate = vi.fn(() => false);
    const renderer = vi.fn((_input: InjectionInput<"task">) => "正文");
    registerContextPredicate("sample", "sample.condition", "task", "SampleTaskInput", predicate);
    registerContextInjection("sample", "sample.block", "task", "SampleTaskInput", { mode: "sync", render: renderer });
    const p = payload("task", app);
    const condition: Condition = { when: [["chat"]], tools: [["search"]], needs: "local", predicate: "sample.condition" };
    try {
      if (await matchesContextCondition(condition, "task", p)) await contextInjection("sample.block", "task")!.value.render(p);
      expect(predicate).toHaveBeenCalledWith(p);
      expect(renderer).not.toHaveBeenCalled();
      predicate.mockReturnValue(true);
      if (await matchesContextCondition(condition, "task", p)) await contextInjection("sample.block", "task")!.value.render(p);
      expect(renderer).toHaveBeenCalledExactlyOnceWith(p);
      expect(vi.mocked(renderer).mock.calls[0][0]).toBe(p);
    } finally { app.db.close(); }
  });

  it.each([false, true])("当前槽缺 predicate 时拒绝，另一槽有绑定=%s", async otherBound => {
    const app = await testApp();
    const predicate = vi.fn(() => true);
    if (otherBound) registerContextPredicate("sample", "sample.condition", "task", "SampleTaskInput", predicate);
    const p = payload("turn", app);
    try {
      await expect(() => matchesContextCondition({ predicate: "sample.condition" }, "turn", p)).rejects.toThrow(/sample.condition.*turn.*未绑定/);
      expect(await matchesContextCondition({ tools: [["scan"]], predicate: "sample.condition" }, "turn", p)).toBe(false);
      expect(predicate).not.toHaveBeenCalled();
    } finally { app.db.close(); }
  });
});

it.each(["./src/kernel/modules/context-conditions.ts", "./src/kernel/agent/prompt/instruction-sections.ts"])("原生 ESM 单独加载 %s", entry => {
  expect(execFileSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(entry)}); console.log('loaded')`],
    { encoding: "utf8", windowsHide: true }).trim()).toBe("loaded");
});
