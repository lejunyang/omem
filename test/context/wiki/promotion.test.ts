import { pageBase } from "../../../src/context/wiki/pages/storage.ts";
import { setImmediate } from "node:timers/promises";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace, updateSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, createApiToken, personalSpaceId, removeMember } from "../../../src/core/users.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { getAsk } from "../../../src/kernel/asks/asks.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { openProposalAsk } from "../../../src/kernel/proposals/asks.ts";
import { readProposal } from "../../../src/kernel/proposals/repository.ts";
import { findProposalKind } from "../../../src/kernel/proposals/registry.ts";
import { decideProposal, listVisibleProposals, readProposalDetail, recordDiscovery, submitDraft, submitProposal } from "../../../src/kernel/proposals/service.ts";
import type { Proposal } from "../../../src/kernel/proposals/types.ts";
import { setVisibility } from "../../../src/kernel/identity/visibility.ts";
import { wikiPromotionProposalKind as kind } from "../../../src/context/wiki/proposals/provider.ts";
import { writePage, readPage, resolveSlug, deletePage, pageContext, replacePageAsks, movePages, confirmPage } from "../../../src/context/wiki/store.ts";
import { addQuestions, listQuestions } from "../../../src/context/wiki/questions.ts";
import { pageChecks, recordCheck } from "../../../src/context/wiki/verify.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { remember } from "../../../src/context/memory/store.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
beforeEach(async () => { await setImmediate(); });
afterEach(() => { vi.restoreAllMocks(); for (const app of apps.splice(0)) app.db.close(); });
const caller = (userId: string) => ({ userId, runId: null });
const targetSpace = "project-a";
const teamBody = "团队评审答复先写结论，再列依据。\n";
async function setup() {
  const app = await testApp(); apps.push(app);
  for (const [id, name] of [["writer", "小王"], ["lead", "小林"], ["reader", "小陈"], ["other", "小周"]]) await createUser(app, { id, name });
  await createSpace(app, { id: targetSpace, name: "项目 A" });
  await createSpace(app, { id: "project-b", name: "项目 B" });
  await addMember(app, targetSpace, "writer", "reader");
  await addMember(app, targetSpace, "lead", "manager");
  await addMember(app, targetSpace, "reader", "reader");
  await addMember(app, "project-b", "other", "manager");
  const personal = personalSpaceId("writer");
  const source = await writePage(app, personal, "guide/reply", { meta: { title: "个人习惯", kind: "guide", aliases: ["old-reply"],
    privateNote: "私人写作备注" }, body: "私人行程不公开。答复先写结论，再列依据。私稿只给自己。" }, { actor: "user", runId: "private-run" });
  await addQuestions(app, personal, source.slug, [{ question: "私稿未决问题" }], { source: "writer", runId: "private-run" });
  const excerptText = "答复先写结论，再列依据。", start = source.body.indexOf(excerptText);
  const input = { source: `page:${source.id}`, to: { level: "space" as const, spaceId: targetSpace },
    content: { slug: "guide/reply", meta: { title: "评审答复", kind: "guide" }, body: teamBody,
      excerpt: { start, end: start + excerptText.length } } };
  const offer = (content = input.content) => submitProposal(app, caller("writer"), { kind: kind.id, input: { ...input, content } });
  return { app, source, personal, input, offer, excerptText };
}
const adopt = (app: Awaited<ReturnType<typeof testApp>>, p: Proposal, userId = "lead") =>
  decideProposal(app, caller(userId), p.ref, { action: "adopt", version: p.version });
const undo = (app: Awaited<ReturnType<typeof testApp>>, p: Proposal) =>
  decideProposal(app, caller("lead"), p.ref, { action: "undo", version: p.version });
const put = (app: Awaited<ReturnType<typeof testApp>>, space: string, slug: string, body: string) =>
  writePage(app, space, slug, { meta: { title: "参考页", kind: "guide" }, body }, { actor: "user", base: pageBase(app, space, slug) });
function context(app: Awaited<ReturnType<typeof testApp>>, userId: string): ToolContext {
  return { app, userId, runId: null, spaceId: targetSpace, spaces: null, actor: "agent",
    tools: new Set(["propose_promotion", "list_proposals", "read_proposal", "read_page", "search"]) };
}

it("只声明个人到空间，目标空间管理者决定，提出者无需目标写权", async () => {
  const { app, offer } = await setup(), p = await offer();
  expect(kind.promotions).toEqual([{ from: "personal", to: "space" }, { from: "space", to: "library" }]);
  expect(kind.store).toBe("proposals");
  expect(findProposalKind(kind.id)).toBe(kind);
  expect(p.decision).toEqual({ action: "space.manage", spaceId: targetSpace });
  await expect(adopt(app, p, "writer")).rejects.toMatchObject({ status: 403 });
  await expect(adopt(app, p, "other")).rejects.toMatchObject({ status: 404 });
  await removeMember(app, targetSpace, "lead");
  await expect(adopt(app, p)).rejects.toMatchObject({ status: 404 });
});

