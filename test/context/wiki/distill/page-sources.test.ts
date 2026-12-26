import * as queries from "../../../../src/core/db.ts";
import { seqEach, seqMap } from "../../../../src/core/seq.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../../../../src/main.ts";
import { all, run } from "../../../../src/core/db.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { createApiToken, createUser } from "../../../../src/core/users.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { runCoverage } from "../../../../src/context/wiki/coverage.ts";
import { nextBatch, nominate, startBatch } from "../../../../src/context/wiki/distill.ts";
import { decideNomination } from "../../../../src/context/wiki/distill/nominations.ts";
import { HOLD_DAYS, keepPageSource, MIN_PAGES, pageSources, reviewPageSources } from "../../../../src/context/wiki/distill/page-sources.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { listEvolution } from "../../../../src/loops/improve/evolution.ts";
import { testApp } from "../../../helpers.ts";
import { queryPlan } from "../../../db-backends.ts";

const DAY = 86400_000;
const GUESS = "wiki-write/guess";
let app: Awaited<ReturnType<typeof testApp>>;
let start: number;
beforeEach(async () => {
  app = await testApp();
  start = Math.floor(Date.now() / DAY) * DAY + DAY / 2;
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  await createSpace(app, { id: "shop", name: "示例商城" });
  // 已经有页面的空间照常写，不用先定提纲。
  await writePage(app, "shop", "about", { meta: { title: "关于", summary: "" }, body: "示例空间的说明。" }, { actor: "user" });
  await run(app.db, "insert into runs(id,kind,created_at) values('writer','wiki-write',?)", new Date(start - 60 * DAY).toISOString());
});
afterEach(async () => { vi.useRealTimers(); await new Promise<void>(r => setImmediate(r)); app.db.close(); });

const at = (days: number) => vi.setSystemTime(start + days * DAY);
const written = (n: number, origin: "asked" | "guess", days = 40) => seqMap(Array.from({ length: n }), async (_, i) => {
  const slug = `${origin}-${days}-${i}`, when = new Date(start - days * DAY).toISOString();
  await run(app.db, "insert into pages(id,space_id,slug,title,body,hash,created_at,updated_at) values(?,'shop',?,?,'正文',?,?,?)", `shop/${slug}`, slug, slug, slug, when, when);
  await run(app.db, "insert into page_writes(space_id,slug,at,actor,run_id,origin) values('shop',?,?,'agent','writer',?)", slug, when, origin);
  return slug;
});
/** 写成后第二天有人读过、搜到过。 */
const used = (slugs: string[], days = 40) => seqEach(slugs, async slug => {
  const when = new Date(start - (days - 1) * DAY).toISOString();
  await run(app.db, "insert into page_reads(space_id,slug,day,n) values('shop',?,?,1)", slug, when.slice(0, 10));
  await run(app.db, "insert or ignore into search_seen(ref,space_id,first_at) values(?,'shop',?)", `page:shop/${slug}`, when);
});
const unused = (slugs: string[]) => seqEach(slugs, async slug => {
  await run(app.db, "delete from page_reads where slug=?", slug);
  await run(app.db, "delete from search_seen where ref=?", `page:shop/${slug}`);
});
const source = async (key = GUESS) => (await pageSources(app))!.sources.find(s => `${s.kind}/${s.origin}` === key)!;
/** 从第 from 天到第 to 天，每天凌晨算一次。 */
const review = async (from: number, to: number) => { for (let d = from; d <= to; d++) { at(d); await reviewPageSources(app); } };
const changes = () => all<{ action: string; target: string }>(app.db, "select action,target from audit_events where action like 'wiki.source.%' order by id");
/** 有人问过的都有人用，推测来的没人用，算到收紧。 */
async function tighten() {
  await used(await written(MIN_PAGES, "asked"));
  const slugs = await written(MIN_PAGES, "guess");
  await review(0, HOLD_DAYS);
  expect((await source()).tight).not.toBeNull();
  return slugs;
}

