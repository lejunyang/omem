import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import "../../../src/main.ts";
import { testApp } from "../../helpers.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { addMember, createUser, personalSpaceId, updateUser } from "../../../src/core/users.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { planAsksBackfill, scheduleAsksBackfill } from "../../../src/context/search/asks/asks-backfill.ts";
import { queueMigration, migrateState } from "../../../src/context/wiki/migrate.ts";
import { nominate, queueLeads, scheduleDistill, scheduleScout, startBacklog } from "../../../src/context/wiki/distill.ts";
import { createRun, getRun, __testHandlers, runUser, type Run } from "../../../src/kernel/agent/run/runs.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { adoptPending, sourceRoute } from "../../../src/context/sources/intake/archive.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";

const apps: ReturnType<typeof testApp>[] = [];
const userId = "writer", personal = personalSpaceId(userId), shop = "shop";

function setup() {
  const app = testApp();
  apps.push(app);
  createUser(app, { id: userId, name: "小林" });
  createSpace(app, { id: shop, name: "示例商城" });
  addMember(app, shop, userId, "editor");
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
  const { app, model, handle, seed } = setup();
  const m = seed();
  seed(shop);
  const [job] = scheduleAsksBackfill(app, { spaceId: personal });
  expect(job.input.targets).toEqual([`mem:${m.id}`]);
  expect(runUser(app, job.id)).toBe(userId);
  await handle(job);
  expect(model.mock.calls[0][1]).toMatchObject({ userId, spaceId: personal, readScope: [personal], spaces: [personal] });
});

it("补问法不替停用成员排队，旧批次换人或越界也不会消耗尝试次数", async () => {
  const { app, model, handle, seed } = setup();
  const m = seed();
  const other = seed(shop);
  const [job] = scheduleAsksBackfill(app, { spaceId: personal });
  run(app.db, "update runs set user_id='owner' where id=?", job.id);
  await expect(handle(job)).rejects.toMatchObject({ status: 403 });
  run(app.db, "update runs set user_id=? where id=?", userId, job.id);
  await expect(handle({ ...job, input: { targets: [`mem:${other.id}`] } })).rejects.toMatchObject({ status: 403 });
  updateUser(app, userId, { status: "pending" });
  await expect(handle(job)).rejects.toMatchObject({ status: 403 });
  seed();
  expect(planAsksBackfill(app, { spaceId: personal })).toEqual([]);
  expect(JSON.parse(one<{ value: string }>(app.db, "select value from kv where key=?", `asks_backfill:mem:${m.id}`)!.value)).toEqual({ runId: job.id });
  expect(model).not.toHaveBeenCalled();
});

it("受限或冒名的全库迁移既不能推进游标，也不能挡住正常任务", async () => {
  const { app, handle } = setup();
  writePage(app, shop, "guide/refund", { meta: { title: "退款办理", kind: "guide", summary: "办理流程" },
    body: "退款流程\n\n## 待确认\n\n- 到账日期\n" }, { commit: false });
  const limited = createRun(app, { kind: "wiki-migrate", title: "单个空间", userId: "owner", input: { spaces: [shop] } });
  const other = createRun(app, { kind: "wiki-migrate", title: "成员", userId });
  const before = migrateState(app);
  for (const job of [limited, other]) await expect(handle(job)).rejects.toMatchObject({ status: 403 });
  expect(migrateState(app)).toEqual(before);
  const first = queueMigration(app)!;
  expect(runUser(app, first.id)).toBe("owner");
  expect(queueMigration(app)).toBeNull();
  expect(all(app.db, "select id from runs where kind='wiki-migrate'")).toHaveLength(3);
});

function archiveFixture() {
  const state = setup();
  const { app } = state;
  const meta = { via: "lark-cli", documentId: "doc_refund", capturedBy: userId, wikiParentNodeToken: "dir_refund" };
  const s = upsertSource(app, { archive: true, spaceId: personal, kind: "doc", uri: "https://tenant.larkoffice.com/docx/refund",
    title: "退款流程", text: "先核对订单。", meta });
  expect(sourceRoute(app, s.id)?.pending).toBe(1);
  const queued = () => getRun(app, one<{ id: string }>(app.db, "select id from runs where kind='archive' and user_id=?", userId)!.id);
  return { ...state, queued, id: s.id, meta };
}

it("核查工作文件跳过停用账号，成员只核查自己的材料，文件移走后不再交给模型", async () => {
  const { app, handle, model } = setup();
  const file = (spaceId: string) => upsertSource(app, { spaceId, kind: "work", uri: `work/${spaceId}.md`, title: "退款核对", text: "先核对申请记录。" });
  createUser(app, { id: "paused", name: "小王" });
  file(personalSpaceId("paused"));
  updateUser(app, "paused", { disabled: true });
  const s = file(personal);
  queueLeads(app);
  const jobs = await scheduleScout(app, Date.now(), { only: "file-scout" });
  expect(jobs).toHaveLength(1);
  const [job] = jobs;
  expect(runUser(app, job.id)).toBe(userId);
  await handle(job);
  expect(model.mock.calls[0][1]).toMatchObject({ userId, spaceId: personal, role: "file-scout", readScope: [personal] });
  run(app.db, "update sources set space_id=? where id=?", shop, s.id);
  await expect(handle(job)).rejects.toMatchObject({ status: 403 });
  expect(model).toHaveBeenCalledTimes(1);
});

