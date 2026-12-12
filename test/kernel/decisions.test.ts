import { afterEach, expect, it } from "vitest";
import { saveRole } from "../../src/auth/permissions.ts";
import { serviceAccount } from "../../src/core/federation.ts";
import { createSpace } from "../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId, removeMember, updateUser } from "../../src/core/users.ts";
import { decisionMakers } from "../../src/kernel/identity/decisions.ts";
import { testApp } from "../helpers.ts";

const apps: ReturnType<typeof testApp>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });

function setup() {
  const app = testApp();
  apps.push(app);
  createUser(app, { id: "member", name: "成员" });
  createUser(app, { id: "manager", name: "空间管理者" });
  createSpace(app, { id: "shop", name: "项目 A" });
  addMember(app, "shop", "member", "editor");
  addMember(app, "shop", "manager", "manager");
  return app;
}

it("个人空间和连接只认主人，停用后不会转交空间管理者或实例管理员", () => {
  const app = setup();
  const identity = () => decisionMakers(app, { action: "identity.use", ownerId: "member" });
  const space = () => decisionMakers(app, { action: "space.manage", spaceId: personalSpaceId("member") });
  expect(identity()).toEqual(["member"]);
  expect(space()).toEqual(["member"]);
  expect(decisionMakers(app, { action: "identity.use", ownerId: serviceAccount(app, "设备") })).toEqual([]);
  updateUser(app, "member", { disabled: true });
  expect(identity()).toEqual([]);
  expect(space()).toEqual([]);
  expect(decisionMakers(app, { action: "identity.use", ownerId: "missing" })).toEqual([]);
});

it("先找空间和上级项目的管理者，没有时才找具备权限的实例管理员", () => {
  const app = setup();
  createUser(app, { id: "admin", name: "管理员", role: "admin" });
  createSpace(app, { id: "repo", kind: "repo", name: "仓库", parentId: "shop", rootPath: app.home });
  const managers = (spaceId: string) => decisionMakers(app, { action: "space.manage", spaceId }).sort();
  expect(managers("shop")).toEqual(["manager"]);
  expect(managers("repo")).toEqual(["manager"]);
  saveRole(app, { id: "project-admin", name: "项目管理", scope: "space", permissions: ["space.read", "space.manage"] });
  addMember(app, "shop", "member", "project-admin");
  expect(managers("repo")).toEqual(["manager", "member"]);
  removeMember(app, "shop", "manager");
  expect(managers("shop")).toEqual(["member"]);
  removeMember(app, "shop", "member");
  expect(managers("repo")).toEqual(["admin", "owner"]);
  expect(managers("missing")).toEqual([]);
  expect(decisionMakers(app, { action: "settings.manage" })).toEqual(["owner"]);
  expect(decisionMakers(app, { action: "agents.manage" }).sort()).toEqual(["admin", "owner"]);
});
