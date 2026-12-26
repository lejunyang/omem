import { cpSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate, setTimeout } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { callTool, toolContextForToken, type ToolContext } from "../../../../src/agents/tools.ts";
import { getItem, upsertItem } from "../../../../src/context/items/store.ts";
import { addMaterials } from "../../../../src/context/items/work/materials.ts";
import { saveReqs } from "../../../../src/context/items/work/requirements.ts";
import { appendToSource, getSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { run } from "../../../../src/core/db.ts";
import { createUser, linkIdentity, personalSpaceId } from "../../../../src/core/users.ts";
import * as acp from "../../../../src/kernel/agent/acp/run-acp.ts";
import { scheduleIngest } from "../../../../src/kernel/agent/jobs.ts";
import { readSkill } from "../../../../src/kernel/agent/prompt/specs.ts";
import { __testHandlers, getRun, listRuns, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { listAsks } from "../../../../src/kernel/asks/asks.ts";
import * as decision from "../../../../src/kernel/asks/decision.ts";
import { forgetReaders } from "../../../../src/kernel/identity/chat-readers.ts";
import { startFlow } from "../../../../src/loops/flows/engine.ts";
import { followContexts, followView, initFollow, recentChanges } from "../../../../src/loops/flows/follow/index.ts";
import { setItemListening } from "../../../../src/loops/intake/listen-items.ts";
import { testApp, testHome } from "../../../helpers.ts";
import { answers } from "./precheck-model.ts";
import { openBatch } from "./results/opened.ts";

const chat = { spaceId: "personal", kind: "chat" as const, uri: "lark:oc_project", title: "项目 A", meta: { chatId: "oc_project", chatKind: "group" } };
let app: Awaited<ReturnType<typeof testApp>>;
const begin = (id: string) => startFlow(app, id, { stages: [{ id: "code", name: "编码", by: "wait", fixed: false }] }, { actor: "owner", userId: "owner" });

afterEach(async () => {
  vi.restoreAllMocks();
  await setImmediate();
  await app.events.emit("close");
  app.db.close();
  rmSync(app.home, { recursive: true, force: true });
});

async function setup() {
  app = await testApp(await testHome({
    agents: {
      default: "reader", routing: { automatic: false },
      profiles: ["reader", "follower"].map(id => ({ id, transport: "acp", command: process.execPath })),
      roles: { ingest: "reader", "item-follow": "follower" },
      roleModels: { ingest: { reader: { model: "m1" } }, "item-follow": { follower: { model: "m2" } } },
    },
    sessions: { background: { enabled: false } },
  }));
  app.baseUrl = "http://127.0.0.1:1";
  app.config.flows.follow.maxMessages = 1;
  cpSync("skills/library/item-follow", join(app.libraryDir, "_skills", "item-follow"), { recursive: true });
  app.config.ingest.precheckAudit = 0;
  const judge = vi.spyOn(decision, "decideMany").mockResolvedValue(answers("yes"));
  const turns: { role: ToolContext["role"]; model?: string; profile: string; tools: string[]; task: string }[] = [];
  const act = vi.fn(async (_ctx: ToolContext) => {});
  vi.spyOn(acp, "runAcp").mockImplementation(async (profile, request) => {
    const ctx = (await toolContextForToken(app, request.mcp!.token))!;
    turns.push({ role: ctx.role, model: profile.model, profile: profile.id, tools: [...ctx.tools!], task: request.prompt.split("# 任务\n\n").at(-1)! });
    if (ctx.role === "ingest") await openBatch(app, ctx.runId!);
    await act(ctx);
    return { agent: profile.id, text: "完成", stopReason: "end_turn" };
  });
  return { act, judge, turns };
}

async function read(id: string, signal = new AbortController().signal) {
  await run(app.db, "update runs set status='running' where id=?", id);
  const current = await getRun(app, id);
  const output = (data: Record<string, unknown>) => setRunOutput(app, id, data);
  try {
    const done = await __testHandlers.get(current.kind)!({ app, run: current, signal, event() {}, output });
    if (done) await output(done);
    await run(app.db, "update runs set status='done' where id=?", id);
    return await getRun(app, id);
  } catch (error) {
    await run(app.db, "update runs set status=? where id=?", signal.aborted ? "cancelled" : "failed", id);
    throw error;
  }
}

async function linked(mode: "flow" | "listen" = "flow") {
  const fake = await setup();
  const item = await upsertItem(app, undefined, { spaceId: "personal", userId: "owner", title: "项目 A 退款", detail: "退商品款" }, "user");
  const source = (await upsertSource(app, { ...chat, text: "原来的需求" })).id;
  await run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,content,create_ms) values('om_old','oc_project',?,1,'原来的需求',?)", source, Date.now() - 3600000);
  const req = (await saveReqs(app, [{ op: "add", kind: "feature", title: "按发货行退款", key: "a" }],
    { by: "user", label: "本人" }, { canRead() {}, canWrite() {}, defaultSpace: "personal" })).keys.a;
  await addMaterials(app, item.id, [{ kind: "source", ref: source }, { kind: "req", ref: req }], "owner");
  if (mode === "listen") await setItemListening(app, item.id, true);
  else await begin(item.id);
  const append = async (line: number, content: string) => {
    await appendToSource(app, { ...chat, lines: [content] });
    await run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,sender_kind,sender_id,sender_name,content,create_ms) values(?,'oc_project',?,?,'user','ou_wang','小王',?,?)", `om_${line}`, source, line, content, Date.now() + line);
  };
  await append(2, "运费也要退");
  const id = (await scheduleIngest(app, "personal", [source]))!.id;
  return { ...fake, id, item: item.id, source, refs: [`src:${source}#L2`], append };
}

