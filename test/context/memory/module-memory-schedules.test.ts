import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../../src/core/app.ts";
import { one, run } from "../../../src/core/db.ts";
import { __testHandlers, listRuns, type Run } from "../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { ensureDefaultSchedules, restartScheduler, triggerSchedule, upsertSchedule } from "../../../src/kernel/runs/scheduler.ts";
import { testApp } from "../../helpers.ts";

const apps: App[] = [];
const beforeFire = {
  "memory-review": "2026-12-15T01:19:00.000Z",
  "memory-organize": "2026-12-15T02:49:00.000Z",
  dream: "2026-12-15T03:29:00.000Z",
};
type ScheduleId = keyof typeof beforeFire;

function setup(id: ScheduleId) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(beforeFire[id]));
  const app = testApp();
  apps.push(app);
  app.config.timezone = "UTC";
  ensureDefaultSchedules(app);
  run(app.db, "update schedules set enabled = case when id = ? then 1 else 0 end", id);
  return app;
}

afterEach(() => {
  for (const app of apps.splice(0)) app.db.close();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("关库前停掉记忆定时任务和每分钟的补跑巡查", () => {
  const app = testApp();
  vi.useFakeTimers();
  try {
    upsertSchedule(app, { id: "memory-review", kind: "memory-review", cron: "20 1 * * *", enabled: true });
    expect(vi.getTimerCount()).toBe(2);
  } finally { app.db.close(); }
  expect(vi.getTimerCount()).toBe(0);
});

let seq = 0;
function memory(app: App, ageHours = 0) {
  const at = new Date(Date.now() - ageHours * 3600_000).toISOString();
  run(app.db, "insert into memories(id,space_id,kind,subject,content,created_by,created_at,updated_at) values(?,'personal','fact','',?,'agent',?,?)",
    `memory_schedule_${++seq}`, `项目 A 的第 ${seq} 条约定`, at, at);
}

async function fire(app: App) {
  restartScheduler(app);
  await vi.advanceTimersByTimeAsync(60_000);
}

function expectScheduled(app: App, r: Run, id: ScheduleId) {
  expect(r).toMatchObject({ kind: id, status: "queued", spaceId: "personal" });
  expect(one(app.db, "select user_id from runs where id=?", r.id)).toEqual({ user_id: "owner" });
  expect(r.trigger).toMatchObject({ via: "schedule", source: { kind: "schedule", id } });
}

describe("记忆模块定时回调保留复核门槛", () => {
  it("不足一批且刚写入时，每小时触发继续等待", async () => {
    const app = setup("memory-review");
    memory(app);
    await fire(app);
    expect(listRuns(app, { kind: "memory-review" })).toEqual([]);
    expect(one(app.db, "select last_run_at from schedules where id = 'memory-review'")).toEqual({ last_run_at: "2026-12-15T01:20:00.000Z" });
  });

  it.each(["满批", "最老记忆等待超时", "上次复核后等待超时"])("%s 时定时排队并保留来源", async (scenario) => {
    const app = setup("memory-review");
    const count = scenario === "满批" ? app.config.memory.review.minBatch : 1;
    for (let i = 0; i < count; i++) memory(app, scenario === "最老记忆等待超时" ? app.config.memory.review.maxWaitHours + 1 : 0);
    if (scenario === "上次复核后等待超时") {
      expect(triggerSchedule(app, "memory-review")).toBe(true);
      run(app.db, "update runs set status='done',finished_at=? where kind='memory-review'", new Date(Date.now() - (app.config.memory.review.maxWaitHours + 1) * 3600_000).toISOString());
    }
    await fire(app);
    const queued = listRuns(app, { kind: "memory-review", status: "queued" });
    expect(queued).toHaveLength(1);
    expectScheduled(app, queued[0], "memory-review");
  });

  it("最近复核过时，少量新记忆继续等待", async () => {
    const app = setup("memory-review");
    memory(app, app.config.memory.review.maxWaitHours + 1);
    expect(triggerSchedule(app, "memory-review")).toBe(true);
    run(app.db, "update runs set status='done',finished_at=? where kind='memory-review'", new Date().toISOString());
    await fire(app);
    expect(listRuns(app, { kind: "memory-review", status: "queued" })).toEqual([]);
  });

  it("手动立即运行仍同步排队，不等待批量或时长", () => {
    const app = setup("memory-review");
    memory(app);
    expect(triggerSchedule(app, "memory-review")).toBe(true);
    const queued = listRuns(app, { kind: "memory-review" });
    expect(queued).toHaveLength(1);
    expect(queued[0].trigger).toBeNull();
  });
});

it("目录整理经过模块定时回调排队并保留来源", async () => {
  const app = setup("memory-organize");
  memory(app);
  await fire(app);
  const queued = listRuns(app, { kind: "memory-organize" });
  expect(queued).toHaveLength(1);
  expectScheduled(app, queued[0], "memory-organize");
  expect(queued[0].input).toEqual({ auto: true });
});

describe("做梦经过模块定时回调继续应用等待门槛", () => {
  const fake = { text: "整理完了", stopReason: "end_turn", agent: "fake", profileId: "fake", ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>;
  const dreamAt = (app: App) => one<{ value: string }>(app.db, "select value from kv where key='dream_at'")?.value;
  const execute = (app: App, r: Run) => __testHandlers.get("dream")!({ app, run: r, signal: new AbortController().signal, event: vi.fn(), output: vi.fn() });

  it("变化不足且未到最长等待时保留整理时间与存量游标，手动运行立即整理", async () => {
    const app = setup("dream");
    const since = new Date(Date.now() - 3600_000).toISOString();
    run(app.db, "insert into kv(key,value) values('dream_at',?)", since);
    run(app.db, "insert into kv(key,value) values('dream_stock_cursor','原游标')");
    memory(app);
    const role = vi.spyOn(runner, "runRole").mockResolvedValue(fake);
    await fire(app);
    const queued = listRuns(app, { kind: "dream" });
    expect(queued).toHaveLength(1);
    expect(await execute(app, queued[0])).toMatchObject({ quiet: true });
    expect(role).not.toHaveBeenCalled();
    expect(dreamAt(app)).toBe(since);
    expect(one(app.db, "select value from kv where key='dream_stock_cursor'")).toEqual({ value: "原游标" });
    expectScheduled(app, queued[0], "dream");
    run(app.db, "update runs set status='done' where id=?", queued[0].id);
    expect(triggerSchedule(app, "dream")).toBe(true);
    const manual = listRuns(app, { kind: "dream", status: "queued" });
    expect(manual).toHaveLength(1);
    expect(manual[0].trigger).toBeNull();
    await execute(app, manual[0]);
    expect(role).toHaveBeenCalledOnce();
    expect(dreamAt(app)).not.toBe(since);
  });

  it.each(["足够新记忆", "达到最长等待"])("%s 时定时整理", async (scenario) => {
    const app = setup("dream");
    const since = new Date(Date.now() - (scenario === "达到最长等待" ? app.config.dream.gate.maxWaitDays + 1 : 1 / 24) * 86400_000).toISOString();
    run(app.db, "insert into kv(key,value) values('dream_at',?)", since);
    for (let i = 0; i < (scenario === "足够新记忆" ? app.config.dream.gate.minMemories : 1); i++) memory(app);
    const role = vi.spyOn(runner, "runRole").mockResolvedValue(fake);
    await fire(app);
    const queued = listRuns(app, { kind: "dream" });
    expect(queued).toHaveLength(1);
    expectScheduled(app, queued[0], "dream");
    await execute(app, queued[0]);
    expect(role).toHaveBeenCalledOnce();
    expect(dreamAt(app)).not.toBe(since);
  });
});
