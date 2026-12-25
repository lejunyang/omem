import { afterAll, afterEach, describe, expect, it } from "vitest";
import { testApp } from "../../../helpers.ts";
import { boot } from "../../../../src/main.ts";
import { stopWorker } from "../../../../src/kernel/agent/run/runs.ts";
import { one } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../../src/core/users.ts";
import { ROUTE_RULES } from "../../../../src/kernel/identity/routes.ts";

afterEach(() => new Promise<void>(r => setImmediate(r)));

describe("全库的只读接口与换全库时的读者数", async () => {
  const fixture = await testApp();
  const home = fixture.home;
  fixture.db.close();
  const { app, server } = await boot(home, { port: 0, quiet: true, background: false });
  stopWorker();
  afterAll(async () => { await server.close(); stopWorker(); app.db.close(); });

  await createUser(app, { id: "wang", name: "小王" });
  await createUser(app, { id: "lin", name: "小林" });
  await createUser(app, { id: "zhao", name: "小赵", role: "observer" });
  await createSpace(app, { id: "library", name: "团队知识" });
  await createSpace(app, { id: "kb2", name: "知识库二" });
  await createSpace(app, { id: "mall", name: "示例商城" });
  await addMember(app, "mall", "wang", "editor");
  await addMember(app, "library", "lin", "manager");
  const as = async (userId: string) => ({ authorization: `Bearer ${await createApiToken(app, userId, "test")}` });
  const library = async (userId: string) => server.inject({ url: "/api/proposals/library", headers: await as(userId) });
  const put = (librarySpace: string | null) => server.inject({ method: "PUT", url: "/api/settings", payload: { members: { librarySpace } } });

  it("登记为能看提议列表的人可读，和 GET /api/proposals 同一条规则", () => {
    expect(ROUTE_RULES["GET /api/proposals/library"]).toBe("self");
    expect(ROUTE_RULES["GET /api/proposals/library"]).toEqual(ROUTE_RULES["GET /api/proposals"]);
  });

  it("种类清单标出哪几种的全库是这个共享空间；技能的全库是技能库，不标", async () => {
    const kinds = (await server.inject({ url: "/api/proposal-kinds", headers: await as("wang") })).json<{ id: string; librarySpace: boolean }[]>();
    const flagged = kinds.filter(k => k.librarySpace).map(k => k.id).sort();
    expect(flagged).toEqual(["memory.promote", "metric.promote", "source.share", "wiki.promote"]);
    expect(kinds.filter(k => k.id.startsWith("skill.")).every(k => k.librarySpace === false)).toBe(true);
  });

  it("没配时只说没配；配了给共享空间的 id 和名字，不带空间里的东西", async () => {
    for (const user of ["wang", "zhao"]) {
      const r = await library(user);
      expect(r.statusCode).toBe(200);
      expect(r.json()).toEqual({ configured: false });
    }
    expect((await server.inject({ url: "/api/proposals/library" })).statusCode).toBe(200);
    expect((await put("library")).statusCode).toBe(200);
    for (const user of ["wang", "zhao"]) expect((await library(user)).json()).toEqual({ configured: true, spaceId: "library", name: "团队知识" });
  });

  it("换全库空间时回答旧空间还剩几个读者，不收回；第一次指定和没换时不带这一项", async () => {
    // Set in the case above: wang, zhao and the owner's own account are readers of 团队知识, lin stays its manager.
    const readers = Number((await one<{ n: number }>(app.db, "select count(*) n from space_members where space_id='library' and role='reader'"))!.n);
    expect(readers).toBeGreaterThanOrEqual(2);
    const moved = await put("kb2");
    expect(moved.statusCode).toBe(200);
    expect(moved.json().formerLibrary).toEqual({ spaceId: "library", name: "团队知识", readers });
    expect(await one(app.db, "select role from space_members where space_id='library' and user_id='wang'")).toEqual({ role: "reader" });
    expect((await library("wang")).json()).toMatchObject({ configured: true, spaceId: "kb2", name: "知识库二" });
    const same = await put("kb2");
    expect(same.statusCode).toBe(200);
    expect(same.json().formerLibrary).toBeUndefined();
    const cleared = await put(null);
    expect(cleared.json().formerLibrary).toMatchObject({ spaceId: "kb2", name: "知识库二" });
    expect((await library("wang")).json()).toEqual({ configured: false });
    const first = await put("library");
    expect(first.json().formerLibrary).toBeUndefined();
  });
});