it("采纳新页保留源正文和 aliases，不复制私有运行、未决问题和复核状态", async () => {
  const { app, source, personal, offer } = await setup();
  await recordCheck(app, personal, source.slug, { runId: "private-run", at: "2026-12-13T00:00:00.000Z", status: "passed",
    rounds: 1, fixed: 0, rejected: 0, restored: 0, open: [], notes: ["私人复核记录"], history: [] });
  const sourceChecks = await pageChecks(app, personal, source.slug);
  const questions = await listQuestions(app, { spaceId: personal, page: source.slug });
  const p = await offer();
  expect(await resolveSlug(app, targetSpace, source.slug)).toBeNull();
  const result = await adopt(app, p), target = await readPage(app, targetSpace, source.slug);
  expect(result).toMatchObject({ state: "applied", resultRefs: [`page:${target.id}`] });
  expect(target.body).toBe(teamBody);
  expect(target.meta).not.toHaveProperty("aliases");
  expect(JSON.stringify(target)).not.toMatch(/私人|私稿|private-run/);
  expect(await readPage(app, personal, source.slug)).toEqual(source);
  expect(await resolveSlug(app, personal, "old-reply")).toBe(source.slug);
  expect(await resolveSlug(app, targetSpace, "old-reply")).toBeNull();
  expect(await listQuestions(app, { spaceId: personal, page: source.slug })).toEqual(questions);
  expect(await listQuestions(app, { spaceId: targetSpace, page: source.slug })).toEqual([]);
  expect(await pageChecks(app, targetSpace, source.slug)).toEqual([]);
  expect(await pageChecks(app, personal, source.slug)).toEqual(sourceChecks);
  expect(await one(app.db, "select actor,run_id from page_writes where space_id=? and slug=?", targetSpace, source.slug)).toEqual({ actor: "user", run_id: null });
});

it("裸链接映射目标页及目标 aliases，保留锚点和显示文字，引用索引同步", async () => {
  const { app, offer, input } = await setup();
  await put(app, targetSpace, "guide/reference", "团队参考。");
  await movePages(app, targetSpace, [{ from: "guide/reference", to: "guide/current" }]);
  const p = await offer({ ...input.content, body: "[[guide/reference#步骤|参考]] 与 [参考](wiki:guide/reference#步骤)" });
  const result = await adopt(app, p);
  expect((await readPage(app, targetSpace, "guide/reply")).body).toBe("[参考](./current.md#步骤) 与 [参考](./current.md#步骤)\n");
  expect((await pageContext(app, targetSpace, "guide/reply")).missingLinks).toEqual([]);
  expect(await all(app.db, "select to_id from page_links where from_id=?", result.resultRefs[0].slice(5))).toEqual([{ to_id: `${targetSpace}/guide/current` }]);
});

it("裸链接缺目标须显式标源空间，显式私人或不可读跨空间链接在提交时阻止", async () => {
  const { app, personal, offer, input } = await setup();
  await put(app, personal, "secret", "私人参考。");
  await put(app, "project-b", "reference", "项目 B 参考。");
  for (const link of ["secret", `${personal}:secret`, "project-b:reference", "project-a:missing"]) {
    await expect(offer({ ...input.content, body: `[[${link}|参考]]` })).rejects.toMatchObject({ status: 422, message: expect.stringContaining(link) });
  }
  expect(await all(app.db, "select id from proposals")).toEqual([]);
});

it("显式跨空间页面对所有目标读者可读时可保留，权限变化后采纳拒绝", async () => {
  const { app, input, offer } = await setup();
  await put(app, "project-b", "reference", "项目 B 参考。");
  for (const id of ["writer", "lead", "reader"]) await addMember(app, "project-b", id, "reader");
  const p = await offer({ ...input.content, body: "[[project-b:reference#细节|参考]]" });
  const result = await adopt(app, p);
  expect((await readPage(app, targetSpace, "guide/reply")).body).toContain("[参考](omem://spaces/project-b/wiki/reference.md#细节)");
  await undo(app, result);
  const next = await offer({ ...input.content, body: "[[project-b:reference]]" });
  await removeMember(app, "project-b", "reader");
  await expect(adopt(app, next)).rejects.toMatchObject({ status: 422 });
  expect(await resolveSlug(app, targetSpace, "guide/reply")).toBeNull();
});

it("团队稿按目标目录核对相对路径，保留示例，冻结的可读正文与正式发布和撤销一致", async () => {
  const { app, input, offer, personal } = await setup();
  await put(app, personal, "rules/arrival", "私人的同名页。");
  await put(app, targetSpace, "rules/arrival", "公开时限。");
  const source = await upsertSource(app, { spaceId: targetSpace, kind: "doc", uri: "doc:team", title: "到账渠道", text: "第一行\n第二行" });
  const text = "[时限](../rules/arrival.md#例外)\n[依据](omem://spaces/project-a/sources/文档/到账渠道.md#L1-L2)\n`[[孤立示例]]`\n";
  const p = await offer({ ...input.content, body: text });
  expect(p.change).toMatchObject({ body: { body: text } });
  const result = await adopt(app, p);
  expect((await readPage(app, targetSpace, input.content.slug)).body).toBe(text);
  expect((await pageContext(app, targetSpace, input.content.slug)).sources[0].sourceId).toBe(source.id);
  expect(await all(app.db, "select to_id from page_links where from_id=?", result.resultRefs[0].slice(5))).toEqual([{ to_id: targetSpace + "/rules/arrival" }]);
  await undo(app, result);
  expect(await resolveSlug(app, targetSpace, input.content.slug)).toBeNull();
});

