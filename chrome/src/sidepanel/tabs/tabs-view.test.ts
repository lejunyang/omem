import { describe, expect, test } from "vitest";
import { DEFAULT_TAB_SETTINGS, type TabInfo, type TabPlan, type TabSnapshot } from "../../shared/tabs/tab-tidy";
import {
  buildSelection,
  dateText,
  defaultChecked,
  failureText,
  guardedIds,
  guardText,
  hostOf,
  idleText,
  parseIdleDays,
  planNeedsGroups,
  planSummary,
  planView,
  quickCounts,
  ruleLabel,
  sourceText
} from "./tabs-view";

// 演示用的标签页：示例商城 · 退款改造
function tab(tabId: number, extra: Partial<TabInfo> = {}): TabInfo {
  return {
    tabId,
    windowId: 1,
    index: tabId,
    title: `退款单 ${tabId}`,
    url: `https://shop.example.test/refund/${tabId}`,
    host: "shop.example.test",
    pinned: false,
    active: false,
    audible: false,
    discarded: false,
    ...extra
  };
}

const snapshot: TabSnapshot = {
  takenAt: 1000,
  urls: "redacted",
  omitted: 0,
  tabs: [
    tab(1, { active: true }),
    tab(2, { duplicateOf: 1, idleMinutes: 30 }),
    tab(3, { idleMinutes: 60 * 24 * 10 }),
    tab(4, { pinned: true, idleMinutes: 60 * 24 * 20 }),
    tab(5, { host: "www.docs.example.test", title: "退款流程说明", idleMinutes: 90 }),
    tab(6, { host: "docs.example.test", audible: true })
  ]
};

const plan: TabPlan = {
  groups: [{ title: "退款改造", color: "blue", tabIds: [1, 5] }],
  close: [{ tabId: 2, reason: "和另一个标签页重复" }],
  stash: [{ name: "以后再看", tabIds: [3, 4, 6], reason: "很久没看" }],
  note: "先把退款相关的归一组"
};

describe("快捷按钮", () => {
  test("三个数：重复的几页、很久没看的几页（保护项不算）、能分几组", () => {
    // 站点分组去掉 www.：docs 两页一组，shop 四页一组
    expect(quickCounts(snapshot, DEFAULT_TAB_SETTINGS)).toEqual({ duplicates: 1, idle: 1, site: 2 });
    expect(quickCounts(snapshot, { ...DEFAULT_TAB_SETTINGS, idleDays: 30 }).idle).toBe(0);
  });

  test("按钮名字跟着设置里的天数", () => {
    expect(ruleLabel("idle", { idleDays: 14 })).toBe("14 天没看的");
    expect(ruleLabel("duplicates", DEFAULT_TAB_SETTINGS)).toBe("重复的");
  });
});

describe("方案的三块和默认勾选", () => {
  test("每一行带标题、站点（去掉 www.）、多久没看、理由；清单里没有的只写编号", () => {
    const view = planView({ ...plan, close: [...plan.close, { tabId: 99, reason: "过期" }] }, snapshot);
    expect(view.groups[0]).toMatchObject({ index: 0, title: "退款改造", color: "blue" });
    expect(view.groups[0].rows[1]).toMatchObject({ title: "退款流程说明", host: "docs.example.test", idle: "1 小时没看" });
    expect(view.close[0]).toMatchObject({ tabId: 2, reason: "和另一个标签页重复", idle: "30 分钟没看" });
    expect(view.close[1]).toMatchObject({ tabId: 99, title: "标签页 #99", missing: true });
    expect(view.stash[0]).toMatchObject({ name: "以后再看", reason: "很久没看" });
    expect(view.note).toBe("先把退款相关的归一组");
  });

  test("固定、出声、当前的默认不勾，并写出原因", () => {
    expect([...guardedIds(plan, snapshot)].sort()).toEqual([1, 4, 6]);
    expect([...defaultChecked(plan, snapshot)].sort()).toEqual([2, 3, 5]);
    expect(guardText({ pinned: true, active: true, audible: false })).toBe("固定的、正在看的");
    expect(guardText({ pinned: false, active: false, audible: true })).toBe("正在出声");
    expect(guardText({ pinned: false, active: false, audible: false })).toBe("");
  });

  test("摘要按勾中的标签页数；有勾中的分组页才需要分组权限", () => {
    const checked = defaultChecked(plan, snapshot);
    expect(planSummary(plan, checked)).toEqual({ grouped: 1, closed: 1, stashed: 1 });
    expect(planNeedsGroups(plan, checked)).toBe(true);
    expect(planNeedsGroups(plan, new Set([2, 3]))).toBe(false);
  });
});

