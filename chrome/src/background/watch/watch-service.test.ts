import { describe, expect, it, vi } from "vitest";
import { normalizeElsewhereWatch, normalizeWatchTask, type ElsewhereWatch, type StoredWatchTask, type WatchCheck, type WatchChange } from "../../shared/watch/watch-task.ts";
import { observeWatch, selectWatchBatch } from "./watch-checks.ts";
import { newWatchId, reconcileWatches, watchApi, type WatchApi, type WatchConnection } from "./watch-omem.ts";
import type { WatchRead } from "./watch-page.ts";
import { createWatchService } from "./watch-service.ts";

const MINUTE = 60_000;
const url = "https://example.test/status";
const owner = "connection-a";
const read = (text: string, hex: string): WatchRead => ({ kind: "read", value: { text, hash: hex.repeat(32), truncated: false } });
const missing = { kind: "missing", reason: "页面跳到了其他站点，可能需要登录" } as const;

function task(id = "watch-a", patch: Partial<StoredWatchTask> = {}): StoredWatchTask {
  return normalizeWatchTask({
    id, url, owner, label: "项目 A", locator: { css: "#state" }, intervalMinutes: 5,
    condition: "项目状态变为失败", whenClosed: "skip", baselineText: "通过", baselineHash: "a".repeat(32),
    ruleId: `rule-${id}`, ...patch
  })!;
}

function row(task: StoredWatchTask): Awaited<ReturnType<WatchApi["list"]>>[number] {
  return { ...task, ruleId: task.ruleId!, state: "ok" };
}

function apiFor(initial: StoredWatchTask[] = []) {
  const list = vi.fn<WatchApi["list"]>().mockResolvedValue(initial.map(row));
  return {
    list,
    register: vi.fn<WatchApi["register"]>().mockImplementation(async ({ id }) => ({ id, ruleId: `rule-${id}` })),
    update: vi.fn<WatchApi["update"]>().mockResolvedValue(undefined),
    remove: vi.fn<WatchApi["remove"]>().mockResolvedValue(undefined),
    checked: vi.fn<WatchApi["checked"]>().mockResolvedValue(undefined),
    changed: vi.fn<WatchApi["changed"]>().mockResolvedValue({})
  } satisfies WatchApi;
}

function harness(initial: StoredWatchTask[] = [], api = apiFor(initial)) {
  let data = initial;
  let at = 10 * MINUTE;
  let connection: WatchConnection = { owner, api };
  const store = {
    read: vi.fn(async () => structuredClone(data)),
    write: vi.fn(async (value: StoredWatchTask[]) => { data = structuredClone(value); })
  };
  const capture = vi.fn().mockResolvedValue(read("通过", "a"));
  const readPage = vi.fn<(task: StoredWatchTask) => Promise<WatchRead>>().mockResolvedValue(read("通过", "a"));
  const broadcast = vi.fn();
  let others: { owner: string; tasks: ElsewhereWatch[] } | null = null;
  const elsewhere = {
    read: vi.fn(async (who: string | undefined) => (others && others.owner === who ? structuredClone(others.tasks) : [])),
    write: vi.fn(async (who: string, tasks: ElsewhereWatch[]) => { others = { owner: who, tasks: structuredClone(tasks) }; })
  };
  const deps = {
    store, elsewhere, reader: { capture, read: readPage, highlight: vi.fn(), tabUrl: vi.fn() },
    now: () => at, newId: () => "new-task", broadcast, connection: async () => connection
  };
  return {
    deps, service: createWatchService(deps), store, api, readPage,
    advance: (delta: number) => { at += delta; },
    useConnection: (next: WatchConnection) => { connection = next; }
  };
}