it("正文、元数据和公开摘录都不能带入私人地址，走出目录、跨空间材料和无权限页也不能晋升", async () => {
  const { app, input, offer, personal } = await setup();
  await put(app, personal, "secret", "私人内容。");
  await put(app, "project-b", "secret", "其他空间。");
  await upsertSource(app, { spaceId: "project-b", kind: "doc", uri: "doc:other", title: "出处", text: "其他空间依据" });
  const hidden = `omem://spaces/${personal}/wiki/secret.md`;
  for (const href of [hidden, "omem://spaces/project-b/wiki/secret.md", "omem://spaces/project-b/sources/文档/出处.md",
    "omem://spaces/project-a/profiles/人物/示例.md", "../secret.md", "../../secret.md", "../%2e%2e/secret.md"]) {
    await expect(offer({ ...input.content, body: `[参考](${href})` })).rejects.toMatchObject({ status: 422 });
  }
  await expect(offer({ ...input.content, meta: { ...input.content.meta, title: encodeURIComponent(hidden) } })).rejects.toMatchObject({ status: 422 });
  const quote = `请看 [页面](${hidden})`;
  await put(app, personal, input.content.slug, quote);
  await expect(offer({ ...input.content, excerpt: { start: 0, end: quote.length } })).rejects.toMatchObject({ status: 422 });
  expect(await all(app.db, "select id from proposals")).toEqual([]);
});

it("提议冻结时的原件路径重新分配给另一份公开原件，采纳拦下错连", async () => {
  const { app, input, offer } = await setup();
  const doc = { spaceId: targetSpace, kind: "doc" as const, uri: "doc:a", title: "退款指引", text: "依据甲" };
  const source = await upsertSource(app, doc);
  const p = await offer({ ...input.content, body: `[退款](src:${source.id}#L1)` });
  expect(p.change).toMatchObject({ body: { body: "[退款](omem://spaces/project-a/sources/文档/退款指引.md#L1)\n" } });
  await upsertSource(app, { ...doc, title: "更名的指引", text: "更新的甲" });
  await upsertSource(app, { ...doc, uri: "doc:b", text: "依据乙" });
  await expect(adopt(app, p)).rejects.toMatchObject({ status: 409 });
  expect(await resolveSlug(app, targetSpace, input.content.slug)).toBeNull();
});

it("团队 pending 只看到确认正文与逐字摘录，个人 draft 只有主人能读", async () => {
  const { app, input, offer, source, excerptText } = await setup();
  const draft = await recordDiscovery(app, { kind: kind.id, input, ownerId: "writer" });
  expect((await listVisibleProposals(app, caller("lead"), { limit: 10, kind: kind.id })).entries).toEqual([]);
  await expect(readProposalDetail(app, caller("lead"), draft.ref)).rejects.toMatchObject({ status: 404 });
  expect((await submitDraft(app, caller("writer"), draft.ref, { version: draft.version })).ref).toEqual(draft.ref);
  const p = await offer(), detail = await kind.read(app, p.ref.id, caller("lead"));
  expect(JSON.stringify(detail)).not.toMatch(/私稿|私人行程|private-run|privateNote/);
  expect(detail.proposal.origin.runId).toBeNull();
  expect(detail.proposal.evidence.published).toEqual([{ ref: `page:${source.id}`, version: expect.any(String), text: excerptText }]);
  expect(detail.diff).toEqual([{ label: "团队 Wiki 页", before: null, after: teamBody }]);
});

it("公开摘录由提供方从指定版本抽取，拒绝伪造字段和越界范围", async () => {
  const { app, input, offer } = await setup();
  for (const excerpt of [{ start: 0, end: 9999 }, { start: 5, end: 2 }, { start: 0, end: 2, text: "伪造原话" }])
    await expect(offer({ ...input.content, excerpt })).rejects.toThrow();
  for (const content of [{ ...input.content, sourceVersion: "伪造" }, { ...input.content, meta: { ...input.content.meta, aliases: ["secret"] } }])
    await expect(submitProposal(app, caller("writer"), { kind: kind.id, input: { ...input, content } })).rejects.toThrow();
  expect(await all(app.db, "select id from proposals")).toEqual([]);
});

it.each(["源改正文", "源删除", "目标改正文", "目标删除", "新建同 slug"])("%s 后采纳 409，源和目标及提问保持原样", async action => {
  const { app, personal, source, offer } = await setup();
  if (action.startsWith("目标")) await put(app, targetSpace, source.slug, "原团队正文。");
  const p = await offer();
  if (action === "源改正文") await put(app, personal, source.slug, "新的私稿正文。");
  else if (action === "源删除") await deletePage(app, personal, source.slug);
  else if (action === "目标删除") await deletePage(app, targetSpace, source.slug);
  else await put(app, targetSpace, source.slug, "别人新写的正文。");
  const before = await all(app.db, "select * from pages order by id"), ask = (await openProposalAsk(app, p.ref))!;
  await expect(adopt(app, p)).rejects.toMatchObject({ status: 409 });
  expect(await all(app.db, "select * from pages order by id")).toEqual(before);
  expect((await readProposal(app.db, p.ref))?.state).toBe("pending");
  expect((await getAsk(app, ask.id)).status).toBe("pending");
});

it("阅读、问法和复核元数据变化不算正文版本冲突", async () => {
  const { app, source, personal, offer } = await setup();
  await put(app, targetSpace, source.slug, "原团队正文。");
  const p = await offer();
  for (const space of [personal, targetSpace]) {
    await replacePageAsks(app, space, source.slug, ["怎样答复评审？"]);
    await confirmPage(app, space, source.slug);
    await run(app.db, "insert into page_reads(space_id,slug,day,n) values(?,?,?,1)", space, source.slug, "2026-12-13");
  }
  expect((await adopt(app, p)).state).toBe("applied");
});

