import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { callTool, type ToolContext } from "../../src/agents/tools.ts";
import * as runner from "../../src/kernel/agent/run/runner.ts";
import { __testHandlers, createRun, getRun, listRuns, runUser, type Run } from "../../src/kernel/agent/run/runs.ts";
import { saveRole } from "../../src/kernel/identity/permissions.ts";
import { setVisibility } from "../../src/kernel/identity/visibility.ts";
import { runPeerCommand } from "../../src/kernel/peers/peer-exec.ts";
import { all, one, run } from "../../src/core/db.ts";
import { createSpace } from "../../src/core/spaces.ts";
import { addMember, createUser, removeMember, setUserRole } from "../../src/core/users.ts";
import { upsertSource } from "../../src/context/sources/store.ts";
import { createDigestJob, digestsFor, getDigestJob, recordDigestResults, setDigestStatus, tickDigestJobs, updateDigestJob } from "../../src/context/memory/digest.ts";
import { testApp } from "../helpers.ts";

const userId = "organizer", spaceId = "shop";
const apps: Awaited<ReturnType<typeof testApp>>[] = [];
const result = { text: "已处理", profileId: "test" } as Awaited<ReturnType<typeof runner.runRole>>;
afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) app.db.close();
  // Let the worker report results between the synchronous PostgreSQL fixtures.
  await setImmediate();
});

/** What a distiller hands in while it runs: every source of its batch written down. */
const answers: typeof runner.runRole = async (app, input) => {
  const batch = await getRun(app, input.runId!);
  if (batch.kind === "digest") await recordDigestResults(app, batch.id, (batch.input.sourceIds as string[]).map(source_id => ({ source_id, result: "wrote" })));
  return result;
};

async function setup() {
  const app = await testApp();
  apps.push(app);
  await saveRole(app, { id: "organizers", name: "整理员", scope: "global", permissions: ["agents.manage"] });
  await createSpace(app, { id: spaceId, name: "示例商城" });
  for (const id of [userId, "other"]) {
    await createUser(app, { id, name: id, role: "organizers" });
    await addMember(app, spaceId, id, "editor");
  }
  const doc = async (title: string, text = title) => (await upsertSource(app, { spaceId, kind: "doc", uri: title, title, text })).id;
  const handle = (job: Run) => __testHandlers.get(job.kind)!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
  const caller = (id: string, spaces = [spaceId]): ToolContext => ({ app, actor: "agent", userId: id, runId: null, spaceId, spaces, tools: null });
  return { app, doc, handle, caller };
}

it("通过工具建任务后，进度、暂停、排在它之后的任务和跨设备查看都按同一用户隔离", async () => {
  const { app, doc, caller } = await setup();
  await doc("材料");
  const started = await callTool(caller(userId), "digest_sources", { mode: "digest", title: "授权范围内的整理" });
  expect(started.isError, started.text).toBe(false);
  const [job] = await digestsFor(app, userId);
  expect(job.body.userId).toBe(userId);
  expect(await runUser(app, job.runId)).toBe(userId);
  expect(await digestsFor(app, "other")).toEqual([]);
  for (const ctx of [caller("other"), caller(userId, [])]) {
    for (const action of ["status", "pause", "pace"]) {
      const r = await callTool(ctx, "digest_sources", { action, job_id: job.id, batch: 5 });
      expect(r.isError, r.text).toBe(true);
      expect(r.text).not.toContain(job.body.title);
    }
  }
  const peer = (user: string) => runPeerCommand(app, "digest-status", {}, { user, token: "fixture" });
  expect(await peer(userId)).toContain(job.id);
  expect(await peer("other")).not.toContain(job.id);
  await expect(() => updateDigestJob(app, "other", job.id, { parallel: 4 })).rejects.toThrow(/没有整理任务/);
  await expect(() => createDigestJob(app, "other", { mode: "triage", space: spaceId, after: job.id })).rejects.toThrow(/没有整理任务/);
  expect((await getDigestJob(app, job.id)).status).toBe("active");
  await setDigestStatus(app, userId, job.id, "paused");
  expect((await getDigestJob(app, job.id)).status).toBe("paused");
});

