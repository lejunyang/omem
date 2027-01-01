import { seqFind, seqMap } from "../../../../src/core/seq.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../../../../src/main.ts";
import { callTool, issueToolToken, revokeToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import type { App } from "../../../../src/core/app.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { all, run } from "../../../../src/core/db.ts";
import { createSpace, updateSpace } from "../../../../src/core/spaces.ts";
import * as distill from "../../../../src/context/wiki/distill.ts";
import { decideNomination } from "../../../../src/context/wiki/distill/nominations.ts";
import { listSections, saveSection, sectionBase } from "../../../../src/context/wiki/outline/sections.ts";
import { pagesWait } from "../../../../src/context/wiki/outline/state.ts";
import { applyOutlineSet } from "../../../../src/context/wiki/outline/templates.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import { __testHandlers as handlers, createRun, getRun } from "../../../../src/kernel/agent/run/runs.ts";
import { answerAsk, getAsk, listAsks } from "../../../../src/kernel/asks/asks.ts";
import { PROPOSAL_ASK } from "../../../../src/kernel/proposals/asks.ts";
import { insightRecords, insights } from "../../../../src/loops/insights/insights.ts";
import { enableDefinitions, testApp } from "../../../helpers.ts";

// 沉淀的页面提名遇到还没有提纲、也没有页面的空间。假的规划角色只交提纲。
vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });
const section = (id: string, name: string) => ({ id, name, answers: `${name}怎么查`, when: name, kind: "guide", folder: id, body: "## 现象\n\n（写原话）",
  pages: [1, 2].map(n => ({ slug: `${id}/${n}`, title: `${name}${n}`, who: "值班的人" })) });
vi.spyOn(runner, "runRole").mockImplementation(async (app, input) => {
  const token = issueToolToken({ userId: "owner", runId: input.runId, actor: "agent", role: input.role, spaceId: input.spaceId!, spaces: [input.spaceId!], tools: null });
  try { expect(await callTool((await toolContextForToken(app, token))!, "submit_outline", { sections: [section("cases", "排查案例"), section("rules", "退款规则"), section("sop", "处理步骤")] })).not.toMatchObject({ isError: true }); }
  finally { await revokeToolToken(token); }
  return { text: "好了", profileId: "fake", agent: "fake", ai: { profile: "fake" } } as never;
});

const DAY = 86400_000;
let app: App;
beforeEach(async () => {
  app = await testApp();
  app.baseUrl = "http://127.0.0.1:1";
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "strong", transport: "acp", command: process.execPath, model: "model-x" })];
  app.config.agents.default = "strong";
  await createSpace(app, { id: "shop", name: "示例商城" });
});
afterEach(async () => { app.db.close(); await new Promise<void>(r => setImmediate(r)); });

const nominate = (space: string, kind: "knowledge" | "data", ...conclusions: string[]) => seqMap(conclusions, async conclusion => {
  const from = await createRun(app, { userId: "owner", kind: "ask", spaceId: space, title: conclusion });
  await run(app.db, "update runs set status = 'done' where id = ?", from.id);
  return (await distill.nominate(app, { userId: "owner", origin: "run", runId: from.id, space, kind, conclusion, ...(kind === "data" ? { object: conclusion } : {}) })).id;
});
const three = (space: string) => nominate(space, "knowledge", "退款三个工作日到账", "发票在订单页申请", "库存每晚核对一次");
const work = async (id: string) => {
  await run(app.db, "update runs set status = 'running' where id = ?", id);
  const output = await handlers.get((await getRun(app, id)).kind)!({ app, run: await getRun(app, id), signal: new AbortController().signal, event: () => {}, output: () => {} } as never);
  await run(app.db, "update runs set status = 'done', output = ? where id = ?", JSON.stringify({ ...(await getRun(app, id)).output, ...(output as object) }), id);
};
/** 已经起了的沉淀批次都写完了。 */
const distilled = async () => {
  await run(app.db, "update runs set status = 'done' where kind = 'distill'");
  await run(app.db, "update distill_nominations set status = 'written' where batch_run is not null");
};
const runs = (kind: string, space = "shop") => all<{ id: string; input: string }>(app.db, "select id, input from runs where kind = ? and space_id = ?", kind, space);
const proposal = async () => (await seqFind(await listAsks(app, { status: "pending" }), async a => (await getAsk(app, a.id)).handler === PROPOSAL_ASK))!;

it("新空间的页面提名先等提纲：起一次规划，不重复起；别的空间照常轮到；提纲拒绝后照常写", async () => {
  await createSpace(app, { id: "depot", name: "示例仓库" });
  await writePage(app, "depot", "about", { meta: { title: "关于", summary: "" }, body: "示例。" }, { actor: "user" });
  const ids = await three("shop"), other = await three("depot");
  // 关掉自动写 Wiki：提纲和写作都不起，提名留着。
  app.config.wiki.autoWrite = false;
  expect(await distill.scheduleDistill(app)).toEqual([]);
  app.config.wiki.autoWrite = true;
  const started = await distill.scheduleDistill(app);
  expect(started.map(r => [r.kind, r.spaceId])).toEqual([["wiki-plan", "shop"], ["distill", "depot"]]);
  expect(JSON.parse((await runs("wiki-plan"))[0].input)).toMatchObject({ auto: true });
  expect((started[1].input as { ids: string[] }).ids.sort()).toEqual(other.sort());
  expect(await distill.scheduleDistill(app)).toEqual([]);

  await distilled();
  await work(started[0].id);
  expect(await pagesWait(app, "shop")).toBe("decide");
  // 等人决定期间不写，过了一天也不再起第二次。
  expect(await distill.scheduleDistill(app, Date.now() + 2 * DAY)).toEqual([]);
  expect(await runs("wiki-plan")).toHaveLength(1);
  await answerAsk(app, (await proposal()).id, { choice: 1, by: "owner" });
  expect(await distill.nextBatch(app)).toMatchObject({ space: "shop", group: "page", ids: expect.arrayContaining(ids) });
});