it("精读同时交整理结果和事项变化，按原流程请本人决定，同一批不再跟进", async () => {
  const { id, item, refs, act, turns } = await linked();
  act.mockImplementationOnce(async ctx => {
    const summary = "小王提出运费也要退";
    const finding = await callTool(ctx, "record_findings", { findings: [{ kind: "ask", item_id: item, refs, summary }] });
    expect(finding.isError, finding.text).toBe(false);
    const change = await callTool(ctx, "note_item_change", { item, type: "scope", stages: ["code"], summary, refs });
    expect(change.isError, change.text).toBe(false);
  });
  const done = await read(id);
  expect(turns).toHaveLength(1);
  expect(turns[0]).toMatchObject({ role: "ingest", profile: "follower", model: "m2" });
  expect(turns[0].tools).toContain("note_item_change");
  for (const text of ["## 关联的事项", item, "退商品款", "按发货行退款", "code：doing", readSkill(app, "item-follow").body]) expect(turns[0].task).toContain(text);
  expect(done.input.followItems).toMatchObject([{ itemId: item }]);
  const changes = await recentChanges(app, item);
  expect(changes).toMatchObject([{ runId: id, status: "asked", refs }]);
  expect(done.output).toMatchObject({ followChanges: [changes[0].id], followRuns: 1 });
  expect((await listAsks(app, { runId: id })).map(a => a.options.map(o => o.label))).toEqual([["并进这件事", "另开一件事", "不用管"]]);
  expect(await followView(app, item)).toMatchObject([{ line: 2, pending: 0 }]);
  await followContexts(app);
  expect(await listRuns(app, { kind: "item-follow" })).toEqual([]);
});

it("精读只给列出的事项记变化，开始读后才跟着同群的另一件事项也不能写", async () => {
  const { id, source, refs, act, turns } = await linked();
  const other = await upsertItem(app, undefined, { spaceId: "personal", userId: "owner", title: "处理发票" }, "user");
  act.mockImplementationOnce(async ctx => {
    expect(ctx.tools!.has("note_item_change")).toBe(true);
    await addMaterials(app, other.id, [{ kind: "source", ref: source }], "owner");
    await begin(other.id);
    const change = await callTool(ctx, "note_item_change", { item: other.id, type: "info", summary: "小王提出运费也要退", refs });
    expect(change.isError).toBe(true);
  });
  await read(id);
  expect(turns[0].task).not.toContain(other.id);
  expect(await recentChanges(app, other.id)).toEqual([]);
});

