import { afterEach, expect, it, vi } from "vitest";
import * as db from "../../../src/core/db.ts";
import { rmSync } from "node:fs";
import { run } from "../../../src/core/db.ts";
import { addRunEvent } from "../../../src/kernel/agent/runs/events.ts";
import { metricPoints } from "../../../src/context/metrics/metrics.ts";
import { refreshTokenDays, snapshotOmemUsage } from "../../../src/context/metrics/omem-usage.ts";
import { testApp } from "../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const a of apps.splice(0)) { a.db.close(); rmSync(a.home, { recursive: true, force: true }); } });

it("每天的快照存下 token 的总量和主要维度，新加的指标补上已经存过的日子", async () => {
  const a = await testApp(); apps.push(a);
  const day = (n: number) => new Date(Date.now() - n * 86400_000).toISOString();
  const add = async (id: string, at: string, ai: object | null, via: string, usage?: [number, number, number?]) => {
    await run(a.db, "insert into runs(id,kind,created_at,started_at,finished_at,status,ai,trigger) values(?,?,?,?,?,'done',?,?)", id, "ask", at, at, at, ai && JSON.stringify(ai), JSON.stringify({ via }));
    if (usage) await addRunEvent(a, id, "usage", { input: usage[0], output: usage[1], ...(usage[2] === undefined ? {} : { cached: usage[2] }) });
  };
  await add("s1", day(1), { profile: "codex-cli", model: "model-a" }, "chat", [100, 10, 40]);
  await add("s2", day(1), { profile: "codex-cli", model: "model-a" }, "schedule", [50, 5]);
  await add("s3", day(1), { profile: "doubao", model: "model-c" }, "rule");
  await add("s4", day(3), { profile: "claude-cli", model: "model-b" }, "chat", [7, 3]);
  // An earlier snapshot already took the days up to two days ago, before the token metrics existed.
  await run(a.db, "insert into kv(key,value) values('omem_usage_snapshot_day',?)", new Date(Date.now() - 2 * 86400_000).toLocaleDateString("en-CA", { timeZone: a.config.timezone || "Asia/Shanghai" }));
  const queried = vi.spyOn(db, "all");
  try {
    expect(await snapshotOmemUsage(a, { maxDays: 5 })).toHaveLength(1);
    const counts = queried.mock.calls.filter(([, sql]) => sql.includes("progress_tokens"));
    // 新指标补历史和最近两天重算重叠，每种统计在同一天只查一次。
    const distinct = new Set(counts.map(([, sql, from, to]) => JSON.stringify([sql, from, to])));
    expect(distinct.size).toBeGreaterThan(0);
    expect(counts.length).toBe(distinct.size);
  } finally { queried.mockRestore(); }
  const sum = async (id: string, where: (d: Record<string, string>) => boolean) => (await metricPoints(a, id)).filter(p => where(p.dims)).reduce((n, p) => n + p.value, 0);
  expect(await sum("omem.tokens", d => d.part === "输入")).toBe(157);
  expect(await sum("omem.tokens", d => d.part === "输出" && d.profile === "codex-cli" && d.model === "model-a")).toBe(15);
  expect(await sum("omem.tokens_by_kind", d => d.trigger === "schedule")).toBe(55);
  expect(await sum("omem.tokens_cached", () => true)).toBe(40);
  expect(await sum("omem.token_runs", d => d.reported === "没报")).toBe(1);
  expect(await sum("omem.token_runs", d => d.reported === "报了")).toBe(3);
  await addRunEvent(a, "s3", "tokens", { input: 13, output: 2, source: "rollout" });
  await refreshTokenDays(a, new Set([day(1)]));
  expect(await sum("omem.token_runs", d => d.reported === "没报")).toBe(0);
  expect(await sum("omem.token_runs", d => d.reported === "报了")).toBe(4);
  expect(await sum("omem.tokens", d => d.part === "输入")).toBe(170);
  // s4's day was taken before: it is there because the token metrics are new.
  expect((await metricPoints(a, "omem.tokens")).some(p => p.dims.profile === "claude-cli" && p.value === 7)).toBe(true);
});

