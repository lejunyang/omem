import { setTimeout } from "node:timers/promises";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { startServer } from "../../../../src/app/http/server.ts";
import { all } from "../../../../src/core/db.ts";
import { PERSONAL_RULE_LOCAL_DIR } from "../../../../src/core/local-state-paths.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, removeMember, OWNER, updateUser } from "../../../../src/core/users.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { createSession, SESSION_COOKIE } from "../../../../src/kernel/identity/login/sessions.ts";
import { listRules } from "../../../../src/loops/rules/store.ts";
import { testApp } from "../../../helpers.ts";

const project = "real-fixture", alice = "rule-alice", bob = "rule-bob", manager = "rule-manager";
const root = "/api/spaces/" + project + "/personal-rules";
const cleanups: (() => Promise<void>)[] = [];
type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
type Result = { status: number; body: any };
afterEach(async () => { for (const clean of cleanups.splice(0)) await clean(); });

async function setup() {
  const app = testApp();
  createSpace(app, { id: project, name: project, kind: "project" });
  for (const id of [alice, bob, manager]) {
    createUser(app, { id, name: id, role: "member" });
    addMember(app, project, id, id === manager ? "manager" : "editor");
  }
  addMember(app, project, OWNER, "manager");
  const a = upsertItem(app, undefined, { spaceId: project, userId: alice, title: "甲的虚构事项" }, "user");
  const b = upsertItem(app, undefined, { spaceId: project, userId: bob, title: "乙的虚构事项" }, "user");
  const candidate = upsertItem(app, undefined, { spaceId: project, userId: alice, title: "未采纳", status: "candidate" }, "agent");
  const token = Object.fromEntries([alice, bob, manager, OWNER].map(id => [id, createSession(app, id, { via: "synthetic" }).token]));
  let server: FastifyInstance | undefined;
  cleanups.push(async () => { await server?.close(); app.db.close(); rmSync(app.home, { recursive: true, force: true }); });
  server = await startServer(app, { port: 0, host: "127.0.0.1", quiet: true, secure: false });
  const ask = async (user: string | null, method: Method, path: string, payload?: Record<string, unknown>): Promise<Result> => {
    const response = await server!.inject({ method, url: path, payload,
      headers: { host: "localhost", origin: "http://localhost", ...(user ? { cookie: SESSION_COOKIE + "=" + token[user] } : {}) } });
    if (path.startsWith(root)) expect(response.headers["cache-control"]).toBe("no-store");
    return { status: response.statusCode, body: response.json() };
  };
  const change = async (itemId: string, userId: string, status: string) => {
    await setTimeout(4);
    const r = await ask(userId, "PATCH", "/api/items/" + itemId, { status });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  };
  const prefs = { name: "我的事项状态提醒", statuses: ["waiting", "done"] };
  const create = async (userId: string, itemId: string) => {
    const r = await ask(userId, "POST", root, { itemId, ...prefs });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.rule;
  };
  return { app, ask, change, a, b, candidate, create, prefs };
}

