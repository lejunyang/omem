import { describe, expect, it } from "vitest";
import { CODE_STARTERS, CORE_TOOLS, ROLE_TOOLS, TOOL_GROUPS, expandTools } from "../../src/agents/tool-help.ts";
import { callTool, contextToolNames, toolList, type ToolContext } from "../../src/agents/tools.ts";
import { modulesText, setModule } from "../../src/app/cli-modules.ts";
import { moduleList } from "../../src/app/module-list.ts";
import { loadConfig } from "../../src/core/config.ts";
import { createSpace } from "../../src/core/spaces.ts";
import { OWNER } from "../../src/core/users.ts";
import { applyModuleSwitch, disabledModuleIds, enabledModules, modules, orderModules, resolveDisabled } from "../../src/kernel/modules/host.ts";
import type { ModuleManifest } from "../../src/kernel/modules/manifest.ts";
import { moduleEnabled, moduleOn, modulesSchema } from "../../src/kernel/modules/switch.ts";
import { testApp } from "../helpers.ts";

const designTools = () => toolList().filter((t) => /^(uidesign_|figma_canvas_)/.test(t.name));
const mod = (id: string, requires?: string[]): ModuleManifest => ({ id, label: id, requires });

describe("内置模块的清单和依赖", () => {
  it("仓库的模块表能排序，设计模块在里面，它的工具都带模块名", () => {
    expect(modules().map((m) => m.id)).toEqual(orderModules(moduleList).map((m) => m.id));
    expect(modules().find((m) => m.id === "uidesign")?.label).toBe("界面设计");
    expect(designTools().length).toBe(20);
    expect(designTools().every((t) => t.module === "uidesign")).toBe(true);
    expect(toolList().find((t) => t.name === "list_spaces")?.module).toBeUndefined();
  });

  it("模块清单里的工具分组和标记并进核心的表", () => {
    expect(TOOL_GROUPS.filter((g) => /^(uidesign|figma-canvas)/.test(g.id)).map((g) => g.id)).toEqual(["uidesign", "uidesign-proto", "uidesign-fix", "figma-canvas"]);
    expect(expandTools(["group:uidesign-fix"])).toEqual(["uidesign_fix"]);
    expect(CORE_TOOLS.has("uidesign_brief")).toBe(true);
    expect(ROLE_TOOLS).toContain("uidesign_proto_handoff");
    expect(CODE_STARTERS).toContain("uidesign_fix");
    const grouped = new Set(TOOL_GROUPS.flatMap((g) => g.tools));
    expect(designTools().filter((t) => !grouped.has(t.name))).toEqual([]);
  });

  it("第二个模块：Mock 的四个工具和它的分组也跟着模块走", () => {
    expect(modules().map((m) => m.id)).toContain("mocks");
    expect(toolList().filter((t) => t.module === "mocks").map((t) => t.name).sort()).toEqual(["link_site", "list_mock_sets", "propose_mock_change", "read_mock_set"]);
    expect(TOOL_GROUPS.find((g) => g.id === "mock")?.tools).toEqual(["list_mock_sets", "read_mock_set", "propose_mock_change", "link_site"]);
  });

  it("被依赖的排在前面；id 不合法、重复、依赖不存在、成环都拒绝", () => {
    expect(orderModules([mod("b", ["aa"]), mod("aa"), mod("cc", ["b"])].map((m) => (m.id === "b" ? { ...m, id: "bb" } : m.requires?.includes("b") ? { ...m, requires: ["bb"] } : m))).map((m) => m.id)).toEqual(["aa", "bb", "cc"]);
    expect(() => orderModules([mod("Bad Id")])).toThrow("模块 id 不合法");
    expect(() => orderModules([mod("aa"), mod("aa")])).toThrow("登记了两次");
    expect(() => orderModules([mod("aa", ["zz"])])).toThrow("依赖的 zz 不存在");
    expect(() => orderModules([mod("aa", ["bb"]), mod("bb", ["cc"]), mod("cc", ["aa"])])).toThrow("模块依赖成环：aa → bb → cc → aa");
  });

  it("关掉一个模块，依赖它的一起关，并说明是被谁带下去的；不认识的 id 单列", () => {
    const list = [mod("aa"), mod("bb", ["aa"]), mod("cc", ["bb"]), mod("dd")];
    const r = resolveDisabled(list, ["aa", "nope"]);
    expect([...r.off]).toEqual([["aa", {}], ["bb", { because: "aa" }], ["cc", { because: "bb" }]]);
    expect(r.unknown).toEqual(["nope"]);
    expect([...resolveDisabled(list, []).off]).toEqual([]);
    expect([...resolveDisabled(list, ["cc"]).off.keys()]).toEqual(["cc"]);
  });

  it("配置里不写就是全开", () => {
    expect(modulesSchema.parse(undefined)).toEqual({ disabled: [] });
    expect(modulesSchema.parse({ disabled: ["uidesign"] })).toEqual({ disabled: ["uidesign"] });
    expect(moduleOn({ config: {} }, "uidesign")).toBe(true);
    expect(moduleOn({ config: { modules: { disabled: ["uidesign"] } } }, "uidesign")).toBe(false);
    expect(moduleOn({ config: { modules: { disabled: ["uidesign"] } } }, "studies")).toBe(true);
  });
});

