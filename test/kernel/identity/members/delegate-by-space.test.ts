import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it } from "vitest";
import { callTool, issueToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, setUserRole } from "../../../../src/core/users.ts";
import { createRun, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { capabilityAccess } from "../../../../src/kernel/identity/capabilities.ts";
import { decisionMakers } from "../../../../src/kernel/identity/decisions.ts";
import { requireMemberSpaceGrant } from "../../../../src/kernel/identity/member-management.ts";
import { setSandboxSupportForTests } from "../../../../src/kernel/agent/sandbox/sandbox.ts";
import { can, canDelegateRun, delegateSpaces, findRole, mayDelegateSomewhere, saveRole } from "../../../../src/kernel/identity/permissions.ts";
import { toolAllowed } from "../../../../src/kernel/identity/tools.ts";
import { reviewAddress } from "../../../../src/loops/coding/review-decisions.ts";
import { testApp } from "../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
let server: FastifyInstance | undefined;

/** 项目甲 with the repository web, 项目乙 with api: 小王 edits 甲 and reads 乙, 小林 only reads both. */
beforeEach(async () => {
  app = await testApp();
  const repo = (id: string) => {
    const root = join(app.home, id);
    execFileSync("git", ["init", "-q", "-b", "main", root]);
    return root;
  };
  await createSpace(app, { id: "jia", name: "项目甲", kind: "project" });
  await createSpace(app, { id: "yi", name: "项目乙", kind: "project" });
  await createSpace(app, { id: "web", name: "前端", kind: "repo", rootPath: repo("web"), parentId: "jia" });
  await createSpace(app, { id: "api", name: "接口", kind: "repo", rootPath: repo("api"), parentId: "yi" });
  await createUser(app, { id: "wang", name: "小王" });
  await createUser(app, { id: "lin", name: "小林" });
  await addMember(app, "jia", "wang", "editor");
  await addMember(app, "yi", "wang", "reader");
  for (const space of ["jia", "yi"]) await addMember(app, space, "lin", "reader");
  // What a space role delegates runs in the sandbox only: a machine without one offers none of it.
  setSandboxSupportForTests({ ok: true });
}, 60_000);
afterEach(async () => {
  setSandboxSupportForTests(undefined);
  await server?.close();
  server = undefined;
  await app.events.emit("close");
  app.db.close();
  rmSync(app.home, { recursive: true, force: true });
});

const as = async (user: string, method: "GET" | "POST" | "PUT", url: string, payload?: object) => {
  server ??= await startServer(app, { port: 0, host: "127.0.0.1", quiet: true });
  return server.inject({ method, url, payload, headers: { authorization: `Bearer ${await createApiToken(app, user, "test")}` } });
};
const codeRuns = async () => (await one<{ n: number }>(app.db, "select count(*) n from runs where kind='code'"))!.n;
const delegation = (userId: string, repos: string[], spaceId = "jia") => createRun(app, { kind: "code", spaceId, title: "交办", userId, input: { task: "改", repos } });
const tool = async (user: string, name: string, args: object, space = "jia") =>
  callTool((await toolContextForToken(app, issueToolToken({ runId: null, spaceId: space, spaces: null, tools: null, actor: "agent", userId: user })))!, name, args);

it("空间的编辑、管理带交办编码，只读、贡献者、内置全局角色不带；自定义空间角色能列上", async () => {
  for (const id of ["editor", "manager"]) expect((await findRole(app, id))!.permissions, id).toContain("code.delegate");
  for (const id of ["reader", "contributor", "admin", "member"]) expect((await findRole(app, id))!.permissions.filter(p => p.startsWith("code.delegate")), id).toEqual([]);
  expect(await can(app, "wang", "code.delegate", "jia")).toBe(true);
  expect(await can(app, "wang", "code.delegate", "web")).toBe(true);
  expect(await can(app, "wang", "code.delegate", "api")).toBe(false);
  expect(await can(app, "wang", "code.delegate")).toBe(false);
  expect((await delegateSpaces(app, "wang"))!.sort()).toEqual(["jia", "web"]);
  await saveRole(app, { id: "coder", name: "交办", scope: "space", permissions: ["space.read", "code.delegate"] });
  await addMember(app, "yi", "lin", "coder");
  expect(await can(app, "lin", "code.delegate", "api")).toBe(true);
});

it("已经存着的全局角色照旧有效，等于所有他进得去的空间，不含别人的个人空间", async () => {
  const at = new Date().toISOString();
  await run(app.db, "insert into roles(id,name,scope,description,permissions,created_at,updated_at) values('dev','开发','global','','[\"code.delegate\"]',?,?)", at, at);
  await createUser(app, { id: "zhao", name: "小赵", role: "dev" });
  await addMember(app, "yi", "zhao", "reader");
  expect(await can(app, "zhao", "code.delegate")).toBe(true);
  expect(await can(app, "zhao", "code.delegate", "api")).toBe(true);
  expect(await can(app, "zhao", "code.delegate", "web")).toBe(false);
  expect(await can(app, "zhao", "code.delegate", "personal-wang")).toBe(false);
  expect((await delegateSpaces(app, "zhao"))!.sort()).toEqual(["api", "yi"]);
  expect(await toolAllowed(app, "zhao", "delegate_code")).toBe(true);
  const code = await delegation("zhao", ["api"], "yi");
  expect(await decisionMakers(app, (await reviewAddress(app, code)).decision)).toEqual(["zhao"]);
  // A card from before the repositories were kept apart.
  expect(await decisionMakers(app, { action: "code.delegate", ownerId: "zhao", spaces: ["yi", "api"] })).toEqual(["zhao"]);
});

it("网页交办和评审按仓库判断：甲可以，乙拒绝，两个一起有一个没权限就整个拒绝", async () => {
  const send = (repos: string[], space: string) => as("wang", "POST", "/api/delegate", { space, repos, task: "修正退款" });
  for (const [repos, space] of [[["api"], "yi"], [["web", "api"], "jia"], [[], "yi"]] as const) {
    const refused = await send([...repos], space);
    expect(refused.statusCode, refused.body).toBe(403);
    expect(refused.json().error).toMatch(/在空间 (api|yi) 没有权限：交办编码/);
  }
  const review = await as("wang", "POST", "/api/review-branch", { repos: ["web", "api"], branch: "main" });
  expect(review.statusCode, review.body).toBe(403);
  expect(review.json().error).toMatch(/在空间 api 没有权限：交办编码/);
  expect(await codeRuns()).toBe(0);
  const ok = await send(["web"], "jia");
  expect(ok.statusCode, ok.body).toBe(200);
  expect(ok.json()).toMatchObject({ kind: "code", spaceId: "jia", input: { repos: ["web"] } });
  expect(await decisionMakers(app, (await reviewAddress(app, ok.json())).decision)).toEqual(["wang"]);
});

it("助手的工具：能写的空间里有一个能交办就给，发起时按目标仓库再判一次并说清缺哪个空间", async () => {
  expect(await toolAllowed(app, "wang", "delegate_code")).toBe(true);
  expect(await toolAllowed(app, "lin", "delegate_code")).toBe(false);
  const within = (await toolContextForToken(app, issueToolToken({ runId: null, spaceId: "yi", spaces: ["yi", "api"], tools: null, actor: "agent", userId: "wang" })))!;
  expect((await callTool(within, "delegate_code", { repo_spaces: ["api"], task: "改接口", conditions: [] })).text).toMatch(/没有你能交办编码的仓库/);
  const both = await tool("wang", "delegate_code", { repo_spaces: ["web", "api"], task: "前后端一起改", conditions: [] });
  expect(both).toMatchObject({ isError: true });
  expect(both.text).toMatch(/在空间 api 没有权限：交办编码/);
  for (const [name, args] of [["review_branch", { repo_spaces: ["api"], branch: "main" }], ["list_branches", { space: "api" }]] as const) {
    const refused = await tool("wang", name, args);
    expect(refused.isError, name).toBe(true);
    expect(refused.text, name).toMatch(/在空间 api 没有权限：交办编码/);
  }
  expect(await codeRuns()).toBe(0);
  const ok = await tool("wang", "delegate_code", { repo_spaces: ["web"], task: "修正退款", conditions: [] });
  expect(ok.isError, ok.text).toBe(false);
  expect(await all(app.db, "select user_id from runs where kind='code'")).toEqual([{ user_id: "wang" }]);
});

it("只读的人看不到入口：没有工具、没有可交办的空间，个人空间的管理身份也不算", async () => {
  expect(await mayDelegateSomewhere(app, "lin")).toBe(false);
  const me = (await as("lin", "GET", "/api/me")).json();
  expect(me.delegates).toEqual([]);
  expect(me.spaceCaps["code.work.view"]).toEqual([]);
  expect((await as("lin", "POST", "/api/delegate", { space: "jia", task: "改" })).statusCode).toBe(403);
  const editor = (await as("wang", "GET", "/api/me")).json();
  expect(editor.delegates.sort()).toEqual(["jia", "web"]);
  expect(editor.perms).not.toContain("code.delegate");
  // An item in his own space can hold his work on 甲's repository: he sees it there.
  expect((await capabilityAccess(app, "wang")).range("code.work.view")!.sort()).toEqual(["jia", "personal-wang", "web"]);
});

it("空间给的交办编码动不了别人的交办，也看不到别的空间的；发起人自己照常", async () => {
  const others = await delegation("owner", ["web"]), hidden = await delegation("owner", ["api"], "yi"), mine = await delegation("wang", ["web"]);
  // His own from when he could delegate in 乙 too.
  const former = await delegation("wang", ["web", "api"]);
  for (const r of [others, mine]) await setRunOutput(app, r.id, { worktrees: [] });
  // The owner's run read only 甲: its editors may look at it.
  await run(app.db, "update runs set scope=? where id=?", JSON.stringify(["jia", "web"]), others.id);
  expect(await canDelegateRun(app, "wang", others.id)).toBe(true);
  expect((await tool("wang", "resplit_change_points", { run_id: others.id })).text).toMatch(/只能调整自己发起的编码交办/);
  for (const [method, path] of [["POST", "apply"], ["POST", "discard"], ["GET", "apply-targets"], ["GET", "folders"], ["GET", "git?space=web"]] as const) {
    const r = await as("wang", method, `/api/runs/${others.id}/${path}`, method === "POST" ? {} : undefined);
    expect(r.statusCode, path).toBe(404);
  }
  expect((await as("wang", "POST", `/api/runs/${hidden.id}/discard`, {})).statusCode).toBe(404);
  expect((await as("lin", "POST", `/api/runs/${others.id}/discard`, {})).statusCode).toBe(403);
  const revoked = await as("wang", "POST", `/api/runs/${former.id}/discard`, {});
  expect(revoked.statusCode).toBe(403);
  expect(revoked.json().error).toMatch(/在空间 api 没有权限：交办编码/);
  expect((await as("wang", "GET", `/api/runs/${mine.id}/folders`)).statusCode).toBe(200);
  expect((await as("wang", "GET", `/api/runs/${mine.id}`)).json().can.edit).toBe(true);
  expect((await as("wang", "GET", `/api/runs/${others.id}`)).json().can.edit).toBe(false);
  await saveRole(app, { id: "dev", name: "开发", scope: "global", permissions: ["code.delegate"] });
  await setUserRole(app, "wang", "dev");
  expect((await as("wang", "GET", `/api/runs/${others.id}/folders`)).statusCode).toBe(200);
});

it("在宿主机上选目录只认全局那一份：建仓库空间和换目录，空间管理者也不行", async () => {
  await addMember(app, "jia", "wang", "manager");
  const link = () => as("wang", "POST", "/api/spaces", { name: "新仓库", kind: "repo", init: true, parent: "jia" });
  const refused = await link();
  expect(refused.statusCode).toBe(403);
  expect(refused.json().error).toMatch(/全局的“交办编码”权限，空间角色带的不算/);
  expect((await as("wang", "POST", "/api/spaces/web/relink", { path: app.home })).statusCode).toBe(403);
  expect((await tool("wang", "set_code_workspaces", { space: "web", setup_command: "pnpm install" })).isError).toBe(true);
  expect((await as("wang", "GET", "/api/spaces/web/workspaces")).statusCode).toBe(200);
  expect((await as("wang", "GET", "/api/spaces/api/workspaces")).statusCode).toBe(403);
  await saveRole(app, { id: "dev", name: "开发", scope: "global", permissions: ["spaces.create", "code.delegate"] });
  await setUserRole(app, "wang", "dev");
  expect((await link()).statusCode).toBe(200);
});

it("管理员照旧能把内置的编辑、管理给人，自定义角色里的交办编码要自己也有才能给", async () => {
  await createUser(app, { id: "chen", name: "小陈", role: "admin" });
  expect(await can(app, "chen", "code.delegate", "web")).toBe(false);
  for (const role of ["editor", "manager"]) await expect((() => requireMemberSpaceGrant(app, "chen", "jia", role))()).resolves.not.toThrow();
  await saveRole(app, { id: "coder", name: "交办", scope: "space", permissions: ["space.read", "code.delegate"] });
  await expect(() => requireMemberSpaceGrant(app, "chen", "jia", "coder")).rejects.toThrow(/不能.*授予自己没有的权限：code\.delegate/);
});
