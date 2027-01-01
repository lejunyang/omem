import "../../../../src/main.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp } from "../../../helpers.ts";
import { run, one } from "../../../../src/core/db.ts";
import { createSpace, relateSpaces, setSpaceParent } from "../../../../src/core/spaces.ts";
import { createUser, addMember, removeMember } from "../../../../src/core/users.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { getRun, listRuns, runUser } from "../../../../src/kernel/agent/run/runs.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { generateWiki } from "../../../../src/context/wiki/generate.ts";
import { planWiki } from "../../../../src/context/wiki/jobs/pages.ts";
import { writePage, pageBase } from "../../../../src/context/wiki/store.ts";
import { saveSection } from "../../../../src/context/wiki/outline/sections.ts";
import { planningBranches } from "../../../../src/context/wiki/planning/branches.ts";
import { planningReview, writeSelection } from "../../../../src/context/wiki/planning/preview.ts";

const spaceId = "shop", userId = "author", other = "other";
let app: Awaited<ReturnType<typeof testApp>>, ref: string, under: string, otherRef: string;
const question = "退款到账需要多久？";
const page = (slug: string) => ({ slug, kind: "guide", title: slug === "time" ? "到账时限" : "原路退还", who: "申请退款的顾客", question,
  asks: [question], outline: "先分渠道，再看例外", entry_points: [`src:${slug === "return" ? otherRef : ref}#L1-L1`], domain: "退款" });
const domain = () => ({ name: "退款", aliases: ["退回"], branches: [under], scope: "从退款申请到完成", status: "sampled", next: "再核对非工作日" });
const entry = (runId: string | null): ToolContext => ({ app, spaceId, userId, runId, spaces: [spaceId, "pay"], writable: [spaceId], actor: "agent", tools: null, role: "wiki-planner" });
const job = async (id: string) => {
  await run(app.db, "update runs set status='running' where id=?", id);
  const r = await getRun(app, id);
  await planWiki({ app, run: r, signal: new AbortController().signal, event: () => {}, output: () => {} } as never);
  await run(app.db, "update runs set status='done' where id=?", id);
  return (await planningReview(app, userId, spaceId, id)).plan!;
};
const plan = async () => job((await generateWiki(app, { spaceId, userId, autoWrite: false, branches: [under] })).id);
beforeEach(async () => {
  app = await testApp();
  await createSpace(app, { id: spaceId, name: "商城" });
  await createSpace(app, { id: "pay", name: "收银", description: "付款与退款" });
  await setSpaceParent(app, "pay", spaceId);
  for (const id of [userId, other]) {
    await createUser(app, { id, name: "示例用户" + id });
    for (const s of [spaceId, "pay"]) await addMember(app, s, id, "editor");
  }
  await writePage(app, spaceId, "time", { meta: { title: "到账时限" }, body: "先看原始付款渠道。" }, { actor: "user", commit: false });
  ref = (await upsertSource(app, { spaceId, uri: "manual.md", kind: "doc", title: "退款规则", text: "两天内到账。" })).id;
  otherRef = ref;
  under = (await planningBranches(app, userId, spaceId, spaceId)).branches[0].under;
  vi.spyOn(runner, "runRole").mockImplementation(async (_, input) => {
    expect(input.task).toContain(under);
    expect(input.task).toContain("收银");
    expect(input.denyTools).toEqual(expect.arrayContaining(["write_page", "move_page", "revise_source_finding"]));
    expect(input.investigationTools).toContain("submit_plan");
    expect(input.investigationTools).not.toContain("write_file");
    const ctx = entry(input.runId!);
    const result = await callTool(ctx, "submit_plan", { domains: [domain()], pages: [page("time"), page("return")] });
    expect(result, result.text).not.toMatchObject({ isError: true });
    return { text: "两页", profileId: "local" } as never;
  });
});
afterEach(() => { vi.restoreAllMocks(); app.db.close(); });

it("只展示本人的预览，分次选择原计划的页面，重复或伪造提交不会创建写作", async () => {
  const p = await plan();
  expect(p.pages.map(row => [row.existing, row.scheduled])).toEqual([[true, false], [false, false]]);
  expect(p.domains[0]).toMatchObject({ name: "退款", branches: [under], branchTitles: ["文档"] });
  expect((await planningReview(app, userId, spaceId)).plan?.id).toBe(p.id);
  expect((await planningReview(app, other, spaceId)).plan).toBeNull();
  await expect(planningReview(app, other, spaceId, p.id)).rejects.toThrow("找不到");
  await expect(planningReview(app, userId, "pay", p.id)).rejects.toThrow("找不到");
  expect(await listRuns(app, { parentId: p.id })).toHaveLength(0);
  const submit = (slugs: string[], revision = p.revision) => writeSelection(app, userId, spaceId, { runId: p.id, revision, slugs });
  await expect(submit(["time", "time"])).rejects.toThrow("重复");
  await expect(submit(["time", "other"])).rejects.toThrow("请选择这次规划");
  const first = await Promise.allSettled([submit(["return"]), submit(["return"])]);
  expect(first.filter(x => x.status === "fulfilled")).toHaveLength(1);
  await expect(submit(["time"])).rejects.toThrow("刷新");
  const latest = (await planningReview(app, userId, spaceId, p.id)).plan!;
  expect(latest.pages[1].scheduled).toBe(true);
  await expect(submit(["return"], latest.revision)).rejects.toThrow("刷新");
  await submit(["time"], latest.revision);
  const child = await listRuns(app, { parentId: p.id });
  expect(child).toHaveLength(2);
  expect(new Set(child.map(x => x.input.generation)).size).toBe(2);
  for (const row of child) {
    expect(row.kind).toBe("wiki-write");
    expect(await runUser(app, row.id)).toBe(userId);
    expect(row.input.readSpaces).toEqual([spaceId, "pay"]);
  }
  expect((await planningReview(app, userId, spaceId, p.id)).plan?.canWrite).toBe(false);
});