it("实际生产路由：管理员开项目、成员自建启用，正常事项 PATCH 只生成一份本人收件，原团队规则不变", async () => {
  const { app, ask, change, a, b, candidate, create, prefs } = await setup();
  const shared = listRules(app);
  expect(await ask(manager, "GET", root + "/policy")).toEqual({ status: 200, body: { allowed: false } });
  expect(existsSync(join(app.home, PERSONAL_RULE_LOCAL_DIR))).toBe(false);
  expect((await ask(alice, "PUT", root + "/policy", { allowed: true })).status).toBe(403);
  expect((await ask(alice, "POST", root, { itemId: a.id, ...prefs })).status).toBe(403);
  expect(await ask(manager, "PUT", root + "/policy", { allowed: true })).toEqual({ status: 200, body: { allowed: true } });
  expect((await ask(null, "GET", root)).status).toBe(403); // unsigned local owner cannot read private management
  expect((await ask(alice, "POST", root, { itemId: b.id, ...prefs })).status).toBe(404);
  expect((await ask(alice, "POST", root, { itemId: candidate.id, ...prefs })).status).toBe(404);
  expect((await ask(alice, "POST", root, { itemId: a.id, ...prefs, runAs: bob })).status).toBe(400);
  const A = await create(alice, a.id), B = await create(bob, b.id);
  expect([A.enabled, B.enabled]).toEqual([false, false]);
  const updateA = root + "/" + A.id;
  expect((await ask(bob, "PUT", updateA, { ...prefs, revision: 1, enabled: true })).status).toBe(404);
  expect((await ask(OWNER, "DELETE", updateA, { revision: 1 })).status).toBe(404);
  expect((await ask(alice, "PUT", updateA, { ...prefs, revision: 1, enabled: true })).body.rule).toMatchObject({ enabled: true, revision: 2 });
  expect((await ask(alice, "PUT", updateA, { ...prefs, revision: 1, enabled: false })).status).toBe(409);

  await change(a.id, alice, "snoozed");
  expect((await ask(alice, "GET", root + "/inbox")).body.notices).toEqual([]);
  await change(a.id, alice, "waiting");
  await change(a.id, alice, "waiting");
  await change(b.id, bob, "waiting"); // their own rule is not enabled.
  const [notice, ...more] = (await ask(alice, "GET", root + "/inbox")).body.notices;
  expect(more).toEqual([]);
  expect(notice).toMatchObject({ ruleId: A.id, itemId: a.id, name: prefs.name, from: "snoozed", to: "waiting", readAt: null });
  for (const viewer of [bob, OWNER, manager]) {
    expect((await ask(viewer, "GET", root + "/inbox")).body.notices).toEqual([]);
    expect((await ask(viewer, "POST", root + "/inbox/" + notice.id + "/ack")).status).toBe(404);
  }
  expect((await ask(alice, "POST", root + "/inbox/" + notice.id + "/ack")).status).toBe(200);
  expect((await ask(alice, "GET", root + "/inbox")).body.notices[0].readAt).toEqual(expect.any(String));
  expect((await ask(bob, "DELETE", root + "/inbox")).status).toBe(200);
  expect((await ask(alice, "GET", root + "/inbox")).body.notices).toHaveLength(1);
  expect((await ask(alice, "DELETE", root + "/inbox")).status).toBe(200);
  expect((await ask(alice, "GET", root + "/inbox")).body.notices).toEqual([]);
  expect(listRules(app)).toEqual(shared);
  expect(all(app.db, "select id from notifications")).toEqual([]);
  expect(all(app.db, "select id from runs")).toEqual([]);
}, 25_000);

it("撤项目席位或账号、暂停和关项目时不跑；重新授权不能补发过去的变化", async () => {
  const { app, ask, change, a, create, prefs } = await setup();
  await ask(manager, "PUT", root + "/policy", { allowed: true });
  const rule = await create(alice, a.id);
  const path = root + "/" + rule.id;
  const set = (revision: number, enabled: boolean) => ask(alice, "PUT", path, { ...prefs, revision, enabled });
  expect((await set(1, true)).status).toBe(200);
  removeMember(app, project, alice);
  expect((await ask(alice, "GET", root)).status).toBe(403);
  upsertItem(app, a.id, { status: "waiting" }, "agent");
  addMember(app, project, alice, "editor");
  expect((await ask(alice, "GET", root + "/inbox")).body.notices).toEqual([]);
  updateUser(app, alice, { disabled: true });
  upsertItem(app, a.id, { status: "done" }, "agent");
  updateUser(app, alice, { disabled: false });
  expect((await ask(alice, "GET", root + "/inbox")).body.notices).toEqual([]);

  expect((await set(2, false)).status).toBe(200);
  await change(a.id, alice, "open");
  await change(a.id, alice, "waiting");
  expect((await ask(alice, "GET", root + "/inbox")).body.notices).toEqual([]);
  expect((await set(3, true)).status).toBe(200);
  expect((await ask(manager, "PUT", root + "/policy", { allowed: false })).status).toBe(200);
  await change(a.id, alice, "done");
  expect((await ask(alice, "GET", root + "/inbox")).status).toBe(403);
  expect((await ask(manager, "PUT", root + "/policy", { allowed: true })).status).toBe(200);
  expect((await ask(alice, "GET", root)).body.rules).toMatchObject([{ enabled: false, revision: 5 }]);
  expect((await ask(alice, "GET", root + "/inbox")).body.notices).toEqual([]);
}, 25_000);
