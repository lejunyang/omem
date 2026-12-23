import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace, getSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, linkIdentity } from "../../../../src/core/users.ts";
import { now } from "../../../../src/core/util.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { setChatSettings } from "../../../../src/kernel/agent/session/threads.ts";
import { registerChannel } from "../../../../src/kernel/channels/registry.ts";
import { can, saveRole } from "../../../../src/kernel/identity/permissions.ts";
import { closeVault } from "../../../../src/kernel/identity/vault.ts";
import { createHookSecret } from "../../../../src/kernel/modules/plugins/hooks/hooks.ts";
import { installDemo, reads, removeDemo, setStory, signIn, STORIES } from "../../../fixtures/demo-delivery.ts";
import { testApp } from "../../../helpers.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
let app: App, server: FastifyInstance;
beforeEach(async () => {
  app = testApp();
  await installDemo(app);
  createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  createUser(app, { id: "lead", name: "小周" }); addMember(app, "team", "lead", "manager");
  createUser(app, { id: "lin", name: "小林", email: "lin@example.com" }); addMember(app, "team", "lin", "editor");
  createUser(app, { id: "outsider", name: "成员甲" });
  server = await startServer(app, { port: 0, quiet: true });
});
afterEach(async () => {
  await server.close();
  removeDemo();
  await new Promise<void>(r => setImmediate(r));
  app.db.close();
  closeVault(app.home);
});
const as = (user: string) => ({ authorization: `Bearer ${createApiToken(app, user, "test")}` });
const call = (user: string, method: "GET" | "PUT" | "POST", url: string, payload?: object) => server.inject({ method, url: `/api/tracking/team${url}`, headers: as(user), ...(payload ? { payload } : {}) });

it("空间管理者设来源、分列和人的对应；编辑和空间外的人改不了、看不到设置", async () => {
  signIn(app, "lead");
  setStory(app, "S-1", { title: "列表页导出", assignee: { id: "xiaolin", name: "小林" }, stages: [{ id: "fe" }] });
  const source = { provider: STORIES, target: "shop", readBy: "lead" };
  for (const user of ["lin", "outsider"]) {
    expect((await call(user, "GET", "")).statusCode).toBe(403);
    expect((await call(user, "PUT", "", { columns: [] })).statusCode).toBe(403);
    expect((await call(user, "PUT", "/sources", source)).statusCode).toBe(403);
  }
  const { id } = (await call("lead", "PUT", "/sources", source)).json();
  expect((await call("lin", "POST", `/sources/${id}/pull`)).statusCode).toBe(403);
  expect((await call("lead", "POST", `/sources/${id}/pull`)).json()).toEqual({ ok: true });
  expect((await call("lead", "PUT", "/sources", { ...source, readBy: "lin" })).statusCode).toBe(400);

  const settings = (await call("lead", "GET", "")).json();
  expect(settings).toMatchObject({
    columns: [], people: {}, sources: [{ id, label: "需求单", target: "shop", enabled: true, items: 1, problem: null }],
    providers: [{ id: STORIES, readers: [{ id: "lead", name: "小周" }] }], unmatched: [{ plugin: "demoflow", id: "xiaolin", items: 1 }],
  });
  const saved = await call("lead", "PUT", "", { people: { demoflow: { xiaolin: "lin" } }, columns: [{ name: "在做", stages: ["研发"] }] });
  expect(saved.json()).toMatchObject({ people: { demoflow: { xiaolin: "lin" } }, unmatched: [] });
  expect(one(app.db, "select user_id from items where space_id='team'")).toEqual({ user_id: "lin" });
  expect((await call("lead", "PUT", "", { columns: [{ name: "other", stages: [] }] })).statusCode).toBe(400);
  // 本人在空间页保存别的设置，不会把这一块带回旧的。
  await server.inject({ method: "PATCH", url: "/api/spaces/team", payload: { settings: { tracking: { columns: [], people: {} }, autoLint: false } } });
  expect(getSpace(app, "team").settings).toMatchObject({ autoLint: false, tracking: { columns: [{ name: "在做" }] } });
});

it("总览：空间管理者和普通成员都看得到全部团队单子，打不开的标明；空间外的人 403", async () => {
  signIn(app, "lead");
  expect((await call("lin", "GET", "/overview")).json()).toMatchObject({ rows: [], hasSources: false });
  setStory(app, "S-1", { title: "甲", assignee: { id: "xiaolin", email: "lin@example.com" } }); setStory(app, "S-2", { title: "乙" });
  const { id } = (await call("lead", "PUT", "/sources", { provider: STORIES, target: "shop", readBy: "lead" })).json();
  await call("lead", "POST", `/sources/${id}/pull`);
  expect((await call("outsider", "GET", "/overview")).statusCode).toBe(403);
  const seen = async (user: string) => (await call(user, "GET", "/overview")).json().rows.map((r: { item: { title: string; canOpen: boolean } }) => [r.item.title, r.item.canOpen]).sort();
  expect(await seen("lin")).toEqual([["乙", false], ["甲", true]]);
  expect(await seen("lead")).toEqual([["乙", true], ["甲", false]]);
  const whole = (await server.inject("/api/tracking/team/overview")).json();
  expect(whole.hasSources).toBe(true);
  expect(whole.rows).toHaveLength(2);
  // 别的页面的入口：设了来源、他又进得去的空间。
  const tracked = async (user: string) => (await server.inject({ url: "/api/tracking/-/spaces", headers: as(user) })).json();
  expect(await tracked("lin")).toEqual([{ id: "team", name: "项目 A" }]);
  expect(await tracked("outsider")).toEqual([]);
});

