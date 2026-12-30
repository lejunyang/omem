import { afterEach, expect, it } from "vitest";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { addMessage, createThread } from "../../../src/kernel/agent/session/threads.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { setLarkClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { all, one } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { testApp } from "../../helpers.ts";

afterEach(() => setLarkClient(null));

it("registers the people the owner @-s as users, with their Feishu identity, email and the spaces named", async () => {
  const app = await testApp();
  await createSpace(app, { id: "proj", name: "项目 A" });
  setLarkClient({
    im: { chatMembers: { get: async () => ({ code: 0, data: { items: [{ member_id: "ou_wang", name: "小王" }, { member_id: "ou_li", name: "小李" }], has_more: false } }) } },
    contact: { user: { get: async ({ path }: { path: { user_id: string } }) => ({ code: 0, data: { user: path.user_id === "ou_wang" ? { enterprise_email: "wang@example.com" } : {} } }) } },
  } as never);
  const thread = await createThread(app, { spaceId: "personal", channel: "lark", key: "oc_team", userId: "owner" });
  const said = await addMessage(app, thread.id, "user", "把 @小王 @小李 加成用户，项目 A 可写", null, {});
  const r = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "加用户", input: { conversationId: thread.id, messageIds: [said] } });
  const ctx = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: r.id, spaceId: "personal", spaces: null, tools: null, actor: "agent" })))!;
  const denied = await callTool(ctx, "add_users", { people: ["小王"], spaces: [{ space: "项目 A", role: "editor" }, { space: "personal" }] });
  expect(denied.text).toContain("个人空间不能添加其他成员");
  expect(await one(app.db, "select id from users where name = '小王'")).toBeFalsy();
  const out = await callTool(ctx, "add_users", { people: ["小王", "小李"], spaces: [{ space: "项目 A", role: "editor" }] });
  expect(out.isError, out.text).toBe(false);
  const wang = (await one<{ id: string; email: string | null }>(app.db, "select id, email from users where name = '小王'"))!;
  expect(wang.email).toBe("wang@example.com");
  expect(await one(app.db, "select 1 from identities where user_id = ? and channel = 'lark' and external_id = 'ou_wang'", wang.id)).toBeTruthy();
  expect((await all<{ user_id: string; role: string }>(app.db, "select user_id, role from space_members where space_id = 'proj' order by user_id")).map((m) => m.role)).toEqual(["editor", "editor"]);
  // Asked again with another space: the same accounts, one more membership.
  await createSpace(app, { id: "docs", name: "文档" });
  await callTool(ctx, "add_users", { people: ["小王"], spaces: [{ space: "docs", role: "reader" }] });
  expect(await all(app.db, "select id from users where name = '小王'")).toHaveLength(1);
  expect((await one<{ role: string }>(app.db, "select role from space_members where space_id = 'docs' and user_id = ?", wang.id))?.role).toBe("reader");

  // A colleague's words in the group do not add anyone.
  const theirs = await addMessage(app, thread.id, "user", "把我也加成用户", null, { asker: "小周" });
  const r2 = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "加我", input: { conversationId: thread.id, messageIds: [theirs] } });
  const ctx2 = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: r2.id, spaceId: "personal", spaces: null, tools: null, actor: "agent" })))!;
  expect((await callTool(ctx2, "add_users", { people: ["小李"] })).text).toContain("只听本人");
  app.db.close();
});

it("管理成员和管理空间分别验证，分配成员不能替别人改登录身份", async () => {
  const app = await testApp();
  const { addMember, createUser, identityOwner } = await import("../../../src/core/users.ts");
  await createUser(app, { id: "manager", name: "小林", role: "admin" });
  await createUser(app, { id: "alice", name: "小王", email: "wang@example.com" });
  await createSpace(app, { id: "proj", name: "项目 A" });
  setLarkClient({ contact: { user: { get: async () => ({ code: 0, data: { user: { enterprise_email: "wang@example.com" } } }) } } } as never);
  const { rememberPerson } = await import("../../../src/adapters/channels/lark/identity/lark-people.ts");
  await rememberPerson(app, { botOpenId: "ou_wang", name: "小王" });
  const ctx = { app, runId: null, userId: "manager", spaceId: "personal-manager", spaces: null, tools: null, actor: "user" as const };
  const args = { people: ["ou_wang"], spaces: [{ space: "proj", role: "reader" }] };
  expect((await callTool({ ...ctx, userId: "alice" }, "add_users", args)).deniedCapability).toBe("settings.members");
  await addMember(app, "proj", "manager", "manager");
  expect((await callTool({ ...ctx, writable: [] }, "add_users", args)).isError).toBe(true);
  const result = await callTool(ctx, "add_users", args);
  expect(result.text).toContain("已是用户");
  expect(await identityOwner(app, "lark", "ou_wang")).toBeFalsy();
  expect(await one(app.db, "select role from space_members where space_id='proj' and user_id='alice'")).toEqual({ role: "reader" });
  expect(await one(app.db, "select actor from audit_events where action='space.member' and target='proj'")).toEqual({ actor: "manager" });
  app.db.close();
});

