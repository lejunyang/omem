import "../../../../src/main.ts";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { git } from "../../../../src/core/git.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { reconcileRows } from "../../../../src/context/search/rows/store.ts";
import { convertSections } from "../../../../src/context/wiki/outline/convert.ts";
import { sectionPages } from "../../../../src/context/wiki/outline/pages.ts";
import { listSections, readOutline, saveSection, sectionBase } from "../../../../src/context/wiki/outline/sections.ts";
import type { Section, SectionField } from "../../../../src/context/wiki/outline/schema.ts";
import { movePages, pageBase, writePage } from "../../../../src/context/wiki/store.ts";
import { testApp } from "../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
const space = "home";
const fields: SectionField[] = [
  { name: "保修日期", type: "date", check: "hint" },
  { name: "价格", type: "number", check: "hint" },
  { name: "放在", type: "choice", options: ["厨房", "客厅"], check: "hint" },
  { name: "型号", type: "text", check: "hint" },
];
const section: Omit<Section, "id"> = { name: "家电", folder: "appliances", kind: "page", when: "问家里电器的型号和保修", answers: "哪台电器还在保修",
  collect: "", skip: "", readers: [], body: "## 保修日期\n\n## 价格\n\n## 放在\n\n## 型号", fields, order: 1 };
const page = (slug: string, title: string, body: string, meta: object = {}) =>
  writePage(app, space, slug, { meta: { title, section: "appliances", ...meta }, body }, { commit: false, userId: "owner", base: pageBase(app, space, slug) });
const record = (date: string, price: string, room: string) => `## 保修日期\n${date}\n\n## 价格\n${price}\n\n## 放在\n${room}\n\n## 型号\nA-1 银色`;

beforeEach(async () => {
  app = await testApp();
  await createSpace(app, { id: space, name: "家里" });
  await saveSection(app, space, "appliances", section, "owner");
});
afterEach(() => app.db.close());

const list = async (args: object, opts: Partial<ToolContext> = {}) => {
  const ctx: ToolContext = { userId: "owner", app, runId: null, spaceId: space, spaces: [space], tools: null, actor: "agent", ...opts };
  return callTool(ctx, "list_pages", { section: "appliances", ...args });
};
const slugs = (text: string) => [...text.matchAll(/^- (\S+?)「/gm)].map(m => m[1].split("/")[1]);

it("一条记录一页，按栏目自己起的字段筛；缺的有提示，页面改了跟着变", async () => {
  await page("appliances/fridge", "冰箱", record("2027-03-01", "3,200 元", "厨房"));
  await page("appliances/tv", "电视", record("2028 年 6 月 18 日", "0.5 万", "客厅"));
  await page("appliances/kettle", "水壶", "## 价格\n99 元");
  await page("appliances/index", "家电", "目录说明", { kind: "index" });
  const plain = await list({});
  expect(plain.text).toContain("- appliances/fridge「冰箱」（保修日期 2027-03-01，价格 3200，放在 厨房，型号 A-1 银色）");
  expect(plain.text).toContain("- appliances/kettle「水壶」（价格 99；没写保修日期，没写放在，没写型号）");
  expect(plain.text).toContain("- appliances/index「家电」\n");

  const later = await list({ fields: [{ name: "保修日期", from: "2027-01-01" }] });
  expect(slugs(later.text)).toEqual(["fridge", "tv"]);
  expect(later.text).toContain("另有 1 页没写好这几项");
  expect(slugs((await list({ fields: [{ name: "保修日期", to: "2027-03" }] })).text)).toEqual(["fridge"]);
  expect(slugs((await list({ fields: [{ name: "价格", from: "3000" }] })).text)).toEqual(["fridge", "tv"]);
  expect(slugs((await list({ fields: [{ name: "价格", to: "3000" }, { name: "放在", is: "客厅" }] })).text)).toEqual([]);
  expect(slugs((await list({ fields: [{ name: "型号", is: "银色" }, { name: "放在", is: "客厅" }] })).text)).toEqual(["tv"]);
  expect(slugs((await list({ fields: [{ name: "保修日期", missing: true }] })).text)).toEqual(["kettle"]);

  await page("appliances/kettle", "水壶", record("2026-12-01", "99 元", "厨房"));
  expect(slugs((await list({ fields: [{ name: "保修日期", to: "2027-12-31" }] })).text)).toEqual(["kettle", "fridge"]);
  // 字段改了名，同一批页面下一次就照新的读。
  await saveSection(app, space, "appliances", { fields: [{ name: "过保日期", type: "date", heading: "保修日期", check: "hint" }] }, "owner", sectionBase(listSections(app, space)[0]));
  expect(slugs((await list({ fields: [{ name: "过保日期", from: "2028-01-01" }] })).text)).toEqual(["tv"]);
});

it("条件对不上字段时说清，不当成没有结果；没写字段的栏目照原样列", async () => {
  await page("appliances/fridge", "冰箱", record("2027-03-01", "3200", "厨房"));
  for (const [filter, text] of [
    [{ name: "颜色", is: "白" }, "没有字段「颜色」，有 保修日期、价格、放在、型号"], [{ name: "型号", from: "1" }, "「型号」是文字，不能按范围筛"],
    [{ name: "保修日期", from: "明年" }, "「保修日期」要给日期，收到的是「明年」"], [{ name: "放在", is: "阳台" }, "「放在」要给 厨房、客厅 里的一个"],
  ] as const) {
    const r = await list({ fields: [filter] });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(text);
  }
  expect((await list({ section: undefined, fields: [{ name: "价格", from: "1" }] })).text).toContain("要同时给 section");
  await saveSection(app, space, "appliances", { fields: null }, "owner", sectionBase(listSections(app, space)[0]));
  expect((await list({})).text).toBe("- appliances/fridge「冰箱」");
  expect((await list({ fields: [{ name: "价格", from: "1" }] })).text).toContain("它没有写 fields");
});

