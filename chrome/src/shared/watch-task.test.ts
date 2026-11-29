import { describe, expect, it, vi } from "vitest";
import { normalizeWatchTasks, watchAddress, watchTaskStore, watchUrl, WATCH_TASKS_KEY } from "./watch-task.ts";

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