it("主人按名字指定全局角色，参照成员时包含直接加入的只读空间，不复制个人空间", async () => {
  const app = await testApp();
  const { addMember, createUser, getUser } = await import("../../../src/core/users.ts");
  const { saveRole } = await import("../../../src/kernel/identity/permissions.ts");
  const { rememberPerson } = await import("../../../src/adapters/channels/lark/identity/lark-people.ts");
  await saveRole(app, { id: "project-team", name: "项目组", scope: "global", permissions: ["memory.write@*"] });
  await saveRole(app, { id: "project-write", name: "项目编辑", scope: "space", permissions: ["space.read", "memory.write"] });
  await createUser(app, { id: "lead", name: "小林", email: "lin@example.com", role: "project-team" });
  await createUser(app, { id: "manager", name: "小李", role: "admin" });
  await createSpace(app, { id: "proj", name: "项目 A" });
  await createSpace(app, { id: "docs", name: "文档" });
  await addMember(app, "proj", "lead", "project-write");
  await addMember(app, "docs", "lead", "reader");
  await rememberPerson(app, { botOpenId: "ou_wang", name: "小王", email: "wang@example.com" });
  const ctx = { app, runId: null, userId: "owner", spaceId: "personal", spaces: null, tools: null, actor: "user" as const };
  const add = (options: object, extra = {}) => callTool({ ...ctx, ...extra }, "add_users", { people: ["ou_wang"], ...options });
  const target = () => one<{ id: string }>(app.db, "select id from users where email='wang@example.com'");
  for (const options of [{ role: "主人" }, { role: "reader" }, { copy_from: "owner" }, { copy_from: "不存在" },
    { role: "项目组", spaces: [{ space: "docs", role: "admin" }] }])
    expect((await add(options)).isError).toBe(true);
  for (const options of [{ role: "admin" }, { copy_from: "lead" }])
    expect((await add(options, { userId: "manager" })).isError).toBe(true);
  expect((await add({ copy_from: "lead" }, { writable: ["proj"] })).isError).toBe(true);
  expect(await target()).toBeFalsy();
  const readOnly = await add({ copy_from: "小林", copy_spaces_as: "reader" });
  expect(readOnly.text).toContain("全局角色 成员");
  expect(readOnly.text).toContain("proj reader");
  const copied = await add({ copy_from: "lin" });
  expect(copied.text).toContain("项目组");
  expect(copied.text).toContain("docs reader");
  expect(copied.text).toContain("proj project-write");
  expect(copied.text).toContain("所有共享空间");
  const id = (await target())!.id;
  expect((await getUser(app, id)).role).toBe("project-team");
  const memberships = () => all(app.db, "select space_id,role from space_members where user_id=? order by space_id", id);
  const before = await memberships();
  expect(before).not.toContainEqual(expect.objectContaining({ space_id: "personal-lead" }));
  expect((await add({ copy_from: "小林", copy_spaces_as: "reader" })).text).toContain("无法按只读分配");
  expect(await memberships()).toEqual(before);
  const limited = await add({ role: "成员", copy_from: "小林", copy_spaces_as: "reader" });
  expect(limited.text).toContain("proj reader");
  expect((await getUser(app, id)).role).toBe("member");
  expect(await one(app.db, "select actor from audit_events where action='user.role' and target=?", id)).toEqual({ actor: "owner" });
  const changed = await add({ people: ["user:" + id], role: "项目组", spaces: [{ space: "项目 A", role: "项目编辑" }] });
  expect(changed.text).toContain("proj project-write");
  expect((await getUser(app, id)).role).toBe("project-team");
  expect(await memberships()).toEqual(before);
  app.db.close();
});
