import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "../../../../src/main.ts";
import { one, run } from "../../../../src/core/db.ts";
import { createSpace, updateSpace } from "../../../../src/core/spaces.ts";
import { writingQueue } from "../../../../src/context/wiki/distill/queue.ts";
import { distillStats, nextBatch, nominate, scheduleDistill } from "../../../../src/context/wiki/distill.ts";
import { HOLDS } from "../../../../src/context/wiki/distill/held.ts";
import { decideNomination, type NominationKind } from "../../../../src/context/wiki/distill/nominations.ts";
import { setAttention } from "../../../../src/context/sources/intake/attention.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { runCoverage } from "../../../../src/context/wiki/coverage.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { testApp } from "../../../helpers.ts";

const DAY = 86400_000;
let app: Awaited<ReturnType<typeof testApp>>;
const writing = () => app.config.wiki.distill.writing;
beforeEach(async () => {
  app = await testApp();
  await createSpace(app, { id: "shop", name: "示例商城" });
  // 已经有页面的空间照常写，不用先定提纲。
  for (const space of ["shop", "personal"]) await writePage(app, space, "about", { meta: { title: "关于", summary: "" }, body: "示例空间的说明。" }, { actor: "user" });
});
afterEach(async () => { await new Promise<void>(r => setImmediate(r)); app.db.close(); });

const made = async (kind: "ingest" | "ask" | "outcome-review", spaceId: string, input = {}) => (await createRun(app, { userId: "owner", kind, spaceId, title: kind, input })).id;
/** 读材料时提的是推测来的，回答时提的是有人问过的。 */
const propose = async (conclusion: string, o: { space?: string; by?: "ingest" | "ask" | "outcome-review"; kind?: NominationKind; target?: string; refs?: string[]; detail?: string } = {}) => (await nominate(app, {
  userId: "owner", origin: "run", runId: await made(o.by ?? "ingest", o.space ?? "shop"), space: o.space ?? "shop", kind: o.kind ?? "knowledge", conclusion, detail: o.detail ?? "写成一页。", target: o.target, refs: o.refs,
})).id;
const search = async (query: string, space: string) => run(app.db, "insert into search_log(id,at,run_id,user_id,purpose,query,query_hash,results,opened) values(?,?,?,'owner','answer',?,?,'[]','[]')",
  `${query}-${space}`, new Date().toISOString(), await made("ask", space), query, query);
const line = async () => new Set((await nextBatch(app, Date.now() + 3 * DAY))?.ids ?? []);
it("巡检只在符合排队条件时计时，按设置暂缓、重排和转空间都不能继承旧起点", async () => {
  const id = await propose("延迟退款按原渠道退回");
  await createSpace(app, { id: "fresh", name: "新商店" });
  const draft = await propose("发货后换地址", { space: "fresh", by: "ask" });
  const t = Date.now(), after = t + 3 * DAY;
  const view = (when: number) => writingQueue(app, { spaces: null }, when);
  const stamp = async () => (await one<{ ready_since: string | null }>(app.db, "select ready_since from distill_nominations where id = ?", id))?.ready_since;
  expect(await view(t)).toContainEqual(expect.objectContaining({ state: "collecting", n: expect.objectContaining({ id }) }));
  expect(await view(after)).toContainEqual(expect.objectContaining({ state: "outline", n: expect.objectContaining({ id: draft }) }));
  expect(await stamp()).toBeNull();
  // 占住唯一并发名额，巡检仍应观察到可排队，查看报表时不写入。
  writing().parallel = 1;
  await createRun(app, { userId: "owner", kind: "distill", spaceId: "shop", title: "在写", input: { group: "page", ids: [] } });
  await scheduleDistill(app, after);
  expect(await stamp()).toBe(new Date(after).toISOString());
  await scheduleDistill(app, after + 900);
  expect((await view(after + 1000)).find(r => r.n.id === id)?.since).toBe(new Date(after).toISOString());
  writing().askedOnly = true;
  expect((await view(after + 1500)).find(r => r.n.id === id)?.state).toBe("held");
  expect(await stamp()).toBeTruthy();
  await scheduleDistill(app, after + 1800);
  expect(await stamp()).toBeNull();
  writing().askedOnly = false;
  await scheduleDistill(app, after + 1900);
  expect(await stamp()).toBe(new Date(after + 1900).toISOString());
  app.config.wiki.autoWrite = false;
  await scheduleDistill(app, after + 2000);
  expect((await view(after + 2100)).find(r => r.n.id === id)?.state).toBe("held");
  expect(await stamp()).toBeNull();
  app.config.wiki.autoWrite = true;
  await scheduleDistill(app, after + 2500);
  await decideNomination(app, id, { status: "pending", space: "personal", wait: true });
  expect(await stamp()).toBeNull();
  expect(await writingQueue(app, { spaces: ["shop"] })).toEqual([]);
});

