import { afterEach, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { startServer } from "../../../../src/app/http/server.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../../src/core/users.ts";
import { createRun, getRun } from "../../../../src/kernel/agent/run/runs.ts";
import { ROUTE_RULES } from "../../../../src/kernel/identity/routes.ts";
import { closedModuleRoute, syncModules } from "../../../../src/kernel/modules/host.ts";
import { codingRouteRules } from "../../../../src/loops/coding/http/rules.ts";
import { testApp } from "../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
let server: FastifyInstance | undefined;
afterEach(async () => {
  try { await server?.close(); } finally {
    server = undefined;
    syncModules({});
    if (app) { await app.events.emit("close"); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
  }
});
const active = () => syncModules({});
const off = () => syncModules({ modules: { disabled: ["coding"] } });
const start = () => startServer(app, { port: 0, host: "127.0.0.1", quiet: true });

it("逐条保留旧权限，操作随模块开关，历史和普通运行的权限不随之变化", async () => {
  app = await testApp();
  // 除经验、分支索引、拆分需求、评审设置和创建分享外，操作都要交办编码，按涉及的仓库判断：
  // 一次运行的看它的仓库，仓库空间的看这个空间，要看请求内容的由处理函数核对，在宿主机上选目录的只认全局权限。
  const exceptions: Record<string, unknown> = {
    "GET /api/coding/environment": "owner", "DELETE /api/coding/environment/decisions/:id": "owner",
    "POST /api/items/:id/split-requirements": { cap: "items.edit", at: "item:p.id" },
    "POST /api/runs/:id/share-review": { run: "read" },
    "POST /api/spaces/:id/lessons": "owner", "PUT /api/spaces/:id/lessons/:lesson": "owner", "DELETE /api/spaces/:id/lessons/:lesson": "owner",
    "POST /api/spaces/:id/branches/index": { cap: "sources.edit", at: "p.id" }, "DELETE /api/spaces/:id/branches/index": { cap: "sources.edit", at: "p.id" },
    "GET /api/review-settings": { cap: "settings.assistant.view", at: "global" }, "PUT /api/review-settings": { cap: "settings.assistant.edit", at: "global" },
    "GET /api/review-options": { cap: "settings.assistant.view", at: "global" },
    "GET /api/spaces/:id/workspaces": { s: "code.delegate", at: "p.id" }, "PUT /api/spaces/:id/branches": { s: "code.delegate", at: "p.id" },
    "POST /api/spaces/:id/relink": { g: "code.delegate" },
    "GET /api/code-runs/at": { code: "any" }, "POST /api/delegate": { code: "any" }, "POST /api/review-branch": { code: "any" },
    // 读导读的人给自己做的记号和提的问题，不动代码。
    "POST /api/runs/:id/tour/notes": { cap: "code.review.view", at: "run:p.id" }, "POST /api/runs/:id/tour/questions": { cap: "ask.send", at: "global" },
  };
  const keys = Object.keys(codingRouteRules);
  expect(keys).toHaveLength(52);
  expect(keys).toEqual(expect.arrayContaining(Object.keys(exceptions)));
  const check = () => {
    for (const key of keys) expect(ROUTE_RULES[key], key).toEqual(exceptions[key] ?? { code: "run" });
  };
  const history = ["GET /api/runs/:id/reviews", "GET /api/runs/:id/tasks", "GET /api/runs/:id/task-diff", "GET /api/runs/:id/ci",
    "GET /api/code-works", "GET /api/code-works/:id", "GET /api/runs/:id/file", "GET /api/spaces/:id/branches", "GET /api/runs/:id",
    "POST /api/runs/:id/cancel", "POST /api/runs/:id/retry"];
  const prior = history.map(key => ROUTE_RULES[key]);
  expect(prior.every(Boolean)).toBe(true);
  check(); off();
  for (const key of keys) {
    const [method, path] = key.split(" ");
    expect(ROUTE_RULES[key], key).toBeUndefined();
    expect(closedModuleRoute(method, path, path), key).toBe(true);
    if (method === "GET") expect(closedModuleRoute("HEAD", path, path), key).toBe(true);
  }
  expect(history.map(key => ROUTE_RULES[key])).toEqual(prior);
  active(); check();
});

it("关闭启动不挂载编码操作；历史只允许原有成员范围；重开后恢复而不会替成员提权", async () => {
  app = await testApp();
  const root = join(app.home, "sample-repo");
  execFileSync("git", ["init", "--quiet", root]);
  await createSpace(app, { id: "team", name: "项目甲", kind: "repo", rootPath: root });
  await createSpace(app, { id: "other", name: "项目乙" });
  await createUser(app, { id: "reader", name: "读者", role: "observer" });
  await addMember(app, "team", "reader", "reader");
  const headers = { authorization: `Bearer ${await createApiToken(app, "reader", "test")}` };
  const open = await createRun(app, { kind: "code", spaceId: "team", input: { spaces: ["team"] }, title: "交办甲", userId: "owner" });
  const hidden = await createRun(app, { kind: "code", spaceId: "other", input: { spaces: ["other"] }, title: "交办乙", userId: "owner" });
  const req = (url: string) => server!.inject({ method: "GET", url, headers });
  const history = async () => {
    expect((await req(`/api/runs/${open.id}/reviews`)).statusCode).toBe(200);
    expect((await req(`/api/runs/${hidden.id}/reviews`)).statusCode).toBe(404);
    expect((await req(`/api/runs/${hidden.id}/tasks`)).statusCode).toBe(404);
    expect((await req("/api/spaces/team/lessons")).statusCode).toBe(403);
    expect((await server!.inject(`/api/runs/${hidden.id}/tasks`)).statusCode).toBe(200);
  };
  off(); server = await start();
  await history();
  expect((await req("/api/spaces/team/branches?fetch=false")).statusCode).toBe(200);
  expect((await req("/api/spaces/team/branches?fetch=true")).statusCode).toBe(404);
  expect((await server.inject({ method: "POST", url: `/api/runs/${open.id}/tasks`, payload: {} })).statusCode).toBe(404);
  expect((await server.inject("/api/review-options")).statusCode).toBe(404);
  expect((await server.inject({ method: "POST", url: "/api/items/missing/split-requirements" })).statusCode).toBe(404);
  expect((await server.inject({ method: "POST", url: `/api/runs/${open.id}/cancel` })).statusCode).toBe(200);
  expect((await getRun(app, open.id)).status).toBe("cancelled");
  await server.close(); server = undefined;
  active(); server = await start(); await history();
  expect((await server.inject("/api/review-options")).statusCode).toBe(200);
  expect((await server.inject({ method: "POST", url: "/api/delegate", headers, payload: {} })).statusCode).toBe(403);
  off();
  expect((await server.inject({ method: "HEAD", url: "/api/review-options" })).statusCode).toBe(404);
  await history();
});
