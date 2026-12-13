import { afterEach, expect, it } from "vitest";
import { createAsk, getAsk } from "../../src/kernel/asks/asks.ts";
import { saveRole } from "../../src/kernel/identity/permissions.ts";
import { all, run } from "../../src/core/db.ts";
import { serviceAccount } from "../../src/kernel/peers/federation.ts";
import { createSpace } from "../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, personalSpaceId, removeMember, updateUser } from "../../src/core/users.ts";
import { decisionMakers } from "../../src/kernel/identity/decisions.ts";
import { askEventFor } from "../../src/kernel/asks/recipients.ts";
import { startServer } from "../../src/app/http/server.ts";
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

it("提问必须写明收件人或决定权，漏传和空值都不落库", () => {
  const app = setup();
  // @ts-expect-error 旧入口未给收件人时也不能转交给本人。
  expect(() => createAsk(app, { runId: null, question: "谁来确认" })).toThrow(/收件人/);
  expect(() => createAsk(app, { runId: null, userId: " ", question: "谁来确认" })).toThrow(/收件人/);
  expect(all(app.db, "select id from asks")).toHaveLength(0);
});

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

it("同一张卡可以指定多位管理者，网页答卡时取原名单和当前权限的交集", async () => {
  const app = setup();
  addMember(app, "shop", "member", "manager");
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const ask = createAsk(app, { runId: null, question: "是否采纳", userId: "manager", decision: { action: "space.manage", spaceId: "shop" } });
    expect(ask.answerers?.slice().sort()).toEqual(["manager", "member"]);
    const otherRecipients = () => all(app.db, "select user_id from ask_other_recipients where ask_id=?", ask.id);
    expect(otherRecipients()).toEqual([{ user_id: "member" }]);
    expect(askEventFor(app, ask.id, "member")).toBe(true);
    expect(askEventFor(app, ask.id, "owner")).toBe(false);
    const auth = (id: string) => ({ authorization: "Bearer " + createApiToken(app, id) });
    const answer = (id: string) => server.inject({ method: "POST", url: `/api/asks/${ask.id}/answer`, headers: auth(id), payload: { text: "同意", by: "manager" } });
    const listed = await server.inject({ method: "GET", url: "/api/asks?status=pending", headers: auth("member") });
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json()).toContainEqual(expect.objectContaining({ id: ask.id }));
    expect((await server.inject({ method: "GET", url: `/api/asks/${ask.id}`, headers: auth("member") })).statusCode).toBe(200);
    removeMember(app, "shop", "manager");
    expect(askEventFor(app, ask.id, "manager")).toBe(false);
    expect((await answer("manager")).statusCode).toBe(404);
    createUser(app, { id: "later", name: "继任者" });
    addMember(app, "shop", "later", "manager");
    expect((await answer("later")).statusCode).toBe(404);
    expect((await answer("owner")).statusCode).toBe(404);
    expect(getAsk(app, ask.id).status).toBe("pending");
    expect((await answer("member")).statusCode).toBe(200);
    expect(getAsk(app, ask.id)).toMatchObject({ status: "answered", answeredBy: "member" });
    expect((await answer("member")).statusCode).toBe(409);
    expect(() => createAsk(app, { userId: "owner", runId: null, question: "确认", context: { answerPolicy: { users: ["member"] } } })).toThrow(/宿主/);
    run(app.db, "delete from asks where id=?", ask.id);
    expect(otherRecipients()).toEqual([]);
  } finally { await server.close(); }
});