it("tracking.manage 默认给空间管理者，自定义角色里也能勾", () => {
  saveRole(app, { id: "pm", name: "项目经理", scope: "space", permissions: ["space.read", "tracking.manage"] });
  addMember(app, "team", "outsider", "pm");
  expect(["lead", "lin", "outsider", "owner"].map(u => can(app, u, "tracking.manage", "team"))).toEqual([true, false, true, true]);
});

it("回调带来还没跟的单子：在订阅范围里的进来并马上读到，不在的不收", async () => {
  signIn(app, "lead");
  await call("lead", "PUT", "/sources", { provider: STORIES, target: "shop", readBy: "lead" });
  setStory(app, "S-9", { title: "新单子", stages: [{ id: "ui" }] });
  setStory(app, "X-1", { title: "别的项目", project: "other" });
  const secret = createHookSecret(app, "demoflow", "changed");
  const told = (key: string) => server.inject({ method: "POST", url: `/api/hooks/demoflow/changed/${secret}`, payload: { kind: "story", key } });
  expect((await told("S-9")).statusCode).toBe(200);
  expect((await told("X-1")).statusCode).toBe(200);
  expect(all(app.db, "select i.title, o.status from items i join item_materials m on m.item_id=i.id join flow_objects o on o.id=m.ref")).toEqual([{ title: "新单子", status: "active" }]);
  expect(reads(app).filter(r => Array.isArray(r.what)).map(r => r.what)).toEqual([["S-9"]]);
});

/** 飞书渠道的替身：机器人在 `groups` 这几个群里。 */
function fakeLark(groups: { id: string; name: string }[]) {
  const undo = registerChannel(app, { id: "lark", provider: "lark", label: "飞书", maxLength: 4000, caps: {}, send: async () => null, direct: () => null, groups: async () => groups });
  undos.push(undo);
}
const undos: (() => void)[] = [];
afterEach(() => { for (const undo of undos.splice(0)) undo(); });

it("推送到哪个群：主人能选机器人在的全部群；管理者只能选自己也在的和归到这个空间的，别的群看不到名字也存不进去", async () => {
  expect((await call("lead", "GET", "/chats")).json()).toBeNull();
  const groups = [{ id: "oc_mine", name: "项目 A 开发群" }, { id: "oc_space", name: "项目 A 需求群" }, { id: "oc_other", name: "别组的群" }];
  fakeLark(groups);
  linkIdentity(app, "lead", "lark", "ou_lead");
  run(app.db, "insert into lark_chat_members(chat_id,user_id,listed_at) values('oc_mine','lead',?)", now());
  setChatSettings(app, "lark", "oc_space", { spaceId: "team" });
  expect((await call("lin", "GET", "/chats")).statusCode).toBe(403);
  const options = async (user: string) => (await call(user, "GET", "/chats")).json();
  expect((await options("lead")).choices.map((c: { id: string }) => c.id).sort()).toEqual(["oc_mine", "oc_space"]);
  expect((await call("lead", "PUT", "", { report: { chatId: "oc_other" } })).statusCode).toBe(403);
  expect((await call("lead", "PUT", "", { report: { chatId: "oc_mine" } })).json().report).toEqual({ chatId: "oc_mine" });
  expect((await options("lead")).current).toEqual({ id: "oc_mine", state: "ok" });

  const owner = (method: "GET" | "PUT", url: string, payload?: object) => server.inject({ method, url: `/api/tracking/team${url}`, ...(payload ? { payload } : {}) });
  expect((await owner("GET", "/chats")).json().choices).toHaveLength(3);
  expect((await owner("PUT", "", { report: { chatId: "oc_other" } })).statusCode).toBe(200);
  expect((await options("lead")).current).toEqual({ id: "oc_other", state: "hidden" });
  expect((await call("lead", "GET", "/chats")).body).not.toContain("别组的群");
  // 机器人后来被移出。
  groups.splice(2, 1);
  expect((await options("lead")).current).toEqual({ id: "oc_other", state: "gone" });
});

it("最近的修改带前后的样子；没再改过的能撤回，写回去设置就回到之前", async () => {
  signIn(app, "lead");
  const source = { provider: STORIES, target: "shop", readBy: "lead" };
  await call("lead", "PUT", "/sources", source);
  await call("lead", "PUT", "", { columns: [{ name: "在做", stages: ["fe"] }] });
  await call("lead", "PUT", "", { columns: [{ name: "开发", stages: ["fe", "be"] }], people: { demoflow: { xiaolin: "lin" } } });
  const changes = async () => (await call("lead", "GET", "")).json().changes;
  const [last, first, added] = await changes();
  expect([last.undoable, first.undoable, added.undoable]).toEqual([true, false, true]);
  expect(last).toMatchObject({ kind: "settings", by: { id: "lead", name: "小周" }, before: { columns: [{ name: "在做", stages: ["fe"] }], people: {} } });
  expect(added).toMatchObject({ kind: "source", before: null, after: { ...source, enabled: true } });
  expect((await call("lead", "PUT", "", last.before)).json()).toMatchObject({ columns: [{ name: "在做", stages: ["fe"] }], people: {}, assigned: [] });
  expect((await changes()).map((c: { undoable: boolean }) => c.undoable)).toEqual([true, false, true, true]);
});
