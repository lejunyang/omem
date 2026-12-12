import { expect, test } from "vitest";
import { absentPresence, bridgeIdentity, bridgeJournal, bridgePresence, bridgeRecords, defaultBrowserName, needsBridgeJudge, registrationSites } from "./bridge-state.ts";
import { normalizeAssistantSites } from "./assistant-sites.ts";
import { hostPatternUrlRegex, matchesAnyHost } from "../host-patterns.ts";

test("在场三项缺一不可，锁屏或后台标签页都不在场", () => {
  for (const idle of ["active", "idle", "locked"]) for (const focused of [true, false]) for (const active of [true, false]) for (const sidepanelOpen of [true, false]) {
    expect(bridgePresence({ idle, focused, active, sidepanelOpen }).present).toBe(idle === "active" && focused && active && sidepanelOpen);
  }
  expect(absentPresence().present).toBe(false);
});
test("名单沿用管理页规范化、子域边界和端口约束", () => {
  const sites = normalizeAssistantSites({ 0: "*.EXAMPLE.test", 1: "localhost:8443", 2: "https://bad.test", 3: "*.example.test" });
  expect(sites).toEqual(["*.example.test", "localhost:8443"]);
  expect(matchesAnyHost(sites, "https://example.test/path")).toBe(true);
  expect(matchesAnyHost(sites, "https://a.example.test./")).toBe(true);
  expect(matchesAnyHost(sites, "https://fakeexample.test/")).toBe(false);
  expect(matchesAnyHost(sites, "http://localhost:8443")).toBe(true);
  expect(matchesAnyHost(sites, "http://localhost:8080")).toBe(false);
  expect(registrationSites(sites)).toEqual(["*.example.test", "localhost"]);
});
test("空 watch 仍判定所有写方法，额外规则按主机和方法匹配", () => {
  const watch = { revision: "1", watch: [], siteWriteMethods: [] };
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) expect(needsBridgeJudge(method, "https://example.test/", watch)).toBe(true);
  for (const method of ["GET", "HEAD"]) expect(needsBridgeJudge(method, "https://example.test/", watch)).toBe(false);
  const scoped = { ...watch, watch: [{ host: "*.example.test", methods: ["OPTIONS"] }] };
  expect(needsBridgeJudge("OPTIONS", "https://a.example.test/", scoped)).toBe(true);
  expect(needsBridgeJudge("OPTIONS", "https://other.test/", scoped)).toBe(false);
});
test("缺省和旧 storage 形状不会生成空身份或丢掉数字键历史", () => {
  expect(bridgeIdentity(undefined)).toBeNull();
  expect(bridgeIdentity({ id: "b", name: " 工作 Chrome " })).toEqual({ id: "b", name: "工作 Chrome" });
  expect(defaultBrowserName("linux")).toBe("Linux 上的 Chrome");
  expect(bridgeJournal(undefined)).toEqual([]);
  const record = { at: 1, kind: "task", description: "读取", outcome: "完成" };
  expect(bridgeRecords({ 0: record })).toEqual([record]);
  expect(bridgeRecords(Array(60).fill(record))).toHaveLength(50);
});

test("DNR 与本地名单对默认端口、子域和欺骗后缀的匹配一致", () => {
  const patterns = ["example.test", "*.example.test:443", "example.test:80", "example.test:8443", "[::1]:8080"];
  const urls = ["http://example.test/", "https://example.test/", "https://a.example.test/", "http://example.test:443/", "https://example.test:80/", "https://example.test:8443/", "https://fakeexample.test/", "http://[::1]:8080/"];
  for (const pattern of patterns) for (const raw of urls) {
    const url = new URL(raw);
    expect(new RegExp(hostPatternUrlRegex(pattern), "i").test(url.href), pattern + " " + raw).toBe(matchesAnyHost([pattern], url));
  }
});
test("回放新增字段保持数字键日志，旧日志仍可读，空任务键不覆盖有效任务", () => {
  const entry = { taskId: "replay", owner: "test", expiresAt: 1000, delivery: "running", state: { kind: "replay", skill: "order-save",
    startStep: 2, totalSteps: 3, index: 0, steps: [{ id: "save", action: "click" }], results: [] } };
  expect(bridgeJournal({ 0: entry, 1: { ...entry, taskId: "" } })).toEqual([entry]);
  const { skill: _skill, startStep: _start, totalSteps: _total, ...oldState } = entry.state;
  const old = { ...entry, state: { ...oldState, kind: "act" } };
  expect(bridgeJournal([old])).toEqual([old]);
});

test("完成及失败任务保留 30 秒，归属其他连接和过期状态不显示", async () => {
  const { visibleBridgeTasks } = await import("./bridge-state.ts");
  const state = { taskId: "done", runId: "run", kind: "act" as const, phase: "failed" as const, steps: [], index: 0, results: [], message: "页面失败", finishedAt: 1000 };
  const entry = { taskId: "done", owner: "one", expiresAt: 2000, state, delivery: "sent" as const };
  expect(visibleBridgeTasks([entry], "one", 30_999)).toEqual([state]);
  expect(visibleBridgeTasks([entry], "one", 31_000)).toEqual([]);
  expect(visibleBridgeTasks([entry], "other", 1001)).toEqual([]);
});
