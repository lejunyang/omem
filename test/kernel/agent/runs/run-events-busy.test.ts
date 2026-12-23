import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sqliteTestApp } from "../../../helpers.ts";
import { addRunEvent, createRun, flushRunText, runEvents } from "../../../../src/kernel/agent/run/runs.ts";
import { forgetRunSequence } from "../../../../src/kernel/agent/runs/events.ts";
import { inBackground, isDbBusy } from "../../../../src/kernel/db/busy.ts";

let app: ReturnType<typeof sqliteTestApp>, other: DatabaseSync;
beforeEach(() => { app = sqliteTestApp(); app.db.exec("pragma busy_timeout = 1"); other = new DatabaseSync(join(app.home, "omem.db")); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); other.close(); app.db.close(); });

it("keeps a run's events while another process writes, and stores them in order", () => {
  vi.useFakeTimers();
  const { id } = createRun(app, { userId: "owner", kind: "ask", title: "示例", spaceId: "personal", input: {} });
  addRunEvent(app, id, "status", { text: "第一步" });
  other.exec("begin immediate");
  addRunEvent(app, id, "text", { text: "写到一半的" });
  addRunEvent(app, id, "text", { text: "回答" });
  // The timer that stores streamed text runs into the lock: it must not throw.
  vi.advanceTimersByTime(1500);
  addRunEvent(app, id, "status", { text: "第二步" });
  // The sequence is asked for again while rows still wait.
  forgetRunSequence(id);
  addRunEvent(app, id, "status", { text: "第三步" });
  vi.advanceTimersByTime(3000);
  expect(runEvents(app, id).filter(e => e.type !== "text").map(e => (e.data as { text: string }).text)).toEqual(["第一步"]);
  other.exec("rollback");
  vi.advanceTimersByTime(1000);
  const events = runEvents(app, id).filter(e => ["status", "text"].includes(e.type));
  expect(events.map(e => (e.data as { text: string }).text)).toEqual(["第一步", "写到一半的回答", "第二步", "第三步"]);
  expect(new Set(events.map(e => e.seq)).size).toBe(4);
  addRunEvent(app, id, "text", { text: "收尾" });
  flushRunText(app, id);
  expect(runEvents(app, id).at(-1)).toMatchObject({ type: "text", data: { text: "收尾" } });
});

it("work on a timer is tried again while busy and never throws", () => {
  vi.useFakeTimers();
  const said = vi.spyOn(console, "error").mockImplementation(() => {});
  let calls = 0;
  other.exec("begin immediate");
  const work = () => { calls++; app.db.exec("begin immediate"); app.db.exec("rollback"); };
  inBackground("示例", work);
  vi.advanceTimersByTime(4000);
  expect(calls).toBe(3);
  expect(said).not.toHaveBeenCalled();
  other.exec("rollback");
  vi.advanceTimersByTime(2000);
  expect(calls).toBe(4);
  vi.advanceTimersByTime(20_000);
  expect(calls).toBe(4);
  inBackground("示例", () => { throw new Error("别的错"); });
  expect(said).toHaveBeenCalledTimes(1);
  expect(isDbBusy(new Error("database is locked"))).toBe(false);
});
