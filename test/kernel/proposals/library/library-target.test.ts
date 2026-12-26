import { afterEach, expect, it } from "vitest";
import { testApp } from "../../../helpers.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { accessibleSpaces, addMember, createUser, personalSpaceId, setUserRole, updateUser } from "../../../../src/core/users.ts";
import { HttpError } from "../../../../src/core/util.ts";
import { saveRole } from "../../../../src/kernel/identity/permissions.ts";
import { decisionMakers } from "../../../../src/kernel/identity/decisions.ts";
import { checkLibrarySpace, grantLibraryReaders, libraryDecision, libraryTarget, requireLibraryTarget } from "../../../../src/kernel/proposals/library-target.ts";
import { approveUser } from "../../../../src/kernel/identity/login/login.ts";
import { decideProposal, submitProposal } from "../../../../src/kernel/proposals/service.ts";
import type { Proposal } from "../../../../src/kernel/proposals/types.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { checkReshare } from "../../../../src/context/sources/shared/access.ts";
import { sourceShareProposalKind } from "../../../../src/context/sources/shared/provider.ts";
import "../../../../src/app/proposal-code.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });
// Each case is synchronous database work; yield once so the worker stays responsive.
afterEach(() => new Promise<void>(r => setImmediate(r)));

type App = Awaited<ReturnType<typeof testApp>>;
async function setup() {
  const app = await testApp(); apps.push(app);
  await createUser(app, { id: "wang", name: "小王" });
  await createUser(app, { id: "lin", name: "小林" });
  await createSpace(app, { id: "mall", name: "示例商城" });
  await createSpace(app, { id: "library", name: "团队知识" });
  await createSpace(app, { id: "other", name: "项目 B" });
  return app;
}
const point = (app: App, spaceId: string | null) => { app.config.members.librarySpace = spaceId; };
const status = async (fn: () => unknown | Promise<unknown>) => { try { await fn(); } catch (error) { return error instanceof HttpError ? error.status : -1; } return 200; };
const roleIn = async (app: App, spaceId: string, userId: string) =>
  (await all<{ role: string }>(app.db, "select role from space_members where space_id=? and user_id=?", spaceId, userId))[0]?.role ?? null;

it("未配置时没有全库落点：libraryTarget 为 null，requireLibraryTarget 409 并说明要管理员指定", async () => {
  const app = await setup();
  expect(app.config.members.librarySpace).toBeUndefined();
  expect(await libraryTarget(app)).toBeNull();
  expect(await status(() => requireLibraryTarget(app))).toBe(409);
  await expect(() => requireLibraryTarget(app)).rejects.toThrow(/管理员还没指定全库对应的共享空间/);
  expect(await grantLibraryReaders(app)).toBe(0);
  // New members get nothing extra.
  await createUser(app, { id: "zhao", name: "小赵" });
  expect(await all(app.db, "select space_id from space_members where user_id='zhao'")).toEqual([{ space_id: personalSpaceId("zhao") }]);
});

it("配置指向不存在、个人空间或交办工作区时当作未配置；保存校验对这些和带仓库的空间返回 400", async () => {
  const app = await setup();
  await createSpace(app, { id: "wt", name: "交办", kind: "worktree" });
  await createSpace(app, { id: "project", name: "项目 C", kind: "project" });
  await createSpace(app, { id: "project-repo", name: "项目 C 仓库", kind: "repo" });
  await run(app.db, "update spaces set parent_id='project' where id='project-repo'");
  for (const id of ["missing", personalSpaceId("wang"), "personal", "wt"]) {
    point(app, id);
    expect(await libraryTarget(app)).toBeNull();
    expect(await status(() => requireLibraryTarget(app))).toBe(409);
    expect(await status(() => checkLibrarySpace(app, id))).toBe(400);
  }
  await expect(() => checkLibrarySpace(app, "project")).rejects.toThrow(/代码仓库/);
  expect(await status(() => checkLibrarySpace(app, "library"))).toBe(200);
  point(app, "library");
  expect(await libraryTarget(app)).toEqual({ spaceId: "library" });
  expect(await requireLibraryTarget(app)).toEqual({ spaceId: "library" });
});

