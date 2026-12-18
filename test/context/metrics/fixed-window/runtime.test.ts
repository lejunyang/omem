import { rmSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import type { CallContext, MetricWindowResult } from "../../../../packages/plugin-sdk/server.ts";
import "../../../../src/main.ts"; // registers the real heartbeat schedule without starting a service
import { App } from "../../../../src/core/app.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { one } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../../src/core/users.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { collectDue, defineMetric, getMetric, metricPoints, readMetric, recordPoints } from "../../../../src/context/metrics/metrics.ts";
import { itemFocus } from "../../../../src/kernel/agent/session/turn-context.ts";
import { focusBlock } from "../../../../src/kernel/agent/session/turn-focus.ts";
import { __testHandlers, listRuns } from "../../../../src/kernel/agent/run/runs.ts";
import { ensureDefaultSchedules, triggerSchedule } from "../../../../src/kernel/runs/scheduler.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { metricProviders, registerProcessHooks } from "../../../../src/kernel/modules/plugins/hooks/process-hooks.ts";
import { manifestSchema } from "../../../../src/kernel/modules/plugins/manifest.ts";
import { testApp } from "../../../helpers.ts";

const providerId = "fixedfixture:requests";
const hour = 3600000, minute = 60000;
const at = Date.parse("2026-11-01T01:00:00Z");
const iso = (at: number) => new Date(at).toISOString();
const range = (from: number, to: number) => ({ from: iso(from), to: iso(to) });
type Request = { metrics: readonly { id: string; query: unknown }[]; from: string; to: string };
const done = (r: Request, revision = 1, value = 0): MetricWindowResult => ({
  status: "complete", revision, coveredFrom: r.from, coveredThrough: r.to, dataAt: r.from, samples: [{ value }],
});
const apps = new Set<App>();
const hooks: (() => void)[] = [];
function setup() { const app = testApp(); apps.add(app); return app; }
function register(collect: (ctx: CallContext, r: Request) => Promise<MetricWindowResult>, sourceVersion = "v1") {
  const manifest = manifestSchema.parse({ id: "fixedfixture", name: "采样夹具", permissions: { metricProvider: true } });
  const undo: (() => void)[] = [];
  registerProcessHooks(manifest, undo).metricProvider({
    id: "requests", label: "固定请求计数", querySchema: z.object({ env: z.enum(["sample", "another"]) }).strict(),
    fixedWindow: { readOnly: true, sourceVersion }, collect,
  });
  const close = () => { for (const f of undo.splice(0)) f(); };
  hooks.push(close);
  return close;
}
function metric(app: App) {
  return defineMetric(app, { name: "虚构工作指标", providerId, providerQuery: { env: "sample" }, unit: "次", schedule: "hourly" });
}
const state = (app: App, id: string) => readMetric(app, id, { viewerUserId: "owner" }).fixedCollection;
afterEach(() => {
  for (const close of hooks.splice(0)) close();
  for (const app of apps) if (app.db.isOpen) app.db.close();
  for (const home of new Set([...apps].map(app => app.home))) rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  apps.clear();
  syncModules({});
});

it("真实指标定时：UTC 有界窗、缺测和半窗保留未知，晚到才补并覆盖，不生产指标点、通知或 Agent", async () => {
  const app = setup();
  const kinds: MetricWindowResult[] = [{ status: "missing", revision: 1 }, { status: "partial", revision: 2 }];
  const collect = vi.fn(async (_ctx: CallContext, r: Request) => kinds.shift() ?? done(r, 3));
  register(collect);
  const m = metric(app);
  await collectDue(app, at + minute);
  expect(collect.mock.calls[0][0]).toMatchObject({ userId: "owner", spaceId: "personal" });
  expect(collect.mock.calls[0][1]).toEqual({ ...range(at - hour, at), metrics: [{ id: m.id, query: { env: "sample" } }] });
  expect(state(app, m.id)).toMatchObject({ status: "missing", coveredThrough: null, dataAt: null, latestComplete: null, lastSuccessAt: null });
  await collectDue(app, at + 2 * minute);
  expect(collect).toHaveBeenCalledTimes(1);
  await collectDue(app, at + 11 * minute);
  expect(state(app, m.id)).toMatchObject({ status: "partial", coveredThrough: null });

  // Next hour is already sealed, but the older hole is never skipped.
  await collectDue(app, at + hour + minute);
  expect(collect.mock.calls.map(c => [c[1].from, c[1].to])).toEqual(Array(3).fill([iso(at - hour), iso(at)]));
  expect(state(app, m.id)).toMatchObject({ status: "complete", coveredFrom: iso(at - hour), coveredThrough: iso(at), dataAt: iso(at - hour),
    lastAttemptAt: iso(at + hour + minute), lastSuccessAt: iso(at + hour + minute),
    latestComplete: { samples: [{ value: 0, dims: {} }], revision: 3 },
  });
  expect(readMetric(app, m.id)).not.toHaveProperty("fixedCollection");
  expect(metricPoints(app, m.id)).toEqual([]);
  expect(getMetric(app, m.id)!.lastAt).toBeNull();
  expect(one(app.db, "select 1 from notifications limit 1")).toBeUndefined();
  expect(one(app.db, "select 1 from runs limit 1")).toBeUndefined();
});

it("上个封窗只回读一次，高版本修订可补，乱序旧修订不倒灌；同一指标窗跨重启与并发仍幂等", async () => {
  let app = setup();
  const values = [2, 3, 4, 1, 5];
  const collect = vi.fn(async (_ctx: CallContext, r: Request) => {
    const revision = values.shift()!;
    return done(r, revision, revision);
  });
  register(collect);
  const m = metric(app);
  const home = app.home;
  const otherHandle = App.open(home);
  apps.add(otherHandle);
  await Promise.all([collectDue(app, at), collectDue(otherHandle, at)]);
  expect(collect).toHaveBeenCalledTimes(1);
  otherHandle.db.close();
  app.db.close();
  app = App.open(home);
  apps.add(app);
  await collectDue(app, at + 15 * minute);
  expect(collect).toHaveBeenCalledTimes(1);
  expect(state(app, m.id)).toMatchObject({ status: "complete", coveredThrough: iso(at), latestComplete: { revision: 2 } });

  await collectDue(app, at + hour);
  expect(collect.mock.calls.slice(1).map(c => [c[1].from, c[1].to])).toEqual([[iso(at - hour), iso(at)], [iso(at), iso(at + hour)]]);
  expect(state(app, m.id)).toMatchObject({ status: "complete", coveredFrom: iso(at - hour), coveredThrough: iso(at + hour), latestComplete: { revision: 4 } });
  const read = () => JSON.parse(one<{ value: string }>(app.db, "select value from kv where key=?", "metric-fixed-window:v1:" + m.id)!.value);
  expect(read().snapshots[0]).toMatchObject({ revision: 3, samples: [{ value: 3 }] });
  await collectDue(app, at + 2 * hour);
  expect(read().snapshots[0]).toMatchObject({ revision: 4, samples: [{ value: 4 }] });
  expect(read().snapshots[1]).toMatchObject({ revision: 5, samples: [{ value: 5 }] });
});

it("坏覆盖、缺少实际点以及低版本重放均不前移；失败诊断不保留上游提示或凭据", async () => {
  const app = setup();
  const collect = vi.fn(async (_ctx: CallContext, r: Request): Promise<MetricWindowResult> => {
    switch (collect.mock.calls.length) {
      case 1: return { status: "complete", revision: 1, coveredFrom: iso(Date.parse(r.from) + minute), coveredThrough: r.to, dataAt: r.from, samples: [{ value: 100 }] };
      case 2: return { status: "complete", revision: 2, coveredFrom: r.from, coveredThrough: r.to, dataAt: r.from, samples: [] };
      case 3: return { status: "partial", revision: 3 };
      case 4: return done(r, 2, 0);
      default: throw new Error("opaque-upstream-secret-fixture");
    }
  });
  register(collect);
  const m = metric(app);
  for (const [index, reason] of ["invalid", "invalid", "partial", "stale", "failed"].entries()) {
    await collectDue(app, at + index * 10 * minute);
    const got = state(app, m.id);
    expect(got).toMatchObject({ status: reason, coveredThrough: null, lastSuccessAt: null, dataAt: null });
    expect(JSON.stringify(got)).not.toContain("opaque-upstream-secret-fixture");
  }
  expect(metricPoints(app, m.id)).toEqual([]);
  expect(one(app.db, "select 1 from notifications limit 1")).toBeUndefined();
});

it("口径版本变更须重绑定；卸载、撤回、关闭和任务中途暂停不回落旧入口", async () => {
  const app = setup();
  let unblock!: () => void;
  const pending = new Promise<void>(resolve => { unblock = resolve; });
  const first = vi.fn(async (_ctx: CallContext, r: Request) => { await pending; return done(r, 1, 1); });
  const undo = register(first);
  const m = metric(app);
  const inFlight = collectDue(app, at);
  await vi.waitFor(() => expect(first).toHaveBeenCalledTimes(1));
  defineMetric(app, { id: m.id, name: m.name, status: "paused" });
  unblock();
  await inFlight;
  expect(state(app, m.id)).toMatchObject({ status: "paused", coveredThrough: null, lastSuccessAt: null });
  undo();

  defineMetric(app, { id: m.id, name: m.name, status: "active" });
  await collectDue(app, at + hour);
  expect(state(app, m.id)).toMatchObject({ status: "blocked", reason: expect.any(String) });
  const second = vi.fn(async (_ctx: CallContext, r: Request) => done(r, 2));
  register(second, "v2");
  await collectDue(app, at + hour);
  expect(second).not.toHaveBeenCalled();
  expect(state(app, m.id)).toMatchObject({ status: "blocked", reason: expect.any(String) });
  defineMetric(app, { id: m.id, name: m.name, providerId, providerQuery: { env: "another" } });
  await collectDue(app, at + hour);
  expect(second.mock.calls[0][1]).toMatchObject(range(at, at + hour));
  syncModules({ context: { disabled: ["metrics"] } });
  await collectDue(app, at + 2 * hour);
  expect(second).toHaveBeenCalledTimes(1);
  expect(one(app.db, "select 1 from notifications limit 1")).toBeUndefined();
});

it("使用现成连接时只读；窗口提交前再次校验连接，不写已撤回账户的值", async () => {
  const app = setup();
  let authorized = true;
  const fetch = vi.fn(async (path: string) => path === "/redirect" ? Response.redirect("https://example.test/never", 302) : Response.json({ value: 19 }));
  const collect = vi.fn(async (ctx: CallContext, r: Request) => {
    expect(ctx).not.toHaveProperty("idempotencyKey");
    const c = await ctx.connection("fixture");
    expect(c).toBeTruthy();
    expect(c).not.toHaveProperty("shared");
    await expect(c!.fetch("/never", { method: "POST" })).rejects.toThrow("GET / HEAD");
    await expect(c!.fetch("/never", { headers: { "x-http-method-override": "POST" } })).rejects.toThrow("GET / HEAD");
    await expect(c!.fetch("/redirect", { redirect: "follow" })).rejects.toThrow("不跟随连接重定向");
    await c!.fetch("/read");
    authorized = false;
    return done(r, 1, 19);
  });
  register(collect);
  const entry = metricProviders.get(providerId)!;
  metricProviders.set(providerId, {
    ...entry, context: (_app, userId, spaceId, signal) => ({
      userId, spaceId, signal, idempotencyKey: "not-a-read-capability",
      async connection() { return authorized ? { account: "fake-account", scopes: ["read"], base: null, fetch,
        shared: { owner: "owner", ownerName: "演示", for: "owner", forName: "演示" } } : null; },
    }),
  });
  const m = metric(app);
  await collectDue(app, at);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenNthCalledWith(1, "/redirect", expect.objectContaining({ redirect: "manual", method: "GET" }));
  expect(fetch).toHaveBeenNthCalledWith(2, "/read", expect.objectContaining({ redirect: "manual", method: "GET" }));
  expect(state(app, m.id)).toMatchObject({ status: "blocked", coveredThrough: null, latestComplete: null });
});

it("现有定时入口调用固定只读能力，不需要分配模型或新作业", async () => {
  const app = setup();
  const collect = vi.fn(async (_ctx: CallContext, req: Request) => done(req));
  register(collect);
  const m = metric(app);
  ensureDefaultSchedules(app);
  expect(triggerSchedule(app, "heartbeat")).toBe(true);
  const [job] = listRuns(app, { kind: "heartbeat" });
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fixture-no-network"));
  try {
    await __testHandlers.get("heartbeat")!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
    expect(network).not.toHaveBeenCalled();
    expect(collect).toHaveBeenCalledTimes(1);
    expect(state(app, m.id)).toMatchObject({ status: "complete", latestComplete: { samples: [{ value: 0 }] } });
    expect(listRuns(app, { kind: "agent" })).toEqual([]);
    expect(metricPoints(app, m.id)).toEqual([]);
  } finally { network.mockRestore(); }
});

it("共享指标的固定取数只给绑定账户，不给同空间读者、Owner 或 Agent；原指标点照旧", async () => {
  const app = setup();
  const spaceId = "team", collector = "collector", reader = "reader";
  createSpace(app, { id: spaceId, name: "合成项目" });
  createUser(app, { id: collector, name: "采集成员" });
  createUser(app, { id: reader, name: "另一成员" });
  addMember(app, spaceId, collector, "editor");
  addMember(app, spaceId, reader, "reader");
  const item = upsertItem(app, undefined, { title: "合成事项", spaceId, userId: collector }, "user");
  const publicDims = { group: "shared-point-fixture" }, secret = "private-dimension-fixture", privateValue = 718495;
  const unseal = vi.fn(async (ctx: CallContext, r: Request) => {
    const conn = await ctx.connection("fixture");
    expect(conn?.account).toBe("fake-member-account");
    const data = await (await conn!.fetch("/read")).json() as { value: number };
    return { ...done(r, 1, data.value), samples: [{ value: data.value, dims: { group: secret } }] };
  });
  register(unseal);
  const entry = metricProviders.get(providerId)!;
  metricProviders.set(providerId, { ...entry, context: (_app, userId, spaceId, signal) => ({
    userId, spaceId, signal, async connection() {
      return userId === collector
        ? { account: "fake-member-account", scopes: ["read"], base: null, fetch: async () => Response.json({ value: privateValue }) }
        : null;
    },
  }) });
  const m = defineMetric(app, { name: "共享事项指标", spaceId, itemId: item.id, providerId, providerQuery: { env: "sample" },
    unit: "次", baseline: 10, schedule: "hourly" }, { by: "owner", userId: collector });
  await recordPoints(app, m.id, [{ value: 22, dims: publicDims }]);
  await collectDue(app, at);
  expect(unseal).toHaveBeenCalledOnce();
  expect(unseal.mock.calls[0][0]).toMatchObject({ userId: collector, spaceId });
  const withoutShadow = (body: unknown) => {
    expect(body).not.toHaveProperty("fixedCollection");
    const text = JSON.stringify(body);
    expect(text).not.toContain(secret);
    expect(text).not.toContain(String(privateValue));
    expect(text).not.toContain("authorization");
  };

  const server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  try {
    const credentials = new Map([collector, reader, "owner"].map(userId => [
      userId, { authorization: "Bearer " + createApiToken(app, userId, "指标回归") },
    ]));
    const detail = async (userId: string) => {
      const response = await server.inject({ url: `/api/metrics/${m.id}?viewerUserId=${collector}`, headers: credentials.get(userId) });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.headers["cache-control"]).toBe("private, no-store");
      const body = response.json();
      expect(body.points).toMatchObject([{ value: 22, dims: publicDims }]);
      return body;
    };
    expect((await detail(collector)).fixedCollection).toMatchObject({ status: "complete",
      latestComplete: { samples: [{ value: privateValue, dims: { group: secret } }] } });
    withoutShadow(await detail(reader));
    withoutShadow(await detail("owner"));
    withoutShadow(readMetric(app, m.id));
    withoutShadow(readMetric(app, m.id, { viewerUserId: "owner" }));

    for (const userId of [collector, reader, "owner"]) {
      const list = await server.inject({ url: "/api/metrics", headers: credentials.get(userId) });
      expect(list.statusCode).toBe(200);
      const row = (list.json() as { id: string }[]).find(row => row.id === m.id);
      expect(row).toMatchObject({ latest: { values: [{ value: 22 }] } });
      withoutShadow(row);
      const ctx = toolContextForToken(app, issueToolToken({ userId, runId: null, spaceId, spaces: [spaceId], tools: null, actor: "agent" }))!;
      const out = await callTool(ctx, "metric_read", { metric: m.id, chart: true });
      expect(out.isError, out.text).toBe(false);
      expect(out.text).toContain("22次");
      withoutShadow(out);
      const focus = focusBlock(app, itemFocus(app, item, "explicit"), userId);
      if (userId === collector) expect(focus.text).toContain("22次");
      withoutShadow(focus);
    }

    // Loss of collection authorisation does not turn retained samples into shared history.
    addMember(app, spaceId, collector, "reader");
    expect((await detail(collector)).fixedCollection).toEqual({ status: "blocked", reason: "authorization" });
    withoutShadow(await detail(reader));
    withoutShadow(await detail("owner"));

    // An Owner can change the shared definition, but rebinding it cannot adopt the former member's receipt.
    const edit = await server.inject({ method: "PUT", url: `/api/metrics/${m.id}`, headers: credentials.get("owner"),
      payload: { providerQuery: { env: "another" } } });
    expect(edit.statusCode, edit.body).toBe(200);
    expect(edit.json().providerUserId).toBe("owner");
    expect((await detail("owner")).fixedCollection).toMatchObject({ status: "waiting", latestComplete: null, coveredThrough: null });
    withoutShadow(await detail(collector));
  } finally { await server.close(); }
}, 30000);