it("同 slug 提完整合入版，目标原 aliases 保留，撤销恢复采纳前正文和元数据", async () => {
  const { app, source, offer } = await setup();
  const before = await writePage(app, targetSpace, source.slug, { meta: { title: "旧标题", kind: "guide", aliases: ["team-old"], asks: ["旧问法"], tags: ["原标签"] }, body: "原团队正文。" }, { actor: "user" });
  const result = await adopt(app, await offer());
  expect((await readPage(app, targetSpace, source.slug)).body).toBe(teamBody);
  expect(await resolveSlug(app, targetSpace, "team-old")).toBe(source.slug);
  expect((await undo(app, result)).state).toBe("withdrawn");
  const restored = await readPage(app, targetSpace, source.slug);
  expect(restored.body).toBe(before.body);
  expect(restored.meta).toEqual(before.meta);
});

it.each([false, true])("合入省略类型和摘要时冻结目标元数据，显式提供则更新：%s", async explicit => {
  const { app, source, input } = await setup();
  const before = await writePage(app, targetSpace, source.slug, { meta: { title: "原指南", kind: "guide", summary: "原指南摘要" },
    body: "原团队正文。" }, { actor: "user" });
  const meta = explicit ? { title: "评审答复", kind: "page", summary: "新摘要" } : { title: "评审答复" };
  const offered = await callTool(context(app, "writer"), "propose_promotion", {
    kind: kind.id, ...input, content: { ...input.content, meta },
  });
  expect(offered.isError).toBe(false);
  const p = JSON.parse(offered.text) as Proposal;
  const expected = { title: meta.title, kind: explicit ? "page" : "guide", summary: explicit ? "新摘要" : "原指南摘要" };
  expect(p.change).toMatchObject({ body: { meta: expected } });
  const detail = await callTool(context(app, "lead"), "read_proposal", p.ref);
  expect(detail.isError).toBe(false);
  expect(JSON.parse(detail.text).proposal.change).toMatchObject({ body: { meta: expected } });
  const result = await adopt(app, p);
  expect((await readPage(app, targetSpace, source.slug)).meta).toMatchObject(expected);
  expect(await one(app.db, "select kind,summary from pages where id=?", `${targetSpace}/${source.slug}`))
    .toEqual({ kind: expected.kind, summary: expected.summary });
  await undo(app, result);
  expect((await readPage(app, targetSpace, source.slug)).meta).toEqual(before.meta);
});

it("新建省略类型时采用普通页面默认值，不复制源页摘要", async () => {
  const { app, input } = await setup();
  const p = await submitProposal(app, caller("writer"), { kind: kind.id,
    input: { ...input, content: { ...input.content, meta: { title: "评审答复" } } } });
  expect(p.change).toMatchObject({ body: { meta: { kind: "page" } } });
  await adopt(app, p);
  expect((await readPage(app, targetSpace, input.content.slug)).meta.kind).toBe("page");
  expect((await readPage(app, targetSpace, input.content.slug)).meta.summary).toBeUndefined();
});

it("新建成果撤销删除页和索引，源 aliases 仍可打开", async () => {
  const { app, source, personal, offer } = await setup();
  const result = await adopt(app, await offer());
  await undo(app, result);
  expect(await resolveSlug(app, targetSpace, source.slug)).toBeNull();
  expect(await one(app.db, "select id from pages where id=?", `${targetSpace}/${source.slug}`)).toBeUndefined();
  expect(await resolveSlug(app, personal, "old-reply")).toBe(source.slug);
});

it.each([false, true])("撤销%s成果不覆盖别人后来的正文", async merge => {
  const { app, source, offer } = await setup();
  if (merge) await put(app, targetSpace, source.slug, "原团队正文。");
  const result = await adopt(app, await offer());
  const modified = await put(app, targetSpace, source.slug, "别人后来的正文。");
  await expect(undo(app, result)).rejects.toMatchObject({ status: 409 });
  expect(await readPage(app, targetSpace, source.slug)).toEqual(modified);
  expect((await readProposal(app.db, result.ref))?.state).toBe("applied");
});

it.each(["kind", "people-slug", "alias"])("源画像卡按 %s 识别并拒绝", async mode => {
  const { app, personal, input } = await setup();
  const slug = mode === "kind" ? "profile" : "people/example";
  await writePage(app, personal, slug, { meta: { title: "人物卡", kind: mode === "kind" ? "person" : "guide", aliases: ["profile-old"] }, body: "人物近况。" });
  await expect(submitProposal(app, caller("writer"), { kind: kind.id, input: { ...input, source: `page:${personal}/${mode === "alias" ? "profile-old" : slug}`, content: { ...input.content, excerpt: { start: 0, end: 2 } } } })).rejects.toMatchObject({ status: 422, message: expect.stringContaining("画像卡") });
});

