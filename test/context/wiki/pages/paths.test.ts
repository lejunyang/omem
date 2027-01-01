import Fastify from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { enableDefinitions, testApp } from "../../../helpers.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { HttpError } from "../../../../src/core/util.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import { registerSearchRoutes } from "../../../../src/app/http/search.ts";
import { registerWikiRoutes } from "../../../../src/context/wiki/http/pages.ts";
import { deleteSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { moveSource } from "../../../../src/context/sources/intake/archive.ts";
import { setVisibility } from "../../../../src/kernel/identity/visibility.ts";
import { findObjects } from "../../../../src/context/search/objects/lookup.ts";
import { addressOf, hrefFor, hrefFrom, sourceRange } from "../../../../src/context/shared/addresses/address.ts";
import { markdownLinks } from "../../../../src/context/shared/addresses/markdown.ts";
import { sourceAddress, sourceAt } from "../../../../src/context/shared/addresses/source.ts";
import { resolveAddress } from "../../../../src/context/shared/addresses/resolve.ts";
import { changeShelf } from "../../../../src/context/wiki/pages/shelved.ts";
import { publishedText } from "../../../../src/context/wiki/pages/links.ts";
import { extractCites, extractLinks, movePages, pageContext, readPage, writePage } from "../../../../src/context/wiki/store.ts";

const app = await testApp();
const server = Fastify();
const headers = (user = "writer") => ({ "x-user": user });
const where = (href: string, who?: string) => server.inject({ url: "/api/references/resolve?href=" + encodeURIComponent(href), headers: headers(who) });
const ctx = { app, spaceId: "team", userId: "writer", spaces: ["team", "other"], actor: "agent" as const, tools: null, runId: null, role: "wiki-writer" };
const audience = { app, spaces: ctx.spaces, readers: ["writer"] };
const put = (slug: string, body: string, space = "team") =>
  writePage(app, space, slug, { meta: { title: slug, kind: "guide" }, body }, { commit: false, userId: "writer" });
const doc = (uri: string, title: string, spaceId = "team") => upsertSource(app, { spaceId, kind: "doc", uri, title, text: "先核对渠道\n两天后到账\n周末顺延" });
const resolve = (url: string, users = ["writer"]) => resolveAddress(app, addressOf(url)!, users);
beforeAll(async () => {
  await createUser(app, { id: "writer", name: "小王" });
  await createUser(app, { id: "reader", name: "小林" });
  for (const id of ctx.spaces) {
    await createSpace(app, { id, name: id });
    await addMember(app, id, "writer", "editor");
  }
  await addMember(app, "team", "reader", "reader");
  server.addHook("onRequest", async req => { (req as { userId?: string }).userId = String(req.headers["x-user"]); });
  server.setErrorHandler((err: Error, _req, reply) => { reply.status(err instanceof HttpError ? err.status : 500).send({ error: err.message }); });
  registerWikiRoutes(server, app);
  registerSearchRoutes(server, app);
});
afterAll(async () => { await server.close(); await app.events.emit("close"); app.db.close(); });

it("路径按文件所在目录计算，保留中文和片段，特殊字符只转义一次", () => {
  const here = { space: "项目甲", slug: "指南/出款" };
  const a = { space: here.space, kind: "wiki" as const, path: "规则/到账时限", fragment: "例外" };
  expect(hrefFrom(a, here)).toBe("../规则/到账时限.md#例外");
  expect(addressOf(hrefFrom(a, here), here)).toEqual(a);
  expect(hrefFrom({ ...a, space: "项目乙" }, here)).toBe("omem://spaces/项目乙/wiki/规则/到账时限.md#例外");
  expect(addressOf("同级.md", here)?.path).toBe("指南/同级");
  const special = { ...a, kind: "sources" as const, path: "文档/说明 (A)#%20?.md", fragment: "L1-L3" };
  expect(addressOf(hrefFor(special))).toEqual(special);
  expect(hrefFor(special)).toContain("说明%20%28A%29%23%2520%3F.md");
  expect(addressOf("../指南/同级.md")).toBeUndefined();
  for (const invalid of ["../../外部.md", "./%2e%2e/上级.md", "/目录/首页.md", "x%2Fy.md", "x%5Cy.md", "%xx.md", "x.md?file=1",
    "omem://spaces/../wiki/首页.md", "omem://spaces/team/wiki/目录%2F首页.md", "omem://spaces/team/wiki/首页", "omem://spaces/team/sources/文档/%00.md"])
    expect(addressOf(invalid, here), invalid).toBeUndefined();
  for (const s of ["L0", "L4-L3", "L1-L9-end", "L12345678901234567890", "L%xx"]) expect(sourceRange(s)).toBeNull();
});

it("行内标签示例和列表续段不吞后面的引用，代码里的示例仍不计入反链", () => {
  const base = { space: "team", slug: "指南/首页" };
  const body = [
    "介绍 `<code>`、`<script>` 与 `<!--`。", "", "[[说明]]", "",
    "8. 准备凭证", "", "    继续见 [[步骤]] 和 [示例](./示例.md)。", "",
    "       [[代码]]", "    - 子项", "        [[子项续段]]", "          [[子项代码]]",
    "", "回到正文", "", "    [[缩进代码]]", "", "<code>`[[代码]]`</code> [[正文]]",
    "孤立的 ` 不跨段", "", "[[下一段]] 与 `示例`", "<!-- `[[注释]] -->", "```", "[[不可见]]", "```",
  ].join("\n");
  expect(extractLinks(body, base)).toEqual(["说明", "步骤", "指南/示例", "子项续段", "正文", "下一段"]);
  for (const link of markdownLinks(body, base)) expect(body.slice(link.start, link.end)).toBe(link.raw);
});

it("只解析可点击的正文链接，保留代码、转义、图片、标题和 Unicode 偏移", () => {
  const a = "omem://spaces/team/sources/文档/指南.md#L2-L3";
  const example = `[样例](${a}) [[旧页]] [页](./a.md)`;
  const body = ["😀[**费用**](../费用.md#例外 \"页\")", "`" + example + "`", "~~~md", example, "~~~",
    "    " + example, "<code>" + example + "</code>", "!" + example.split(" ")[0], "\\[[旧页]]", "\\[页](./a.md)",
    `[见` + "`A`" + `](<${a}> '说明')`, "[[目录/名|别名]]", "[旧](src:old#L2-3)"].join("\n");
  const base = { space: "team", slug: "指南/页" };
  const hits = markdownLinks(body, base);
  for (const h of hits) expect(body.slice(h.start, h.end)).toBe(h.raw);
  expect(extractLinks(body, base)).toEqual(["费用", "目录/名"]);
  expect(extractCites(body)).toEqual([{ ref: a.split("#")[0], lineStart: 2, lineEnd: 3 }, { ref: "old", lineStart: 2, lineEnd: 3 }]);
});

it("旧稿经工具发布为相对页链与可读依据，显示、查找、回读和反链都用同一个目标", async () => {
  const source = await doc("billing/guide", "渠道说明");
  await put("规则/到账时限", "## 例外\n具体规则");
  await put("规则/到账时限", "其他空间的规则", "other");
  const written = await callTool(ctx, "write_page", { page: "指南/出款", title: "出款指南", summary: "核对规则",
    body: `[[规则/到账时限#例外|到账规则]]，[[other:规则/到账时限|异地规则]]。两天后到账[渠道说明](src:${source.id}#L2-L3)。` });
  expect(written.isError, written.text).toBe(false);
  const page = await readPage(app, "team", "指南/出款");
  const href = "omem://spaces/team/sources/文档/渠道说明.md#L2-L3";
  expect(page.body).toBe(`[到账规则](../规则/到账时限.md#例外)，[异地规则](omem://spaces/other/wiki/规则/到账时限.md)。两天后到账[渠道说明](${href})。\n`);
  expect(await one(app.db, "select source_id,line_start,line_end from page_cites where page_id=?", page.id))
    .toEqual({ source_id: source.id, line_start: 2, line_end: 3 });
  expect(await one(app.db, "select source_id,state from cite_anchors where holder=?", "page:" + page.id)).toMatchObject({ source_id: source.id, state: "same" });
  expect((await pageContext(app, "team", "规则/到账时限")).backlinks).toMatchObject([{ slug: "指南/出款" }]);
  const read = await callTool(ctx, "read_source", { source: href });
  expect(read.isError, read.text).toBe(false);
  expect(read.text).toContain("两天后到账");
  expect(read.text).not.toContain("先核对渠道");
  expect(read.text).toContain(`渠道说明.md:2-3](src:${source.id}#L2-L3)`);
  const rules = await callTool(ctx, "read_page", { page: "../规则/到账时限.md#例外", from_page: "指南/出款" });
  expect(rules.isError, rules.text).toBe(false);
  expect(rules.text).toContain("具体规则");
  const remote = "omem://spaces/other/wiki/规则/到账时限.md";
  expect((await callTool(ctx, "read_page", { page: remote })).text).toContain("其他空间的规则");
  expect((await callTool({ ...ctx, spaces: ["team"] }, "read_page", { page: remote })).isError).toBe(true);
  expect((await callTool(ctx, "read_page", { page: remote.replace("规则/", "找不到/") })).isError).toBe(true);
  const found = await findObjects(audience, { query: "omem://spaces/team/wiki/指南/出款.md", mode: "relations" });
  expect(found.entries).toMatchObject([{ id: page.id, href: "omem://spaces/team/wiki/指南/出款.md" }]);
  expect(found.related).toMatchObject([{ id: source.id, href }]);
  const pasted = await callTool(ctx, "search", { query: href });
  expect(pasted.isError, pasted.text).toBe(false);
  expect(pasted.text).toContain(href);
  expect((await findObjects(audience, { query: href, mode: "exact" })).entries).toMatchObject([{ id: source.id, from: 2, to: 3, href }]);
  expect((await where(href)).json()).toEqual({ id: source.id, type: "source", space: "team", from: 2, to: 3 });
  expect((await where(remote, "reader")).statusCode).toBe(404);
  expect((await where(remote + "#例外")).json()).toMatchObject({ space: "other", slug: "规则/到账时限", fragment: "例外" });
});

it("只移起点、终点或同批移动时重算链接且只改一次，保留原位置别名、章节和代码示例", async () => {
  await put("a/规则", "规则");
  await put("a/旁注", "原注释");
  await put("a/页", "[规则](./规则.md#说明) [旁注](./旁注.md) `[不动](./旁注.md)`");
  await put("页外", "[链接](./a/页.md)");
  await put("跨空间", "[规则](omem://spaces/team/wiki/a/规则.md#说明)", "other");
  await movePages(app, "team", [{ from: "a/页", to: "b/深/页" }, { from: "a/规则", to: "b/规则" }]);
  expect((await readPage(app, "team", "b/深/页")).body).toBe("[规则](../规则.md#说明) [旁注](../../a/旁注.md) `[不动](./旁注.md)`\n");
  expect((await readPage(app, "team", "页外")).body).toContain("[链接](./b/深/页.md)");
  expect((await readPage(app, "other", "跨空间")).body).toContain("omem://spaces/team/wiki/b/规则.md#说明");
  expect(await resolve("omem://spaces/team/wiki/a/页.md")).toMatchObject({ slug: "b/深/页" });
  expect(await all(app.db, "select to_id from page_links where from_id=? order by to_id", "team/b/深/页"))
    .toEqual([{ to_id: "team/a/旁注" }, { to_id: "team/b/规则" }]);
});

it("空间合并后再改页名，旧链接按实际目标核对权限并保留小节，旧空间编号重用后不再跟随", async () => {
  await put("迁入/甲", "## 周末\n\n确认到账", "other");
  await run(app.db, "insert into kv(key,value) values(?,?)", "merged-page/retired/旧稿", JSON.stringify({ space: "other", slug: "迁入/甲" }));
  await movePages(app, "other", [{ from: "迁入/甲", to: "迁入/乙" }]);
  const href = "omem://spaces/retired/wiki/旧稿.md#周末";
  const located = { type: "page", space: "other", slug: "迁入/乙", fragment: "周末" };
  expect(await resolve(href)).toEqual(located);
  expect((await where(href)).json()).toEqual({ ...located, fromSpace: "retired" });
  expect((await where(href, "reader")).statusCode).toBe(404);
  expect(await resolve(href, ["writer", "reader"])).toBeNull();
  expect(await resolveAddress(app, addressOf(href)!, ["writer"], ["team", "retired"])).toBeNull();
  expect(await resolveAddress(app, addressOf(href)!, ["writer"], ["other"])).toEqual(located);
  expect((await callTool(ctx, "read_page", { page: href })).text).toContain("确认到账");
  expect((await callTool({ ...ctx, spaces: ["team"] }, "read_page", { page: href })).isError).toBe(true);
  const body = "[原页](" + href + ")";
  expect(await publishedText(app, { space: "team", slug: "目录" }, body, audience)).toBe("[原页](omem://spaces/other/wiki/迁入/乙.md#周末)");
  await put("合并入口", body);
  expect(await one(app.db, "select to_id from page_links where from_id=?", "team/合并入口")).toEqual({ to_id: "other/迁入/乙" });
  await createSpace(app, { id: "retired", name: "新空间" });
  expect(await resolve(href)).toBeNull();
});

it("收起页仍可按明确链接回看，须能查看所属空间", async () => {
  await put("归档/旧例", "当时按旧版流程验收。", "other");
  await changeShelf(app, "writer", "other", { slugs: ["归档/旧例"], why: "新版已发布" });
  const href = "omem://spaces/other/wiki/归档/旧例.md";
  expect(await one(app.db, "select id from pages where id=?", "other/归档/旧例")).toBeUndefined();
  expect(await resolve(href)).toEqual({ type: "page", space: "other", slug: "归档/旧例" });
  expect(await resolve(href, ["writer", "reader"])).toBeNull();
  expect((await where(href, "reader")).statusCode).toBe(404);
  expect((await callTool(ctx, "read_page", { page: href })).text).toContain("当时按旧版流程验收");
});

it("同名不猜，改名和地址复用后仍认原件，撤权与删除都不能改读新同名", async () => {
  const first = await doc("documents/one", "重名示例");
  const second = await doc("documents/two", "重名示例");
  const plain = "omem://spaces/team/sources/文档/重名示例.md";
  expect(await resolve(plain)).toBeNull();
  const href = hrefFor((await sourceAddress(app, first.id))!);
  expect(href).toMatch(/重名示例~[0-9a-f]{12}\.md$/);
  expect(await resolve(href)).toMatchObject({ id: first.id });
  expect(hrefFor((await sourceAddress(app, second.id))!)).not.toBe(href);
  const old = await doc("documents/prev", "旧指南");
  const oldLink = "omem://spaces/team/sources/文档/旧指南.md";
  await put("指南/旧版", `[材料](${oldLink}#L1)`);
  await doc("documents/prev", "新指南");
  const newer = await doc("documents/new", "旧指南");
  expect(await sourceAt(app, addressOf(oldLink)!)).toBe(old.id);
  expect(await resolve(oldLink)).toMatchObject({ id: old.id });
  expect(hrefFor((await sourceAddress(app, newer.id))!)).not.toBe(oldLink);
  await setVisibility(app, old.id, "restricted", ["writer"]);
  expect(await resolve(oldLink, ["writer", "reader"])).toBeNull();
  expect((await where(oldLink, "reader")).statusCode).toBe(404);
  expect((await callTool({ ...ctx, userId: "reader" }, "read_source", { source: oldLink })).isError).toBe(true);
  const hidden = await server.inject({ url: "/api/wiki/team/page/" + encodeURI("指南/旧版"), headers: headers("reader") });
  expect(hidden.statusCode).toBe(200);
  expect(hidden.json().body).toContain("不可见");
  expect(hidden.json().revision).toBeUndefined();
  expect(hidden.body).not.toContain("旧指南");
  expect(hidden.body).not.toContain("新指南");
  expect((await callTool({ ...ctx, userId: "reader" }, "read_page", { page: "指南/旧版" })).text).not.toContain("旧指南");
  await deleteSource(app, old.id);
  expect(await resolve(oldLink)).toBeNull();
  expect((await findObjects(audience, { mode: "exact", query: oldLink })).entries).toEqual([]);
});

it("已绑定的旧地址跟随原件跨空间移动，仍须能读两边，不能换成同名材料", async () => {
  const source = await doc("documents/moving", "交接办法");
  const href = "omem://spaces/team/sources/文档/交接办法.md#L2-L3";
  await put("移交/页", `[交接](${href})`);
  await moveSource(app, source.id, "other", "移交归属", "binding");
  const replacement = await doc("documents/replacement", "交接办法");
  expect(await resolve(href)).toMatchObject({ type: "source", id: source.id, space: "other", from: 2, to: 3 });
  expect(await resolve(href, ["writer", "reader"])).toBeNull();
  expect((await where(href, "reader")).statusCode).toBe(404);
  expect((await where(href)).json()).toMatchObject({ id: source.id, space: "other", fromSpace: "team" });
  expect(await findObjects(audience, { mode: "exact", query: href })).toMatchObject({ entries: [{ id: source.id }] });
  expect((await callTool(ctx, "read_source", { source: href })).text).toContain("两天后到账");
  for (const spaces of [["team"], ["other"]]) {
    expect(await resolveAddress(app, addressOf(href)!, ["writer"], spaces)).toBeNull();
    expect((await callTool({ ...ctx, spaces }, "read_source", { source: href })).isError).toBe(true);
    expect((await callTool(ctx, "read_source", { source: href, space: spaces[0] })).isError).toBe(true);
  }
  await createUser(app, { id: "receiving", name: "小李" });
  await addMember(app, "other", "receiving", "reader");
  expect(await resolve(href, ["receiving"])).toBeNull();
  expect(hrefFor((await sourceAddress(app, replacement.id))!)).not.toBe(href.split("#")[0]);
  const another = await put("移交/新稿", `[交接](${href})`);
  expect(another.body).toContain("omem://spaces/other/sources/文档/交接办法.md#L2-L3");
  await setVisibility(app, source.id, "restricted", ["receiving"]);
  expect(await resolve(href)).toBeNull();
  expect((await where(href)).statusCode).toBe(404);
});

it("没有绑定过的地址不能跟着同名标题跨空间查找", async () => {
  const source = await doc("documents/unbound", "还没引用的材料");
  const href = hrefFor((await sourceAddress(app, source.id))!);
  await moveSource(app, source.id, "other", "移交归属");
  expect(await resolve(href)).toBeNull();
});

it("网页写入不接受越界行或其他空间同名兜底，口径和文件有不同的目录", async () => {
  const send = (slug: string, href: string) => server.inject({ method: "PUT", url: "/api/wiki/team/page/" + slug,
    headers: headers(), payload: { title: "指南", body: "[操作](" + href + ")" } });
  await doc("remote", "专用规则", "other");
  const href = "omem://spaces/team/sources/文档/专用规则.md";
  expect((await send("missing", href)).statusCode).toBe(400);
  await doc("local", "专用规则");
  expect((await send("invalid", href + "#L1-L100")).statusCode).toBe(400);
  expect((await send("bad", href + "#L0")).statusCode).toBe(400);
  expect((await send("outside", "../目录/规则.md")).statusCode).toBe(400);
  expect((await send("valid", href + "#L1")).statusCode).toBe(200);
  await enableDefinitions(app, "team");
  const def = await upsertSource(app, { spaceId: "team", kind: "work", title: "出款", uri: "work/数据/口径/结算/出款.md", text: "# 出款\n种类：指标\n## 问法\n未支付金额怎么核实" });
  const work = await upsertSource(app, { spaceId: "team", kind: "work", title: "检查", uri: "work/每周/检查清单.md", text: "检查说明" });
  const definition = "omem://spaces/team/definitions/结算/出款.md";
  const file = "omem://spaces/team/sources/工作文件/每周/检查清单.md";
  expect(hrefFor((await sourceAddress(app, def.id))!)).toBe(definition);
  expect(hrefFor((await sourceAddress(app, work.id))!)).toBe(file);
  expect((await callTool(ctx, "read_source", { source: definition })).text).toContain("未支付金额怎么核实");
  expect((await callTool(ctx, "read_source", { source: file })).text).toContain("检查说明");
  expect((await callTool(ctx, "read_source", { source: file, space: "other" })).isError).toBe(true);
  expect((await callTool({ ...ctx, view: {} }, "read_source", { source: file })).isError).toBe(true);
  expect((await findObjects(audience, { mode: "definitions", query: definition })).entries).toMatchObject([{ id: def.id, type: "definition" }]);
});
