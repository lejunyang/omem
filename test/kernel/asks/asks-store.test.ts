import { describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { testApp } from "../../helpers.ts";
import { all, one } from "../../../src/core/db.ts";
import { cleanAsks } from "../../../src/context/search/asks.ts";
import { search } from "../../../src/context/search/search.ts";
import { textIndex } from "../../../src/context/search/text-index.ts";
import { terms } from "../../../src/context/search/tokenize.ts";
import { addPageAsks, parsePage, readPage, replacePageAsks, serializePage, syncWiki, writePage } from "../../../src/context/wiki/store.ts";
import { getMemory, remember, supersede, updateMemoryText } from "../../../src/context/memory/store.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";

const opts = { commit: false };
describe("retrieval questions in storage", () => {
  it("silently trims lengths, case/punctuation duplicates and the title", () => {
    expect(cleanAsks(["  为什么白屏？  ", "“为什么白屏”", "TITLE", "title！", "短", "长".repeat(81), 3, "abcd", "ABCD!"], "Title", 8)).toEqual(["为什么白屏？", "abcd"]);
    expect(cleanAsks(Array.from({ length: 10 }, (_, i) => `问题应该怎么处理${i}`), "", 5)).toHaveLength(5);
    expect(cleanAsks(["🙂".repeat(80)], "", 8)).toHaveLength(1);
    expect(parsePage('---\ntitle: 标题名字\nasks: [标题名字, 为什么白屏, 为什么白屏？]\n---\n正文').meta.asks).toEqual(["为什么白屏"]);
  });

  it("roundtrips frontmatter and merges questions across page rewrites, with explicit replacement", async () => {
    const app = await testApp();
    const first = await writePage(app, "personal", "guide", { meta: { title: "入口校验", aliases: ["old-guide"], asks: ["界面为何一片空白"] }, body: "正文" }, opts);
    await writePage(app, "personal", "guide", { meta: { title: "入口校验", asks: ["界面为何一片空白？", "按钮按下毫无反应"] }, body: "更新正文" }, { ...opts, base: first.revision });
    const page = await readPage(app, "personal", "guide");
    expect(page.meta.asks).toEqual(["界面为何一片空白", "按钮按下毫无反应"]);
    expect(page.meta.aliases).toEqual(["old-guide"]);
    const next = await writePage(app, "personal", "guide", { meta: { title: "入口校验" }, body: "再次更新" }, { ...opts, base: page.revision });
    expect((await readPage(app, "personal", "guide")).meta.asks).toEqual(page.meta.asks);
    await writePage(app, "personal", "guide", { meta: { title: "入口校验", asks: [] }, body: "再次更新" }, { ...opts, base: next.revision, replaceAsks: true });
    expect((await readPage(app, "personal", "guide")).meta.asks).toEqual([]);
    app.db.close();
  });

  it("stores and inherits memory questions; an explicitly empty list removes them", async () => {
    const app = await testApp();
    const m = await remember(app, { spaceId: "personal", kind: "experience", subject: "入口校验", content: "检查服务声明", asks: ["入口校验", "界面为何一片空白"], tags: ["旧版客户端"] });
    expect((await getMemory(app, m.id)).asks).toEqual(["界面为何一片空白"]);
    const next = await supersede(app, m.id, { content: "更新检查步骤" });
    expect(next.asks).toEqual(m.asks);
    expect(next.tags).toEqual(m.tags);
    expect((await supersede(app, next.id, { content: "新的步骤", asks: [] })).asks).toEqual([]);
    expect((await updateMemoryText(app, m.id, { asks: ["按钮按下毫无反应"] })).asks).toEqual(["按钮按下毫无反应"]);
    app.db.close();
  });

  it.each([{ name: "replacePageAsks", saveAsks: replacePageAsks }, { name: "addPageAsks", saveAsks: addPageAsks }])("keeps unsynced file edits discoverable after $name", async ({ saveAsks }) => {
    const app = await testApp();
    const oldSource = await upsertSource(app, { spaceId: "personal", kind: "note", uri: "old-protocol", title: "旧协议", text: "旧声明" });
    const newSource = await upsertSource(app, { spaceId: "personal", kind: "note", uri: "new-protocol", title: "新协议", text: "新声明" });
    const page = await writePage(app, "personal", "guide", { meta: { title: "旧协议", summary: "旧摘要", aliases: ["old-guide"] }, body: `旧正文 [[old-target]] [依据](src:${oldSource.id}#L1-L1)` }, opts);
    await saveAsks(app, "personal", page.slug, ["如何核对协议版本"]);
    expect((await syncWiki(app, "personal")).indexed).toBe(0);
    const before = (await one<{ hash: string }>(app.db, "select hash from pages where id=?", page.id))!;
    const edited = {
      meta: { ...(await readPage(app, "personal", page.slug)).meta, title: "新协议", summary: "新摘要", aliases: ["new-guide"] },
      body: `新正文 [[new-target]] [依据](src:${newSource.id}#L1-L1)\n`,
    };
    writeFileSync(join(app.libraryDir, "personal/wiki/guide.md"), serializePage(edited.meta, edited.body));
    const result = await saveAsks(app, "personal", page.slug, ["更新后的协议怎么检查"]);
    const saved = "page" in result ? result.page : result;
    expect(await one(app.db, "select hash from pages where id=?", page.id)).toEqual(before);
    expect((await syncWiki(app, "personal")).indexed).toBe(1);
    expect(await one(app.db, "select title,summary,body,asks from pages where id=?", page.id)).toEqual({ title: "新协议", summary: "新摘要", body: edited.body, asks: JSON.stringify(saved.meta.asks) });
    expect(await all(app.db, "select to_id from page_links where from_id=?", page.id)).toEqual([{ to_id: "personal/new-target" }]);
    expect(await all(app.db, "select source_id from page_cites where page_id=?", page.id)).toEqual([{ source_id: newSource.id }]);
    expect(await all(app.db, "select alias from page_aliases where space_id='personal' and slug=?", page.slug)).toEqual([{ alias: "new-guide" }]);
    expect((await syncWiki(app, "personal")).indexed).toBe(0);
    app.db.close();
  });

  it("finds a page or a memory by a question it answers, and a memory by its tags", async () => {
    const app = await testApp();
    app.config.embeddings.provider = "none";
    const p = await writePage(app, "personal", "guide", { meta: { title: "入口校验", asks: ["界面为何一片空白"] }, body: "检查服务声明" }, opts);
    const m = await remember(app, { spaceId: "personal", kind: "fact", subject: "请求转发", content: "检查头部版本", asks: ["按钮按下毫无反应"], tags: ["旧版客户端"] });
    expect((await search(app, "一片空白", { userId: "owner", types: ["page"] }))[0].id).toBe(p.id);
    expect((await search(app, "毫无反应", { userId: "owner", types: ["memory"] }))[0].id).toBe(m.id);
    expect((await search(app, "旧版客户端", { userId: "owner", types: ["memory"] }))[0].id).toBe(m.id);
    app.db.close();
  });

  it("rebuilds the full text from the stored rows without rewriting bodies or dates", async () => {
    const app = await testApp();
    app.config.embeddings.provider = "none";
    for (let i = 0; i < 3; i++) {
      await writePage(app, "personal", `p${i}`, { meta: { title: `主题${i}`, asks: i ? [] : ["界面为何一片空白"] }, body: "检查服务声明" }, opts);
      await remember(app, { spaceId: "personal", kind: "fact", content: "检查请求版本", tags: ["旧版客户端"] });
    }
    const dates = await all(app.db, "select id,updated_at from pages order by id");
    const memoryDates = await all(app.db, "select id,updated_at from memories order by id");
    // Full text that lost the questions and the tags: the same words in every row.
    const index = await textIndex(app);
    await index.put("row", (await all<{ id: number; space_id: string }>(app.db, "select id, space_id from search_rows")).map(r => ({ id: String(r.id), spaceId: r.space_id, titleTerms: [], bodyTerms: terms("检查请求版本") })));
    expect(await search(app, "一片空白", { userId: "owner", types: ["page"] })).toEqual([]);
    expect(await search(app, "旧版客户端", { userId: "owner", types: ["memory"] })).toEqual([]);
    await index.rebuild("row");
    expect(await all(app.db, "select id,updated_at from pages order by id")).toEqual(dates);
    expect(await all(app.db, "select id,updated_at from memories order by id")).toEqual(memoryDates);
    expect((await search(app, "一片空白", { userId: "owner", types: ["page"] }))[0].id).toBe("personal/p0");
    expect(await search(app, "旧版客户端", { userId: "owner", types: ["memory"] })).toHaveLength(3);
    app.db.close();
  });
});
