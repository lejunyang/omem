import { describe, expect, it, vi } from "vitest";
import {
  elsewhereWatchStore, normalizeElsewhereWatches, normalizeWatchResult, normalizeWatchTasks, watchAddress, watchTaskStore, watchUrl,
  WATCH_ELSEWHERE_KEY, WATCH_TASKS_KEY
} from "./watch-task.ts";

const task = {
  id: "example", url: "https://example.test/status?utm_source=test#details",
  label: "项目 A", locator: { css: "#status" }, condition: "状态失败", intervalMinutes: 2,
  whenClosed: "skip", baselineText: "通过", baselineHash: "0".repeat(32)
};

describe("盯住任务存储", () => {
  it("旧方案数据读取时补状态、次数和暂停标记，规范化 URL 和间隔", () => {
    expect(normalizeWatchTasks([task])).toEqual([expect.objectContaining({
      id: "example", url: "https://example.test/status", baselineHash: "0".repeat(32),
      state: "ok", missingCount: 0, paused: false, baselineTruncated: false, intervalMinutes: 5
    })]);
  });

  it("规范化地址只用于比较，导航保留原页路径和路由的斜杠", () => {
    const raw = "https://example.test/app/?utm_source=test&sort=desc#/orders/?token=fixture";
    expect(watchAddress(raw)).toBe("https://example.test/app/?sort=desc#/orders/");
    expect(watchUrl(raw)).toBe("https://example.test/app?sort=desc#/orders");
  });

  it("按数字键顺序读取，忽略坏记录和重复记录，最多 20 项", () => {
    const entries = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [String(i + 5), { ...task, id: String(i) }]));
    expect(normalizeWatchTasks({ ...entries, 0: task, 1: task, 2: {}, other: { ...task, id: "other" } }).map((item) => item.id))
      .toEqual(["example", ...Array.from({ length: 19 }, (_, i) => String(i))]);
  });

  it("读取空 key 不写回，明确变更后才写入和恢复任务", async () => {
    let data = {};
    const set = vi.fn(async (items) => { data = items; });
    const store = watchTaskStore({ get: async () => data, set }, {});
    expect(await store.read()).toEqual([]);
    expect(set).not.toHaveBeenCalled();
    await store.write(normalizeWatchTasks([task]));
    expect(set).toHaveBeenCalledWith({ [WATCH_TASKS_KEY]: expect.any(Array) }, expect.any(Function));
    expect(await store.read()).toEqual(normalizeWatchTasks([task]));
  });
});

describe("处理结果和别处的任务", () => {
  const result = { eventId: "event-1", changedAt: "2026-11-29T12:00:00.000Z", at: "2026-11-29T12:00:05.000Z", status: "processed",
    matched: false, reason: "  只是\n时间变了 ", notified: false, handedToAssistant: false };

  it("omem 的 ISO 时间和本地存的毫秒都认；理由压成一行；缺 eventId 或状态不认识的不要", () => {
    const parsed = normalizeWatchResult(result)!;
    expect(parsed).toMatchObject({ eventId: "event-1", changedAt: Date.parse(result.changedAt), matched: false, reason: "只是 时间变了" });
    expect(normalizeWatchResult(parsed)).toEqual(parsed);
    expect(normalizeWatchResult({ ...result, eventId: "" })).toBeUndefined();
    expect(normalizeWatchResult({ ...result, status: "maybe" })).toBeUndefined();
    expect(normalizeWatchResult({ ...result, matched: "yes" })?.matched).toBeNull();
  });

  it("旧任务没有结果和事件 id 照样读；有的读回来", () => {
    const [old] = normalizeWatchTasks([task]);
    expect(old.lastResult).toBeUndefined();
    const [withResult] = normalizeWatchTasks([{ ...task, lastResult: result,
      lastChange: { at: 5, url: task.url, oldText: "a", newText: "b", eventId: "event-1" } }]);
    expect(withResult.lastResult?.eventId).toBe("event-1");
    expect(withResult.lastChange?.eventId).toBe("event-1");
  });

  it("别处的任务只认同一个连接；rule_stopped 拆成标记；没有定位也能列；数字键对象", () => {
    const row = { id: "remote-1", url: "https://example.test/orders", label: "订单", condition: "出现失败就叫我", intervalMinutes: 30,
      whenClosed: "open_background", paused: false, state: "rule_stopped", ruleId: "rule-1", lastChangedAt: "2026-11-29T12:00:00.000Z", lastResult: result };
    const list = normalizeElsewhereWatches({ owner: "a", tasks: { 0: row, 1: { ...row, id: "remote-2", locator: { css: "#orders" } }, 2: { id: "bad" } } }, "a");
    expect(list.map((item) => item.id)).toEqual(["remote-1", "remote-2"]);
    expect(list[0]).toMatchObject({ elsewhere: true, state: "ok", ruleStopped: true, lastChangedAt: Date.parse(row.lastChangedAt) });
    expect(list[0].locator).toBeUndefined();
    expect(list[1].locator).toEqual({ css: "#orders" });
    expect(normalizeElsewhereWatches({ owner: "a", tasks: [row] }, "b")).toEqual([]);
    expect(normalizeElsewhereWatches([row], "a")).toEqual([]);
  });

  it("别处的任务读空 key 不写回，写入带连接", async () => {
    let data: Record<string, unknown> = {};
    const set = vi.fn(async (items: Record<string, unknown>) => { data = items; });
    const store = elsewhereWatchStore({ get: async () => data, set }, {});
    expect(await store.read("a")).toEqual([]);
    expect(set).not.toHaveBeenCalled();
    await store.write("a", normalizeElsewhereWatches({ owner: "a", tasks: [{ id: "r", url: "https://example.test/", condition: "变了" }] }, "a"));
    expect(Object.keys(data)).toEqual([WATCH_ELSEWHERE_KEY]);
    expect((await store.read("a")).map((item) => item.id)).toEqual(["r"]);
    expect(await store.read("b")).toEqual([]);
  });
});
