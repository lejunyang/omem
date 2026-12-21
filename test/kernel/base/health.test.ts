import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import { all } from "../../../src/core/db.ts";
import { addPoints, applyVerdicts, BAD_HOURS, GOOD_HOURS, healthLines, healthReport, healthSeries, judgeHours, sourceLabel, startHealth } from "../../../src/kernel/base/diagnostics/health.ts";
import { resetLoopStats, startLoopMonitor, stopLoopMonitor, timed } from "../../../src/kernel/base/diagnostics/loop-monitor.ts";
import { diag, toolLatency } from "../../../src/kernel/peers/peer-exec.ts";
import { toolLatencyCached } from "../../../src/kernel/peers/tool-latency.ts";
import { addRunEvent, createRun } from "../../../src/kernel/agent/run/runs.ts";
import { readProcess, SearchTimeout } from "../../../src/context/search/read-process.ts";
import { defineMetric } from "../../../src/context/metrics/metrics.ts";

let app: ReturnType<typeof testApp>;
beforeEach(() => { app = testApp(); });
afterEach(() => { stopLoopMonitor(); resetLoopStats(); vi.restoreAllMocks(); app.db.close(); });

const H = 3600_000;
/** 2026-12-02 12:00 UTC: the hour checks run just after it. */
const T0 = Date.parse("2026-12-02T12:00:30Z");

function metrics() {
  for (const id of ["omem.health.loop", "omem.health.loop_source", "omem.health.search", "omem.health.memory", "omem.health.runs"])
    defineMetric(app, { id, name: id, source: "omem", query: "测试", schedule: "none" }, { by: "omem" });
}
/** An hour's numbers as the collector would have added them. */
function hour(at: number, loop: { stalls: number; stallMs?: number; p99?: number; source?: string }, search = { n: 40, slow: 2 }) {
  addPoints(app, at, [
    { metric: "omem.health.loop", dims: { m: "stalls" }, value: loop.stalls },
    { metric: "omem.health.loop", dims: { m: "stall_ms" }, value: loop.stallMs ?? loop.stalls * 700 },
    ...(loop.p99 ? [{ metric: "omem.health.loop", dims: { m: "p99_ms" }, value: loop.p99 }] : []),
    ...(loop.source ? [{ metric: "omem.health.loop_source", dims: { source: loop.source, m: "n" }, value: loop.stalls }, { metric: "omem.health.loop_source", dims: { source: loop.source, m: "ms" }, value: loop.stalls * 700 }] : []),
    { metric: "omem.health.search", dims: { m: "n" }, value: search.n },
    { metric: "omem.health.search", dims: { m: "slow" }, value: search.slow },
  ]);
}
/** A week of quiet hours (5 stalls each) before `until`. */
function quietWeek(until: number) {
  for (let t = until - 8 * 24 * H; t < until; t += H) hour(t, { stalls: 5 });
}

it("adds a window to its hour and its day: counts add up, maxima keep the larger", () => {
  metrics();
  const at = Date.parse("2026-12-02T03:10:00Z");
  addPoints(app, at, [{ metric: "omem.health.loop", dims: { m: "stalls" }, value: 3 }, { metric: "omem.health.loop", dims: { m: "max_ms" }, value: 900 }]);
  addPoints(app, at + 20 * 60_000, [{ metric: "omem.health.loop", dims: { m: "stalls" }, value: 4 }, { metric: "omem.health.loop", dims: { m: "max_ms" }, value: 600 }]);
  const rows = all<{ at: string; dims: string; value: number }>(app.db, "select at, dims, value from metric_points where metric_id = 'omem.health.loop' order by at, dims");
  expect(rows).toEqual([
    { at: "2026-12-02", dims: '{"m":"max_ms"}', value: 900 },
    { at: "2026-12-02", dims: '{"m":"stalls"}', value: 7 },
    { at: "2026-12-02T03:00:00.000Z", dims: '{"m":"max_ms"}', value: 900 },
    { at: "2026-12-02T03:00:00.000Z", dims: '{"m":"stalls"}', value: 7 },
  ]);
  const series = healthSeries(app, { hours: 3, now: Date.parse("2026-12-02T04:30:00Z") });
  expect(series.map((b) => [b.at, b.stalls, b.maxMs])).toEqual([["2026-12-02T02:00:00.000Z", 0, 0], ["2026-12-02T03:00:00.000Z", 7, 900], ["2026-12-02T04:00:00.000Z", 0, 0]]);
});

