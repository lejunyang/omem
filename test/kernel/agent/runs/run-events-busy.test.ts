import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { rested, sqliteTestApp } from "../../../helpers.ts";
import { addRunEvent, createRun, flushRunText, runEvents } from "../../../../src/kernel/agent/run/runs.ts";
import { forgetRunSequence } from "../../../../src/kernel/agent/runs/events.ts";
import { inBackground, isDbBusy } from "../../../../src/kernel/db/busy.ts";

let app: Awaited<ReturnType<typeof sqliteTestApp>>, other: DatabaseSync;
beforeEach(async () => { app = await sqliteTestApp(); app.db.exec("pragma busy_timeout = 1"); other = new DatabaseSync(join(app.home, "omem.db")); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); other.close(); app.db.close(); });

it("keeps a run's events while another process writes, and stores them in order", async () => {
  vi.useFakeTimers();
  const { id } = await createRun(app, { userId: "owner", kind: "ask", title: "示例", spaceId: "personal", input: {} });
  await addRunEvent(app, id, "status", { text: "第一步" });
  other.exec("begin immediate");
  await addRunEvent(app, id, "text", { text: "写到一半的" });
  await addRunEvent(app, id, "text", { text: "回答" });
  // The timer that stores streamed text runs into the lock: it must not throw.
  await vi.advanceTimersByTimeAsync(1500);
  await addRunEvent(app, id, "status", { text: "第二步" });
  // The sequence is asked for again while rows still wait.
  forgetRunSequence(id);
  await addRunEvent(app, id, "status", { text: "第三步" });
  await vi.advanceTimersByTimeAsync(3000);
  expect((await runEvents(app, id)).filter(e => e.type !== "text").map(e => (e.data as { text: string }).text)).toEqual(["第一步"]);
  other.exec("rollback");
  await vi.advanceTimersByTimeAsync(1000);
  const events = (await runEvents(app, id)).filter(e => ["status", "text"].includes(e.type));
  expect(events.map(e => (e.data as { text: string }).text)).toEqual(["第一步", "写到一半的回答", "第二步", "第三步"]);
  expect(new Set(events.map(e => e.seq)).size).toBe(4);
  await addRunEvent(app, id, "text", { text: "收尾" });
  await flushRunText(app, id);
  expect((await runEvents(app, id)).at(-1)).toMatchObject({ type: "text", data: { text: "收尾" } });
});

it("work on a timer is tried again while busy and never throws", async () => {
  vi.useFakeTimers();
  const said = vi.spyOn(console, "error").mockImplementation(() => {});
  let calls = 0;
  other.exec("begin immediate");
  const work = () => { calls++; app.db.exec("begin immediate"); app.db.exec("rollback"); };
  inBackground("示例", work);
  await vi.advanceTimersByTimeAsync(4000);
  expect(calls).toBe(3);
  expect(said).not.toHaveBeenCalled();
  other.exec("rollback");
  await vi.advanceTimersByTimeAsync(2000);
  expect(calls).toBe(4);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(calls).toBe(4);
  inBackground("示例", () => { throw new Error("别的错"); });
  await rested();
  expect(said).toHaveBeenCalledTimes(1);
  expect(isDbBusy(new Error("database is locked"))).toBe(false);
});