it.each([
  ["America/New_York", "2026-03-08", "2026-03-08T05:00:00.000Z", "2026-03-09T04:00:00.000Z"],
  ["America/New_York", "2026-11-01", "2026-11-01T04:00:00.000Z", "2026-11-02T05:00:00.000Z"],
  ["Asia/Kathmandu", "2026-01-01", "2025-12-31T18:15:00.000Z", "2026-01-01T18:15:00.000Z"],
])("%s 的 %s 按相邻两个本地零点截取，快照和补记的边界一致", async (zone, day, start, end) => {
  const app = await testApp(); apps.push(app);
  app.config.timezone = zone;
  const justBefore = (s: string) => new Date(Date.parse(s) - 1).toISOString();
  const rows = [justBefore(start), start, justBefore(end), end];
  for (const [i, at] of rows.entries()) {
    const id = "day-" + i;
    await run(app.db, "insert into runs(id,kind,created_at,status,ai) values(?,'ask',?,'done',?)", id, at, JSON.stringify({ model: "model-a" }));
    await addRunEvent(app, id, "usage", { input: 2 ** i, output: 1 });
  }
  const snapshot = () => snapshotOmemUsage(app, { now: new Date(end), maxDays: 2 });
  const totals = async () => (await metricPoints(app, "omem.tokens")).filter(p => p.dims.part === "输入").map(p => p.value);
  expect((await snapshot()).at(-1)).toBe(day);
  expect((await metricPoints(app, "omem.runs")).map(p => p.value)).toEqual([1, 2]);
  expect(await totals()).toEqual([1, 6]);
  await addRunEvent(app, "day-1", "usage", { input: 10, output: 2 });
  await refreshTokenDays(app, new Set([start]));
  expect(await totals()).toEqual([1, 14]);
  expect(await snapshot()).toEqual([]);
});

it("补记用量时，完整性检查计入没记 AI 的用量，原始运行不全时保留旧快照", async () => {
  const app = await testApp(); apps.push(app);
  app.config.timezone = "UTC";
  const at = "2026-11-05T10:00:00.000Z";
  await run(app.db, "insert into runs(id,kind,created_at,status,ai) values('usage-only','ask',?,'done',null),('late','ask',?,'done',?)", at, at, JSON.stringify({ profile: "codex-cli" }));
  await addRunEvent(app, "usage-only", "usage", { input: 4, output: 1 });
  await snapshotOmemUsage(app, { now: new Date("2026-11-06"), maxDays: 1 });
  const reported = async () => (await metricPoints(app, "omem.token_runs")).filter(p => p.dims.reported === "报了").reduce((n, p) => n + p.value, 0);
  expect(await reported()).toBe(1);
  await addRunEvent(app, "late", "usage", { input: 7, output: 2 });
  await refreshTokenDays(app, new Set([at]));
  expect(await reported()).toBe(2);
  const complete = await metricPoints(app, "omem.tokens");
  await run(app.db, "delete from runs where id='usage-only'");
  await refreshTokenDays(app, new Set([at]));
  expect(await metricPoints(app, "omem.tokens")).toEqual(complete);
  expect(await reported()).toBe(2);
});

it("新补上一条用量也不能抵消已清理的运行", async () => {
  const app = await testApp(); apps.push(app);
  app.config.timezone = "UTC";
  const at = "2026-11-05T10:00:00.000Z";
  await run(app.db, "insert into runs(id,kind,created_at,status,profile_id) values('original','ask',?,'done','codex-cli'),('late','ask',?,'done',null)", at, at);
  await addRunEvent(app, "original", "usage", { input: 100, output: 1 });
  await snapshotOmemUsage(app, { now: new Date("2026-11-06"), maxDays: 1 });
  const complete = await metricPoints(app, "omem.tokens");
  expect(complete.find(p => p.dims.part === "输入")?.value).toBe(100);
  await run(app.db, "delete from runs where id='original'");
  await addRunEvent(app, "late", "usage", { input: 7, output: 2 });
  await refreshTokenDays(app, new Set([at]));
  expect(await metricPoints(app, "omem.tokens")).toEqual(complete);
});
