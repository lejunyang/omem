import { rmSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { testApp } from "../../../helpers.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../../src/core/users.ts";
import { collectDue, defineMetric } from "../../../../src/context/metrics/metrics.ts";
import { disconnect, pluginConnection } from "../../../../src/kernel/identity/connections/connections.ts";
import { setAuthFetchForTests } from "../../../../src/kernel/identity/connections/providers.ts";
import { loadPlugins, setPluginEnabled } from "../../../../src/kernel/modules/plugins/registry.ts";
import { saveContext } from "../../../../src/loops/intake/listen.ts";
import { tickSituations } from "../../../../src/loops/situations/awareness.ts";
import { queryRequest, measurement } from "../../../../plugins/prometheus/query.ts";

const plugin = "prometheus", connector = "prometheus-read", provider = "prometheus:scrape-window";
const endpoint = "https://metrics.example.invalid/monitor", token = "fake-test-token";
const query = { metric: "demo_error_ratio", labels: { job: "demo" }, everySeconds: 15 as const, aggregate: "max" as const };
const minute = 60_000, t0 = Date.parse("2026-10-10T08:00:00Z"), iso = (t: number) => new Date(t).toISOString();
const ping = Response.json({ status: "success", data: { resultType: "vector", result: [{ value: [t0 / 1000, "1"] }] } });
const result = (values: [number, string][], extra: object = {}) => ({
  status: "success", data: { resultType: "matrix", result: [{ metric: { __name__: query.metric, ...query.labels }, values, ...extra }] },
});
const undo: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => { setAuthFetchForTests(null); vi.restoreAllMocks(); for (const f of undo.splice(0).reverse()) await f(); });

it("原始数据只支持单条匹配序列和每时槽的真实有限样本；无手工拼 PromQL、无旧值填洞", () => {
  const w = { from: iso(t0), to: iso(t0 + minute) }, r = queryRequest(query, w)!;
  const path = new URL(r.path, "https://example.invalid/");
  expect(path.searchParams.get("time")).toBe(iso(t0 + minute - 1));
  expect(path.searchParams.get("query")).toBe('demo_error_ratio{job="demo"}[60s]');
  const t = t0 / 1000;
  const sample: [number, string][] = [[t, "0"], [t + 16.01, "0"], [t + 30.36, "0"], [t + 59.999, "0"]];
  const measure = (body: unknown) => measurement(body, query, w, r);
  expect(measure(result(sample))).toMatchObject({ status: "complete", dataAt: iso(t0 + 59_999), samples: [{ value: 0, sampleCount: 4 }] });
  expect(measure({ ...result(sample), warnings: ["partial remote read"] }).status).toBe("partial");
  expect(measure({ ...result(sample), infos: ["ignored sample"] }).status).toBe("partial");
  expect(measure(result(sample.slice(1))).status).toBe("partial");
  expect(measure(result([[t - .001, "0"], ...sample.slice(1)])).status).toBe("partial");
  expect(measure(result([...sample.slice(0,3), [t + 60, "0"]])).status).toBe("partial");
  expect(measure(result([[t + 15, "1"], ...sample.slice(1)])).status).toBe("partial");
  expect(measure(result([[t, "NaN"], ...sample.slice(1)])).status).toBe("partial");
  expect(measure(result(sample, { histograms: [[t, {}]] })).status).toBe("partial");
  expect(measure(result(sample, { metric: { __name__: query.metric, job: "other" } })).status).toBe("partial");
  const multiple = result(sample);
  multiple.data.result.push(multiple.data.result[0]);
  expect(measure(multiple).status).toBe("partial");
  expect(measure({ ...result([]), data: { resultType: "matrix", result: [] } }).status).toBe("missing");
});

