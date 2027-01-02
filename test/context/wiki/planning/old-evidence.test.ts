import { afterEach, beforeEach, expect, it } from "vitest";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import type { App } from "../../../../src/core/app.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { insertEntry, markRevoked } from "../../../../src/context/sources/shared/entries.ts";
import { captureOldEvidence, oldEvidenceForPage, oldLinks, oldPlanCitation, showExistingPage, type OldEvidence } from "../../../../src/context/wiki/planning/old-evidence.ts";
import { draftOf } from "../../../../src/context/wiki/verify.ts";
import { publishDraft } from "../../../../src/context/wiki/pages/publish.ts";
import { pageExists, readPage, writePage } from "../../../../src/context/wiki/store.ts";
import { addQuestions, getQuestion } from "../../../../src/context/wiki/questions.ts";
import { testApp } from "../../../helpers.ts";

let app: App;
const spaceId = "shop", slug = "guide", userId = "writer", remote = "billing";
const source = async (space: string = remote) => (await upsertSource(app, { spaceId: space, uri: "规则.md", kind: "doc", title: "结算规则",
  text: "其他流程\n到账需要两天\n其他产品" })).id;
const page = (text: string, base?: string) => writePage(app, spaceId, slug, { meta: { title: "到账", kind: "guide" }, body: text },
  { commit: false, userId, base });
const prepare = async (ref: string, extra = "") => {
  const original = await page(`查看[规则](src:${ref}#L2)。${extra}`);
  const snapshot = await captureOldEvidence(app, spaceId, [spaceId, remote], undefined, [spaceId]);
  return { original, snapshot };
};
async function context(oldEvidence?: OldEvidence, plan = false, spaces = [spaceId, remote]): Promise<ToolContext> {
  const job = await createRun(app, { kind: plan ? "wiki-plan" : "wiki-write", userId, spaceId, title: "复查", taken: true,
    input: { oldEvidence, readSpaces: [spaceId], preview: plan, spaces, ...(!plan && { brief: { slug } }) } });
  return { app, spaceId, runId: job.id, userId, actor: "agent", role: plan ? "wiki-planner" : "wiki-writer",
    tools: plan ? new Set(["read_page", "read_source", "search"]) : null, spaces: [spaceId] };
}
const open = async (ctx: ToolContext) => (await callTool(ctx, "read_page", { page: slug })).text;
const submit = (ctx: ToolContext, body: string, base?: string) =>
  callTool(ctx, "write_page", { page: slug, title: "到账", kind: "guide", summary: "到账说明", body, base });

beforeEach(async () => {
  app = await testApp();
  await createUser(app, { id: userId, name: "小王" });
  for (const id of [spaceId, remote]) {
    await createSpace(app, { id, name: id });
    await addMember(app, id, userId, "editor");
  }
});
afterEach(() => app.db.close());

it("单页写作可以查别页，不能另发副页、改别页或绕开草稿改问法", async () => {
  const original = await page("开始");
  const peer = await writePage(app, spaceId, "detail", { meta: { title: "明细", kind: "guide" }, body: "原文" }, { userId, commit: false });
  const [id] = await addQuestions(app, spaceId, "detail", [{ question: "退款明细保留多久？" }], { source: "writer" });
  const writer = await context();
  expect((await callTool(writer, "read_page", { page: "detail" })).text).toContain("原文");
  const args = { title: "项目明细", summary: "退款说明", kind: "guide", body: "内容" };
  for (const change of [{ page: "extra", kind: "index" }, { page: "detail", base: peer.revision }]) {
    const reply = await callTool(writer, "write_page", { ...args, ...change });
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain("本次只写");
  }
  expect((await callTool(writer, "add_asks", { target: "page:shop/guide", asks: ["退款需要多久？"] })).isError).toBe(true);
  expect((await callTool(writer, "settle_wiki_question", { id, outcome: "resolved", note: "已核实" })).isError).toBe(true);
  expect((await getQuestion(app, id))?.status).toBe("open");
  expect(pageExists(app, spaceId, "extra")).toBe(false);
  expect((await readPage(app, spaceId, "detail")).revision).toBe(peer.revision);
  expect((await readPage(app, spaceId, slug)).revision).toBe(original.revision);
  expect(await draftOf(app, writer.runId!)).toBeNull();
});

