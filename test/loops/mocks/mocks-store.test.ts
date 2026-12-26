import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startServer } from "../../../src/app/http/server.ts";
import { testApp } from "../../helpers.ts";
import { addMember, createApiToken, createUser } from "../../../src/core/users.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { getMockSet, listMockSets, mockRevisions, saveMockSet } from "../../../src/loops/mocks/store.ts";

const data = { name: "测试集", repo: null, sites: [{ host: "demo.example.test" }],
  content: { interfaces: [], dimensions: [], switches: [], flows: [], scenes: [] } };

describe("Mock 集存取", async () => {
  const app = await testApp();
  let server: Awaited<ReturnType<typeof startServer>>;
  let token: string;
  beforeAll(async () => {
    await createSpace(app, { id: "demo", name: "示例" });
    await createUser(app, { id: "reader", name: "用户" });
    await addMember(app, "demo", "reader", "reader");
    token = await createApiToken(app, "reader", "test");
    server = await startServer(app, { port: 0, quiet: true });
  });
  afterAll(async () => { await server.close(); app.db.close(); });

  it("整份恢复、并发保存和保留最近的 50 版", async () => {
    const { id } = (await server.inject({ method: "POST", url: "/api/mocks", payload: { ...data, space: "demo" } })).json();
    const url = "/api/mocks/" + id;
    const update = { method: "PUT" as const, url, payload: { ...data, name: "修改", baseRevision: 1 } };
    expect((await server.inject(update)).json()).toMatchObject({ revision: 2 });
    const conflict = await server.inject(update);
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toMatchObject({ revision: 2 });
    expect((await server.inject({ method: "POST", url: url + "/revert", payload: { revision: 1, baseRevision: 2 } })).json()).toMatchObject({ revision: 3 });
    expect((await getMockSet(app, id)).name).toBe(data.name);
    for (let baseRevision = 3; baseRevision < 54; baseRevision++)
      await saveMockSet(app, data, { id, baseRevision, user: "owner", space: "demo", note: "调整" });
    const revisions = (await server.inject({ url: url + "/revisions" })).json().revisions;
    expect(revisions).toHaveLength(50);
    expect(revisions[49]).toMatchObject({ revision: 5, note: "调整", updatedBy: "owner" });
    expect((await server.inject({ method: "DELETE", url })).statusCode).toBe(200);
    expect((await server.inject({ url })).statusCode).toBe(404);
  });

  it("按主机和路径匹配，在 SQL 里筛选可见空间，列表只带概要", async () => {
    const make = async (space: string, sites: typeof data.sites) =>
      (await saveMockSet(app, { ...data, sites }, { space, baseRevision: 0, user: "owner", note: "建集" })).id;
    const exact = await make("demo", data.sites);
    const nested = (await saveMockSet(app, { ...data, sites: [{ host: "*.example.test", pathPrefix: "/orders" }] },
      { space: "demo", baseRevision: 0, user: "owner", note: "建集" })).id;
    const hidden = await make("personal", data.sites);
    const headers = { authorization: "Bearer " + token };
    const visible = async (site: string, path: string) => (await server.inject({ url: "/api/mocks", query: { site, path }, headers })).json().sets;
    const matches = await visible("DEMO.example.test", "/orders/1");
    expect(matches.map((s: { id: string }) => s.id).sort()).toEqual([exact, nested].sort());
    expect(matches[0]).not.toHaveProperty("content");
    expect(await visible("example.test", "/orders")).toEqual([]);
    expect(await visible("x.example.test", "/orders-other")).toEqual([]);
    expect(await visible("sub.x.example.test", "/orders")).toMatchObject([{ id: nested }]);
    expect((await server.inject({ url: "/api/mocks/" + hidden, headers })).statusCode).toBeGreaterThanOrEqual(400);
    expect((await server.inject({ method: "DELETE", url: "/api/mocks/" + exact, headers })).statusCode).toBe(403);
    expect((await listMockSets(app, { site: "demo.example.test" })).map(s => s.id)).toContain(hidden);
    expect(await mockRevisions(app, exact)).toHaveLength(1);
  });
});
