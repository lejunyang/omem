import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { EVENT_BUFFER_BYTES, EVENT_DRAIN_MS, eventStreamWriter } from "../../../src/kernel/http/event-stream.ts";

// Exercise the sender's backpressure contract without filling a real socket or waiting on TCP.
function stream(blocked = false) {
  const res = Object.assign(new EventEmitter(), {
    writableLength: 0, blocked, frames: [] as string[],
    write(frame: string) {
      this.frames.push(frame);
      if (this.blocked) this.writableLength += Buffer.byteLength(frame);
      return !this.blocked;
    },
    destroy: vi.fn(),
  });
  const unsubscribe = vi.fn();
  const write = eventStreamWriter(res, unsubscribe);
  return { res, write, unsubscribe };
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("cuts off only the slow subscriber before the next frame exceeds its UTF-8 byte budget", () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const slow = stream(true), fast = stream();
  const frame = "字".repeat(Math.floor(EVENT_BUFFER_BYTES / 3));
  for (const { write } of [slow, fast]) { write(frame); write(": ping\n\n"); write("next"); }
  expect(slow.res.frames).toEqual([frame]);
  expect(fast.res.frames).toEqual([frame, ": ping\n\n", "next"]);
  expect(slow.res.destroy).toHaveBeenCalledOnce();
  expect(slow.unsubscribe).toHaveBeenCalledOnce();
  expect(fast.unsubscribe).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledWith(expect.stringContaining(`待发送 ${Buffer.byteLength(frame)} 字节`));
  expect(warn.mock.calls[0]?.[0]).not.toContain("字字");
  expect(slow.res.listenerCount("drain")).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("allows a short burst to drain in order and starts a fresh deadline on the next stall", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const { res, write, unsubscribe } = stream(true);
  write("a"); write("b");
  expect(res.listenerCount("drain")).toBe(1);
  await vi.advanceTimersByTimeAsync(EVENT_DRAIN_MS - 1);
  res.writableLength = 0;
  res.emit("drain");
  await vi.advanceTimersByTimeAsync(EVENT_DRAIN_MS);
  expect(unsubscribe).not.toHaveBeenCalled();
  write("c");
  await vi.advanceTimersByTimeAsync(EVENT_DRAIN_MS - 1);
  write("d"); // more writes do not postpone the deadline
  await vi.advanceTimersByTimeAsync(1);
  write("e");
  expect(res.frames).toEqual(["a", "b", "c", "d"]);
  expect(unsubscribe).toHaveBeenCalledOnce();
  expect(res.destroy).toHaveBeenCalledOnce();
  expect(res.listenerCount("drain")).toBe(0);
});

it("peer close while blocked cancels the deadline and unsubscribes exactly once", async () => {
  vi.useFakeTimers();
  const { res, write, unsubscribe } = stream(true);
  write(": connected\n\n");
  res.emit("close"); res.emit("close"); write("after close");
  await vi.advanceTimersByTimeAsync(EVENT_DRAIN_MS);
  expect(res.frames).toHaveLength(1);
  expect(unsubscribe).toHaveBeenCalledOnce();
  expect(res.destroy).not.toHaveBeenCalled();
  expect(res.listenerCount("drain")).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});
