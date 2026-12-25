import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { callTool, toolContextForToken, type ToolContext } from "../../../../src/agents/tools.ts";
import { itemEvents, upsertItem } from "../../../../src/context/items/store.ts";
import { addMaterials } from "../../../../src/context/items/work/materials.ts";
import { setAttention, setReadingTier } from "../../../../src/context/sources/intake/attention.ts";
import { appendToSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { run } from "../../../../src/core/db.ts";
import { createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { now } from "../../../../src/core/util.ts";
import * as acp from "../../../../src/kernel/agent/acp/run-acp.ts";
import { scheduleIngest } from "../../../../src/kernel/agent/jobs.ts";
import { __testHandlers, createRun, getRun, listRuns, setRunOutput } from "../../../../src/kernel/agent/run/runs.ts";
import { createThread } from "../../../../src/kernel/agent/session/threads.ts";
import * as decision from "../../../../src/kernel/asks/decision.ts";
import { listNotifications, notify } from "../../../../src/kernel/asks/notify.ts";
import { toldOwner } from "../../../../src/loops/chat/owner-now.ts";
import { testApp, testHome } from "../../../helpers.ts";
import { answers } from "./precheck-model.ts";
import { openBatch } from "./results/opened.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const turns: { role: ToolContext["role"]; task: string; system: string }[] = [];
const act = vi.fn(async (_ctx: ToolContext) => {});
const group = { spaceId: "personal", kind: "chat" as const, uri: "lark:oc_a", title: "项目 A" };
const advance = () => vi.setSystemTime(Date.now() + 60_000);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  app = await testApp(await testHome({
    agents: { default: "reader", routing: { automatic: false }, profiles: [{ id: "reader", transport: "acp", command: process.execPath }] },
    sessions: { background: { enabled: false } },
    heartbeat: { gate: "off" },
    notify: { firstNudgeDelayMinutes: 0, onlyUnread: false },
  }));
  app.baseUrl = "http://127.0.0.1:1";
  cpSync("skills/library/item-watch", join(app.libraryDir, "_skills", "item-watch"), { recursive: true });
  turns.length = 0;
  vi.spyOn(decision, "decideMany").mockResolvedValue(answers("yes"));
  vi.spyOn(acp, "runAcp").mockImplementation(async (profile, request) => {
    const ctx = (await toolContextForToken(app, request.mcp!.token))!;
    turns.push({ role: ctx.role, task: request.prompt.split("# 任务\n\n").at(-1)!, system: request.system! });
    if (ctx.role === "ingest") await openBatch(app, ctx.runId!);
    await act(ctx);
    return { agent: profile.id, text: "完成", stopReason: "end_turn" };
  });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  act.mockReset();
  await setImmediate();
  await app.events.emit("close");
  app.db.close();
  rmSync(app.home, { recursive: true, force: true });
});

async function execute(id: string) {
  await run(app.db, "update runs set status='running',started_at=? where id=?", now(), id);
  const job = await getRun(app, id);
  const output = (data: Record<string, unknown>) => setRunOutput(app, id, data);
  const result = await __testHandlers.get(job.kind)!({ app, run: job, signal: new AbortController().signal, event() {}, output });
  if (result) await output(result);
  await run(app.db, "update runs set status='done',finished_at=? where id=?", now(), id);
  return getRun(app, id);
}

async function tick() {
  advance();
  return execute((await createRun(app, { userId: "owner", kind: "heartbeat", title: "巡检", spaceId: "personal" })).id);
}

it("关注点了会话，排队时巡检交给精读，任务带关注内容和近一天的提醒", async () => {
  const item = await upsertItem(app, undefined, { kind: "watch", title: "看评审结果", watch: { query: "评审改期" } }, "user");
  const groupThread = await createThread(app, { userId: "owner", spaceId: "personal", channel: "lark", key: "oc_a#omt_one" });
  await addMaterials(app, item.id, [{ kind: "conversation", ref: groupThread.id }], "owner", "user");
  await notify(app, { userId: "owner", entityId: item.id, title: "小林确认了评审时间" }, { push: false });
  const id = (await appendToSource(app, { ...group, lines: ["改到周四下午"] })).id;
  const queued = (await scheduleIngest(app, "personal", [id]))!;
  expect(app.config.supervise.heartbeat.material).toBe("ingest");
  expect((await tick()).output).toMatchObject({ quiet: true, materialIngest: true, summary: expect.stringContaining("交给精读") });
  expect(turns).toHaveLength(0);
  const done = await execute(queued.id);
  expect(done.input.watchItems).toMatchObject([{ itemId: item.id, parts: [{ sourceId: id, from: 1, to: 1 }] }]);
  const section = turns[0].task.split("## 关联的事项")[1];
  for (const text of [item.id, "评审改期", "最近 24 小时已经告诉过本人的", "小林确认了评审时间", "# 在盯的事"]) expect(section).toContain(text);
  expect(section).not.toContain("# 事项跟进");
  expect(turns[0].system).toContain("读《在盯的事》");
  expect((await tick()).output.materialIngest).toBeUndefined();
  expect(turns.map(t => t.role)).toEqual(["ingest"]);
});

