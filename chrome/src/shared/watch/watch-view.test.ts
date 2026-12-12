import { describe, expect, it } from "vitest";
import type { StorageAreaLike } from "../extension-storage";
import { normalizeWatchRequest } from "./watch-messages";
import { DEFAULT_WATCH_OVERLAY, loadWatchOverlay, normalizeWatchOverlay, saveWatchOverlay, WATCH_OVERLAY_STORAGE_KEY } from "./watch-overlay";
import {
  groupWatchTasks,
  hereWatchCount,
  watchAgo,
  watchDiffLines,
  watchDiffParts,
  watchInlineDiff,
  watchIntervalLabel,
  watchNavStatus,
  watchNextLabel,
  watchShownState,
  watchVerdict,
  watchWeakness
} from "./watch-view";
import type { WatchResult } from "./watch-task";

const MINUTE = 60_000;

describe("观察的状态怎么显示", () => {
  it("失效和没权限压过暂停；暂停压过规则已停；其余照检查状态", () => {
    expect(watchShownState({ state: "invalid", paused: true })).toBe("invalid");
    expect(watchShownState({ state: "no_permission", paused: true })).toBe("no_permission");
    expect(watchShownState({ state: "ok", paused: true, ruleStopped: true })).toBe("paused");
    expect(watchShownState({ state: "missing", paused: false, ruleStopped: true })).toBe("rule_stopped");
    expect(watchShownState({ state: "offline", paused: false })).toBe("offline");
  });

  it("间隔写成人话", () => {
    expect(watchIntervalLabel(5)).toBe("每 5 分钟");
    expect(watchIntervalLabel(60)).toBe("每 1 小时");
    expect(watchIntervalLabel(90)).toBe("每 1 小时 30 分钟");
    expect(watchIntervalLabel(1440)).toBe("每天");
  });

  it("上次看的时间和下次", () => {
    const now = new Date(2026, 10, 29, 15, 0).getTime();
    expect(watchAgo(now - 20_000, now)).toBe("刚刚");
    expect(watchAgo(now - 3 * MINUTE, now)).toBe("3 分钟前");
    expect(watchAgo(now - 2 * 60 * MINUTE, now)).toBe("2 小时前");
    expect(watchAgo(new Date(2026, 10, 28, 10, 32).getTime(), now)).toBe("昨天 10:32");
    expect(watchAgo(undefined, now)).toBe("");
    const base = { paused: false, state: "ok" as const, intervalMinutes: 20 };
    expect(watchNextLabel({ ...base, lastCheckedAt: now - 5 * MINUTE }, now)).toBe("15 分钟后再看");
    expect(watchNextLabel({ ...base, lastCheckedAt: now - 30 * MINUTE }, now)).toBe("下次马上看");
    expect(watchNextLabel({ ...base, paused: true, lastCheckedAt: now }, now)).toBe("");
    expect(watchNextLabel({ ...base, state: "invalid", lastCheckedAt: now }, now)).toBe("");
  });
});

describe("新旧文字的差别", () => {
  it("一行摘要：相同的头尾当上下文，中间删的和加的", () => {
    expect(watchDiffParts("r-88117 审核中 · 退款渠道", "r-88117 失败 · 退款渠道")).toEqual({ before: "r-88117 ", removed: "审核中", added: "失败", after: " · 退款渠道" });
    const long = watchDiffParts(`${"甲".repeat(30)}旧${"乙".repeat(30)}`, `${"甲".repeat(30)}新${"乙".repeat(30)}`, 4);
    expect(long).toEqual({ before: "…甲甲甲甲", removed: "旧", added: "新", after: "乙乙乙乙…" });
  });

  it("展开的对比按词合成行，删在加前", () => {
    expect(watchDiffLines("待处理 6 失败 1", "待处理 6 失败 2")).toEqual([
      { kind: "same", text: "待处理 6 失败" },
      { kind: "del", text: "1" },
      { kind: "add", text: "2" }
    ]);
    expect(watchDiffLines("", "出现了")).toEqual([{ kind: "add", text: "出现了" }]);
  });

  it("卡片上的一行：按词比对，没变的头尾缩短", () => {
    expect(watchInlineDiff("r-88102 审核中 r-88117 华东二店 审核中 退款渠道", "r-88102 审核中 r-88117 华东二店 失败 退款渠道", 6)).toEqual([
      { kind: "same", text: "…7 华东二店" },
      { kind: "del", text: "审核中" },
      { kind: "add", text: "失败" },
      { kind: "same", text: "退款渠道" }
    ]);
  });

  it("很长的两段不做逐词比对，只按头尾切", () => {
    const a = Array.from({ length: 3000 }, (_, i) => `w${i}`).join(" ");
    const b = `${a} 尾巴`;
    const lines = watchDiffLines(a, b);
    expect(lines.at(-1)).toEqual({ kind: "add", text: "尾巴" });
  });
});

