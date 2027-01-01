import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId } from "../../../src/core/users.ts";
import { closeReadProcess } from "../../../src/context/search/read-process.ts";
import { search } from "../../../src/context/search/search.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { proposePageMerges } from "../../../src/context/wiki/proposals/merge.ts";
import { listPages, pageContext, pageVersion, readPage, resolveSlug, syncWiki, writePage } from "../../../src/context/wiki/store.ts";
import { registerProcessHooks } from "../../../src/kernel/modules/plugins/hooks/process-hooks.ts";
import { manifestSchema } from "../../../src/kernel/modules/plugins/manifest.ts";
import { listProposals } from "../../../src/kernel/proposals/repository.ts";
import { decideProposal, readProposalDetail, submitProposal, sweepProposals } from "../../../src/kernel/proposals/service.ts";
import type { Proposal, ProposalAction } from "../../../src/kernel/proposals/types.ts";
import { ensureDefaultSchedules, triggerSchedule } from "../../../src/kernel/runs/scheduler.ts";
import { testApp } from "../../helpers.ts";

const day = 86400_000;
// 子进程按实际时间判断检索期限，主进程的夜间时钟取明晚。
const night = new Date(Date.now() + day).setUTCHours(21, 40, 0, 0);
const owner = { userId: "owner", runId: null };
let app: Awaited<ReturnType<typeof testApp>>;
const unregister: (() => void)[] = [];

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(night);
  app = await testApp();
  app.config.timezone = "Asia/Tokyo";
});
afterEach(() => {
  for (const stop of unregister.splice(0)) stop();
  vi.useRealTimers();
  closeReadProcess(app);
  app.db.close();
});

const proposals = async () => (await listProposals(app.db, { kind: "wiki.promote", limit: 50 })).entries;
const decide = (p: Proposal, action: ProposalAction, userId: string) =>
  decideProposal(app, { userId, runId: null }, p.ref, { action, version: p.version });

async function log(id: string, slug: string, query: string, action: "opened" | "cited" | "none", days = 1, space = "personal") {
  const ref = `page:${space}/${slug}`;
  await run(app.db, `insert into search_log(id, at, run_id, user_id, purpose, query, query_hash, results, opened, cited)
    values(?,?,?,'owner','answer',?,?,?,?,?)`, id, new Date(night - days * day).toISOString(), id, query, query,
    JSON.stringify([{ kind: "page", ref, space }]), JSON.stringify(action === "opened" ? [ref] : []), JSON.stringify(action === "cited" ? [ref] : []));
}