it("没记空间的旧查数记录回到回答受益人的个人空间，原运行缺失时不猜账号", async () => {
  const { app, model, handle } = setup();
  const ask = createRun(app, { kind: "ask", title: "退款笔数", userId: "owner" });
  run(app.db, "update runs set beneficiary_id=? where id=?", userId, ask.id);
  const at = "2026-01-15T00:00:00.000Z";
  for (const id of [ask.id, "gone"]) {
    run(app.db, "insert into data_queries(id, run_id, question, at, updated_at) values(?,?,?,?,?)", id, id, "上周退款笔数", at, at);
  }
  startBacklog(app, ["lookups"]);
  queueLeads(app);
  expect(all(app.db, "select ref_id, space_id from distill_leads where kind='query'")).toEqual([{ ref_id: ask.id, space_id: personal }]);
  const [job] = await scheduleScout(app, Date.now(), { only: "distill-scout" });
  expect(runUser(app, job.id)).toBe(userId);
  await handle(job);
  expect(model.mock.calls[0][1]).toMatchObject({ userId, readScope: [personal] });
  run(app.db, "update data_queries set space_id=? where id=?", shop, ask.id);
  await expect(handle(job)).rejects.toMatchObject({ status: 403 });
  expect(model).toHaveBeenCalledTimes(1);
});

async function planFixture() {
  const state = setup();
  const { app } = state;
  const ask = createRun(app, { kind: "ask", title: "退款到账", userId, spaceId: personal });
  const nomination = nominate(app, { kind: "case", origin: "run", runId: ask.id, space: personal, userId, conclusion: "退款失败先核对申请记录" });
  expect(nomination.status).toBe("pending");
  const job = (await scheduleDistill(app, Date.now() + 3 * 86400_000)).find(j => j.kind === "distill")!;
  expect(runUser(app, job.id)).toBe(userId);
  const brief = { slug: "cases/refund", title: "退款核对", kind: "case", question: "怎么核对退款", outline: "先核对申请记录", entry_points: [] };
  run(app.db, "update runs set output=? where id=?", JSON.stringify({ plan: [brief] }), job.id);
  const children = () => all<{ id: string }>(app.db, "select id from runs where parent_id=? and kind='wiki-write'", job.id);
  return { ...state, job, children };
}

it("成员个人空间的提名沿用同一位规划者和写作账号，子运行保留证据范围", async () => {
  const { app, handle, model, job, children } = await planFixture();
  await handle(job);
  expect(model.mock.calls[0][1]).toMatchObject({ userId, spaceId: personal, role: "wiki-planner", readScope: [personal] });
  expect(children()).toHaveLength(1);
  const child = getRun(app, children()[0].id);
  expect(runUser(app, child.id)).toBe(userId);
  expect(child.input).toMatchObject({ readSpaces: [personal], spaces: [personal], distillEvidence: true });
  run(app.db, "update runs set user_id='owner' where id=?", child.id);
  await expect(handle(child)).rejects.toMatchObject({ status: 403 });
  expect(model).toHaveBeenCalledTimes(1);
});

it("规划期间停用账号，不继续把材料交给写作任务", async () => {
  const { app, handle, model, job, children } = await planFixture();
  model.mockImplementationOnce(async () => {
    updateUser(app, userId, { status: "pending" });
    return { text: "", profileId: "fake" } as Awaited<ReturnType<typeof runner.runRole>>;
  });
  await expect(handle(job)).rejects.toMatchObject({ status: 403 });
  expect(children()).toHaveLength(0);
});

it("成员和单空间任务都不能借全库回扫提名或推进进度", async () => {
  const { app, handle, model } = setup();
  for (const input of [{ nominate: ["old"] }, { picks: [{ runId: "old" }] }]) {
    const member = createRun(app, { kind: "outcome-review", userId, title: "成员", spaceId: personal, input });
    const limited = createRun(app, { kind: "outcome-review", userId: "owner", title: "单空间", input: { ...input, spaces: [shop] } });
    for (const job of [member, limited]) await expect(handle(job)).rejects.toMatchObject({ status: 403 });
  }
  expect(model).not.toHaveBeenCalled();
});

it("归档按个人空间主人排队，旧的本人任务不参与合批，模型看不到其他个人空间的旁证", async () => {
  const { app, model, handle, id, meta, queued } = archiveFixture();
  const old = createRun(app, { kind: "archive", title: "旧批次", spaceId: personal, userId: "owner", input: { sourceIds: [id] } });
  createUser(app, { id: "other", name: "小王" });
  const hidden = personalSpaceId("other");
  for (const spaceId of [shop, hidden]) upsertSource(app, {
    spaceId, kind: "doc", uri: `doc:${spaceId}`, title: "同目录材料", text: "目录", meta: { wikiParentNodeToken: meta.wikiParentNodeToken },
  });
  adoptPending(app, 0);
  const job = queued();
  expect(job.input.sourceIds).toEqual([id]);
  await expect(handle(old)).rejects.toMatchObject({ status: 403 });
  expect(sourceRoute(app, id)?.pending).toBe(1);
  await handle(job);
  const call = model.mock.calls[0][1];
  expect(call.role).toBe("archivist");
  expect(call.readScope).toContain(personal);
  expect(call.readScope).toContain(shop);
  expect(call.task).toContain('"siblings"');
  expect(call.task).not.toContain(hidden);
});

it("材料在排队期间挪走或账号停用，不拿走别处的判断和整理进度", async () => {
  const { app, handle, model, id, queued } = archiveFixture();
  adoptPending(app, 0);
  const job = queued();
  run(app.db, "update sources set space_id=? where id=?", shop, id);
  await handle(job);
  expect(sourceRoute(app, id)?.pending).toBe(1);
  updateUser(app, userId, { status: "pending" });
  await expect(handle(job)).rejects.toMatchObject({ status: 403 });
  expect(model).not.toHaveBeenCalled();
});