describe("观察的检查队列", () => {
  it("只挑最早到期的三项，已暂停、失效和未到期的项目让开", () => {
    const tasks = [
      task("later", { lastAttemptAt: 3 * MINUTE }), task("paused", { paused: true }),
      task("invalid", { state: "invalid" }), task("not-due", { lastCheckedAt: 9 * MINUTE }),
      task("first"), task("second", { lastAttemptAt: MINUTE }), task("third", { lastAttemptAt: 2 * MINUTE })
    ];
    expect(selectWatchBatch(tasks, 10 * MINUTE).map(({ task }) => task.id)).toEqual(["first", "second", "third"]);
  });

  it("同一批并行三项，重叠的闹钟不会加任务，下一批检查余项", async () => {
    const initial = ["a", "b", "c", "d"].map((id) => task(id));
    const h = harness(initial);
    await h.service.refresh();
    let release!: (result: WatchRead) => void;
    const barrier = new Promise<WatchRead>((resolve) => { release = resolve; });
    h.readPage.mockReturnValue(barrier);
    const tick = h.service.tick();
    await vi.waitFor(() => expect(h.readPage).toHaveBeenCalledTimes(3));
    await h.service.tick();
    expect(h.readPage).toHaveBeenCalledTimes(3);
    release(read("通过", "a"));
    await tick;
    await h.service.tick();
    expect(h.readPage.mock.calls.map(([watch]) => watch.id)).toEqual(["a", "b", "c", "d"]);
    expect(h.api.changed).not.toHaveBeenCalled();
  });

  it("跳过和无权限不计找不到，三次失效后不再读，成功会清零", async () => {
    const h = harness([task()]);
    await h.service.refresh();
    const outcomes = [missing, { kind: "skipped" }, { kind: "no_permission" }, missing, missing] as const;
    for (const [index, result] of outcomes.entries()) {
      h.advance(MINUTE);
      h.readPage.mockResolvedValueOnce(result);
      await h.service.handleMessage({ type: "omem-watch:check", id: "watch-a" });
      const [stored] = await h.store.read();
      expect(stored.missingCount).toBe([1, 1, 1, 2, 3][index]);
      if (result.kind === "missing") expect(stored.stateReason).toContain("登录");
    }
    await h.service.handleMessage({ type: "omem-watch:check", id: "watch-a" });
    expect(h.readPage).toHaveBeenCalledTimes(5);
    expect(h.api.checked.mock.calls.map(([, value]) => value.state)).toEqual(["missing", "invalid"]);
    const recovered = observeWatch(task("recovery", { state: "missing", missingCount: 2 }), read("通过", "a"), 1);
    expect(recovered.task).toMatchObject({ missingCount: 0, state: "ok" });
  });

  it("相同状态的心跳限为 30 分钟，恢复后立即报状态", async () => {
    const h = harness([task()]);
    await h.service.refresh();
    const check = () => h.service.handleMessage({ type: "omem-watch:check", id: "watch-a" });
    await check();
    h.advance(29 * MINUTE);
    await check();
    h.advance(MINUTE);
    await check();
    h.readPage.mockResolvedValueOnce(missing);
    await check();
    await check();
    expect(h.api.checked.mock.calls.map(([, value]) => value)).toEqual([
      { at: 10 * MINUTE, state: "ok" }, { at: 40 * MINUTE, state: "ok" },
      { at: 40 * MINUTE, state: "missing" }, { at: 40 * MINUTE, state: "ok" }
    ] satisfies WatchCheck[]);
  });

  it("每项离线只留最新变化，落盘更新基线后，重建服务也能补发", async () => {
    const h = harness([task()]);
    await h.service.refresh();
    h.api.changed.mockRejectedValue(new Error("离线"));
    h.api.checked.mockRejectedValue(new Error("离线"));
    const check = () => h.service.handleMessage({ type: "omem-watch:check", id: "watch-a" });
    h.readPage.mockResolvedValueOnce(read("处理中", "b")).mockResolvedValueOnce(read("失败", "c"));
    await check();
    h.advance(MINUTE);
    await check();
    const last: WatchChange = { at: 11 * MINUTE, url, oldText: "处理中", newText: "失败" };
    expect((await h.store.read())[0]).toMatchObject({ state: "offline", baselineText: "失败", pendingChange: last });
    h.api.changed.mockReset().mockResolvedValue({});
    h.api.checked.mockReset().mockResolvedValue(undefined);
    const restarted = createWatchService(h.deps);
    await restarted.refresh();
    await restarted.tick();
    expect(h.api.changed.mock.calls).toEqual([["watch-a", last]]);
    expect(h.readPage).toHaveBeenCalledTimes(2);
    expect((await h.store.read())[0]).toMatchObject({ state: "ok", baselineText: "失败", pendingChange: undefined });
  });

  const pendingCheck: WatchCheck = { at: 9 * MINUTE, state: "invalid" };
  const pendingChange: WatchChange = { at: 9 * MINUTE, url, oldText: "处理中", newText: "失败" };
  it.each([
    { name: "失效任务的状态", patch: { state: "invalid", missingCount: 3, pendingCheck }, method: "checked", report: pendingCheck },
    { name: "暂停任务的变化", patch: { paused: true, pendingChange }, method: "changed", report: pendingChange }
  ] as const)("每轮三个读页名额都占满时，恢复连接仍会补发$name", async ({ patch, method, report }) => {
    const active = Array.from({ length: 19 }, (_, i) => task(`active-${i}`));
    const inactive = task("inactive", patch);
    const h = harness([...active, inactive]);
    h.api.list.mockRejectedValue(new Error("离线"));

    const tick = async () => {
      const readCount = h.readPage.mock.calls.length;
      await h.service.tick();
      const readIds = h.readPage.mock.calls.slice(readCount).map(([watch]) => watch.id);
      expect(readIds).toHaveLength(3);
      expect(readIds).not.toContain(inactive.id);
      h.advance(MINUTE);
    };

    await tick();
    await tick();
    expect((await h.store.read()).at(-1)).toMatchObject(patch);
    expect(h.api[method]).not.toHaveBeenCalled();

    h.api.list.mockResolvedValue([...active, inactive].map(row));
    for (let minute = 0; minute < 6; minute++) await tick();

    expect(h.api[method].mock.calls.filter(([id]) => id === inactive.id)).toEqual([[inactive.id, report]]);
    expect((await h.store.read()).at(-1)).toMatchObject({
      state: inactive.state, paused: inactive.paused, pendingCheck: undefined, pendingChange: undefined
    });
  });
});

