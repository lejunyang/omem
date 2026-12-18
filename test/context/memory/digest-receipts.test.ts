import { rmSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, removeMember } from "../../../src/core/users.ts";
import { createDigestJob, getDigestJob, setDigestStatus, tickDigestJobs } from "../../../src/context/memory/digest.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { addSourceNote, setAttention } from "../../../src/context/sources/intake/attention.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { saveRole } from "../../../src/kernel/identity/permissions.ts";
import { __testHandlers, createRun, getRun, ResumeRunAt, startWorker, stopWorker, waitForRun, type Run } from "../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { testApp } from "../../helpers.ts";

const apps: ReturnType<typeof testApp>[] = [];
const owner = "c3-member", space = "c3-space";
const normal = { text: "全部做完了", profileId: "synthetic" } as Awaited<ReturnType<typeof runner.runRole>>;
afterEach(async () => {
  stopWorker();
  await setImmediate();
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) {
    app.db.close();
    rmSync(app.home, { recursive: true, force: true });
  }
});
function fixture() {
  const app = testApp();
  apps.push(app);
  createSpace(app, { id: space, name: "合成存量材料" });
  saveRole(app, { id: "c3-test-role", name: "合成整理员", scope: "global", permissions: ["agents.manage"] });
  createUser(app, { id: owner, name: "甲", role: "c3-test-role" });
  addMember(app, space, owner, "editor");
  const doc = (name: string, text = name) => upsertSource(app, { spaceId: space, kind: "doc", uri: `fixture:${name}`, title: name, text }).id;
  const start = (mode: "triage" | "digest" = "digest") => createDigestJob(app, owner, { space, mode, batch: 5 });
  const ack = (id: string, runId: string) => addSourceNote(app, { sourceId: id, kind: "key", note: "合成核实", by: "agent", runId });
  const done = (jobId: string) => all<{ source_id: string }>(app.db, "select source_id from digest_done where job_id=? order by source_id", jobId).map(row => row.source_id);
  const handle = (batch: Run) => __testHandlers.get(batch.kind)!({ app, run: batch, signal: new AbortController().signal, event() {}, output() {} });
  return { app, doc, start, ack, done, handle };
}

it("真实 worker 只跑当前批；暂停取消既有排队，恢复只选未处理版本，不消费旧无版本队列", async () => {
  const { app, doc, start, ack, done } = fixture();
  const s = doc("合成资料");
  const job = start(), old = getRun(app, job.runId!);
  setDigestStatus(app, owner, job.id, "paused");
  expect(getRun(app, old.id).status).toBe("cancelled");
  const resumed = setDigestStatus(app, owner, job.id, "active");
  expect(resumed.runId).not.toBe(old.id);
  const legacy = createRun(app, { kind: "digest", userId: owner, spaceId: space, title: "合成旧队列",
    input: { jobId: job.id, sourceIds: [s] } });
  const send = vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
    ack(s, input.runId!);
    return normal;
  });
  startWorker(app);
  await Promise.all([waitForRun(app, legacy.id), waitForRun(app, resumed.runId!)]);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][1].runId).toBe(resumed.runId);
  expect(getRun(app, legacy.id).output.digestBatch).toMatchObject({ dispatched: 0, verified: 0 });
  expect(getRun(app, resumed.runId!).output.digestBatch).toMatchObject({ dispatched: 1, verified: 1 });
  expect(done(job.id)).toEqual([s]);
  expect(getDigestJob(app, job.id)).toMatchObject({ status: "done", total: 1, done: 1 });
});

it("部分深读只记当次实际标注和带来源的记忆；无产物、其他运行产物与自报不记", async () => {
  const { app, doc, start, ack, done, handle } = fixture();
  const noted = doc("真实标注"), mem = doc("真实记忆"), none = doc("待查");
  const prior = createRun(app, { kind: "digest", userId: owner, spaceId: space, title: "旧运行" });
  ack(none, prior.id);
  const job = start(), batch = getRun(app, job.runId!);
  vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
    ack(noted, input.runId!);
    remember(app, { spaceId: space, kind: "fact", content: "合成记忆", sourceRefs: [`src:${mem}#L1`, `src:${mem}#L1-L2`], runId: input.runId });
    return normal;
  });
  expect(await handle(batch)).toMatchObject({ digestBatch: { selected: 3, admitted: 3, dispatched: 3, verified: 2, unverified: 1, filtered: 0 } });
  expect(done(job.id)).toEqual([noted, mem].sort());
  const next = getDigestJob(app, job.id);
  expect(next).toMatchObject({ status: "active", total: 3, done: 2 });
  expect(getRun(app, next.runId!).input.sourceIds).toEqual([none]);
});

it("真实定级按项去重，恢复已有同版本写入只对未回执材料调用 Agent", async () => {
  const { app, doc, start, done, handle } = fixture();
  const recovered = doc("恢复前已落库"), pending = doc("恢复后才做");
  const job = start("triage"), batch = getRun(app, job.runId!);
  setAttention(app, [recovered], "normal", "agent", { runId: batch.id });
  const role = vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
    setAttention(app, [pending, pending], "normal", "agent", { runId: input.runId });
    return normal;
  });
  expect(await handle(batch)).toMatchObject({ digestBatch: { selected: 2, admitted: 2, dispatched: 1, verified: 2 } });
  expect(role.mock.calls[0][1].task).toContain("恢复后才做");
  expect(role.mock.calls[0][1].task).not.toContain("恢复前已落库");
  expect(done(job.id)).toEqual([recovered, pending].sort());
});