describe("选中的内容值不值得观察", () => {
  it("字太少、全是时间的给提醒，正常的不提醒", () => {
    expect(watchWeakness(2, "OK")).toBe("short");
    expect(watchWeakness(16, "")).toBe("time");
    expect(watchWeakness(20, "今日退款 ¥ 12,486.50")).toBeUndefined();
  });
});

describe("分组、角标和「这一页」的数", () => {
  it("这一页上的和别的页面的", () => {
    const tasks = [{ id: "a" }, { id: "b" }, { id: "c" }];
    expect(groupWatchTasks(tasks, new Set(["b"]))).toEqual({ here: [{ id: "b" }], other: [{ id: "a" }, { id: "c" }] });
  });

  it("要处理的用提醒色的数，否则这一页上有就一个蓝点", () => {
    expect(watchNavStatus([{ state: "invalid" }, { state: "no_permission" }, { state: "ok" }], 1)).toEqual({ count: 2, tone: "warn" });
    expect(watchNavStatus([{ state: "ok" }], 1)).toEqual({ dot: "accent" });
    expect(watchNavStatus([{ state: "missing" }], 0)).toEqual({});
  });

  it("以本地为准，omem 里本地没有的再加上", () => {
    expect(hereWatchCount(["a"], null)).toBe(1);
    expect(hereWatchCount(["a"], { total: 1, ids: ["a"] })).toBe(1);
    expect(hereWatchCount(["a"], { total: 3, ids: ["a", "x"] })).toBe(3);
    expect(hereWatchCount([], { total: 2, ids: ["x", "y"] })).toBe(2);
  });
});

describe("侧边栏要处理的请求（omem.watch.request）", () => {
  it("过期、别的窗口、形状不对的不算", () => {
    const now = 100_000;
    expect(normalizeWatchRequest({ focus: "w1", at: now - 1000, windowId: 3 }, 3, now)).toEqual({ focus: "w1", grantOrigin: undefined, windowId: 3, at: now - 1000 });
    expect(normalizeWatchRequest({ focus: "w1", at: now - 20_000 }, 3, now)).toBeNull();
    expect(normalizeWatchRequest({ focus: "w1", at: now, windowId: 4 }, 3, now)).toBeNull();
    expect(normalizeWatchRequest({ grantOrigin: "javascript:alert(1)", at: now }, 3, now)).toBeNull();
    expect(normalizeWatchRequest({ grantOrigin: "https://shop.example.test/*", at: now }, undefined, now)?.grantOrigin).toBe("https://shop.example.test/*");
    expect(normalizeWatchRequest({ 0: { focus: "w1" } }, 3, now)).toBeNull();
  });
});

function memoryArea(initial: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = { ...initial };
  let writes = 0;
  const area: StorageAreaLike = {
    get: async (keys) => {
      const list = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : Object.keys(data);
      return Object.fromEntries(list.filter((key) => key in data).map((key) => [key, data[key]]));
    },
    set: async (items) => {
      writes += 1;
      Object.assign(data, items);
    }
  };
  return { area, data, writes: () => writes };
}