it("judges stalls against the same hours of the week before, and only after three bad hours in a row", () => {
  metrics();
  quietWeek(T0 - 3 * H);
  hour(T0 - 3 * H, { stalls: 80, source: "定时：编码进度卡片" });
  hour(T0 - 2 * H, { stalls: 90, source: "定时：编码进度卡片" });
  expect(judgeHours(app, T0 - H).find((v) => v.kind === "loop")!.bad).toBe(false);
  hour(T0 - H, { stalls: 70, source: "定时：编码进度卡片" });
  const v = judgeHours(app, T0).find((x) => x.kind === "loop")!;
  expect(v.bad).toBe(true);
  expect(v.body).toContain("卡了 240 次");
  expect(v.body).toContain("一般每小时 5 次");
  expect(v.body).toContain("定时任务：编码进度卡片");
  expect(v.body).toContain("数据 → omem 自己 → 服务状态");
  expect(judgeHours(app, T0).find((x) => x.kind === "search")!.bad).toBe(false);
});

it("a busy but usual service is not reported; five frozen minutes an hour is, whatever the usual", () => {
  metrics();
  for (let t = T0 - 8 * 24 * H; t < T0; t += H) hour(t, { stalls: 60, stallMs: 60 * 400 });
  expect(judgeHours(app, T0).find((v) => v.kind === "loop")!.bad).toBe(false);
  for (let i = 1; i <= BAD_HOURS; i++) hour(T0 - i * H, { stalls: 0, stallMs: 6 * 60_000 });
  expect(judgeHours(app, T0).find((v) => v.kind === "loop")!.bad).toBe(true);
});

it("without a few days on record there is no usual to be worse than: only the absolute limits count", () => {
  metrics();
  for (let i = 1; i <= BAD_HOURS; i++) hour(T0 - i * H, { stalls: 80 });
  expect(judgeHours(app, T0).find((v) => v.kind === "loop")!.bad).toBe(false);
  for (let i = 1; i <= BAD_HOURS; i++) hour(T0 - i * H, { stalls: 0, stallMs: 6 * 60_000 });
  expect(judgeHours(app, T0).find((v) => v.kind === "loop")!.bad).toBe(true);
});

it("tells the owner once, updates the same notification while it lasts and says when it is over", () => {
  const bad = { kind: "loop" as const, bad: true, title: "omem 服务最近经常卡住", body: "第一小时" };
  applyVerdicts(app, [bad], GOOD_HOURS);
  applyVerdicts(app, [bad], GOOD_HOURS);
  let ns = all<{ id: string; title: string; body: string; context: string; user_id: string }>(app.db, "select id, title, body, context, user_id from notifications order by at");
  expect(ns).toHaveLength(1);
  expect(ns[0].user_id).toBe("owner");
  applyVerdicts(app, [{ ...bad, body: "第二小时，更糟" }], GOOD_HOURS);
  ns = all(app.db, "select id, title, body, context, user_id from notifications order by at");
  expect(ns).toHaveLength(2);
  expect(JSON.parse(ns[1].context).replaces).toBe(ns[0].id);
  expect(ns[1].body).toContain("第二小时，更糟");
  // One fine hour is not enough; two are.
  applyVerdicts(app, [{ ...bad, bad: false }], GOOD_HOURS);
  expect(all(app.db, "select id from notifications")).toHaveLength(2);
  applyVerdicts(app, [{ ...bad, bad: false }], GOOD_HOURS);
  ns = all(app.db, "select id, title, body, context, user_id from notifications order by at");
  expect(ns).toHaveLength(3);
  expect(ns[2].title).toBe("已恢复：服务最近经常卡住");
  expect(JSON.parse(ns[2].context)).toMatchObject({ replaces: ns[1].id, tone: "done" });
  expect(healthReport(app).status).toBe("ok");
  // Fine from then on: nothing more.
  applyVerdicts(app, [{ ...bad, bad: false }], GOOD_HOURS);
  expect(all(app.db, "select id from notifications")).toHaveLength(3);
});