it("配置后补读者：活跃成员成为读者、原管理者不降级、停用和待批准的不补；新成员与恢复的成员补上", async () => {
  const app = await setup();
  await addMember(app, "library", "lin", "manager");
  await createUser(app, { id: "chen", name: "小陈" });
  await updateUser(app, "chen", { disabled: true });
  await createUser(app, { id: "zhou", name: "小周", status: "pending" });
  const before = (await accessibleSpaces(app, "wang"))!;

  point(app, "library");
  await grantLibraryReaders(app);
  expect(await roleIn(app, "library", "wang")).toBe("reader");
  expect(await roleIn(app, "library", "lin")).toBe("manager");
  expect(await roleIn(app, "library", "chen")).toBeNull();
  expect(await roleIn(app, "library", "zhou")).toBeNull();
  // Only the library space is added to what an ordinary member reads.
  expect((await accessibleSpaces(app, "wang"))!.sort()).toEqual([...before, "library"].sort());
  expect(await accessibleSpaces(app, "wang")).not.toContain("other");

  // Accounts made after it is set are readers at once.
  await createUser(app, { id: "zhao", name: "小赵" });
  expect(await roleIn(app, "library", "zhao")).toBe("reader");
  expect(await accessibleSpaces(app, "zhao")).toContain("library");

  // Disabling keeps the row; activeUser keeps them out. Enabling again (or approving) grants it.
  await updateUser(app, "zhao", { disabled: true });
  expect(await roleIn(app, "library", "zhao")).toBe("reader");
  expect(await accessibleSpaces(app, "zhao")).toEqual([]);
  await updateUser(app, "zhao", { disabled: false });
  expect(await accessibleSpaces(app, "zhao")).toContain("library");
  await updateUser(app, "chen", { disabled: false });
  expect(await roleIn(app, "library", "chen")).toBe("reader");
  expect(await accessibleSpaces(app, "chen")).toContain("library");
  await updateUser(app, "zhou", { status: "active" });
  expect(await roleIn(app, "library", "zhou")).toBe("reader");

  // A capability change is not a status change: someone taken out of the library space by hand stays out.
  await run(app.db, "delete from space_members where space_id='library' and user_id='zhao'");
  await app.events.emit("member-access", "zhao");
  expect(await roleIn(app, "library", "zhao")).toBeNull();
  await updateUser(app, "zhao", { disabled: false });
  expect(await roleIn(app, "library", "zhao")).toBeNull();

  // Pointing to another space grants that one and leaves the old rows in place.
  point(app, "other");
  await grantLibraryReaders(app);
  expect(await roleIn(app, "other", "wang")).toBe("reader");
  expect(await roleIn(app, "library", "wang")).toBe("reader");
  expect(await roleIn(app, "library", "lin")).toBe("manager");
});

it("全库的决定人是有 settings.manage 的人，只管理这个共享空间的人不在其中", async () => {
  const app = await setup();
  point(app, "library");
  await addMember(app, "library", "lin", "manager");
  const role = await saveRole(app, { id: "settings-admin", name: "设置管理", scope: "global", permissions: ["settings.manage"] });
  await setUserRole(app, "wang", role.id);
  expect(libraryDecision()).toEqual({ action: "settings.manage" });
  const makers = await decisionMakers(app, libraryDecision());
  expect(makers).toContain("wang");
  expect(makers).toContain("owner");
  expect(makers).not.toContain("lin");
  expect(await decisionMakers(app, { action: "space.manage", spaceId: (await requireLibraryTarget(app)).spaceId })).toContain("lin");
});

it("原主人只授权到空间的材料条目不能再分享到全库，授权了全库的可以", async () => {
  const app = await setup();
  point(app, "library");
  await addMember(app, "mall", "wang", "editor");
  await addMember(app, "mall", "lin", "manager");
  await grantLibraryReaders(app);
  const caller = (userId: string) => ({ userId, runId: null });
  const share = async (reshare: "space" | "library") => {
    const original = await upsertSource(app, { spaceId: personalSpaceId("wang"), kind: "chat", uri: `chat:plan-${reshare}`, title: "排期讨论", text: "第一行：先定范围" });
    const p: Proposal = await submitProposal(app, caller("wang"), { kind: sourceShareProposalKind.id,
      input: { source: `src:${original.id}`, to: { level: "space", spaceId: "mall" }, content: { continuous: true, reshare } } });
    const done = await decideProposal(app, caller("lin"), p.ref, { action: "adopt", version: p.version });
    return done.resultRefs[0].slice(4);
  };
  const library = await requireLibraryTarget(app);
  expect(library).toEqual({ spaceId: "library" });
  const narrow = await share("space");
  expect(await status(() => checkReshare(app, "lin", narrow, { level: "library" }))).toBe(403);
  const wide = await share("library");
  expect(await checkReshare(app, "lin", wide, { level: "library" })).toMatchObject({ entry: { id: wide } });
});

it("命令行批准待审账号（approveUser，不起服务）后它是全库空间的读者", async () => {
  const app = await setup();
  point(app, "library");
  await createUser(app, { id: "zhou", name: "小周", status: "pending" });
  expect(await roleIn(app, "library", "zhou")).toBeNull();
  await approveUser(app, "zhou");
  expect(await roleIn(app, "library", "zhou")).toBe("reader");
  expect(await accessibleSpaces(app, "zhou")).toContain("library");
});