it("本人刚开启事项关注，还没执行过定时跟进，精读就能带上它", async () => {
  const { id, item, refs, act, turns } = await linked("listen");
  act.mockImplementationOnce(async ctx => {
    const change = await callTool(ctx, "note_item_change", { item, type: "info", summary: "小王提出运费也要退", refs });
    expect(change.isError, change.text).toBe(false);
  });
  await read(id);
  expect(turns[0].task).toContain("这件事没有在走的流程");
  expect(await recentChanges(app, item)).toMatchObject([{ runId: id, refs }]);
  expect(await followView(app, item)).toMatchObject([{ line: 2, pending: 0 }]);
  await followContexts(app);
  expect(await listRuns(app, { kind: "item-follow" })).toEqual([]);
});

it("精读只跟本人的事项，同群没开日常任务的成员仍由原跟进一起读", async () => {
  const { turns, act } = await setup();
  await createUser(app, { id: "lin", name: "小林" });
  await linkIdentity(app, "lin", "lark", "ou_lin");
  await run(app.db, "insert into lark_chat_members(chat_id,user_id,listed_at) values('oc_project','lin','2026-12-01')");
  await run(app.db, "insert into lark_chat_member_sync(chat_id,checked_at,ok) values('oc_project','2026-12-01',1)");
  forgetReaders(app);
  async function follow(userId: string, spaceId: string, title: string) {
    const source = (await upsertSource(app, { ...chat, spaceId, text: "原来的需求" })).id;
    const item = await upsertItem(app, undefined, { userId, spaceId, title }, "user");
    await addMaterials(app, item.id, [{ kind: "source", ref: source }], userId, "user");
    await setItemListening(app, item.id, true);
    return { item: item.id, source, spaceId };
  }
  const mine = await follow("owner", "personal", "退款单上线");
  const theirs = await follow("lin", personalSpaceId("lin"), "退款单审核");
  await followContexts(app);
  const text = "退款单审核通过了，周四上线";
  for (const { spaceId } of [mine, theirs]) await appendToSource(app, { ...chat, spaceId, lines: [`${text} (om_new)`] });
  await run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,sender_kind,sender_id,sender_name,content,create_ms) values('om_new','oc_project',?,2,'user','ou_wang','小王',?,?)", mine.source, text, Date.now() + 1);
  await run(app.db, "insert into lark_message_lines(source_id,message_id,line) values(?,'om_new',2)", theirs.source);
  const done = await read((await scheduleIngest(app, mine.spaceId, [mine.source]))!.id);
  expect(done.input.followItems).toMatchObject([{ itemId: mine.item }]);
  const section = turns[0].task.split("## 关联的事项")[1];
  expect(section).toContain(mine.item);
  expect(section).not.toContain(theirs.item);
  await followContexts(app);
  const runs = await listRuns(app, { kind: "item-follow" });
  expect(runs).toHaveLength(1);
  expect(runs[0].input).toMatchObject({ itemId: mine.item, mates: [{ itemId: theirs.item, userId: "lin", via: mine.source, source: theirs.source }] });
  expect(runs[0].input.task).toContain(text);
  act.mockImplementationOnce(async ctx => {
    const change = await callTool(ctx, "note_item_change", { item: theirs.item, type: "result", summary: "审核通过", refs: [`src:${mine.source}#L2`] });
    expect(change.isError, change.text).toBe(false);
  });
  await read(runs[0].id);
  expect(await recentChanges(app, theirs.item)).toMatchObject([{ runId: runs[0].id, summary: "审核通过" }]);
  expect(await followView(app, theirs.item)).toMatchObject([{ sourceId: theirs.source, line: 2, pending: 0 }]);
});

