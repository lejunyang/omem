import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { itemEvents } from "../../../../src/context/items/store.ts";
import { setTierByPerson } from "../../../../src/context/items/tracking/classify.ts";
import { saveTracking } from "../../../../src/context/items/tracking/settings.ts";
import { run } from "../../../../src/core/db.ts";
import { decide, decisionReady } from "../../../../src/kernel/asks/decision.ts";
import { parseFlow, saveFlow } from "../../../../src/loops/flows/definitions.ts";
import { flowView, ownerAction, startFlow } from "../../../../src/loops/flows/engine.ts";
import { getStage, itemFlow, itemStages, stageLog } from "../../../../src/loops/flows/store.ts";
import { close, team, yaml } from "./team-fixture.ts";

vi.mock("../../../../src/kernel/asks/decision.ts", async (original) => ({ ...await original<typeof import("../../../../src/kernel/asks/decision.ts")>(), decisionReady: vi.fn(() => false), decide: vi.fn() }));
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
let t: Awaited<ReturnType<typeof team>>;
beforeEach(async () => { t = await team(); vi.mocked(decisionReady).mockReturnValue(false); vi.mocked(decide).mockReset(); });
afterEach(() => close(t));

// 小改动没有方案和评审；常规和大需求有；大需求再加一段灰度。
const stages = [
  { id: "clarify", name: "澄清", by: "owner", done: "confirm" },
  { id: "design", name: "方案", by: "owner", done: "confirm", tiers: ["normal", "project"] },
  { id: "review", name: "评审", by: { person: "lead" }, tiers: ["normal", "project"] },
  { id: "code", name: "开发", by: "owner", done: "confirm" },
  { id: "gray", name: "灰度", by: "wait", tiers: ["project"] },
  { id: "release", name: "上线", by: "wait" },
];
const me = { actor: "owner", userId: "lin" };
const grade = (id: string, tier: string) => setTierByPerson(t.app, id, tier, "lin", "user");
const names = (id: string) => itemFlow(t.app, id)!.definition.stages.map((s) => s.name);
const needs = (id: string, stage: string) => itemFlow(t.app, id)!.definition.stages.find((s) => s.id === stage)!.needs;
async function begin(tier?: string) {
  saveFlow(t.app, yaml("flow", stages), "owner");
  const id = t.item();
  if (tier) grade(id, tier);
  await startFlow(t.app, id, "flow", me);
  return id;
}

it("同一份流程，小改动和常规需求走出不同的阶段", async () => {
  const small = await begin("tweak"), normal = await begin("normal");
  expect(names(small)).toEqual(["澄清", "开发", "上线"]);
  expect(itemStages(t.app, small)).toHaveLength(3);
  expect(needs(small, "code")).toEqual(["clarify"]);
  expect(needs(small, "release")).toEqual(["code"]);
  expect(names(normal)).toEqual(["澄清", "方案", "评审", "开发", "上线"]);
  expect(needs(normal, "release")).toEqual(["code"]);
  expect(flowView(t.app, small).steps).toMatchObject({ changed: [], removed: [], left: [{ name: "方案", tiers: ["常规需求", "大需求"] }, { name: "评审" }, { name: "灰度", tiers: ["大需求"] }] });
  // 走完了就是走完了，没有的几段不拦着。
  await ownerAction(t.app, small, "clarify", "done", "清楚了", "lin");
  await ownerAction(t.app, small, "code", "done", "写完了", "lin");
  await ownerAction(t.app, small, "release", "done", "上了", "lin");
  expect(itemFlow(t.app, small)!.endedAt).toBeTruthy();
});

it("没定级时写了级别的阶段都没有，定级以后补上没开始的", async () => {
  const id = await begin();
  expect(names(id)).toEqual(["澄清", "开发", "上线"]);
  await ownerAction(t.app, id, "clarify", "done", "清楚了", "lin");
  expect(getStage(t.app, id, "code").state).toBe("doing");
  grade(id, "normal");
  await vi.waitFor(() => expect(names(id)).toEqual(["澄清", "方案", "评审", "开发", "上线"]));
  // 开发已经在做，留着接着做，不因为前面补了两段就收回。
  expect(getStage(t.app, id, "code").state).toBe("doing");
  await vi.waitFor(() => expect(getStage(t.app, id, "design").state).toBe("doing"));
  expect(getStage(t.app, id, "review").state).toBe("pending");
  await ownerAction(t.app, id, "code", "done", "写完了", "lin");
  expect(getStage(t.app, id, "code").state).toBe("done");
  expect(itemFlow(t.app, id)!.endedAt).toBeNull();
});

it("中途换级：没开始的按新级别增减，做完的留着", async () => {
  const id = await begin("project");
  await ownerAction(t.app, id, "clarify", "done", "清楚了", "lin");
  await ownerAction(t.app, id, "design", "done", "方案定了", "lin");
  expect(getStage(t.app, id, "review").assignee).toBe("lead");
  grade(id, "tweak");
  await vi.waitFor(() => expect(names(id)).toEqual(["澄清", "方案", "评审", "开发", "上线"]));
  expect(getStage(t.app, id, "design").state).toBe("done");
  expect(needs(id, "release")).toEqual(["code"]);
  expect(itemEvents(t.app, id).some((e) => e.text.includes("按级别去掉还没开始的：灰度"))).toBe(true);
  grade(id, "project");
  await vi.waitFor(() => expect(names(id)).toEqual(["澄清", "方案", "评审", "开发", "灰度", "上线"]));
  expect(getStage(t.app, id, "gray").state).toBe("pending");
});

