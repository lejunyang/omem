import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CODE_STARTERS, CORE_TOOLS, ROLE_TOOLS, TOOL_GROUPS, expandTools } from "../../src/agents/tool-help.ts";
import { callTool, contextToolNames, toolList, type ToolContext } from "../../src/agents/tools.ts";
import { modulesText, setModule } from "../../src/app/cli-modules.ts";
import { moduleList } from "../../src/app/module-list.ts";
import { loadConfig, readConfigDocument } from "../../src/core/config.ts";
import { createSpace } from "../../src/core/spaces.ts";
import { OWNER } from "../../src/core/users.ts";
import { disabledModuleIds, enabledModules, modules, orderModules, resolveDisabled, syncModules } from "../../src/kernel/modules/host.ts";
import type { ModuleManifest } from "../../src/kernel/modules/manifest.ts";
import { unknownGroups } from "../../src/agents/tool-help.ts";
import { moduleEnabled, modulesSchema } from "../../src/kernel/modules/switch.ts";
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
  });
});

describe("omem modules 命令", () => {
  it("只读写设置文件，保留其他模块和未知字段，不创建本机的库", async () => {
    const home = mkdtempSync(join(tmpdir(), "omem-module-settings-"));
    const current = { modules: { disabled: ["old"], extra: true }, example: 1 };
    writeFileSync(join(home, "config.json"), JSON.stringify(current));
    expect(modulesText({ home })).toContain("old");
    await setModule({ home }, "uidesign", false);
    expect(readConfigDocument(home)).toEqual({ ...current, modules: { disabled: ["old", "uidesign"], extra: true } });
    expect(readdirSync(home)).toEqual(["config.json"]);
  });

  it("只列出这次被连带关闭的模块，打开时指出仍未开启的依赖", async () => {
    const app = { home: mkdtempSync(join(tmpdir(), "omem-module-settings-")) };
    expect(await setModule(app, "coding", false)).toContain("uidesign");
    expect(await setModule(app, "mocks", false)).not.toContain("uidesign");
    const same = await setModule(app, "uidesign", true);
    expect(same).toContain("coding");
    expect(same).toContain("没有改动");
    await setModule(app, "uidesign", false);
    const changed = await setModule(app, "uidesign", true);
    expect(changed).toContain("coding");
    expect(changed).not.toContain("已打开");
    expect(loadConfig(app.home).modules.disabled).toEqual(["coding", "mocks"]);
    await setModule(app, "coding", true);
    expect(modulesText(app)).toContain("uidesign\t界面设计\t开着");
  });

  it("列出模块和状态；关掉、打开写进设置文件，重复操作不改，不认识的 id 报错", async () => {
    const app = await testApp();
    expect(modulesText(app)).toContain("uidesign\t界面设计\t开着");
    expect(await setModule(app, "uidesign", false)).toBe("模块 uidesign 已关闭。重启服务后生效。");
    expect(loadConfig(app.home).modules.disabled).toEqual(["uidesign"]);
    expect(modulesText(app)).toContain("uidesign\t界面设计\t关着");
    expect(modulesText(app)).toContain("mocks\t浏览器 Mock\t开着");
    expect(await setModule(app, "uidesign", false)).toContain("本来就关着");
    expect(await setModule(app, "uidesign", true)).toBe("模块 uidesign 已打开。重启服务后生效。");
    expect(loadConfig(app.home).modules.disabled).toEqual([]);
    await expect(() => setModule(app, "nope", false)).rejects.toThrow("没有内置模块 nope");
    // Setting it does not switch anything in this process.
    expect(moduleEnabled("uidesign")).toBe(true);
  });
});

describe("内置模块的开关", () => {
  const open = async () => {
    const app = await testApp();
    await createSpace(app, { id: "shop", name: "示例商城" });
    const ctx: ToolContext = { app, userId: OWNER, runId: null, spaceId: "shop", spaces: null, actor: "agent", tools: null };
    return { app, ctx };
  };

  it("默认开着：工具列得出、调得动", async () => {
    const { app, ctx } = await open();
    expect(app.config.modules).toEqual({ disabled: [] });
    expect(syncModules(app.config)).toEqual({ off: [], unknown: [], tools: [] });
    expect(disabledModuleIds()).toEqual([]);
    expect((await contextToolNames(ctx)).has("uidesign_spec")).toBe(true);
    const on = await callTool(ctx, "uidesign_spec", {});
    expect(on.isError).toBe(false);
    expect(on.text).toContain("还没有设计规范");
  });

  it("只改设置不重新打开：这个进程里什么都不变，不会一半生效", async () => {
    const { app, ctx } = await open();
    app.config.modules.disabled = ["uidesign"];
    expect(moduleEnabled("uidesign")).toBe(true);
    expect((await contextToolNames(ctx)).has("uidesign_spec")).toBe(true);
    expect((await callTool(ctx, "uidesign_spec", {})).isError).toBe(false);
  });

  it("打开数据目录时关着：工具、分组、标记都不在，别的模块和核心工具不受影响；再打开又回来", async () => {
    const { app, ctx } = await open();
    const r = syncModules({ modules: { disabled: ["uidesign", "nope"] } });
    expect(r.off).toEqual([{ id: "uidesign" }]);
    expect(r.unknown).toEqual(["nope"]);
    expect(r.tools.length).toBe(20);
    expect(moduleEnabled("uidesign")).toBe(false);
    expect(enabledModules().some((m) => m.id === "uidesign")).toBe(false);
    expect(disabledModuleIds()).toEqual(["uidesign"]);
    expect(designTools()).toEqual([]);
    expect(TOOL_GROUPS.filter((g) => /^(uidesign|figma-canvas)/.test(g.id))).toEqual([]);
    expect(expandTools(["group:uidesign"])).toEqual([]);
    // Still a known name: a role or profile that names the group keeps parsing and saving.
    expect(unknownGroups(["group:uidesign", "group:no-such-group"])).toEqual(["group:no-such-group"]);
    expect(CORE_TOOLS.has("uidesign_brief")).toBe(false);
    expect(ROLE_TOOLS.filter((t) => t.startsWith("uidesign_"))).toEqual([]);
    expect(CODE_STARTERS).toEqual(["delegate_code", "review_branch", "continue_code_run", "settle_code_task", "code_environment"]);
    expect([...await contextToolNames(ctx)].filter((n) => /^(uidesign_|figma_canvas_)/.test(n))).toEqual([]);
    expect((await callTool(ctx, "uidesign_spec", {})).isError).toBe(true);
    expect((await callTool(ctx, "list_spaces", {})).isError).toBe(false);
    expect(toolList().filter((t) => t.module === "mocks").length).toBe(4);
    expect(TOOL_GROUPS.some((g) => g.id === "mock")).toBe(true);

    // Opening a data directory whose settings leave it on brings everything back.
    expect((await testApp()).config.modules.disabled).toEqual([]);
    expect(designTools().length).toBe(20);
    expect(TOOL_GROUPS.filter((g) => /^(uidesign|figma-canvas)/.test(g.id)).length).toBe(4);
    expect(CORE_TOOLS.has("uidesign_brief")).toBe(true);
    expect(CODE_STARTERS).toContain("uidesign_fix");
    expect((await callTool({ ...ctx, app }, "uidesign_spec", {})).isError).toBe(false);
  });
});