describe("观察的标记什么时候显示（omem.watch.overlay）", () => {
  it("没存过、类型不对、数字键对象都按默认（只在侧边栏开着时）", () => {
    for (const value of [undefined, null, "on", 1, [], { always: "yes" }, { 0: { always: true } }]) expect(normalizeWatchOverlay(value)).toEqual(DEFAULT_WATCH_OVERLAY);
  });

  it("认旧的布尔简写", () => {
    expect(normalizeWatchOverlay(true)).toEqual({ always: true });
  });

  it("读的时候没存过不回写；写进去读回来一样", async () => {
    const storage = memoryArea();
    await expect(loadWatchOverlay(storage.area, {})).resolves.toEqual(DEFAULT_WATCH_OVERLAY);
    expect(storage.writes()).toBe(0);
    expect(WATCH_OVERLAY_STORAGE_KEY in storage.data).toBe(false);
    await saveWatchOverlay(storage.area, { always: true }, {});
    expect(storage.data[WATCH_OVERLAY_STORAGE_KEY]).toEqual({ always: true });
    await expect(loadWatchOverlay(storage.area, {})).resolves.toEqual({ always: true });
  });
});

describe("变了以后怎样", () => {
  const change = { at: 1_000_000, url: "https://example.test/a", oldText: "审核中", newText: "失败", eventId: "event-1" };
  const result = (patch: Partial<WatchResult> = {}): WatchResult => ({
    eventId: "event-1", changedAt: 1_000_000, at: 1_005_000, status: "processed", matched: true, reason: "状态变成失败",
    notified: true, handedToAssistant: false, ...patch
  });

  it("命中：通知了、交给助手了、两样都做了、都没做", () => {
    expect(watchVerdict({ state: "ok", lastChange: change, lastResult: result() })).toMatchObject({ text: "命中，已通知你", tone: "ok" });
    expect(watchVerdict({ state: "ok", lastChange: change, lastResult: result({ notified: false, handedToAssistant: true }) })?.text).toBe("命中，已交给助手");
    expect(watchVerdict({ state: "ok", lastChange: change, lastResult: result({ handedToAssistant: true }) })?.text).toBe("命中，已通知你，也交给了助手");
    expect(watchVerdict({ state: "ok", lastChange: change, lastResult: result({ notified: false }) })).toMatchObject({ tone: "warn" });
  });

  it("没命中带理由；规则停了；跳过和出错", () => {
    expect(watchVerdict({ state: "ok", lastChange: change, lastResult: result({ matched: false, reason: "只是时间变了" }) })?.text).toBe("没命中：只是时间变了");
    expect(watchVerdict({ state: "ok", lastChange: change, lastResult: result({ status: "no_rule", matched: null, reason: "没有规则处理" }) })?.text).toBe("没有规则处理（规则已停）");
    expect(watchVerdict({ state: "ok", lastChange: change, lastResult: result({ status: "skipped", matched: null, reason: "模型预算用完" }) })?.text).toBe("跳过了：模型预算用完");
    expect(watchVerdict({ state: "ok", lastChange: change, lastResult: result({ status: "error", matched: null, reason: "动作失败" }) })).toMatchObject({ tone: "danger" });
  });

  it("结果是上一次变化的：还在判断；没连 omem、这次还没交出去：说清楚", () => {
    expect(watchVerdict({ state: "ok", lastChange: change, lastResult: result({ eventId: "event-0" }) })).toMatchObject({ text: "还在判断", pending: true });
    expect(watchVerdict({ state: "ok", lastChange: change })).toMatchObject({ text: "还在判断", pending: true });
    expect(watchVerdict({ state: "offline", lastChange: { ...change, eventId: undefined } })?.text).toBe("还没交给 omem，连上以后补发");
  });

  it("旧数据没有事件 id 时按上报的时间对；别处建的（没有变化正文）有结果就说", () => {
    const old = { ...change, eventId: undefined };
    expect(watchVerdict({ state: "ok", lastChange: old, lastResult: result({ eventId: "x" }) })?.text).toBe("命中，已通知你");
    expect(watchVerdict({ state: "ok", lastChange: old, lastResult: result({ eventId: "x", changedAt: 2_000_000 }) })?.text).toBe("还在判断");
    expect(watchVerdict({ state: "ok", lastResult: result() })?.text).toBe("命中，已通知你");
    expect(watchVerdict({ state: "ok" })).toBeNull();
  });
});
