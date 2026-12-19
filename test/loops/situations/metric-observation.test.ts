import { rmSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { testApp } from "../../helpers.ts";
import { one, run } from "../../../src/core/db.ts";
import { createUser, createApiToken } from "../../../src/core/users.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { collectDue, defineMetric, getMetric } from "../../../src/context/metrics/metrics.ts";
import { registerProcessHooks } from "../../../src/kernel/modules/plugins/hooks/process-hooks.ts";
import { manifestSchema } from "../../../src/kernel/modules/plugins/manifest.ts";
import { saveContext } from "../../../src/loops/intake/listen.ts";
import { tickSituations } from "../../../src/loops/situations/awareness.ts";
import { requireInstance } from "../../../src/loops/situations/instances.ts";
import { confirmObservation, observationReceipt, observeRound, stopObservation } from "../../../src/loops/situations/metric-observation.ts";
import type { MetricWindowResult } from "../../../packages/plugin-sdk/server.ts";

const minute = 60_000, at = Date.parse("2026-10-10T02:00:00Z"), iso = (t: number) => new Date(t).toISOString();
const dispose: (() => unknown)[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const f of dispose.splice(0).reverse()) f(); });
function fixture(reply: (r: { from: string; to: string }) => Promise<MetricWindowResult>) {
  let time = at + 15_000;
  vi.spyOn(Date, "now").mockImplementation(() => time);
  const app = testApp(); dispose.push(() => { app.db.close(); rmSync(app.home, { recursive: true, force: true }); });
  const c = saveContext(app, { kind: "situation", userId: "owner", name: "任意工作过程", status: "active", spaceId: "personal" });
  function round(id: string, group: string, start = at) {
    run(app.db, "insert into situation_instances(id,context_id,user_id,item_id,conversation_id,space_id,title,status,started_at,window_until,current,chat_id) values(?,?,'owner',?,?,'personal','任意过程','active',?,?,'',?)",
      id, c.id, "i" + id, "t" + id, iso(start), iso(at + 60 * minute), group);
    return requireInstance(app, "owner", id);
  }
  const collect = vi.fn(reply);
  const manifest = manifestSchema.parse({ id: "obsfixture", name: "合成来源", permissions: { metricProvider: true } });
  registerProcessHooks(manifest, dispose).metricProvider({ id: "signals", label: "合成指标", querySchema: z.strictObject({}),
    fixedWindow: { readOnly: true, sourceVersion: "v1" }, collect: async (_, r) => collect(r) });
  const m = defineMetric(app, { name: "合成指标", providerId: "obsfixture:signals", providerQuery: {}, schedule: "none" });
  const input = { metricId: m.id, policy: { dims: {}, threshold: 3, when: "at-least" as const, minSamples: 5, minutes: 1 as const } };
  return { app, m, input, collect, round, time: (minutes: number) => { time = at + minutes * minute; } };
}
function complete(r: { from: string; to: string }, value: number, sampleCount?: number): MetricWindowResult {
  return { status: "complete", coveredFrom: r.from, coveredThrough: r.to, dataAt: r.from, revision: 1, samples: [{ value, sampleCount }] };
}
it("真实 HTTP 确认 + 定时检查：只从可信开始后的整窗判断，样本不足未知，同一异常阶段一次，恢复后可再标记", async () => {
  const { app, m, input, collect, round, time } = fixture(async r => {
    const n = (Date.parse(r.from) - at) / minute;
    return complete(r, n === 5 ? 0 : 3, n === 1 ? undefined : n === 2 ? 4 : 5);
  });
  const i = round("round-a", "group-a");
  const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline-test"));
  try {
    const url = "/api/situation-instances/" + i.id, action = url + "/metric-observation";
    const auth = (user: string) => ({ authorization: "Bearer " + createApiToken(app, user, "合成") });
    const owner = auth("owner");
    createUser(app, { id: "other", name: "另一成员" });
    expect((await server.inject({ url: action, method: "POST", headers: auth("other"), payload: input })).statusCode).toBe(403);
    expect((await server.inject({ url: action, method: "POST", headers: owner, payload: { ...input, chatId: "spoof" } })).statusCode).toBe(400);
    await Promise.all([collectDue(app), tickSituations(app)]);
    expect(collect).not.toHaveBeenCalled();
    expect((await server.inject({ url: action, method: "POST", headers: owner, payload: input })).statusCode).toBe(200);
    time(1); await tickSituations(app);
    expect(collect).not.toHaveBeenCalled(); // the window before confirmation cannot be queried
    for (const [n, expected] of [[2, ["unknown",0]], [3, ["unknown",0]], [4, ["breached",1]],
      [5, ["breached",1]], [6, ["normal",1]], [7, ["breached",2]]] as const) {
      time(n); await tickSituations(app); // actual host seam
      const response = await server.inject({ url, headers: owner });
      expect(response.headers["cache-control"]).toContain("no-store");
      const receipt = response.json().observation;
      expect([receipt.result,receipt.marks]).toEqual(expected);
      expect(receipt).not.toHaveProperty("samples");
      if (n === 4) {
        for (const threshold of [3, 2]) expect((await server.inject({ url: action, method: "POST", headers: owner,
          payload: { ...input, policy: { ...input.policy, threshold } } })).statusCode).toBe(200);
      }
    }
    expect(collect.mock.calls[0][0].from).toBe(iso(at + minute));
    expect(getMetric(app, m.id)?.lastAt).toBeNull();
    expect(one(app.db, "select 1 from runs limit 1")).toBeUndefined();
    expect(one(app.db, "select 1 from notifications limit 1")).toBeUndefined();
    expect(network).not.toHaveBeenCalled();
  } finally { await server.close(); }
});
it("缺测/部分不算零；权限、口径、群或轮次变化阻止停留中的采样结果复活；过期不采集", async () => {
  let answer: MetricWindowResult["status"] = "missing", resume!: () => void, block = false;
  const { app, m, input, collect, round, time } = fixture(async r => {
    if (block) await new Promise<void>(resolve => { resume = resolve; });
    return answer === "complete" ? complete(r, 9, 8) : { status: answer, revision: 1 };
  });
  const a = round("a", "first");
  expect(() => confirmObservation(app, "other", a.id, input)).toThrow();
  confirmObservation(app, "owner", a.id, input);
  for (const [n, status] of [[2,"missing"],[3,"partial"]] as const) {
    answer = status; time(n); await observeRound(app, a);
    expect(observationReceipt(app, a)).toMatchObject({ result: "unknown", reason: status, marks: 0 });
  }
  time(4); block = true; answer = "complete";
  const pending = observeRound(app, a); await vi.waitFor(() => expect(resume).toBeTypeOf("function"));
  const b = round("b", "second", at + 4 * minute);
  expect(() => confirmObservation(app, "owner", a.id, input)).toThrow();
  confirmObservation(app, "owner", b.id, input);
  resume(); await pending; block = false;
  expect(observationReceipt(app, a)).toBeNull();
  expect(observationReceipt(app, b)).toMatchObject({ marks: 0, reason: "waiting" });
  stopObservation(app, "owner", a.id); // late stop cannot cancel b
  time(5); await observeRound(app, b);
  expect(observationReceipt(app, b)).toMatchObject({ marks: 1 });
  run(app.db, "update situation_instances set chat_id=? where id=?", "changed", b.id);
  await observeRound(app, b); expect(observationReceipt(app,b)).toBeNull();
  expect(() => confirmObservation(app, "owner", b.id, input)).toThrow();
  const newer = round("new", "third", at + 5 * minute);
  confirmObservation(app, "owner", newer.id, input);
  defineMetric(app, { id: m.id, name: m.name, status: "paused" });
  expect(observationReceipt(app, newer)).toBeNull();
  time(61); await observeRound(app, newer); expect(collect).toHaveBeenCalledTimes(4);
  expect(one(app.db, "select 1 from notifications limit 1")).toBeUndefined();
});

it("计划、未来/过期轮次和普通定时指标都不是开始信号；停看不必结束轮次", async () => {
  const { app, m, input, collect, round, time } = fixture(async r => complete(r, 5, 10));
  const i = round("future", "target", at + minute);
  expect(() => confirmObservation(app, "owner", i.id, input)).toThrow();
  time(2);
  defineMetric(app, { id: m.id, name: m.name, schedule: "hourly" });
  expect(() => confirmObservation(app, "owner", i.id, input)).toThrow();
  defineMetric(app, { id: m.id, name: m.name, schedule: "none" });
  confirmObservation(app, "owner", i.id, input);
  stopObservation(app, "owner", i.id); time(3); await observeRound(app,i);
  expect(observationReceipt(app,i)).toBeNull();
  expect(requireInstance(app,"owner", i.id).status).toBe("active");
  confirmObservation(app, "owner", i.id, input);
  time(61); await observeRound(app, i);
  expect(() => confirmObservation(app, "owner", i.id, input)).toThrow();
  expect(collect).not.toHaveBeenCalled();
});
