import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { advanceAndWait, pgMode, testApp } from "../../helpers.ts";
import { all, exec } from "../../../src/core/db.ts";
import { addPoints, applyVerdicts, BAD_HOURS, ensureHealthMetrics, GOOD_HOURS, healthLines, healthReport, healthSeries, judgeHours, sourceLabel, startHealth } from "../../../src/kernel/base/diagnostics/health.ts";
import { resetLoopStats, startLoopMonitor, stopLoopMonitor, timed } from "../../../src/kernel/base/diagnostics/loop-monitor.ts";
import { diag } from "../../../src/kernel/peers/peer-exec.ts";
import { toolLatencyCached } from "../../../src/kernel/peers/tool-latency.ts";
import { SearchTimeout } from "../../../src/context/search/read-process.ts";
import { defineMetric } from "../../../src/context/metrics/metrics.ts";

let app: Awaited<ReturnType<typeof testApp>>;
beforeEach(async () => { app = await testApp(); });
afterEach(() => { stopLoopMonitor(); resetLoopStats(); vi.restoreAllMocks(); app.db.close(); });

const H = 3600_000;
/** 2026-12-02 12:00 UTC: the hour checks run just after it. */
const T0 = Date.parse("2026-12-02T12:00:30Z");

async function metrics() {
  for (const id of ["omem.health.loop", "omem.health.loop_source", "omem.health.search", "omem.health.memory", "omem.health.runs"])
    await defineMetric(app, { id, name: id, source: "omem", query: "测试", schedule: "none" }, { by: "omem" });
}
/** An hour's numbers as the collector would have added them. */
async function hour(at: number, loop: { stalls: number; stallMs?: number; p99?: number; source?: string }, search = { n: 40, slow: 2 }) {
  await addPoints(app, at, [
    { metric: "omem.health.loop", dims: { m: "stalls" }, value: loop.stalls },
    { metric: "omem.health.loop", dims: { m: "stall_ms" }, value: loop.stallMs ?? loop.stalls * 700 },
    ...(loop.p99 ? [{ metric: "omem.health.loop", dims: { m: "p99_ms" }, value: loop.p99 }] : []),
    ...(loop.source ? [{ metric: "omem.health.loop_source", dims: { source: loop.source, m: "n" }, value: loop.stalls }, { metric: "omem.health.loop_source", dims: { source: loop.source, m: "ms" }, value: loop.stalls * 700 }] : []),
    { metric: "omem.health.search", dims: { m: "n" }, value: search.n },
    { metric: "omem.health.search", dims: { m: "slow" }, value: search.slow },
  ]);
}
/** A week of quiet hours (5 stalls each) before `until`. */
async function quietWeek(until: number) {
  for (let t = until - 8 * 24 * H; t < until; t += H) await hour(t, { stalls: 5 });
}

it("adds a window to its hour and its day: counts add up, maxima keep the larger", async () => {
  await metrics();
  const at = Date.parse("2026-12-02T03:10:00Z");
  await addPoints(app, at, [{ metric: "omem.health.loop", dims: { m: "stalls" }, value: 3 }, { metric: "omem.health.loop", dims: { m: "max_ms" }, value: 900 }]);
  await addPoints(app, at + 20 * 60_000, [{ metric: "omem.health.loop", dims: { m: "stalls" }, value: 4 }, { metric: "omem.health.loop", dims: { m: "max_ms" }, value: 600 }]);
  const rows = await all<{ at: string; dims: string; value: number }>(app.db, "select at, dims, value from metric_points where metric_id = 'omem.health.loop' order by at, dims");
  expect(rows).toEqual([
    { at: "2026-12-02", dims: '{"m":"max_ms"}', value: 900 },
    { at: "2026-12-02", dims: '{"m":"stalls"}', value: 7 },
    { at: "2026-12-02T03:00:00.000Z", dims: '{"m":"max_ms"}', value: 900 },
    { at: "2026-12-02T03:00:00.000Z", dims: '{"m":"stalls"}', value: 7 },
  ]);
  const series = await healthSeries(app, { hours: 3, now: Date.parse("2026-12-02T04:30:00Z") });
  expect(series.map((b) => [b.at, b.stalls, b.maxMs])).toEqual([["2026-12-02T02:00:00.000Z", 0, 0], ["2026-12-02T03:00:00.000Z", 7, 900], ["2026-12-02T04:00:00.000Z", 0, 0]]);
});

