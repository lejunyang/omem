import { resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { run, withinTx } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId, removeMember } from "../../../../src/core/users.ts";
import { addPerson } from "../../../../src/context/items/members/people.ts";
import { addItemEvent, upsertItem } from "../../../../src/context/items/store.ts";
import * as duplicates from "../../../../src/context/sources/links/duplicates.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { addScope } from "../../../../src/kernel/agent/run/run-scope.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { assignRun, releaseAssignment } from "../../../../src/kernel/identity/run-subjects.ts";
import { setVisibility } from "../../../../src/kernel/identity/visibility.ts";
import { saveFlow } from "../../../../src/loops/flows/definitions.ts";
import { startLongTask } from "../../../../src/loops/supervise/long-tasks.ts";
import { testApp } from "../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>, ctx: ToolContext;
const member = "lin", team = "team";
const read = (id: string, caller = ctx) => callTool(caller, "read_item", { item_id: id });
const list = (caller = ctx) => callTool(caller, "list_items", { space: "*", with_timeline: true });
const direct = (): ToolContext => ({ ...ctx, userId: member, runId: null });
const grant = (cap: string, effect = "allow") => run(app.db,
  "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,?,'space',?,?,'0','owner')", member, cap, team, effect);
const item = (title: string, userId = "owner", spaceId = team) => upsertItem(app, undefined, { userId, title, spaceId });