it("材料换版本才重排；过期队列不把新版正文发给旧批，运行中改版后不记旧回执", async () => {
  const { app, doc, start, ack, done, handle } = fixture();
  const source = doc("版本资料", "合成 v1");
  const job = start(), v1 = getRun(app, job.runId!);
  doc("版本资料", "合成 v2");
  const role = vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
    expect(input.task).toContain("合成 v2");
    expect(input.task).not.toContain("合成 v1");
    ack(source, input.runId!);
    doc("版本资料", "合成 v3");
    return normal;
  });
  expect(await handle(v1)).toMatchObject({ digestBatch: { admitted: 0, dispatched: 0, filtered: 1 } });
  expect(role).not.toHaveBeenCalled();
  run(app.db, "update runs set status='done' where id=?", v1.id);
  const v2 = getRun(app, getDigestJob(app, job.id).runId!);
  expect(await handle(v2)).toMatchObject({ digestBatch: { admitted: 1, dispatched: 1, verified: 0, unverified: 1 } });
  expect(done(job.id)).toEqual([]);
  const next = getRun(app, getDigestJob(app, job.id).runId!);
  expect(next.input.sourceIds).toEqual([source]);
  expect(next.input.sourceVersions).not.toEqual(v2.input.sourceVersions);
});

it("暂停重开不承认上轮晚回执，出队前已撤权的批不发送", async () => {
  const { app, doc, start, ack, done, handle } = fixture();
  const source = doc("合成受限资料");
  const job = start(), old = getRun(app, job.runId!);
  const role = vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
    setDigestStatus(app, owner, job.id, "paused");
    setDigestStatus(app, owner, job.id, "active");
    ack(source, input.runId!); // A well-formed but late completion cannot revive the old batch.
    return normal;
  });
  expect(await handle(old)).toMatchObject({ digestBatch: { admitted: 1, verified: 0 }, quiet: true });
  const next = getRun(app, getDigestJob(app, job.id).runId!);
  removeMember(app, space, owner);
  await expect(handle(next)).rejects.toMatchObject({ status: 403 });
  expect(role).toHaveBeenCalledTimes(1);
  expect(done(job.id)).toEqual([]);
  expect(getDigestJob(app, job.id)).toMatchObject({ status: "paused", runId: null });
});

it("沉默/泛化成功只在定时后重试，三次无回执暂停，不触发完成通知", async () => {
  const { app, doc, start, done, handle } = fixture();
  doc("不应冒领");
  const job = start();
  const role = vi.spyOn(runner, "runRole").mockResolvedValue(normal);
  for (let attempt = 1; attempt <= 3; attempt++) {
    const batch = getRun(app, getDigestJob(app, job.id).runId!);
    expect(await handle(batch)).toMatchObject({ digestBatch: { dispatched: 1, verified: 0, unverified: 1 } });
    run(app.db, "update runs set status='done' where id=?", batch.id);
    expect(getDigestJob(app, job.id).runId).toBeNull();
    expect(done(job.id)).toEqual([]);
    expect(role).toHaveBeenCalledTimes(attempt);
    tickDigestJobs(app);
  }
  expect(getDigestJob(app, job.id)).toMatchObject({ status: "paused", total: 1, done: 0 });
  expect(one(app.db, "select 1 from notifications where title like '整理任务完成%'")).toBeUndefined();
});

it("已落地逐项产物可在同批后续失败时结算，只有页面或自由文本不是本期回执", async () => {
  const { app, doc, start, ack, done, handle } = fixture();
  const source = doc("合成可确认"), page = doc("只在 Wiki"), job = start(), batch = getRun(app, job.runId!);
  const failure = new Error("合成 Agent 后续步骤失败");
  vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
    ack(source, input.runId!);
    writePage(app, space, "fixture-page", { meta: { title: "合成 Wiki 草稿示例" }, body: `合成结论 [出处](src:${page}#L1)` },
      { runId: input.runId, commit: false });
    throw failure;
  });
  await expect(handle(batch)).rejects.toBe(failure);
  expect(done(job.id)).toEqual([source]);
  expect(getRun(app, getDigestJob(app, job.id).runId!).input.sourceIds).toEqual([page]);
});

it("已有登录等待沿用同一批，不把等待记成失败也不再排另一批", async () => {
  const { app, doc, start, done, handle } = fixture();
  doc("等待当前身份登录");
  const job = start(), batch = getRun(app, job.runId!);
  const deferred = new ResumeRunAt(Date.now() + 30_000);
  vi.spyOn(runner, "runRole").mockRejectedValue(deferred);
  await expect(handle(batch)).rejects.toBe(deferred);
  expect(done(job.id)).toEqual([]);
  expect(getDigestJob(app, job.id)).toMatchObject({ status: "active", body: { failures: 0 } });
  expect(all(app.db, "select id from runs where kind='digest'")).toEqual([{ id: batch.id }]);
});

it("跨绑定窗口的两头都可以回执，未处理的多份资料不能被带成完成", async () => {
  const { app, doc, ack, done, handle } = fixture();
  for (let i = 0; i < 66; i++) doc(`跨窗资料 ${i}`);
  const job = createDigestJob(app, owner, { space, mode: "digest", batch: 70 }), batch = getRun(app, job.runId!);
  const selected = batch.input.sourceIds as string[], targets = [selected[0], selected.at(-1)!];
  expect(selected).toHaveLength(66);
  vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
    for (const source of targets) ack(source, input.runId!);
    return normal;
  });
  expect(await handle(batch)).toMatchObject({ digestBatch: { selected: 66, admitted: 66, dispatched: 66, verified: 2, unverified: 64 } });
  expect(done(job.id)).toEqual(targets.toSorted());
  expect(getRun(app, getDigestJob(app, job.id).runId!).input.sourceIds).toHaveLength(64);
});
