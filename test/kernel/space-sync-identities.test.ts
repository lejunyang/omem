import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import "../../src/kernel/agent/jobs.ts";
import { __testHandlers, cancelRun, getRun, listRuns, runUser, type Run } from "../../src/kernel/agent/run/runs.ts";
import { canReadRun, saveRole } from "../../src/kernel/identity/permissions.ts";
import { one, run } from "../../src/core/db.ts";
import { runPeerCommand } from "../../src/kernel/peers/peer-exec.ts";
import { createSpace, getSpace } from "../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, removeMember } from "../../src/core/users.ts";
import { startServer } from "../../src/app/http/server.ts";
import { createHookToken, refreshRepoSpaces, repoSyncTick } from "../../src/context/sources/code/code-index.ts";
import * as importer from "../../src/context/sources/import.ts";
import { findSourceByUri } from "../../src/context/sources/store.ts";
import { writePage } from "../../src/context/wiki/store.ts";
import { pgMode, testApp } from "../helpers.ts";

afterEach(() => { vi.restoreAllMocks(); });
type Fixture = Awaited<ReturnType<typeof testApp>>;

function repo(app: Fixture) {
  const root = join(app.home, "project");
  mkdirSync(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  writeFileSync(join(root, "guide.md"), "第一版\n");
  git("add", "guide.md");
  git("-c", "user.name=fixture", "-c", "user.email=t@example.com", "commit", "-qm", "init");
  git("branch", "next");
  return { root, git };
}

async function member(app: Fixture, role = "member") {
  await createUser(app, { id: "editor", name: "编辑成员", role });
  return { authorization: "Bearer " + await createApiToken(app, "editor") };
}

async function expectSync(app: Fixture, userId: string) {
  const queued = (await listRuns(app, { kind: "sync" })).filter(r => r.status === "queued");
  expect(queued).toHaveLength(1);
  const [sync] = queued;
  const row = (await one<{ user_id: string; scope: string | null }>(app.db, "select user_id,scope from runs where id=?", sync.id))!;
  expect(row.user_id).toBe(userId);
  expect(await runUser(app, sync.id)).toBe(userId);
  expect(await canReadRun(app, userId, sync.id)).toBe(true);
  expect(row.scope === null ? null : JSON.parse(row.scope).sort()).toEqual(userId === "owner" ? null : ["personal-editor", "project"]);
  return sync;
}

function execute(app: Fixture, run: Run) {
  return __testHandlers.get(run.kind)!({ app, run, signal: new AbortController().signal, event() {}, output() {} });
}

it("手动同步和刷新索引带登录成员，撤权后不再读取仓库", async () => {
  const app = await testApp();
  const { root } = repo(app);
  await createSpace(app, { id: "project", name: "项目 A", rootPath: root });
  const headers = await member(app);
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const read = vi.spyOn(importer, "syncDirectorySpace");
    for (const action of ["sync", "code-index/refresh"]) {
      const request = { method: "POST" as const, url: `/api/spaces/project/${action}`, headers, payload: { userId: "owner" } };
      await addMember(app, "project", "editor", "reader");
      expect((await server.inject(request)).statusCode).toBe(403);
      expect((await listRuns(app, { kind: "sync" })).some(r => r.status === "queued")).toBe(false);
      await addMember(app, "project", "editor", "editor");
      expect((await server.inject(request)).statusCode).toBe(200);
      const sync = await expectSync(app, "editor");
      await removeMember(app, "project", "editor");
      await expect(execute(app, sync)).rejects.toMatchObject({ status: 403 });
      expect(read).not.toHaveBeenCalled();
      await cancelRun(app, sync.id);
    }
  } finally { await server.close(); app.db.close(); }
});

it("建仓库、切换分支、换目录后的同步归操作人，无权同步时不先修改仓库", async () => {
  const app = await testApp();
  const { root, git } = repo(app);
  await saveRole(app, { id: "builder", name: "仓库管理", scope: "global", permissions: ["spaces.create", "code.delegate"] });
  const headers = await member(app, "builder");
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const create = await server.inject({ method: "POST", url: "/api/spaces", headers, payload: { id: "project", name: "项目 A", kind: "repo", rootPath: root } });
    expect(create.statusCode).toBe(200);
    await cancelRun(app, (await expectSync(app, "editor")).id);
    const change = { method: "PUT" as const, url: "/api/spaces/project/branches", headers, payload: { current: "next" } };
    const other = join(app.home, "other");
    git("clone", "-q", root, other);
    const remote = join(app.home, "upstream.git");
    git("remote", "add", "origin", remote);
    git("-C", other, "remote", "set-url", "origin", remote);
    const relink = { method: "POST" as const, url: "/api/spaces/project/relink", headers, payload: { path: other } };
    await addMember(app, "project", "editor", "reader");
    expect((await server.inject(change)).statusCode).toBe(403);
    expect((await server.inject(relink)).statusCode).toBe(403);
    expect(git("branch", "--show-current").trim()).toBe("main");
    expect((await getSpace(app, "project")).rootPath).toBe(root);
    await addMember(app, "project", "editor", "editor");
    expect((await server.inject(change)).statusCode).toBe(200);
    await cancelRun(app, (await expectSync(app, "editor")).id);
    expect((await server.inject(relink)).statusCode).toBe(200);
    expect((await getSpace(app, "project")).rootPath).toBe(other);
    await expectSync(app, "editor");
  } finally { await server.close(); app.db.close(); }
});