beforeEach(async () => {
  app = await testApp();
  app.config.agents.profiles.push({ id: "demo", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: {}, idleTimeoutMs: 60000 });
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

it("同名事项和时间线按双方能看的范围取交集，变更授权后立即更新", async () => {
  const hidden = await item("确认排期");
  const own = await item("确认排期", member);
  await addItemEvent(app, hidden.id, "updated", "发起人进展");
  await addItemEvent(app, own.id, "updated", "成员进展");
  expect((await read(hidden.id, direct())).isError).toBe(true);
  expect((await read(own.id, direct())).text).toContain("成员进展");
  const original = await list();
  await assignRun(app, ctx.runId!, member);
  expect(await list()).toEqual(original);
  expect((await read(hidden.id)).text).toContain("发起人进展");

  await assignRun(app, ctx.runId!, member, true);
  expect.soft((await read(hidden.id)).isError).toBe(true);
  expect((await read(own.id)).text).toContain("成员进展");
  const limited = await list();
  expect.soft(limited.text).not.toContain(hidden.id);
  expect.soft(limited.text).not.toContain("发起人进展");
  expect(limited.text.includes(own.id)).toBe(original.text.includes(own.id));
  await grant("items.view");
  expect((await list()).text).toContain("发起人进展");
  expect((await read(hidden.id)).text).toContain("发起人进展");
  await removeMember(app, team, member);
  expect.soft((await read(hidden.id, { ...ctx, itemDiscoverySpaces: null })).isError).toBe(true);
  expect.soft((await list({ ...ctx, itemDiscoverySpaces: null })).text).not.toContain("发起人进展");

  await assignRun(app, ctx.runId!, null);
  expect(await list()).toEqual(original);
});

it("可读事项不带出另一方看不到的上层、子项、材料、关联运行、工作文件或流程", async () => {
  const parent = await item("发起人的上层");
  const own = await item("成员事务", member);
  const hidden = await item("发起人的子项");
  const shared = await item("双方可看的子项", member);
  await run(app.db, "update items set parent_id=? where id=?", parent.id, own.id);
  await run(app.db, "update items set parent_id=? where id in (?,?)", own.id, hidden.id, shared.id);
  await grant("flows.view", "deny");
  await saveFlow(app, JSON.stringify({ id: "demo", name: "项目流程", stages: [{ id: "plan", name: "核对", by: "wait" }] }), "user");
  for (const restricted of [true, false]) {
    const name = restricted ? "受限" : "共同";
    for (const kind of ["chat", "work"] as const) {
      const source = await upsertSource(app, { spaceId: team, kind, uri: kind + "/" + name, title: name + kind, text: "示例", meta: { links: { item: own.id } } });
      if (restricted) await setVisibility(app, source.id, "restricted");
      if (kind === "chat") await run(app.db,
        "insert into item_materials(item_id,kind,ref,label,created_at) values(?,'source',?,?,?)", own.id, source.id, name + kind, "2026-01-01");
    }
  }
  const linked = await createRun(app, { userId: "owner", kind: "ask", spaceId: team, title: "受限运行", input: { spaces: [team] }, taken: true });
  await addScope(app, linked.id, "item", own.id);
  const allowed = await createRun(app, { userId: member, kind: "ask", spaceId: team, title: "共同运行", input: { spaces: [team] }, taken: true });
  await addScope(app, allowed.id, "item", own.id);
  expect((await read(own.id)).text).toContain("受限运行");
  expect((await read(own.id)).text).toContain("项目流程");
  await assignRun(app, ctx.runId!, member, true);
  const result = await read(own.id);
  expect(result.isError, result.text).toBe(false);
  expect.soft(result.text).not.toMatch(/发起人的上层|发起人的子项|受限/);
  expect.soft(result.text).not.toContain(parent.id);
  expect.soft(JSON.parse(result.text).flow).toBeNull();
  expect(result.text).toContain("双方可看的子项");
  expect(result.text).toContain("共同chat");
  expect(result.text).toContain("共同work");
  expect(result.text).toContain("共同运行");
  await grant("sources.view", "deny");
  expect((await read(own.id)).text).not.toMatch(/共同work|共同chat/);
});

it("候选、个人空间和待核对的进展只对各自能看的人开放", async () => {
  const hidden = await upsertItem(app, undefined, { userId: "owner", spaceId: team, title: "待定", status: "candidate" });
  const own = await item("项目 A");
  const personal = await item("私下笔记", member, personalSpaceId(member));
  await run(app.db, "update items set visibility='private' where id=?", personal.id);
  await grant("items.view");
  await run(app.db, "insert into item_update_proposals(id,item_id,user_id,from_space,note,source_refs,created_at) values(?,?,'owner',?,?,'[]',?)",
    "pending", own.id, team, "只给本人核对", "2026-12-01");
  const proposals = (caller = ctx) => callTool(caller, "list_item_proposals", {});
  expect((await proposals()).text).toContain("只给本人核对");
  expect((await proposals(direct())).text).toBe("[]");
  expect((await read(personal.id, direct())).isError).toBe(false);
  await assignRun(app, ctx.runId!, member, true);
  expect((await read(personal.id)).isError).toBe(true);
  expect.soft((await read(hidden.id)).isError).toBe(true);
  expect.soft((await callTool(ctx, "list_items", { status: "candidate" })).text).not.toContain(hidden.id);
  expect.soft((await proposals()).text).toBe("[]");
  expect.soft((await read(own.id)).text).not.toContain("toCheck");
});

it("共同的线和长任务沿用成员的读取权限", async () => {
  const source = await upsertSource(app, { kind: "doc", spaceId: team, uri: "demo:line", title: "受限", text: "说明" });
  await setVisibility(app, source.id, "restricted");
  const link = `[内部说明](src:${source.id}#L1)`;
  const line = await upsertItem(app, undefined, { userId: "owner", title: "共同的线" + link, spaceId: team, kind: "line" });
  await addPerson(app, line.id, "owner", {}, "owner");
  const child = await upsertItem(app, undefined, { userId: "owner", title: "核对" + link, spaceId: team, waitingOn: "确认" + link });
  await run(app.db, "update items set parent_id=? where id=?", line.id, child.id);
  const task = await startLongTask(app, { userId: "owner", spaceId: team, goal: "整理对照", ai: { profile: "demo" } });
  const overview = (caller = ctx) => callTool(caller, "read_line_overview", { line: line.id });
  const status = (caller = ctx) => callTool(caller, "long_task_status", { task_id: task.id });
  const original = (await overview()).text;
  expect(original).toContain("共同的线" + link);
  expect(original).toContain("确认" + link);
  expect((await status()).text).toContain("整理对照");
  expect((await overview(direct())).isError).toBe(true);
  expect((await status(direct())).isError).toBe(true);
  await assignRun(app, ctx.runId!, member, true);
  expect.soft((await overview()).isError).toBe(true);
  expect.soft((await status()).isError).toBe(true);
  await grant("items.view");
  expect((await status()).text).toContain("整理对照");
  expect.soft((await overview()).isError).toBe(true);
  await grant("work.view");
  const visible = (await overview()).text;
  expect(visible).toContain("共同的线");
  expect(visible).toContain("核对");
  expect.soft(visible).not.toContain(source.id);
  expect.soft(visible).not.toContain("内部说明");
  await setVisibility(app, source.id, "restricted", [member]);
  expect((await overview()).text).toContain("确认" + link);
});

it("可共享的事项只列双方都能读的引用，子项数不计私下事项", async () => {
  await grant("items.view");
  const hidden = await upsertSource(app, { kind: "doc", spaceId: team, uri: "demo:hidden", title: "受限", text: "说明" });
  const shared = await upsertSource(app, { kind: "doc", spaceId: team, uri: "demo:shared", title: "公开", text: "说明" });
  await setVisibility(app, hidden.id, "restricted");
  const refs = [`src:${hidden.id}#L1`, `src:${shared.id}#L1`];
  const parent = await item("外部事项", "owner", "personal");
  const link = `[内部说明](${refs[0]})`;
  const readable = await upsertItem(app, undefined, { userId: "owner", spaceId: team, title: "核对安排" + link, detail: "参见" + link,
    waitingOn: "确认" + link, sourceRefs: refs, watch: { query: "查阅" + link, sources: [refs[0], shared.id] } });
  const child = await item("可读子项" + link, member);
  const at = readable.createdAt;
  await run(app.db, "insert into item_next(id,item_id,text,why,refs,kind,status,created_at,updated_at) values('nx-demo',?,?,?,'[]','read','open',?,?)",
    readable.id, "下一步" + link, "因为" + link, at, at);
  await run(app.db, "update items set now=? where id=?", JSON.stringify({ text: "在办" + link, people: [], weeks: [{ label: "本周", text: link }], at, runId: null }), readable.id);
  const privateChild = await item("私下子项", member, personalSpaceId(member));
  await run(app.db, "update items set parent_id=? where id in (?,?)", readable.id, child.id, privateChild.id);
  await run(app.db, "update items set visibility='private' where id=?", privateChild.id);
  await run(app.db, "update items set parent_id=? where id=?", parent.id, readable.id);
  await addItemEvent(app, readable.id, "updated", `安排已确定，依据 ${refs[0]}`, "user", refs);
  await item("补充" + link);
  const original = await read(readable.id);
  expect(JSON.parse(original.text).next[0].text).toBe("下一步" + link);
  await assignRun(app, ctx.runId!, member);
  expect(await read(readable.id)).toEqual(original);
  await assignRun(app, ctx.runId!, member, true);
  // The same source occurs in two items, a timeline entry and its references.
  const lookups = vi.spyOn(duplicates, "canonicalSourceId");
  let listed: Awaited<ReturnType<typeof list>>, detail: Awaited<ReturnType<typeof read>>;
  try {
    listed = await list();
    expect(lookups.mock.calls.filter(([, id]) => id === hidden.id)).toHaveLength(1);
    lookups.mockClear();
    detail = await read(readable.id);
    expect.soft(lookups.mock.calls.filter(([, id]) => id === hidden.id)).toHaveLength(1);
  } finally {
    lookups.mockRestore();
  }
  expect(listed.text).toContain("下面 1 件在办");
  expect((await callTool(ctx, "list_items", { parent: parent.id })).text).not.toContain("核对安排");
  const checkLinks = (text: string, expected: string) => {
    const { item, children, next } = JSON.parse(text);
    expect.soft(item.waitingOn).toBe("确认" + expected);
    expect.soft(item.now.weeks[0].text).toBe(expected);
    expect.soft(item.watch.query).toBe("查阅" + expected);
    expect.soft(children[0].title).toBe("可读子项" + expected);
    expect.soft(next[0].text).toBe("下一步" + expected);
    expect.soft(next[0].why).toBe("因为" + expected);
  };
  checkLinks(detail.text, "（引用不可见）");
  expect.soft(JSON.parse(detail.text).item.watch.sources).toEqual([shared.id]);
  expect.soft(JSON.parse((await read(child.id)).text).parent.title).toBe("核对安排（引用不可见）");
  for (const result of [detail, listed]) {
    expect(result.text).toContain("安排已确定");
    expect(result.text).toContain(shared.id);
    expect.soft(result.text).not.toContain(hidden.id);
    expect.soft(result.text).not.toContain("内部说明");
    expect.soft(result.text).not.toContain(parent.id);
  }
  await setVisibility(app, hidden.id, "restricted", [member]);
  const allowed = await read(readable.id);
  checkLinks(allowed.text, link);
  expect(JSON.parse(allowed.text).item.watch.sources).toEqual([refs[0], shared.id]);
  expect(JSON.parse((await read(child.id)).text).parent.title).toBe("核对安排" + link);
  for (const result of [allowed, await list()]) {
    expect(result.text).toContain(hidden.id);
    expect(result.text).toContain("内部说明");
  }
});

it("为成员查长任务也不能借助成员读发起人看不到的私下事项", async () => {
  const task = await startLongTask(app, { userId: member, spaceId: personalSpaceId(member), goal: "个人核对", ai: { profile: "demo" } });
  await run(app.db, "update items set visibility='private' where id=?", task.itemId);
  expect((await read(task.itemId, direct())).isError).toBe(false);
  expect((await read(task.itemId)).isError).toBe(true);
  await assignRun(app, ctx.runId!, member, true);
  expect((await callTool(ctx, "long_task_status", { task_id: task.id })).isError).toBe(true);
});

it("规则查流程时只给双方能读的内容，个人流程回顾仍按各自清单隔离", async () => {
  await grant("items.view");
  const owner = await item("发起人的事项");
  const own = await item("成员的事项", member);
  await saveFlow(app, JSON.stringify({ id: "demo", name: "项目流程", stages: [{ id: "plan", name: "核对", by: "wait" }] }), "user");
  for (const target of [owner, own]) await run(app.db,
    "insert into item_flow_reviews(item_id,started_at,flow_id,user_id,ended_at,how,review,updated_at) values(?,'2026-12-01','demo',?,'2026-12-02','completed',?,'2026-12-02')",
    target.id, target.userId, JSON.stringify({ title: target.title }));
  const reviews = (caller = ctx) => callTool(caller, "read_flow_reviews", {});
  const flows = (caller = ctx) => callTool(caller, "list_flows", { item: owner.id });
  expect((await flows(direct())).isError).toBe(true);
  expect((await reviews(direct())).text).toContain(own.title);
  await assignRun(app, ctx.runId!, member);
  expect((await flows()).isError).toBe(false);
  expect((await reviews()).text).toContain(owner.title);
  await assignRun(app, ctx.runId!, member, true);
  expect.soft((await flows()).isError).toBe(true);
  expect.soft((await callTool(ctx, "list_flows", { item: own.id })).isError).toBe(true);
  expect.soft(JSON.parse((await reviews()).text).reviews).toEqual([]);
  const visible = JSON.parse((await callTool(ctx, "list_flows", {})).text).flows;
  expect.soft(visible).toContainEqual(expect.objectContaining({ id: "demo", editable: false }));
});

it("先按双方可见范围过滤，再取前一百件事项", async () => {
  await grant("items.view");
  await createSpace(app, { id: "other", name: "项目 B" });
  await addMember(app, "other", member, "reader");
  const open = await item("共同确认");
  await withinTx(app.db, async () => {
    for (let i = 0; i < 100; i++) await run(app.db,
      "insert into items(id,user_id,space_id,title,kind,status,priority,created_at,updated_at) values(?,'owner','other','待确认','todo','open',1,'2026-01-01','2026-01-01')", `hidden-${i}`);
  });
  const recent = () => callTool(ctx, "list_items", { space: "*" });
  expect((await recent()).text).not.toContain(open.id);
  await assignRun(app, ctx.runId!, member, true);
  const result = await recent();
  expect(result.text).toContain(open.id);
  expect(result.text).not.toContain("待确认");
});