it("拒绝和撤回不写页面，只能提自己的个人页且目标须团队空间", async () => {
  const { app, source, input, offer } = await setup();
  await expect(submitProposal(app, caller("reader"), { kind: kind.id, input })).rejects.toMatchObject({ status: 403 });
  await expect(submitProposal(app, caller("writer"), { kind: kind.id, input: { ...input, to: { level: "space", spaceId: personalSpaceId("writer") } } })).rejects.toMatchObject({ status: 400 });
  const rejected = await offer();
  expect((await decideProposal(app, caller("lead"), rejected.ref, { action: "reject", version: rejected.version })).state).toBe("rejected");
  const withdrawn = await offer();
  expect((await decideProposal(app, caller("writer"), withdrawn.ref, { action: "withdraw", version: withdrawn.version })).state).toBe("withdrawn");
  expect(await resolveSlug(app, targetSpace, source.slug)).toBeNull();
});

it("目标公开 src 与共享 mem 引用保留，私有、受限及消息引用逐项拒绝", async () => {
  const { app, personal, offer, input } = await setup();
  const publicSource = await upsertSource(app, { spaceId: targetSpace, kind: "note", uri: "note:team", title: "团队依据", text: "团队答复约定。" });
  const privateSource = await upsertSource(app, { spaceId: personal, kind: "note", uri: "note:private", title: "私稿", text: "私人依据。" });
  const restricted = await upsertSource(app, { spaceId: targetSpace, kind: "note", uri: "note:restricted", title: "受限依据", text: "受限依据。" });
  await setVisibility(app, restricted.id, "restricted", ["writer", "lead"]);
  const publicMemory = await remember(app, { spaceId: targetSpace, kind: "agreement", subject: "答复规范", content: "先写结论。", createdBy: "user" });
  const privateMemory = await remember(app, { spaceId: personal, kind: "preference", subject: "私人习惯", content: "我先写结论。", userId: "writer", createdBy: "user" });
  for (const ref of [`src:${privateSource.id}`, `src:${restricted.id}`, `mem:${privateMemory.id}`, "msg:private", `src:${publicSource.id}#L1-L99`])
    await expect(offer({ ...input.content, body: `答复依据 [说明](${ref})` })).rejects.toMatchObject({ status: 422 });
  const p = await offer({ ...input.content, body: `答复依据 [材料](src:${publicSource.id}#L1-L1) 与 [记忆](mem:${publicMemory.id})` });
  await adopt(app, p);
  expect((await pageContext(app, targetSpace, input.content.slug)).sources[0].sourceId).toBe(publicSource.id);
});

it.each(["restricted", "lark-access", "space-filter"])("按记忆晋升的权限边界拒绝 %s 依据", async mode => {
  const { app, offer, input } = await setup();
  if (mode === "space-filter") await updateSpace(app, targetSpace, { settings: { larkAccess: true } });
  const s = await upsertSource(app, { spaceId: targetSpace, kind: "doc", uri: "https://tenant.larkoffice.com/docx/team-evidence", title: "依据", text: "答复约定。", meta: { documentId: "team-evidence" } });
  if (mode !== "space-filter") await setVisibility(app, s.id, mode === "restricted" ? "restricted" : "lark-access", ["writer", "lead"]);
  await expect(offer({ ...input.content, body: `[依据](src:${s.id})` })).rejects.toMatchObject({ status: 422 });
});

it("私人附件和相对 URI 拒绝，目标公开材料拥有的附件可以保留", async () => {
  const { app, personal, input, offer } = await setup();
  await upsertSource(app, { spaceId: personal, kind: "image", uri: "image:private", title: "私人截图", text: "![图](omem-file:fedcba9876543210.png)", meta: { original: "fedcba9876543210.png" } });
  for (const uri of ["omem-file:fedcba9876543210.png", "/api/files/fedcba9876543210.png", "./fedcba9876543210.png", "fedcba9876543210.png", "file:fedcba9876543210.png"])
    await expect(offer({ ...input.content, body: `![图](${uri})` })).rejects.toMatchObject({ status: 422, message: expect.stringContaining(uri) });
  await upsertSource(app, { spaceId: targetSpace, kind: "image", uri: "image:team", title: "团队截图", text: "![图](omem-file:0123456789abcdef.png)", meta: { original: "0123456789abcdef.png" } });
  const result = await adopt(app, await offer({ ...input.content, body: "![图](omem-file:0123456789abcdef.png)" }));
  expect((await readPage(app, targetSpace, result.resultRefs[0].split("/").slice(1).join("/"))).body).toContain("omem-file:0123456789abcdef.png");
});

const attachmentBodies = [
  '<img src="omem-file:fedcba9876543210.png">',
  '<img src="/api/files/fedcba9876543210.png">',
  "<img src='omem-file:fedcba9876543210.png'>",
  '<img src=omem-file:fedcba9876543210.png>',
  "<a href='/api/files/fedcba9876543210.png'>附件</a>",
  '<a href=/api/files/fedcba9876543210.png>附件</a>',
  '<IMG SRC = omem-file:fedcba9876543210.png>',
  '<img srcset="omem-file:fedcba9876543210.png 1x, /api/files/fedcba9876543210.png 2x">',
  "<img srcset='omem-file:fedcba9876543210.png 640w, /api/files/fedcba9876543210.png 1280w'>",
  '<img srcset=omem-file:fedcba9876543210.png>',
  '<img srcset="https://example.org/public.png 1x, omem-file:fedcba9876543210.png 2x">',
  '<img srcset="omem-file:fedcba9876543210.png, https://example.org/public.png 2x">',
  '<img srcset="data:image/png;base64,aGVsbG8= 1x, omem-file:fedcba9876543210.png 2x">',
  '<video src="omem-file:fedcba9876543210.png"></video>',
  '<a href="/api/files/fedcba9876543210.png">附件</a>',
  '![图](omem-file:fedcba9876543210.png "标题")',
  "![图](omem-file:fedcba9876543210.png '标题')",
  '![图](omem-file:fedcba9876543210.png (标题))',
  '![图](omem-file:fedcba9876543210.png \t)',
  '![图](<omem-file:fedcba9876543210.png> "标题")',
  '[附件](/api/files/fedcba9876543210.png\n)',
  '![图][x]\n[x]: omem-file:fedcba9876543210.png',
  '[附件][x]\n[x]: /api/files/fedcba9876543210.png',
  "![图][x]\n[x]: <omem-file:fedcba9876543210.png> '标题'",
];

