import { exec, one } from "../../../src/core/db.ts";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { commitLibrary } from "../../../src/core/git.ts";
import { spaceDir } from "../../../src/core/spaces.ts";
import { moveWorkFile, writeWorkFile } from "../../../src/context/sources/work.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { pageBase, buildNav, folderOverview, listPages, movePages, organizeNeeds, pageContext, readPage, restoreAliases, rewriteLinks, serializePage, staleDetail, syncWiki, writePage } from "../../../src/context/wiki/store.ts";
import { ancestors, defaultOpen, flattenNav, navAncestors, navTarget, withRecordFolders } from "../../../web/src/modules/wiki/lib/wikiTree.ts";
import { testApp } from "../../helpers.ts";

const page = (app: Awaited<ReturnType<typeof testApp>>, slug: string, title: string, body = "正文", extra: Record<string, unknown> = {}) =>
  writePage(app, "personal", slug, { meta: { title, summary: `${title}的摘要`, kind: "guide", ...extra }, body }, { base: pageBase(app, "personal", slug), commit: false });

describe("wiki folder tree", () => {
  it("builds nested folders from page paths, with counts, stale marks and folder index titles", () => {
    const nav = buildNav([
      { slug: "index", title: "首页", staleSources: 0 },
      { slug: "overview", title: "概览", staleSources: 0 },
      { slug: "flows/ingest", title: "导入", staleSources: 1 },
      { slug: "flows/search/rank", title: "排序", staleSources: 0 },
      { slug: "flows/index", title: "端到端流程", staleSources: 0 },
      { slug: "howto/add-channel", title: "加渠道", staleSources: 0 },
    ]);
    expect(nav.map((n) => n.title)).toEqual(["概览", "端到端流程", "howto"]);
    const flows = nav[1];
    expect(flows).toMatchObject({ folder: "flows", slug: "flows/index", count: 2, stale: 1 });
    expect(flows.children.map((c) => c.title)).toEqual(["导入", "search"]);
    expect(flows.children[1]).toMatchObject({ folder: "flows/search", count: 1 });
    expect(nav[2]).toMatchObject({ folder: "howto", count: 1, stale: 0 });
    expect(nav[2].slug).toBeUndefined();
  });

  it("跟随本空间的提纲顺序和名称，目录首页仍能点开，未归栏的页面与无障碍路径保留", () => {
    const nav = buildNav(["foo", "zz/index", "zz/guide", "bugs/one", "bugs/sub/index", "analysis/report", "other/a"]
      .map(slug => ({ slug, title: slug, staleSources: 0 })), [
      { id: "intro", name: "业务与产品", folder: "zz" },
      { id: "data", name: "分析", folder: "analysis", contents: [{ kind: "definitions" }, { kind: "lines" }] },
      { id: "cases", name: "排查", folder: "bugs", contents: [{ kind: "definitions" }] },
      { id: "support", name: "支持", folder: "bugs/sub" },
      { id: "absent", name: "无可见内容", folder: "absent" },
    ]);
    expect(nav.map(n => n.title)).toEqual(["业务与产品", "分析", "排查", "foo", "other"]);
    expect(nav[0].slug).toBe("zz/index");
    expect(nav[2].children[0]).toMatchObject({ slug: "bugs/sub/index", title: "支持" });
    expect(nav[2].records).toBeUndefined();
    const current = "~definitions/事件/提交";
    const full = withRecordFolders(nav, [
      { title: "数据口径", folder: "~definitions", count: 1, children: [{ title: "事件", folder: "~definitions/事件",
        children: [{ title: "提交", slug: current, children: [] }] }] },
      { title: "人物与群聊画像", folder: "~profiles", count: 1, children: [] },
    ]);
    expect(full.at(-1)?.folder).toBe("~profiles");
    expect(full[1].count).toBe(2);
    expect(nav[1].count).toBe(1);
    expect(navAncestors(full, current)).toEqual(["analysis", "~definitions", "~definitions/事件"]);
    expect(defaultOpen(full, "index", 6).size).toBe(0);
    expect(flattenNav(full, new Set(), "分析").some(r => r.node.slug === current)).toBe(true);
  });

  it("describes the layout for agents and says what needs sorting", () => {
    const pages = [
      ...Array.from({ length: 7 }, (_, i) => ({ slug: `loose-${i}` })),
      ...Array.from({ length: 45 }, (_, i) => ({ slug: `cases/c${i}` })),
      { slug: "cases/index" },
      { slug: "flows/a/b" },
      { slug: "index" },
    ];
    const text = folderOverview(pages);
    expect(text).toContain("顶层 7 页");
    expect(text).toContain("cases/ 共 45 页");
    expect(text).toContain("  flows/a/ 共 1 页");
    const needs = organizeNeeds(pages);
    expect(needs.loose).toHaveLength(7);
    expect(needs.crowded).toEqual([{ folder: "cases", count: 45 }]);
    expect(organizeNeeds(pages.slice(0, 3)).loose).toEqual([]);
    // Without titles nothing is said about folder names.
    expect(needs.unnamed).toEqual([]);
  });

  it("只配置了口径的子栏目也按提纲定位，可见记录为空时不展示父目录", () => {
    const rule = { id: "usage", folder: "book/data", name: "指标定义", contents: [{ kind: "definitions" }] };
    const slots = buildNav([], [rule], true);
    expect(withRecordFolders(slots, [])).toEqual([]);
    const full = withRecordFolders(slots, [{ folder: "~definitions", slug: "~definitions", title: "数据口径", count: 2, children: [] }]);
    expect(full[0].children[0]).toMatchObject({ title: "指标定义", count: 2 });
    expect(navAncestors(full, "~definitions")).toEqual(["book", "book/data"]);
    expect(organizeNeeds([{ slug: "book/data/pay", title: "到账明细" }], [rule]).unnamed.map(x => x.folder)).not.toContain("book/data");
  });

  it("写了字段或者带条件的内容，还没有页面也在目录里，点开是这一栏自己的一页", () => {
    const fields = [{ name: "生效日期", type: "date" as const, check: "hint" as const }];
    const slots = buildNav([{ slug: "rules/a", title: "规则", staleSources: 0 }], [
      { id: "rules", folder: "rules", name: "规则" }, { id: "refund", folder: "refund", name: "退款", fields },
      { id: "doing", folder: "doing", name: "在做的事", contents: [{ kind: "lines", where: { title: "退款" } }] },
      { id: "usage", folder: "data", name: "指标定义", contents: [{ kind: "definitions" }] },
      { id: "late", folder: "refund/late", name: "逾期退款", fields },
    ], true);
    const shown = withRecordFolders(slots, [{ folder: "~lines", slug: "~lines", title: "工作线", count: 1, children: [] }]);
    expect(shown.map(n => [n.title, n.opens])).toEqual([["规则", undefined], ["退款", true], ["在做的事", true], ["工作线", undefined]]);
    expect(shown.map(navTarget)).toEqual([undefined, "~sections/refund", "~sections/doing", "~lines"]);
    expect(navAncestors(shown, "~sections/late")).toEqual(["refund"]);
    expect(navAncestors(shown, "~sections/gone")).toEqual([]);
  });

  it("子目录优先显示栏目名，其次看目录首页标题，保留原路径", () => {
    const pages = ["refund/cases/index", "refund/cases/one", "constructor/one"].map(slug =>
      ({ slug, title: slug.endsWith("/index") ? "退款排查" : "部分退款", staleSources: 0 }));
    const parent = { id: "refund", folder: "refund", name: "退款规则" };
    const child = { id: "trouble", folder: "refund/cases", name: "案例" };
    for (const [sections, title] of [[[parent], "退款排查"], [[parent, child], "案例"]] as const) {
      const [refund, other] = buildNav(pages, sections);
      expect(refund.children[0]).toMatchObject({ title, folder: "refund/cases", slug: "refund/cases/index" });
      expect(other.title).toBe("constructor");
      expect(organizeNeeds(pages, [...sections]).unnamed).toEqual([{ folder: "constructor", count: 1 }]);
    }
  });

  it("names the folders omem writes to itself, and lists folders a reader of the pages cannot tell by name", () => {
    const nav = buildNav([
      { slug: "cases/login-loop", title: "登录后反复跳回登录页", staleSources: 0 },
      { slug: "people/xiaowang", title: "小王", staleSources: 0 },
      { slug: "guides/refund", title: "退款怎么操作", staleSources: 0 },
    ]);
    expect(nav.map((n) => n.title)).toEqual(["案例", "guides", "人物"]);
    const needs = organizeNeeds([
      { slug: "index", title: "首页" },
      // English over Chinese pages, no index: a reader cannot tell.
      { slug: "guides/refund", title: "退款怎么操作" },
      { slug: "guides/settle/cycle", title: "结算周期" },
      // Titled by its index page.
      { slug: "engineering/index", title: "工程规范" },
      { slug: "engineering/build", title: "构建与发布" },
      // Already in the pages' language; a fixed path with a name of its own; English pages under an English name.
      { slug: "流程/ingest", title: "材料怎么进来" },
      { slug: "cases/login-loop", title: "登录后反复跳回登录页" },
      { slug: "api/overview", title: "API overview" },
      { slug: "api/errors", title: "Error codes" },
    ]);
    expect(needs.unnamed).toEqual([{ folder: "guides", count: 2 }, { folder: "guides/settle", count: 1 }]);
  });
});

