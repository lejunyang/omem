import { afterEach, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { run } from "../../../src/core/db.ts";
import { addRunEvent } from "../../../src/kernel/agent/runs/events.ts";
import { metricPoints } from "../../../src/context/metrics/metrics.ts";
import { refreshTokenDays, snapshotOmemUsage } from "../../../src/context/metrics/omem-usage.ts";
import { testApp } from "../../helpers.ts";

const apps: ReturnType<typeof testApp>[] = [];
afterEach(() => { for (const a of apps.splice(0)) { a.db.close(); rmSync(a.home, { recursive: true, force: true }); } });

it("每天的快照存下 token 的总量和主要维度，新加的指标补上已经存过的日子", () => {
  const a = testApp(); apps.push(a);
  const day = (n: number) => new Date(Date.now() - n * 86400_000).toISOString();
  const add = (id: string, at: string, ai: object | null, via: string, usage?: [number, number, number?]) => {
    run(a.db, "insert into runs(id,kind,created_at,started_at,finished_at,status,ai,trigger) values(?,?,?,?,?,'done',?,?)", id, "ask", at, at, at, ai && JSON.stringify(ai), JSON.stringify({ via }));
    if (usage) addRunEvent(a, id, "usage", { input: usage[0], output: usage[1], ...(usage[2] === undefined ? {} : { cached: usage[2] }) });
  };
  add("s1", day(1), { profile: "codex-cli", model: "model-a" }, "chat", [100, 10, 40]);
  add("s2", day(1), { profile: "codex-cli", model: "model-a" }, "schedule", [50, 5]);
  add("s3", day(1), { profile: "doubao", model: "model-c" }, "rule");
  add("s4", day(3), { profile: "claude-cli", model: "model-b" }, "chat", [7, 3]);
  // An earlier snapshot already took the days up to two days ago, before the token metrics existed.
  run(a.db, "insert into kv(key,value) values('omem_usage_snapshot_day',?)", new Date(Date.now() - 2 * 86400_000).toLocaleDateString("en-CA", { timeZone: a.config.timezone || "Asia/Shanghai" }));
  expect(snapshotOmemUsage(a, { maxDays: 5 }).length).toBe(1);
  const sum = (id: string, where: (d: Record<string, string>) => boolean) => metricPoints(a, id).filter(p => where(p.dims)).reduce((n, p) => n + p.value, 0);
  expect(sum("omem.tokens", d => d.part === "输入")).toBe(157);
  expect(sum("omem.tokens", d => d.part === "输出" && d.profile === "codex-cli" && d.model === "model-a")).toBe(15);
  expect(sum("omem.tokens_by_kind", d => d.trigger === "schedule")).toBe(55);
  expect(sum("omem.tokens_cached", () => true)).toBe(40);
  expect(sum("omem.token_runs", d => d.reported === "没报")).toBe(1);
  expect(sum("omem.token_runs", d => d.reported === "报了")).toBe(3);
  addRunEvent(a, "s3", "tokens", { input: 13, output: 2, source: "rollout" });
  refreshTokenDays(a, new Set([day(1)]));
  expect(sum("omem.token_runs", d => d.reported === "没报")).toBe(0);
  expect(sum("omem.token_runs", d => d.reported === "报了")).toBe(4);
  expect(sum("omem.tokens", d => d.part === "输入")).toBe(170);
  // s4's day was taken before: it is there because the token metrics are new.
  expect(metricPoints(a, "omem.tokens").some(p => p.dims.profile === "claude-cli" && p.value === 7)).toBe(true);
});
