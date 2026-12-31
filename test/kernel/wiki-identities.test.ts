import { afterEach, expect, it, vi } from "vitest";
import "../../src/kernel/agent/jobs.ts";
import * as runner from "../../src/kernel/agent/run/runner.ts";
import { __testHandlers, createRun, getRun, listRuns, runUser, setRunOutput, type Run } from "../../src/kernel/agent/run/runs.ts";
import { setVisibility } from "../../src/kernel/identity/visibility.ts";
import { run } from "../../src/core/db.ts";
import { createSpace, relateSpaces } from "../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId, removeMember, updateUser } from "../../src/core/users.ts";
import { upsertSource } from "../../src/context/sources/store.ts";
import { generateWiki } from "../../src/context/wiki/generate.ts";
import { addQuestions } from "../../src/context/wiki/questions.ts";
import { LOOSE_PAGES, pageExists, writePage } from "../../src/context/wiki/store.ts";
import { runWikiUpkeep, SETTLE_MS } from "../../src/context/wiki/upkeep.ts";
import { resolveNightly, saveDraft, settleWikiRun } from "../../src/context/wiki/verify.ts";
import { testApp } from "../helpers.ts";

const userId = "editor", spaceId = "shop", own = personalSpaceId(userId);
const brief = { slug: "refund", title: "退款", kind: "guide", question: "怎么办理退款", outline: "流程", entry_points: [] };
const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) app.db.close();
});

async function setup() {
  const app = await testApp();
  apps.push(app);
  await createUser(app, { id: userId, name: "编辑成员" });
  await createSpace(app, { id: spaceId, name: "示例商城" });
  await addMember(app, spaceId, userId, "editor");
  const handle = (job: Run) => __testHandlers.get(job.kind)!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
  const doc = async (id: string, uri: string, text: string) => (await upsertSource(app, { spaceId: id, kind: "doc", uri, title: uri, text })).id;
  const page = (id: string, slug: string, body: string) => writePage(app, id, slug,
    { meta: { title: brief.title, kind: "guide", summary: "办理流程" }, body }, { commit: false });
  return { app, handle, doc, page };
}

const answer = { profileId: "stub", text: "已核对", ai: { profile: "stub" } } as Awaited<ReturnType<typeof runner.runRole>>;

it("个人 Wiki 的定时整理、巡检和夜间查证归空间主人，停用后不再排队", async () => {
  const { app, handle, doc, page } = await setup();
  const source = await doc(own, "refund.md", "初版");
  await page(own, "guide/flow", `[依据](src:${source}#L1-L1)`);
  await run(app.db, "insert into page_reads(space_id, slug, day, n) values(?, 'guide/flow', ?, 1)", own, new Date().toISOString().slice(0, 10));
  await doc(own, "refund.md", "新版");
  for (let i = 0; i <= LOOSE_PAGES; i++) await page(own, `page-${i}`, "办理流程");
  await addQuestions(app, own, "guide/flow", [{ question: "何时到账？" }], { source: "writer" });
  const upkeep = () => runWikiUpkeep(app, Date.now() + 2 * SETTLE_MS);
  await updateUser(app, userId, { disabled: true });
  expect(await upkeep()).toEqual([]);
  expect((await resolveNightly(app)).runs).toEqual([]);
  await updateUser(app, userId, { disabled: false });
  const made = await upkeep();
  expect(made.map(x => x.kind).sort()).toEqual(["wiki-lint", "wiki-organize"]);
  const old = await createRun(app, { userId: "owner", kind: "wiki-organize", title: "旧任务", spaceId: own, input: { auto: true } });
  await run(app.db, "update runs set user_id=null, beneficiary_id=null, identity_id=null, scope=null where id=?", old.id);
  await expect(handle(old)).rejects.toMatchObject({ status: 403 });
  const resolved = (await resolveNightly(app)).runs;
  expect(resolved).toHaveLength(1);
  await updateUser(app, userId, { disabled: true });
  const role = vi.spyOn(runner, "runRole");
  for (const id of [...made.map(x => x.runId), ...resolved]) {
    expect(await runUser(app, id)).toBe(userId);
    await expect(handle(await getRun(app, id))).rejects.toMatchObject({ status: 403 });
  }
  expect(role).not.toHaveBeenCalled();
});