describe("moving pages", () => {
  it("rewrites wiki links in the three forms and leaves other spaces alone", () => {
    const map = new Map([["a", "x/a"]]);
    const body = "见 [[a]]、[[a|别名]]、[[a#节]]、[[other:a]]、[[b]]、[x](wiki:a#s)、[[personal:a]]";
    expect(rewriteLinks(body, "personal", { space: "personal", map })).toBe("见 [[x/a]]、[[x/a|别名]]、[[x/a#节]]、[[other:a]]、[[b]]、[x](wiki:x/a#s)、[[personal:x/a]]");
    expect(rewriteLinks("[[a]]", "other", { space: "personal", map })).toBe("[[a]]");
  });

  it("keeps path citations when fixing links after a work file was renamed", async () => {
    const app = await testApp();
    const src = await writeWorkFile(app, { spaceId: "personal", path: "reports/old", text: "第一版" });
    await page(app, "report", "报告", "见[记录](src:work/reports/old#L1) 和 [[notes]]。");
    await page(app, "notes", "说明");
    await moveWorkFile(app, src.id, "personal", "整理目录", "manual", "reports/new");
    await movePages(app, "personal", [{ from: "notes", to: "guide" }], { actor: "test" });
    expect((await readPage(app, "personal", "report")).body).toContain("[[guide]]");
    const cite = () => one(app.db, "select source_id, line_start from page_cites where page_id = ?", "personal/report");
    expect(await cite()).toMatchObject({ source_id: src.id, line_start: 1 });
    await page(app, "report", "报告", "见 [[guide]]。");
    expect(await cite()).toBeFalsy();
    app.db.close();
  });

  it("移动有改名材料的页面时保留原引用，别名页链与直接页链都指向新位置", async () => {
    const app = await testApp();
    const src = await writeWorkFile(app, { spaceId: "personal", path: "reports/old", text: "第一版" });
    await page(app, "report", "报告", "见[记录](src:work/reports/old#L1)。", { aliases: ["earlier"] });
    await page(app, "index", "目录", "看[别名](./earlier.md#说明)和 [[report|报告]]。");
    const read = (slug: string) => one(app.db, "select source_id, line_start, line_end, hash from page_cites where page_id=?", "personal/" + slug);
    const before = await read("report");
    expect(before).toMatchObject({ source_id: src.id, line_start: 1 });
    await moveWorkFile(app, src.id, "personal", "整理目录", "manual", "reports/new");
    await movePages(app, "personal", [{ from: "report", to: "guides/report" }]);
    expect(await read("guides/report")).toEqual(before);
    expect((await readPage(app, "personal", "index")).body).toContain("看[别名](./guides/report.md#说明)和 [[guides/report|报告]]");
    expect((await readPage(app, "personal", "earlier")).slug).toBe("guides/report");
    app.db.close();
  });

  it("moves a page and a folder: old paths still open, links follow, cited-state is kept", async () => {
    const app = await testApp();
    const src = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "d.md", title: "d", text: "第一版\n" });
    await page(app, "alpha", "甲", `引用[原文](src:${src.id}#L1-L1)，链到 [[beta]] 和 [[gamma]]。`);
    await page(app, "beta", "乙", "链到 [[alpha]]");
    await page(app, "gamma", "丙", "无");
    await page(app, "cases/c1", "案一", "无");
    await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "d.md", title: "d", text: "第二版\n" });
    expect((await listPages(app, "personal")).find((p) => p.slug === "alpha")!.staleSources).toBe(1);

    const r = await movePages(app, "personal", [{ from: "alpha", to: "guides/alpha" }, { from: "cases/", to: "kb/cases/" }], { actor: "test" });
    expect(r.moved).toEqual([{ from: "alpha", to: "guides/alpha" }, { from: "cases/c1", to: "kb/cases/c1" }]);
    expect(existsSync(join(spaceDir(app, "personal"), "wiki", "alpha.md"))).toBe(false);
    expect(existsSync(join(spaceDir(app, "personal"), "wiki", "cases"))).toBe(false);

    // The page itself: new path, alias for the old, still stale (moving is not a re-check).
    const moved = await readPage(app, "personal", "guides/alpha");
    expect(moved.meta.aliases).toEqual(["alpha"]);
    expect(moved.body).toContain("[[beta]]");
    expect((await listPages(app, "personal")).find((p) => p.slug === "guides/alpha")!.staleSources).toBe(1);
    // The old path opens the page at its new path.
    expect((await readPage(app, "personal", "alpha")).slug).toBe("guides/alpha");
    expect((await readPage(app, "personal", "cases/c1")).slug).toBe("kb/cases/c1");
    expect((await pageContext(app, "personal", "alpha")).backlinks.map((b) => b.slug)).toEqual(["beta"]);
    // Pages that linked to it now link to the new path, without being counted as re-checked.
    expect((await readPage(app, "personal", "beta")).body.trim()).toBe("链到 [[guides/alpha]]");
    expect((await pageContext(app, "personal", "beta")).missingLinks).toEqual([]);
    expect((await pageContext(app, "personal", "guides/alpha")).missingLinks).toEqual([]);

    // Moving it again keeps both old paths; a rebuild from the files finds the same aliases.
    await movePages(app, "personal", [{ from: "guides/alpha", to: "alpha2" }]);
    expect((await readPage(app, "personal", "alpha2")).meta.aliases?.sort()).toEqual(["alpha", "guides/alpha"]);
    expect((await readPage(app, "personal", "alpha")).slug).toBe("alpha2");
    await exec(app.db, "delete from page_aliases");
    await exec(app.db, "update pages set hash = ''");
    await syncWiki(app, "personal");
    expect((await readPage(app, "personal", "guides/alpha")).slug).toBe("alpha2");
    expect((await readPage(app, "personal", "beta")).body.trim()).toBe("链到 [[alpha2]]");
    expect((await pageContext(app, "personal", "alpha2")).backlinks.map((b) => b.slug)).toEqual(["beta"]);
  });

  it("keeps old paths when a moved page is rewritten, and restores the ones earlier rewrites lost", async () => {
    const app = await testApp();
    await page(app, "a", "甲");
    await movePages(app, "personal", [{ from: "a", to: "dir/a" }]);
    // A writer sends title, summary and kind only; the old path stays.
    await writePage(app, "personal", "dir/a", { meta: { title: "甲二", summary: "摘要", kind: "case" }, body: "新正文" }, { base: pageBase(app, "personal", "dir/a") });
    expect((await readPage(app, "personal", "dir/a")).meta.aliases).toEqual(["a"]);
    expect((await readPage(app, "personal", "a")).slug).toBe("dir/a");

    // Before that, a rewrite dropped them: emulate it, committed like any page write.
    await page(app, "b", "乙");
    await page(app, "e", "戊");
    await movePages(app, "personal", [{ from: "b", to: "dir/b" }, { from: "e", to: "dir/e" }]);
    for (const slug of ["dir/b", "dir/e"]) writeFileSync(join(spaceDir(app, "personal"), "wiki", `${slug}.md`), serializePage({ title: slug }, "重写过的正文"));
    await exec(app.db, "update pages set hash = ''");
    await syncWiki(app, "personal");
    commitLibrary(app.libraryDir, "test: rewrite without aliases");
    await expect(() => readPage(app, "personal", "b")).rejects.toThrow(/不存在/);
    // A page now lives at one of the lost paths; the other page moves on.
    await page(app, "e", "新的戊");
    await movePages(app, "personal", [{ from: "dir/b", to: "dir2/b" }]);

    const dry = await restoreAliases(app, "personal", { dryRun: true });
    expect(dry).toMatchObject({ dryRun: true, pages: 1, aliases: 1, sample: [{ page: "dir2/b", aliases: ["b"] }] });
    await expect(() => readPage(app, "personal", "b")).rejects.toThrow(/不存在/);
    await restoreAliases(app, "personal");
    expect((await readPage(app, "personal", "b")).slug).toBe("dir2/b");
    expect((await readPage(app, "personal", "dir2/b")).meta.aliases?.sort()).toEqual(["b", "dir/b"]);
    expect((await readPage(app, "personal", "e")).meta.title).toBe("新的戊");
    // Running it again finds nothing more.
    expect((await restoreAliases(app, "personal")).pages).toBe(0);
  });

  it("refuses moves that would collide or break the tree", async () => {
    const app = await testApp();
    await page(app, "a", "甲");
    await page(app, "b", "乙");
    await page(app, "dir/x", "丙");
    await expect(() => movePages(app, "personal", [{ from: "a", to: "b" }])).rejects.toThrow(/目标已有页面/);
    await expect(() => movePages(app, "personal", [{ from: "a", to: "dir" }])).rejects.toThrow(/是一个目录/);
    await expect(() => movePages(app, "personal", [{ from: "a", to: "b/c" }])).rejects.toThrow(/是一个页面/);
    await expect(() => movePages(app, "personal", [{ from: "a", to: "../x" }])).rejects.toThrow(/不合法/);
    await expect(() => movePages(app, "personal", [{ from: "a", to: "index" }])).rejects.toThrow(/首页/);
    await expect(() => movePages(app, "personal", [{ from: "nope", to: "z" }])).rejects.toThrow(/不存在/);
    await expect(() => movePages(app, "personal", [{ from: "a", to: "z/" }])).rejects.toThrow(/以 \/ 结尾/);
    await expect(() => movePages(app, "personal", [{ from: "a", to: "z" }, { from: "b", to: "z" }])).rejects.toThrow(/同一个位置/);
    // A swap is fine: targets may be other moves' sources.
    await movePages(app, "personal", [{ from: "a", to: "b" }, { from: "b", to: "a" }]);
    expect((await readPage(app, "personal", "a")).meta.title).toBe("乙");
    expect((await readPage(app, "personal", "b")).meta.title).toBe("甲");
  });

  it("move_page and confirm_page tools work for the page writer and keep within the space", async () => {
    const app = await testApp();
    const src = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "e.md", title: "e", text: "v1\n" });
    await page(app, "p", "页", `[引用](src:${src.id}#L1-L1)`);
    await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "e.md", title: "e", text: "v2\n" });
    expect((await staleDetail(app, "personal")).map((s) => s.slug)).toEqual(["p"]);
    const ctx: ToolContext = { userId: "owner", app, runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent" };
    const out = await callTool(ctx, "move_page", { moves: [{ from: "p", to: "docs/p" }], reason: "归类" });
    expect(out.isError).toBe(false);
    expect(out.text).toContain("docs/p");
    expect((await callTool(ctx, "move_page", { moves: [{ from: "docs/p", to: "index" }] })).isError).toBe(true);
    expect((await callTool({ ...ctx, spaces: ["other"] }, "move_page", { moves: [{ from: "docs/p", to: "p" }] })).isError).toBe(true);
    expect((await staleDetail(app, "personal"))[0].slug).toBe("docs/p");
    expect((await callTool(ctx, "confirm_page", { page: "p" })).text).toContain("docs/p");
    expect(await staleDetail(app, "personal")).toEqual([]);
    const listed = await callTool(ctx, "list_pages", { folder: "docs" });
    expect(listed.text).toContain("docs/p");
  });
});

