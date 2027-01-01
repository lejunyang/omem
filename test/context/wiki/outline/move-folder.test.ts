/** 目录改名后栏目跟着走（docs/v2/context/wiki-outline.md 第 1 节）：页面全搬到同一个新目录才改，搬一部分或搬散了不改；要么一起成，要么都不变。 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../../../../src/main.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run, tx } from "../../../../src/core/db.ts";
import { commitLibrary, git } from "../../../../src/core/git.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { planSections } from "../../../../src/context/wiki/outline/planning.ts";
import { listSections, saveSection } from "../../../../src/context/wiki/outline/sections.ts";
import { addQuestions, getQuestion } from "../../../../src/context/wiki/questions.ts";
import { listPages, movePages, readPage, syncWiki, writePage } from "../../../../src/context/wiki/store.ts";
import * as permissions from "../../../../src/kernel/identity/permissions.ts";
import { testApp } from "../../../helpers.ts";

let app: App;
const section = (id: string, name: string, folder = id) =>
  saveSection(app, "shop", id, { name, answers: `${name}是怎么定的`, when: name, folder, body: "## 结论\n\n（一句话）" }, "owner");
const page = (slug: string, title: string, extra: Record<string, unknown> = {}, body = "正文") =>
  writePage(app, "shop", slug, { meta: { title, summary: title, kind: "guide", ...extra }, body }, { commit: false });
const folders = () => Object.fromEntries(listSections(app, "shop").map(s => [s.id, s.folder]));
const slugs = async () => (await listPages(app, "shop")).map(p => p.slug);
const move = (...moves: [string, string][]) => movePages(app, "shop", moves.map(([from, to]) => ({ from, to })), { actor: "test" });
const log = () => git(app.libraryDir, ["log", "--format=%s"]).stdout.trim().split("\n");

beforeEach(async () => {
  app = await testApp();
  await createSpace(app, { id: "shop", name: "示例商城" });
  await section("rules", "退款规则");
  await section("cases", "排查案例");
  await page("rules/refund", "七天内退款", { section: "rules" });
  await page("rules/vip/limit", "会员额度", { section: "rules" });
  await page("rules/index", "规则目录", { kind: "index" });
  await page("cases/failed", "退款失败", { section: "cases" }, "看[[rules/refund]]");
  commitLibrary(app.libraryDir, "test: pages");
});
// 用例之间让出事件循环：这份文件的同步部分多，占住太久会让测试进程回不了话。
afterEach(async () => { vi.restoreAllMocks(); app.db.close(); await new Promise<void>(r => setImmediate(r)); });

describe("全部搬到同一个新目录，栏目跟着改", () => {
  it("整个目录改名：规划按新目录写，和页面在同一个提交里，留下审计", async () => {
    const before = log().length;
    expect((await move(["rules/", "规则/"])).sections).toEqual([{ id: "rules", name: "退款规则", from: "rules", to: "规则" }]);
    expect(await slugs()).toEqual(["cases/failed", "规则/index", "规则/refund", "规则/vip/limit"]);
    expect(folders()).toEqual({ rules: "规则", cases: "cases" });
    expect(await planSections(app, "shop")).toContain("放在 规则/ 下");
    expect(await planSections(app, "shop")).not.toContain("放在 rules/ 下");
    expect(log()).toHaveLength(before + 1);
    expect(log()[0]).toContain("栏目「退款规则」的目录跟着改成 规则/");
    expect((await all<{ actor: string; detail: string }>(app.db, "select actor, detail from audit_events where action = 'wiki.outline' order by id")).at(-1)).toMatchObject({ actor: "test", detail: expect.stringContaining("rules") });
  });

  it("一页一页列出来、上级目录改名、放进更深的目录，都一样；栏目文件里带斜杠也认", async () => {
    await move(["rules/refund", "规则/七天"], ["rules/vip/limit", "规则/vip/limit"], ["rules/index", "规则/index"]);
    expect(folders().rules).toBe("规则");
    await move(["规则/", "客服/规则/"]);
    expect(folders().rules).toBe("客服/规则");
    await move(["客服/", "售后/"]);
    expect(folders()).toEqual({ rules: "售后/规则", cases: "cases" });
    const file = join(app.libraryDir, "shop", "sections", "rules.md");
    writeFileSync(file, readFileSync(file, "utf8").replace("folder: 售后/规则", "folder: 售后/规则/"));
    await move(["售后/规则/", "规则/"]);
    expect(folders().rules).toBe("规则");
  });

  it("分几次搬到同一个目录：最后一批搬完才改", async () => {
    await move(["rules/refund", "规则/refund"]);
    await move(["rules/vip/", "规则/会员/"]);
    expect(folders().rules).toBe("rules");
    await move(["rules/index", "规则/index"]);
    expect(folders().rules).toBe("规则");
  });

  it("早先有一页挪去了别处，之后整个目录改名，照样跟着改", async () => {
    await move(["rules/vip/limit", "会员/limit"]);
    await move(["rules/", "规则/"]);
    expect(folders().rules).toBe("规则");
  });

  it("move_page 的回执写明改了哪个栏目，没改的不提", async () => {
    const ctx: ToolContext = { userId: "owner", app, runId: null, spaceId: "shop", spaces: null, tools: null, actor: "agent" };
    expect((await callTool(ctx, "move_page", { moves: [{ from: "rules/", to: "规则/" }] })).text).toContain("栏目「退款规则」的目录跟着从 rules/ 改成 规则/");
    expect((await callTool(ctx, "move_page", { moves: [{ from: "规则/refund", to: "指南/refund" }] })).text).not.toContain("栏目");
  });
});

describe("只搬一部分、搬散了，栏目不变", () => {
  const file = () => readFileSync(join(app.libraryDir, "shop", "sections", "rules.md"), "utf8");
  it.each<[string, [string, string][][]]>([
    ["只搬走一部分", [[["rules/refund", "规则/refund"]]]],
    ["一次分到几个目录", [[["rules/refund", "退款/refund"], ["rules/vip/limit", "会员/limit"], ["rules/index", "退款/index"]]]],
    ["分几次搬到几个目录", [[["rules/refund", "退款/refund"]], [["rules/index", "会员/index"], ["rules/vip/limit", "会员/limit"]]]],
    ["搬进自己的子目录", [[["rules/", "rules/退款/"]]]],
    ["搬到顶层", [[["rules/refund", "refund"], ["rules/index", "rules-index"], ["rules/vip/limit", "limit"]]]],
    ["搬空的同时有别的页搬进来", [[["rules/", "规则/"], ["cases/failed", "rules/failed"]]]],
    ["名字只是开头一样的目录", [[["cases/failed", "rules-old/failed"]], [["rules-old/", "旧规则/"]]]],
  ])("%s", async (_name, batches) => {
    const before = file();
    for (const moves of batches) await move(...moves);
    expect(file()).toBe(before);
  });

  it("以前就搬空了的旧目录不自动改", async () => {
    await section("rules", "退款规则", "规则草稿");
    await move(["rules/", "规则/"]);
    expect(folders().rules).toBe("规则草稿");
  });
});

describe("要么一起成，要么都不变", () => {
  /** 知识库里的全部文件，和页面、别名、链接的索引。 */
  const state = async () => {
    const root = join(app.libraryDir, "shop");
    return {
      files: Object.fromEntries((readdirSync(root, { recursive: true, withFileTypes: true })).filter(e => e.isFile())
        .map(e => join(e.parentPath, e.name)).sort().map(f => [f.slice(root.length), readFileSync(f, "utf8")])),
      dirs: readdirSync(join(root, "wiki"), { recursive: true, withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort(),
      pages: await all(app.db, "select id, hash, updated_at from pages order by id"), aliases: await all(app.db, "select * from page_aliases order by alias"), links: await all(app.db, "select * from page_links order by from_id, to_id"),
      audits: await all(app.db, "select id from audit_events"), log: log(), dirty: git(app.libraryDir, ["status", "--porcelain"]).stdout,
    };
  };

  it("已有事务撤销已完成的移动，保存点内的文件、栏目和索引一起还原", async () => {
    const before = await state();
    await expect(tx(app.db, async () => {
      await move(["rules/", "规则/"]);
      expect(folders().rules).toBe("规则");
      expect(log()).toEqual(before.log);
      throw new Error("取消整批");
    })).rejects.toThrow("取消整批");
    expect(await state()).toEqual(before);
  });

  it("跨批撤销时保留先前清空的目录和用户预建的空目录", async () => {
    mkdirSync(join(app.libraryDir, "shop", "wiki", "预留"));
    const before = await state();
    await expect(tx(app.db, async () => {
      await move(["cases/failed", "历史记录/failed"]);
      await move(["rules/refund", "cases/退款/申请/refund"], ["rules/vip/limit", "预留/limit"]);
      throw new Error("撤销两批");
    })).rejects.toThrow("撤销两批");
    expect(await state()).toEqual(before);
  });

  it("移动后核对安装回执，用户在索引变化时改过的文件不覆盖", async () => {
    const target = join(app.libraryDir, "shop", "wiki", "rules", "moved.md");
    const before = log();
    const emit = app.emit.bind(app);
    vi.spyOn(app, "emit").mockImplementation(async e => {
      if (e.type === "changed" && e.entity === "page" && e.id === "shop/rules/moved") writeFileSync(target, "用户补写");
      await emit(e);
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(move(["rules/refund", "rules/moved"])).rejects.toMatchObject({ status: 409 });
    expect(readFileSync(target, "utf8")).toBe("用户补写");
    expect(await slugs()).toContain("rules/refund");
    expect(log()).toEqual(before);
    expect(errors).toHaveBeenCalled();
  });

  it("写到最后一步出错：页面、索引、链接、栏目都是原样，再来一次能成", async () => {
    const before = await state();
    vi.spyOn(permissions, "audit").mockImplementationOnce(() => { throw new Error("写不进去"); });
    await expect(() => move(["rules/", "规则/"])).rejects.toThrow("写不进去");
    expect(await state()).toEqual(before);
    await move(["rules/", "规则/"]);
    expect(folders().rules).toBe("规则");
    expect((await readPage(app, "shop", "cases/failed")).body).toContain("[[规则/refund]]");
  });

  it("目标已有页面，或者新目录写不进栏目：什么都不动", async () => {
    await page("规则/refund", "已有的一页");
    commitLibrary(app.libraryDir, "test: more");
    const before = await state();
    await expect(() => move(["rules/", "规则/"])).rejects.toThrow(/目标已有页面/);
    await expect(() => move(["rules/", `${"长".repeat(201)}/`])).rejects.toThrow(/没有移动：栏目「退款规则」/);
    expect(await state()).toEqual(before);
  });
});

const receipt = async (slug: string) => (await one<{ hash: string }>(app.db, "select hash from pages where id=?", "shop/" + slug))!.hash;

it("按提纲归栏时样张随页面走，原栏目目录不动，跨空间只维护索引，Git 不夹带其他修改", async () => {
  await saveSection(app, "shop", "cases", { sample: "cases/failed" }, "owner");
  await writePage(app, "personal", "指引", { meta: { title: "个人指引" }, body: "[依据](omem://spaces/shop/wiki/cases/failed.md#结论)" });
  const file = join(app.libraryDir, "shop", "wiki", "rules", "index.md");
  writeFileSync(file, "暂存的改动");
  git(app.libraryDir, ["add", "shop/wiki/rules/index.md"]);
  writeFileSync(file, "尚未暂存的改动");
  const before = log();
  await tx(app.db, async () => {
    const placements = new Map([["cases/failed", { section: "rules", revision: await receipt("cases/failed") }]]);
    const result = await movePages(app, "shop", [{ from: "cases/failed", to: "rules/failed" }], { placements, userId: "owner" });
    expect(result.sections).toEqual([]);
    expect(log()).toEqual(before);
  });
  expect(log()).toHaveLength(before.length + 1);
  expect(git(app.libraryDir, ["status", "--porcelain"]).stdout.trim()).toBe("MM shop/wiki/rules/index.md");
  expect(listSections(app, "shop").find(s => s.id === "cases")).toMatchObject({ folder: "cases", sample: "rules/failed" });
  expect((await readPage(app, "shop", "cases/failed")).meta).toMatchObject({ section: "rules", kind: "guide", aliases: ["cases/failed"] });
  expect((await readPage(app, "personal", "指引")).body).toContain("cases/failed.md#结论");
  expect(await one(app.db, "select to_id from page_links where from_id='personal/指引'")).toEqual({ to_id: "shop/rules/failed" });
});

it("原地归栏只换栏目并清除旧映射修订，保留正文、问法和标签", async () => {
  const slug = "rules/late";
  await page(slug, "晚到的退款", { asks: ["退款晚了怎么办"], tags: ["退款"], aliases: ["旧稿"] }, "第一行\n\n第二行");
  const file = join(app.libraryDir, "shop", "wiki", slug + ".md");
  writeFileSync(file, readFileSync(file, "utf8").replace("---\n", "---\nmappingRevision: old\n") + "\n");
  await syncWiki(app, "shop");
  const prior = await readPage(app, "shop", slug);
  const placements = new Map([[slug, { section: "rules", revision: await receipt(slug) }]]);
  await movePages(app, "shop", [{ from: slug, to: slug }], { placements });
  const saved = await readPage(app, "shop", "旧稿");
  expect(saved.meta).toEqual({ ...prior.meta, section: "rules", mappingRevision: undefined });
  expect(saved.body).toBe(prior.body);
  expect(saved.revision).not.toBe(prior.revision);
  expect(await receipt(slug)).not.toBe(placements.get(slug)!.revision);
  await expect(movePages(app, "shop", [{ from: slug, to: "rules/final" }], { placements })).rejects.toMatchObject({ status: 409 });
});

it("链式移动问题、阅读记录和抽检跟随原页面，旧回执或磁盘手改均拒绝", async () => {
  const a = "rules/refund", b = "rules/vip/limit", c = "rules/final";
  const [first] = await addQuestions(app, "shop", a, [{ question: "第一问" }], { source: "writer" });
  const [second] = await addQuestions(app, "shop", b, [{ question: "第二问" }], { source: "writer" });
  await run(app.db, "insert into page_reads(space_id,slug,day,n) values('shop',?,'2025-01-01',1),('shop',?,'2025-01-01',2)", a, b);
  await run(app.db, "insert into quality_audits(id,at,pipeline,space_id,target,written_at,verdict,findings) values('qa','now','wiki-write','shop',?,'then','ok','[]')", a);
  await move([a, b], [b, c]);
  expect((await getQuestion(app, first))?.page).toBe(b);
  expect((await getQuestion(app, second))?.page).toBe(c);
  expect(await all(app.db, "select slug,n from page_reads where space_id='shop' order by n")).toEqual([{ slug: b, n: 1 }, { slug: c, n: 2 }]);
  expect(await one(app.db, "select target,written_at,findings from quality_audits where id='qa'")).toEqual({ target: b, written_at: "then", findings: "[]" });
  const file = join(app.libraryDir, "shop", "wiki", c + ".md");
  const placements = new Map([[c, { section: "rules", revision: await receipt(c) }]]);
  writeFileSync(file, "用户已手改");
  await expect(movePages(app, "shop", [{ from: c, to: "rules/new" }], { placements })).rejects.toMatchObject({ status: 409 });
  expect(readFileSync(file, "utf8")).toBe("用户已手改");
});

it("归栏时拒绝不存在或目录不匹配的栏目、旧别名和仍有遗留记录的目标", async () => {
  await move(["rules/refund", "rules/first"]);
  const from = "cases/failed", revision = await receipt(from);
  const place = (to: string, section: string) => movePages(app, "shop", [{ from, to }], {
    placements: new Map([[from, { section, revision }]]),
  });
  await run(app.db, "insert into page_reads(space_id,slug,day,n) values('shop','rules/used','2025-01-01',1)");
  const before = log();
  await tx(app.db, async () => {
    await expect(place("rules/new", "missing")).rejects.toMatchObject({ status: 409 });
    await expect(place("rules/new", "cases")).rejects.toMatchObject({ status: 409 });
    await expect(place("rules/refund", "rules")).rejects.toThrow(/目标已有页面/);
    await expect(place("rules/used", "rules")).rejects.toThrow(/仍有原页面的记录/);
    expect((await readPage(app, "shop", "rules/refund")).slug).toBe("rules/first");
    expect(await receipt(from)).toBe(revision);
  });
  expect(log()).toEqual(before);
});

it("待审整合稿、遮住的页和待改写页只更新反链，不能在本次归栏中被改写", async () => {
  const from = "rules/refund", to = "rules/first", protectedSlugs = new Set(["cases/failed"]);
  for (const state of ["masked", "rewrite", "hidden"]) {
    await page("rules/" + state, "规则草稿", {}, "参考 [退款](./refund.md#期限)");
    await run(app.db, "insert into erasure_items(erasure_id,kind,ref,class,space_id,state,updated_at) values(?,?,?,?,?,?,?)",
      "e1", "page", "shop/rules/" + state, "shared", "shop", state, "now");
  }
  const relocate = async (slug: string, dest: string) => movePages(app, "shop", [{ from: slug, to: dest }], {
    protectedSlugs, placements: new Map([[slug, { section: "rules", revision: await receipt(slug) }]]),
  });
  await expect(relocate("cases/failed", "rules/failed")).rejects.toThrow(/待审/);
  await expect(relocate("rules/masked", "rules/masked")).rejects.toMatchObject({ status: 409 });
  await expect(relocate("rules/rewrite", "rules/rewrite")).rejects.toMatchObject({ status: 409 });
  await expect(relocate("rules/hidden", "rules/hidden")).rejects.toMatchObject({ status: 409 });
  const links = ["cases/failed", "rules/hidden", "rules/masked", "rules/rewrite"];
  const revisions = async () => {
    const result = [];
    for (const slug of links) result.push((await readPage(app, "shop", slug)).revision);
    return result;
  };
  const before = await revisions();
  expect((await relocate(from, to)).linksFixed).toBe(0);
  expect(await revisions()).toEqual(before);
  expect(await all(app.db, "select from_id from page_links where to_id=? order by from_id", "shop/" + to))
    .toEqual(links.map(slug => ({ from_id: "shop/" + slug })));
  expect((await readPage(app, "shop", from)).slug).toBe(to);
});

it("旧导读可按类型或路径识别，按路径识别的必须保留目录首页，不补栏目标签或改类型", async () => {
  const named = "目录/栏目/专题", byPath = "目录/其他/index";
  await page(named, "退款导读", { kind: "index" }, "看[规则](../../rules/refund.md#期限)");
  await page(byPath, "其他导读");
  const guide = async (from: string, to: string) => movePages(app, "shop", [{ from, to }], {
    placements: new Map([[from, { section: "rules", revision: await receipt(from), guide: true }]]),
  });
  await expect(guide("cases/failed", "rules/topic/index")).rejects.toThrow(/目录导读/);
  await expect(guide(byPath, "rules/topic/guide")).rejects.toThrow(/目录导读/);
  await expect(guide(named, "cases/topic/index")).rejects.toMatchObject({ status: 409 });
  await guide(named, "rules/topic/index");
  await guide(byPath, "rules/other/index");
  const first = await readPage(app, "shop", named), second = await readPage(app, "shop", byPath);
  expect(first.slug).toBe("rules/topic/index");
  expect(first.body).toContain("[规则](../refund.md#期限)");
  expect(first.meta.kind).toBe("index");
  expect(second.meta.kind).toBe("guide");
  expect(first.meta.section).toBeUndefined();
  expect(second.meta.section).toBeUndefined();
});

it("同一个旧地址出现在多个文件头时，移动只接过原先实际指向此页的别名", async () => {
  await page("one/a", "规定甲", { aliases: ["old", "v1"] });
  await page("two/b", "规定乙", { aliases: ["old"] });
  // 导入的旧目录曾经同时存在同名页面和别名。
  await run(app.db, "insert or replace into page_aliases(space_id,alias,slug) values('shop','two/b','one/a')");
  await run(app.db, "insert or replace into page_aliases(space_id,alias,slug) values('shop','old','two/b')");
  await move(["one/a", "rules/one"]);
  expect((await readPage(app, "shop", "rules/one")).meta.aliases?.sort()).toEqual(["one/a", "v1"]);
  expect((await readPage(app, "shop", "old")).meta.title).toBe("规定乙");
  await page("third", "规定丙", { aliases: ["two/b"] });
  await move(["two/b", "rules/two"]);
  for (const slug of ["two/b", "old", "rules/two"]) expect((await readPage(app, "shop", slug)).meta.title).toBe("规定乙");
  for (const slug of ["one/a", "v1"]) expect((await readPage(app, "shop", slug)).meta.title).toBe("规定甲");
  const stale = await readPage(app, "shop", "third");
  await writePage(app, "shop", "third", { meta: stale.meta, body: "旧稿补充说明" }, { commit: false, base: stale.revision });
  expect((await readPage(app, "shop", "two/b")).meta.title).toBe("规定乙");
});
