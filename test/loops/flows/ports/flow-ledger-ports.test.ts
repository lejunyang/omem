import { appFor, owner, stage, setup, yaml } from "../flow-fixture.ts";
import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import { all } from "../../../../src/core/db.ts";
import { createRun, getRun, __testHandlers } from "../../../../src/kernel/agent/run/runs.ts";
import { extend, type ExtensionPoints } from "../../../../src/kernel/modules/extension-points.ts";
import { setDisabledModules } from "../../../../src/kernel/modules/switch.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { saveFlow } from "../../../../src/loops/flows/definitions.ts";
import { flowView, ownerAction, reportStage, startFlow, stopFlow } from "../../../../src/loops/flows/engine.ts";
import { advanceNow } from "../../../../src/loops/flows/engine/advance.ts";
import { changeStage, getStage, itemFlow, stageLog } from "../../../../src/loops/flows/store.ts";
import { ledger, stageDrivers } from "../../../../src/loops/flows/ports/ledger-ports.ts";
import "../../../../src/app/module-code.ts";

const drivers = () => stageDrivers().map((x) => [x.kind, x.order]);
const runTrial = async (app: Parameters<typeof getRun>[0], id: string) =>
  __testHandlers.get("study-trial")!({ app, run: await getRun(app, id), signal: new AbortController().signal, event: () => {}, output: () => {} });

/** A flow started while the studies are off. Opening a data directory works the enabled set out again: switch it off after that. */
async function withoutStudies(stages: object[]) {
  const app = await appFor();
  setDisabledModules(["studies"]);
  const item = await upsertItem(app, undefined, { title: "示例商城退款", detail: "按行退款", spaceId: "personal" }, "user");
  await saveFlow(app, yaml(stages), "user");
  await startFlow(app, item.id, "demo", owner);
  return { app, item, s: (id: string) => getStage(app, item.id, id) };
}

afterEach(() => setDisabledModules([]));
afterEach(() => new Promise<void>((r) => setImmediate(r)));

describe("研究的阶段和台账经扩展点登记", () => {
  it("扩展点的 key 和处理者类型来自内核的 ExtensionPoints", () => {
    expectTypeOf<"flowStageDrivers" | "flowLedgers">().toMatchTypeOf<keyof ExtensionPoints>();
    expectTypeOf<ExtensionPoints["flowStageDrivers"]>().toHaveProperty("tick");
    expectTypeOf<ExtensionPoints["flowLedgers"]>().toHaveProperty("keeps");
  });

  it("研究登记修复、试验两种阶段和台账，关掉后都没有，重开回来", () => {
    expect(drivers()).toEqual([["fixes", 10], ["trials", 20]]);
    expect(ledger()).toBeDefined();
    setDisabledModules(["studies"]);
    expect(drivers()).toEqual([]);
    expect(ledger()).toBeUndefined();
    setDisabledModules([]);
    expect(drivers()).toEqual([["fixes", 10], ["trials", 20]]);
  });

  it("研究开着时试验阶段、定方向阶段和以前一样", async () => {
    const trials = await setup([stage("try", { by: { object: "trials" } })]);
    expect((await trials.s("try")).state).toBe("done");
    expect((await stageLog(trials.app, trials.item.id)).some((l) => l.note === "没有要做的试验")).toBe(true);
    const plan = await setup([stage("plan", { tools: ["propose_directions"] }), stage("try", { by: { object: "trials" } })]);
    expect((await plan.s("plan")).state).toBe("doing");
    const task = String((await getRun(plan.app, (await plan.s("plan")).control.runId!)).input.task);
    expect(task).toContain("## 功能清单");
    expect(task).toContain("## 可以用的执行环境");
    expect((await flowView(plan.app, plan.item.id)).flow).toMatchObject({ study: true, idleRounds: 0 });
  });

  it.each([
    ["试验", { by: { object: "trials" } }],
    ["修复", { by: { object: "fixes" } }],
    ["定方向", { tools: ["propose_directions"] }],
  ])("研究关掉时%s阶段 blocked、写明研究功能不可用，不建运行，流程照样能看、能停", async (_name, extra) => {
    const { app, item, s } = await withoutStudies([stage("a", extra)]);
    expect(await s("a")).toMatchObject({ state: "blocked", waitingOn: "owner", note: "无法开始：研究功能不可用" });
    expect(await all(app.db, "select id from runs where kind in ('flow-stage','study-trial')")).toEqual([]);
    const view = await flowView(app, item.id);
    expect(view.flow).toMatchObject({ study: false, idleRounds: 0 });
    expect(view.supervisor).toBeNull();
    // Its result still cannot be handed in by stage_report.
    await expect(reportStage(app, item.id, "a", { state: "done", note: "做完了", evidence: [] }, owner)).rejects.toThrow("研究方向和试验由专门的工具交结果");
    await stopFlow(app, item.id, "owner");
    expect((await itemFlow(app, item.id))!.endedAt).toBeTruthy();
  });

  it("研究关掉时本人可以直接把这一段点做完", async () => {
    const { app, item, s } = await withoutStudies([stage("a", { by: { object: "fixes" } }), stage("b", { by: "owner" })]);
    await ownerAction(app, item.id, "a", "done", "先不改了", "owner");
    expect(await s("a")).toMatchObject({ state: "done", note: "先不改了" });
  });

  it("研究关掉后，做到一半的试验阶段下一步 blocked，之前排上的试验运行开始前也 blocked", async () => {
    const { app, item, s } = await withoutStudies([stage("a", { by: { object: "trials" } })]);
    // As if it had started while the studies were on, with a trial's run queued.
    const r = await createRun(app, { kind: "study-trial", spaceId: "personal", userId: "owner", title: "试验",
      input: { itemId: item.id, flowStartedAt: (await itemFlow(app, item.id))!.startedAt, stageId: "a", trialId: "st-none" } });
    await changeStage(app, item.id, "a", "doing", { waitingOn: null, control: { runId: r.id } }, owner, "按确认的方向逐个去试");
    await expect(runTrial(app, r.id)).resolves.toMatchObject({ quiet: true });
    expect(await s("a")).toMatchObject({ state: "blocked", waitingOn: "owner", note: "无法开始：研究功能不可用" });
    await changeStage(app, item.id, "a", "doing", { waitingOn: null, control: {} }, owner, "按确认的方向逐个去试");
    await advanceNow(app, item.id, "研究关掉以后");
    expect(await s("a")).toMatchObject({ state: "blocked", waitingOn: "owner", note: "无法开始：研究功能不可用" });
  });

  it("同一种阶段登记两次只用第一次的", () => {
    // Left registered (switched off) for the rest of this file: it comes after the studies', so it never counts.
    extend("flow-ledger-test", "flowStageDrivers", { order: 5, kind: "trials", start: { note: "重复的试验", round: false }, failed: "重复",
      tick: async () => false, cancel: async () => {}, runStage: (_app, _f, d) => d, requeue: () => {}, canPush: () => false });
    try {
      expect(drivers()).toEqual([["fixes", 10], ["trials", 20]]);
      expect(stageDrivers().find((x) => x.kind === "trials")!.start.note).toBe("按确认的方向逐个去试");
    } finally {
      setDisabledModules(["flow-ledger-test"]);
    }
  });
});