async function fixture(anonymous = false) {
  let now = t0 + 15_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const app = testApp(); app.config.auth.connectors = [...app.config.auth.connectors, connector];
  undo.push(() => { app.db.close(); rmSync(app.home, { recursive: true, force: true }); });
  await loadPlugins(app, undefined, m => m.id === plugin);
  await setPluginEnabled(app, plugin, true);
  undo.push(async () => { await setPluginEnabled(app, plugin, false); });
  createUser(app, { id: "other", name: "其他人" });
  const server = await startServer(app, { host: "127.0.0.1", port: 0, quiet: true });
  undo.push(() => server.close());
  const headers = { authorization: "Bearer " + createApiToken(app, "owner", "合成指标") };
  const req = (method: "GET" | "PUT" | "POST" | "DELETE", url: string, payload?: object) => server.inject({ method, url, headers, ...(payload ? { payload } : {}) });
  const config = (values: object) => req("PUT", "/api/auth/providers/" + connector + "/app", { values });
  const connect = (values: object) => req("POST", "/api/auth/connections/" + connector + "/credentials", { values });
  const mock = vi.fn(async (u: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(u));
    expect(url.href.startsWith(endpoint + "/api/v1/query?")).toBe(true);
    expect(init?.redirect).toBe("manual");
    expect(new Headers(init?.headers).get("authorization")).toEqual(anonymous ? null : "Bearer " + token);
    if (url.searchParams.get("query") === "vector(1)") return ping.clone();
    expect(init?.method).toBe("GET");
    const from = (Date.parse(url.searchParams.get("time")!) + 1 - minute) / 1000;
    const value = from === (t0 + minute) / 1000 ? "0" : "8";
    const values: [number, string][] = [0,15,30,45].map(n => [from + n + .1,value]);
    if (from === (t0 + 2 * minute) / 1000) values.splice(1,1);
    return Response.json(result(values));
  });
  setAuthFetchForTests(mock as typeof fetch);
  return { app, req, config, connect, mock, move: (n: number) => { now = t0 + n * minute; }, server };
}
it("真实设置、个人凭据、指标 HTTP 编辑和定时取样在跟进详情返回聚合证据；转接地址不承接旧凭据", async () => {
  const { app, req, config, connect, mock, move, server } = await fixture();
  const found = async () => (await req("GET", "/api/metrics/providers")).json().find((p: { id: string }) => p.id === provider);
  expect((await found()).fixedWindow).toEqual({ maxMinutes: 60, connection: connector, connectionReady: false });
  expect(mock).not.toHaveBeenCalled();
  expect((await config({ endpoint })).statusCode).toBe(200);
  expect((await connect({ endpoint: "https://wrong.example.invalid", token })).statusCode).not.toBe(200);
  expect(mock).not.toHaveBeenCalled();
  expect((await connect({ endpoint, token })).statusCode).toBe(200);
  expect(mock).toHaveBeenCalledTimes(1); // only vector(1), no business metric
  expect((await found()).fixedWindow.connectionReady).toBe(true);
  const other = { authorization: "Bearer " + createApiToken(app, "other", "合成") };
  expect((await server.inject({ url: "/api/metrics/providers", headers: other })).json().find((p: { id: string }) => p.id === provider)?.fixedWindow.connectionReady).not.toBe(true);
  const m = defineMetric(app, { name: "合成错误率", query: "旧查法", schedule: "none" });
  const metricUrl = "/api/metrics/" + m.id;
  expect((await req("PUT", metricUrl, { providerId: provider, providerQuery: { ...query, url: "https://wrong.example.invalid" } })).statusCode).toBe(400);
  expect((await req("PUT", metricUrl, { providerId: provider, providerQuery: query, schedule: "daily" })).statusCode).toBe(400);
  expect(() => defineMetric(app, { id: m.id, name: m.name, providerId: provider, providerQuery: query },
    { by: "agent", userId: "owner" })).toThrow("本人设置");
  expect((await req("PUT", metricUrl, { providerId: provider, providerQuery: query, schedule: "none" })).statusCode).toBe(200);
  expect(() => defineMetric(app, { id: m.id, name: m.name, schedule: "hourly" },
    { by: "agent", userId: "owner" })).toThrow("本人设置");
  const c = saveContext(app, { kind: "situation", userId: "owner", name: "合成发布", status: "active" });
  run(app.db, "insert into situation_instances(id,context_id,user_id,item_id,conversation_id,space_id,title,status,started_at,window_until,current) values(?,?,'owner',?,?,'personal','合成发布','active',?,?,'')",
    "round", c.id, "i", "t", iso(t0), iso(t0 + 60 * minute));
  await collectDue(app); await tickSituations(app);
  expect(mock).toHaveBeenCalledTimes(1);
  const detail = "/api/situation-instances/round";
  expect((await req("POST", detail + "/metric-observation", { metricId: m.id, policy: { minutes: 1, dims: {}, when: "at-least", threshold: 5, minSamples: 4 } })).statusCode).toBe(200);
  move(2); await tickSituations(app);
  expect((await req("GET", detail)).json().observation).toMatchObject({ result: "normal", measurement: { value: 0, sampleCount: 4 } });
  move(3); await tickSituations(app);
  expect((await req("GET", detail)).json().observation).toMatchObject({ result: "unknown", reason: "partial", marks: 0 });
  move(5); await tickSituations(app); // gap stays unknown; watcher re-anchors to the newest sealed window
  expect((await req("GET", detail)).json().observation).toMatchObject({ result: "breached", marks: 1, window: { from: iso(t0 + 4 * minute) }, measurement: { value: 8, sampleCount: 4 } });
  const previousCalls = mock.mock.calls.length;
  await config({ endpoint: "https://changed.example.invalid" });
  move(6); await tickSituations(app);
  expect((await req("GET", detail)).json().observation).toBeNull();
  expect(mock).toHaveBeenCalledTimes(previousCalls);
  await setPluginEnabled(app, plugin, false);
  expect(() => defineMetric(app, { id: m.id, name: m.name, providerId: null, query: "不得回退" },
    { by: "agent", userId: "owner" })).toThrow("本人设置");
  expect(one(app.db, "select 1 from notifications limit 1")).toBeUndefined();
  expect(one(app.db, "select 1 from runs limit 1")).toBeUndefined();
});
it("默认不接受匿名，管理员可显式开放已有受控 HTTPS；旧连接不能去新地址或跟随跳转", async () => {
  const { app, config, connect, mock } = await fixture(true);
  await config({ endpoint });
  expect((await connect({ endpoint })).statusCode).not.toBe(200);
  expect(mock).not.toHaveBeenCalled();
  await config({ endpoint, allowAnonymous: "yes" });
  expect((await connect({ endpoint })).statusCode).toBe(200);
  const existing = pluginConnection(app, "owner", connector)!;
  await expect(existing.fetch("/other-path")).rejects.toThrow();
  expect(mock).toHaveBeenCalledTimes(1);
  await config({ endpoint: "https://changed.example.invalid" });
  expect(pluginConnection(app, "owner", connector)).toBeNull();
  await expect(existing.fetch("api/v1/query")).rejects.toThrow();
  expect(mock).toHaveBeenCalledTimes(1);
  await config({ endpoint, allowAnonymous: null });
  expect(pluginConnection(app, "owner", connector)).toBeNull();
  await config({ endpoint, allowAnonymous: "yes" });
  mock.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "https://changed.example.invalid/" } }));
  expect((await connect({ endpoint })).statusCode).toBe(502);
  expect(mock).toHaveBeenCalledTimes(2); // one validation, one refused redirect, never a request to its Location
  expect(one(app.db, "select 1 from notifications limit 1")).toBeUndefined();
});