it.each(["triage", "digest"] as const)("%s 排队时跳过不可读材料，开工前收回单份权限也不带入任务", async mode => {
  const { app, doc, handle } = await setup();
  const secret = await doc("限制标题", "不应带入的内容");
  const withdrawn = await doc("撤回标题", "排队后撤权");
  const visible = await doc("退款说明", "双方都需要核对");
  await setVisibility(app, secret, "restricted");
  const example = await doc("本人手动选过的示例");
  await run(app.db, "update sources set attention_by='owner',attention='ignore' where id=?", example);
  const job = await createDigestJob(app, userId, { space: spaceId, mode, userId: "owner", batch: 3 });
  const first = await getRun(app, job.runId!);
  expect(job.total).toBe(2);
  expect((first.input.sourceIds as string[]).sort()).toEqual([visible, withdrawn].sort());
  await setVisibility(app, withdrawn, "restricted");
  const role = vi.spyOn(runner, "runRole").mockImplementation(answers);
  await handle(first);
  const request = role.mock.calls[0][1];
  expect(request).toMatchObject({ userId, spaces: [spaceId], readScope: [spaceId] });
  expect(request.task).toContain("双方都需要核对");
  expect(request.task).not.toMatch(/撤回标题|排队后撤权|限制标题|不应带入|本人手动选过的示例/);
  expect(await all(app.db, "select source_id from digest_done where job_id=?", job.id)).toEqual([{ source_id: visible }]);
  expect((await getDigestJob(app, job.id)).status).toBe("done");
  expect(await one(app.db, "select user_id from notifications where title like '整理任务完成%'")).toEqual({ user_id: userId });
});

it("并行批次、变更后补读、定时重排和等待中的下一个任务都保留发起人", async () => {
  const { app, handle, doc } = await setup();
  const ids = new Map([["甲", await doc("甲")], ["乙", await doc("乙")], ["丙", await doc("丙")]]);
  const job = await createDigestJob(app, userId, { space: spaceId, mode: "digest", batch: 1, parallel: 2 });
  const after = await createDigestJob(app, userId, { space: spaceId, mode: "triage", after: job.id });
  expect(after.runId).toBeNull();
  const batches = async () => (await listRuns(app, { kind: "digest" })).filter(r => r.status === "queued");
  const first = (await batches())[0];
  expect(await batches()).toHaveLength(2);
  const [title] = [...ids].find(([, id]) => id === (first.input.sourceIds as string[])[0])!;
  vi.spyOn(runner, "runRole").mockImplementationOnce(async (app, input) => {
    await doc(title, "已经修订");
    return answers(app, input);
  }).mockImplementation(answers);
  await handle(first);
  await run(app.db, "update runs set status='done' where id=?", first.id);
  expect(await all(app.db, "select source_id from digest_done where job_id=?", job.id)).toHaveLength(0);
  await tickDigestJobs(app);
  for (let i = 0; i < 3; i++) {
    const batch = (await batches())[0];
    expect(await runUser(app, batch.id)).toBe(userId);
    await handle(batch);
    await run(app.db, "update runs set status='done' where id=?", batch.id);
  }
  expect((await getDigestJob(app, job.id)).status).toBe("done");
  expect(await runUser(app, (await getDigestJob(app, after.id)).runId)).toBe(userId);
});