it("写作时不添加指向未发布拆分页的链接，发布前再核对目标用户", async () => {
  const detail = await writePage(app, spaceId, "detail", { meta: { title: "明细" }, body: "明细" }, { userId, commit: false });
  const original = await page("开始");
  const writer = await context();
  for (const link of ["[拆出的页](./缺少的页.md)", "[[缺少的页]]", "[说明](omem://spaces/billing/wiki/说明.md)"]) {
    const reply = await submit(writer, `到账后可以查看记录，详见${link}。`, original.revision);
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain("页链");
  }
  const saved = await submit(writer, "到账后可以查看记录，详见[明细](./detail.md)。", original.revision);
  expect(saved.isError, saved.text).toBe(false);
  const draft = (await draftOf(app, writer.runId!))!;
  await run(app.db, "update pages set visibility='private' where id=?", detail.id);
  await expect(publishDraft(app, { spaceId, slug, runId: writer.runId!, userId, readSpaces: [spaceId], draft, rounds: 1, open: 0 }))
    .rejects.toThrow("页链");
  expect((await readPage(app, spaceId, slug)).revision).toBe(original.revision);
});

it("规划和写作可核对原行，不能搜整个空间，交稿和发布仍保留已有链接与锚点", async () => {
  const ref = await source(), href = "omem://spaces/billing/wiki/结算.md#周期";
  await writePage(app, remote, "结算", { meta: { title: "结算" }, body: "整篇不开放" }, { commit: false });
  const { original, snapshot } = await prepare(ref, ` [页链](${href})`);
  expect(JSON.stringify(snapshot)).not.toContain(ref);
  expect(oldEvidenceForPage(snapshot, "其他页")).toBeUndefined();
  expect((await captureOldEvidence(app, spaceId, null, undefined, [spaceId, remote])).pages).toEqual({});
  const planner = await context(snapshot, true);
  const plan = await open(planner);
  expect(plan).toContain("到账需要两天");
  expect(plan).not.toContain("其他流程");
  expect(plan).not.toContain("其他产品");
  expect(plan).not.toContain("整篇不开放");
  expect((await callTool(planner, "read_source", { source: ref, from: 1, to: 2 })).isError).toBe(true);
  expect((await callTool(planner, "search", { query: "其他产品", space: remote })).text).not.toContain("到账需要两天");
  expect((await callTool(planner, "read_page", { page: href })).isError).toBe(true);
  const writer = await context(oldEvidenceForPage(snapshot, slug));
  const shown = await open(writer);
  expect(shown).toContain(original.revision);
  expect(shown).toContain(href);
  for (const bad of [original.body.replace("#L2)", "#L1-L2)"), `${original.body}[多一行](src:${ref}#L1)`])
    expect((await submit(writer, bad, original.revision)).isError).toBe(true);
  const result = await submit(writer, "说明。\n" + original.body, original.revision);
  expect(result.isError, result.text).toBe(false);
  const runId = writer.runId!, draft = (await draftOf(app, runId))!;
  expect(await open({ ...writer, role: "wiki-checker" })).toContain("到账需要两天");
  const saved = await publishDraft(app, { spaceId, slug, runId, userId, readSpaces: [spaceId], draft, rounds: 1, open: 0 });
  expect(saved.page.body).toBe("说明。\n" + original.body);
});

it("按助手读到的编号局部修改跨空间引用，只允许原行，发布保留原路径", async () => {
  const ref = await source();
  const { original, snapshot } = await prepare(ref);
  const writer = await context(snapshot);
  const link = `[规则](src:${ref}#L2)`;
  const text = await open(writer);
  const initial = await showExistingPage(app, original, [userId], [spaceId], { runId: writer.runId!, userId });
  expect(initial.shown).toContain(link);
  expect(initial.notes).toContain("到账需要两天");
  expect(initial.notes).not.toContain("其他流程");
  expect(text).toContain(`查看${link}。`);
  expect(text).not.toContain("omem://spaces/billing/sources/");
  const edit = (next: string) => callTool(writer, "write_page", {
    page: slug, base: original.revision, edits: [{ old: `查看${link}。`, new: next }],
  });
  expect((await edit(`参考${link}和[补充](src:${ref}#L1)。`)).isError).toBe(true);
  expect(await draftOf(app, writer.runId!)).toBeNull();
  const changed = await edit(`参考${link}。`);
  expect(changed.isError, changed.text).toBe(false);
  const runId = writer.runId!, draft = (await draftOf(app, runId))!;
  expect(draft.edited).toBe(true);
  const result = await publishDraft(app, { spaceId, slug, runId, userId, readSpaces: [spaceId], draft, rounds: 1, open: 0 });
  expect(result.page.body).toBe(original.body.replace("查看", "参考"));
});

