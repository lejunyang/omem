import { describe, expect, test } from "vitest";
import type { MockGroup, MockRule } from "../shared/mock-rules";
import { mockSwitchState, mockSwitchSummary, normalizePausedGroups, pauseMockGroups, resumeMockGroups } from "./mock-switch";

const group = (id: string, enabled: boolean): MockGroup => ({ id, name: id, enabled, pageUrlContains: "", createdAt: 1, updatedAt: 1 });
const rule = (id: string, groupId: string, enabled = true): MockRule =>
  ({ id, groupId, name: id, enabled, scope: "global", domain: "", matcherQuery: "", method: "", url: "", action: "replace-body", responseHeaders: [], responseBody: "", script: "", createdAt: 1, updatedAt: 1 }) as MockRule;

describe("popup 的 Mock 总开关", () => {
  test("只数开着的组里开着的规则", () => {
    const state = mockSwitchState([rule("a", "g1"), rule("b", "g1", false), rule("c", "g2")], [group("g1", true), group("g2", false)]);
    expect(state).toEqual({ on: true, activeRules: 1, totalRules: 3 });
    expect(mockSwitchSummary(state)).toBe("1 条规则生效");
    expect(mockSwitchSummary(mockSwitchState([], []))).toBe("还没有规则");
  });

  test("关掉记下开着的组，打开只恢复那几组", () => {
    const groups = [group("g1", true), group("g2", false), group("g3", true)];
    const paused = pauseMockGroups(groups, 5);
    expect(paused.paused).toEqual(["g1", "g3"]);
    expect(paused.groups.every((item) => !item.enabled)).toBe(true);
    expect(mockSwitchSummary(mockSwitchState([rule("a", "g1")], paused.groups))).toBe("已暂停 · 共 1 条规则");
    const resumed = resumeMockGroups(paused.groups, paused.paused, 6);
    expect(resumed.map((item) => item.enabled)).toEqual([true, false, true]);
  });

  test("没有记录、记录坏了或记的组都删了：打开全部组", () => {
    const groups = [group("g1", false), group("g2", false)];
    expect(resumeMockGroups(groups, undefined, 1).every((item) => item.enabled)).toBe(true);
    expect(resumeMockGroups(groups, ["gone"], 1).every((item) => item.enabled)).toBe(true);
    expect(resumeMockGroups(groups, { 0: "g2" }, 1).map((item) => item.enabled)).toEqual([false, true]);
    expect(normalizePausedGroups({ 0: "g1", 1: 3 })).toEqual(["g1"]);
    expect(normalizePausedGroups("g1")).toEqual([]);
  });
});