describe("观察的双写与对账", () => {
  const create = {
    type: "omem-watch:create", input: {
      url, element: { path: "#state", attributes: {}, name: "状态", heading: "" },
      condition: "项目状态变为失败", whenClosed: "skip"
    }
  } as const;

  it("无 omem 或登记失败都不建任务；接受后才写，限制浏览器本地总数", async () => {
    const h = harness();
    h.useConnection({ owner });
    expect(await h.service.handleMessage(create)).toMatchObject({ ok: false, error: expect.stringContaining("请先连接 omem") });
    expect(h.deps.reader.capture).not.toHaveBeenCalled();
    h.useConnection({ owner, api: h.api });
    h.api.register.mockRejectedValueOnce(new Error("服务端拒绝"));
    expect(await h.service.handleMessage(create)).toEqual({ ok: false, error: "服务端拒绝" });
    expect(h.store.write).not.toHaveBeenCalled();
    expect(await h.service.handleMessage(create)).toMatchObject({ ok: true, task: { ruleId: "rule-new-task", intervalMinutes: 20 } });
    expect(h.api.register.mock.invocationCallOrder.at(-1)!).toBeLessThan(h.store.write.mock.invocationCallOrder[0]);
    const full = harness(Array.from({ length: 20 }, (_, i) => task(`watch-${i}`)));
    expect(await full.service.handleMessage(create)).toMatchObject({ ok: false, error: expect.stringContaining("20") });
    expect(full.api.register).not.toHaveBeenCalled();
  });

  it("修改、暂停和删除都先写 omem，远端失败保留本地状态", async () => {
    const h = harness([task()]);
    h.api.update.mockRejectedValueOnce(new Error("离线"));
    expect(await h.service.handleMessage({ type: "omem-watch:pause", id: "watch-a", paused: true })).toEqual({ ok: false, error: "离线" });
    expect(h.store.write).not.toHaveBeenCalled();
    expect(await h.service.handleMessage({ type: "omem-watch:update", id: "watch-a", patch: { label: "新标签", intervalMinutes: 2000 } }))
      .toMatchObject({ ok: true, task: { label: "新标签", intervalMinutes: 1440 } });
    expect(await h.service.handleMessage({ type: "omem-watch:pause", id: "watch-a", paused: true })).toMatchObject({ ok: true, task: { paused: true } });
    expect(await h.service.handleMessage({ type: "omem-watch:delete", id: "watch-a" })).toEqual({ ok: true, id: "watch-a" });
    expect(h.api.remove).toHaveBeenCalledWith("watch-a");
    expect(await h.store.read()).toEqual([]);
  });

  it("对账删掉服务端已删除的已登记任务，补建旧未登记任务，保留别的连接和本地基线", async () => {
    const exists = task("exists", { state: "invalid", missingCount: 3, lastCheckedAt: 4, baselineText: "本地完整基线" });
    const legacy = task("legacy", { ruleId: undefined, paused: true, owner: undefined });
    const other = task("other", { owner: "connection-b" });
    const api = apiFor();
    api.list.mockResolvedValue([
      { ...row(exists), label: "新版标签", state: "rule_stopped", lastCheckedAt: 5, lastChangedAt: 6 },
      row(task("server-only"))
    ]);
    const result = await reconcileWatches([exists, legacy, other, task("deleted")], { owner, api });
    expect(result.map(({ id }) => id)).toEqual(["exists", "legacy", "other"]);
    expect(result[0]).toMatchObject({ label: "新版标签", ruleStopped: true, state: "invalid", lastChangedAt: 6, baselineText: "本地完整基线" });
    expect(result[1]).toMatchObject({ owner, ruleId: "rule-legacy", paused: true });
    expect(result[2]).toEqual(other);
    expect(api.register).toHaveBeenCalledWith(legacy);
    expect(api.update).toHaveBeenCalledWith("legacy", { paused: true });
  });

  it("切换连接只同步当前归属，原连接的待发正文留在本地", async () => {
    const change = { at: 1, url, oldText: "旧状态", newText: "新状态" };
    const h = harness([task("a", { pendingChange: change }), task("b", { owner: "connection-b" })]);
    const second = apiFor([task("b", { owner: "connection-b" })]);
    h.useConnection({ owner: "connection-b", api: second });
    await h.service.refresh();
    await h.service.tick();
    const response = await h.service.handleMessage({ type: "omem-watch:list" });
    expect(response).toMatchObject({ ok: true, tasks: [{ id: "b" }] });
    expect(second.changed).not.toHaveBeenCalled();
    expect((await h.store.read())[0].pendingChange).toEqual(change);
  });

  it("按最终协议解析 GET、转换上报 ISO 时间和生成合法任务 id", async () => {
    const at = "2026-11-29T10:00:00.000Z";
    const requests: Array<{ path: string; body?: unknown }> = [];
    vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
      requests.push({ path, body: init.body ? JSON.parse(String(init.body)) : undefined });
      return Response.json(init.method === "GET" ? {
        watches: [{ ...row(task()), lastCheckedAt: at, lastChangedAt: null, state: "rule_stopped" }]
      } : { ok: true });
    }));
    try {
      const api = watchApi({ base: "https://example.test", token: "om_test" });
      expect(newWatchId()).toMatch(/^[a-z0-9]{32}$/);
      expect(await api.list()).toMatchObject([{ lastCheckedAt: Date.parse(at), lastChangedAt: undefined, state: "rule_stopped" }]);
      await api.checked("watch-a", { at: Date.parse(at), state: "invalid" });
      await api.changed("watch-a", { at: Date.parse(at), url, oldText: "旧", newText: "新" });
      expect(requests.slice(1)).toEqual([
        { path: "https://example.test/api/browser/watches/watch-a/checked", body: { at, state: "invalid" } },
        { path: "https://example.test/api/browser/watches/watch-a/changed", body: { at, url, oldText: "旧", newText: "新" } }
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("页面里的「观察这里」和「重新选一块」", () => {
  const tab = { id: 7, url: `${url}?utm_source=x`, windowId: 1 } as chrome.tabs.Tab & { id: number };
  const element = { path: "#state", attributes: {}, name: "通过", heading: "项目 A" };

  it("打开表单前按顺序报第一个挡路的原因", async () => {
    const h = harness();
    expect(await h.service.handlePageMessage({ type: "omem-watch:prepare", element, rawLength: 2 }, tab)).toMatchObject({ ok: true, prepare: { count: 0, max: 20 } });
    h.useConnection({ owner });
    expect(await h.service.handlePageMessage({ type: "omem-watch:prepare", element, rawLength: 2 }, tab)).toMatchObject({ prepare: { blocked: "offline" } });
    h.useConnection({ owner, api: h.api });
    h.deps.reader.capture.mockResolvedValueOnce({ kind: "no_permission" });
    expect(await h.service.handlePageMessage({ type: "omem-watch:prepare", element, rawLength: 2 }, tab)).toMatchObject({ prepare: { blocked: "no_permission" } });
    h.deps.reader.capture.mockResolvedValueOnce({ kind: "missing", reason: "找不到" });
    expect(await h.service.handlePageMessage({ type: "omem-watch:prepare", element, rawLength: 2 }, tab)).toMatchObject({ prepare: { blocked: "unstable" } });
    const full = harness(Array.from({ length: 20 }, (_, index) => task(`t${index}`)));
    expect(await full.service.handlePageMessage({ type: "omem-watch:prepare", element, rawLength: 2 }, tab)).toMatchObject({ prepare: { blocked: "full" } });
  });

  it("文字太少、全是时间时提醒（用后台归一化以后的文字）", async () => {
    const h = harness();
    h.deps.reader.capture.mockResolvedValueOnce(read("", "b"));
    expect(await h.service.handlePageMessage({ type: "omem-watch:prepare", element, rawLength: 18 }, tab)).toMatchObject({ prepare: { weak: "time", preview: "" } });
    h.deps.reader.capture.mockResolvedValueOnce(read("OK", "b"));
    expect(await h.service.handlePageMessage({ type: "omem-watch:prepare", element, rawLength: 2 }, tab)).toMatchObject({ prepare: { weak: "short" } });
  });

  it("从页面建任务时地址和标签页取自 sender.tab", async () => {
    const h = harness();
    const response = await h.service.handlePageMessage({ type: "omem-watch:create-here", input: { element, condition: "失败时提醒", whenClosed: "skip" } }, tab);
    expect(response).toMatchObject({ ok: true, task: { id: "new-task", url, condition: "失败时提醒", ruleId: "rule-new-task" } });
    expect(h.deps.reader.capture).toHaveBeenLastCalledWith({ url, locator: expect.objectContaining({ css: "#state" }) }, 7);
    h.useConnection({ owner });
    expect(await h.service.handlePageMessage({ type: "omem-watch:create-here", input: { element, condition: "x", whenClosed: "skip" } }, tab)).toMatchObject({ ok: false, blocked: "offline" });
  });

  it("重新选一块：换定位、重读基线、状态回到正常并补报 ok；别的页面不认", async () => {
    const h = harness([task("a", { state: "invalid", missingCount: 3, stateReason: "找不到要观察的元素" })]);
    h.deps.reader.capture.mockResolvedValueOnce(read("待处理", "c"));
    const response = await h.service.handlePageMessage({ type: "omem-watch:relocate", id: "a", element: { ...element, path: "#new" } }, tab);
    expect(response).toMatchObject({ ok: true, task: { id: "a", state: "ok", missingCount: 0, baselineText: "待处理", locator: { css: "#new" } } });
    expect(h.api.register).toHaveBeenCalledWith(expect.objectContaining({ id: "a", locator: expect.objectContaining({ css: "#new" }) }));
    expect(h.api.checked).toHaveBeenCalledWith("a", expect.objectContaining({ state: "ok" }));
    const stored = (await h.store.read())[0];
    expect(stored.pendingCheck).toBeUndefined();
    expect(stored.stateReason).toBeUndefined();
    const other = await h.service.handlePageMessage({ type: "omem-watch:relocate", id: "a", element }, { ...tab, url: "https://example.test/other" });
    expect(other).toMatchObject({ ok: false, error: expect.stringContaining("另一个页面") });
  });
});

describe("变了以后怎样、别的浏览器建的任务", () => {
  const result = { eventId: "event-9", changedAt: 1, at: 2, status: "processed" as const, matched: true, reason: "失败了", notified: true, handedToAssistant: false };

  it("上报变化时记下 omem 给的事件 id；新的变化清掉旧结果", async () => {
    const h = harness([task("a", { lastResult: result })]);
    h.api.changed.mockResolvedValue({ eventId: "event-10" });
    h.readPage.mockResolvedValue(read("失败", "b"));
    await h.service.refresh();
    h.advance(10 * MINUTE);
    await h.service.tick();
    const stored = (await h.store.read())[0];
    expect(stored.lastChange).toMatchObject({ newText: "失败", eventId: "event-10" });
    expect(stored.lastResult).toBeUndefined();
  });

  it("对账带回 lastResult；收到 sync 消息重新对账并广播", async () => {
    const api = apiFor([task("a")]);
    api.list.mockResolvedValue([{ ...row(task("a")), lastResult: result }]);
    const h = harness([task("a")], api);
    expect(await h.service.handleMessage({ type: "omem-watch:sync" })).toEqual({ ok: true, synced: true });
    expect((await h.store.read())[0].lastResult).toEqual(result);
    expect(h.deps.broadcast).toHaveBeenCalled();
  });

  it("omem 上有、本地没有的列成别处的任务（只给当前连接），带 tabId 时只给这个地址的", async () => {
    const remote = { ...row(task("remote")), url: "https://example.test/orders", elsewhere: normalizeElsewhereWatch({ ...task("remote"), url: "https://example.test/orders", state: "ok" }) };
    const api = apiFor([task("a")]);
    api.list.mockResolvedValue([row(task("a")), remote]);
    const h = harness([task("a")], api);
    await h.service.refresh();
    const all = await h.service.handleMessage({ type: "omem-watch:list" });
    expect(all).toMatchObject({ ok: true, tasks: [{ id: "a" }], elsewhere: [{ id: "remote", elsewhere: true }] });
    h.deps.reader.tabUrl.mockResolvedValue(url);
    expect(await h.service.handleMessage({ type: "omem-watch:list", tabId: 3 })).toMatchObject({ elsewhere: [] });
    h.useConnection({ owner: "connection-b", api: apiFor() });
    expect(await h.service.handleMessage({ type: "omem-watch:list" })).toMatchObject({ tasks: [], elsewhere: [] });
  });

  it("也在这台浏览器上观察：按登记的定位读基线、同 id 重新登记、补报 ok；读不到时让本人重新选", async () => {
    const remoteTask = task("remote", { paused: true, lastResult: result });
    const api = apiFor();
    api.list.mockResolvedValue([{ ...row(remoteTask), elsewhere: normalizeElsewhereWatch({ ...remoteTask, state: "ok" }) }]);
    const h = harness([], api);
    await h.service.refresh();
    h.deps.reader.tabUrl.mockResolvedValue(url);
    h.deps.reader.capture.mockResolvedValueOnce({ kind: "missing", reason: "找不到" });
    expect(await h.service.handleMessage({ type: "omem-watch:adopt", id: "remote", tabId: 4 })).toMatchObject({ ok: false, error: expect.stringContaining("重新选一块") });
    h.deps.reader.capture.mockResolvedValueOnce(read("待处理", "c"));
    const adopted = await h.service.handleMessage({ type: "omem-watch:adopt", id: "remote", tabId: 4 });
    expect(adopted).toMatchObject({ ok: true, task: { id: "remote", ruleId: "rule-remote", paused: true, baselineText: "待处理", state: "ok" } });
    expect(api.register).toHaveBeenCalledWith(expect.objectContaining({ id: "remote", locator: { css: "#state" } }));
    expect(api.checked).toHaveBeenCalledWith("remote", expect.objectContaining({ state: "ok" }));
    expect(await h.service.handleMessage({ type: "omem-watch:list" })).toMatchObject({ tasks: [{ id: "remote" }], elsewhere: [] });
  });

  it("别处的任务在原页面上重新选一块：用新选的定位接手", async () => {
    const api = apiFor();
    api.list.mockResolvedValue([{ ...row(task("remote")), elsewhere: normalizeElsewhereWatch({ ...task("remote"), locator: undefined, state: "ok" }) }]);
    const h = harness([], api);
    await h.service.refresh();
    h.deps.reader.capture.mockResolvedValueOnce(read("新的", "d"));
    const tab = { id: 7, url, windowId: 1 } as chrome.tabs.Tab & { id: number };
    const response = await h.service.handlePageMessage({ type: "omem-watch:relocate", id: "remote", element: { path: "#picked", attributes: {}, name: "", heading: "" } }, tab);
    expect(response).toMatchObject({ ok: true, task: { id: "remote", locator: { css: "#picked" }, baselineText: "新的" } });
  });
});
