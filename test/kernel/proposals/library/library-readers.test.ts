import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { testApp } from "../../../helpers.ts";
import { boot } from "../../../../src/main.ts";
import { stopWorker } from "../../../../src/kernel/agent/run/runs.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createSpace, findSpace, setSpaceParent } from "../../../../src/core/spaces.ts";
import { accessibleSpaces, addMember, createApiToken, createUser, personalSpaceId, setUserRole } from "../../../../src/core/users.ts";
import { saveRole } from "../../../../src/kernel/identity/permissions.ts";
import { libraryTarget } from "../../../../src/kernel/proposals/library-target.ts";

afterEach(() => new Promise<void>(r => setImmediate(r)));

describe("全库空间经设置接口指定", async () => {
  const fixture = await testApp();
  const home = fixture.home;
  fixture.db.close();
  const { app, server } = await boot(home, { port: 0, quiet: true, background: false });
  stopWorker();
  afterAll(async () => { await server.close(); stopWorker(); app.db.close(); });

  await createUser(app, { id: "wang", name: "小王" });
  await createUser(app, { id: "lin", name: "小林" });
  await createSpace(app, { id: "library", name: "团队知识" });
  await createSpace(app, { id: "mall", name: "示例商城" });
  await createSpace(app, { id: "wt", name: "交办", kind: "worktree" });
  await addMember(app, "library", "lin", "manager");
  const put = async (librarySpace: string | null, userId?: string) => server.inject({ method: "PUT", url: "/api/settings", payload: { members: { librarySpace } },
    headers: userId ? { authorization: `Bearer ${await createApiToken(app, userId, "test")}` } : {} });
  const patchUser = (id: string, body: Record<string, unknown>) => server.inject({ method: "PATCH", url: `/api/users/${id}`, payload: body });
  const roleIn = async (spaceId: string, userId: string) =>
    (await all<{ role: string }>(app.db, "select role from space_members where space_id=? and user_id=?", spaceId, userId))[0]?.role ?? null;

  it("个人空间、不存在的空间、交办工作区返回 400，配置保持未设", async () => {
    for (const id of [personalSpaceId("wang"), "missing", "wt"]) {
      const r = await put(id);
      expect(r.statusCode, id).toBe(400);
      expect(r.json().error ?? r.body).toMatch(/个人空间|空间不存在|工作区/);
    }
    expect(app.config.members.librarySpace).toBeUndefined();
    expect(await libraryTarget(app)).toBeNull();
    expect(await roleIn("library", "wang")).toBeNull();
  });

  it("只有设置管理者能改：能改成员设置但没有 settings.manage 的人 403", async () => {
    const role = await saveRole(app, { id: "member-settings", name: "成员设置", scope: "global", permissions: ["settings.members.view", "settings.members.edit"] });
    await createUser(app, { id: "sun", name: "小孙" });
    await setUserRole(app, "sun", role.id);
    const refused = await put("library", "sun");
    expect(refused.statusCode).toBe(403);
    expect(refused.body).toMatch(/只有能管理设置的人可以指定全库/);
    expect(await libraryTarget(app)).toBeNull();
  });

  it("保存后活跃成员都成了读者，原管理者不变；停用读不到、恢复后能读；换空间旧行保留", async () => {
    const before = (await accessibleSpaces(app, "wang"))!;
    expect((await patchUser("lin", { disabled: true })).statusCode).toBe(200);
    expect((await put("library")).statusCode).toBe(200);
    expect(await libraryTarget(app)).toEqual({ spaceId: "library" });
    expect(await roleIn("library", "wang")).toBe("reader");
    expect(await roleIn("library", "lin")).toBe("manager");
    expect((await accessibleSpaces(app, "wang"))!.sort()).toEqual([...before, "library"].sort());

    await createUser(app, { id: "chen", name: "小陈" });
    expect((await patchUser("chen", { disabled: true })).statusCode).toBe(200);
    expect(await accessibleSpaces(app, "chen")).not.toContain("library");
    // Taken out while disabled; enabling again through the members page grants it back.
    await run(app.db, "delete from space_members where space_id='library' and user_id='chen'");
    expect((await patchUser("chen", { disabled: false })).statusCode).toBe(200);
    expect(await roleIn("library", "chen")).toBe("reader");
    expect(await accessibleSpaces(app, "chen")).toContain("library");
    expect((await patchUser("lin", { disabled: false })).statusCode).toBe(200);
    expect(await roleIn("library", "lin")).toBe("manager");

    expect((await put("mall")).statusCode).toBe(200);
    expect(await roleIn("mall", "wang")).toBe("reader");
    expect(await roleIn("library", "wang")).toBe("reader");
    expect((await put(null)).statusCode).toBe(200);
    expect(await libraryTarget(app)).toBeNull();
    expect(await roleIn("mall", "wang")).toBe("reader");
  });

  it("配置全库后再把仓库挂到全库空间下被拒绝，普通成员读不到仓库；换掉全库后照常能挂", async () => {
    mkdirSync(join(home, "library-repo"), { recursive: true });
    await createSpace(app, { id: "library-repo", name: "团队知识前端", kind: "repo", rootPath: join(home, "library-repo") });
    expect((await put("library")).statusCode).toBe(200);
    const before = (await accessibleSpaces(app, "wang"))!;
    expect(before).toContain("library");

    await expect(() => setSpaceParent(app, "library-repo", "library")).rejects.toThrow(/全库对应的共享空间/);
    expect((await findSpace(app, "library-repo"))!.parentId).toBeNull();
    expect((await accessibleSpaces(app, "wang"))!.sort()).toEqual([...before].sort());
    expect(await accessibleSpaces(app, "wang")).not.toContain("library-repo");

    // Other business spaces take repositories as before; with no library space the old one does too.
    expect((await setSpaceParent(app, "library-repo", "mall")).parentId).toBe("mall");
    expect((await setSpaceParent(app, "library-repo", null)).parentId).toBeNull();
    expect((await put(null)).statusCode).toBe(200);
    expect((await setSpaceParent(app, "library-repo", "library")).parentId).toBe("library");
  });

  it("在全库空间里添加仓库先被拒绝，不留空间和目录；换掉全库后同名照常能建", async () => {
    // The previous case left a repository under "library"; a fresh team space without one.
    await createSpace(app, { id: "shop", name: "示例商城运营" });
    mkdirSync(join(home, "shop-web"), { recursive: true });
    expect((await put("shop")).statusCode).toBe(200);
    const add = (payload: Record<string, unknown>) => server.inject({ method: "POST", url: "/api/spaces", payload });

    // The space page's 添加仓库: a local directory, and a new empty repository.
    const local = await add({ id: "shop-web", name: "示例商城前端", kind: "repo", rootPath: join(home, "shop-web"), parent: "shop" });
    expect(local.statusCode).toBe(400);
    expect(local.body).toMatch(/全库对应的共享空间/);
    const created = await add({ id: "shop-app", name: "示例商城小程序", init: true, parent: "shop" });
    expect(created.statusCode).toBe(400);
    expect(await findSpace(app, "shop-web")).toBeNull();
    expect(await findSpace(app, "shop-app")).toBeNull();
    expect(existsSync(join(home, "repos", "shop-app"))).toBe(false);
    await expect(() => createSpace(app, { id: "shop-web", name: "示例商城前端", kind: "repo", rootPath: join(home, "shop-web"), parentId: "shop" })).rejects.toThrow(/全库对应的共享空间/);
    expect(await findSpace(app, "shop-web")).toBeNull();

    expect((await put("mall")).statusCode).toBe(200);
    const again = await add({ id: "shop-web", name: "示例商城前端", kind: "repo", rootPath: join(home, "shop-web"), parent: "shop" });
    expect(again.statusCode, again.body).toBe(200);
    expect((await findSpace(app, "shop-web"))!.parentId).toBe("shop");
    const init = await add({ id: "shop-app", name: "示例商城小程序", init: true, parent: "shop" });
    expect(init.statusCode, init.body).toBe(200);
    expect((await findSpace(app, "shop-app"))!.parentId).toBe("shop");
    expect((await put(null)).statusCode).toBe(200);
  });

  it("只有 settings.manage、没有成员设置权的人能指定全库，但改其他成员设置仍 403", async () => {
    const role = await saveRole(app, { id: "settings-only", name: "设置管理", scope: "global", permissions: ["settings.manage"] });
    await createUser(app, { id: "zhou", name: "小周" });
    await setUserRole(app, "zhou", role.id);
    const token = await createApiToken(app, "zhou", "test");
    const as = (members: Record<string, unknown>) => server.inject({ method: "PUT", url: "/api/settings", payload: { members }, headers: { authorization: `Bearer ${token}` } });

    const saved = await as({ librarySpace: "mall" });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(await libraryTarget(app)).toEqual({ spaceId: "mall" });
    expect(await roleIn("mall", "zhou")).toBe("reader");

    const other = await as({ ownerSeesPersonal: !app.config.members.ownerSeesPersonal });
    expect(other.statusCode).toBe(403);
    const both = await as({ librarySpace: null, ownerSeesPersonal: !app.config.members.ownerSeesPersonal });
    expect(both.statusCode).toBe(403);
    expect(await libraryTarget(app)).toEqual({ spaceId: "mall" });

    expect((await as({ librarySpace: null })).statusCode).toBe(200);
    expect(await libraryTarget(app)).toBeNull();
  });
});
