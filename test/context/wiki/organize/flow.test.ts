import "../../../../src/main.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSpace, updateSpace } from "../../../../src/core/spaces.ts";
import { all, run, tx } from "../../../../src/core/db.ts";
import { callTool, issueToolToken, revokeToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { createRun, getRun, setRunOutput, type Run } from "../../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { organizeWiki } from "../../../../src/context/wiki/jobs/pages.ts";
import { getQuestion, addQuestions } from "../../../../src/context/wiki/questions.ts";
import { inspectOrganization, organizationQuery, organizationReview } from "../../../../src/context/wiki/organize/inspect.ts";
import { batchKey, nextBatch, organizationDue, type Batch } from "../../../../src/context/wiki/organize/batches.ts";
import { planSchema, resolvePlan } from "../../../../src/context/wiki/organize/plan.ts";
import { applyOrganization } from "../../../../src/context/wiki/organize/apply.ts";
import { saveSection } from "../../../../src/context/wiki/outline/sections.ts";
import { readPage, writePage, resolveSlug, pageExists } from "../../../../src/context/wiki/store.ts";
import { runWikiUpkeep } from "../../../../src/context/wiki/upkeep.ts";
import { testApp } from "../../../helpers.ts";

const space = "travel", userId = "owner";
let app: Awaited<ReturnType<typeof testApp>>;
beforeEach(async () => {
  app = await testApp();
  await createSpace(app, { id: space, name: "差旅" });
  app.config.wiki.autoWrite = true;
  await saveSection(app, space, "rules", { name: "业务规则", folder: "rules", kind: "guide", when: "查规则", answers: "怎样申请", body: "## 规则" }, userId);
  await saveSection(app, space, "train", { name: "铁路", folder: "rules/rail", kind: "guide", when: "订车票", answers: "怎样订车票", body: "## 规则" }, userId);
  await saveSection(app, space, "cases", { name: "排查", folder: "cases", kind: "case", when: "报错", answers: "失败怎么办", body: "## 现象" }, userId);
});
afterEach(() => { vi.restoreAllMocks(); app.db.close(); });

const put = async (slug: string, title: string, section?: string, kind = "guide", body = title) =>
  writePage(app, space, slug, { meta: { title, summary: title, section, kind }, body }, { commit: false, base: pageExists(app, space, slug) ? (await readPage(app, space, slug)).revision : undefined });
const start = (input: Record<string, unknown> = {}) => createRun(app, { userId, spaceId: space, kind: "wiki-organize", taken: true, title: "整理目录", input });
async function execute(r: Run) {
  return organizeWiki({ app, run: r, signal: new AbortController().signal, event() {}, output: p => setRunOutput(app, r.id, p) });
}
const scan = () => inspectOrganization(app, space);

it("旧栏目标签不改路径，预览检查最具体的子栏目、无标签和同名，不展示私有或标为待删的页面", async () => {
  await put("rules/rail/buy", "购买车票", "rules");
  await put("manual/buy", "购买车票");
  await put("cases/slow", "出票慢", "rules", "case");
  await put("people/person", "个人卡片", undefined, "person");
  await put("index", "首页", undefined, "index");
  await put("private", "个人笔记");
  await put("hidden", "已隐藏的草稿");
  await run(app.db, "insert into erasure_items(erasure_id,kind,ref,class,space_id,state,updated_at) values(?,?,?,?,?,?,?)",
    "erase", "page", space + "/hidden", "shared", space, "hidden", new Date().toISOString());
  await run(app.db, "update pages set visibility='private' where id=?", space + "/private");
  const result = await organizationReview(app, space, userId, organizationQuery.parse({ filter: "all" }));
  expect(result).toMatchObject({ total: 3, misplaced: 2, unfiled: 1, duplicate: 2, matches: 3 });
  const filtered = await organizationReview(app, space, userId, organizationQuery.parse({ filter: "misplaced", q: "rail" }));
  expect(filtered.rows).toEqual([{ slug: "rules/rail/buy", title: "购买车票", section: "业务规则", folder: "rules", flags: ["misplaced", "duplicate"] }]);
  await expect(organizationReview(app, space, "stranger", organizationQuery.parse({}))).rejects.toMatchObject({ status: 403 });
});

it("已在栏目下的六个平铺页会触发；工具提交一批，未决问题跟随，目录导读另轮归位", async () => {
  for (let i = 1; i <= 6; i++) await put("rules/p" + i, "流程 " + i, "rules");
  await put("manual/guide", "乘车指南", undefined, "index", "[流程](../rules/p1.md)");
  const before = await scan();
  expect(before.totals).toMatchObject({ flat: 6, misplaced: 0 });
  const [job] = await runWikiUpkeep(app, Date.now(), space);
  expect(job.kind).toBe("wiki-organize");
  const [qid] = await addQuestions(app, space, "rules/p1", [{ question: "能改签吗", why: "缺最终规定" }], { source: "writer" });
  const role = vi.spyOn(runner, "runRole").mockImplementation(async (app, input) => {
    const r = await getRun(app, input.runId!), batch = r.output.directoryBatch as Batch;
    const token = issueToolToken({ userId, runId: input.runId, actor: "agent", role: input.role, spaceId: space, spaces: [space], tools: null });
    expect(input.denyTools).toContain("move_page");
    expect(input.addTools).toContain("submit_organization");
    try {
      const ctx = (await toolContextForToken(app, token))!;
      const guide = batch.pages.length === 1;
      if (!guide) expect(input.task).toContain("乘车指南");
      const got = await callTool(ctx, "submit_organization", { batch: batchKey(batch), groups: [
        { section: "train", folder: "出发前", pages: guide ? [1] : [1, 2, 3], reason: "出发" },
        ...guide ? [] : [{ section: "rules", folder: "报账", pages: [4, 5, 6], reason: "凭证" }],
      ] });
      expect(got.isError, got.text).not.toBe(true);
      if (!guide) expect(pageExists(app, space, "rules/p1")).toBe(true);
    } finally { await revokeToolToken(token); }
    return { text: "已分组", profileId: "fake" } as never;
  });
  const first = await execute(await getRun(app, job.runId));
  expect(first).toMatchObject({ examined: 6, moved: 6, remaining: 1 });
  const next = await getRun(app, (first as { next: string }).next);
  expect(next.input.round).toBe(2);
  expect((await execute(next))).toMatchObject({ examined: 1, moved: 1, remaining: 0 });
  expect(role).toHaveBeenCalledTimes(2);
  expect(await resolveSlug(app, space, "rules/p1")).toBe("rules/rail/出发前/p1");
  const moved = await readPage(app, space, "rules/rail/出发前/p1");
  expect(moved.meta.section).toBe("train");
  expect((await getQuestion(app, qid))?.page).toBe(moved.slug);
  expect((await readPage(app, space, "rules/rail/出发前/index")).meta.kind).toBe("index");
  expect(await organizationDue(app, await scan())).toBe(0);
  await put("rules/报账/p4", "新规则", "rules");
  expect(await organizationDue(app, await scan())).toBe(1);
  await saveSection(app, space, "rules", { folder: "new-rules" }, userId);
  expect(await organizationDue(app, await scan())).toBe(7);
});

it("发任务前识别旧地址冲突，标出不能整合的页，不显示冲突地址", async () => {
  for (const slug of ["old/a", "old/b"]) await writePage(app, space, slug, {
    meta: { title: "申请说明", section: "rules", aliases: ["legacy-ticket"] }, body: "先看适用条件。",
  }, { commit: false });
  const first = await readPage(app, space, "legacy-ticket");
  const role = vi.spyOn(runner, "runRole").mockImplementation(async (app, input) => {
    expect(input.task).not.toContain("legacy-ticket");
    expect(input.task.match(/旧地址冲突，只归位/g)).toHaveLength(1);
    const job = await getRun(app, input.runId!), batch = job.output.directoryBatch as Batch;
    await setRunOutput(app, job.id, { directoryPlan: { batch: batchKey(batch),
      groups: [{ pages: [1, 2], section: "rules", reason: "两篇都需要保留" }] } });
    return { text: "先归位", profileId: "fake" } as never;
  });
  expect(await execute(await start())).toMatchObject({ moved: 2, remaining: 0 });
  expect(role).toHaveBeenCalledTimes(1);
  expect((await readPage(app, space, "legacy-ticket")).slug).toBe("rules/" + first.slug.split("/").at(-1));
});

it("多批后只复查仍在栏目外的旧入口，可与主导读共存，不循环重试", async () => {
  await put("old/entry", "原来的入口", "rules");
  await put("old/fixed", "原地保留", "rules");
  await put("old/map", "流程导读", undefined, "index");
  await put("rules/index", "总览", undefined, "index");
  const job = await start();
  const role = vi.spyOn(runner, "runRole").mockImplementation(async (app, input) => {
    const r = await getRun(app, input.runId!), batch = r.output.directoryBatch as Batch;
    const pages = batch.pages.map(p => p.slug);
    if (r.input.wrapUp) {
      expect(new Set(pages)).toEqual(new Set(["old/entry", "old/fixed", "old/map"]));
      expect(input.addTools).not.toContain("propose_page_merge");
      await setRunOutput(app, r.id, { directoryPlan: { batch: batchKey(batch),
        groups: [{ pages: [pages.indexOf("old/entry") + 1], section: "rules", reason: "归到规则" },
          { pages: [pages.indexOf("old/map") + 1], section: "rules", name: "map", reason: "总览外的独立导读" }],
        keep: [{ pages: [pages.indexOf("old/fixed") + 1], reason: "保留入口" }] } });
    } else await setRunOutput(app, r.id, { directoryPlan: { batch: batchKey(batch),
      keep: [{ pages: pages.map((_, i) => i + 1), reason: "先看其余目录" }] } });
    return { text: "已核对", profileId: "fake" } as never;
  });
  const next = async (r: Run) => getRun(app, (await execute(r) as { next: string }).next);
  const final = await next(await next(job));
  expect(final.input.wrapUp).toBe(true);
  expect(await execute(final)).toMatchObject({ moved: 2, retained: 1, next: undefined });
  expect(role).toHaveBeenCalledTimes(3);
  expect(await resolveSlug(app, space, "old/map")).toBe("rules/map");
  expect((await readPage(app, space, "rules/index")).meta.title).toBe("总览");
  expect(await organizationDue(app, await scan())).toBe(0);
});

it("单个错位页也要安排检查；空间关闭自动整理后不执行，也不占用模型", async () => {
  await put("old/p", "办理", "rules");
  const [pending] = await runWikiUpkeep(app, Date.now(), space);
  expect(pending.kind).toBe("wiki-organize");
  await updateSpace(app, space, { settings: { autoOrganize: false } });
  const role = vi.spyOn(runner, "runRole");
  await expect(execute(await getRun(app, pending.runId))).rejects.toThrow("自动整理已经关闭");
  expect(role).not.toHaveBeenCalled();
  await run(app.db, "update runs set status='cancelled' where id=?", pending.runId);
  expect(await runWikiUpkeep(app, Date.now() + 9 * 86400000, space)).toEqual([]);
});

it("只收本批编号，禁止冒用子栏目、案例和别名；原地归栏保留旧页类型", async () => {
  await put("rules/rail/p", "车票", undefined, "concept");
  await writePage(app, space, "m/prev", { meta: { title: "旧页", aliases: ["rules/reserved"] }, body: "其他" }, { commit: false });
  const s = await scan(), item = s.pages.find(p => p.slug.endsWith("/p"))!;
  const batch = { id: "r", outline: s.outline, pages: [{ slug: item.slug, hash: item.hash }] };
  const plan = (section: string, folder?: string, name?: string, pages = [1]) =>
    planSchema.parse({ batch: batchKey(batch), groups: [{ section, pages, folder, name, reason: "查车票" }] });
  for (const a of [plan("train", undefined, undefined, [2]), plan("train", undefined, undefined, [1, 1]), plan("cases"),
    plan("rules", "rail"), plan("rules", "../bad"), plan("rules", undefined, "reserved")])
    await expect(resolvePlan(app, s, batch, a, userId)).rejects.toBeDefined();
  const job = await start();
  await setRunOutput(app, job.id, { directoryBatch: batch, directoryPlan: plan("train") });
  expect(await applyOrganization(app, job.id, space, userId)).toMatchObject({ moved: 0, filed: 1 });
  expect((await readPage(app, space, item.slug)).meta).toMatchObject({ kind: "concept", section: "train" });
});

it("按旧路径识别的案例改放业务子目录后，原件和索引仍按案例读取", async () => {
  await saveSection(app, space, "issues", { name: "车票排查", folder: "rules/rail/排查", templateFrom: "cases",
    answers: "扣款后找不到票", when: "查故障" }, userId);
  await put("cases/paid", "已扣款没出票", "cases", "reference", "核对订单和支付流水。");
  const s = await scan(), job = await start();
  const { batch } = await nextBatch(app, s, job.id, true);
  expect(s.pages[0].example).toBe(true);
  const plan = planSchema.parse({ batch: batchKey(batch), groups: [{ pages: [1], section: "issues", reason: "办理车票时遇到的问题" }] });
  await setRunOutput(app, job.id, { directoryBatch: batch, directoryPlan: plan });
  expect(await applyOrganization(app, job.id, space, userId)).toMatchObject({ moved: 1 });
  const target = "rules/rail/排查/paid";
  expect(await resolveSlug(app, space, "cases/paid")).toBe(target);
  expect((await readPage(app, space, target)).meta).toMatchObject({ kind: "case", section: "issues" });
  expect((await scan()).pages).toMatchObject([{ slug: target, kind: "case", example: true, flags: [] }]);
  expect(await all(app.db, "select kind from pages where space_id=? and slug=?", space, target)).toEqual([{ kind: "case" }]);
});

it("交回后页面或提纲发生变化，整批中止，事务失败也不推进检查进度", async () => {
  await put("old/one", "第一条", "rules");
  await put("old/two", "第二条", "rules");
  const job = await start();
  const setup = async () => {
    const { batch } = await nextBatch(app, await scan(), job.id, true);
    await setRunOutput(app, job.id, { directoryBatch: batch, directoryPlan: { batch: batchKey(batch),
      groups: [{ pages: [1, 2], section: "rules", folder: "申请", reason: "归入申请" }] } });
  };
  const apply = () => applyOrganization(app, job.id, space, userId);
  await setup();
  await put("old/two", "人改过第二条", "rules");
  await expect(apply()).rejects.toThrow("本批页面已经改变");
  await setup();
  await saveSection(app, space, "rules", { name: "新栏目名" }, userId);
  await expect(apply()).rejects.toThrow("提纲已变化");
  await setup();
  await expect(tx(app.db, async () => { await apply(); throw new Error("不采纳"); })).rejects.toThrow("不采纳");
  expect(pageExists(app, space, "old/one")).toBe(true);
  expect(await organizationDue(app, await scan())).toBe(2);
  expect((await getRun(app, job.id)).output.directoryApplied).toBeUndefined();
  expect((await all(app.db, "select id from pages where space_id=?", space))).toHaveLength(2);
});