it("批量刷新只选择能编辑材料的空间，设备命令不能靠参数换人", async () => {
  const app = await testApp();
  try {
    const { root } = repo(app);
    await createSpace(app, { id: "project", name: "项目 A", rootPath: root });
    await createSpace(app, { id: "other", name: "项目 B", rootPath: root });
    await member(app);
    await addMember(app, "project", "editor", "editor");
    const caller = { user: "editor", token: "" };
    const report = await refreshRepoSpaces(app, { userId: caller.user, force: true });
    expect(report.spaces.map(s => s.id)).toEqual(["project"]);
    await cancelRun(app, (await expectSync(app, "editor")).id);
    await expect(runPeerCommand(app, "syncSpace", { space: "other", userId: "owner" }, caller)).rejects.toMatchObject({ status: 403 });
    await runPeerCommand(app, "syncSpace", { space: "project", userId: "owner" }, caller);
    await cancelRun(app, (await expectSync(app, "editor")).id);
    await runPeerCommand(app, "syncSpace", { space: "project", userId: "editor" });
    await expectSync(app, "owner");
  } finally { app.db.close(); }
});

it("定时刷新和变更通知沿用实例授权，通知参数不能指定其他人", async () => {
  const app = await testApp();
  const { root } = repo(app);
  await createSpace(app, { id: "project", name: "项目 A", rootPath: root });
  await member(app);
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    await repoSyncTick(app);
    await cancelRun(app, (await expectSync(app, "owner")).id);
    const token = await createHookToken(app);
    const hook = await server.inject({ method: "POST", url: "/api/code-index/notify", headers: { authorization: "Bearer " + token },
      payload: { space: "project", userId: "editor" } });
    expect(hook.statusCode).toBe(202);
    await vi.waitFor(() => expectSync(app, "owner"), { timeout: 10_000 });
  } finally { await server.close(); app.db.close(); }
});

it("同步用成员的解析权限，只有能写 Wiki 的成员才接着巡检", async () => {
  const app = await testApp();
  const { root } = repo(app);
  await createSpace(app, { id: "project", name: "项目 A", rootPath: root });
  const headers = await member(app);
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const read = vi.spyOn(importer, "syncDirectorySpace");
    await addMember(app, "project", "editor", "contributor");
    const sync = async () => {
      const res = await server.inject({ method: "POST", url: "/api/spaces/project/sync", headers });
      expect(res.statusCode).toBe(200);
      const run = await getRun(app, res.json().id);
      await execute(app, run);
      expect(read.mock.calls.at(-1)?.slice(1)).toEqual(["project", expect.any(Function), "editor"]);
      await cancelRun(app, run.id);
      return run.id;
    };
    await sync();
    const doc = (await findSourceByUri(app, "project", "guide.md"))!;
    await writePage(app, "project", "guide", { meta: { title: "说明", summary: "说明", kind: "guide" }, body: `[说明](src:${doc.id}#L1-L1)` }, { commit: false });
    await run(app.db, "insert into page_reads(space_id, slug, day, n) values('project', 'guide', ?, 1)", new Date().toISOString().slice(0, 10));
    writeFileSync(join(root, "guide.md"), "改过的第二版\n");
    await sync();
    expect(await listRuns(app, { kind: "wiki-lint" })).toHaveLength(0);
    await addMember(app, "project", "editor", "editor");
    writeFileSync(join(root, "guide.md"), "再次改过的第三版\n");
    const parentId = await sync();
    const lint = await listRuns(app, { kind: "wiki-lint" });
    expect(lint).toHaveLength(1);
    expect(lint[0].parentId).toBe(parentId);
    expect(await runUser(app, lint[0].id)).toBe("editor");
    await addMember(app, "project", "editor", "contributor");
    await expect(execute(app, lint[0])).rejects.toMatchObject({ status: 403 });
  } finally { await server.close(); app.db.close(); }
}, pgMode ? 60_000 : undefined); // Three repository syncs and a revoked lint in a real PostgreSQL database.