it("同群两件事项从各自的游标接着读，改期只改对应的事项，合计省一轮跟进", async () => {
  const { id, source, item, act, turns, append } = await linked();
  const other = await upsertItem(app, undefined, { spaceId: "personal", userId: "owner", title: "项目 A 开票" }, "user");
  await addMaterials(app, other.id, [{ kind: "source", ref: source }], "owner");
  await begin(other.id);
  await append(3, "开票延期到 2027 年 2 月 2 日");
  expect((await scheduleIngest(app, "personal", [source]))!.id).toBe(id);
  act.mockImplementationOnce(async ctx => {
    const deadline = { item: other.id, type: "deadline", summary: "小王确认开票延期", due: "2027-02-02" };
    expect((await callTool(ctx, "note_item_change", { ...deadline, refs: [`src:${source}#L2`] })).isError).toBe(true);
    const change = await callTool(ctx, "note_item_change", { ...deadline, refs: [`src:${source}#L3`] });
    expect(change.isError, change.text).toBe(false);
  });
  const done = await read(id);
  expect(done.output.followRuns).toBe(1);
  expect(turns).toHaveLength(1);
  for (const key of [item, other.id]) {
    expect(turns[0].task).toContain(key);
    expect(await followView(app, key)).toMatchObject([{ line: 3, pending: 0 }]);
  }
  expect((await getItem(app, other.id)).dueAt).toBe("2027-02-02");
  expect((await getItem(app, item)).dueAt).toBeNull();
  await followContexts(app);
  expect(await listRuns(app, { kind: "item-follow" })).toEqual([]);
});

it.each([false, true])("精读预判跳过也推进游标，只跟到送判时的最后一行（送判中追加消息 %s）", async appended => {
  const { id, item, judge, turns, append } = await linked();
  judge.mockImplementationOnce(async () => {
    if (appended) await append(3, "周五发版");
    return answers("no");
  });
  expect((await read(id)).output).toMatchObject({ ingestOutcome: "skipped", followRuns: 1 });
  expect(turns).toEqual([]);
  expect(await followView(app, item)).toMatchObject([{ line: 2, pending: appended ? 1 : 0 }]);
  await followContexts(app);
  const next = await listRuns(app, { kind: "item-follow" });
  expect(next).toHaveLength(appended ? 1 : 0);
  if (appended) {
    expect(next[0].input.task).toContain("周五发版");
    expect(next[0].input.task).not.toContain("运费也要退");
  }
});

it("精读失败保留游标，事项跟进读原行", async () => {
  const { id, item, act, turns } = await linked();
  act.mockRejectedValue(new Error("精读失败"));
  await expect(read(id)).rejects.toThrow("精读失败");
  expect(await followView(app, item)).toMatchObject([{ line: 1, pending: 1 }]);
  act.mockResolvedValue(undefined);
  await followContexts(app);
  const [next] = await listRuns(app, { kind: "item-follow" });
  await read(next.id);
  expect(turns.at(-1)).toMatchObject({ role: "item-follow", task: expect.stringContaining("运费也要退") });
  expect(await followView(app, item)).toMatchObject([{ line: 2, pending: 0 }]);
});

it("预判期间取消精读，迟到的跳过结论不能推进游标", async () => {
  const { id, item, judge, turns } = await linked();
  const controller = new AbortController();
  judge.mockImplementationOnce(async () => {
    controller.abort(new Error("取消精读"));
    return answers("no");
  });
  await expect(read(id, controller.signal)).rejects.toThrow("取消精读");
  expect(turns).toEqual([]);
  expect(await followView(app, item)).toMatchObject([{ line: 1, pending: 1 }]);
  expect((await getRun(app, id)).output.followRuns).toBeUndefined();
  await followContexts(app);
  expect((await listRuns(app, { kind: "item-follow" }))[0].input.task).toContain("运费也要退");
});

it.each(["精读完成", "预判跳过"])("上一批失败，下一批%s，事项跟进只补读上一批", async outcome => {
  const { id, item, source, act, judge, append } = await linked();
  act.mockRejectedValue(new Error("精读失败"));
  await expect(read(id)).rejects.toThrow("精读失败");
  act.mockResolvedValue(undefined);
  await append(3, "已收到通知");
  if (outcome === "预判跳过") judge.mockResolvedValueOnce(answers("no"));
  const next = await read((await scheduleIngest(app, "personal", [source]))!.id);
  expect(next.output.followRuns).toBe(1);
  await followContexts(app);
  const [follow] = await listRuns(app, { kind: "item-follow" });
  expect(follow.input.task).toContain("运费也要退");
  expect(follow.input.task).not.toContain("已收到通知");
  await read(follow.id);
  expect(await followView(app, item)).toMatchObject([{ line: 3, pending: 0 }]);
});