it("夜间任务按阅读量提议，手工补充后采纳，旧地址和版本可读，重建索引后也只搜到一页，撤销恢复", async () => {
  const space = "project-a";
  await createSpace(app, { id: space, name: "项目 A" });
  await createUser(app, { id: "lead", name: "小林" });
  await addMember(app, space, "lead", "manager");
  const old = await writePage(app, space, "guide/old", { meta: { title: "差旅报销办理流程", aliases: ["first"] },
    body: "## 办理\n差旅报销需提供原件。\n## 例外\n遗失后补交说明。\n```\n## 示例注释\n```" });
  const version = (await pageContext(app, space, old.slug, { history: true })).history[0].hash;
  vi.setSystemTime(night + 1000);
  const keep = await writePage(app, space, "guide/main", { meta: { title: "差旅报销办理流程图", aliases: ["current"] }, body: "## 办理\n差旅报销先填表。" }, { commit: false });
  await writePage(app, space, "index", { meta: { title: "目录" }, body: "[[first]] 和 [[guide/main]]" }, { commit: false });
  await run(app.db, "insert into page_reads(space_id,slug,day,n) values(?,?,?,?)", space, keep.slug, new Date(night).toISOString().slice(0, 10), 4);
  const hits = async () => (await search(app, "差旅报销", { userId: "lead", spaces: [space], types: ["page"], routes: { vector: false, asks: false }, rerank: false })).map(h => h.path).sort();
  expect(await hits()).toEqual([keep.slug, old.slug]);
  await ensureDefaultSchedules(app);
  expect(await triggerSchedule(app, "wiki-resolve")).toBe(true);
  await vi.waitFor(async () => expect(await proposals()).toHaveLength(1));
  expect(await all(app.db, "select kind from runs")).toEqual([]);
  const [p] = await proposals();
  expect(p).toMatchObject({ state: "pending", origin: { type: "host" }, decision: { action: "space.manage", spaceId: space },
    change: { action: "merge", keep: keep.slug, merge: old.slug, headings: ["例外"], reason: expect.stringContaining("标题相似度") } });
  const detail = await readProposalDetail(app, { userId: "lead", runId: null }, p.ref);
  expect(detail.diff[0].after).toContain("例外");
  expect(detail.actions).toEqual(["adopt", "reject"]);
  await expect(decide(p, "adopt", "owner")).rejects.toMatchObject({ status: 403 });
  await expect(submitProposal(app, owner, { kind: p.ref.kind, input: p.change })).rejects.toMatchObject({ name: "ZodError" });
  const edited = await writePage(app, space, keep.slug, { meta: keep.meta, body: keep.body + "先补充发票要求。" }, { base: keep.revision });
  const applied = await decide(p, "adopt", "lead");
  expect(applied).toMatchObject({ state: "applied", resultRefs: [`page:${keep.id}`] });
  const reader = { userId: (await createUser(app, { id: "reader", name: "小王" })).id, runId: null };
  await addMember(app, space, reader.userId);
  expect((await readProposalDetail(app, reader, p.ref)).proposal.state).toBe("applied");
  const at = new Date().toISOString();
  await run(app.db, `insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by,updated_at)
    values(?,'wiki.view','space',?,'deny',?,'owner',?)`, reader.userId, space, at, at);
  await expect(readProposalDetail(app, reader, p.ref)).rejects.toMatchObject({ status: 404 });
  await syncWiki(app, space);
  for (const slug of [old.slug, "first", "current"]) expect(await readPage(app, space, slug)).toMatchObject({ slug: keep.slug, body: edited.body });
  expect((await pageContext(app, space, "index")).missingLinks).toEqual([]);
  expect((await pageVersion(app, space, old.slug, version)).body).toBe(old.body);
  expect(await hits()).toEqual([keep.slug]);
  expect((await decide(applied, "undo", "lead")).state).toBe("withdrawn");
  expect(await readPage(app, space, "first")).toMatchObject({ slug: old.slug, meta: old.meta, body: old.body });
  expect(await readPage(app, space, "current")).toMatchObject({ slug: keep.slug, meta: edited.meta, body: edited.body });
  expect((await pageContext(app, space, old.slug)).backlinks.map(b => b.slug)).toEqual(["index"]);
  expect(await one(app.db, "select created_at from pages where id = ?", old.id)).toEqual({ created_at: new Date(night).toISOString() });
  expect(await hits()).toEqual([keep.slug, old.slug]);
});

it("同空间问法命中未返回页，另一页在该次结果中被打开或引用才提议", async () => {
  const ask = "车票丢失如何补办";
  const put = (slug: string, title: string, asks: string[] = []) =>
    writePage(app, "personal", slug, { meta: { title, asks }, body: title }, { commit: false });
  await put("lost", "凭证遗失", [ask]);
  await put("used", "出行须知");
  await put("other", "合同续期");
  await put("seen", "纸质凭据", [ask]);
  await log("returned", "seen", "凭据", "none");
  await log("before", "lost", ask, "opened", 31);
  await log("unrelated", "used", "天气预报", "opened");
  await log("unused", "used", ask, "none");
  await log("expired", "used", ask, "cited", 31);
  await log("elsewhere", "used", ask, "opened", 1, "other");
  await proposePageMerges(app);
  expect(await proposals()).toEqual([]);
  await log("open", "used", ask, "opened");
  await log("cite", "used", ask, "cited");
  await proposePageMerges(app);
  expect(await proposals()).toHaveLength(1);
  const [p] = await proposals();
  expect(p.change).toMatchObject({ keep: "used", merge: "lost", reason: expect.stringMatching(/车票[\s\S]*打开|车票[\s\S]*引用/) });
  expect(p.decision).toEqual({ action: "space.manage", spaceId: "personal" });
  expect((await decide(p, "adopt", owner.userId)).state).toBe("applied");
});

it("正文相近且使用一样多时留早建的页，否决后即使阅读量反转也不再提", async () => {
  const body = "交付前先确认验收人，再逐项核对验收范围和完成日期。";
  await writePage(app, "personal", "z", { meta: { title: "交付规则" }, body }, { commit: false });
  vi.setSystemTime(night + 1000);
  await writePage(app, "personal", "a", { meta: { title: "完成条件" }, body: "## 准备\n" + body + "记录结果。" }, { commit: false });
  await proposePageMerges(app);
  const [p] = await proposals();
  expect(p.change).toMatchObject({ keep: "z", merge: "a", reason: expect.stringContaining("正文相似度") });
  await decide(p, "reject", owner.userId);
  vi.setSystemTime(night + day);
  await log("used", "a", "完成条件", "cited");
  await proposePageMerges(app);
  expect((await proposals()).map(p => p.state)).toEqual(["rejected"]);
  expect(await listPages(app, "personal")).toHaveLength(2);
});

