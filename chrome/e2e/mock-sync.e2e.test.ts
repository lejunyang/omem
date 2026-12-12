import { afterEach, expect, test, vi } from "vitest";
import type { OmemConnection } from "../src/shared/connections";
import { MockSync, type MockSnapshot } from "../src/background/mock/mock-sync-service.ts";

const page = "https://shop.example.test/orders/2?private=do-not-send#tab";
const data: MockSnapshot = { name: "订单", sites: [{ host: "*.example.test", pathPrefix: "/orders" }], repo: null,
  content: { interfaces: [], dimensions: [], switches: [], flows: [], scenes: [{ id: "empty", label: "空订单" }] } };
const summary = { id: "ms1", space: "shop", name: data.name, sites: data.sites, repo: null, scenes: data.content.scenes, revision: 1 };
const full = { ...summary, content: data.content, updatedAt: "2026-11-25", updatedBy: "tester" };
const connection = (): OmemConnection => ({ id: crypto.randomUUID(), kind: "remote", name: "测试库", url: "https://omem.example.test", token: "test-token", createdAt: 0 });
const offline = () => Promise.reject(new TypeError("offline"));
const reply = (body: unknown, status = 200) => Promise.resolve(Response.json(body, { status }));

afterEach(() => vi.unstubAllGlobals());

test("按页面翻页并隔离连接、设备与凭据，同版详情从 IndexedDB 复用", async () => {
  const account = connection();
  const peer: OmemConnection = { ...account, id: "peer", kind: "peer", via: account.id, peer: "unit" };
  const sync = new MockSync(peer, [account]);
  const batch = Array.from({ length: 100 }, (_, i) => ({ ...summary, id: "set" + String(i).padStart(3, "0") }));
  const fetcher = vi.fn((input: string, init: RequestInit) => {
    const url = new URL(input);
    expect(url.pathname).toMatch(/^\/api\/peers\/unit\/api\/mocks/);
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer test-token");
    expect(init.credentials).toBe("omit");
    if (url.pathname.endsWith("/ms1")) return reply(full);
    expect(url.searchParams.get("site")).toBe("shop.example.test");
    expect(url.searchParams.get("path")).toBe("/orders/2");
    return reply({ sets: url.searchParams.get("after") ? [summary] : batch });
  });
  vi.stubGlobal("fetch", fetcher);
  expect((await sync.list(page)).sets).toHaveLength(101);
  expect(await sync.get("ms1", 1)).toEqual(full);
  const before = fetcher.mock.calls.length;
  expect(await new MockSync(peer, [account]).get("ms1", 1)).toEqual(full);
  expect(fetcher.mock.calls).toHaveLength(before);

  fetcher.mockImplementation(offline);
  expect((await sync.list(page)).offline).toBe(true);
  expect((await sync.list(page)).sets).toHaveLength(101);
  expect(await sync.get("ms1")).toEqual(full);
  for (const url of ["https://example.test/orders", "https://shop.example.test/orders-other"]) {
    expect((await sync.list(url)).sets).toEqual([]);
  }
  for (const other of [new MockSync(account), new MockSync({ ...peer, peer: "two" }, [account]),
    new MockSync(peer, [{ ...account, token: "different-account" }]), new MockSync(null)]) {
    expect((await other.list(page)).sets).toEqual([]);
    await expect(other.get("ms1")).rejects.toThrow();
  }
});

test("列表换版、删除及鉴权失败后都不会离线读出过期内容", async () => {
  const sync = new MockSync(connection());
  const fetcher = vi.fn().mockImplementation(() => reply(full));
  vi.stubGlobal("fetch", fetcher);
  await sync.get("ms1");
  fetcher.mockImplementation(() => reply({ sets: [{ ...summary, revision: 2 }] }));
  await sync.list(page);
  fetcher.mockImplementation(offline);
  await expect(sync.get("ms1")).rejects.toMatchObject({ status: 0 });
  fetcher.mockImplementation(() => reply({ sets: [] }));
  await sync.list(page);
  fetcher.mockImplementation(offline);
  expect((await sync.list(page)).sets).toEqual([]);
  fetcher.mockImplementation(() => reply(full));
  await sync.get("ms1");
  fetcher.mockImplementation(() => reply({ error: "禁止" }, 403));
  await expect(sync.list(page)).rejects.toMatchObject({ status: 403 });
  fetcher.mockImplementation(offline);
  await expect(sync.get("ms1")).rejects.toMatchObject({ status: 0 });
});