const waits = async () => (await distillStats(app, { from: "2000", to: "3000", spaces: null })).waits;

describe("页面提名先等着", () => {
  it("只关闭本空间自动补写，空库不自动起草，明确点名和其他空间仍能写", async () => {
    await createSpace(app, { id: "repo", name: "示例仓库", kind: "repo" });
    for (const id of ["shop", "repo"]) await updateSpace(app, id, { settings: { wikiAutoWrite: false } });
    const page = await propose("订单退款流程", { by: "ask" });
    const issue = await propose("安装出现报错如何处理", { space: "repo", by: "ask", kind: "case" });
    expect(await waits()).toEqual(new Map([[page, HOLDS.manual], [issue, HOLDS.manual]]));
    expect(await line()).toEqual(new Set());
    expect((await scheduleDistill(app, Date.now() + 3 * DAY)).some(r => r.kind === "wiki-plan")).toBe(false);
    const other = await propose("个人差旅提醒", { by: "ask", space: "personal" });
    expect(await line()).toEqual(new Set([other]));
    await run(app.db, "update distill_nominations set status='rejected' where id=?", other);
    await decideNomination(app, page, { status: "pending", note: "核实后写这一条" });
    expect(await line()).toEqual(new Set([page]));
    await updateSpace(app, "repo", { settings: { wikiAutoWrite: true } });
    expect((await waits()).get(issue)).toBe("等这个空间的目录提纲");
  });

  it("只写有人问过的：推测来的（包括读文档读到的案例）等到有人问，真处理过的、回答时提的、本人让写的、最近有人看的页照写", async () => {
    const guess = await propose("退款到账时间按渠道区分");
    const asked = await propose("优惠券叠加规则", { by: "ask" });
    const troubled = await propose("下单报 1024 先查库存锁", { kind: "case", by: "outcome-review" });
    const read = await propose("去年大促库存超卖的复盘", { kind: "case" });
    const wanted = await propose("发票抬头怎么改");
    const edit = await propose("关于页补上营业时间", { target: "page:shop/about" });
    expect(await line()).toEqual(new Set([guess, asked, troubled, read, wanted, edit]));

    writing().askedOnly = true;
    expect(await line()).toEqual(new Set([asked, troubled]));
    expect(await waits()).toEqual(new Map([[guess, HOLDS.unasked], [read, HOLDS.unasked], [wanted, HOLDS.unasked], [edit, HOLDS.unasked]]));

    await decideNomination(app, wanted, { status: "pending", note: "先写这条" });
    await run(app.db, "insert into page_reads(space_id,slug,day,n) values('shop','about',?,1)", new Date().toISOString().slice(0, 10));
    expect(await line()).toEqual(new Set([asked, troubled, wanted, edit]));

    // 只换空间的不算本人让写，照旧等着。
    await createSpace(app, { id: "mall", name: "另一个空间" });
    expect(await decideNomination(app, guess, { status: "pending", space: "mall", wait: true })).toMatchObject({ space_id: "mall", note: "" });
    expect((await waits()).get(guess)).toBe(HOLDS.unasked);
    await decideNomination(app, guess, { status: "pending", space: "shop", wait: true });

    // 只对上一两个词的不算；同事在自己的对话里问到，算。
    await search("退款", "shop");
    expect(await line()).not.toContain(guess);
    await search("退款到账时间", "personal");
    expect(await line()).toContain(guess);
  });

  it("个人空间不写页面：经验照记，本人让写的照写，夜里也不补写", async () => {
    const page = await propose("自己整理的部署步骤", { space: "personal", by: "ask" });
    const habit = await propose("发版前先看灰度报警", { space: "personal", by: "ask", kind: "experience" });
    await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "https://tenant.larkoffice.com/docx/mine", title: "部署步骤", text: "先灰度，再全量。" });
    await run(app.db, "update sources set attention='focus', attention_by='owner'");
    writing().personal = false;
    expect(await line()).toEqual(new Set([habit]));
    expect(await waits()).toEqual(new Map([[page, HOLDS.personal]]));
    expect(await runCoverage(app, { nightly: true })).toEqual([]);
    await decideNomination(app, page, { status: "pending" });
    await run(app.db, "update distill_nominations set status='rejected' where id=?", habit);
    expect(await line()).toEqual(new Set([page]));
    writing().personal = true;
    expect((await runCoverage(app, { nightly: true })).map(r => r.spaceId)).toEqual(["personal"]);
  });
});