describe("各来源的新页面名额", () => {
  it("不满 20 页、不满 30 天的不动，写明还差多少", async () => {
    await used(await written(MIN_PAGES, "asked"));
    await written(MIN_PAGES - 1, "guess");
    await review(0, HOLD_DAYS + 1);
    expect(await source()).toMatchObject({ pages: MIN_PAGES - 1, need: { pages: 1 }, tight: null, turning: null });
    await written(1, "guess", 0); // 第 20 页从今天起算 30 天。
    await reviewPageSources(app);
    at(0);
    await reviewPageSources(app);
    expect(await source()).toMatchObject({ pages: MIN_PAGES - 1, need: { days: 30 }, tight: null });
    expect(await changes()).toEqual([]);
  });

  it("两样都不到平均的一半，连着 7 天才收紧；有一样够了就不收", async () => {
    await used(await written(MIN_PAGES, "asked"));
    const slugs = await written(MIN_PAGES, "guess");
    await review(0, HOLD_DAYS - 1);
    expect(await source()).toMatchObject({ tight: null, turning: new Date(start).toISOString() });
    await reviewPageSources(app); // 同一天再算一次不多算一天。
    expect((await source()).tight).toBeNull();
    await review(HOLD_DAYS, HOLD_DAYS);
    expect(await source()).toMatchObject({ pages: MIN_PAGES, found: 0, opened: 0, need: null, turning: null,
      tight: { since: new Date(start + HOLD_DAYS * DAY).toISOString(), why: expect.stringContaining("被搜到 0%、被打开 0%；全部来源平均是 50%、50%") } });
    expect(await changes()).toEqual([{ action: "wiki.source.tighten", target: GUESS }]);

    // 只有打开的不到一半，不算。
    await seqEach(slugs, slug => run(app.db, "insert into search_seen(ref,space_id,first_at) values(?,'shop',?)", `page:shop/${slug}`, new Date(start - 39 * DAY).toISOString()));
    await review(HOLD_DAYS + 1, HOLD_DAYS * 2 + 1);
    expect((await source()).tight).toBeNull();
  });

  it("回升也要连着 7 天才放开，中间翻回去就重新数，不来回跳", async () => {
    const slugs = await tighten(), half = slugs.slice(0, 10);
    await used(half);
    await review(HOLD_DAYS + 1, HOLD_DAYS + 4);
    expect(await source()).toMatchObject({ tight: expect.anything(), turning: expect.any(String) });
    await unused(half);
    await review(HOLD_DAYS + 5, HOLD_DAYS + 5);
    expect(await source()).toMatchObject({ tight: expect.anything(), turning: null });
    await used(half);
    await review(HOLD_DAYS + 6, HOLD_DAYS * 2 + 5);
    expect((await source()).tight).not.toBeNull();
    await review(HOLD_DAYS * 2 + 6, HOLD_DAYS * 2 + 6);
    expect(await source()).toMatchObject({ tight: null, turning: null });
    expect((await changes()).map(c => c.action)).toEqual(["wiki.source.tighten", "wiki.source.loosen"]);

    const feed = (await listEvolution(app)).entries.filter(e => e.object.type === "page-source");
    expect(feed.map(e => [e.by.key, e.effect.includes("一半"), e.actions])).toEqual([["background", false, []], ["background", true, []]]);
    expect(feed[1]).toMatchObject({ object: { name: "写 Wiki · 推测会用到" }, reason: expect.stringContaining("两样都不到一半") });
  });

  it("只看最近写的 100 页：以前没人用的多，新写的有人用就能放开", async () => {
    await used(await written(MIN_PAGES, "asked"));
    await written(150, "guess", 60);
    await review(0, HOLD_DAYS);
    expect(await source()).toMatchObject({ pages: 100, tight: expect.anything() });
    await used(await written(80, "guess"));
    await review(HOLD_DAYS + 1, HOLD_DAYS * 2 + 1);
    expect(await source()).toMatchObject({ pages: 100, opened: 80, tight: null });
  });

  it("有人问过的没人用也不收紧", async () => {
    await written(MIN_PAGES, "asked");
    await used(await written(MIN_PAGES, "guess"));
    await review(0, HOLD_DAYS + 1);
    expect(await source("wiki-write/asked")).toMatchObject({ opened: 0, tight: null, turning: null });
    expect(await changes()).toEqual([]);
    await expect(() => keepPageSource(app, "owner", "wiki-write/asked", true)).rejects.toThrow("本来就不收紧");
  });

  it("本人选了不要收紧就立刻放开、以后也不收，改回来重新看满 7 天", async () => {
    await tighten();
    at(HOLD_DAYS + 0.5);
    expect((await keepPageSource(app, "owner", GUESS, true)).sources.find(s => s.origin === "guess")).toMatchObject({ keep: true, tight: null });
    await review(HOLD_DAYS + 1, HOLD_DAYS * 3);
    expect(await source()).toMatchObject({ keep: true, tight: null });
    const [entry] = (await listEvolution(app)).entries.filter(e => e.object.type === "page-source");
    expect(entry).toMatchObject({ by: { key: "owner" }, reason: "你选了不要收紧" });

    await keepPageSource(app, "owner", GUESS, false);
    await review(HOLD_DAYS * 3 + 1, HOLD_DAYS * 4);
    expect((await source()).tight).toBeNull();
    await review(HOLD_DAYS * 4 + 1, HOLD_DAYS * 4 + 1);
    expect((await source()).tight).not.toBeNull();
    await expect(() => keepPageSource(app, "owner", "dream/guess", true)).rejects.toThrow("没有这个来源");
  });

  it("统计走索引，不整表扫写入、阅读和检索记录", async () => {
    await used(await written(3, "guess"));
    const many = vi.spyOn(queries, "all"), other = vi.spyOn(queries, "iterate");
    await reviewPageSources(app);
    const sql = [...many.mock.calls, ...other.mock.calls].filter(([db]) => db === app.db).map(([, sql]) => sql);
    many.mockRestore(); other.mockRestore();
    const pages = await queryPlan(app.db, sql.find(q => q.includes("with paths"))!, []);
    const log = await queryPlan(app.db, sql.find(q => q.includes("from search_log"))!, [new Date(start).toISOString()]);
    if (pages.sqlite === null) return;
    expect(pages.sqlite).toMatch(/SEARCH w USING/);
    expect(pages.sqlite).toMatch(/SEARCH d USING/);
    expect(pages.sqlite).toMatch(/SEARCH h USING/);
    expect(pages.sqlite).not.toMatch(/SCAN (w|d|h|r)\b/);
    expect(log.sqlite).toMatch(/search_log_at/);
  });
});