it("无快照、超出创建范围、后来加入读者无权时都不补读，改写原页后也不能借新引用补读", async () => {
  const ref = await source();
  const { original, snapshot } = await prepare(ref);
  for (const ctx of [await context(), await context(snapshot, false, [spaceId]), await context(await captureOldEvidence(app, spaceId, [spaceId]))]) {
    expect(await open(ctx)).not.toContain("到账需要两天");
    expect((await submit(ctx, `查看[规则](src:${ref}#L2)`, original.revision)).isError).toBe(true);
  }
  const planner = await context(snapshot, true);
  await createUser(app, { id: "reader", name: "小林" });
  await addMember(app, spaceId, "reader", "reader");
  expect(await open(planner)).not.toContain("到账需要两天");
  await addMember(app, remote, "reader", "reader");
  expect(await open(planner)).toContain("到账需要两天");
  await page(`查看[规则](src:${ref}#L3)`, original.revision);
  expect(await open(planner)).not.toContain("其他产品");
});

it("分享入口仅可按入口和旧行段读取，撤销后不再读，发布也被拦下", async () => {
  const id = await source("personal");
  const entry = await insertEntry(app, { spaceId: remote, sourceId: id, proposalId: null, createdBy: "owner" });
  const { snapshot, original } = await prepare(entry.id);
  const planner = await context(snapshot, true), writer = await context(snapshot);
  const shown = await open(writer);
  expect(shown).toContain("到账需要两天");
  expect(shown).not.toContain(id);
  expect((await submit(writer, `[换原件](src:${id}#L2)`, original.revision)).isError).toBe(true);
  const write = await submit(writer, original.body, original.revision);
  expect(write.isError, write.text).toBe(false);
  const runId = writer.runId!, draft = (await draftOf(app, runId))!;
  const old = await oldLinks(app, runId, userId, original, [userId], [spaceId]);
  expect(old?.size).toBeGreaterThan(0);
  await markRevoked(app, entry.id, "owner", "撤销");
  await expect(writePage(app, spaceId, slug, original, { base: original.revision, old, userId, runId, spaces: [spaceId] }))
    .rejects.toMatchObject({ status: 409 });
  const draftText = await open({ ...writer, role: "wiki-checker" });
  expect(draftText).not.toContain("到账需要两天");
  expect(draftText).not.toContain(entry.id);
  expect(await open(planner)).not.toContain("到账需要两天");
  await expect(publishDraft(app, { spaceId, slug, runId, userId, readSpaces: [spaceId], draft, rounds: 1, open: 0 })).rejects.toMatchObject({ status: 409 });
});

it("遮住的来源不补读", async () => {
  const ref = await source(), { snapshot } = await prepare(ref);
  const planner = await context(snapshot, true);
  await run(app.db, "insert into erasure_items(erasure_id,kind,ref,class,space_id,state,updated_at) values(?,?,?,?,?,?,?)", "demo", "source", ref, "target", remote, "masked", "now");
  expect(await open(planner)).not.toContain("到账需要两天");
});

it("完成的预览只允许本页原引用通过核查，不能带入其他页、其他行或更窄的运行", async () => {
  const ref = await source(), { snapshot } = await prepare(ref);
  const runId = (await context(snapshot, true)).runId!;
  await run(app.db, "update runs set status='done' where id=?", runId);
  expect(await oldPlanCitation(app, userId, runId, slug, ref)).toBe(true);
  expect(await oldPlanCitation(app, userId, runId, slug, `src:${ref}#L2-L2`)).toBe(true);
  expect(await oldPlanCitation(app, userId, runId, slug, `src:${ref}#L1-L2`)).toBe(false);
  expect(await oldPlanCitation(app, userId, runId, slug, ref, [spaceId])).toBe(false);
  expect(await oldPlanCitation(app, userId, runId, "other", ref)).toBe(false);
  expect(await oldPlanCitation(app, "owner", runId, slug, ref)).toBe(false);
});

it("不通过直连补读个人空间，也不展开未标行号的整篇依据", async () => {
  const personal = await source("personal"), ref = await source();
  await writePage(app, spaceId, slug, { meta: { title: "记录", kind: "guide" }, body: `[个人](src:${personal}#L2) [其他](src:${ref})` }, { commit: false });
  const snapshot = await captureOldEvidence(app, spaceId, null);
  const planner = await context(snapshot, true, [spaceId, remote, "personal"]);
  const body = await open(planner);
  expect(body).not.toContain("到账需要两天");
  expect(body).not.toContain(personal);
  expect(body).toContain(ref);
});