it("keeps the numbers as the service runs: stalls under their source, in the hour they happened", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  try {
    vi.setSystemTime(Date.parse("2026-12-02T09:58:00Z"));
    const stop = startHealth(app);
    startLoopMonitor({ thresholdMs: 150 });
    // A stall under a named timer, recorded by the loop monitor in real time.
    await new Promise((r) => setTimeout(r, 150));
    timed("定时：示例", () => { const end = performance.now() + 350; while (performance.now() < end); });
    await new Promise((r) => setTimeout(r, 250));
    vi.setSystemTime(Date.parse("2026-12-02T10:01:00Z"));
    await vi.advanceTimersByTimeAsync(60_000);
    const report = healthReport(app, Date.parse("2026-12-02T10:05:00Z"));
    const nine = report.hours.find((h) => h.at === "2026-12-02T09:00:00.000Z")!;
    expect(nine.stalls).toBe(1);
    expect(report.sources[0]).toMatchObject({ name: "定时：示例", label: "定时任务：示例", n: 1 });
    expect(nine.mainRssMb).toBeGreaterThan(0);
    stop();
  } finally { vi.useRealTimers(); }
});

it("says sources in words", () => {
  expect(sourceLabel("没有计时的同步步骤（期间开始：POST /mcp）")).toBe("外部 Agent 调 omem 的工具（期间没有计时的步骤）");
  expect(sourceLabel("sql select * from runs")).toBe("数据库查询：select * from runs");
  expect(sourceLabel("git rev-list")).toBe("Git 命令：git rev-list");
  expect(sourceLabel("没有计时的同步步骤")).toBe("说不出名字的同步步骤");
});

it("diag answers with what it has when a part fails", async () => {
  app.db.exec("drop table lark_cursors");
  const d = await diag(app);
  expect(d.lark).toMatchObject({ 没拿到: expect.stringContaining("lark_cursors") });
  expect(d.counts).toMatchObject({ runsQueued: 0 });
  expect(d.health).toMatchObject({ status: "ok" });
});

it("并发诊断在独立进程计数和汇总工具事件，只读取一次耗时，后续只复用汇总", async () => {
  const run = createRun(app, { userId: "owner", kind: "ingest", title: "示例" });
  for (let i = 0; i < 8; i++) {
    addRunEvent(app, run.id, "tool", { title: "mcp__omem__search", ms: 20 });
    addRunEvent(app, run.id, "tool-call", { name: "search", phase: "end", ms: 30 + i, ok: true });
  }
  const expected = toolLatency(app);
  const reader = readProcess(app, "diagnostics");
  const request = vi.spyOn(reader, "request");
  const reports = await Promise.all([diag(app), diag(app)]);
  for (const report of reports) {
    expect(report.toolLatency).toEqual(expected);
    expect(report.counts).toEqual({ sources: 0, chatMessages: 0, memories: 0, memoriesPendingReview: 0, items: 0, runsQueued: 1, runsRunning: 0 });
  }
  expect(reader.pids).toHaveLength(1);
  expect(readProcess(app, "sql").pids).toEqual([]);
  addRunEvent(app, run.id, "tool-call", { name: "search", phase: "end", ms: 55, ok: true });
  expect((await diag(app)).toolLatency).toEqual({ ...expected, cachedAt: expect.any(String) });
  expect(request.mock.calls.filter(([job]) => job.op === "tool-latency")).toEqual([[{ op: "tool-latency" }, 5000]]);
  expect(request.mock.calls.filter(([job]) => job.op === "sql" && job.stage === "diagnostic-counts")).toHaveLength(3);
});

it("诊断超时后可以重试，失败的请求不进缓存", async () => {
  const result = toolLatency(app);
  const read = vi.fn(async () => result).mockRejectedValueOnce(new SearchTimeout());
  await expect(toolLatencyCached(app, read)).rejects.toThrow(SearchTimeout);
  await expect(toolLatencyCached(app, read)).resolves.toEqual(result);
  expect(read).toHaveBeenCalledTimes(2);
});

it("omem service status says in a few lines whether it is fine", () => {
  metrics();
  expect(healthLines(app, T0)[0]).toContain("还没有记录");
  hour(T0 - H, { stalls: 12, stallMs: 9000, source: "定时：编码进度卡片" });
  expect(healthLines(app, T0)).toEqual([
    "服务状态：正常",
    "  最近两小时：主线程卡了 12 次（合计 9.0 秒），检索 40 次、其中慢的 2 次；卡得最多的是「定时任务：编码进度卡片」",
    "  走势和明细：网页 数据 → omem 自己 → 服务状态，或 omem diag",
  ]);
  applyVerdicts(app, [{ kind: "loop", bad: true, title: "omem 服务最近经常卡住", body: "…" }], GOOD_HOURS);
  expect(healthLines(app, T0)[0]).toBe("服务状态：有问题：omem 服务最近经常卡住");
});
