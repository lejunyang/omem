import { afterAll, afterEach, describe, expect, it } from "vitest";
import { testApp } from "../../../helpers.ts";
import { boot } from "../../../../src/main.ts";
import { stopWorker } from "../../../../src/kernel/agent/run/runs.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { accessibleSpaces, addMember, createApiToken, createUser, personalSpaceId, setUserRole } from "../../../../src/core/users.ts";
import { saveRole } from "../../../../src/kernel/identity/permissions.ts";
import { libraryTarget } from "../../../../src/kernel/proposals/library-target.ts";

afterEach(() => new Promise<void>(r => setImmediate(r)));

describe("全库空间经设置接口指定", async () => {
  const fixture = testApp();
  const home = fixture.home;
  fixture.db.close();
  const { app, server } = await boot(home, { port: 0, quiet: true, background: false });
  stopWorker();
  afterAll(async () => { await server.close(); stopWorker(); app.db.close(); });

  createUser(app, { id: "wang", name: "小王" });
  createUser(app, { id: "lin", name: "小林" });
  createSpace(app, { id: "library", name: "团队知识" });
  createSpace(app, { id: "mall", name: "示例商城" });
  createSpace(app, { id: "wt", name: "交办", kind: "worktree" });
  addMember(app, "library", "lin", "manager");
  const put = (librarySpace: string | null, userId?: string) => server.inject({ method: "PUT", url: "/api/settings", payload: { members: { librarySpace } },
    headers: userId ? { authorization: `Bearer ${createApiToken(app, userId, "test")}` } : {} });
  const patchUser = (id: string, body: Record<string, unknown>) => server.inject({ method: "PATCH", url: `/api/users/${id}`, payload: body });
  const roleIn = (spaceId: string, userId: string) =>
    all<{ role: string }>(app.db, "select role from space_members where space_id=? and user_id=?", spaceId, userId)[0]?.role ?? null;

  it("个人空间、不存在的空间、交办工作区返回 400，配置保持未设", async () => {
    for (const id of [personalSpaceId("wang"), "missing", "wt"]) {
      const r = await put(id);
      expect(r.statusCode, id).toBe(400);
      expect(r.json().error ?? r.body).toMatch(/个人空间|空间不存在|工作区/);
    }
    expect(app.config.members.librarySpace).toBeUndefined();
    expect(libraryTarget(app)).toBeNull();
    expect(roleIn("library", "wang")).toBeNull();
  });

  it("只有设置管理者能改：能改成员设置但没有 settings.manage 的人 403", async () => {
    const role = saveRole(app, { id: "member-settings", name: "成员设置", scope: "global", permissions: ["settings.members.view", "settings.members.edit"] });
    createUser(app, { id: "sun", name: "小孙" });
    setUserRole(app, "sun", role.id);
    const refused = await put("library", "sun");
    expect(refused.statusCode).toBe(403);
    expect(refused.body).toMatch(/只有能管理设置的人可以指定全库/);
    expect(libraryTarget(app)).toBeNull();
  });

  it("保存后活跃成员都成了读者，原管理者不变；停用读不到、恢复后能读；换空间旧行保留", async () => {
    const before = accessibleSpaces(app, "wang")!;
    expect((await patchUser("lin", { disabled: true })).statusCode).toBe(200);
    expect((await put("library")).statusCode).toBe(200);
    expect(libraryTarget(app)).toEqual({ spaceId: "library" });
    expect(roleIn("library", "wang")).toBe("reader");
    expect(roleIn("library", "lin")).toBe("manager");
    expect(accessibleSpaces(app, "wang")!.sort()).toEqual([...before, "library"].sort());

    createUser(app, { id: "chen", name: "小陈" });
    expect((await patchUser("chen", { disabled: true })).statusCode).toBe(200);
    expect(accessibleSpaces(app, "chen")).not.toContain("library");
    // Taken out while disabled; enabling again through the members page grants it back.
    run(app.db, "delete from space_members where space_id='library' and user_id='chen'");
    expect((await patchUser("chen", { disabled: false })).statusCode).toBe(200);
    expect(roleIn("library", "chen")).toBe("reader");
    expect(accessibleSpaces(app, "chen")).toContain("library");
    expect((await patchUser("lin", { disabled: false })).statusCode).toBe(200);
    expect(roleIn("library", "lin")).toBe("manager");

    expect((await put("mall")).statusCode).toBe(200);
    expect(roleIn("mall", "wang")).toBe("reader");
    expect(roleIn("library", "wang")).toBe("reader");
    expect((await put(null)).statusCode).toBe(200);
    expect(libraryTarget(app)).toBeNull();
    expect(roleIn("mall", "wang")).toBe("reader");
  });
});