it("同批精读群聊和文档，只跟到当时的版本，后续改动和未交精读的材料留给跟进", async () => {
  const { id, item, source, act } = await linked();
  const write = async (title: string, text: string) => (await upsertSource(app, { kind: "doc", spaceId: "personal", uri: `doc:${title}`, title, text })).id;
  const plan = await write("退款方案", "按发货行退款"), cases = await write("验收样例", "只退商品款");
  await addMaterials(app, item, [plan, cases].map(ref => ({ kind: "source" as const, ref })), "owner");
  await initFollow(app, item);
  // 文档版本用毫秒时间戳区分。
  await setTimeout(3);
  await write("退款方案", "按发货行退款\n按件分摊");
  await write("验收样例", "只退商品款\n未发货也可申请");
  const version = (await getSource(app, plan)).updatedAt;
  expect((await scheduleIngest(app, "personal", [plan]))!.id).toBe(id);
  act.mockImplementationOnce(async ctx => {
    const change = { item, type: "info", summary: "按件分摊" };
    const note = (doc: string) => callTool(ctx, "note_item_change", { ...change, refs: [`src:${doc}#L2`] });
    expect((await note(cases)).isError).toBe(true);
    const got = await note(plan);
    expect(got.isError, got.text).toBe(false);
    await write("退款方案", "按发货行退款\n按件分摊\n退还优惠券");
    expect((await note(plan)).isError).toBe(true);
  });
  const done = await read(id);
  expect(done.output.followRuns).toBe(1);
  const view = await followView(app, item);
  expect(view.find(v => v.sourceId === source)).toMatchObject({ line: 2, pending: 0 });
  expect(view.find(v => v.sourceId === plan)).toMatchObject({ updatedAt: version, pending: 1 });
  expect(view.find(v => v.sourceId === cases)).toMatchObject({ pending: 1 });
  await followContexts(app);
  const [follow] = await listRuns(app, { kind: "item-follow" });
  expect(follow.input.batch).toMatchObject({ parts: [
    { source: plan, lines: [{ line: 3, text: "退还优惠券" }] },
    { source: cases, lines: [{ line: 2, text: "未发货也可申请" }] },
  ] });
});

it("没有关联事项，保留精读的原任务、工具和模型", async () => {
  const { turns } = await setup();
  const { id } = await appendToSource(app, { ...chat, uri: "chat:demo", meta: {}, lines: ["已同步"] });
  await read((await scheduleIngest(app, "personal", [id]))!.id);
  expect(turns).toEqual([{
    role: "ingest", profile: "reader", model: "m1",
    task: `新进入的材料：\n- 材料 ${id}：chat:demo（chat，「项目 A」），新内容从第 1 行开始\n\n这次整理是替 主人 做的：材料里的“本人”是 主人（聊天里标“（本人）”的发言人）；@ 别人的消息不是找 主人。`,
    tools: [
      "describe_source", "search", "scan", "read_source", "source_outline", "list_sources", "list_pages", "read_page",
      "recall", "list_memory_folders", "list_items", "read_item", "read_findings", "read_profile", "record_findings",
      "update_profile", "remember", "supersede", "upsert_item", "write_page", "annotate_source", "set_source_attention",
      "set_reading_pace", "notify", "stay_quiet", "nominate_distill", "read_decision_plan", "propose_decision_plan",
      "list_skills", "read_skill", "wait_answer",
    ],
  }]);
});

it("跟进指定同一后端，用该后端默认模型时不再套精读的模型", async () => {
  const { id, turns } = await linked();
  app.config.agents.roles["item-follow"] = "reader";
  delete app.config.agents.roleModels["item-follow"];
  await read(id);
  expect(turns[0]).toMatchObject({ role: "ingest", profile: "reader", model: undefined });
});

it("附上本人改过的技能正文，跟进没指定模型时用精读的", async () => {
  const { id, turns } = await linked();
  delete app.config.agents.roles["item-follow"];
  delete app.config.agents.roleModels["item-follow"];
  const skill = readSkill(app, "item-follow");
  const body = "改期时把新旧日期都写清楚。";
  writeFileSync(join(skill.dir, "SKILL.md"), `---\nname: item-follow\ndescription: 事项跟进\n---\n\n${body}\n`);
  await read(id);
  expect(turns[0]).toMatchObject({ role: "ingest", profile: "reader", model: "m1" });
  expect(turns[0].task).toContain(body);
  expect(turns[0].task).not.toContain(skill.body);
});