it("独立 hourly：项目成员的时序聚合不进入指标清单、共享详情或发布；撤掉连接后旧回执不能读", async () => {
  const { app, config, req, mock, server, move } = await fixture();
  await config({ endpoint });
  createSpace(app, { id: "metrics-team", name: "合成项目" });
  addMember(app, "metrics-team", "other", "editor");
  const other = { authorization: "Bearer " + createApiToken(app, "other", "合成测试") };
  const linked = await server.inject({ method: "POST", url: "/api/auth/connections/" + connector + "/credentials", headers: other,
    payload: { values: { endpoint, token } } });
  expect(linked.statusCode).toBe(200);
  const m = defineMetric(app, { name: "合成项目指标", spaceId: "metrics-team", providerId: provider, providerQuery: query, schedule: "hourly" },
    { by: "owner", userId: "other" });
  const privateValue = 987654321, url = "/api/metrics/" + m.id;
  mock.mockImplementationOnce(async (u, init) => {
    const address = new URL(String(u));
    expect(address.searchParams.get("query")).toBe('demo_error_ratio{job="demo"}[3600s]');
    expect(init?.method).toBe("GET");
    return Response.json(result(Array.from({ length: 240 }, (_, i) => [t0 / 1000 + i * 15, String(privateValue)])));
  });
  move(60); await collectDue(app);
  const get = (path: string) => server.inject({ url: path, headers: other });
  expect((await get(url)).json().fixedCollection).toMatchObject({ status: "complete",
    latestComplete: { samples: [{ value: privateValue, sampleCount: 240 }] } });
  expect((await req("GET", url + "?viewerUserId=other")).body).not.toContain(String(privateValue));
  expect((await req("GET", "/api/metrics")).body).not.toContain(String(privateValue));
  expect((await get("/api/metrics")).body).not.toContain(String(privateValue));
  expect(one(app.db, "select 1 from metric_points limit 1")).toBeUndefined();
  expect(one(app.db, "select 1 from notifications limit 1")).toBeUndefined();
  expect(one(app.db, "select 1 from runs limit 1")).toBeUndefined();
  disconnect(app, "other", connector);
  expect((await get(url)).json().fixedCollection).toEqual({ status: "blocked", reason: "connection" });
});
