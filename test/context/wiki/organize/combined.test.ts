import { afterEach, beforeEach, expect, it } from "vitest";
import { one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { proposeCombinedPage, proposePageMerges } from "../../../../src/context/wiki/proposals/merge.ts";
import { addQuestions, getQuestion } from "../../../../src/context/wiki/questions.ts";
import { pageContext, pageVersion, readPage, syncWiki, writePage } from "../../../../src/context/wiki/store.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { listProposals } from "../../../../src/kernel/proposals/repository.ts";
import { decideProposal, listVisibleProposals, readProposalDetail } from "../../../../src/kernel/proposals/service.ts";
import type { Proposal, ProposalAction } from "../../../../src/kernel/proposals/types.ts";
import { testApp } from "../../../helpers.ts";

const space = "project-a", keep = "guide/main", merge = "old/note", userId = "owner";
const lead = { userId: "lead", runId: null };
let app: Awaited<ReturnType<typeof testApp>>;

beforeEach(async () => {
  app = await testApp();
  await createSpace(app, { id: space, name: "项目 A" });
  await createUser(app, { id: lead.userId, name: "小林" });
  await addMember(app, space, lead.userId, "manager");
});
afterEach(() => { app.db.close(); });

const proposals = async () => (await listProposals(app.db, { kind: "wiki.promote", limit: 50 })).entries;
const decide = (p: Proposal, action: ProposalAction) => decideProposal(app, lead, p.ref, { action, version: p.version });
const hash = async (slug: string) => (await one<{ hash: string }>(app.db, "select hash from pages where space_id=? and slug=?", space, slug))!.hash;

async function pair() {
  const job = await createRun(app, { kind: "wiki-organize", title: "整理目录", userId, spaceId: space, input: { spaces: [space] } });
  const source = await upsertSource(app, { spaceId: space, kind: "doc", title: "差旅制度", uri: "travel.md", text: "出差前先申请。\n凭证遗失时需要补交说明。" });
  await writePage(app, space, "old/details", { meta: { title: "补交指引" }, body: "请用纸质表单。" }, { commit: false });
  const title = "差旅报销流程";
  const left = await writePage(app, space, keep, { meta: { title, aliases: ["first"],
    asks: Array.from({ length: 8 }, (_, i) => "第" + i + "类费用如何申请") }, body: `出差前先申请。[流程](src:${source.id}#L1)` });
  const right = await writePage(app, space, merge, { meta: { title, aliases: ["former"], asks: ["丢失凭证怎么办"] },
    body: `凭证遗失时补交说明。[规定](src:${source.id}#L2) [说明](./details.md)` });
  const input = { userId, runId: job.id, spaceId: space, keep, merge, keepHash: await hash(keep), mergeHash: await hash(merge),
    title: "差旅申请与补交", summary: "申请流程和例外", reason: "补齐凭证遗失的处理办法", body: "出差前先申请，凭证遗失时补交说明。[说明](./details.md)" };
  return { left, right, input, source };
}

it("旧地址指向冲突或文件头漏记有效别名时，说明原因，不归档或改派书签", async () => {
  const { input } = await pair();
  await run(app.db, "update page_aliases set slug=? where space_id=? and alias='former'", keep, space);
  await expect(proposeCombinedPage(app, input)).rejects.toThrow("旧地址归属有冲突");
  expect((await readPage(app, space, "former")).slug).toBe(keep);
  await run(app.db, "update page_aliases set slug=? where space_id=? and alias='former'", merge, space);
  await proposeCombinedPage(app, input);
  const proposal = (await proposals())[0];
  await run(app.db, "insert into page_aliases(space_id,alias,slug) values(?,?,?)", space, "prior", merge);
  await expect(decide(proposal, "adopt")).rejects.toMatchObject({ status: 409 });
  expect((await readPage(app, space, "prior")).slug).toBe(merge);
  expect((await readPage(app, space, merge)).slug).toBe(merge);
});

it("详情列出整合稿、遗漏行段和超额问法，采纳前不动原稿，撤销只移回原有问题", async () => {
  const { left, right, input } = await pair();
  const version = (await pageContext(app, space, merge, { history: true })).history[0].hash;
  const [id] = await addQuestions(app, space, merge, [{ question: "说明需要签字吗？" }], { source: "writer" });
  await proposePageMerges(app);
  const [legacy] = await proposals();
  expect(legacy.title).toContain("仅归档");
  const ref = { kind: "wiki.promote", ...await proposeCombinedPage(app, input) };
  expect(await proposeCombinedPage(app, input)).toEqual({ id: ref.id });
  expect(await proposals()).toHaveLength(2);
  await expect(decide(legacy, "adopt")).rejects.toMatchObject({ status: 409 });
  const { proposal, diff } = await readProposalDetail(app, lead, ref);
  expect(diff.map(d => d.after).join("\n")).toContain(input.reason);
  expect(diff.map(d => d.after)).toContain(input.title);
  const body = diff.at(-1)!.after!;
  for (const text of ["丢失凭证怎么办", "../old/details.md", "#L1", "#L2"]) expect(body).toContain(text);
  expect((await readPage(app, space, merge)).body).toBe(right.body);
  const applied = await decide(proposal, "adopt");
  await syncWiki(app, space);
  expect(await readPage(app, space, "former")).toMatchObject({ slug: keep, meta: { title: input.title, asks: left.meta.asks }, body });
  expect((await pageVersion(app, space, merge, version)).body).toBe(right.body);
  expect(await getQuestion(app, id)).toMatchObject({ page: keep, status: "open" });
  const [added] = await addQuestions(app, space, keep, [{ question: "是否需要盖章？" }], { source: "writer" });
  await decide(applied, "undo");
  expect(await getQuestion(app, id)).toMatchObject({ page: merge });
  expect(await getQuestion(app, added)).toMatchObject({ page: keep });
  for (const page of [left, right]) expect(await readPage(app, space, page.slug)).toMatchObject({ meta: page.meta, body: page.body });
});

it.each([keep, merge])("采纳前 %s 被改动，保留两篇原文", async slug => {
  const { input } = await pair();
  await proposeCombinedPage(app, input);
  const page = await readPage(app, space, slug);
  await writePage(app, space, slug, { meta: page.meta, body: "另有新规定。" }, { base: page.revision });
  await expect(decide((await proposals())[0], "adopt")).rejects.toMatchObject({ status: 409 });
  expect((await readPage(app, space, slug)).body).toContain("新规定");
});

it("撤销不能覆盖采纳后的新编辑", async () => {
  const { input } = await pair();
  await proposeCombinedPage(app, input);
  const applied = await decide((await proposals())[0], "adopt");
  const viewer = { userId: "reader", runId: null };
  await createUser(app, { id: viewer.userId, name: "小王" });
  await addMember(app, space, viewer.userId);
  expect((await readProposalDetail(app, viewer, applied.ref)).proposal.state).toBe("applied");
  await run(app.db, "update pages set visibility='private' where space_id=? and slug=?", space, keep);
  await expect(readProposalDetail(app, viewer, applied.ref)).rejects.toMatchObject({ status: 404 });
  await run(app.db, "update pages set visibility='space' where space_id=? and slug=?", space, keep);
  const page = await readPage(app, space, keep);
  await writePage(app, space, keep, { meta: page.meta, body: "新编辑的规定。" }, { base: page.revision });
  await expect(decide(applied, "undo")).rejects.toMatchObject({ status: 409 });
  expect((await readPage(app, space, merge)).body).toContain("新编辑");
});

it("拒绝冒用身份、循环、私人材料、私密页，采纳时重新检查原件权限", async () => {
  const { input, source } = await pair();
  const personal = await upsertSource(app, { spaceId: "personal", kind: "doc", title: "私人说明", uri: "mine.md", text: "私人材料" });
  await expect(proposeCombinedPage(app, { ...input, userId: lead.userId })).rejects.toMatchObject({ status: 403 });
  for (const text of ["[[former]]", "[私人](src:" + personal.id + "#L1)"]) {
    await expect(proposeCombinedPage(app, { ...input, body: input.body + text })).rejects.toMatchObject({ status: 422 });
  }
  await run(app.db, "update pages set visibility='private' where space_id=? and slug=?", space, merge);
  await expect(proposeCombinedPage(app, input)).rejects.toMatchObject({ status: 422 });
  await run(app.db, "update pages set visibility='space' where space_id=? and slug=?", space, merge);
  await proposeCombinedPage(app, input);
  await run(app.db, "update sources set visibility='private' where id=?", source.id);
  const [pending] = await proposals();
  await expect(readProposalDetail(app, lead, pending.ref)).rejects.toMatchObject({ status: 404 });
  for (const caller of [lead, { userId, runId: null }]) {
    expect((await listVisibleProposals(app, caller, { kind: "wiki.promote", limit: 50 })).entries).toEqual([]);
    await expect(readProposalDetail(app, caller, pending.ref)).rejects.toMatchObject({ status: 404 });
  }
  await expect(decide(pending, "adopt")).rejects.toMatchObject({ status: 404 });
});

it("审批时原件地址不变但正文被替换，不能按旧稿入库", async () => {
  const { input } = await pair();
  await proposeCombinedPage(app, input);
  await upsertSource(app, { spaceId: space, kind: "doc", title: "差旅制度", uri: "travel.md", text: "改成事后申请。\n补交申请单。" });
  await expect(decide((await proposals())[0], "adopt")).rejects.toMatchObject({ status: 409 });
});

it("目录任务只在有权读取的范围内提交，类型冲突时先调整页面", async () => {
  const { input, right, left } = await pair();
  const limited = await createRun(app, { kind: "wiki-organize", title: "整理目录", userId, spaceId: space, input: { spaces: ["personal"] } });
  await expect(proposeCombinedPage(app, { ...input, runId: limited.id })).rejects.toMatchObject({ status: 403 });
  for (const page of [left, right]) await writePage(app, space, page.slug,
    { body: page.body, meta: { ...page.meta, kind: page === left ? "howto" : "concept" } }, { base: page.revision });
  await expect(proposeCombinedPage(app, { ...input, keepHash: await hash(keep), mergeHash: await hash(merge) })).rejects.toThrow("不兼容");
});

it("整合稿分别保留两篇手写补充，并将旧稿里的链接换算到保留页", async () => {
  const { input } = await pair();
  for (const [slug, note] of [[keep, "保管纸质凭证。"], [merge, "留存[说明](./details.md)。"]]) {
    const p = await readPage(app, space, slug);
    await writePage(app, space, slug, { meta: p.meta, body: p.body + "\n\n## 本人补充\n\n" + note }, { base: p.revision });
  }
  await proposeCombinedPage(app, { ...input, keepHash: await hash(keep), mergeHash: await hash(merge),
    body: input.body + "\n\n## 本人补充\n\n漏掉原文。" });
  const [pending] = await proposals();
  await decide(pending, "adopt");
  const p = await readPage(app, space, keep);
  expect(p.body).toContain("保管纸质凭证。");
  expect(p.body).toContain("留存[说明](../old/details.md)。");
  expect(p.body).not.toContain("漏掉原文");
  expect(p.body.match(/^## 本人补充$/gm)).toHaveLength(1);
});
