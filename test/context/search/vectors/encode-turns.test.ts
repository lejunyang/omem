import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { EventBus } from "../../../../src/core/event-bus.ts";
import { encodeAll, encodeInTurn, encodeLeft, encodingPaused, pauseEncoding, startEncoding } from "../../../../src/context/search/vectors/encode-turns.ts";

/** 每条队还有几批活；`done` 是算成的那些批，按先后。 */
let left: Record<string, number>, done: string[], asked: string[], off: Set<string>, app: App;
const close = () => app.events.emitNow("close");
const queue = (id: string, step?: () => Promise<number>) => encodeInTurn({
  id, label: `第 ${id} 类`, on: () => id in left && !off.has(id),
  async step() {
    asked.push(id);
    if (step) return step();
    if (!left[id]) return 0;
    left[id]--;
    done.push(id);
    return 10;
  },
  left: async () => left[id] * 10,
});
beforeEach(() => {
  vi.useFakeTimers();
  left = {};
  done = [];
  asked = [];
  off = new Set();
  app = { events: new EventBus() } as unknown as App;
  for (const id of ["a", "b", "c"]) queue(id);
});
afterEach(() => { close(); vi.useRealTimers(); vi.restoreAllMocks(); });

it("一圈里有活的队各算一批，照登记的先后；没活的不占批次", async () => {
  left = { a: 3, b: 0, c: 5 };
  startEncoding(app);
  await vi.advanceTimersByTimeAsync(3_200);
  expect(done.join("")).toBe("acacaccc");
  expect(asked.filter((id) => id === "b")).toHaveLength(1);
});

it("没活的隔几秒再问一次，来了新活就轮到它；登记一条新队也会轮到", async () => {
  left = { a: 1_000_000, b: 0 };
  startEncoding(app);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(asked.filter((id) => id === "b")).toHaveLength(2);
  left.b = 1;
  left.d = 1;
  queue("d");
  await vi.advanceTimersByTimeAsync(5_000);
  expect(done.filter((id) => id !== "a")).toEqual(expect.arrayContaining(["b", "d"]));
});

it("关着的一类不算，也不算进还差多少", async () => {
  left = { a: 2, b: 2, c: 0 };
  off.add("b");
  expect(await encodeLeft(app)).toEqual([{ id: "a", label: "第 a 类", pending: 20 }, { id: "c", label: "第 c 类", pending: 0 }]);
  startEncoding(app);
  await vi.advanceTimersByTimeAsync(40_000);
  expect(asked).not.toContain("b");
  off.clear();
  await vi.advanceTimersByTimeAsync(40_000);
  expect(left).toEqual({ a: 0, b: 0, c: 0 });
});

it("一条队出错不挡别的，半分钟后再试它", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  left = { a: 1, b: 1_000_000 };
  queue("a", async () => { throw new Error("表不见了"); });
  startEncoding(app);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(done.length).toBeGreaterThan(1_000);
  expect(asked.filter((id) => id === "a")).toHaveLength(1);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("第 a 类"), "表不见了");
  await vi.advanceTimersByTimeAsync(14_000);
  expect(asked.filter((id) => id === "a")).toHaveLength(2);
});

it("服务连不上时整个停半分钟，再从下一条队接着来", async () => {
  left = { a: 1, b: 2, c: 2 };
  queue("a", async () => { pauseEncoding(app); return 0; });
  startEncoding(app);
  await vi.advanceTimersByTimeAsync(3_000);
  expect(encodingPaused(app)).toBe(30_000);
  await vi.advanceTimersByTimeAsync(29_000);
  expect(asked).toEqual(["a"]);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(asked.slice(0, 4)).toEqual(["a", "b", "c", "a"]);
});

it("关库以后停下来：在等的马上醒，在算的算完也不接着算", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  left = { a: 10 };
  startEncoding(app);
  await vi.advanceTimersByTimeAsync(3_005);
  close();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(done).toEqual(["a"]);

  app = { events: new EventBus() } as unknown as App;
  let fail = (_: Error) => {};
  queue("a", () => new Promise((_, no) => { fail = no; }));
  startEncoding(app);
  await vi.advanceTimersByTimeAsync(3_000);
  close();
  fail(new Error("database is not open"));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(asked).toEqual(["a", "a"]);
  expect(vi.getTimerCount()).toBe(0);
  expect(warn).not.toHaveBeenCalled();
});

it("一直算到各队都没活，进度是处理过的条数", async () => {
  left = { a: 1, b: 3, c: 2 };
  const seen: number[] = [];
  expect(await encodeAll(app, 64, (n) => seen.push(n))).toBe(60);
  expect(done.join("")).toBe("abcbcb");
  expect(seen).toEqual([10, 20, 30, 40, 50, 60]);
});