describe("omem modules 命令", () => {
  it("列出模块和状态；关掉、打开写进设置文件，重复操作不改，不认识的 id 报错", () => {
    const app = testApp();
    expect(modulesText(app)).toContain("uidesign\t界面设计\t开着");
    expect(setModule(app, "uidesign", false)).toBe("模块 uidesign 已关闭。重启服务后生效。");
    expect(loadConfig(app.home).modules.disabled).toEqual(["uidesign"]);
    expect(modulesText(app)).toContain("uidesign\t界面设计\t关着");
    expect(modulesText(app)).toContain("mocks\t浏览器 Mock\t开着");
    expect(setModule(app, "uidesign", false)).toContain("本来就关着");
    expect(setModule(app, "uidesign", true)).toBe("模块 uidesign 已打开。重启服务后生效。");
    expect(loadConfig(app.home).modules.disabled).toEqual([]);
    expect(() => setModule(app, "nope", false)).toThrow("没有内置模块 nope");
    // Setting it does not switch anything in this process.
    expect(moduleEnabled("uidesign")).toBe(true);
  });
});

// Last in the file: applying the switch takes tools out of this process's registry for good (vitest runs each file in its own process).
describe("内置模块的开关", () => {
  it("默认开着：工具列得出、调得动", async () => {
    const app = testApp();
    createSpace(app, { id: "shop", name: "示例商城" });
    const ctx: ToolContext = { app, userId: OWNER, runId: null, spaceId: "shop", spaces: null, actor: "agent", tools: null };
    expect(app.config.modules).toEqual({ disabled: [] });
    expect(applyModuleSwitch(app)).toEqual({ off: [], unknown: [], tools: [] });
    expect(disabledModuleIds()).toEqual([]);
    expect(contextToolNames(ctx).has("uidesign_spec")).toBe(true);
    const on = await callTool(ctx, "uidesign_spec", {});
    expect(on.isError).toBe(false);
    expect(on.text).toContain("还没有设计规范");
  });

  it("只改设置、还没重启：不经启动流程打开数据的入口（命令行）也调不了", async () => {
    const app = testApp();
    createSpace(app, { id: "shop", name: "示例商城" });
    const ctx: ToolContext = { app, userId: OWNER, runId: null, spaceId: "shop", spaces: null, actor: "agent", tools: null };
    app.config.modules.disabled.push("uidesign");
    expect(moduleEnabled("uidesign")).toBe(true);
    expect(contextToolNames(ctx).has("uidesign_spec")).toBe(false);
    expect((await callTool(ctx, "uidesign_spec", {})).isError).toBe(true);
    expect(contextToolNames(ctx).has("list_spaces")).toBe(true);
  });

  it("启动时关掉：工具离开登记表，既不列出也调不了，别的工具不受影响", async () => {
    const app = testApp();
    createSpace(app, { id: "shop", name: "示例商城" });
    const ctx: ToolContext = { app, userId: OWNER, runId: null, spaceId: "shop", spaces: null, actor: "agent", tools: null };
    app.config.modules.disabled.push("uidesign", "nope");
    const r = applyModuleSwitch(app);
    expect(r.off).toEqual([{ id: "uidesign" }]);
    expect(r.unknown).toEqual(["nope"]);
    expect(r.tools.length).toBe(20);
    expect(moduleEnabled("uidesign")).toBe(false);
    expect(enabledModules().some((m) => m.id === "uidesign")).toBe(false);
    expect(disabledModuleIds()).toEqual(["uidesign"]);
    expect(designTools()).toEqual([]);
    expect(TOOL_GROUPS.filter((g) => /^(uidesign|figma-canvas)/.test(g.id))).toEqual([]);
    expect(expandTools(["group:uidesign"])).toEqual([]);
    expect(CORE_TOOLS.has("uidesign_brief")).toBe(false);
    expect(ROLE_TOOLS.filter((t) => t.startsWith("uidesign_"))).toEqual([]);
    expect(CODE_STARTERS).toEqual(["delegate_code", "review_branch", "continue_code_run", "settle_code_task"]);
    expect([...contextToolNames(ctx)].filter((n) => /^(uidesign_|figma_canvas_)/.test(n))).toEqual([]);
    const off = await callTool(ctx, "uidesign_spec", {});
    expect(off.isError).toBe(true);
    expect((await callTool(ctx, "list_spaces", {})).isError).toBe(false);
    // The other module stays as it was.
    expect(toolList().filter((t) => t.module === "mocks").length).toBe(4);
    expect(TOOL_GROUPS.some((g) => g.id === "mock")).toBe(true);
  });
});
