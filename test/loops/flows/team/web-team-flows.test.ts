import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { setFlowKey } from "../../../../web/src/modules/flows/lib/flow-hooks.ts";
import { readBy, stateWord, type FlowStage, type FlowView } from "../../../../web/src/modules/flows/lib/flow.ts";
import { canChange, carrierOf, carrierOptions, differenceLines, gateOf, gateOptions, leftLine } from "../../../../web/src/modules/flows/lib/steps.ts";
import { changeText, undoRequest, type Change, type Names } from "../../../../web/src/modules/tracking/lib/settings.ts";
import { stepSchema } from "../../../../src/loops/flows/team/step-schema.ts";

const who = { people: [{ id: "lin", name: "小林" }], roles: [{ id: "qa", label: "测试负责人", who: "小王" }, { id: "pm", label: "产品", who: null }] };

describe("改这件事的步骤", () => {
  it("选择框里的每一项写出来都是接口认的", () => {
    for (const o of carrierOptions(who)) expect(stepSchema.safeParse({ op: "by", stage: "a", by: carrierOf(o.value) }).success, o.value).toBe(true);
    for (const o of gateOptions(who)) expect(stepSchema.safeParse({ op: "gate", stage: "a", gate: gateOf(o.value) }).success, o.value).toBe(true);
    expect([carrierOf("run"), carrierOf("wait"), carrierOf("role:qa"), carrierOf("person:lin"), gateOf("confirm")]).toEqual([{ run: {} }, "wait", { role: "qa" }, { person: "lin" }, "confirm"]);
    expect(carrierOptions(who).find((o) => o.value === "role:pm")!.hint).toContain("还没设人");
  });
  it("和模板不同的地方一条一句，按级别没有的写明哪几级才有", () => {
    const steps = {
      changed: [{ id: "x", added: true, by: null, gate: null }, { id: "test", added: false, by: "小王来做", gate: "开始前先问你" }],
      removed: [{ id: "release", name: "上线", by: "小林", at: "2026-12-23" }], left: [{ id: "design", name: "方案", tiers: ["常规需求", "大需求"] }],
    };
    expect(differenceLines(steps, (id) => ({ x: "校对", test: "测试" })[id]!, (at) => at)).toEqual(["加了「校对」", "「测试」换了人，模板里是小王来做", "「测试」改了关卡，模板里是开始前先问你", "去掉了「上线」（小林，2026-12-23）"]);
    expect(leftLine(steps)).toBe("方案（常规需求、大需求才有）");
  });
  it("一处都不能改的人看不到入口", () => {
    const view = (addStep: boolean, remove: boolean) => ({ addStep, stages: [{ may: { remove, by: false, gate: false } }] }) as unknown as FlowView;
    expect([canChange(view(false, false)), canChange(view(false, true)), canChange(view(true, false))]).toEqual([false, true, true]);
  });
});

it("看别人的事项不说“你”", () => {
  const gated = { state: "gated", assignee: null, waitingOn: "owner" } as unknown as FlowStage;
  expect([stateWord(gated, "lead"), stateWord(gated, "lead", "小林")]).toEqual(["等你确认", "等 小林确认"]);
  expect([readBy("等你：对清范围", "小林"), readBy("等你：对清范围", null), readBy("还差一份数据", "小林")]).toEqual(["等 小林：对清范围", "等你：对清范围", "还差一份数据"]);
});

it("流程归哪个空间写在名字下面，去掉以后回到通用，注释留着", () => {
  const raw = "# 说明\nid: a\nname: 甲\nstages:\n  - { id: do, name: 做, by: wait }\n";
  const own = setFlowKey(raw, "space", "team");
  expect(own).toContain("# 说明\nid: a\nname: 甲\nspace: team\n");
  expect(YAML.parse(setFlowKey(own, "space", "other")).space).toBe("other");
  expect(setFlowKey(own, "space", undefined)).toBe(raw);
});

it("改角色和自动开始的记录说成一句话，能撤回", () => {
  const n: Names = { stage: (x) => x, member: (id) => ({ lin: "小林", wang: "小王" })[id] ?? id, chat: (x) => x, source: (x) => x, tierList: (x) => x, signal: (x) => x };
  const change = (before: object, after: object) => ({ id: 1, at: "", by: { id: "lead", name: "小周" }, undoable: true, kind: "settings", before, after }) as Change;
  const qa = { id: "qa", label: "测试", who: "wang" };
  expect(changeText(change({ roles: null }, { roles: [qa] }), n)).toBe("流程里的角色：测试是小王");
  expect(changeText(change({ roles: [qa] }, { roles: [{ ...qa, who: { mon: "lin", wed: "wang" } }] }), n)).toBe("流程里的角色：测试是周一小林、周三小王");
  expect(changeText(change({ roles: [qa] }, { roles: null }), n)).toBe("流程里的角色：去掉测试");
  expect(changeText(change({ autoFlow: null }, { autoFlow: true }), n)).toBe("定级以后自己开始流程");
  expect(undoRequest(change({ autoFlow: null }, { autoFlow: true }))).toEqual({ path: "", body: { autoFlow: null } });
});