it("放到过期没人决定的，和否决一样不再提同一对", async () => {
  for (const slug of ["z", "a"]) await writePage(app, "personal", slug, { meta: { title: "交付规则" }, body: "先确认验收人。" }, { commit: false });
  await proposePageMerges(app);
  expect(await sweepProposals(app, night + 13 * day)).toMatchObject({ reminded: 1 });
  expect(await sweepProposals(app, night + 15.1 * day)).toMatchObject({ expired: 1 });
  vi.setSystemTime(night + 16 * day);
  await proposePageMerges(app);
  expect((await proposals()).map(p => p.state)).toEqual(["expired"]);
});

it("连续合并后先撤销第一对，旧别名仍跟原页，过时的引用仍需核对", async () => {
  const space = "personal";
  const doc = (text: string) => upsertSource(app, { spaceId: space, kind: "doc", uri: "travel.md", title: "差旅制度", text });
  const ref = await doc("出差前需报备。");
  const title = "出差前的准备";
  for (const [slug, body] of [["c", "确认目的地。"], ["b", "详见 [[former]]。"], ["a", `[制度](src:${ref.id}#L1)`]]) {
    await writePage(app, space, slug, { meta: { title, aliases: slug === "a" ? ["former"] : [] }, body }, { commit: false });
    vi.setSystemTime(Date.now() + 1000);
  }
  await proposePageMerges(app);
  const pair = async (merge: string, keep: string) => (await proposals()).find(p => {
    const change = p.change as { merge: string; keep: string };
    return change.merge === merge && change.keep === keep;
  })!;
  const first = await decide(await pair("a", "b"), "adopt", owner.userId);
  expect((await pageContext(app, space, "b")).missingLinks).toEqual([]);
  const second = await decide(await pair("b", "c"), "adopt", owner.userId);
  expect(await resolveSlug(app, space, "former")).toBe("c");
  await expect(decide(await pair("a", "c"), "adopt", owner.userId)).rejects.toMatchObject({ status: 409 });
  await doc("出差前需提交申请。");
  await decide(first, "undo", owner.userId);
  await decide(second, "undo", owner.userId);
  await syncWiki(app, space);
  expect(await resolveSlug(app, space, "former")).toBe("a");
  expect((await pageContext(app, space, "a")).sources[0].stale).toBe(true);
  expect((await pageContext(app, space, "a")).backlinks.map(b => b.slug)).toEqual(["b"]);
});

it("每天每空间最多三对，重复触发不加量，第二晚再提剩余各一对", async () => {
  const member = await createUser(app, { id: "reader", name: "小王" });
  const own = personalSpaceId(member.id);
  const spaces = ["personal", own];
  for (const space of spaces) for (const title of ["差旅报销", "假期申请", "快递签收", "资料归档"]) {
    for (const slug of [title, title + "二"]) await writePage(app, space, slug, { meta: { title }, body: title }, { commit: false });
  }
  await proposePageMerges(app);
  await proposePageMerges(app);
  expect(await proposals()).toHaveLength(6);
  const privateProposal = (await proposals()).find(p => p.origin.userId === member.id)!;
  await expect(decide(privateProposal, "adopt", "owner")).rejects.toMatchObject({ status: 404 });
  vi.setSystemTime(night + day);
  await proposePageMerges(app);
  for (const space of spaces) expect((await listProposals(app.db, { space, kind: "wiki.promote", limit: 10 })).entries).toHaveLength(4);
});

it("目录、工作近况、人物卡、案例和插件页均不参与，两类检索证据也只比较知识页", async () => {
  registerProcessHooks(manifestSchema.parse({ id: "demo", name: "示例", permissions: { wikiPageKind: true } }), unregister)
    .wikiPageKind({ kind: "manual", label: "手册", describe: "操作说明", template: "## 操作" });
  for (const [slug, kind] of [["guide", "guide"], ["index", "page"], ["guide/index", "page"], ["dir", "index"],
    ["state/work", "topic"], ["people/wang", "page"], ["lin", "person"], ["cases/errors", "page"], ["refund", "case"], ["tools", "manual"]]) {
    await writePage(app, "personal", slug, { meta: { title: "差旅报销", kind }, body: "先交申请，再附上行程凭证。" }, { commit: false });
    if (kind !== "guide") await log(slug, slug, "差旅报销", "opened");
  }
  await proposePageMerges(app);
  expect(await proposals()).toEqual([]);
});