describe("navigation rows", () => {
  const nav = buildNav([
    { slug: "overview", title: "概览", staleSources: 0 },
    { slug: "flows/ingest", title: "导入", staleSources: 0 },
    { slug: "flows/search/rank", title: "排序", staleSources: 1 },
    { slug: "flows/search/recall", title: "召回", staleSources: 0 },
    { slug: "howto/add-channel", title: "加渠道", staleSources: 0 },
  ]);
  it("lists only what the open folders show", () => {
    const rows = flattenNav(nav as never, new Set(["flows"]));
    expect(rows.map((r) => `${r.depth}:${r.isFolder ? "d" : "p"}:${r.node.title}`)).toEqual(["0:p:概览", "0:d:flows", "1:p:导入", "1:d:search", "0:d:howto"]);
    expect(rows.find((r) => r.node.title === "flows")!.open).toBe(true);
    expect(flattenNav(nav as never, new Set()).map((r) => r.node.title)).toEqual(["概览", "flows", "howto"]);
  });
  it("opens the way to the current page and, in a small wiki, the top-level folders; filtering shows matches under their folders", () => {
    expect(ancestors("flows/search/rank")).toEqual(["flows", "flows/search"]);
    expect([...defaultOpen(nav as never, "flows/search/rank", 100)].sort()).toEqual(["flows", "flows/search"]);
    expect([...defaultOpen(nav as never, "overview", 5)].sort()).toEqual(["flows", "howto"]);
    const hit = flattenNav(nav as never, new Set(), "排序");
    expect(hit.map((r) => r.node.title)).toEqual(["flows", "search", "排序"]);
    // A folder that matches by name keeps all its pages.
    expect(flattenNav(nav as never, new Set(), "howto").map((r) => r.node.title)).toEqual(["howto", "加渠道"]);
    expect(flattenNav(nav as never, new Set(), "没有这个")).toEqual([]);
  });
});