it("起草没成时第二天再起一次。只有开了口径栏目的空间能派写口径", async () => {
  await three("shop");
  const leads = await nominate("shop", "data", "orders", "refunds", "stocks");
  await createSpace(app, { id: "depot", name: "示例仓库" });
  await enableDefinitions(app, "depot");
  const ready = await nominate("depot", "data", "orders", "refunds", "stocks");
  const started = await distill.scheduleDistill(app);
  expect(started.map(r => [r.kind, r.spaceId, r.input.group])).toEqual([["wiki-plan", "shop", undefined], ["distill", "depot", "data"]]);
  expect(started[1].input.ids).toEqual(expect.arrayContaining(ready));
  expect(await all(app.db, "select id from distill_nominations where status='owner'")).toEqual(expect.arrayContaining(leads.map(id => ({ id }))));
  await run(app.db, "update runs set status = 'failed' where kind = 'wiki-plan'");
  await distilled();
  expect(await distill.scheduleDistill(app, Date.now() + DAY / 2)).toEqual([]);
  expect((await distill.scheduleDistill(app, Date.now() + DAY + 1000)).map(r => r.kind)).toEqual(["wiki-plan"]);
});

it("新开或重开口径栏目后可让原线索继续写，普通页面仍等样张", async () => {
  const ids = await nominate("shop", "data", "orders", "refunds", "stocks");
  expect(await distill.scheduleDistill(app)).toEqual([]);
  const resume = (id: string) => decideNomination(app, id, { status: "pending" });
  await expect(resume(ids[0])).rejects.toMatchObject({ status: 409 });
  await enableDefinitions(app, "shop");
  await three("shop");
  await seqMap(ids, resume);
  expect(await distill.nextBatch(app)).toMatchObject({ group: "data", ids: expect.arrayContaining(ids) });
  const [section] = listSections(app, "shop");
  const off = await saveSection(app, "shop", section.id, { contents: null }, "owner", sectionBase(section));
  expect(await distill.scheduleDistill(app)).toEqual([]);
  await expect(resume(ids[0])).rejects.toMatchObject({ status: 409 });
  await saveSection(app, "shop", section.id, { contents: [{ kind: "definitions" }] }, "owner", sectionBase(off));
  await seqMap(ids, resume);
  expect(await pagesWait(app, "shop")).toBe("samples");
  expect(await distill.scheduleDistill(app)).toMatchObject([{ kind: "distill", input: { group: "data", ids: expect.arrayContaining(ids) } }]);
  expect(await runs("wiki-plan")).toHaveLength(0);
});

it("提纲采纳后等样张确认；没到期的提名不起规划；等着的提名放再久也不过期", async () => {
  await nominate("shop", "knowledge", "退款三个工作日到账");
  expect(await distill.scheduleDistill(app)).toEqual([]);
  await run(app.db, "update distill_nominations set created_at = ?", new Date(Date.now() - 40 * DAY).toISOString());
  const [plan] = await distill.scheduleDistill(app);
  await work(plan.id);
  await answerAsk(app, (await proposal()).id, { choice: 0, by: "owner" });
  expect(await runs("wiki-write")).toHaveLength(3);
  expect(await pagesWait(app, "shop")).toBe("samples");
  await run(app.db, "update runs set status = 'done' where kind = 'wiki-write'");
  expect(await distill.scheduleDistill(app)).toEqual([]);
  expect(await all(app.db, "select status from distill_nominations")).toEqual([{ status: "pending" }]);
});

it("关了自动整理的空间照常写，不起提纲；套用了模板、还没规划过的空间等样张", async () => {
  await three("shop");
  await updateSpace(app, "shop", { settings: { autoOrganize: false } });
  expect((await distill.scheduleDistill(app)).map(r => r.kind)).toEqual(["distill"]);
  await createSpace(app, { id: "desk", name: "示例客服" });
  await applyOutlineSet(app, "desk", "团队项目", "owner");
  await three("desk");
  await distilled();
  expect(await distill.scheduleDistill(app)).toEqual([]);
  expect(await pagesWait(app, "desk")).toBe("samples");
});

it("数据页的提名明细写明在等什么", async () => {
  await three("shop");
  await nominate("shop", "data", "还没有归属的线索");
  await createSpace(app, { id: "depot", name: "示例仓库" });
  await enableDefinitions(app, "depot");
  await nominate("depot", "data", "orders");
  const day = (n: number) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10), period = { from: day(-1), to: day(1) };
  expect((await insights(app, "owner", period)).sections.find(s => s.id === "distill")!.metrics.find(m => m.key === "distill:pending")).toMatchObject({ value: 4, note: "其中 3 条要写成页面的先等着：等这个空间的目录提纲 3 条。明细里写了每条在等什么。" });
  expect((await insightRecords(app, "owner", period, "distill:nominated")).records.map(r => r.label)).toContain("数据口径 · 搁着 · 待核实的数据口径");
  expect((await insightRecords(app, "owner", period, "distill:pending")).records.map(r => r.label).sort()).toEqual([
    "数据口径 · 待写 · orders", ...["发票在订单页申请", "库存每晚核对一次", "退款三个工作日到账"].map(c => `知识点 · 待写（等这个空间的目录提纲） · ${c}`)]);
});
