import { appFor, owner, stage, setup, yaml } from "../flow-fixture.ts";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { all } from "../../../../src/core/db.ts";
import { getRun, __testHandlers } from "../../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { extend, type ExtensionPoints } from "../../../../src/kernel/modules/extension-points.ts";
import { setDisabledModules } from "../../../../src/kernel/modules/switch.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { getDesign } from "../../../../src/loops/designs/store.ts";
import { saveFlow } from "../../../../src/loops/flows/definitions.ts";
import { startFlow } from "../../../../src/loops/flows/engine.ts";
import { getStage } from "../../../../src/loops/flows/store.ts";
import { flowObjects, objectKind } from "../../../../src/loops/flows/objects.ts";
import "../../../../src/app/module-code.ts";

const kinds = () => flowObjects().map((k) => [k.kind, k.label]);
const runStage = (app: Parameters<typeof getRun>[0], id: string) =>
  __testHandlers.get("flow-stage")!({ app, run: getRun(app, id), signal: new AbortController().signal, event: () => {}, output: () => {} });

afterEach(() => setDisabledModules([]));
afterEach(() => new Promise<void>((r) => setImmediate(r)));

describe("流程对象经扩展点登记", () => {
  it("扩展点的 key 和处理者类型来自内核的 ExtensionPoints", () => {
    expectTypeOf<"flowObjectKinds" | "flowObjectStages">().toMatchTypeOf<keyof ExtensionPoints>();
    expectTypeOf<ExtensionPoints["flowObjectKinds"]>().toHaveProperty("order");
    expectTypeOf<ExtensionPoints["flowObjectStages"]>().toHaveProperty("inputKey");
  });

  it("方案和研究登记后对象顺序和以前相同", () => {
    expect(kinds()).toEqual([["fixes", "改"], ["trials", "试验"], ["code-work", "编码交办"], ["design", "方案"]]);
    expect(objectKind("design")?.label).toBe("方案");
  });

  it("没有方案和研究的处理者时只剩流程自带的两种，方案阶段 blocked 并写明方案功能不可用", async () => {
    // Opening a data directory works the enabled set out again: switch them off after it.
    const app = appFor();
    setDisabledModules(["designs", "studies"]);
    expect(kinds()).toEqual([["fixes", "改"], ["code-work", "编码交办"]]);
    expect(objectKind("design")).toBeUndefined();
    const item = upsertItem(app, undefined, { title: "示例商城退款", spaceId: "personal" }, "user");
    saveFlow(app, yaml([stage("a", { by: { object: "design" } })]), "user");
    await startFlow(app, item.id, "demo", owner);
    const s = (id: string) => getStage(app, item.id, id);
    expect(s("a")).toMatchObject({ state: "blocked", waitingOn: "owner" });
    expect(s("a").note).toContain("方案功能不可用");
    expect(all(app.db, "select id from designs")).toEqual([]);
  });

  it("同一种对象登记两次只出现一次", () => {
    // A kind registered again (a module loaded twice, another module with the same name) keeps the first registration and its place.
    extend("flow-ports-test", "flowObjectKinds", { order: 5, kind: "design", label: "重复的方案", find: () => null });
    extend("flow-ports-test", "flowObjectKinds", { order: 35, kind: "trials", label: "重复的试验", find: () => null });
    extend("flow-ports-test", "flowObjectKinds", { order: 1, kind: "code-work", label: "重复的交办", find: () => null });
    try {
      expect(kinds()).toEqual([["fixes", "改"], ["trials", "试验"], ["code-work", "编码交办"], ["design", "方案"]]);
    } finally {
      setDisabledModules(["flow-ports-test"]);
    }
    expect(kinds()).toEqual([["fixes", "改"], ["trials", "试验"], ["code-work", "编码交办"], ["design", "方案"]]);
  });

  it("方案阶段建出方案、运行交给方案设计者，没交方案时照旧 blocked", async () => {
    const { app, item, s } = await setup([stage("a", { by: { object: "design" } })]);
    const runId = s("a").control.runId!;
    const designId = getRun(app, runId).input.designId as string;
    expect(getDesign(app, designId)).toMatchObject({ title: item.title, origin: "own", itemId: item.id, userId: item.userId });
    const role = vi.spyOn(runner, "runRole");
    // The run was made for a design: without the designs' handler it fails instead of running as an ordinary stage.
    setDisabledModules(["designs"]);
    await expect(runStage(app, runId)).rejects.toThrow("方案功能不可用");
    expect(role).not.toHaveBeenCalled();
    setDisabledModules([]);
    vi.spyOn(runner, "runRole").mockImplementationOnce(async (_app, request) => {
      expect(request.role).toBe("tech-designer");
      return { text: "查完了", agent: "fake", stopReason: "end_turn", profileId: "fake", ai: { profile: "fake" } };
    });
    const result = await runStage(app, runId);
    expect(runner.runRole).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ design: null, text: "查完了" });
    expect(s("a")).toMatchObject({ state: "blocked", waitingOn: "owner", note: "这一段的运行结束了，没有交代结果：没有提交方案" });
  });
});
