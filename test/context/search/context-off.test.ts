// B0（docs/v2/restructure/context.md §2.4 “共享 read_source/search/write_file/upsert_item”“检索”两行）：关着的种类和子类
// 在候选读取之前就排掉，占不了 top K；显式 id、路径、分享条目、按引用读都绕不过去；共用的写入工具拒绝写关着的子类并说清
// 是哪个种类、为什么关着。全开时检索结果和改前逐条相同（公开集 nDCG@10 的对照见 scripts/eval-retrieval.ts）。
import { seqMap } from "../../../src/core/seq.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../../../src/main.ts";
import { callTool, type ToolContext } from "../../../src/agents/tools.ts";
import { search, type SearchOptions } from "../../../src/context/search/search.ts";
import { queryText } from "../../../src/context/search/text-query.ts";
import { queryTerms } from "../../../src/context/search/tokenize.ts";
import { closeReadProcess } from "../../../src/context/search/read-process.ts";
import { embedPending, setEmbedderForTests } from "../../../src/context/search/vectors/embeddings.ts";
import { setRerankerForTests } from "../../../src/context/search/rerank.ts";
import { browserContext } from "../../../src/context/search/browser/browser-context.ts";
import { listSources, upsertSource } from "../../../src/context/sources/store.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { setParent } from "../../../src/context/items/parent.ts";
import { one } from "../../../src/core/db.ts";
import { contextClassPorts, classify, closedClassOf, classExclusion } from "../../../src/kernel/modules/context-classes.ts";
import { contextDeclaration } from "../../../src/kernel/modules/context-registry.ts";
import { contextActive } from "../../../src/kernel/modules/context-state.ts";
import { syncModules } from "../../../src/kernel/modules/host.ts";
import { registerProcessHooks } from "../../../src/kernel/modules/plugins/hooks/process-hooks.ts";
import { manifestSchema } from "../../../src/kernel/modules/plugins/registry.ts";
import type { Reranker, Retriever } from "../../../src/kernel/modules/plugins/types.ts";
import { enableDefinitions, fakeEmbedder, testApp } from "../../helpers.ts";

type App = Awaited<ReturnType<typeof testApp>>;
const apps: App[] = [];
const undo: (() => void)[] = [];
afterEach(() => {
  syncModules({});
  for (const stop of undo.splice(0).reverse()) stop();
  setEmbedderForTests(null);
  setRerankerForTests(null);
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) { closeReadProcess(app); app.db.close(); }
});
const open = async () => { const app = await testApp(); apps.push(app); return app; };
const tool = (app: App): ToolContext => ({ app, userId: "owner", runId: null, actor: "agent", spaceId: "personal", spaces: null, tools: null });
const off = (...kinds: string[]) => syncModules({ context: { disabled: kinds } });

/** 70 data definitions that outrank 5 ordinary notes for “refund”: more than the 60 candidates a route reads. */
async function crowded(app: App) {
  await enableDefinitions(app, "personal");
  const defs = await seqMap(Array.from({ length: 70 }), async (_, i) => (await upsertSource(app, {
    spaceId: "personal", kind: "work", uri: `work/数据/口径/示例系统/退款${i}.md`, title: `refund 口径 ${i}`, text: `refund refund refund rule ${i}`,
  })).id);
  const notes = await seqMap(Array.from({ length: 5 }), async (_, i) => (await upsertSource(app, {
    spaceId: "personal", kind: "note", uri: `note-${i}`, title: `note ${i}`,
    text: `refund mentioned once in note ${i}, among many other words about shipping, orders, invoices and customers`,
  })).id);
  return { defs, notes };
}
const ids = async (app: App, opts: Partial<SearchOptions> = {}, query = "refund") =>
  (await search(app, query, { userId: "owner", limit: 5, ...opts })).map(h => h.sourceId ?? h.id);

