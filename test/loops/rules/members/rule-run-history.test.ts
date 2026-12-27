import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId, removeMember } from "../../../../src/core/users.ts";
import * as duplicates from "../../../../src/context/sources/links/duplicates.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { setVisibility } from "../../../../src/kernel/identity/visibility.ts";
import { addRunEvent, createRun, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { assignRun, releaseAssignment } from "../../../../src/kernel/identity/run-subjects.ts";
import { testApp } from "../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>, ctx: ToolContext;
const member = "lin", team = "team";
const read = (id: string, caller = ctx) => callTool(caller, "read_run", { run: id });
const list = (caller = ctx, limit = 20) => callTool(caller, "list_runs", { kind: "ask,code", limit });
const direct = (): ToolContext => ({ ...ctx, userId: member, runId: null });

beforeEach(async () => {
  app = await testApp();
  await createSpace(app, { id: team, name: "项目 A" });
  await createUser(app, { id: member, name: "小林" });
  await addMember(app, team, member, "reader");
  const rule = await createRun(app, { userId: "owner", kind: "agent", title: "整理进度", spaceId: team, taken: true });
  ctx = { app, runId: rule.id, userId: "owner", actor: "agent", spaceId: team, spaces: null, tools: null };
});

afterEach(() => {
  releaseAssignment(ctx.runId!);
  app.db.close();
});

it("只借登录、为成员做和换回本人时，按当次授权过滤同一空间里的运行，再取前几条", async () => {
  const shared = await createRun(app, { userId: member, kind: "ask", title: "项目 A 的进度", spaceId: team, input: { spaces: [team] }, taken: true });
  const hidden = await createRun(app, { userId: "owner", kind: "ask", title: "项目 A 的进度", spaceId: team, input: { spaces: [team] }, taken: true });
  await run(app.db, "update runs set created_at='2026-01-01' where id=?", shared.id);
  await setRunOutput(app, hidden.id, { answer: "发起人的答复" });

  expect((await read(hidden.id, direct())).isError).toBe(true);
  expect((await read(shared.id, direct())).isError).toBe(false);
  await assignRun(app, ctx.runId!, member);
  expect((await read(hidden.id)).text).toContain("发起人的答复");
  expect((await list(ctx, 1)).text).toContain(hidden.id);

  await assignRun(app, ctx.runId!, member, true);
  expect((await read(shared.id)).isError).toBe(false);
  expect.soft((await read(hidden.id)).isError).toBe(true);
  expect.soft((await list(ctx, 1)).text).toContain(shared.id);
  expect.soft((await list()).text).not.toContain(hidden.id);
  await addMember(app, team, member, "editor");
  expect((await read(hidden.id)).text).toContain("发起人的答复");
  await removeMember(app, team, member);
  expect((await read(hidden.id)).isError).toBe(true);
  expect((await list()).text).not.toContain(shared.id);

  await assignRun(app, ctx.runId!, null);
  expect((await read(hidden.id)).text).toContain("发起人的答复");
});

it("成员能看的运行也要过发起人的范围，子运行、实时进度和工具输出同样处理", async () => {
  const parent = await createRun(app, { userId: member, kind: "ask", spaceId: team, title: "公开进度", input: { spaces: [team] }, taken: true });
  const ownerOnly = await createRun(app, { userId: "owner", kind: "ask", parentId: parent.id, spaceId: team, title: "仅发起人可看", input: { spaces: [team] }, taken: true });
  const memberOnly = await createRun(app, { userId: member, kind: "ask", parentId: parent.id, spaceId: team, title: "含成员个人空间", input: { spaces: [team, personalSpaceId(member)] }, taken: true });
  await addRunEvent(app, parent.id, "tool", { id: "t1", title: "命令参数", status: "completed", output: "命令原文" });
  app.config.members.ownerSeesPersonal = false;
  expect((await read(memberOnly.id)).isError).toBe(true);
  expect((await read(memberOnly.id, direct())).isError).toBe(false);
  expect((await read(ownerOnly.id, direct())).isError).toBe(true);
  await assignRun(app, ctx.runId!, member, true);
  expect((await read(memberOnly.id)).isError).toBe(true);
  expect((await list()).text).not.toContain(memberOnly.id);
  const result = await read(parent.id);
  expect(result.text).toContain("公开进度");
  expect.soft(result.text).not.toMatch(/仅发起人可看|含成员个人空间|命令参数|命令原文/);
  expect.soft((await list()).text).not.toContain(ownerOnly.id);

  app.config.members.ownerSeesPersonal = true;
  expect((await read(parent.id)).text).toContain("含成员个人空间");
  expect((await read(memberOnly.id)).isError).toBe(false);
  expect.soft((await read(parent.id)).text).not.toMatch(/仅发起人可看|命令参数|命令原文/);
  const scoped = { ...ctx, spaces: [team] };
  expect.soft((await read(memberOnly.id, scoped)).isError).toBe(true);
  expect.soft((await list(scoped)).text).not.toContain(memberOnly.id);
  expect.soft((await read(parent.id, scoped)).text).not.toContain("含成员个人空间");
});

it("没有看评审的权限时，列表不附错误，详情只显示运行状态和标题", async () => {
  const code = await createRun(app, { userId: member, kind: "code", spaceId: team, title: "项目 A 的交办", input: { spaces: [team] }, taken: true });
  await setRunOutput(app, code.id, { summary: "评审结论" });
  await run(app.db, "update runs set status='failed', error='评审详情' where id=?", code.id);
  const expected = await read(code.id, direct());
  expect(expected.text).toContain("项目 A 的交办");
  expect(expected.text).not.toContain("评审");
  await assignRun(app, ctx.runId!, member, true);
  expect.soft(await read(code.id)).toEqual(expected);
  expect.soft((await list()).text).not.toContain("评审详情");

  await addMember(app, team, member, "editor");
  expect((await read(code.id)).text).toContain("评审结论");
  expect((await list()).text).toContain("评审详情");
});

it("运行记录和报告按双方权限隐藏受限引用，再截断和分页", async () => {
  const source = await upsertSource(app, { kind: "doc", spaceId: team, uri: "demo:run", title: "受限", text: "说明" });
  const link = `[内部说明](src:${source.id}#L1)`;
  await setVisibility(app, source.id, "restricted");
  const parent = await createRun(app, { userId: member, kind: "ask", spaceId: team, title: "进展" + link, input: { spaces: [team], boardTaskId: "demo" }, taken: true });
  await createRun(app, { userId: member, kind: "ask", title: "子任务" + link, parentId: parent.id, spaceId: team, input: { spaces: [team] }, taken: true });
  const answer = "甲".repeat(7992) + link + "尾声" + link;
  await setRunOutput(app, parent.id, { summary: "结论" + link, answer });
  await addRunEvent(app, parent.id, "text", { text: "说明" + link });
  await run(app.db, "update runs set status='failed', error=? where id=?", "乙".repeat(91) + link, parent.id);
  const page = (offset: number) => callTool(ctx, "read_run", { run: parent.id, offset });
  const original = await read(parent.id);
  expect(original.text).toContain("结论" + link);
  await assignRun(app, ctx.runId!, member);
  expect((await page(7992)).text).toBe(link + "尾声" + link);
  await assignRun(app, ctx.runId!, member, true);
  const lookups = vi.spyOn(duplicates, "canonicalSourceId");
  let detail: Awaited<ReturnType<typeof read>>;
  try {
    detail = await read(parent.id);
    expect(lookups.mock.calls.filter(([, id]) => id === source.id)).toHaveLength(1);
  } finally {
    lookups.mockRestore();
  }
  expect(detail.text).toContain("子任务");
  expect(detail.text).toContain("结论");
  for (const result of [await list(), detail, await page(0), await page(8000)]) {
    expect.soft(result.text.includes("内部说明")).toBe(false);
    expect.soft(result.text.includes(source.id)).toBe(false);
  }
  expect.soft((await page(7992)).text).toBe("（引用不可见）尾声（引用不可见）");
  await setVisibility(app, source.id, "restricted", [member]);
  expect((await list()).text).toContain("进展" + link);
  expect((await read(parent.id)).text).toContain("子任务" + link);
  expect((await page(7992)).text).toBe(link + "尾声" + link);
  await run(app.db, "delete from source_viewers where source_id=? and user_id=?", source.id, member);
  expect((await read(parent.id)).text).not.toContain(source.id);
});
