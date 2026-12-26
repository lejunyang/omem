import { afterEach, expect, it } from "vitest";
import { createAsk, getAsk } from "../../src/kernel/asks/asks.ts";
import { saveRole } from "../../src/kernel/identity/permissions.ts";
import { all, one, run } from "../../src/core/db.ts";
import { serviceAccount } from "../../src/kernel/peers/federation.ts";
import { createSpace } from "../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, personalSpaceId, removeMember, updateUser } from "../../src/core/users.ts";
import { decisionMakers } from "../../src/kernel/identity/decisions.ts";
import { askEventFor, requireAnswerer } from "../../src/kernel/asks/recipients.ts";
import { startServer } from "../../src/app/http/server.ts";
import { testApp } from "../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });

async function setup() {
  const app = await testApp();
  apps.push(app);
  await createUser(app, { id: "member", name: "成员" });
  await createUser(app, { id: "manager", name: "空间管理者" });
  await createSpace(app, { id: "shop", name: "项目 A" });
  await addMember(app, "shop", "member", "editor");
  await addMember(app, "shop", "manager", "manager");
  return app;
}

it("提问必须写明收件人或决定权，漏传和空值都不落库", async () => {
  const app = await setup();
  // @ts-expect-error 旧入口未给收件人时也不能转交给本人。
  await expect(() => createAsk(app, { runId: null, question: "谁来确认" })).rejects.toThrow(/收件人/);
  await expect(() => createAsk(app, { runId: null, userId: " ", question: "谁来确认" })).rejects.toThrow(/收件人/);
  expect(await all(app.db, "select id from asks")).toHaveLength(0);
});

it("个人空间和连接只认主人，停用后不会转交空间管理者或实例管理员", async () => {
  const app = await setup();
  const identity = () => decisionMakers(app, { action: "identity.use", ownerId: "member" });
  const space = () => decisionMakers(app, { action: "space.manage", spaceId: personalSpaceId("member") });
  expect(await identity()).toEqual(["member"]);
  expect(await space()).toEqual(["member"]);
  expect(await decisionMakers(app, { action: "identity.use", ownerId: await serviceAccount(app, "设备") })).toEqual([]);
  await updateUser(app, "member", { disabled: true });
  expect(await identity()).toEqual([]);
  expect(await space()).toEqual([]);
  expect(await decisionMakers(app, { action: "identity.use", ownerId: "missing" })).toEqual([]);
});

it("先找空间和上级项目的管理者，没有时才找具备权限的实例管理员", async () => {
  const app = await setup();
  await createUser(app, { id: "admin", name: "管理员", role: "admin" });
  await createSpace(app, { id: "repo", kind: "repo", name: "仓库", parentId: "shop", rootPath: app.home });
  const managers = async (spaceId: string) => (await decisionMakers(app, { action: "space.manage", spaceId })).sort();
  expect(await managers("shop")).toEqual(["manager"]);
  expect(await managers("repo")).toEqual(["manager"]);
  await saveRole(app, { id: "project-admin", name: "项目管理", scope: "space", permissions: ["space.read", "space.manage"] });
  await addMember(app, "shop", "member", "project-admin");
  expect(await managers("repo")).toEqual(["manager", "member"]);
  await removeMember(app, "shop", "manager");
  expect(await managers("shop")).toEqual(["member"]);
  await removeMember(app, "shop", "member");
  expect(await managers("repo")).toEqual(["admin", "owner"]);
  expect(await managers("missing")).toEqual([]);
  expect(await decisionMakers(app, { action: "settings.manage" })).toEqual(["owner"]);
  expect((await decisionMakers(app, { action: "agents.manage" })).sort()).toEqual(["admin", "owner"]);
});