describe("收紧以后", () => {
  const of = async (kind: string) => (await createRun(app, { kind: kind as "ingest", userId: "owner", spaceId: "shop", title: "项目 A" })).id;
  /** 一条新页面的提名；guess 是后台整理时推测的，asked 是回答时提的。 */
  const propose = async (what: string, origin: "asked" | "guess", more: object = {}) => (await nominate(app, {
    userId: "owner", runId: origin === "guess" ? await of("ingest") : await of("ask"), origin: "run", kind: "knowledge", conclusion: what, ...more,
  })).id;
  const search = async (query: string) => run(app.db, "insert into search_log(id,at,run_id,user_id,purpose,query,query_hash,results,opened) values(?,?,?,'owner','answer',?,?,'[]','[]')",
    `${query}-${Math.random()}`, new Date().toISOString(), await of("ask"), query, query);

  it("它提名的新页面排到最后，有人问过的、改已有页面的、本人让写的照旧", async () => {
    await tighten();
    const guess = await propose("退款到账时间按渠道区分", "guess");
    const asked = await propose("优惠券叠加规则", "asked");
    const edit = await propose("关于页补上营业时间", "guess", { target: "page:shop/about", detail: "补一句营业时间：每天九点到十八点。" });
    const wanted = await propose("发票抬头怎么改", "guess");
    await decideNomination(app, wanted, { status: "pending", note: "先写这条" });
    for (let i = 0; i < 3; i++) await search("退款到账时间");
    const later = Date.now() + 2 * DAY;
    expect((await nextBatch(app, later))!.ids.at(-1)).toBe(guess);
    expect((await nextBatch(app, later))!.ids).toHaveLength(4);

    // 对照：不收紧时按有没有人问过排，它在最前面。
    await keepPageSource(app, "owner", GUESS, true);
    expect((await nextBatch(app, later))!.ids[0]).toBe(guess);
    expect((await nextBatch(app, later))!.ids).toEqual(expect.arrayContaining([asked, edit, wanted]));
  });

  it("一天最多占一半的写作批数，占满后先等着，别的照常写", async () => {
    await tighten();
    app.config.wiki.distill.writing.runsPerDay = 4;
    const batch = async (what: string) => {
      const ids = [await propose(`${what}一`, "guess"), await propose(`${what}二`, "guess"), await propose(`${what}三`, "guess")];
      const next = await nextBatch(app);
      if (next) await startBatch(app, next, "owner");
      return { ids, taken: next?.ids ?? [] };
    };
    const first = await batch("项目 A 的发布流程");
    expect([...first.taken].sort()).toEqual([...first.ids].sort());
    expect((await batch("项目 B 的发布流程")).taken).toHaveLength(3);
    const third = await batch("项目 C 的发布流程");
    expect(third.taken).toEqual([]); // 4 批的一半已经用完
    expect(await all(app.db, "select 1 from distill_nominations where status='pending' and batch_run is null")).toHaveLength(3); // 只是等着，没有交给本人或否掉

    const asked = await seqMap([1, 2, 3], i => propose(`优惠券第 ${i} 条规则`, "asked"));
    expect([...(await nextBatch(app))!.ids].sort()).toEqual([...asked].sort());
    await keepPageSource(app, "owner", GUESS, true);
    expect((await nextBatch(app))!.ids).toHaveLength(6);
    await keepPageSource(app, "owner", GUESS, false);
    await review(HOLD_DAYS * 2, HOLD_DAYS * 3); // 又收紧了；一天以后重新有名额
    expect((await nextBatch(app))!.ids).toEqual(expect.arrayContaining(third.ids));
  });

  it("夜里补写少写一半、只挑分数高的，本人手动补写不变", async () => {
    const doc = (id: string, ownerSet = false) => run(app.db, `insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at,attention,attention_by) values(?,'shop','doc',?,?,'hash','正文',?,?,'focus',?)`,
      id, `docs/${id}`, id, new Date().toISOString(), new Date().toISOString(), ownerSet ? "owner" : "agent");
    app.config.wiki.coverage = { nightly: 3, perSpace: 5 };
    await tighten();
    for (const id of ["a", "b", "c"]) await doc(id, true);
    await doc("recent");
    expect((await runCoverage(app, { nightly: true })).flatMap(r => r.sourceIds)).toHaveLength(2);
    expect((await runCoverage(app, { nightly: true })).flatMap(r => r.sourceIds)).toHaveLength(1);
    expect(await runCoverage(app, { nightly: true })).toEqual([]); // 只剩刚改过的那份，分数不够
    expect((await runCoverage(app, { spaceId: "shop", userId: "owner" }))[0].sourceIds).toEqual(["recent"]);
  });

  it("只有本人能选不要收紧", async () => {
    await tighten();
    await createUser(app, { id: "member", name: "小林" });
    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const put = (payload: object, headers = {}) => server.inject({ method: "PUT", url: "/api/wiki/page-sources", payload, headers });
      expect((await put({ source: GUESS, keep: true }, { authorization: `Bearer ${await createApiToken(app, "member", "test")}` })).statusCode).toBe(403);
      expect((await source()).keep).toBe(false);
      const saved = await put({ source: GUESS, keep: true });
      expect(saved.statusCode).toBe(200);
      expect(saved.json()).toEqual(await pageSources(app));
      expect(await source()).toMatchObject({ keep: true, tight: null });
      expect((await put({ source: "没有/guess", keep: true })).statusCode).toBe(404);
    } finally { await server.close(); }
  });
});