it("别人看不到的页面不列，也不算进没写好的页数", async () => {
  await createUser(app, { id: "reader", name: "小林" });
  await addMember(app, space, "reader", "reader");
  await page("appliances/fridge", "冰箱", record("2027-03-01", "3200", "厨房"));
  await page("appliances/secret", "没写全的", "还没整理");
  await run(app.db, "update pages set visibility='private' where id=?", space + "/appliances/secret");
  const filter = { fields: [{ name: "保修日期", from: "2027-01-01" }] };
  expect((await list(filter)).text).toContain("另有 1 页没写好这几项");
  const shown = (await list(filter, { userId: "reader" })).text;
  expect(slugs(shown)).toEqual(["fridge"]);
  expect(shown).not.toContain("没写好");
});

it("页面归哪个栏目记在索引里，跟着写页面和搬页面变；升级前的旧页由对账补上，搜索用的几行也带着", async () => {
  await page("appliances/fridge", "冰箱", record("2027-03-01", "3200", "厨房"));
  await page("notes/plain", "随手记", "没有归栏", { section: undefined });
  const columns = () => all<{ slug: string; section: string | null }>(app.db, "select slug, section from pages where space_id=? order by slug", space);
  const rows = async () => (await all<{ section: string }>(app.db, "select distinct section from search_rows where kind='pages' and item=?", space + "/appliances/fridge")).map(r => r.section);
  expect(await columns()).toEqual([{ slug: "appliances/fridge", section: "appliances" }, { slug: "notes/plain", section: "" }]);
  expect(await rows()).toEqual(["appliances"]);

  // 旧库升级上来是空值：没对账之前从文件里读，对账时补进去。
  await run(app.db, "update pages set section = null");
  await run(app.db, "update search_rows set section = '', version = '1:' || version where kind = 'pages'");
  expect((await sectionPages(app, space)).map(p => [p.slug, p.section]).sort()).toEqual([["appliances/fridge", "appliances"], ["notes/plain", null]]);
  await reconcileRows(app);
  expect(await columns()).toEqual([{ slug: "appliances/fridge", section: "appliances" }, { slug: "notes/plain", section: "" }]);
  expect(await rows()).toEqual(["appliances"]);

  await saveSection(app, space, "archive", { ...section, name: "旧家电", folder: "archive", order: 2 }, "owner");
  const prior = (await one<{ hash: string }>(app.db, "select hash from pages where slug='appliances/fridge'"))!;
  await movePages(app, space, [{ from: "appliances/fridge", to: "archive/fridge" }]);
  const moved = await one<{ hash: string; section: string }>(app.db, "select hash, section from pages where slug='archive/fridge'");
  expect(moved!.hash).not.toBe(prior.hash);
  expect(moved!.section).toBe((await sectionPages(app, space)).find(p => p.slug === "archive/fridge")!.section ?? "");
});

it("旧写法的栏目文件启动时改一次并提交，注释和别的项留着；改之前说清是旧写法", async () => {
  const dir = join(app.libraryDir, space, "sections"), file = join(dir, "metrics.md");
  mkdirSync(dir, { recursive: true });
  const old = `---
# 手写的说明，改写以后还在
name: 指标
answers: 这个数怎么算，${"把问法写得长一些，超过一行的宽度也不折行。".repeat(5)}
when: 问指标怎么算的时候
folder: metrics
mappings:
  - field: meaning
    heading: 含义
    mode: evidence
  - { field: usage, heading: 什么时候用 }
definitions: true
views: [profiles, lines]
order: 2 # 排在后面
---

## 含义

写清这个数是什么。
`;
  writeFileSync(file, old);
  git(app.libraryDir, ["add", "-A"]);
  git(app.libraryDir, ["commit", "-q", "-m", "旧写法"]);
  expect(readOutline(app, space).problems).toEqual([{ id: "metrics", message: expect.stringContaining("mappings 现在写成 fields，definitions 现在写成 contents") }]);

  expect(convertSections(app)).toBe(1);
  const text = readFileSync(file, "utf8");
  expect(text).toContain("# 手写的说明，改写以后还在\nname: 指标");
  expect(text).toContain("order: 2 # 排在后面");
  expect(text.split("\n").find(l => l.startsWith("answers:"))).toBe(old.split("\n").find(l => l.startsWith("answers:")));
  expect(text.endsWith("---\n\n## 含义\n\n写清这个数是什么。\n")).toBe(true);
  expect(readOutline(app, space).problems).toEqual([]);
  expect(listSections(app, space).find(s => s.id === "metrics")).toMatchObject({
    fields: [{ name: "含义", type: "text", check: "evidence" }, { name: "适用场景", type: "text", check: "hint", heading: "什么时候用" }],
    contents: [{ kind: "definitions" }, { kind: "people" }, { kind: "lines" }],
  });
  expect(git(app.libraryDir, ["log", "-1", "--format=%s"]).stdout.trim()).toBe("system: 栏目文件改成新的写法");
  expect(git(app.libraryDir, ["status", "--porcelain", "--", space + "/sections"]).stdout.trim()).toBe("");
  expect(convertSections(app)).toBe(0);
  // 明写不收口径的，去掉这一项就是同一个意思。
  writeFileSync(file, old.replace("definitions: true\nviews: [profiles, lines]", "definitions: false"));
  expect(convertSections(app)).toBe(1);
  expect(listSections(app, space).find(s => s.id === "metrics")!.contents).toBeUndefined();
});