it.each(attachmentBodies)("各种附件写法的私人归属提交返回 422：%s", async body => {
  const { app, personal, input } = await setup();
  await upsertSource(app, { spaceId: personal, kind: "image", uri: "image:private", title: "私人截图",
    text: "![图](omem-file:fedcba9876543210.png)", meta: { original: "fedcba9876543210.png" } });
  const offered = await callTool(context(app, "writer"), "propose_promotion", {
    kind: kind.id, ...input, content: { ...input.content, body },
  });
  expect(offered.isError).toBe(true);
  expect(offered.text).toContain("fedcba9876543210.png");
  await expect(submitProposal(app, caller("writer"), { kind: kind.id,
    input: { ...input, content: { ...input.content, body } } })).rejects.toMatchObject({ status: 422 });
  expect(await all(app.db, "select id from proposals")).toEqual([]);
  expect(await resolveSlug(app, targetSpace, input.content.slug)).toBeNull();
});

it.each(attachmentBodies)("各种附件写法有目标公开同名归属时可提交采纳：%s", async body => {
  const { app, personal, input } = await setup();
  for (const spaceId of [personal, targetSpace]) await upsertSource(app, { spaceId, kind: "image",
    uri: "image:attachment", title: "截图", text: "![图](omem-file:fedcba9876543210.png)", meta: { original: "fedcba9876543210.png" } });
  const offered = await callTool(context(app, "writer"), "propose_promotion", {
    kind: kind.id, ...input, content: { ...input.content, body },
  });
  expect(offered.isError).toBe(false);
  const result = await adopt(app, JSON.parse(offered.text) as Proposal);
  expect(result.state).toBe("applied");
  const opened = await callTool(context(app, "reader"), "read_page", { page: input.content.slug, space: targetSpace });
  expect(opened.isError).toBe(false);
  expect(opened.text).toContain(body);
});

const scannedAttachmentBodies = [
  "<omem-file:fedcba9876543210.png>",
  "![图][x]\n> [x]: omem-file:fedcba9876543210.png",
  "![图][x]\n- [x]: /api/files/fedcba9876543210.png",
  "<img src='omem-file&colon;fedcba9876543210&period;png'>",
  "<img src=&sol;api&sol;files&sol;fedcba9876543210&period;png>",
  "![图](omem-file&#58;fedcba9876543210.png '标题')",
  "[附件](&#x2f;api&#x2f;files&#x2f;fedcba9876543210.png)",
  "![图](omem-file%3Afedcba9876543210.png)",
  "[附件](%2Fapi%2Ffiles%2Ffedcba9876543210.png)",
  "[附件](%252Fapi%252Ffiles%252Ffedcba9876543210.png)",
  "[附件](%25252Fapi%25252Ffiles%25252Ffedcba9876543210.png)",
  "[附件](&percnt;2Fapi&percnt;2Ffiles&percnt;2Ffedcba9876543210.png)",
  "[附件](omem-file%26colon%3Bfedcba9876543210.png)",
  "[附件](%FF%2Fapi%2Ffiles%2Ffedcba9876543210.png)",
  "<img srcset='omem-file&colon;fedcba9876543210&period;png 1x, https://example.org/public.png 2x'>",
  "[附件](omem-file:f&#101;dcba9876543210.png)",
  "[外链](https://example.org/ '标题 omem-file:fedcba9876543210.png')",
  "```md\n![示例](omem-file:fedcba9876543210.png)\n```",
  "`/api/files/fedcba9876543210.png`",
  "# 附件 /api/files/fedcba9876543210.png",
  "<img alt=omem-file:fedcba9876543210.png src=https://example.org/public.png>",
];

it.each(scannedAttachmentBodies)("全文扫描私人附件，工具和服务入口均拒绝且不落提议：%s", async body => {
  const { app, personal, input } = await setup();
  await upsertSource(app, { spaceId: personal, kind: "image", uri: "image:private", title: "私人附件",
    text: "![图](omem-file:fedcba9876543210.png)", meta: { original: "fedcba9876543210.png" } });
  const offered = await callTool(context(app, "writer"), "propose_promotion", {
    kind: kind.id, ...input, content: { ...input.content, body },
  });
  expect(offered.isError).toBe(true);
  expect(offered.text).toContain("fedcba9876543210.png");
  await expect(submitProposal(app, caller("writer"), { kind: kind.id,
    input: { ...input, content: { ...input.content, body } } })).rejects.toMatchObject({ status: 422,
    message: expect.stringContaining("fedcba9876543210.png") });
  expect(await all(app.db, "select id from proposals")).toEqual([]);
  expect(await resolveSlug(app, targetSpace, input.content.slug)).toBeNull();
});