it("批次不能换人，拿掉空间权限或管理权限后暂停，恢复授权才允许原发起人继续", async () => {
  const { app, doc, handle } = await setup();
  await doc("退款");
  const job = await createDigestJob(app, userId, { space: spaceId, mode: "digest" });
  const first = await getRun(app, job.runId!);
  const wrong = await createRun(app, { userId: "owner", spaceId, title: "错误的批次", kind: first.kind, input: first.input });
  const role = vi.spyOn(runner, "runRole");
  await expect(handle(wrong)).rejects.toMatchObject({ status: 403 });
  expect((await getDigestJob(app, job.id)).status).toBe("active");
  await removeMember(app, spaceId, userId);
  await expect(handle(first)).rejects.toMatchObject({ status: 403 });
  expect((await getDigestJob(app, job.id)).status).toBe("paused");
  await expect(() => setDigestStatus(app, userId, job.id, "active")).rejects.toThrow(/没有整理任务/);
  await addMember(app, spaceId, userId, "editor");
  await run(app.db, "update runs set status='failed' where kind='digest'");
  const resumed = await setDigestStatus(app, userId, job.id, "active");
  expect(await runUser(app, resumed.runId)).toBe(userId);
  await setUserRole(app, userId, "member");
  await tickDigestJobs(app);
  expect((await getDigestJob(app, job.id)).status).toBe("paused");
  expect(role).not.toHaveBeenCalled();
});

it("开工前最后一份材料被限制时不调用模型，处理中撤销空间权限也不写完成记录", async () => {
  const { app, doc, handle } = await setup();
  const source = await doc("临时可读");
  const queue = () => createDigestJob(app, userId, { space: spaceId, mode: "digest" });
  const job = await queue();
  await setVisibility(app, source, "restricted");
  const role = vi.spyOn(runner, "runRole").mockImplementation(async () => {
    await removeMember(app, spaceId, userId);
    return result;
  });
  await handle(await getRun(app, job.runId!));
  expect(role).not.toHaveBeenCalled();
  expect((await getDigestJob(app, job.id)).total).toBe(0);
  await setVisibility(app, source, "restricted", [userId]);
  const second = await queue();
  await expect(handle(await getRun(app, second.runId!))).rejects.toMatchObject({ status: 403 });
  expect((await getDigestJob(app, second.id)).status).toBe("paused");
  expect(await all(app.db, "select source_id from digest_done")).toHaveLength(0);
});

it("其他用户的任务不会占用本人的历史列表名额或让较早的任务排不上下一批", async () => {
  const { app, doc } = await setup();
  await doc("较早的材料");
  const job = await createDigestJob(app, userId, { space: spaceId, mode: "triage" });
  const other = JSON.stringify({ space: spaceId, mode: "digest", userId: "other", filter: {} });
  const at = new Date(Date.now() + 60_000).toISOString();
  for (let i = 0; i < 100; i++)
    await run(app.db, "insert into digest_jobs(id, space_id, mode, body, created_at, updated_at, status) values(?,?,'digest',?,?,?,'paused')", `new-${i}`, spaceId, other, at, at);
  expect((await digestsFor(app, userId, { all: true })).map(j => j.id)).toEqual([job.id]);
  await run(app.db, "update runs set status='failed' where id=?", job.runId);
  await tickDigestJobs(app);
  const next = (await getDigestJob(app, job.id)).runId;
  expect(next).not.toBe(job.runId);
  expect(await runUser(app, next)).toBe(userId);
});

it("旧任务只兼容原本的本机执行方式，调速和请求体都不能把任务改归别人", async () => {
  const { app, doc } = await setup();
  await doc("旧任务用的材料");
  const job = await createDigestJob(app, "owner", { space: spaceId, mode: "triage" });
  const { userId: _userId, ...old } = job.body;
  await run(app.db, "update digest_jobs set body=? where id=?", JSON.stringify(old), job.id);
  expect(await digestsFor(app, userId)).toEqual([]);
  const updated = await updateDigestJob(app, "owner", job.id, { userId, batch: 2 });
  expect(updated.body.userId).toBeUndefined();
  expect(await runUser(app, updated.runId)).toBe("owner");
});
