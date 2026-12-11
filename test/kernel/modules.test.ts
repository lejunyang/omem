import { describe, expect, it } from "vitest";
import { callTool, contextToolNames, toolList, type ToolContext } from "../../src/agents/tools.ts";
import { createSpace } from "../../src/core/spaces.ts";
import { OWNER } from "../../src/core/users.ts";
import { defineModule, knownModules, moduleOn, modulesSchema } from "../../src/kernel/modules/switch.ts";
import { testApp } from "../helpers.ts";

const designTools = () => toolList().filter((t) => /^(uidesign_|figma_canvas_)/.test(t.name));

describe("内置模块的开关", () => {
  it("设计模块登记了自己，它的工具都带模块名，别的工具不带", () => {
    expect(knownModules().find((m) => m.id === "uidesign")?.title).toBe("界面设计");
    expect(designTools().length).toBe(20);
    expect(designTools().every((t) => t.module === "uidesign")).toBe(true);
    expect(toolList().find((t) => t.name === "list_spaces")?.module).toBeUndefined();
  });

  it("默认开着：工具列得出、调得动；关掉后既不列出也调不了，别的工具不受影响", async () => {
    const app = testApp();
    createSpace(app, { id: "shop", name: "示例商城" });
    const ctx: ToolContext = { app, userId: OWNER, runId: null, spaceId: "shop", spaces: null, actor: "agent", tools: null };
    expect(app.config.modules).toEqual({ off: [] });
    expect(contextToolNames(ctx).has("uidesign_spec")).toBe(true);
    const on = await callTool(ctx, "uidesign_spec", {});
    expect(on.isError).toBe(false);
    expect(on.text).toContain("还没有设计规范");

    app.config.modules.off.push("uidesign");
    const names = contextToolNames(ctx);
    expect([...names].filter((n) => /^(uidesign_|figma_canvas_)/.test(n))).toEqual([]);
    expect(names.has("list_spaces")).toBe(true);
    const off = await callTool(ctx, "uidesign_spec", {});
    expect(off.isError).toBe(true);
    expect(off.text).toContain("不可用");
    expect((await callTool(ctx, "list_spaces", {})).isError).toBe(false);

    app.config.modules.off.length = 0;
    expect(contextToolNames(ctx).has("uidesign_spec")).toBe(true);
  });

  it("配置里不写就是全开；模块 id 要合法", () => {
    expect(modulesSchema.parse(undefined)).toEqual({ off: [] });
    expect(modulesSchema.parse({ off: ["uidesign"] })).toEqual({ off: ["uidesign"] });
    expect(moduleOn({ config: {} }, "uidesign")).toBe(true);
    expect(moduleOn({ config: { modules: { off: ["uidesign"] } } }, "uidesign")).toBe(false);
    expect(moduleOn({ config: { modules: { off: ["uidesign"] } } }, "studies")).toBe(true);
    expect(() => defineModule({ id: "Bad Id", title: "x" })).toThrow("模块 id 不合法");
  });
});