describe("子类端口", () => {
  it("每个端口指向登记过的种类，且该种类声明了同一父种类的 subsetOf；分类认得开着和关着的记录", () => {
    const ports = contextClassPorts();
    expect(ports.map(p => `${p.kind}@${p.parent}`).sort()).toEqual([
      "cases@pages", "cases@sources", "chats@sources", "definitions@sources", "lines@items", "people@pages", "work@pages",
    ]);
    for (const p of ports) expect(contextDeclaration(p.kind)?.declaration.storage.subsetOf?.some(s => s.kind === p.parent), p.kind).toBe(true);
    expect(classify("sources", { kind: "work", uri: "work/数据/口径/示例系统/订单.md" })).toEqual(["definitions"]);
    expect(classify("sources", { kind: "work", uri: "work/关注/值班/经验.md" })).toEqual(["cases"]);
    expect(classify("sources", { kind: "work", uri: "work/数据/查数/订单.md" })).toEqual([]);
    expect(classify("pages", { kind: "page", slug: "state/work" })).toEqual(["work"]);
    expect(classify("pages", { kind: "person", slug: "team/小王" })).toEqual(["people"]);
    expect(classify("items", { kind: "line" })).toEqual(["lines"]);
    off("definitions");
    expect(closedClassOf("sources", { kind: "work", uri: "work/数据/口径/a.md" })).toBe("definitions");
    expect(closedClassOf("sources", { kind: "work", uri: "work/报告/a.md" })).toBeNull();
  });

  it("排除条件两种数据库通用：substr 比前缀，空列 coalesce", () => {
    expect(classExclusion([], { kind: "s.kind" })).toBeNull();
    expect(classExclusion([{ uriPrefix: "work/数据/口径/" }, { kind: "chat" }], { kind: "s.kind", uri: "s.uri" })).toEqual({
      sql: "not ((substr(coalesce(s.uri, ''), 1, 11) = ?) or (coalesce(s.kind, '') = ?))", params: ["work/数据/口径/", "chat"],
    });
    expect(() => classExclusion([{ slug: "state/work" }], { kind: "s.kind" })).toThrow(/slug/);
  });
});

describe("检索在候选前过滤", () => {
  it("关着的口径占满 top K 时，全文和符号之外的普通材料照样拿到前 5；再开逐条恢复", async () => {
    const app = await open();
    const { defs, notes } = await crowded(app);
    const before = await search(app, "refund", { userId: "owner", limit: 5 });
    expect(before.some(h => defs.includes(h.sourceId!))).toBe(true);
    off("definitions");
    expect(contextActive("definitions")).toBe(false);
    expect((await ids(app)).sort()).toEqual([...notes].sort());
    // A route reading 60 candidates would have had only closed ones: they are left out before the limit.
    const read = await queryText(app, "fts", "chunk", { terms: queryTerms("refund"), limit: 60 });
    expect(read.filter(m => defs.includes(m.data.source_id))).toHaveLength(60);
    expect(await ids(app, { limit: 40 })).toHaveLength(5);
    // Named explicitly as the sources to search: still not.
    expect(await ids(app, { sourceIds: defs.slice(0, 3) })).toEqual([]);
    syncModules({});
    expect(await search(app, "refund", { userId: "owner", limit: 5 })).toEqual(before);
  });

  it("向量路同样在扫描里跳过，关着的片段不占前 K", async () => {
    const app = await open();
    app.config.embeddings.provider = "local";
    setEmbedderForTests(fakeEmbedder());
    const { defs, notes } = await crowded(app);
    while (await embedPending(app)) {}
    const vectorOnly = { routes: { fts: false, symbol: false } };
    expect((await ids(app, vectorOnly)).every(id => defs.includes(id))).toBe(true);
    off("definitions");
    expect((await ids(app, vectorOnly)).sort()).toEqual([...notes].sort());
  });

  it("聊天、关注的经验关着：按材料的 kind 和路径排掉，读也读不到", async () => {
    const app = await open();
    const chat = (await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "chat:group-a/2026-12", title: "项目 A 群", text: "小王：refund 的回调又失败了" })).id;
    const lessons = (await upsertSource(app, { spaceId: "personal", kind: "work", uri: "work/关注/值班/经验.md", title: "经验", text: "refund 回调失败先查签名" })).id;
    const doc = (await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "退款文档", title: "退款文档", text: "refund 回调的说明" })).id;
    expect((await ids(app)).sort()).toEqual([chat, lessons, doc].sort());
    off("chats", "cases");
    expect(await ids(app)).toEqual([doc]);
    for (const source of [chat, lessons]) expect((await callTool(tool(app), "read_source", { source })).isError, source).toBe(true);
    expect((await callTool(tool(app), "read_source", { source: lessons })).text).toContain("排查与回复案例（cases）已关闭");
  });

  it("关着的页面、记忆整类不查；页面里关着的子类（工作近况、人物卡、案例页）不进候选", async () => {
    const app = await open();
    await writePage(app, "personal", "state/work", { meta: { title: "工作近况" }, body: "退款流程本周在推进" });
    await writePage(app, "personal", "people/小王", { meta: { title: "小王" }, body: "小王负责退款流程" });
    await writePage(app, "personal", "cases/退款失败", { meta: { title: "退款失败" }, body: "退款流程卡住时先查回调" });
    await writePage(app, "personal", "guides/退款", { meta: { title: "退款指南" }, body: "退款流程的说明" });
    await remember(app, { spaceId: "personal", kind: "fact", content: "退款流程由小王负责" });
    const kinds = async () => (await search(app, "退款流程", { userId: "owner", limit: 20 })).map(h => `${h.type}:${h.path}`).sort();
    const all = await kinds();
    expect(all).toEqual(expect.arrayContaining(["page:state/work", "page:people/小王", "page:cases/退款失败", "page:guides/退款", "memory:fact"]));
    off("work", "people", "cases");
    expect(await kinds()).toEqual(["memory:fact", "page:guides/退款"]);
    off("pages", "memory");
    expect(await kinds()).toEqual([]);
    syncModules({});
    expect(await kinds()).toEqual(all);
  });
});