it("旧子运行沿父运行找成员，写作和核对仅收到可读材料，失败后重写仍归成员", async () => {
  const { app, handle, doc, page } = await setup();
  await createSpace(app, { id: "other", name: "项目 B" });
  await addMember(app, "other", userId, "reader");
  await relateSpaces(app, spaceId, "other", { origin: "owner", note: "相关流程" });
  await page("other", "another/flow", "另一个项目的说明");
  const visible = await doc(spaceId, "guide.md", "可以提供的依据");
  const hidden = await doc(spaceId, "special.md", "未授权材料的原文");
  const outside = await doc("other", "external.md", "已撤销空间的原文");
  await setVisibility(app, hidden, "restricted");
  const body = [visible, hidden, outside].map(id => `[依据](src:${id}#L1-L1)`).join("\n");
  const plan = await createRun(app, { kind: "wiki-plan", title: "规划", spaceId, userId });
  const job = await createRun(app, { userId: await runUser(app, plan.id), kind: "wiki-write", title: "写作", spaceId, parentId: plan.id, input: { brief, readSpaces: [spaceId, "other"] } });
  await createSpace(app, { id: "later", name: "项目 C" });
  await relateSpaces(app, spaceId, "later", { origin: "owner" });
  await addMember(app, "later", userId, "reader");
  await page("later", "later/flow", "排队时还不能读的说明");
  await run(app.db, "update runs set user_id=null,beneficiary_id=null,identity_id=null where id=?", job.id);
  await removeMember(app, "other", userId);
  const role = vi.spyOn(runner, "runRole").mockImplementation(async (_, request) => {
    if (request.role === "wiki-writer") await saveDraft(app, job.id, { ...brief, body, summary: "办理流程" });
    else await setRunOutput(app, job.id, { pageCheck: { findings: [] } });
    return answer;
  });
  // 核对者没看到受限原文也没报问题，发布仍须拦下草稿中已不可读的引用。
  await expect(handle(job)).rejects.toMatchObject({ status: 409 });
  expect(pageExists(app, spaceId, brief.slug)).toBe(false);
  expect(role.mock.calls.map(([, r]) => r.role)).toEqual(["wiki-writer", "wiki-checker"]);
  for (const [, request] of role.mock.calls) {
    expect(request).toMatchObject({ userId, readScope: [spaceId], alsoRead: [spaceId] });
    expect(request.task).not.toMatch(/未授权材料的原文|已撤销空间的原文|another\/flow|later\/flow/);
  }
  expect(role.mock.calls[1][1].task).toContain("可以提供的依据");
  await run(app.db, "update runs set status='failed' where id=?", job.id);
  await settleWikiRun(app, await getRun(app, job.id));
  const retry = (await listRuns(app, { kind: "wiki-write" })).find(r => r.input.attempt === 2)!;
  expect(await runUser(app, retry.id)).toBe(userId);
});

it("核对时撤权会挡住最终发布，也不能再开始写作、重写或查证", async () => {
  const { app, handle } = await setup();
  const job = await createRun(app, { kind: "wiki-write", spaceId, userId, title: "写作", input: { brief } });
  const role = vi.spyOn(runner, "runRole").mockImplementation(async (_, request) => {
    if (request.role === "wiki-writer") await saveDraft(app, job.id, { ...brief, body: "草稿正文", summary: "办理流程" });
    else {
      await removeMember(app, spaceId, userId);
      await setRunOutput(app, job.id, { pageCheck: { findings: [] } });
    }
    return answer;
  });
  await expect(handle(job)).rejects.toMatchObject({ status: 403 });
  expect(pageExists(app, spaceId, brief.slug)).toBe(false);
  await expect(handle(job)).rejects.toMatchObject({ status: 403 });
  expect(role).toHaveBeenCalledTimes(2);
  await run(app.db, "update runs set status='failed' where id=?", job.id);
  await settleWikiRun(app, await getRun(app, job.id));
  expect(await listRuns(app, { kind: "wiki-write" })).toHaveLength(1);
});

it("成员不能指定受限材料来规划，巡检也不向模型摘出这些材料的标题或内容", async () => {
  const { app, handle, doc, page } = await setup();
  const id = await doc(spaceId, "private.md", "私有旧稿");
  const shared = await doc(spaceId, "shared.md", "共享旧稿");
  await page(spaceId, "guide/refund", `[说明](src:${id}#L1-L1)\n[依据](src:${shared}#L1-L1)`);
  await doc(spaceId, "private.md", "私有新稿");
  await doc(spaceId, "shared.md", "共享新稿");
  await setVisibility(app, id, "restricted");
  await expect(() => generateWiki(app, { spaceId, userId, sourceIds: [id] })).rejects.toThrow(/材料/);
  const role = vi.spyOn(runner, "runRole").mockResolvedValue(answer);
  await handle(await createRun(app, { kind: "wiki-lint", spaceId, title: "巡检", userId }));
  const task = role.mock.calls[0][1].task;
  expect(task).toContain("shared.md");
  expect(task).not.toMatch(/private\.md|私有旧稿|私有新稿/);
});

it("规划目录不列受限文件，选入以后才撤权的材料也会在启动前重新检查", async () => {
  const { app, handle, doc, page } = await setup();
  await page(spaceId, "guide/existing", "办理流程"); // 还没有页面的空间先交目录提纲，不走这条规划
  const hidden = await doc(spaceId, "special.md", "内部调整");
  await doc(spaceId, "shared.md", "一般流程");
  const picked = await generateWiki(app, { spaceId, userId, sourceIds: [hidden] });
  await setVisibility(app, hidden, "restricted");
  const role = vi.spyOn(runner, "runRole").mockImplementation(async (_, request) => {
    await setRunOutput(app, request.runId!, { plan: [] });
    return answer;
  });
  await expect(handle(picked)).rejects.toMatchObject({ status: 403 });
  expect(role).not.toHaveBeenCalled();
  await handle(await generateWiki(app, { spaceId, userId }));
  expect(role.mock.calls[0][1].task).toContain("shared.md");
  expect(role.mock.calls[0][1].task).not.toContain("special.md");
});