it.each([
  "omem-file:", "/api/files/", "omem-file", "/api/files", "/api/files/?name=fedcba9876543210.png",
  "/api/files/fedcba9876543210.png/extra", "omem-file:private%ZZ.png", "/api/files/%E0%A4.png",
  "omem-file:fedcba9876543210.png%", "/api/artifacts/demo.token/fedcba9876543210.png",
  "/api/files/0123456789abcdef.png&unknown;", "omem-file:&#1114112;", "omem-file:&#xD800;",
  "omem-file:example.png", "files/0123456789abcdef.png",
])("附件形态无法解析或不是公开材料文件时返回 422：%s", async address => {
  const { app, input, offer } = await setup();
  const body = `附件：<${address}>`;
  const offered = await callTool(context(app, "writer"), "propose_promotion", {
    kind: kind.id, ...input, content: { ...input.content, body },
  });
  expect(offered.isError).toBe(true);
  expect(offered.text).toContain(address);
  await expect(offer({ ...input.content, body })).rejects.toMatchObject({ status: 422, message: expect.stringContaining(address) });
  expect(await all(app.db, "select id from proposals")).toEqual([]);
});

it("残缺百分号普通外链原样采纳，其他位置坏编码不妨碍校验附件", async () => {
  const { app, input, offer } = await setup();
  const body = `<a href='https://example.org/100%'>外链</a>\n<img src=https://example.org/%ZZ.png>\n[外链](https://example.org/%E0%A4 '标题')`;
  const result = await adopt(app, await offer({ ...input.content, body }));
  expect(result.state).toBe("applied");
  expect((await readPage(app, targetSpace, input.content.slug)).body).toBe(body + "\n");
  const denied = `${body}\n[附件](%2Fapi%2Ffiles%2Ffedcba9876543210.png)`;
  await expect(offer({ ...input.content, body: denied })).rejects.toMatchObject({ status: 422, message: expect.stringContaining("fedcba9876543210.png") });
});

it("公开附件全文扫描后可采纳，成员打开团队页并通过实际接口下载，私人附件仍返回 404", async () => {
  const { app, personal, input } = await setup();
  const name = "0123456789abcdef.png", privateName = "fedcba9876543210.png";
  mkdirSync(app.filesDir, { recursive: true });
  writeFileSync(join(app.filesDir, name), "公开附件内容");
  writeFileSync(join(app.filesDir, privateName), "私人附件内容");
  for (const [spaceId, file] of [[targetSpace, name], [personal, privateName]])
    await upsertSource(app, { spaceId, kind: "image", uri: `image:${file}`, title: "附件", text: `![图](omem-file:${file})`, meta: { original: file } });
  const body = `<omem-file:${name}>\n<img src='/api/files/${name}'>\n![图][x]\n> [x]: omem-file:${name}\n` +
    `[附件](%2Fapi%2Ffiles%2F${name})\n<img src=omem-file&colon;${name}>`;
  const offered = await callTool(context(app, "writer"), "propose_promotion", { kind: kind.id, ...input, content: { ...input.content, body } });
  expect(offered.isError).toBe(false);
  const p = JSON.parse(offered.text) as Proposal;
  const listed = await callTool(context(app, "lead"), "list_proposals", { kind: kind.id, state: "pending", space: targetSpace });
  expect(JSON.parse(listed.text).entries.map((entry: Proposal) => entry.ref)).toContainEqual(p.ref);
  await adopt(app, p);
  const opened = await callTool(context(app, "reader"), "read_page", { page: input.content.slug, space: targetSpace });
  expect(opened.isError).toBe(false);
  expect(opened.text).toContain(body);
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const headers = { authorization: `Bearer ${await createApiToken(app, "reader", "test")}` };
    const url = (await readPage(app, targetSpace, input.content.slug)).body.match(/<img src='([^']+)'/)![1];
    const download = await server.inject({ url, headers });
    expect(download.statusCode).toBe(200);
    expect(download.body).toBe("公开附件内容");
    expect((await server.inject({ url: `/api/files/${privateName}`, headers })).statusCode).toBe(404);
  } finally { await server.close(); }
});

it.each([
  '<img src="./fedcba9876543210.png">',
  "<img src='./fedcba9876543210.png'>",
  '<img src=./fedcba9876543210.png>',
  '<a href="./fedcba9876543210.png">附件</a>',
  '<img srcset="https://example.org/public.png 1x, ./fedcba9876543210.png 2x">',
  "<img srcset='./fedcba9876543210.png 1x, https://example.org/public.png 2x'>",
  '<img srcset=./fedcba9876543210.png>',
  '![图](./fedcba9876543210.png "标题")',
  "![图](./fedcba9876543210.png '标题')",
  '![图](./fedcba9876543210.png (标题))',
  '![图](./fedcba9876543210.png \t)',
  '![图](<./fedcba9876543210.png>)',
])("各种附件写法的相对 URI 在工具入口拒绝：%s", async body => {
  const { app, input } = await setup();
  const offered = await callTool(context(app, "writer"), "propose_promotion", {
    kind: kind.id, ...input, content: { ...input.content, body },
  });
  expect(offered.isError).toBe(true);
  expect(offered.text).toContain("./fedcba9876543210.png");
  await expect(submitProposal(app, caller("writer"), { kind: kind.id,
    input: { ...input, content: { ...input.content, body } } })).rejects.toMatchObject({ status: 422 });
  expect(await all(app.db, "select id from proposals")).toEqual([]);
});