describe("显式 id 和读写工具", () => {
  it("read_source 按 id、路径、按引用读都拒绝关着的口径，说清是哪个种类；记忆关着时 mem: 也拒绝", async () => {
    const app = await open();
    await enableDefinitions(app, "personal");
    const write = await callTool(tool(app), "write_file", { space: "personal", path: "数据/口径/示例系统/订单.md", content: "# 订单\n\n- 系统：示例系统\n\n只统计已提交的。" });
    expect(write.isError, write.text).toBe(false);
    const id = /src:([\w-]+)/.exec(write.text)![1];
    const memory = await remember(app, { spaceId: "personal", kind: "fact", content: "订单口径只算已提交的" });
    off("definitions", "memory");
    for (const source of [`src:${id}`, id, "work/数据/口径/示例系统/订单.md"]) {
      const read = await callTool(tool(app), "read_source", { source });
      expect(read.isError, source).toBe(true);
      expect(read.text).toContain("口径（definitions）已关闭：设置 context.disabled 关掉了");
    }
    for (const name of ["source_outline", "annotate_source"]) {
      const r = await callTool(tool(app), name, { source: id, kind: "note", note: "看一下" });
      expect(r.isError, name).toBe(true);
      expect(r.text).toContain("口径（definitions）已关闭");
    }
    const mem = await callTool(tool(app), "read_source", { source: `mem:${memory.id}` });
    expect(mem.isError).toBe(true);
    expect(mem.text).toContain("记忆（memory）已关闭");
    const cited = await callTool(tool(app), "read_source", { source: id, as_cited: `mem:${memory.id}` });
    expect(cited.text).toContain("记忆（memory）已关闭");
    syncModules({});
    const reopened = await callTool(tool(app), "read_source", { source: id });
    expect(reopened.isError, reopened.text).toBe(false);
    expect(reopened.text).toContain("只统计已提交的");
  });

  it("口径关着：write_file 写不了、挪进挪出都不行，列表、扫描和按种类筛选都看不到；普通工作文件照常", async () => {
    const app = await open();
    await enableDefinitions(app, "personal");
    const def = (await upsertSource(app, { spaceId: "personal", kind: "work", uri: "work/数据/口径/示例系统/订单.md", title: "订单", text: "订单口径：只统计 refund 之外的" })).id;
    const plain = await callTool(tool(app), "write_file", { space: "personal", path: "报告/本周", content: "本周 refund 的情况" });
    const plainId = /src:([\w-]+)/.exec(plain.text)![1];
    off("definitions");
    const write = await callTool(tool(app), "write_file", { space: "personal", path: "数据/口径/示例系统/新的.md", content: "# 新的" });
    expect(write.isError).toBe(true);
    expect(write.text).toContain("口径（definitions）已关闭：设置 context.disabled 关掉了，不能写工作文件 数据/口径/示例系统/新的.md");
    expect(await one(app.db, "select 1 from sources where uri = 'work/数据/口径/示例系统/新的.md'")).toBeUndefined();
    for (const [source, path] of [[plainId, "数据/口径/示例系统/挪进来.md"], [def, "报告/挪出去"]]) {
      const moved = await callTool(tool(app), "move_file", { source, path, why: "整理" });
      expect(moved.isError, path).toBe(true);
      expect(moved.text).toContain("口径（definitions）已关闭");
    }
    expect((await callTool(tool(app), "write_file", { space: "personal", path: "报告/本周", base: /工作文件修订 (w\w+)/.exec(plain.text)![1], content: "改了：refund 已处理" })).isError).toBe(false);
    expect((await listSources(app, { spaceId: "personal", kind: "work" })).sources.map(s => s.id)).toEqual([plainId]);
    const listed = await callTool(tool(app), "list_sources", { space: "personal", under: "", depth: 4 });
    expect(listed.text).not.toContain(def);
    const scanned = await callTool(tool(app), "scan", { terms: ["refund"], space: "personal" });
    expect(scanned.text).toContain(plainId);
    expect(scanned.text).not.toContain(def);
    expect(await ids(app, { only: ["work"] })).toEqual([plainId]);
    syncModules({});
    expect((await listSources(app, { spaceId: "personal", kind: "work" })).sources.map(s => s.id).sort()).toEqual([def, plainId].sort());
  });

  it("线关着：upsert_item 不建线、不改线、不挂上也不移出线，write_file 不挂到线上，按线的时间线引用也不读；普通事项照常", async () => {
    const app = await open();
    const line = await upsertItem(app, undefined, { kind: "line", title: "项目 A 的发布" }, "user");
    const child = await upsertItem(app, undefined, { title: "核对发布清单" }, "user");
    await setParent(app, child.id, line.id);
    const src = (await upsertSource(app, { spaceId: "personal", kind: "note", uri: "发布说明", title: "发布说明", text: "发布前先跑回归" })).id;
    const key = (await one<{ sync_key: string }>(app.db, "select sync_key from item_events where item_id = ? and sync_key != '' limit 1", line.id))!.sync_key;
    syncModules({ modules: { disabled: ["lines"] } });
    const refused = [
      { kind: "line", title: "项目 B 的上线" },
      { id: line.id, note: "线关着时记的进展" },
      { id: line.id, status: "done" },
      { title: "补一条检查", parent: line.id },
      { id: child.id, parent: null },
    ];
    for (const args of refused) {
      const r = await callTool(tool(app), "upsert_item", args);
      expect(r.isError, JSON.stringify(args)).toBe(true);
      expect(r.text).toContain("工作线（lines）已关闭：模块 lines 关着");
    }
    expect(await one(app.db, "select 1 from items where title = '项目 B 的上线'")).toBeUndefined();
    expect((await one<{ parent_id: string }>(app.db, "select parent_id from items where id = ?", child.id))!.parent_id).toBe(line.id);
    const todo = await callTool(tool(app), "upsert_item", { title: "给小王回邮件" });
    expect(todo.isError, todo.text).toBe(false);
    const noted = await callTool(tool(app), "upsert_item", { id: child.id, note: "清单核对了一半" });
    expect(noted.isError, noted.text).toBe(false);
    const attached = await callTool(tool(app), "write_file", { space: "personal", path: "报告/发布", content: "发布记录", item: line.id });
    expect(attached.isError).toBe(true);
    expect(attached.text).toContain("工作线（lines）已关闭");
    const cited = await callTool(tool(app), "read_source", { source: src, as_cited: `item-event:${key}` });
    expect(cited.isError).toBe(true);
    expect(cited.text).toContain("工作线（lines）已关闭");
    syncModules({});
    expect((await callTool(tool(app), "upsert_item", { id: line.id, note: "再开后记的进展" })).isError).toBe(false);
  });
});

