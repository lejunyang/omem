import { appFor, done, owner, stage, setup, yaml } from "../flow-fixture.ts";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { all, run } from "../../../../src/core/db.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { getRun, __testHandlers } from "../../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { extend, type ExtensionPoints } from "../../../../src/kernel/modules/extension-points.ts";
import { setDisabledModules } from "../../../../src/kernel/modules/switch.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { decideDesign, getDesign } from "../../../../src/loops/designs/store.ts";
import { saveFlow } from "../../../../src/loops/flows/definitions.ts";
import { ownerAction, reportStage, startFlow } from "../../../../src/loops/flows/engine.ts";
import { advanceNow } from "../../../../src/loops/flows/engine/advance.ts";
import { getStage, stageLog } from "../../../../src/loops/flows/store.ts";
import { flowObjects, objectKind } from "../../../../src/loops/flows/objects.ts";
import "../../../../src/app/module-code.ts";

const kinds = () => flowObjects().map((k) => [k.kind, k.label]);
const runStage = async (app: Parameters<typeof getRun>[0], id: string) =>
  __testHandlers.get("flow-stage")!({ app, run: await getRun(app, id), signal: new AbortController().signal, event: () => {}, output: () => {} });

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
    const app = await appFor();
    setDisabledModules(["designs", "studies"]);
    expect(kinds()).toEqual([["fixes", "改"], ["code-work", "编码交办"]]);
    expect(objectKind("design")).toBeUndefined();
    const item = await upsertItem(app, undefined, { title: "示例商城退款", spaceId: "personal" }, "user");
    await saveFlow(app, yaml([stage("a", { by: { object: "design" } })]), "user");
    await startFlow(app, item.id, "demo", owner);
    const s = (id: string) => getStage(app, item.id, id);
    expect(await s("a")).toMatchObject({ state: "blocked", waitingOn: "owner" });
    expect((await s("a")).note).toContain("方案功能不可用");
    expect(await all(app.db, "select id from designs")).toEqual([]);
  });

  it("跟着方案的阶段在方案关掉后：运行排着时不动，运行结束后 blocked 写明方案功能不可用，再开方案后本人重开接着写同一份", async () => {
    const { app, item, s } = await setup([stage("a", { by: { object: "design" } }), stage("b", { by: "owner" })]);
    const runId = (await s("a")).control.runId!;
    const designId = (await getRun(app, runId)).input.designId as string;
    expect(await s("a")).toMatchObject({ state: "doing", by: `design:${designId}`, note: `跟随方案：${item.title}` });
    setDisabledModules(["designs"]);
    await advanceNow(app, item.id, "测试");
    expect(await s("a")).toMatchObject({ state: "doing", by: `design:${designId}` });
    await run(app.db, "update runs set status='failed',error='方案功能不可用',finished_at=? where id=?", new Date().toISOString(), runId);
    await advanceNow(app, item.id, "运行 failed");
    expect(await s("a")).toMatchObject({ state: "blocked", waitingOn: "owner", note: "方案功能不可用", by: `design:${designId}` });
    expect((await s("b")).state).toBe("pending");
    // Back on, it stays with the owner until they pick it up.
    setDisabledModules([]);
    await advanceNow(app, item.id, "测试");
    expect(await s("a")).toMatchObject({ state: "blocked", note: "方案功能不可用" });
    await ownerAction(app, item.id, "a", "reopen", "方案功能开了，接着写", "owner");
    expect((await s("a")).state).toBe("doing");
    expect(await getRun(app, (await s("a")).control.runId!)).toMatchObject({ kind: "flow-stage", status: "queued", input: { designId } });
    expect(await all(app.db, "select id from designs")).toEqual([{ id: designId }]);
  });

  it("跟着方案的阶段已问本人做完没有时关掉方案：卡片留着，阶段不改，本人确认照常", async () => {
    const { app, item, s } = await setup([stage("a", { by: { object: "design" }, done: "confirm" })]);
    const runId = (await s("a")).control.runId!;
    const designId = (await getRun(app, runId)).input.designId as string;
    await reportStage(app, item.id, "a", { state: "done", note: "方案已交，等本人确认", evidence: [`design:${designId}`] }, { actor: "tech-designer", runId, userId: item.userId! });
    await run(app.db, "update runs set status='done',finished_at=? where id=?", new Date().toISOString(), runId);
    const askId = (await s("a")).askId!;
    expect(await s("a")).toMatchObject({ state: "doing", control: { question: "done" } });
    setDisabledModules(["designs"]);
    await advanceNow(app, item.id, "测试");
    expect(await s("a")).toMatchObject({ state: "doing", askId, control: { question: "done" } });
    await ownerAction(app, item.id, "a", "confirm", "", "owner");
    expect((await s("a")).state).toBe("done");
  });

  it("做完要看方案的阶段在方案关掉后：运行交了结果结束，blocked 写明方案功能不可用，本人点做完照常往下走；开着时照旧等方案", async () => {
    const { app, item, s } = await setup([stage("a", { done: { object: "design", status: "approved" } }), stage("b", { by: "owner" })]);
    const runId = (await s("a")).control.runId!;
    await done(app, item.id, "a");
    await run(app.db, "update runs set status='done',finished_at=? where id=?", new Date().toISOString(), runId);
    await advanceNow(app, item.id, "运行 done");
    expect(await s("a")).toMatchObject({ state: "doing", control: { reported: true } });
    setDisabledModules(["designs"]);
    await advanceNow(app, item.id, "测试");
    expect(await s("a")).toMatchObject({ state: "blocked", waitingOn: "owner", note: "方案功能不可用" });
    await ownerAction(app, item.id, "a", "done", "方案在别处定了", "owner");
    expect((await s("a")).state).toBe("done");
    expect((await s("b")).state).toBe("doing");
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
    const runId = (await s("a")).control.runId!;
    const designId = (await getRun(app, runId)).input.designId as string;
    expect(await getDesign(app, designId)).toMatchObject({ title: item.title, origin: "own", itemId: item.id, userId: item.userId });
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
    expect(await s("a")).toMatchObject({ state: "blocked", waitingOn: "owner", note: "这一段的运行结束了，没有交代结果：没有提交方案" });
  });

  it("方案设计者用 submit_design 交了方案时阶段 done，报告文字和依据照旧，记在方案设计者名下", async () => {
    const { app, item, s } = await setup([stage("a", { by: { object: "design" } })]);
    const runId = (await s("a")).control.runId!;
    const designId = (await getRun(app, runId)).input.designId as string;
    vi.spyOn(runner, "runRole").mockImplementationOnce(async (_app, request) => {
      // What tech-designer does in its run: hand the design in through the tool, as the role bound to this run.
      const r = await callTool({ app, runId, spaceId: "personal", spaces: ["personal"], tools: null, actor: "agent", role: request.role, userId: item.userId! }, "submit_design", {
        facts: [{ text: "退款金额在两个页面各算一遍", refs: ["refund.ts:40"] }],
        decisions: [{ kind: "change", title: "退款金额在订单行上算", reqs: ["退款只算已发货行"],
          fields: { behavior: { brief: "页面合计 → 订单行计算", table: { head: ["情况", "现在", "改后"], rows: [["部分发货", "全退", "只退已发货行"]] } }, where: { brief: "order/refund.ts 一处" }, callers: { brief: "导出任务" }, migration: { brief: "不涉及" } } }],
      });
      expect(r.isError, r.text).toBe(false);
      return { text: "方案交了", agent: "fake", stopReason: "end_turn", profileId: "fake", ai: { profile: "fake" } };
    });
    const result = await runStage(app, runId) as { design: { id: string; revision: number } | null };
    expect(result.design).toMatchObject({ id: designId, revision: 1 });
    // The handler reports done; a stage that goes by an object stays doing (reported) until the object is done.
    expect(await s("a")).toMatchObject({ state: "doing", note: "方案已交，等本人确认", evidence: [`design:${designId}`], control: { reported: true } });
    expect((await stageLog(app, item.id))[0]).toMatchObject({ stageId: "a", toState: "doing", actor: "tech-designer", runId, note: "方案已交，等本人确认", refs: [`design:${designId}`] });
    await decideDesign(app, designId, { action: "approve", by: item.userId! });
    await advanceNow(app, item.id, "方案已确认");
    expect(await s("a")).toMatchObject({ state: "done", evidence: expect.arrayContaining([`design:${designId}`]) });
  });
});
