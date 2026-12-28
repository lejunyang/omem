import { expect, it } from "vitest";
import { testApp } from "../../../helpers.ts";
import { callTool, contextToolNames, type ToolContext } from "../../../../src/agents/tools.ts";
import { createSpace, findSpace, getSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, removeMember, setUserRole } from "../../../../src/core/users.ts";
import { can, saveRole } from "../../../../src/kernel/identity/permissions.ts";
import { answerAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { levelOf, listAttentionRules, saveAttentionRule } from "../../../../src/context/sources/intake/attention.ts";
import { spaceJobUser } from "../../../../src/kernel/identity/space-jobs.ts";

async function fixture() {
  const app = await testApp();
  const { id: userId } = await createUser(app, { id: "maker", name: "小林" });
  const ctx: ToolContext = { app, userId, spaceId: "personal-maker", spaces: null, actor: "agent", tools: null, runId: null };
  return { app, ctx, userId };
}

it("成员以自己的身份新建空间，只能关联自己有管理权的两端，确认站点时再查授权", async () => {
  const { app, ctx, userId } = await fixture();
  try {
    const project = { id: "project", name: "项目 A" };
    const mine = { ...ctx, spaces: [ctx.spaceId], writable: [ctx.spaceId] };
    expect(await contextToolNames(mine)).toContain("create_space");
    expect(await callTool(mine, "create_space", project)).toMatchObject({ isError: false });
    expect(await can(app, userId, "space.manage", project.id)).toBe(true);
    expect(await spaceJobUser(app, project.id)).toBe(userId);
    expect((await callTool(mine, "create_space", { id: "out", name: "范围外" })).isError).toBe(true);
    expect((await callTool(ctx, "create_space", { name: "另一个个人空间", kind: "personal" })).isError).toBe(true);
    await createSpace(app, { id: "other", name: "项目 B" });
    const pair = { a: "project", b: "other", note: "共用文档" };
    await addMember(app, pair.b, userId, "editor");
    expect((await callTool(ctx, "relate_spaces", pair)).isError).toBe(true);
    await addMember(app, pair.b, userId, "manager");
    expect((await callTool(ctx, "relate_spaces", pair)).isError).toBe(false);
    const proposal = { space: project.id, host: "example.test", evidence: "项目 A 的演示页面" };
    expect((await callTool(ctx, "link_site", proposal)).isError).toBe(false);
    const [ask] = await listAsks(app, { userId });
    await removeMember(app, project.id, userId);
    await expect(answerAsk(app, ask.id, { approved: true, by: userId })).rejects.toThrow(/管理空间|没有权限/);
    expect((await getSpace(app, project.id)).settings.sites).toBeUndefined();
  } finally { app.db.close(); }
});

it("分级规则按空间保存和匹配，不能拿另一条规则的编号修改或删除", async () => {
  const { app, ctx, userId } = await fixture();
  try {
    const space = "demo";
    await createSpace(app, { id: space, name: "示例" });
    await saveRole(app, { id: "levels", name: "材料分级", scope: "space", permissions: ["space.read", "sources.levels.edit", "sources.edit"] });
    const rule = { name: "示例归档", level: "reference", conditions: { field: "title", op: "contains", value: "归档" } };
    const other = await saveAttentionRule(app, { ...rule, enabled: false });
    const set = { action: "save", rule, space };
    expect((await callTool(ctx, "attention_rules", set)).isError).toBe(true);
    await addMember(app, space, userId, "levels");
    expect((await callTool(ctx, "attention_rules", { ...set, id: other.id })).isError).toBe(true);
    expect((await callTool(ctx, "attention_rules", { action: "delete", space, id: other.id })).isError).toBe(true);
    expect((await callTool(ctx, "attention_rules", set)).isError).toBe(false);
    expect(await listAttentionRules(app)).toHaveLength(2);
    for (const spaceId of [space, ctx.spaceId]) {
      const result = await upsertSource(app, { spaceId, kind: "doc", uri: "notes", title: "归档材料", text: "第一版" });
      expect((await levelOf(app, result.id)).level).toBe(spaceId === space ? "reference" : "normal");
    }
  } finally { app.db.close(); }
});

it("接入仓库授权不附送本机路径或账号，持有人同意后仍按发起人的最新权限执行", async () => {
  const { app, ctx, userId } = await fixture();
  try {
    app.config.approvals.waitSeconds = 0;
    const args = { repository: "demo", create: true, id: "demo" };
    expect(await contextToolNames(ctx)).not.toContain("connect_repository");
    await saveRole(app, { id: "repo-adder", name: "接入仓库", scope: "global", permissions: ["spaces.create", "coding.repositories"] });
    await setUserRole(app, userId, "repo-adder");
    expect(await contextToolNames(ctx)).toContain("connect_repository");
    expect((await callTool(ctx, "connect_repository", { ...args, repository: app.home })).isError).toBe(true);
    expect((await callTool(ctx, "connect_repository", args)).text).toContain("批准");
    const [ask] = await listAsks(app, { userId: "owner" });
    await expect(answerAsk(app, ask.id, { by: userId, approved: true })).rejects.toThrow();
    await setUserRole(app, userId, "member");
    await answerAsk(app, ask.id, { by: "owner", approved: true });
    expect(await findSpace(app, "demo")).toBeNull();
    await setUserRole(app, userId, "repo-adder");
    expect((await callTool(ctx, "connect_repository", args)).text).toContain("批准");
    const [retry] = await listAsks(app, { userId: "owner", status: "pending" });
    await answerAsk(app, retry.id, { by: "owner", approved: true });
    expect(await can(app, userId, "space.manage", "demo")).toBe(true);
  } finally { app.db.close(); }
});