test("本地集跨实例持久化，两个编辑者同时保存只产生一个新版本，可恢复和发布", async () => {
  const first = new MockSync(null);
  const second = new MockSync(null);
  const { id } = await first.create(null, data);
  try {
    expect((await second.list(page)).sets.map(s => s.id)).toContain(id);
    const edits = await Promise.allSettled([first.update(id, 1, { ...data, name: "新版" }), second.update(id, 1, data)]);
    expect(edits.filter(e => e.status === "fulfilled")).toHaveLength(1);
    expect(edits.find(e => e.status === "rejected")).toMatchObject({ reason: { status: 409, revision: 2 } });
    expect(await first.revert(id, 1, 2)).toMatchObject({ id, revision: 3 });
    expect((await second.revisions(id)).map(e => e.revision)).toEqual([3, 2, 1]);
    const fetcher = vi.fn((url: string, init: RequestInit) => {
      expect(url).toMatch(/\/api\/mocks$/);
      expect(JSON.parse(String(init.body))).toEqual({ ...data, space: "shop", note: "新建集" });
      return reply({ id: "ms2", space: "shop", revision: 1 });
    });
    vi.stubGlobal("fetch", fetcher);
    const remote = new MockSync(connection());
    expect(await remote.publishLocal(id, "shop")).toMatchObject({ id: "ms2", revision: 1 });
    expect((await second.get(id)).revision).toBe(3);
    fetcher.mockImplementation(offline);
    expect((await remote.get("ms2")).content).toEqual(data.content);
  } finally {
    await first.remove(id, (await first.get(id)).revision);
  }
  await expect(second.get(id)).rejects.toMatchObject({ status: 404 });
});

test("旧版保存、恢复或接受提议遇到冲突，返回宿主的版本并保留草稿", async () => {
  const sync = new MockSync(connection());
  const fetcher = vi.fn(() => reply({ error: "已被修改", revision: 4 }, 409));
  vi.stubGlobal("fetch", fetcher);
  const draft = { ...data, name: "未保存" };
  await expect(sync.update("ms1", 2, draft)).rejects.toMatchObject({ status: 409, revision: 4 });
  await expect(sync.revert("ms1", 1, 2)).rejects.toMatchObject({ status: 409, revision: 4 });
  await expect(sync.decide("ms1", "mp1", "accept")).rejects.toMatchObject({ status: 409, revision: 4 });
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(draft.name).toBe("未保存");
});

test("归属、助手和提议走同一连接，预留集可预览并接受或拒绝", async () => {
  const sync = new MockSync(connection());
  const match = { space: "shop", repo: "repo", source: "settings", host: "*.example.test" };
  const proposal = { id: "mp1", setId: "ms1", runId: "run1", baseRevision: 0, status: "pending", createdAt: "today" };
  const fetcher = vi.fn((input: string, init: RequestInit) => {
    const url = new URL(input);
    switch (url.pathname) {
      case "/api/browser/site":
        expect(url.searchParams.get("url")).toBe("https://shop.example.test/orders/2");
        return reply({ matches: [match] });
      case "/api/mocks/assist":
        expect(JSON.parse(String(init.body))).toMatchObject({ text: "新建集",
          samples: [{ responseBody: '{"token":"[REDACTED]","count":1}' }] });
        expect(String(init.body)).not.toContain("test-secret");
        return reply({ conversationId: "chat1", runId: "run1" });
      case "/api/mocks/ms1/proposals":
        return reply(url.searchParams.has("proposal") ? { ...proposal, changes: [], result: data } : { proposals: [proposal] });
      case "/api/mocks/ms1/proposals/mp1/accept":
      case "/api/mocks/ms1/proposals/mp1/reject":
        expect(init.method).toBe("POST");
        return reply({ ...proposal, status: url.pathname.endsWith("accept") ? "accepted" : "rejected" });
      default: throw new Error(input);
    }
  });
  vi.stubGlobal("fetch", fetcher);
  expect(await sync.location(page)).toEqual([match]);
  expect(await sync.assist({ text: "新建集", pageUrl: page + "?token=test-secret",
    samples: [{ method: "GET", url: "https://shop.example.test/?token=test-secret", status: 200,
      contentType: "application/json", responseBody: '{"token":"test-secret","count":1}' }],
    clues: { scripts: ["/shop.js?token=test-secret", "data:text/plain,test-secret"] } })).toEqual({ conversationId: "chat1", runId: "run1" });
  expect(await sync.proposals("ms1")).toEqual([proposal]);
  expect((await sync.preview("ms1", "mp1")).result).toEqual(data);
  expect((await sync.decide("ms1", "mp1", "reject")).status).toBe("rejected");
  fetcher.mockImplementation(offline);
  expect(await sync.location(page)).toEqual([match]);
  fetcher.mockImplementation(() => reply({ status: "accepted", revision: 1 }));
  expect((await sync.decide("ms1", "mp1", "accept")).revision).toBe(1);
});

