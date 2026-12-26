import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import "../../../src/main.ts";
import { all, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId } from "../../../src/core/users.ts";
import { createThread } from "../../../src/kernel/agent/session/threads.ts";
import { __testHandlers, createRun, type Run } from "../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { notify } from "../../../src/kernel/asks/notify.ts";
import { ensureDefaultSchedules, triggerSchedule } from "../../../src/kernel/runs/scheduler.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { shortcomings } from "../../../src/context/memory/gaps.ts";
import { workFacts, workFactsChanged } from "../../../src/context/work/work-state-job.ts";
import { scheduleWeeklyReport, weeklyTask } from "../../../src/loops/supervise/weekly-report.ts";
import { testApp } from "../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
const member = "writer";
const own = personalSpaceId(member);
const team = "shop";
const since = "2000-01-01T00:00:00.000Z";
const now = () => new Date().toISOString();
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) app.db.close();
  await setImmediate();
});

async function setup() {
  const app = await testApp();
  apps.push(app);
  await createUser(app, { id: member, name: "小林" });
  await createSpace(app, { id: team, name: "示例商城" });
  await addMember(app, team, member, "editor");
  const model = vi.spyOn(runner, "runRole").mockResolvedValue({ text: "整理完毕", profileId: "fake" } as Awaited<ReturnType<typeof runner.runRole>>);
  const handle = (job: Run) => __testHandlers.get(job.kind)!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
  const doc = (spaceId: string, title: string) => upsertSource(app, { spaceId, kind: "doc", uri: title, title, text: title });
  const item = (userId: string, title: string) => upsertItem(app, undefined, { userId, spaceId: team, title, kind: "waiting", waitingOn: "小王" }, "user");
  return { app, model, handle, item, doc };
}

it("本机六项个人计划在排队时就记录用户和空间，成员的同类任务不能占走名额", async () => {
  const { app } = await setup();
  await ensureDefaultSchedules(app);
  for (const kind of ["heartbeat", "work-state", "brief"] as const)
    await createRun(app, { kind, userId: member, spaceId: own, title: "成员的任务", input: { mode: "weekly" } });
  for (const id of ["heartbeat", "work-state", "dream", "brief", "lark-curate", "heartbeat", "work-state"])
    expect(await triggerSchedule(app, id)).toBe(true);
  const weekly = await scheduleWeeklyReport(app);
  expect((await scheduleWeeklyReport(app)).id).toBe(weekly.id);
  const rows = await all<{ kind: string; user_id: string; beneficiary_id: string; identity_id: string }>(app.db,
    "select kind, user_id, beneficiary_id, identity_id from runs where space_id='personal' order by kind");
  expect(rows.map(r => r.kind)).toEqual(["brief", "brief", "curate", "dream", "heartbeat", "work-state"]);
  for (const r of rows) expect(r).toMatchObject({ user_id: "owner", beneficiary_id: "owner", identity_id: "owner" });
});

it("启动前拦住错归成员或其他空间的个人任务，不能读本机账号的连接、旧提示或推进游标", async () => {
  const { app, model, handle } = await setup();
  for (const kind of ["heartbeat", "work-state", "dream", "brief", "curate"] as const) {
    for (const [userId, spaceId] of [[member, own], [member, "personal"], ["owner", team]]) {
      const job = await createRun(app, { kind, userId, spaceId, title: "归属错误", input: { direction: "项目 A" } });
      if (kind === "dream") job.output.dreamPreparation = { task: "上次的材料", consolidate: [] };
      await expect(handle(job)).rejects.toMatchObject({ status: 403 });
    }
  }
  await expect(handle(await createRun(app, { kind: "brief", userId: member, spaceId: own, title: "周报", input: { mode: "weekly" } }))).rejects.toMatchObject({ status: 403 });
  expect(model).not.toHaveBeenCalled();
  expect(await all(app.db, "select key from kv where key in ('heartbeat_at','brief_at','dream_at','weekly_report_at')")).toEqual([]);
});