it("级别选了哪份流程：默认只给按钮，团队打开以后定级就自己开始；已经有流程的不换", async () => {
  saveFlow(t.app, yaml("small-flow", [{ id: "do", name: "开发", by: "wait" }], { space: "team" }), "owner");
  const level = (id: string, label: string, flow: string) => ({ id, label, hint: label, flow, split: "none" as const, create: [], confirm: "owner" as const, follow: "light" as const });
  saveFlow(t.app, yaml("flow", stages), "owner");
  saveTracking(t.app, "team", "lead", { tiers: [level("tweak", "小改动", "small-flow"), level("normal", "常规需求", "flow")] });

  const manual = t.item("手动开始");
  grade(manual, "tweak");
  await new Promise((r) => setTimeout(r, 300));
  expect(itemFlow(t.app, manual)).toBeNull();
  expect((await t.call("lin", "GET", `/items/${manual}/flow`)).json().level).toEqual({ id: "tweak", label: "小改动", flow: { id: "small-flow", name: "流程 small-flow" } });

  expect((await t.call("lead", "PUT", "/tracking/team", { autoFlow: true })).json().autoFlow).toBe(true);
  // 小周打开的，他自己的事不用再问他；别人的在 flow-start-asks.test.ts。
  const auto = t.item("自动开始", "lead");
  grade(auto, "tweak");
  await vi.waitFor(() => expect(itemFlow(t.app, auto)).toMatchObject({ id: "small-flow", startedBy: "host" }));
  await vi.waitFor(() => expect(itemEvents(t.app, auto).some((e) => e.text.includes("按级别开始了流程「流程 small-flow」"))).toBe(true));
  grade(auto, "normal");
  await vi.waitFor(() => expect(flowView(t.app, auto).level).toEqual({ id: "normal", label: "常规需求", flow: { id: "flow", name: "流程 flow" } }));
  await new Promise((r) => setTimeout(r, 300));
  expect(itemFlow(t.app, auto)!.id).toBe("small-flow");
  // 撤回回到没设过的样子。
  const { changes } = (await t.call("lead", "GET", "/tracking/team")).json();
  expect(changes[0]).toMatchObject({ before: { autoFlow: null }, undoable: true });
  expect((await t.call("lead", "PUT", "/tracking/team", changes[0].before)).json().autoFlow).toBeUndefined();
});

it("自动开始不了时在事项的经过里写原因", async () => {
  saveTracking(t.app, "team", "lead", { autoFlow: true });
  const id = t.item();
  grade(id, "tweak");
  await vi.waitFor(() => expect(itemEvents(t.app, id).some((e) => e.text.includes("没能按级别开始流程：没有流程 delivery"))).toBe(true));
});

it("用到清单里没有的级别只提示；每一段都写了级别的拒绝", async () => {
  const odd = yaml("ours", [{ id: "do", name: "开发", by: "wait" }, { id: "gray", name: "灰度", by: "wait", tiers: ["huge", "project"] }], { space: "team" });
  const checked = (await t.call("lead", "POST", "/flows/validate", { yaml: odd })).json();
  expect(checked).toMatchObject({ ok: true, space: "team", hints: ["「灰度」写的级别 huge，「项目 A」的级别清单里没有：没有事项会按它走这一段"] });
  expect(checked.stages[1].tiers).toEqual(["huge", "大需求"]);
  expect((await t.call("lead", "PUT", "/flows/ours", { yaml: odd })).statusCode).toBe(200);
  expect((await t.call("lin", "GET", "/flows")).json().flows[0].hints).toHaveLength(1);
  expect(() => parseFlow(yaml("x", [{ id: "a", name: "甲", by: "wait", tiers: ["normal"] }]))).toThrow("没定级的事项也要有事可做");
  expect(() => parseFlow(yaml("x", [{ id: "a", name: "甲", by: "wait" }, { id: "b", name: "乙", by: "wait", tiers: ["normal"] }], { repeat: { from: "b" } }))).toThrow("不能写 tiers");
});

it("一句话的条件判断时，多给需求点和前面阶段的结论", async () => {
  vi.mocked(decisionReady).mockReturnValue(true);
  vi.mocked(decide).mockResolvedValue({ choice: "no", probabilities: { no: 1 }, reason: "" } as never);
  saveFlow(t.app, yaml("flow", [{ id: "clarify", name: "澄清", by: "owner", done: "confirm" }, { id: "design", name: "方案", by: "owner", when: "动了数据结构" }, { id: "code", name: "开发", by: "wait" }]), "owner");
  const id = t.item();
  run(t.app.db, "insert into req_nodes(id,space_id,kind,seq,title,body,acceptance,refs,tests,confirmed,status,version,created_by,created_at,updated_at) values('q1','team','feature',1,'退款按行拆分','','','[]','[]',1,'active',1,'lin','2026-12-01','2026-12-01')");
  run(t.app.db, "insert into item_materials(item_id,kind,ref,label,meta,added_by,created_at) values(?,'req','q1','','{}','user','2026-12-01')", id);
  await startFlow(t.app, id, "flow", me);
  await ownerAction(t.app, id, "clarify", "done", "只改文案，不动表", "lin");
  const [, input] = vi.mocked(decide).mock.calls[0];
  expect(input).toMatchObject({ title: "退款改造", detail: "按行退款", 需求点: expect.stringContaining("退款按行拆分"), 前面阶段的结论: [{ 阶段: "澄清", 结论: "只改文案，不动表" }] });
  expect(stageLog(t.app, id).find((l) => l.stageId === "design" && l.toState === "skipped")).toBeTruthy();
});