test("按新站点刷新也会淘汰旧站点缓存的同一份详情", async () => {
  const sync = new MockSync(connection());
  const fetcher = vi.fn().mockImplementation(() => reply(full));
  vi.stubGlobal("fetch", fetcher);
  await sync.get("ms1");
  fetcher.mockImplementation(() => reply({ sets: [{ ...summary, revision: 2, sites: [{ host: "new.example.test" }] }] }));
  await sync.list("https://new.example.test/");
  fetcher.mockImplementation(offline);
  await expect(sync.get("ms1")).rejects.toMatchObject({ status: 0 });
  expect((await sync.list(page)).sets).toEqual([]);
});

test("保存只缓存提交瞬间的草稿，恢复和删除后清掉旧版", async () => {
  const sync = new MockSync(connection());
  const draft = structuredClone(data);
  const fetcher = vi.fn((input: string, init: RequestInit) => {
    if (input.endsWith("/revert")) {
      expect(JSON.parse(String(init.body))).toEqual({ revision: 1, baseRevision: 2 });
      return reply({ id: "ms1", space: "shop", revision: 3 });
    }
    if (init.method === "GET") return reply({ ...full, revision: 3 });
    if (init.method === "DELETE") {
      expect(JSON.parse(String(init.body))).toEqual({ baseRevision: 3 });
      return reply({ ok: true });
    }
    expect(init.method).toBe("PUT");
    expect(JSON.parse(String(init.body))).toEqual({ ...data, baseRevision: 1, note: "改名" });
    return reply({ id: "ms1", space: "shop", revision: 2 });
  });
  vi.stubGlobal("fetch", fetcher);
  const saving = sync.update("ms1", 1, draft, "改名");
  draft.content.scenes[0].label = "随后编辑的标题";
  expect((await saving).revision).toBe(2);
  const routes = fetcher.getMockImplementation()!;
  fetcher.mockImplementation(offline);
  expect((await sync.get("ms1", 2)).content).toEqual(data.content);
  fetcher.mockImplementation(routes);
  expect((await sync.revert("ms1", 1, 2)).revision).toBe(3);
  fetcher.mockImplementation(offline);
  await expect(sync.get("ms1")).rejects.toMatchObject({ status: 0 });
  fetcher.mockImplementation(() => reply({ ...full, revision: 3 }));
  await sync.get("ms1");
  fetcher.mockImplementation(routes);
  fetcher.mockClear();
  await expect(sync.remove("ms1", 2)).rejects.toMatchObject({ status: 409, revision: 3 });
  expect(fetcher.mock.calls.map(([, init]) => init.method)).toEqual(["GET"]);
  await sync.remove("ms1", 3);
  expect(fetcher.mock.calls.map(([, init]) => init.method)).toEqual(["GET", "GET", "DELETE"]);
  fetcher.mockImplementation(offline);
  expect((await sync.list(page)).sets).toEqual([]);
});