// Pages about code are full of relative and drive paths; none of them is fetched as an attachment.
it.each([
  "运行 `./gradlew build` 即可。",
  "先 `cd ../web && pnpm dev`，再打开页面。",
  '入口里写的是 `import { run } from "./util.ts"`。',
  "工具装在 C:/tools/bin，配置见 files/readme.md。",
])("正文里普通的相对路径和盘符路径不算附件：%s", async body => {
  const { app, input } = await setup();
  await expect(submitProposal(app, caller("writer"), { kind: kind.id,
    input: { ...input, content: { ...input.content, body } } })).resolves.toMatchObject({ state: "pending" });
});

it("公开外链、srcset 的 data URI 及无关 HTML 属性可采纳", async () => {
  const { app, input, offer } = await setup();
  const body = `<img alt="公开截图" data-note="普通说明"
    srcset="data:image/png;base64,aGVsbG8= 1x, https://example.org/public.png 2x">
    [外链](https://example.org/ '标题')`;
  const result = await adopt(app, await offer({ ...input.content, body }));
  expect(result.state).toBe("applied");
  expect((await readPage(app, targetSpace, input.content.slug)).body).toContain(body);
});

it("采纳在异步校验后再次检查版本，两个管理者并发只写一页", async () => {
  const { app, source, offer } = await setup();
  const p = await offer(), original = kind.validate;
  vi.spyOn(kind, "validate").mockImplementation(async (...args) => {
    await original(...args);
    await put(app, targetSpace, source.slug, "校验之后别人新增的正文。");
  });
  await expect(adopt(app, p)).rejects.toMatchObject({ status: 409 });
  expect((await readPage(app, targetSpace, source.slug)).body).toBe("校验之后别人新增的正文。\n");
  expect((await readProposal(app.db, p.ref))?.state).toBe("pending");
  vi.restoreAllMocks();
  const next = await offer();
  await createUser(app, { id: "lead2", name: "小方" }); await addMember(app, targetSpace, "lead2", "manager");
  // A new proposal captures both managers in the original recipient list.
  const concurrent = await offer();
  const results = await Promise.allSettled([adopt(app, concurrent), adopt(app, concurrent, "lead2")]);
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(results.filter(r => r.status === "rejected")).toHaveLength(1);
  expect((await readPage(app, targetSpace, source.slug)).body).toBe(teamBody);
  expect((await readProposal(app.db, next.ref))?.state).toBe("pending");
});

it("存储摘录被篡改时拒绝采纳，源在采纳后修改仍可撤销这次成果", async () => {
  const { app, source, personal, offer } = await setup(), p = await offer();
  await run(app.db, "update proposals set evidence=? where id=?", JSON.stringify({ ...p.evidence,
    published: [{ ...p.evidence.published![0], text: "伪造公开原话" }] }), p.ref.id);
  await expect(adopt(app, p)).rejects.toMatchObject({ status: 409 });
  expect(await resolveSlug(app, targetSpace, source.slug)).toBeNull();
  const result = await adopt(app, await offer());
  const revised = await put(app, personal, source.slug, "个人新版本正文。");
  await undo(app, result);
  expect(await readPage(app, personal, source.slug)).toEqual(revised);
});

it("成员端到端：个人页工具提议、管理者统一列表采纳、成员检索打开目标页且源仍隔离", async () => {
  const { app, source, input } = await setup();
  const writer = context(app, "writer"), lead = context(app, "lead"), reader = context(app, "reader");
  writer.spaceId = source.spaceId;
  const before = await callTool(writer, "search", { query: "评审答复", space: targetSpace });
  expect(before.isError).toBe(false);
  expect(before.text).not.toContain(`${targetSpace}/guide/reply`);
  const offered = await callTool(writer, "propose_promotion", { kind: kind.id, ...input });
  expect(offered.isError).toBe(false);
  const p = JSON.parse(offered.text) as Proposal;
  const listed = await callTool(lead, "list_proposals", { kind: kind.id, state: "pending", space: targetSpace });
  expect(listed.isError).toBe(false);
  expect(JSON.parse(listed.text).entries.map((p: Proposal) => p.ref.id)).toEqual([p.ref.id]);
  const detail = await callTool(lead, "read_proposal", p.ref);
  expect(detail.isError).toBe(false);
  expect(detail.text).not.toMatch(/私稿|私人行程|private-run/);
  const review = JSON.parse(detail.text).review;
  const result = await decideProposal(app, caller("lead"), p.ref, { action: "adopt", version: p.version, askId: review.askId });
  for (const user of [writer, reader]) {
    const found = await callTool(user, "search", { query: "评审答复", space: targetSpace });
    expect(found.isError).toBe(false);
    expect(found.text).toContain(result.resultRefs[0].slice(5));
    const opened = await callTool(user, "read_page", { page: "guide/reply", space: targetSpace });
    expect(opened.isError).toBe(false);
    expect(opened.text).toContain(teamBody.trim());
    expect(opened.text).not.toMatch(/私稿|私人行程|private-run/);
  }
  const denied = await callTool(reader, "read_page", { page: source.slug, space: source.spaceId });
  expect(denied.isError).toBe(true);
  expect(denied.text).not.toContain("私人行程");
  const publicDetail = await callTool(reader, "read_proposal", p.ref);
  expect(publicDetail.isError).toBe(false);
  expect(JSON.parse(publicDetail.text).proposal.resultRefs).toEqual(result.resultRefs);
});