it("等到回复，精读记一条进展、发一次提醒，巡检看见这次精读的记录", async () => {
  const id = (await appendToSource(app, { ...group, lines: ["[2026-12-18 04:00] 小王: 可以交付，请确认时间 (om_reply)"] })).id;
  const item = await upsertItem(app, undefined, { kind: "waiting", waitingOn: "小王", title: "等交付时间", watch: { sources: [id] } }, "user");
  const refs = [`src:${id}#L1`];
  act.mockImplementationOnce(async ctx => {
    const saved = await callTool(ctx, "record_findings", { findings: [{ item_id: item.id, kind: "ask", summary: "小王回复可以交付", refs }] });
    expect(saved.text).toContain("时间线");
    const result = await callTool(ctx, "notify", { title: "小王等你确认交付时间", body: "可以交付了", entity: "item", entity_id: item.id,
      source_refs: refs, need: "act", ask: "请确认交付时间", did: "核对了小王的答复" });
    expect(result.isError, result.text).toBe(false);
  });
  const done = await execute((await scheduleIngest(app, "personal", [id]))!.id);
  expect(turns[0].task).toContain("等 小王");
  expect((await tick()).output.materialIngest).toBe(true);
  expect(turns.map(t => t.role)).toEqual(["ingest"]);
  expect(await listRuns(app, { kind: "mention" })).toEqual([]);
  expect(await listNotifications(app, "owner")).toMatchObject([{ runId: done.id, entityId: item.id }]);
  expect(await toldOwner(app, [item.id])).toMatchObject([{ title: "小王等你确认交付时间" }]);
  expect((await itemEvents(app, item.id)).filter(e => e.kind !== "created")).toMatchObject([{ text: expect.stringContaining("小王回复可以交付"), sourceRefs: refs }]);
});

it.each(["store", "ignore", "reference"] as const)("%s 留给巡检，同批已交给精读的材料从任务去掉", async level => {
  const id = (await appendToSource(app, { ...group, lines: ["请确认上线时间"] })).id;
  const other = (await upsertSource(app, { kind: "doc", uri: "doc:review", title: "项目 A", text: "评审延期", spaceId: "personal" })).id;
  await upsertItem(app, undefined, { kind: "watch", title: "项目 A 的日期", sourceRefs: [`src:${id}#L1`], watch: { query: "评审延期" } }, "user");
  if (level === "store") await setReadingTier(app, id, level, "owner");
  else await setAttention(app, [id], level, "owner");
  expect(await scheduleIngest(app, "personal", [id])).toBeNull();
  await execute((await scheduleIngest(app, "personal", [other]))!.id);
  expect((await tick()).output.materialIngest).toBe(true);
  expect(turns.map(t => t.role)).toEqual(["ingest", "heartbeat"]);
  expect(turns[1].task).toContain(id);
  expect(turns[1].task).not.toContain(other);
});

it("agent 保留原路，改回默认后也不认没带事项的旧精读", async () => {
  app.config.supervise.heartbeat.material = "agent";
  const id = (await appendToSource(app, { ...group, lines: ["等答复"] })).id;
  await upsertItem(app, undefined, { title: "等评审", kind: "waiting", sourceRefs: [`src:${id}#L1`] }, "user");
  await execute((await scheduleIngest(app, "personal", [id]))!.id);
  expect(turns[0].task).not.toContain("# 在盯的事");
  expect(turns[0].system).not.toContain("读《在盯的事》");
  expect((await tick()).output.materialIngest).toBeUndefined();
  expect(turns[1].role).toBe("heartbeat");
  advance();
  await appendToSource(app, { ...group, lines: ["周四"] });
  await execute((await scheduleIngest(app, "personal", [id]))!.id);
  app.config.supervise.heartbeat.material = "ingest";
  expect((await tick()).output.materialIngest).toBeUndefined();
  expect(turns[3].role).toBe("heartbeat");
});