describe("从个人空间换到团队空间", () => {
  const doc = async (spaceId: string, name: string, text: string) => (await upsertSource(app, { spaceId, kind: "doc", uri: `https://tenant.larkoffice.com/docx/${name}`, title: name, text })).id;

  it("团队有同一篇的换成那一篇，只在个人空间的不带过去，能指定补进哪一页", async () => {
    const mine = await doc("personal", "rules", "第一行\n第二行"), shared = await doc("shop", "rules", "第一行\n第二行");
    const old = await doc("personal", "steps", "旧的一行"), newer = await doc("shop", "steps", "新的第一行\n新的第二行");
    const secret = await doc("personal", "notes", "自己的记录"), hidden = await doc("personal", "gone", "收起的"), gone = await doc("shop", "gone", "收起的");
    await setAttention(app, [gone], "ignore", "owner");
    const id = await propose("退货运费谁来付", { space: "personal", by: "ask", refs: [`src:${mine}#L1-L2`, `src:${old}#L1`, `src:${secret}#L1`, `src:${hidden}`],
      detail: `[规则](src:${mine}#L1-L2) [步骤](src:${old}#L1)，[我记的](src:${secret}#L1)，另见 src:${secret}#L1 和 ${mine} L1-2` });
    const n = await decideNomination(app, id, { status: "pending", space: "shop", page: "about" });
    expect(n).toMatchObject({ space_id: "shop", status: "pending", target: "page:shop/about", origin_space: null, existing: "{}" });
    // 提名那次对话在个人空间，也不带：带着它，写作就能读整个个人空间。
    expect(JSON.parse(n!.refs)).toEqual([`src:${shared}#L1-L2`, `src:${newer}`]);
    expect(n!.detail).toContain(`[规则](src:${shared}#L1-L2) [步骤](src:${newer})，我记的，另见 （个人空间的材料） 和 ${shared} L1-2`);
    expect(n!.detail).toContain("只写留下的依据能证明的");
    for (const own of [mine, old, secret, hidden]) expect(n!.detail + n!.refs).not.toContain(own);
  });

  it("依据都只在个人空间的不换，说清为什么", async () => {
    const secret = await doc("personal", "notes", "自己的记录");
    const id = await propose("只有我记过的结论", { space: "personal", by: "ask", refs: [`src:${secret}#L1`] });
    await expect(() => decideNomination(app, id, { status: "pending", space: "shop" })).rejects.toThrow("依据都只在个人空间");
    expect(await one(app.db, "select space_id, status from distill_nominations where id=?", id)).toEqual({ space_id: "personal", status: "pending" });
    await expect(() => decideNomination(app, id, { status: "pending", page: "nope" })).rejects.toThrow("没有页面 nope");
  });
});
