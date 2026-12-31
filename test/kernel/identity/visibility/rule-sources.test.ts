import { afterEach, expect, it, vi } from "vitest";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { remember } from "../../../../src/context/memory/store.ts";
import { closeReadProcess } from "../../../../src/context/search/read-process.ts";
import { resolveCodeRefs } from "../../../../src/context/sources/code/callgraph.ts";
import { recordFinding, reviseFinding } from "../../../../src/context/sources/findings.ts";
import * as duplicates from "../../../../src/context/sources/links/duplicates.ts";
import { writeProfileFact } from "../../../../src/context/sources/profiles.ts";
import { insertEntry, markRevoked } from "../../../../src/context/sources/shared/entries.ts";
import { deleteSource, purgeSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { loadRole } from "../../../../src/kernel/agent/load-role.ts";
import { addMessage, createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { assignRun, releaseAssignment } from "../../../../src/kernel/identity/run-subjects.ts";
import { setVisibility } from "../../../../src/kernel/identity/visibility.ts";
import { testApp } from "../../../helpers.ts";

const writer = { userId: "owner", runId: null, by: "user:owner" };
const spaceId = "team";
const apps: ToolContext[] = [];

async function setup() {
  const app = await testApp();
  await createUser(app, { id: "reader", name: "小林" });
  await createSpace(app, { id: spaceId, name: "项目 A" });
  await addMember(app, spaceId, "reader", "reader");
  const { id: runId } = await createRun(app, { userId: "owner", kind: "agent", spaceId, title: "核对项目材料",
    input: { rule: { id: "demo", runAs: ["reader"], runAsFor: "member" } } });
  const ctx: ToolContext = { app, userId: "owner", runId, spaceId, spaces: [spaceId], actor: "agent", role: "assistant",
    tools: new Set(loadRole("assistant", app).tools) };
  apps.push(ctx);
  const act = (forMember: boolean) => assignRun(app, runId, "reader", forMember);
  const call = (name: string, args: object) => callTool(ctx, name, args);
  const read = (source: string, as_cited?: string) => call("read_source", { source, as_cited });
  const note = (uri: string, title: string, space = spaceId) => upsertSource(app, { spaceId: space, kind: "note", uri, title, text: `# ${title}\n\n${title}正文` });
  return { app, ctx, act, call, read, note };
}

afterEach(() => {
  for (const { runId, app } of apps.splice(0)) {
    releaseAssignment(runId!);
    closeReadProcess(app);
    app.db.close();
  }
});

it("为成员做时，大纲和同名路径都不列受限材料，只借登录仍按发起人读", async () => {
  const { app, ctx, act, call, read, note } = await setup();
  const hidden = await note("private/plan.md", "未公开的方案");
  const open = await note("public/plan.md", "公开方案");
  await setVisibility(app, hidden.id, "restricted");
  const member = { ...ctx, userId: "reader", runId: null };
  expect((await callTool(member, "source_outline", { source: hidden.id })).isError).toBe(true);
  expect((await callTool(member, "source_outline", { source: open.id })).isError).toBe(false);
  await act(false);
  const outline = (source: string) => call("source_outline", { source });
  expect((await outline(hidden.id)).text).toContain("private/plan.md");
  expect((await read("plan.md")).text).toContain("private/plan.md");
  await act(true);
  expect((await outline(hidden.id)).isError).toBe(true);
  expect((await outline("private/plan.md")).isError).toBe(true);
  expect(await outline("plan.md")).toMatchObject({ isError: false, text: expect.stringContaining("public/plan.md") });
  const resolved = await read("plan.md");
  expect(resolved.text).toContain("公开方案正文");
  expect(resolved.text).not.toContain(hidden.id);
  expect((await outline(open.id)).isError).toBe(false);
  await setVisibility(app, hidden.id, "restricted", ["reader"]);
  expect((await outline(hidden.id)).text).toContain("private/plan.md");
  expect((await read("plan.md")).text).toContain("对应多个材料");
});

it("公开子文档不会在目录和路径里带出受限上级材料的标题或 id", async () => {
  const { app, act, call } = await setup();
  const parentUrl = "https://tenant.larkoffice.com/docx/Parent";
  const parent = await upsertSource(app, { spaceId, kind: "doc", uri: parentUrl, title: "未公开的列表", text: "草案" });
  const child = await upsertSource(app, { spaceId, kind: "doc", uri: "https://tenant.larkoffice.com/docx/Child", title: "团队手册", text: "说明", meta: { parentUrl } });
  await setVisibility(app, parent.id, "restricted");
  const list = (under?: string) => call("list_sources", { depth: 4, under });
  await act(false);
  expect((await list()).text).toContain("未公开的列表");
  await act(true);
  const root = await list();
  expect(root.text).toContain(child.id);
  expect(root.text).not.toContain("未公开的列表");
  expect(root.text).not.toContain(parent.id);
  expect((await list(`from:${parent.id}`)).text).not.toContain("未公开的列表");
});

it("引用时的原文受原材料权限约束，包括保留墓碑和已彻底移除的原件", async () => {
  const { app, act, read, note } = await setup();
  const { id } = await note("old.md", "未公布的数字");
  const row = await recordFinding(app, { kind: "info", summary: "早期数字", refs: [`src:${id}#L3`] }, writer);
  const cited = () => read(id, `sf:${row}`);
  await act(true);
  expect((await cited()).text).toContain("未公布的数字正文");
  await setVisibility(app, id, "restricted");
  expect((await cited()).isError).toBe(true);
  await deleteSource(app, id);
  expect((await cited()).isError).toBe(true);
  await purgeSource(app, id);
  expect((await cited()).isError).toBe(true);
  await act(false);
  expect((await cited()).text).toContain("未公布的数字正文");
});

it("分享条目按目标空间及原件限制读，撤销后只提示状态", async () => {
  const { app, act, read, note } = await setup();
  const original = await note("private.md", "分享的说明", "personal");
  const entry = await insertEntry(app, { sourceId: original.id, spaceId, createdBy: "owner", proposalId: null });
  await act(true);
  expect((await read(entry.id)).text).toContain("分享的说明正文");
  expect((await read(original.id)).isError).toBe(true);
  await setVisibility(app, original.id, "restricted");
  expect((await read(entry.id)).isError).toBe(true);
  await act(false);
  expect((await read(entry.id)).text).toContain("分享的说明正文");
  await act(true);
  await markRevoked(app, entry.id, "owner", "不再分享");
  expect((await read(entry.id)).text).toContain("撤销");
});

it("消息 id 在多份聊天里只选双方可见的副本，记忆另查成员的看记忆权限", async () => {
  const { app, act, read } = await setup();
  const chat = async (suffix: string, text: string) => upsertSource(app, { spaceId, kind: "chat", uri: `lark:oc_demo${suffix}`, title: "项目讨论", text });
  const hidden = await chat("", "个别意见");
  await setVisibility(app, hidden.id, "restricted");
  await run(app.db, "insert into lark_messages(message_id,chat_id,content,create_ms,source_id,line) values('om_demo','oc_demo','',1,?,1)", hidden.id);
  const memory = await remember(app, { spaceId, kind: "fact", content: "每周三更新排期" });
  const ref = `mem:${memory.id}`;
  await act(true);
  expect((await read("msg:om_demo")).isError).toBe(true);
  const open = await chat("@public", "公开意见");
  await run(app.db, "insert into lark_message_lines(message_id,source_id,line) values('om_demo',?,1)", open.id);
  expect((await read("msg:om_demo")).text).toContain("公开意见");
  expect((await read(ref)).text).toContain("每周三更新排期");
  await run(app.db, `insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by)
    values('reader','memories.view','space','team','deny','0','owner')`);
  expect((await read(ref)).isError).toBe(true);
  await act(false);
  expect((await read(ref)).text).toContain("每周三更新排期");
});

it("会话列表、按会话读和按消息读都不能借发起人权限读他的私聊", async () => {
  const { app, ctx, act, read, call, note } = await setup();
  const own = await createThread(app, { userId: "owner", spaceId, channel: "web", title: "预算草稿" });
  const theirs = await createThread(app, { userId: "reader", spaceId, channel: "web", title: "项目安排" });
  const hidden = await addMessage(app, own.id, "user", "未定金额");
  const open = await addMessage(app, theirs.id, "user", "项目安排已确定");
  const source = await note("handbook.md", "项目手册");
  const quote = `[手册](src:${source.id}#L3)`;
  const hiddenReply = await addMessage(app, own.id, "assistant", quote);
  const openReply = await addMessage(app, theirs.id, "assistant", quote);
  const thread = (conversation: string) => call("read_conversation", { conversation });
  const member = { ...ctx, userId: "reader", runId: null };
  expect((await callTool(member, "list_conversations", {})).text).toContain("项目安排");
  expect((await callTool(member, "read_conversation", { conversation: own.id })).isError).toBe(true);
  expect((await callTool(member, "read_conversation", { conversation: theirs.id })).text).toContain("项目安排已确定");
  await act(false);
  expect((await call("list_conversations", {})).text).not.toContain("项目安排");
  expect((await thread(theirs.id)).text).toContain("项目安排已确定");
  expect((await read(source.id, `msg:${hiddenReply}`)).text).toContain("项目手册正文");
  expect((await thread(own.id)).text).toContain("未定金额");
  expect((await read(`msg:${hidden}`)).text).toContain("未定金额");
  await act(true);
  const list = await call("list_conversations", {});
  expect(list.text).not.toContain("预算草稿");
  expect(list.text).not.toContain("项目安排");
  expect((await thread(own.id)).isError).toBe(true);
  expect((await read(`msg:${hidden}`)).isError).toBe(true);
  expect((await thread(theirs.id)).text).toContain("项目安排已确定");
  expect((await read(`msg:${open}`)).text).toContain("项目安排已确定");
  expect((await read(source.id, `msg:${hiddenReply}`)).isError).toBe(true);
  expect((await read(source.id, `msg:${openReply}`)).text).toContain("项目手册正文");
  await run(app.db, "update runs set input=? where id=?", JSON.stringify({ conversationId: own.id }), ctx.runId);
  expect((await thread(own.id)).isError).toBe(true);
  expect((await read(`msg:${hidden}`)).isError).toBe(true);
});

it("整理结果、旧版和画像都按全部引用判断，隐藏一条不影响同群公开记录", async () => {
  const { app, ctx, act, call, note } = await setup();
  const chat = await upsertSource(app, { spaceId, kind: "chat", uri: "lark:oc_demo", title: "示例群", text: "项目进展" });
  const hidden = await note("private.md", "草案");
  const refs = [`src:${chat.id}#L1`], mixed = [...refs, `src:${hidden.id}#L1`];
  const old = await recordFinding(app, { kind: "info", summary: "预算初稿", refs: mixed }, writer);
  await reviseFinding(app, old, { patch: { summary: "已定日期", refs }, reason: "以公开日期为准" }, writer);
  await recordFinding(app, { kind: "info", summary: "预算二稿", refs: mixed }, writer);
  const subject = "chat:oc_demo";
  await writeProfileFact(app, { subject, aspect: "purpose", text: "讨论项目", refs }, writer);
  await writeProfileFact(app, { subject, aspect: "topic", topic: "预算", text: "预算三稿", refs: mixed }, writer);
  const copy = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_demo", title: "私下备注的群名", text: "项目进展" });
  await run(app.db, "update sources set updated_at = '2099-01-01' where id=?", copy.id);
  await setVisibility(app, hidden.id, "restricted");
  const findings = () => call("read_findings", { source: chat.id, include_revised: true });
  const profile = () => call("read_profile", { subject });
  await act(false);
  expect((await findings()).text).toContain("预算初稿");
  expect((await findings()).text).toContain("预算二稿");
  expect((await profile()).text).toContain("预算三稿");
  expect((await profile()).text).not.toContain("私下备注的群名");
  expect((await callTool({ ...ctx, spaces: null }, "read_profile", { subject })).text).toContain("私下备注的群名");
  await act(true);
  const results = await findings(), facts = await profile();
  expect(results.text).toContain("已定日期");
  expect(facts.text).toContain("讨论项目");
  expect(facts.text).toContain("示例群");
  expect(facts.text).not.toContain("私下备注的群名");
  expect(results.text).not.toContain("预算");
  expect(results.text).not.toContain(old);
  expect(results.text).not.toContain("以公开日期为准");
  expect(facts.text).not.toContain("预算");
  expect((await call("read_findings", { source: chat.id, limit: 1 })).text).toContain("已定日期");
});

it("记忆能读，也要从来源和正文中去掉双方不能打开的引用", async () => {
  const { app, act, read, note } = await setup();
  const open = await note("open.md", "流程");
  const hidden = await note("closed.md", "待定");
  const refs = [`src:${hidden.id}#L1`, `src:${open.id}#L3`];
  const memory = await remember(app, { spaceId, kind: "fact", content: `先填申请 [草案](${refs[0]})，详见 [流程](${refs[1]})。字段 src:x 保持原样。`, sourceRefs: refs });
  await setVisibility(app, hidden.id, "restricted");
  await act(false);
  expect((await read(`mem:${memory.id}`)).text).toContain(hidden.id);
  await act(true);
  const lookups = vi.spyOn(duplicates, "canonicalSourceId");
  try {
    const result = await read(`mem:${memory.id}`);
    expect(result.text).toContain("先填申请");
    expect(result.text).toContain(`[流程](${refs[1]})。字段 src:x 保持原样。`);
    expect(result.text).not.toContain(hidden.id);
    // 同一引用既在正文里又在来源中，每次调用只核对一次。下一次调用重新核权。
    for (const id of [open.id, hidden.id]) expect(lookups.mock.calls.filter(([, source]) => source === id)).toHaveLength(1);
    await setVisibility(app, hidden.id, "restricted", ["reader"]);
    expect((await read(`mem:${memory.id}`)).text).toContain(`[草案](${refs[0]})`);
  } finally {
    lookups.mockRestore();
  }
});

it("记忆主题、大纲、整理结果各版和画像里的链接，逐条核对文字与目标", async () => {
  const { app, act, call, read, note } = await setup();
  const hidden = await note("private.md", "未公布的规则");
  const chat = await upsertSource(app, { spaceId, kind: "chat", uri: "lark:oc_demo", title: "示例群", text: "项目介绍" });
  const refs = [`src:${chat.id}#L1`];
  const link = (where: string) => `[内部${where}](src:${hidden.id}#L1)`;
  const open = `[项目介绍](${refs[0]})`;
  const memory = await remember(app, { spaceId, kind: "fact", subject: `流程 ${link("主题")}`, content: open, sourceRefs: refs });
  const outline = await note("plan.md", `流程 ${link("章节")} 与 ${open}`);
  const first = await recordFinding(app, { kind: "info", summary: "第一版", refs }, writer);
  const second = await reviseFinding(app, first, { patch: { summary: `第二版 ${link("旧摘要")}` }, reason: `调整 ${link("旧依据")}` }, writer);
  await reviseFinding(app, second, { patch: { summary: `第三版 ${link("摘要")} 与 ${open}` }, reason: `更新 ${link("依据")}` }, writer);
  const subject = "chat:oc_demo";
  await writeProfileFact(app, { subject, aspect: "purpose", text: `讨论 ${link("画像")} 与 ${open}`, refs }, writer);
  const views = async () => [
    await read(`mem:${memory.id}`),
    await call("source_outline", { source: outline.id }),
    await call("read_findings", { source: chat.id, include_revised: true }),
    await call("read_profile", { subject }),
  ];
  await setVisibility(app, hidden.id, "restricted");
  const original = await views();
  for (const result of original) expect(result.text).toContain(hidden.id);
  for (const where of ["旧摘要", "旧依据", "摘要", "依据"]) expect(original[2].text).toContain(link(where));
  await act(false);
  expect(await views()).toEqual(original);
  await act(true);
  for (const result of await views()) {
    expect(result.isError).toBe(false);
    expect(result.text).toContain(open);
    expect(result.text).not.toContain(hidden.id);
    expect(result.text).not.toContain("内部");
  }
  await setVisibility(app, hidden.id, "restricted", ["reader"]);
  expect(await views()).toEqual(original);
});

it("为成员查代码符号时，定义、调用方、导入方和被调用文件均受材料权限限制", async () => {
  const { app, act, call } = await setup();
  const code = (uri: string, text: string) => upsertSource(app, { spaceId, kind: "code", uri, title: uri, text });
  await code("public.ts", "import { secret } from './hidden';\nexport function shared() { secret(); }");
  const { id } = await code("hidden.ts", "import { shared } from './public';\nexport function secret() { shared(); external(); }");
  await resolveCodeRefs(app, spaceId);
  await setVisibility(app, id, "restricted");
  const symbol = async (name: string) => (await call("find_symbol", { name })).text;
  await act(false);
  for (const name of ["shared", "secret", "external"]) expect(await symbol(name)).toContain("hidden.ts");
  await act(true);
  expect(await symbol("shared")).toContain("public.ts");
  for (const name of ["shared", "secret", "external"]) expect(await symbol(name)).not.toContain("hidden.ts");
});
