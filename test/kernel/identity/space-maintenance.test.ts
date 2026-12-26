import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import "../../../src/main.ts";
import { testApp } from "../../helpers.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { addMember, createUser, personalSpaceId, updateUser } from "../../../src/core/users.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { planAsksBackfill, scheduleAsksBackfill } from "../../../src/context/search/asks/asks-backfill.ts";
import { nominate, queueLeads, scheduleDistill, scheduleScout, startBacklog } from "../../../src/context/wiki/distill.ts";
import { createRun, getRun, __testHandlers, runUser, type Run } from "../../../src/kernel/agent/run/runs.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { adoptPending, sourceRoute } from "../../../src/context/sources/intake/archive.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
const userId = "writer", personal = personalSpaceId(userId), shop = "shop";

async function setup() {
  const app = await testApp();
  apps.push(app);
  await createUser(app, { id: userId, name: "小林" });
  await createSpace(app, { id: shop, name: "示例商城" });
  await addMember(app, shop, userId, "editor");
  const model = vi.spyOn(runner, "runRole").mockResolvedValue({ text: "处理完毕", profileId: "fake" } as Awaited<ReturnType<typeof runner.runRole>>);
  const handle = (job: Run) => __testHandlers.get(job.kind)!({ app, run: job, event() {}, output() {}, signal: new AbortController().signal });
  const seed = (spaceId = personal) => remember(app, { spaceId, kind: "experience", subject: "退款顺序", content: "先核对订单记录", createdBy: "user" });
  return { app, model, handle, seed };
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) app.db.close();
  await setImmediate();
});

it("成员的个人记忆由自己的账号补问法，模型只读这一处空间", async () => {
  const { app, model, handle, seed } = await setup();
  const m = await seed();
  await seed(shop);
  const [job] = await scheduleAsksBackfill(app, { spaceId: personal });
  expect(job.input.targets).toEqual([`mem:${m.id}`]);
  expect(await runUser(app, job.id)).toBe(userId);
  await handle(job);
  expect(model.mock.calls[0][1]).toMatchObject({ userId, spaceId: personal, readScope: [personal], spaces: [personal] });
});

it("补问法不替停用成员排队，旧批次换人或越界也不会消耗尝试次数", async () => {
  const { app, model, handle, seed } = await setup();
  const m = await seed();
  const other = await seed(shop);
  const [job] = await scheduleAsksBackfill(app, { spaceId: personal });
  await run(app.db, "update runs set user_id='owner' where id=?", job.id);
  await expect(handle(job)).rejects.toMatchObject({ status: 403 });
  await run(app.db, "update runs set user_id=? where id=?", userId, job.id);
  await expect(handle({ ...job, input: { targets: [`mem:${other.id}`] } })).rejects.toMatchObject({ status: 403 });
  await updateUser(app, userId, { status: "pending" });
  await expect(handle(job)).rejects.toMatchObject({ status: 403 });
  await seed();
  expect(await planAsksBackfill(app, { spaceId: personal })).toEqual([]);
  expect(JSON.parse((await one<{ value: string }>(app.db, "select value from kv where key=?", `asks_backfill:mem:${m.id}`))!.value)).toEqual({ runId: job.id });
  expect(model).not.toHaveBeenCalled();
});

async function archiveFixture() {
  const state = await setup();
  const { app } = state;
  const meta = { via: "lark-cli", documentId: "doc_refund", capturedBy: userId, wikiParentNodeToken: "dir_refund" };
  const s = await upsertSource(app, { archive: true, spaceId: personal, kind: "doc", uri: "https://tenant.larkoffice.com/docx/refund",
    title: "退款流程", text: "先核对订单。", meta });
  expect((await sourceRoute(app, s.id))?.pending).toBe(1);
  const queued = async () => getRun(app, (await one<{ id: string }>(app.db, "select id from runs where kind='archive' and user_id=?", userId))!.id);
  return { ...state, queued, id: s.id, meta };
}

it("核查工作文件跳过停用账号，成员只核查自己的材料，文件移走后不再交给模型", async () => {
  const { app, handle, model } = await setup();
  const file = (spaceId: string) => upsertSource(app, { spaceId, kind: "work", uri: `work/${spaceId}.md`, title: "退款核对", text: "先核对申请记录。" });
  await createUser(app, { id: "paused", name: "小王" });
  await file(personalSpaceId("paused"));
  await updateUser(app, "paused", { disabled: true });
  const s = await file(personal);
  await queueLeads(app);
  const jobs = await scheduleScout(app, Date.now(), { only: "file-scout" });
  expect(jobs).toHaveLength(1);
  const [job] = jobs;
  expect(await runUser(app, job.id)).toBe(userId);
  await handle(job);
  expect(model.mock.calls[0][1]).toMatchObject({ userId, spaceId: personal, role: "file-scout", readScope: [personal] });
  await run(app.db, "update sources set space_id=? where id=?", shop, s.id);
  await expect(handle(job)).rejects.toMatchObject({ status: 403 });
  expect(model).toHaveBeenCalledTimes(1);
});

