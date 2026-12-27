import { afterEach, expect, it, vi } from "vitest";
import { one, run } from "../../../src/core/db.ts";
import { addMember, createUser, personalSpaceId } from "../../../src/core/users.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { setRange } from "../../../src/context/shared/range.ts";
import { setVisibility } from "../../../src/kernel/identity/visibility.ts";
import { broughtBy, createDigestJob, getDigestJob, recordDigestResults, setDigestStatus, tickDigestJobs, updateDigestJob } from "../../../src/context/memory/digest.ts";
import { setAttention } from "../../../src/context/sources/intake/attention.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { __testHandlers, getRun } from "../../../src/kernel/agent/run/runs.ts";
import { testApp } from "../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) app.db.close();
});

async function setup() {
  const app = await testApp();
  apps.push(app);
  const doc = async (uri: string, title: string) => (await upsertSource(app, { spaceId: "personal", kind: "doc", uri, title, text: `正文 ${uri} ${title}` })).id;
  const first = await doc("甲", "项目 A");
  const role = vi.spyOn(runner, "runRole").mockImplementation(async (_app, input) => {
    if (input.role === "distiller") await recordDigestResults(app, input.runId!, [{ source_id: first, result: "nothing" }]);
    return { text: "看完了", profileId: "test" } as Awaited<ReturnType<typeof runner.runRole>>;
  });
  const handle = async (id: string) => {
    await run(app.db, "update runs set status='running' where id=?", id);
    const batch = await getRun(app, id);
    await __testHandlers.get(batch.kind)!({ app, run: batch, signal: new AbortController().signal, event() {}, output() {} });
    await run(app.db, "update runs set status='done' where id=?", id);
  };
  return { app, doc, first, role, handle };
}

it.each(["triage", "digest"])("%s 已经排队，开工前暂停或停止就不再读，继续时只排一次", async mode => {
  const { app, handle, role } = await setup();
  const job = await createDigestJob(app, "owner", { space: "personal", mode });
  await setDigestStatus(app, "owner", job.id, "paused");
  await handle(job.runId!);
  expect(role).not.toHaveBeenCalled();
  expect(await getDigestJob(app, job.id)).toMatchObject({ status: "paused", done: 0 });
  expect(await one(app.db, "select 1 from digest_done where job_id=?", job.id)).toBeUndefined();
  const resumed = await setDigestStatus(app, "owner", job.id, "active");
  await tickDigestJobs(app);
  expect(resumed.runId).not.toBe(job.runId);
  await handle(resumed.runId!);
  expect(role).toHaveBeenCalledTimes(1);
  expect(await getDigestJob(app, job.id)).toMatchObject({ status: "done", done: 1 });

  const stopped = await createDigestJob(app, "owner", { space: "personal", mode });
  await setDigestStatus(app, "owner", stopped.id, "stopped");
  await handle(stopped.runId!);
  expect(role).toHaveBeenCalledTimes(1);
  expect(await getDigestJob(app, stopped.id)).toMatchObject({ status: "stopped", done: 0 });
});

it("调速时指定前置任务，已排队的批次也等待，不能直接或间接等自己", async () => {
  const { app, handle, role } = await setup();
  const create = (after?: string) => createDigestJob(app, "owner", { space: "personal", mode: "triage", after });
  const a = await create(), b = await create(a.id), c = await create();
  await updateDigestJob(app, "owner", c.id, { after: b.id });
  for (const after of [a.id, b.id, c.id]) {
    await expect(updateDigestJob(app, "owner", a.id, { after })).rejects.toMatchObject({ status: 400 });
    expect((await getDigestJob(app, a.id)).body.after).toBeUndefined();
  }
  await handle(c.runId!);
  expect(role).not.toHaveBeenCalled();
  await handle(a.runId!);
  await handle((await getDigestJob(app, b.id)).runId!);
  await handle((await getDigestJob(app, c.id)).runId!);
  expect(role).toHaveBeenCalledTimes(3);
});

it("精读开工前重查筛选条件和关注程度，跳过已经改名或改为仅检索的材料", async () => {
  const { app, doc, handle, role } = await setup();
  const ref = await doc("乙", "项目 A 记录");
  await doc("丙", "项目 A 预算");
  const job = await createDigestJob(app, "owner", { space: "personal", mode: "digest", filter: { title_contains: "项目 A" } });
  expect(job.total).toBe(3);
  await setAttention(app, [ref], "reference", "owner");
  await doc("丙", "项目 B 预算");
  await handle(job.runId!);
  expect(role.mock.calls[0][1].task).toContain("正文 甲");
  expect(role.mock.calls[0][1].task).not.toMatch(/正文 [乙丙]/);
  expect(await getDigestJob(app, job.id)).toMatchObject({ status: "done", total: 1, done: 1 });
});

it("跟着链接导入时，只说出本次能读的那份上游文档标题", async () => {
  const { app, first } = await setup();
  await createSpace(app, { id: "shop", name: "项目 B" });
  await createUser(app, { id: "reader", name: "项目成员" });
  await addMember(app, "shop", "reader", "reader");
  const reader = { userId: "reader", scope: ["shop"] };
  const parent = { parentUrl: "甲" };
  expect(await broughtBy(app, parent, reader)).toBe("跟着别的文档里的链接带进来的");
  const publicCopy = await upsertSource(app, { spaceId: "shop", kind: "doc", uri: "甲", title: "可见的副本", text: "规则" });
  expect(await broughtBy(app, parent, reader)).toContain("可见的副本");
  await setVisibility(app, publicCopy.id, "restricted");
  expect(await broughtBy(app, parent, reader)).toBe("跟着别的文档里的链接带进来的");
  await setRange(app, "owner", "source", first, "private");
  expect(await broughtBy(app, parent, { userId: "reader", scope: ["personal"] })).toBe("跟着别的文档里的链接带进来的");
});

it("其他个人空间里的仅私下材料，不能通过分级示例透露标题", async () => {
  const { app, handle, role } = await setup();
  await createUser(app, { id: "editor", name: "项目成员" });
  const space = personalSpaceId("editor");
  const secret = await upsertSource(app, { spaceId: space, kind: "doc", uri: "甲", title: "私人反馈", text: "反馈内容" });
  await upsertSource(app, { spaceId: space, kind: "doc", uri: "乙", title: "退款流程", text: "处理步骤" });
  await setAttention(app, [secret.id], "ignore", "owner");
  await setRange(app, "editor", "source", secret.id, "private");
  const job = await createDigestJob(app, "owner", { mode: "triage", space });
  await handle(job.runId!);
  expect(role.mock.calls[0][1].task).toContain("退款流程");
  expect(role.mock.calls[0][1].task).not.toMatch(/私人反馈|目录里共 2 份/);
});