it("共享库的旧关联不会把个人空间加入默认的调查和核对范围", async () => {
  await relateSpaces(app, spaceId, "personal", { origin: "owner" });
  const item = await generateWiki(app, { spaceId, userId: "owner", autoWrite: false });
  expect(item.input.readSpaces).toEqual([spaceId, "pay"]);
});

it("按入口查看原件行号，个别原件撤回后只隐藏对应选题，选其他页仍可写", async () => {
  otherRef = (await upsertSource(app, { spaceId, uri: "exception.md", kind: "doc", title: "到账例外", text: "节假日顺延。" })).id;
  const p = await plan();
  expect(p.pages[1].references).toMatchObject([{ id: otherRef, from: 1, to: 1 }]);
  await run(app.db, "update sources set deleted_at=? where id=?", new Date().toISOString(), otherRef);
  const current = (await planningReview(app, userId, spaceId, p.id)).plan!;
  expect(current.hidden).toBe(1);
  expect(current.pages.map(row => row.slug)).toEqual(["time"]);
  expect(JSON.stringify(current)).not.toContain("到账例外");
  const write = (slugs: string[]) => writeSelection(app, userId, spaceId, { runId: current.id, revision: current.revision, slugs });
  await expect(write(["time", "return"])).rejects.toThrow("不可读");
  expect(await listRuns(app, { parentId: p.id })).toHaveLength(0);
  expect(await write(["time"])).toMatchObject({ writes: 1 });
});

it("栏目、原页和可读范围变化后再决定，拒绝用旧授权和旧正文继续", async () => {
  const p = await plan(), input = { runId: p.id, revision: p.revision, slugs: ["time"] };
  const write = () => writeSelection(app, userId, spaceId, input);
  await expect(writeSelection(app, userId, spaceId, input, [spaceId])).rejects.toThrow("范围已变化");
  await writePage(app, spaceId, "time", { meta: { title: "到账时限" }, body: "已补充新渠道。" }, { actor: "user", commit: false, base: pageBase(app, spaceId, "time") });
  await expect(write()).rejects.toThrow("页面已变化");
  await saveSection(app, spaceId, "finance", { name: "资金", answers: question, folder: "资金", when: "退款异常", body: "## 如何判断" }, userId);
  await expect(write()).rejects.toThrow("目录提纲");
  await removeMember(app, "pay", userId);
  await expect(write()).rejects.toThrow("范围已变化");
  expect(await listRuns(app, { parentId: p.id })).toHaveLength(0);
});

it("业务归属不能指向不可读空间，已归给子空间的主文不能再排进父空间", async () => {
  await expect(generateWiki(app, { spaceId, userId, branches: ["aaaaaaaaaaaa"] })).rejects.toThrow("分支");
  await expect(generateWiki(app, { spaceId, userId, pages: ["time"], focus: "只看", autoWrite: false })).rejects.toThrow("直接写作");
  const run = await generateWiki(app, { spaceId, userId, autoWrite: false });
  const submit = (over: Record<string, unknown>, pages: unknown[] = [page("return")]) =>
    callTool(entry(run.id), "submit_plan", { domains: [{ ...domain(), ...over }], pages });
  expect((await submit({ owner: "secret" })).text).toContain("归属");
  expect((await submit({ owner: "pay" })).text).toContain("归其他空间");
  expect((await submit({ owner: "pay" }, [{ ...page("return"), domain: undefined }])).text).toContain("domain");
  expect((await submit({ branches: ["abcdef123456"] })).text).toContain("分支");
  expect((await submit({ status: "excluded" })).text).toContain("待调查");
  expect((await submit({ owner: "pay" }, [])).isError).not.toBe(true);
  expect((await one<{ n: number }>(app.db, "select count(*) n from runs where kind='wiki-write'"))?.n).toBe(0);
});

it("助手可以重看计划和选页，写入限于原来的页面和范围", async () => {
  const p = await plan();
  const tool: ToolContext = { ...entry(null), role: "assistant", tools: new Set(["generate_wiki"]) };
  expect((await callTool({ ...tool, sourceSpaces: [spaceId] }, "generate_wiki", { plan_id: p.id })).isError).toBe(true);
  const review = await callTool(tool, "generate_wiki", { plan_id: p.id });
  expect(review, review.text).not.toMatchObject({ isError: true });
  expect(JSON.parse(review.text).revision).toBe(p.revision);
  const selected = { plan_id: p.id, revision: p.revision, selected: ["time"] };
  expect((await callTool(tool, "generate_wiki", { ...selected, auto_write: false })).isError).toBe(true);
  expect((await callTool(tool, "generate_wiki", selected)).text).toContain("已排入写作 1 页");
  expect((await listRuns(app, { parentId: p.id }))[0].input.spaces).toEqual([spaceId, "pay"]);
});