it("个人巡检和简报只收本人的事项、提醒和运行，能读项目材料，不带成员个人空间", async () => {
  const { app, model, handle, item, doc } = await setup();
  app.config.heartbeat.gate = "off";
  await item(member, "成员的等待");
  await item("owner", "自己的等待");
  await doc(own, "成员的手记");
  await doc(team, "项目退款说明");
  await notify(app, { userId: member, title: "成员的提醒", body: "例行检查" });
  await notify(app, { userId: "owner", title: "自己的提醒", body: "例行检查" });
  for (const [userId, title] of [[member, "成员的运行"], ["owner", "自己的运行"]]) {
    const r = await createRun(app, { kind: "ingest", spaceId: team, userId, title });
    await run(app.db, "update runs set status='done',finished_at=? where id=?", now(), r.id);
  }
  for (const kind of ["heartbeat", "brief"] as const) {
    const job = await createRun(app, { kind, spaceId: "personal", userId: "owner", title: kind });
    await handle(job);
    const input = model.mock.calls.find(([, x]) => x.runId === job.id)![1];
    expect(input.spaces).toContain(team);
    expect(input.spaces).not.toContain(own);
    expect(input.task).toContain("自己的等待");
    expect(input.task).toContain("项目退款说明");
    expect(input.task).toContain(kind === "brief" ? "自己的运行" : "自己的提醒");
    expect(input.task).not.toContain("成员的");
  }
});

it("夜间整理只复盘自己的话，跳过成员的私聊、同一会话中的其他发言人、失败记录和个人记忆", async () => {
  const { app, model, handle, item } = await setup();
  const msg = (thread: string, id: string, text: string, meta = {}, role = "user") =>
    run(app.db, "insert into messages(id,conversation_id,role,text,meta,created_at) values(?,?,?,?,?,?)", id, thread, role, text, JSON.stringify(meta), now());
  for (const [userId, label] of [[member, "成员"], ["owner", "自己"]]) {
    const c = await createThread(app, { spaceId: team, channel: "web", userId });
    await msg(c.id, label + "1", label + "的提问", { userId });
    await msg(c.id, label + "2", label + "的资料没有找到", {}, "assistant");
    await msg(c.id, label + "3", "不对，" + label + "的更正", { userId });
    if (userId === "owner") {
      await msg(c.id, "other", "成员的代发内容", { userId: member });
      await msg(c.id, "bot", "成员的唤醒", { wake: true });
    }
    await item(userId, label + "的事项");
    const r = await createRun(app, { kind: "ask", spaceId: team, userId, title: label + "的运行" });
    await run(app.db, "update runs set status='failed',error=? where id=?", label + "的错误", r.id);
    await run(app.db, "insert into memories(id,space_id,kind,content,source_refs,created_at,updated_at) values(?,?,'fact',?,'[]',?,?)",
      "mem-" + userId, personalSpaceId(userId), label + "的记忆", now(), now());
  }
  const gaps = await shortcomings(app, { since });
  expect(gaps.failedRuns).toMatchObject([{ n: 1, lastError: "自己的错误" }]);
  expect(JSON.stringify(gaps)).not.toContain("成员的");
  const job = await createRun(app, { kind: "dream", spaceId: "personal", userId: "owner", title: "夜间整理" });
  await handle(job);
  const input = model.mock.calls.find(([, x]) => x.runId === job.id)![1];
  for (const value of ["自己的提问", "自己的更正", "自己的运行", "自己的事项", "自己的记忆"]) expect(input.task).toContain(value);
  expect(input.task).not.toContain("成员的");
  expect(input.spaces).not.toContain(own);
});

it("成员的工作不会唤醒本机近况，项目里的编码交办和流程进展按受益人进入近况和周报", async () => {
  const { app, item } = await setup();
  const add = async (userId: string, label: string) => {
    const i = await item(userId, label + "的事项");
    await run(app.db, "insert into item_stage_log(item_id,stage_id,at,to_state,actor,note) values(?,?,?,'blocked','user',?)", i.id, "verify", now(), label + "的阻塞说明");
    await createRun(app, { kind: "ask", userId, spaceId: team, title: label + "的提问" });
    await createRun(app, { kind: "code", userId, spaceId: team, title: label + "的编码交办" });
  };
  await add(member, "成员");
  expect(await workFactsChanged(app, since)).toBe(false);
  await add("owner", "自己");
  const delegated = await createRun(app, { kind: "code", userId: "owner", spaceId: team, title: "成员的受托编码" });
  await run(app.db, "update runs set beneficiary_id=? where id=?", member, delegated.id);
  expect(await workFactsChanged(app, since)).toBe(true);
  const facts = await workFacts(app, { since });
  expect(facts.asks.map(a => a.title)).toEqual(["自己的提问"]);
  expect(facts.code.map(a => a.title)).toEqual(["自己的编码交办"]);
  expect(JSON.stringify(facts)).not.toContain("成员的");
  const task = await weeklyTask(app, since, now(), "2026-W48");
  expect(task).toContain("自己的阻塞说明");
  expect(task).toContain("自己的编码交办");
  expect(task).not.toContain("成员的");
});