it("keeps hourly points for three months and daily ones for good", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const day = 86400_000;
  await ensureHealthMetrics(app);
  for (const ago of [100, 80]) await addPoints(app, T0 - ago * day, [{ metric: "omem.health.memory", dims: { process: "main", m: "rss_mb" }, value: ago }]);
  let t = T0 - 60_000;
  const stop = await startHealth(app, { now: () => t });
  try {
    t = T0 + 60_000;
    await advanceAndWait(60_000);
    const left = await all<{ at: string; value: number }>(app.db, "select at, value from metric_points where metric_id = 'omem.health.memory' and value in (80, 100) order by at");
    expect(left.filter((p) => p.at.length > 10).map((p) => p.value)).toEqual([80]);
    expect(left.filter((p) => p.at.length === 10).map((p) => p.value)).toEqual([100, 80]);
  } finally { stop(); vi.useRealTimers(); }
});

it("judges stalls against the same hours of the week before, and only after three bad hours in a row", async () => {
  await metrics();
  await quietWeek(T0 - 3 * H);
  await hour(T0 - 3 * H, { stalls: 80, source: "定时：编码进度卡片" });
  await hour(T0 - 2 * H, { stalls: 90, source: "定时：编码进度卡片" });
  expect((await judgeHours(app, T0 - H)).find((v) => v.kind === "loop")!.bad).toBe(false);
  await hour(T0 - H, { stalls: 70, source: "定时：编码进度卡片" });
  const v = (await judgeHours(app, T0)).find((x) => x.kind === "loop")!;
  expect(v.bad).toBe(true);
  expect(v.body).toContain("卡了 240 次");
  expect(v.body).toContain("一般每小时 5 次");
  expect(v.body).toContain("定时任务：编码进度卡片");
  expect(v.body).toContain("数据 → omem 自己 → 服务状态");
  expect((await judgeHours(app, T0)).find((x) => x.kind === "search")!.bad).toBe(false);
});

it("a busy but usual service is not reported; five frozen minutes an hour is, whatever the usual", async () => {
  await metrics();
  for (let t = T0 - 8 * 24 * H; t < T0; t += H) await hour(t, { stalls: 60, stallMs: 60 * 400 });
  expect((await judgeHours(app, T0)).find((v) => v.kind === "loop")!.bad).toBe(false);
  for (let i = 1; i <= BAD_HOURS; i++) await hour(T0 - i * H, { stalls: 0, stallMs: 6 * 60_000 });
  expect((await judgeHours(app, T0)).find((v) => v.kind === "loop")!.bad).toBe(true);
});

it("without a few days on record there is no usual to be worse than: only the absolute limits count", async () => {
  await metrics();
  for (let i = 1; i <= BAD_HOURS; i++) await hour(T0 - i * H, { stalls: 80 });
  expect((await judgeHours(app, T0)).find((v) => v.kind === "loop")!.bad).toBe(false);
  for (let i = 1; i <= BAD_HOURS; i++) await hour(T0 - i * H, { stalls: 0, stallMs: 6 * 60_000 });
  expect((await judgeHours(app, T0)).find((v) => v.kind === "loop")!.bad).toBe(true);
});