describe("向插件发送候选", () => {
  it("插件召回不再问关着的种类，回读时排掉关着的子类；交给插件重排的候选里也没有", async () => {
    const app = await open();
    const api = registerProcessHooks(manifestSchema.parse({ id: "demo", name: "示例", permissions: { retriever: true, reranker: true } }), undo);
    await enableDefinitions(app, "personal");
    const def = (await upsertSource(app, { spaceId: "personal", kind: "work", uri: "work/数据/口径/示例系统/退款.md", title: "退款口径", text: "退款口径 refund" })).id;
    const doc = (await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "退款说明", title: "退款说明", text: "退款说明 refund" })).id;
    await writePage(app, "personal", "people/小王", { meta: { title: "小王" }, body: "小王 refund" });
    await writePage(app, "personal", "guides/退款", { meta: { title: "退款指南" }, body: "退款指南 refund" });
    const lookup = vi.fn<Retriever["search"]>(async () => [
      { type: "source", id: def }, { type: "source", id: doc }, { type: "page", id: "personal/people/小王" }, { type: "page", id: "personal/guides/退款" },
    ]);
    api.retriever({ id: "lookup", label: "召回", search: lookup });
    const score = vi.fn<Reranker["score"]>(async (_ctx, req) => req.candidates.map(() => 0.5));
    api.reranker({ id: "rank", label: "排序", score });
    app.config.search.retrievers = [{ provider: "demo:lookup", limit: 20, timeoutMs: 400 }];
    Object.assign(app.config.rerank, { enabled: true, provider: "plugin:demo:rank" });
    const texts = () => score.mock.calls.at(-1)![1].candidates.map(c => c.text).join("\n");

    const all = (await search(app, "unrelated words", { userId: "owner", limit: 10 })).map(h => h.sourceId ?? h.id);
    expect(all).toEqual(expect.arrayContaining([def, doc, "personal/people/小王", "personal/guides/退款"]));
    expect(lookup.mock.calls.at(-1)![1].kinds).toEqual(["chunk", "page", "memory"]);
    expect(texts()).toContain("退款口径");

    off("definitions", "people");
    expect((await search(app, "unrelated words", { userId: "owner", limit: 10 })).map(h => h.sourceId ?? h.id).sort()).toEqual([doc, "personal/guides/退款"].sort());
    expect(texts()).not.toContain("退款口径");
    expect(texts()).not.toContain("小王");

    off("pages", "memory");
    await search(app, "unrelated words", { userId: "owner", limit: 10 });
    expect(lookup.mock.calls.at(-1)![1].kinds).toEqual(["chunk"]);
  });

  it("浏览器侧栏：引用这个网址的页面里没有关着的子类，页面关着时整组不出", async () => {
    const app = await open();
    const url = "https://wiki.example.com/refund";
    const id = (await upsertSource(app, { spaceId: "personal", kind: "web", uri: url, title: "退款页", text: "退款页正文" })).id;
    await writePage(app, "personal", "people/小王", { meta: { title: "小王" }, body: `[退款](src:${id}#L1-L1)` }, { commit: false });
    await writePage(app, "personal", "guides/退款", { meta: { title: "退款指南" }, body: `[退款](src:${id}#L1-L1)` }, { commit: false });
    const wiki = async () => (await browserContext(app, "owner", { url })).groups.find(g => g.id === "wiki")?.items.map(p => (p as { slug: string }).slug).sort();
    const sources = async () => (await browserContext(app, "owner", { url })).groups.find(g => g.id === "url-sources")?.items.map(p => (p as { id: string }).id);
    expect(await wiki()).toEqual(["guides/退款", "people/小王"]);
    off("people");
    expect(await wiki()).toEqual(["guides/退款"]);
    expect(await sources()).toEqual([id]);
    off("pages");
    expect(await wiki()).toBeUndefined();
    expect(await sources()).toEqual([id]);
  });

  it("本机重排拿到的也只有开着的", async () => {
    const app = await open();
    await crowded(app);
    const seen: string[][] = [];
    setRerankerForTests((_q, passages) => { seen.push(passages); return passages.map(() => 0.5); });
    app.config.rerank = { ...app.config.rerank, enabled: true };
    off("definitions");
    await search(app, "refund", { userId: "owner", limit: 5 });
    expect(seen.at(-1)!.length).toBe(5);
    expect(seen.at(-1)!.join("\n")).not.toContain("rule");
  });
});
