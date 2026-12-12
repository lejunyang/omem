import { describe, expect, it } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testApp } from "../../helpers.ts";
import { all, one } from "../../../src/core/db.ts";
import { cleanAsks } from "../../../src/context/search/asks.ts";
import { rebuildAsksIndexBatch } from "../../../src/context/search/asks/asks-index.ts";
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

  it("roundtrips frontmatter and merges questions across page rewrites, with explicit replacement", () => {
    const app = testApp();
    writePage(app, "personal", "guide", { meta: { title: "入口校验", aliases: ["old-guide"], asks: ["界面为何一片空白"] }, body: "正文" }, opts);
    writePage(app, "personal", "guide", { meta: { title: "入口校验", asks: ["界面为何一片空白？", "按钮按下毫无反应"] }, body: "更新正文" }, opts);
    const page = readPage(app, "personal", "guide");
    expect(page.meta.asks).toEqual(["界面为何一片空白", "按钮按下毫无反应"]);
    expect(page.meta.aliases).toEqual(["old-guide"]);
    writePage(app, "personal", "guide", { meta: { title: "入口校验" }, body: "再次更新" }, opts);
    expect(readPage(app, "personal", "guide").meta.asks).toEqual(page.meta.asks);
    writePage(app, "personal", "guide", { meta: { title: "入口校验", asks: [] }, body: "再次更新" }, { ...opts, replaceAsks: true });
    expect(readPage(app, "personal", "guide").meta.asks).toEqual([]);
    app.db.close();
  });

  it("stores and inherits memory questions; an explicitly empty list removes them", () => {
    const app = testApp();
    const m = remember(app, { spaceId: "personal", kind: "experience", subject: "入口校验", content: "检查服务声明", asks: ["入口校验", "界面为何一片空白"], tags: ["旧版客户端"] });
    expect(getMemory(app, m.id).asks).toEqual(["界面为何一片空白"]);
    const next = supersede(app, m.id, { content: "更新检查步骤" });
    expect(next.asks).toEqual(m.asks);
    expect(next.tags).toEqual(m.tags);
    expect(supersede(app, next.id, { content: "新的步骤", asks: [] }).asks).toEqual([]);
    expect(updateMemoryText(app, m.id, { asks: ["按钮按下毫无反应"] }).asks).toEqual(["按钮按下毫无反应"]);
    app.db.close();
  });

  it.each([{ name: "replacePageAsks", saveAsks: replacePageAsks }, { name: "addPageAsks", saveAsks: addPageAsks }])("keeps unsynced file edits discoverable after $name", ({ saveAsks }) => {
    const app = testApp();
    const oldSource = upsertSource(app, { spaceId: "personal", kind: "note", uri: "old-protocol", title: "旧协议", text: "旧声明" });
    const newSource = upsertSource(app, { spaceId: "personal", kind: "note", uri: "new-protocol", title: "新协议", text: "新声明" });
    const page = writePage(app, "personal", "guide", { meta: { title: "旧协议", summary: "旧摘要", aliases: ["old-guide"] }, body: `旧正文 [[old-target]] [依据](src:${oldSource.id}#L1-L1)` }, opts);
    saveAsks(app, "personal", page.slug, ["如何核对协议版本"]);
    expect(syncWiki(app, "personal").indexed).toBe(0);
    const before = one<{ hash: string }>(app.db, "select hash from pages where id=?", page.id)!;
    const edited = {
      meta: { ...readPage(app, "personal", page.slug).meta, title: "新协议", summary: "新摘要", aliases: ["new-guide"] },
      body: `新正文 [[new-target]] [依据](src:${newSource.id}#L1-L1)\n`,
    };
    writeFileSync(join(app.libraryDir, "personal/wiki/guide.md"), serializePage(edited.meta, edited.body));
    const result = saveAsks(app, "personal", page.slug, ["更新后的协议怎么检查"]);
    const saved = "page" in result ? result.page : result;
    expect(one(app.db, "select hash from pages where id=?", page.id)).toEqual(before);
    expect(syncWiki(app, "personal").indexed).toBe(1);
    expect(one(app.db, "select title,summary,body,asks from pages where id=?", page.id)).toEqual({ title: "新协议", summary: "新摘要", body: edited.body, asks: JSON.stringify(saved.meta.asks) });
    expect(all(app.db, "select to_id from page_links where from_id=?", page.id)).toEqual([{ to_id: "personal/new-target" }]);
    expect(all(app.db, "select source_id from page_cites where page_id=?", page.id)).toEqual([{ source_id: newSource.id }]);
    expect(all(app.db, "select alias from page_aliases where space_id='personal' and slug=?", page.slug)).toEqual([{ alias: "new-guide" }]);
    expect(syncWiki(app, "personal").indexed).toBe(0);
    app.db.close();
  });

  it("indexes page/memory questions and memory tags in their title columns", async () => {
    const app = testApp();
    app.config.embeddings.provider = "none";
    const p = writePage(app, "personal", "guide", { meta: { title: "入口校验", asks: ["界面为何一片空白"] }, body: "检查服务声明" }, opts);
    const m = remember(app, { spaceId: "personal", kind: "fact", subject: "请求转发", content: "检查头部版本", asks: ["按钮按下毫无反应"], tags: ["旧版客户端"] });
    expect((await search(app, "一片空白", { userId: "owner", types: ["page"] }))[0].id).toBe(p.id);
    expect((await search(app, "毫无反应", { userId: "owner", types: ["memory"] }))[0].id).toBe(m.id);
    expect((await search(app, "旧版客户端", { userId: "owner", types: ["memory"] }))[0].id).toBe(m.id);
    app.db.close();
  });

  it("rebuilds old FTS rows in bounded resumable batches without rewriting bodies or dates", async () => {
    const app = testApp();
    app.config.embeddings.provider = "none";
    for (let i = 0; i < 3; i++) {
      writePage(app, "personal", `p${i}`, { meta: { title: `主题${i}` }, body: "检查服务声明" }, opts);
      remember(app, { spaceId: "personal", kind: "fact", content: "检查请求版本", tags: ["旧版客户端"] });
    }
    const file = join(app.libraryDir, "personal/wiki/p0.md");
    writeFileSync(file, readFileSync(file, "utf8").replace("title: 主题0", "title: 主题0\nasks: [界面为何一片空白]"));
    const dates = all(app.db, "select id,updated_at from pages order by id");
    const memoryDates = all(app.db, "select id,updated_at from memories order by id");
    // Index rows from before questions and tags were indexed: the content alone.
    textIndex(app).put("memory", all<{ id: string; space_id: string }>(app.db, "select id, space_id from memories").map(m => ({ id: m.id, spaceId: m.space_id, titleTerms: [], bodyTerms: terms("检查请求版本") })));
    expect(rebuildAsksIndexBatch(app, 2)).toBe(2);
    expect(JSON.parse(one<{ value: string }>(app.db, "select value from kv where key='asks_fts_cursor'")!.value).after).toBe("personal/p1");
    let total = 0;
    while (rebuildAsksIndexBatch(app, 2)) total++;
    expect(total).toBeLessThan(8);
    expect(rebuildAsksIndexBatch(app, 2)).toBe(0);
    expect(all(app.db, "select id,updated_at from pages order by id")).toEqual(dates);
    expect(all(app.db, "select id,updated_at from memories order by id")).toEqual(memoryDates);
    expect((await search(app, "一片空白", { userId: "owner", types: ["page"] }))[0].id).toBe("personal/p0");
    expect(await search(app, "旧版客户端", { userId: "owner", types: ["memory"] })).toHaveLength(3);
    app.db.close();
  });
});
