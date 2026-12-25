import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { run } from "../../../src/core/db.ts";
import { createUser } from "../../../src/core/users.ts";
import { pruneSearchLog } from "../../../src/context/search/search-log.ts";
import { reviewPageSources } from "../../../src/context/wiki/distill/page-sources.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { insights } from "../../../src/loops/insights/insights.ts";
import { testApp } from "../../helpers.ts";

const day = 86400_000;
const ago = (days: number) => new Date(Date.now() - days * day).toISOString();
const title = "写成 30 天后，各类生产者的页面被搜到、被打开的比例";
const onlyDistill = { sections: ["distill"] };
let app: Awaited<ReturnType<typeof testApp>>;

beforeEach(async () => {
  app = await testApp();
  app.config.timezone = "UTC";
  vi.useFakeTimers({ toFake: ["Date"], now: Math.floor(Date.now() / day) * day + day / 2 });
  for (const kind of ["wiki-write", "dream"]) {
    await run(app.db, "insert into runs(id,kind,created_at) values(?,?,?)", kind, kind, ago(31));
  }
});
afterEach(() => {
  vi.useRealTimers();
  app.db.close();
});

async function page(slug: string, origin: "asked" | "guess" | null, producer = "wiki-write", days = 31) {
  const at = ago(days);
  await run(app.db, "insert into pages(id,space_id,slug,title,body,hash,created_at,updated_at) values(?,'personal',?,?,'正文',?,?,?)",
    `personal/${slug}`, slug, slug, slug, at, at);
  await run(app.db, "insert into page_writes(space_id,slug,at,actor,run_id,origin) values('personal',?,?,'agent',?,?)", slug, at, producer, origin);
}
async function search(id: string, days: number, slugs: string[], opened: string[]) {
  const results = slugs.map(slug => ({ ref: `page:personal/${slug}`, space: "personal" }));
  await run(app.db, `insert into search_log(id,at,run_id,user_id,purpose,query,query_hash,results,opened)
    values(?,?,'turn','owner','answer','问题','hash',?,?)`, id, ago(days), JSON.stringify(results), JSON.stringify(opened.map(slug => `page:personal/${slug}`)));
}
async function read(slug: string, days: number) {
  await run(app.db, "insert into page_reads(space_id,slug,day,n) values('personal',?,?,3)", slug, ago(days).slice(0, 10));
}

it("每类生产者按新建知识页去重，只算每页头 30 天的命中和打开", async () => {
  for (let i = 0; i < 6; i++) {
    await page(`a${i}`, "asked");
    if (i < 5) await page(`b${i}`, "guess");
  }
  for (let i = 0; i < 4; i++) await page(`c${i}`, "guess", "dream", 32);
  await page("topic/index", "guess", "dream");
  await page("recent", "asked", "wiki-write", 29);
  await page("old", null);
  await run(app.db, "insert into page_writes(space_id,slug,at,actor,run_id,origin) values('personal','old',?,'agent','wiki-write','asked')", ago(30));
  await run(app.db, "insert into page_writes(space_id,slug,at,actor,run_id,origin) values('personal','a0',?,'agent','dream','guess')", ago(31));
  for (const slug of ["a3", "c3"]) {
    await run(app.db, "update pages set id=?,slug=? where id=?", `personal/new-${slug}`, `new-${slug}`, `personal/${slug}`);
    await run(app.db, "insert into page_aliases(space_id,slug,alias) values('personal',?,?)", `new-${slug}`, slug);
  }
  await page("c3", "guess"); // 新页面占用旧路径，和 b0 至 b4 组成 6 页。
  await search("early", 31, ["a0"], []); // 明细清理后，首次命中仍在。
  await search("s1", 20, ["a1", "a2"], ["a1"]);
  await search("s2", 10, ["a1", "a2"], ["a1"]);
  await read("a3", 2);
  await read("new-a3", 2);
  await search("late", 1, ["b0"], ["b0"]);
  await read("b0", 1);
  await search("before", 32, ["b1"], ["b1"]);
  await read("b1", 32);
  await pruneSearchLog(app, Date.now() + 60 * 86400_000);
  await reviewPageSources(app);

  const [s] = (await insights(app, "owner", {}, onlyDistill)).sections;
  expect(s.empty).toBeUndefined();
  expect(s.charts).toEqual([{
    title, kind: "hbar", unit: "%", tabled: true,
    labels: ["wiki-write · 有人问过（6 页）", "wiki-write · 推测会用到（6 页）"],
    series: [{ name: "被搜到", values: [50, 0] }, { name: "被打开", values: [33.3, 0] }],
  }]);
  // 不满 5 页的只在表里。
  expect(s.pageSources!.sources.map(p => [p.kind, p.origin, p.pages, p.found, p.opened])).toEqual([
    ["dream", "guess", 4, 0, 0], ["wiki-write", "asked", 6, 3, 2], ["wiki-write", "guess", 6, 0, 0],
  ]);
});

it("每天算一次，数据页只读存下的；满 5 页才进报告的图，只有本人能看全库运行且没筛选时可见", async () => {
  const member = await createUser(app, { id: "member", name: "小林" });
  for (let i = 0; i < 4; i++) await page(`p${i}`, "guess", "dream");
  const now = Date.now();
  vi.setSystemTime(now - 30 * day);
  await writePage(app, "personal", "fifth", { meta: { title: "项目 A" }, body: "示例正文" }, { runId: "dream", commit: false });
  await reviewPageSources(app);
  vi.setSystemTime(now);
  const chart = async (viewer: string, input = {}) => (await insights(app, viewer, input, onlyDistill)).sections[0].charts.find(ch => ch.title === title);
  expect(await chart("owner")).toBeUndefined(); // 上次算的时候还没有写成满 30 天的
  await reviewPageSources(app);
  expect((await chart("owner"))?.labels).toEqual(["dream · 推测会用到（5 页）"]);
  expect(await chart("owner", { space: "personal" })).toBeUndefined();
  expect(await chart("owner", { model: "demo" })).toBeUndefined();
  expect(await chart(member.id)).toBeUndefined();
  app.config.members.ownerSeesPersonal = false;
  expect(await chart("owner")).toBeUndefined();
});