describe("勾选和改名变成 selection", () => {
  test("亲自勾上的保护项进 explicitTabIds；只带改过的名字，键是序号字符串", () => {
    const checked = new Set([1, 2, 3, 5]);
    const selection = buildSelection(plan, checked, guardedIds(plan, snapshot), { 0: " 退款改造 · 第二期 " }, { 0: "以后再看" });
    expect(selection.tabIds).toEqual([1, 5, 2, 3]);
    expect(selection.explicitTabIds).toEqual([1]);
    expect(selection.groupTitles).toEqual({ "0": "退款改造 · 第二期" });
    expect(selection.stashNames).toBeUndefined();
  });

  test("清空或超过 60 字的名字不带，后台按原名", () => {
    const selection = buildSelection(plan, new Set([5]), new Set(), { 0: "   " }, { 0: "长".repeat(61) });
    expect(selection).toEqual({ tabIds: [5], explicitTabIds: [] });
  });
});

describe("文字", () => {
  test("多久没看：没给时间的不写", () => {
    expect(idleText(undefined)).toBe("");
    expect(idleText(0)).toBe("刚看过");
    expect(idleText(59)).toBe("59 分钟没看");
    expect(idleText(60 * 5)).toBe("5 小时没看");
    expect(idleText(60 * 24 * 3 + 5)).toBe("3 天没看");
  });

  test("方案的来源", () => {
    expect(sourceText({ kind: "rule", rule: "site" }, DEFAULT_TAB_SETTINGS)).toBe("本地规则 · 按站点分组");
    expect(sourceText({ kind: "ask", proposalId: "p" }, DEFAULT_TAB_SETTINGS)).toBe("你让助手整理的");
    expect(sourceText({ kind: "assistant", proposalId: "p" }, DEFAULT_TAB_SETTINGS)).toContain("助手在对话里提的");
  });

  test("发问失败的固定原因换成大白话，没认出的用后台的话", () => {
    expect(failureText("not_connected", "x")).toContain("先在管理页连上");
    expect(failureText("old_version", "x")).toContain("升级 omem");
    expect(failureText("timeout", "x")).toContain("两分钟");
    expect(failureText("failed", "网络断了")).toBe("没做成：网络断了");
    expect(failureText("something_new", "后台的话")).toBe("后台的话");
  });

  test("日期：今天写时刻，今年写月日，更早写年月日", () => {
    const now = new Date(2026, 11, 5, 15, 0).getTime();
    expect(dateText(new Date(2026, 11, 5, 9, 7).getTime(), now)).toBe("今天 09:07");
    expect(dateText(new Date(2026, 10, 28, 9, 7).getTime(), now)).toBe("11 月 28 日");
    expect(dateText(new Date(2025, 0, 3).getTime(), now)).toBe("2025-01-03");
  });

  test("收起记录只显示主机；坏地址原样", () => {
    expect(hostOf("https://www.shop.example.test/refund?id=1")).toBe("shop.example.test");
    expect(hostOf("不是地址")).toBe("不是地址");
  });

  test("闲置天数只认 1–3650 的整数", () => {
    expect(parseIdleDays(" 14 ")).toBe(14);
    expect(parseIdleDays("0")).toBeNull();
    expect(parseIdleDays("3651")).toBeNull();
    expect(parseIdleDays("1.5")).toBeNull();
    expect(parseIdleDays("")).toBeNull();
  });
});