it("tells the owner once, updates the same notification while it lasts and says when it is over", async () => {
  const bad = { kind: "loop" as const, bad: true, title: "omem 服务最近经常卡住", body: "第一小时" };
  await applyVerdicts(app, [bad], GOOD_HOURS);
  await applyVerdicts(app, [bad], GOOD_HOURS);
  let ns = await all<{ id: string; title: string; body: string; context: string; user_id: string }>(app.db, "select id, title, body, context, user_id from notifications order by at");
  expect(ns).toHaveLength(1);
  expect(ns[0].user_id).toBe("owner");
  await applyVerdicts(app, [{ ...bad, body: "第二小时，更糟" }], GOOD_HOURS);
  ns = await all(app.db, "select id, title, body, context, user_id from notifications order by at");
  expect(ns).toHaveLength(2);
  expect(JSON.parse(ns[1].context).replaces).toBe(ns[0].id);
  expect(ns[1].body).toContain("第二小时，更糟");
  // One fine hour is not enough; two are.
  await applyVerdicts(app, [{ ...bad, bad: false }], GOOD_HOURS);
  expect(await all(app.db, "select id from notifications")).toHaveLength(2);
  await applyVerdicts(app, [{ ...bad, bad: false }], GOOD_HOURS);
  ns = await all(app.db, "select id, title, body, context, user_id from notifications order by at");
  expect(ns).toHaveLength(3);
  expect(ns[2].title).toBe("已恢复：服务最近经常卡住");
  expect(JSON.parse(ns[2].context)).toMatchObject({ replaces: ns[1].id, tone: "done" });
  expect((await healthReport(app)).status).toBe("ok");
  // Fine from then on: nothing more.
  await applyVerdicts(app, [{ ...bad, bad: false }], GOOD_HOURS);
  expect(await all(app.db, "select id from notifications")).toHaveLength(3);
});

it("keeps the numbers as the service runs: stalls under their source, in the hour they happened", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  try {
    vi.setSystemTime(Date.parse("2026-12-02T09:58:00Z"));
    const stop = await startHealth(app);
    startLoopMonitor({ thresholdMs: 150 });
    // A stall under a named timer, recorded by the loop monitor in real time.
    await new Promise((r) => setTimeout(r, 150));
    await timed("定时：示例", () => { const end = performance.now() + 350; while (performance.now() < end); });
    await new Promise((r) => setTimeout(r, 250));
    vi.setSystemTime(Date.parse("2026-12-02T10:01:00Z"));
    await advanceAndWait(60_000);
    const report = await healthReport(app, Date.parse("2026-12-02T10:05:00Z"));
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
  await exec(app.db, "drop table lark_cursors");
  const d = await diag(app);
  expect(d.lark).toMatchObject({ 没拿到: expect.stringContaining("lark_cursors") });
  expect(d.counts).toMatchObject({ runsQueued: 0 });
  expect(d.health).toMatchObject({ status: "ok" });
});

it("诊断超时后可以重试，失败的请求不进缓存", async () => {
  const result = { hours: 24, n: 0, p50Ms: 0, p90Ms: 0, maxMs: 0, slowest: [] };
  const read = vi.fn(async () => result).mockRejectedValueOnce(new SearchTimeout());
  await expect(toolLatencyCached(app, read)).rejects.toThrow(SearchTimeout);
  await expect(toolLatencyCached(app, read)).resolves.toEqual(result);
  expect(read).toHaveBeenCalledTimes(2);
});

it("omem service status says in a few lines whether it is fine", async () => {
  await metrics();
  expect((await healthLines(app, T0))[0]).toContain("还没有记录");
  await hour(T0 - H, { stalls: 12, stallMs: 9000, source: "定时：编码进度卡片" });
  expect(await healthLines(app, T0)).toEqual([
    "服务状态：正常",
    "  最近两小时：主线程卡了 12 次（合计 9.0 秒），检索 40 次、其中慢的 2 次；卡得最多的是「定时任务：编码进度卡片」",
    ...(pgMode ? [expect.stringMatching(/^PostgreSQL 全文排序：.+（.+）$/)] : []),
    "  走势和明细：网页 数据 → omem 自己 → 服务状态，或 omem diag",
  ]);
  await applyVerdicts(app, [{ kind: "loop", bad: true, title: "omem 服务最近经常卡住", body: "…" }], GOOD_HOURS);
  expect((await healthLines(app, T0))[0]).toBe("服务状态：有问题：omem 服务最近经常卡住");
});
