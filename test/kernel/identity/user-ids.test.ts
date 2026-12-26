import { rmSync } from "node:fs";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { App } from "../../../src/core/app.ts";
import { createSpace, getSpace, listSpaces } from "../../../src/core/spaces.ts";
import { accessibleSpaces, createUser, findUser, personalSpaceId } from "../../../src/core/users.ts";
import { testApp } from "../../helpers.ts";

let app: App;
beforeEach(async () => { app = await testApp(); });
afterEach(() => { app.db.close(); rmSync(app.home, { recursive: true, force: true }); });

it("新成员有邮箱时用邮箱前缀做 ID，重名加序号；没有邮箱时照旧用名字", async () => {
  expect((await createUser(app, { name: "小王", email: "Xiao.Wang@example.test" })).id).toBe("xiao-wang");
  expect((await createUser(app, { name: "另一个小王", email: "xiao.wang@other.test" })).id).toBe("xiao-wang-2");
  expect((await createUser(app, { name: "Li Lei" })).id).toBe("li-lei");
  expect((await createUser(app, { name: "小李" })).id).toMatch(/^u[a-z0-9]+$/);
  // An explicit id still wins over the email.
  expect((await createUser(app, { name: "小周", id: "zhou", email: "someone@example.test" })).id).toBe("zhou");
});

it("个人空间的 ID 已被项目占用时自动换号，指定 ID 则拒绝，原空间不变", async () => {
  const project = await createSpace(app, { id: "personal-lin", name: "项目 A", kind: "project" });
  await expect(createUser(app, { id: "lin", name: "小林" })).rejects.toMatchObject({ status: 409 });
  expect(await findUser(app, "lin")).toBeNull();
  const u = await createUser(app, { name: "小林", email: "lin@example.test" });
  expect(u.id).toBe("lin-2");
  expect(await accessibleSpaces(app, u.id)).toEqual(["personal-lin-2"]);
  expect(await getSpace(app, project.id)).toEqual(project);
});

it("同时登记同名成员会分开编号，长名字也能放下个人空间前缀和序号", async () => {
  const name = "a".repeat(68) + "-long";
  const users = await Promise.all([createUser(app, { name }), createUser(app, { name })]);
  expect(users.map(u => u.id).sort()).toEqual(["a".repeat(68) + "-2", "a".repeat(68) + "-lo"]);
  for (const u of users) {
    const personal = personalSpaceId(u.id);
    expect((await getSpace(app, personal)).kind).toBe("personal");
    expect(await accessibleSpaces(app, u.id)).toEqual([personal]);
  }
});

it("指定的 ID 太长时不留下账号或截断的个人空间", async () => {
  const id = "a".repeat(72);
  const before = await listSpaces(app);
  await expect(createUser(app, { name: "小林", id })).rejects.toMatchObject({ status: 400 });
  expect(await findUser(app, id)).toBeNull();
  expect(await listSpaces(app)).toEqual(before);
});