it("没记空间的旧查数记录回到回答受益人的个人空间，原运行缺失时不猜账号", async () => {
  const { app, model, handle } = await setup();
  const ask = await createRun(app, { kind: "ask", title: "退款笔数", userId: "owner" });
  await run(app.db, "update runs set beneficiary_id=? where id=?", userId, ask.id);
  const at = "2026-01-15T00:00:00.000Z";
  for (const id of [ask.id, "gone"]) {
    await run(app.db, "insert into data_queries(id, run_id, question, at, updated_at) values(?,?,?,?,?)", id, id, "上周退款笔数", at, at);
  }
  await startBacklog(app, ["lookups"]);
  await queueLeads(app);
  expect(await all(app.db, "select ref_id, space_id from distill_leads where kind='query'")).toEqual([{ ref_id: ask.id, space_id: personal }]);
  const [job] = await scheduleScout(app, Date.now(), { only: "distill-scout" });
  expect(await runUser(app, job.id)).toBe(userId);
  await handle(job);
  expect(model.mock.calls[0][1]).toMatchObject({ userId, readScope: [personal] });
  await run(app.db, "update data_queries set space_id=? where id=?", shop, ask.id);
  await expect(handle(job)).rejects.toMatchObject({ status: 403 });
  expect(model).toHaveBeenCalledTimes(1);
});

async function planFixture() {
  const state = await setup();
  const { app } = state;
  const ask = await createRun(app, { kind: "ask", title: "退款到账", userId, spaceId: personal });
  // 已经有页面的空间照常写；还没有页面的先等收录提纲。
  await writePage(app, personal, "about", { meta: { title: "关于", summary: "" }, body: "示例空间的说明。" }, { actor: "user" });
  const nomination = await nominate(app, { kind: "case", origin: "run", runId: ask.id, space: personal, userId, conclusion: "退款失败先核对申请记录" });
  expect(nomination.status).toBe("pending");
  const job = (await scheduleDistill(app, Date.now() + 3 * 86400_000)).find(j => j.kind === "distill")!;
  expect(await runUser(app, job.id)).toBe(userId);
  const brief = { slug: "cases/refund", title: "退款核对", kind: "case", question: "怎么核对退款", outline: "先核对申请记录", entry_points: [] };
  await run(app.db, "update runs set output=? where id=?", JSON.stringify({ plan: [brief] }), job.id);
  const children = () => all<{ id: string }>(app.db, "select id from runs where parent_id=? and kind='wiki-write'", job.id);
  return { ...state, job, children };
}

it("成员个人空间的提名沿用同一位规划者和写作账号，子运行保留证据范围", async () => {
  const { app, handle, model, job, children } = await planFixture();
  await handle(job);
  expect(model.mock.calls[0][1]).toMatchObject({ userId, spaceId: personal, role: "wiki-planner", readScope: [personal] });
  expect(await children()).toHaveLength(1);
  const child = await getRun(app, (await children())[0].id);
  expect(await runUser(app, child.id)).toBe(userId);
  expect(child.input).toMatchObject({ readSpaces: [personal], spaces: [personal], distillEvidence: true });
  await run(app.db, "update runs set user_id='owner' where id=?", child.id);
  await expect(handle(child)).rejects.toMatchObject({ status: 403 });
  expect(model).toHaveBeenCalledTimes(1);
});

it("规划期间停用账号，不继续把材料交给写作任务", async () => {
  const { app, handle, model, job, children } = await planFixture();
  model.mockImplementationOnce(async () => {
    await updateUser(app, userId, { status: "pending" });
    return { text: "", profileId: "fake" } as Awaited<ReturnType<typeof runner.runRole>>;
  });
  await expect(handle(job)).rejects.toMatchObject({ status: 403 });
  expect(await children()).toHaveLength(0);
});

it("成员和单空间任务都不能借全库回扫提名或推进进度", async () => {
  const { app, handle, model } = await setup();
  for (const input of [{ nominate: ["old"] }, { picks: [{ runId: "old" }] }]) {
    const member = await createRun(app, { kind: "outcome-review", userId, title: "成员", spaceId: personal, input });
    const limited = await createRun(app, { kind: "outcome-review", userId: "owner", title: "单空间", input: { ...input, spaces: [shop] } });
    for (const job of [member, limited]) await expect(handle(job)).rejects.toMatchObject({ status: 403 });
  }
  expect(model).not.toHaveBeenCalled();
});

it("归档按个人空间主人排队，旧的本人任务不参与合批，模型看不到其他个人空间的旁证", async () => {
  const { app, model, handle, id, meta, queued } = await archiveFixture();
  const old = await createRun(app, { kind: "archive", title: "旧批次", spaceId: personal, userId: "owner", input: { sourceIds: [id] } });
  await createUser(app, { id: "other", name: "小王" });
  const hidden = personalSpaceId("other");
  for (const spaceId of [shop, hidden]) await upsertSource(app, {
    spaceId, kind: "doc", uri: `doc:${spaceId}`, title: "同目录材料", text: "目录", meta: { wikiParentNodeToken: meta.wikiParentNodeToken },
  });
  await adoptPending(app, 0);
  const job = await queued();
  expect(job.input.sourceIds).toEqual([id]);
  await expect(handle(old)).rejects.toMatchObject({ status: 403 });
  expect((await sourceRoute(app, id))?.pending).toBe(1);
  await handle(job);
  const call = model.mock.calls[0][1];
  expect(call.role).toBe("archivist");
  expect(call.readScope).toContain(personal);
  expect(call.readScope).toContain(shop);
  expect(call.task).toContain('"siblings"');
  expect(call.task).not.toContain(hidden);
});

it("材料在排队期间挪走或账号停用，不拿走别处的判断和整理进度", async () => {
  const { app, handle, model, id, queued } = await archiveFixture();
  await adoptPending(app, 0);
  const job = await queued();
  await run(app.db, "update sources set space_id=? where id=?", shop, id);
  await handle(job);
  expect((await sourceRoute(app, id))?.pending).toBe(1);
  await updateUser(app, userId, { status: "pending" });
  await expect(handle(job)).rejects.toMatchObject({ status: 403 });
  expect(model).not.toHaveBeenCalled();
});