it("同一张卡可以指定多位管理者，网页答卡时取原名单和当前权限的交集", async () => {
  const app = await setup();
  await addMember(app, "shop", "member", "manager");
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const ask = await createAsk(app, { runId: null, question: "是否采纳", userId: "manager", decision: { action: "space.manage", spaceId: "shop" } });
    expect(ask.answerers?.slice().sort()).toEqual(["manager", "member"]);
    const otherRecipients = () => all(app.db, "select user_id from ask_other_recipients where ask_id=?", ask.id);
    expect(await otherRecipients()).toEqual([{ user_id: "member" }]);
    expect(await askEventFor(app, ask.id, "member")).toBe(true);
    expect(await askEventFor(app, ask.id, "owner")).toBe(false);
    const auth = async (id: string) => ({ authorization: "Bearer " + await createApiToken(app, id) });
    const answer = async (id: string) => server.inject({ method: "POST", url: `/api/asks/${ask.id}/answer`, headers: await auth(id), payload: { text: "同意", by: "manager" } });
    const listed = await server.inject({ method: "GET", url: "/api/asks?status=pending", headers: await auth("member") });
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json()).toContainEqual(expect.objectContaining({ id: ask.id }));
    expect((await server.inject({ method: "GET", url: `/api/asks/${ask.id}`, headers: await auth("member") })).statusCode).toBe(200);
    await removeMember(app, "shop", "manager");
    expect(await askEventFor(app, ask.id, "manager")).toBe(false);
    expect((await answer("manager")).statusCode).toBe(404);
    await createUser(app, { id: "later", name: "继任者" });
    await addMember(app, "shop", "later", "manager");
    expect((await answer("later")).statusCode).toBe(404);
    expect((await answer("owner")).statusCode).toBe(404);
    expect((await getAsk(app, ask.id)).status).toBe("pending");
    expect((await answer("member")).statusCode).toBe(200);
    expect(await getAsk(app, ask.id)).toMatchObject({ status: "answered", answeredBy: "member" });
    expect((await answer("member")).statusCode).toBe(409);
    await expect(() => createAsk(app, { userId: "owner", runId: null, question: "确认", context: { answerPolicy: { users: ["member"] } } })).rejects.toThrow(/宿主/);
    await run(app.db, "delete from asks where id=?", ask.id);
    expect(await otherRecipients()).toEqual([]);
  } finally { await server.close(); }
});

it("能力决定找当前在这个空间或全局有这项能力的在用真人，观察者和停用的人不算", async () => {
  const app = await setup();
  await createUser(app, { id: "admin", name: "管理员", role: "admin" });
  await createUser(app, { id: "watcher", name: "观察者", role: "observer" });
  await addMember(app, "shop", "watcher", "reader");
  await createSpace(app, { id: "other", name: "项目 B" });
  const holders = async (capability: "items.edit" | "items.view" | "rules.edit", spaceId: string | null) =>
    (await decisionMakers(app, { action: "capability", capability, spaceId })).sort();
  // 空间编辑者有改事项的能力，只读成员和别的空间的人没有；实例管理员按全局授权也有。
  expect(await holders("items.edit", "shop")).toEqual(["admin", "manager", "member", "owner"]);
  expect(await holders("items.edit", "other")).toEqual(["admin", "owner"]);
  // 观察者即使能读也不当决定人。
  expect(await holders("items.view", "shop")).not.toContain("watcher");
  expect(await holders("rules.edit", null)).toEqual(["admin", "owner"]);
  await updateUser(app, "member", { disabled: true });
  expect(await holders("items.edit", "shop")).toEqual(["admin", "manager", "owner"]);
  await removeMember(app, "shop", "manager");
  expect(await holders("items.edit", "shop")).toEqual(["admin", "owner"]);
});

it("资源主人决定只认主人本人，停用或是观察者时返回空名单，不落到管理员", async () => {
  const app = await setup();
  await createUser(app, { id: "admin", name: "管理员", role: "admin" });
  await createUser(app, { id: "watcher", name: "观察者", role: "observer" });
  const owners = (ownerId: string) => decisionMakers(app, { action: "resource.decide", ownerId });
  expect(await owners("member")).toEqual(["member"]);
  expect(await owners("watcher")).toEqual([]);
  expect(await owners("missing")).toEqual([]);
  expect(await owners(await serviceAccount(app, "设备"))).toEqual([]);
  await updateUser(app, "member", { disabled: true });
  expect(await owners("member")).toEqual([]);
  // 旧卡按原名单校验：主人停用后，管理员不能借这张卡回答。
  await updateUser(app, "member", { disabled: false });
  const ask = await createAsk(app, { runId: null, question: "要不要并入", decision: { action: "resource.decide", ownerId: "member" }, context: { noCard: true } });
  expect(ask).toMatchObject({ userId: "member", answerers: ["member"] });
  expect(await askEventFor(app, ask.id, "admin")).toBe(false);
  const context = JSON.parse((await one<{ context: string }>(app.db, "select context from asks where id=?", ask.id))!.context);
  await expect((() => requireAnswerer(app, context, "member"))()).resolves.not.toThrow();
  await expect(() => requireAnswerer(app, context, "admin")).rejects.toThrow(/名单/);
  await updateUser(app, "member", { disabled: true });
  await expect(() => requireAnswerer(app, context, "member")).rejects.toThrow(/名单/);
});