it("一次巡检窗口内先读一批、又排了一批，两批都带了等待事项", async () => {
  const id = (await appendToSource(app, { ...group, lines: ["小王说在查"] })).id;
  await upsertItem(app, undefined, { kind: "waiting", title: "等结果", watch: { sources: [id] } }, "user");
  const mark = (line: number) => run(app.db, `insert into lark_messages(message_id,chat_id,source_id,line,sender_kind,sender_id,sender_name,content,create_ms)
    values(?,'oc_a',?,?,'user','ou_wang','小王','答复',?)`, `om_${line}`, id, line, Date.now());
  await mark(1);
  const done = await execute((await scheduleIngest(app, "personal", [id]))!.id);
  expect(done.input.watchItems).toMatchObject([{ parts: [{ sourceId: id, from: 1, to: 1 }] }]);
  advance();
  await appendToSource(app, { ...group, lines: ["可以上线"] });
  await mark(2);
  const queued = (await scheduleIngest(app, "personal", [id]))!;
  expect(queued.input.sourceStarts).toEqual({ [id]: 2 });
  expect((await tick()).output.materialIngest).toBe(true);
  await execute(queued.id);
  expect(turns.map(t => t.role)).toEqual(["ingest", "ingest"]);
});

it("带着在盯事项的一批不过轻判，精读直接读，巡检不再起 Agent", async () => {
  const id = (await appendToSource(app, { ...group, lines: ["答复"] })).id;
  await upsertItem(app, undefined, { kind: "watch", title: "看交付结果", watch: { sources: [id] } }, "user");
  app.config.ingest.precheckAudit = 0;
  vi.mocked(decision.decideMany).mockResolvedValue(answers("no"));
  const job = await execute((await scheduleIngest(app, "personal", [id]))!.id);
  expect(job.output.ingestOutcome).not.toBe("skipped");
  expect(job.input.watchItems).toHaveLength(1);
  await tick();
  expect(turns.map(t => t.role)).toEqual(["ingest"]);
});

it("另一人的副本读过原文，本人这一份仍交给巡检", async () => {
  await createUser(app, { id: "lin", name: "小林" });
  const spaceId = personalSpaceId("lin");
  const message = { ...group, meta: { chatId: "oc_a", chatKind: "group" }, lines: ["交付日期定了 (om_one)"] };
  const other = (await appendToSource(app, { ...message, spaceId })).id;
  await execute((await scheduleIngest(app, spaceId, [other]))!.id);
  advance();
  const id = (await appendToSource(app, message)).id;
  await upsertItem(app, undefined, { kind: "watch", title: "项目 A 交付日期", watch: { sources: [id] } }, "user");
  expect(await scheduleIngest(app, "personal", [id])).toBeNull();
  expect((await tick()).output.materialIngest).toBeUndefined();
  expect(turns[1].role).toBe("heartbeat");
  expect(turns[1].task).toContain(id);
});

it("成员只带自己的事项和通知，查询只匹配这次读的新行", async () => {
  await createUser(app, { id: "lin", name: "小林" });
  const spaceId = personalSpaceId("lin");
  const chat = { ...group, spaceId, uri: "chat:a" };
  const id = (await upsertSource(app, { ...chat, text: "配送延期" })).id;
  await appendToSource(app, { ...chat, lines: ["现在可以交付"] });
  const own = await upsertItem(app, undefined, { spaceId, userId: "lin", kind: "waiting", title: "等交付", watch: { query: "可以交付" } }, "user");
  const old = await upsertItem(app, undefined, { spaceId, userId: "lin", kind: "watch", title: "盯延期", watch: { query: "配送延期" } }, "user");
  const other = await upsertItem(app, undefined, { spaceId, userId: "owner", kind: "watch", title: "本人等回音", watch: { sources: [id] } }, "user");
  await notify(app, { userId: "lin", title: "成员上次收到的提醒", entityId: own.id }, { push: false });
  const job = await execute((await scheduleIngest(app, spaceId, [id]))!.id);
  expect(job.input.watchItems).toMatchObject([{ itemId: own.id }]);
  expect(turns[0].task).toContain("成员上次收到的提醒");
  expect(turns[0].task).not.toContain(other.id);
  expect(turns[0].task).not.toContain(old.id);
});
