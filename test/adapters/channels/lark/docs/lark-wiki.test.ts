import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { answerAsk, listAsks } from "../../../../../src/kernel/asks/asks.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../../../src/agents/tools.ts";
import { resetLarkAuthForTests } from "../../../../../src/adapters/channels/lark/identity/lark-auth.ts";
import { setLarkCliForTests } from "../../../../../src/adapters/channels/lark/lark-cli.ts";
import { importLarkDocument, startRefresh, continueRefresh } from "../../../../../src/adapters/channels/lark/docs/lark-docs.ts";
import { rememberPerson } from "../../../../../src/adapters/channels/lark/identity/lark-people.ts";
import { setLarkClient } from "../../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { continueCrawl, crawlLoop, getCrawl, startCrawl, wikiLocation, clearWikiLocationCache } from "../../../../../src/adapters/channels/lark/docs/lark-wiki.ts";
import { all, one, run } from "../../../../../src/core/db.ts";
import { createRun } from "../../../../../src/kernel/agent/run/runs.ts";
import { createThread } from "../../../../../src/kernel/agent/session/threads.ts";
import { receive } from "../../../../../src/kernel/agent/session/inbox.ts";
import { askCard } from "../../../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { createSpace } from "../../../../../src/core/spaces.ts";
import { matchesArchive, saveArchiveRule } from "../../../../../src/context/sources/intake/archive.ts";
import { getSource, sourceText } from "../../../../../src/context/sources/store.ts";
import { testApp, testLarkConfig } from "../../../../helpers.ts";

const ORIGIN = "https://tenant.larkoffice.com";
const PERSONAL = "7000000000000000001";
const TEAM = "7000000000000000002";

type Node = { title: string; children?: string[]; space?: string; type?: string; parent?: string; nodeType?: string };

/**
 * A fake lark-cli with a knowledge base: wiki nodes by token (their children listed by node-list),
 * docs fetched by the same token, the personal library, and doc writes recorded.
 */
function fakeWiki(nodes: Record<string, Node>, opts: { denyList?: boolean; nodeError?: string; failUpdates?: number; fetchError?: (token: string) => string | null; onWrite?: (args: string[], cwd: string) => void } = {}) {
  const calls: string[][] = [];
  let updates = 0;
  setLarkCliForTests(async (args, cwd) => {
    // A doc write's content goes through a file: recorded in its place.
    calls.push(cwd && args.includes("@content.md") ? args.map((a) => (a === "@content.md" ? readFileSync(join(cwd, "content.md"), "utf8") : a)) : args);
    if (cwd && (args[1] === "+update" || args[1] === "+create")) opts.onWrite?.(args, cwd);
    const flag = (name: string) => args[args.indexOf(name) + 1];
    const node = (token: string) => {
      const n = nodes[token];
      return { space_id: n.space ?? TEAM, node_token: token, parent_node_token: n.parent, obj_token: `obj_${token}`, obj_type: n.type ?? "docx", node_type: n.nodeType ?? "origin", title: n.title, has_child: !!n.children?.length };
    };
    if (args[0] === "docs" && args[1] === "+fetch") {
      const token = flag("--doc").split("/").pop()!;
      const failing = opts.fetchError?.(token);
      if (failing) return { ok: false, error: { type: "authentication", message: failing } };
      if (!nodes[token]) throw new Error("not found");
      return { ok: true, data: { document: { document_id: `obj_${token}`, revision_id: 1, content: `<title>${nodes[token].title}</title>\n${nodes[token].title} 的正文` } } };
    }
    if (args[0] === "wiki" && args[1] === "+node-get") {
      if (opts.nodeError) throw new Error(opts.nodeError);
      const token = flag("--node-token").split("/").pop()!;
      if (!nodes[token]) return { ok: false, error: { code: 131014, message: "131014 not mounted in wiki" } };
      return { ok: true, data: node(token) };
    }
    if (args[0] === "wiki" && args[1] === "+node-list") {
      if (opts.denyList) return { ok: false, error: { type: "authorization", subtype: "missing_scope", message: "missing scope", missing_scopes: ["wiki:node:retrieve"] } };
      const parent = flag("--parent-node-token");
      return { ok: true, data: { nodes: (nodes[parent]?.children ?? []).map(node), has_more: false } };
    }
    if (args[0] === "wiki" && args[1] === "spaces" && args[2] === "get") {
      const id = JSON.parse(flag("--params")).space_id;
      return { ok: true, data: { space: id === "my_library" ? { space_id: PERSONAL, name: "我的文档库" } : { space_id: id, name: "项目 A 知识库" } } };
    }
    if (args[0] === "auth" && args[1] === "login" && args.includes("--no-wait")) return { ok: true, data: { verification_url: "https://tenant.larkoffice.com/auth?code=X", device_code: "dc1", expires_in: 600 } };
    if (args[0] === "auth" && args[1] === "login") return new Promise(() => {});
    if (args[0] === "auth" && args[1] === "status") return { ok: true, identities: { user: { openId: "ou_me", userName: "本人", scope: "wiki:node:read docx:document" } } };
    if (args[0] === "docs" && args[1] === "+create") return { ok: true, data: { document: { document_id: "docx_new", url: `${ORIGIN}/docx/docx_new` } } };
    if (args[0] === "docs" && args[1] === "+update") {
      if (++updates <= (opts.failUpdates ?? 0)) throw new Error("模拟写入失败");
      return { ok: true, data: { document: { revision_id: 2 } } };
    }
    if (args[0] === "wiki" && args[1] === "+move") return { ok: true, data: { node_token: flag("--node-token") } };
    if (args[0] === "wiki" && args[1] === "+node-copy") return { ok: true, data: { node: { node_token: "NewCopy", url: `${ORIGIN}/wiki/NewCopy` } } };
    throw new Error(`unexpected ${args.join(" ")}`);
  });
  return calls;
}

afterEach(() => {
  setLarkCliForTests(null);
  setLarkClient(null);
  resetLarkAuthForTests();
});

const TREE: Record<string, Node> = {
  Root: { title: "项目 A 手册", children: ["A", "B"] },
  A: { title: "上手", children: ["A1"] },
  B: { title: "表格", type: "sheet" },
  A1: { title: "环境搭建", children: ["A2"] },
  A2: { title: "常见问题" },
};

const titles = async (app: Awaited<ReturnType<typeof testApp>>) => (await all<{ title: string }>(app.db, "select title from sources where kind = 'doc' order by title")).map((r) => r.title);

describe("feishu knowledge bases", () => {
  it("captures wiki metadata at zero depth for wiki and docx links, with title and body matching", async () => {
    const app = await testApp();
    await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
    const calls = fakeWiki({ Root: { title: "项目 A" }, A: { title: "项目 A 手册", parent: "Root" }, B: { title: "项目 A 日程", parent: "Root" } });
    const conditions = { all: [
      { field: "kind", op: "equals", value: "doc" },
      { field: "title", op: "contains", value: "项目 A" },
      { field: "text", op: "contains", value: "的正文" },
      { field: "meta.wikiSpaceName", op: "equals", value: "项目 A 知识库" },
      { field: "meta.wikiPath", op: "contains", value: "项目 A" },
    ] } as const;
    const rule = await saveArchiveRule(app, { name: "项目 A 文档", target: "project-a", enabled: true, conditions });
    for (const path of ["wiki/A", "docx/B"]) {
      const r = await importLarkDocument(app, "personal", `${ORIGIN}/${path}`, { depth: 0, archive: true });
      const s = await getSource(app, r.id);
      expect(s.spaceId).toBe("project-a");
      expect(s.meta).toMatchObject({ wikiSpaceId: TEAM, wikiNodeToken: path.split("/")[1], wikiParentNodeToken: "Root", wikiPath: "项目 A", wikiParentTitle: "项目 A" });
      expect(matchesArchive(rule.conditions, { ...s, text: await sourceText(app, s.id) })).toBe(true);
      expect(matchesArchive(rule.conditions, { ...s, title: "项目 B", text: await sourceText(app, s.id) })).toBe(false);
      expect(matchesArchive(rule.conditions, { ...s, text: "不含关键字" })).toBe(false);
    }
    expect(calls.filter(c => c[1] === "+node-list")).toHaveLength(0);
  });

  it("refreshes unchanged documents' node metadata and routing, retaining verified metadata on failure", async () => {
    const app = await testApp();
    await createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
    const url = `${ORIGIN}/docx/A`;
    fakeWiki({ A: { title: "手册" } }, { nodeError: "131014 not mounted in wiki" });
    const first = await importLarkDocument(app, "personal", url, { depth: 0, archive: true });
    const hash = (await getSource(app, first.id)).hash;
    expect((await getSource(app, first.id)).meta.wikiNodeToken).toBeUndefined();
    await saveArchiveRule(app, { name: "项目 A 知识库", target: "project-a", enabled: true, conditions: { field: "meta.wikiPath", op: "contains", value: "项目 A" } });
    fakeWiki({ Root: { title: "项目 A" }, A: { title: "手册", parent: "Root" } });
    const second = await importLarkDocument(app, "personal", url, { depth: 0, archive: true });
    expect(second).toMatchObject({ id: first.id, status: "unchanged" });
    expect(await getSource(app, first.id)).toMatchObject({ spaceId: "project-a", hash, meta: { wikiSpaceId: TEAM, wikiParentNodeToken: "Root" } });
    fakeWiki({ A: { title: "手册" } }, { nodeError: "temporary node lookup failure" });
    await importLarkDocument(app, "personal", url, { depth: 0, archive: true });
    expect(await getSource(app, first.id)).toMatchObject({ hash, meta: { wikiSpaceId: TEAM, wikiParentNodeToken: "Root" } });
    expect((await getSource(app, first.id)).meta.wikiPath).toBeUndefined();
    fakeWiki({ A: { title: "手册" } }, { nodeError: "131014 not mounted in wiki" });
    await importLarkDocument(app, "personal", url, { depth: 0, archive: true });
    expect((await getSource(app, first.id)).meta.wikiNodeToken).toBeUndefined();
  });

  it("resolves ancestor names and refreshes only metadata after a parent rename, without touching evidence", async () => {
    const app = await testApp();
    const nodes = { Top: { title: "业务方向" }, Root: { title: "项目 A", parent: "Top" }, A: { title: "周会记录", parent: "Root" } };
    fakeWiki(nodes);
    const r = await importLarkDocument(app, "personal", `${ORIGIN}/wiki/A`, { depth: 0 });
    const before = await getSource(app, r.id);
    const chunks = await all(app.db, "select id,line_start,line_end,text from chunks where source_id=?", r.id);
    expect(before.meta).toMatchObject({ wikiPath: "业务方向 / 项目 A", wikiParentTitle: "项目 A", wikiSpaceName: "项目 A 知识库" });
    expect(matchesArchive({ field: "meta.wikiPath", op: "contains", value: "项目 A" }, { ...before, text: await sourceText(app, r.id) })).toBe(true);
    const calls = fakeWiki({ ...nodes, Root: { title: "项目 B", parent: "Top" } });
    await startRefresh(app, { space: "personal", metadataOnly: true });
    const state = await continueRefresh(app);
    expect(state).toMatchObject({ done: 1, failed: 0, changed: {} });
    expect(await getSource(app, r.id)).toMatchObject({ id: r.id, hash: before.hash, updatedAt: before.updatedAt, meta: { wikiPath: "业务方向 / 项目 B", wikiParentTitle: "项目 B" } });
    expect(await all(app.db, "select id,line_start,line_end,text from chunks where source_id=?", r.id)).toEqual(chunks);
    expect(calls.some(c => c[0] === "docs")).toBe(false);
  });

  it("does not match missing, cyclic or unreadable ancestor paths, including exclusions", async () => {
    const app = await testApp();
    fakeWiki({ A: { title: "手册", parent: "Root" }, Root: { title: "项目 A", parent: "A" } });
    const cycle = await wikiLocation(app, "A");
    expect(cycle.path).toBeUndefined();
    expect(cycle.errors).not.toHaveLength(0);
    clearWikiLocationCache(app);
    fakeWiki({ A: { title: "手册", parent: "Missing" } });
    const missing = await wikiLocation(app, "A");
    expect(missing.path).toBeUndefined();
    const input = { spaceId: "personal", kind: "doc" as const, uri: "example", title: "周会", text: "正文", meta: {} };
    expect(matchesArchive({ not: { field: "meta.wikiPath", op: "contains", value: "项目 A" } }, input)).toBe(false);
    expect(matchesArchive({ any: [{ field: "title", op: "equals", value: "周会" }, { field: "meta.wikiPath", op: "contains", value: "项目 A" }] }, input)).toBe(true);
  });

  it("reads a wiki page's child pages as links, levels counted from the page first given", async () => {
    const app = await testApp();
    fakeWiki(TREE);
    const r = await importLarkDocument(app, "personal", `${ORIGIN}/wiki/Root`);
    // Two levels below the root: 上手 and 环境搭建; 常见问题 is a third level; the sheet stays a link.
    expect(await titles(app)).toEqual(["上手", "环境搭建", "项目 A 手册"].sort());
    const root = (await one<{ text: string }>(app.db, "select text from sources where id = ?", r.id))!.text;
    expect(root).toContain("知识库子页面");
    expect(root).toMatch(/\[上手\]\(src:/);
    // One import reads at most docMaxPerImport docs in all.
    const small = await testApp();
    testLarkConfig(small).capture.docMaxPerImport = 1;
    fakeWiki(TREE);
    await importLarkDocument(small, "personal", `${ORIGIN}/wiki/Root`);
    expect(await titles(small)).toHaveLength(2);
  });

  it("crawls a knowledge base batch by batch and keeps its place", async () => {
    const app = await testApp();
    fakeWiki(TREE);
    const c = await startCrawl(app, { spaceId: "personal", url: `${ORIGIN}/wiki/Root`, depth: 5, batch: 2 }, { background: false });
    await crawlLoop(app, c.id);
    expect(await getCrawl(app, c.id)).toMatchObject({ status: "paused", read: 2 });
    await continueCrawl(app, c.id, { background: false });
    const done = await crawlLoop(app, c.id);
    expect(done).toMatchObject({ status: "done", read: 4, skipped: 1 });
    expect(await titles(app)).toEqual(["上手", "常见问题", "环境搭建", "项目 A 手册"].sort());
    // What was read went to understanding.
    expect((await all(app.db, "select id from runs where kind = 'ingest'")).length).toBeGreaterThan(0);
  });

  it("a missing scope pauses the crawl and sends the owner a login link", async () => {
    const app = await testApp();
    fakeWiki(TREE, { denyList: true });
    const c = await startCrawl(app, { spaceId: "personal", url: `${ORIGIN}/wiki/Root`, depth: 2 }, { background: false });
    const after = await crawlLoop(app, c.id);
    expect(after.status).toBe("paused");
    expect(after.errors.join()).toMatch(/缺少飞书权限 wiki:node:retrieve.*auth\?code=X/);
    const n = await one<{ body: string }>(app.db, "select body from notifications order by at desc limit 1");
    expect(n?.body).toContain("https://tenant.larkoffice.com/auth?code=X");
  });
});

describe("a crawl that cannot go on", () => {
  it("keeps individual unsupported legacy documents in the failure list and reaches their children", async () => {
    const app = await testApp();
    const older = Array.from({ length: 20 }, (_, i) => `Old${i}`);
    const nodes: Record<string, Node> = {
      Root: { title: "目录", children: [...older, "Supported"] },
      Supported: { title: "可读的旧版", type: "doc", parent: "Root" },
      Child: { title: "新版说明", parent: "Old19" },
    };
    for (const key of older) nodes[key] = { title: key, type: "doc", parent: "Root" };
    nodes.Old19.children = ["Child"];
    fakeWiki(nodes, { fetchError: (token) => {
      if (!older.includes(token)) return null;
      return older.indexOf(token) < 10 ? "3380002" : "Unsupported document type: doc";
    } });
    const c = await startCrawl(app, { spaceId: "personal", url: `${ORIGIN}/wiki/Root`, depth: 2 }, { background: false });
    const after = await crawlLoop(app, c.id);
    expect(after).toMatchObject({ status: "done", failed: older.length, read: 3, skipped: 0 });
    expect(await titles(app)).toEqual(["目录", "可读的旧版", "新版说明"].sort());
    const rows = await all(app.db, "select token, part, kind, tries from lark_kb_failures where crawl_id = ?", c.id);
    expect(rows).toHaveLength(older.length);
    for (const token of older) expect(rows).toContainEqual({ token, part: "page", kind: "unsupported", tries: 1 });
  });

  it("still halts on a lost login while reading a legacy document", async () => {
    const app = await testApp();
    fakeWiki({ Root: { title: "旧文档", type: "doc" } }, { fetchError: () => "token_missing: Unsupported document type" });
    const c = await startCrawl(app, { spaceId: "personal", url: `${ORIGIN}/wiki/Root` }, { background: false });
    const after = await crawlLoop(app, c.id);
    expect(after).toMatchObject({ status: "paused", failed: 0 });
    expect(after.queue).toHaveLength(1);
    expect(after.halted).toContain("token_missing");
  });

  it("a legacy format error does not erase the count of other failures", async () => {
    const app = await testApp();
    const keys = Array.from({ length: 11 }, (_, i) => `P${i}`);
    const nodes: Record<string, Node> = { Root: { title: "目录", children: keys } };
    for (const key of keys) nodes[key] = { title: key, parent: "Root", type: "doc" };
    fakeWiki(nodes, { fetchError: (token) => {
      if (token === "Root") return null;
      return token === "P9" ? "3380002" : "服务不支持此操作";
    } });
    const c = await startCrawl(app, { spaceId: "personal", url: `${ORIGIN}/wiki/Root`, depth: 1 }, { background: false });
    const paused = await crawlLoop(app, c.id);
    expect(paused).toMatchObject({ status: "paused", read: 1, failed: 10 });
    expect(paused.queue.map(row => row.url)).toEqual([`${ORIGIN}/wiki/P10`]);
  });

  it("a lost login pauses the crawl with the page still queued; continued, it reads on", async () => {
    const app = await testApp();
    let gone = false;
    fakeWiki(TREE, { fetchError: () => (gone ? "token_missing: no user token" : null) });
    const c = await startCrawl(app, { spaceId: "personal", url: `${ORIGIN}/wiki/Root`, depth: 5, batch: 1 }, { background: false });
    await crawlLoop(app, c.id);
    gone = true;
    await continueCrawl(app, c.id, { background: false });
    const paused = await crawlLoop(app, c.id);
    expect(paused).toMatchObject({ status: "paused", read: 1, failed: 0 });
    expect(paused.halted).toMatch(/token_missing/);
    const queued = paused.queue.length;
    expect(queued).toBeGreaterThan(0);
    gone = false;
    await continueCrawl(app, c.id, { batch: null, background: false });
    expect((await getCrawl(app, c.id)).halted).toBeUndefined();
    const done = await crawlLoop(app, c.id);
    expect(done).toMatchObject({ status: "done", read: 4, failed: 0 });
  });

  it.each([
    ["docx", "3380004 No permission to operate on this document"],
    ["doc", "3380004 No permission to operate on this document"],
    ["docx", "3380002 Unsupported document type"],
    ["doc", "request failed"],
  ])("pauses after consecutive %s errors: %s", async (type, failure) => {
    const app = await testApp();
    const many: Record<string, Node> = { Root: { title: "根", type, children: Array.from({ length: 15 }, (_, i) => `P${i}`) } };
    for (let i = 0; i < 15; i++) many[`P${i}`] = { title: `第 ${i} 篇`, type, parent: "Root" };
    fakeWiki(many, { fetchError: () => failure });
    const c = await startCrawl(app, { spaceId: "personal", url: `${ORIGIN}/wiki/Root`, depth: 1 }, { background: false });
    const after = await crawlLoop(app, c.id);
    expect(after.status).toBe("paused");
    expect(after.failed).toBe(9);
    expect(after.queue.length).toBe(16 - 9);
  });
});

describe("feishu docs written as the owner", () => {
  const agent = async (app: Awaited<ReturnType<typeof testApp>>) => (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent", larkChats: null })))!;
  async function task() {
    const app = await testApp();
    app.config.approvals.waitSeconds = 0;
    const thread = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    const r = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "补齐两篇文档", input: { conversationId: thread.id } });
    return { app, thread, runId: r.id, ctx: { ...await agent(app), runId: r.id } };
  }

  it("holds a complete copy for approval, then uses only the fixed official copy command", async () => {
    const { app, ctx } = await task();
    const calls = fakeWiki(TREE);
    const input = { doc: `${ORIGIN}/wiki/A`, target: `${ORIGIN}/wiki/Root`, title: "本周周报", summary: "完整保留上一期的表格和图片" };
    expect((await callTool(ctx, "lark_doc_copy", input)).text).toContain("需要本人批准");
    expect(calls.some(c => c[1] === "+node-copy")).toBe(false);
    const ask = (await listAsks(app))[0];
    expect(ask.question).toContain(input.summary);
    expect((await answerAsk(app, ask.id, { approved: true, by: "owner" })).result).toContain("NewCopy");
    expect(calls.filter(c => c[1] === "+node-copy")).toEqual([[
      "wiki", "+node-copy", "--space-id", TEAM, "--node-token", "A",
      "--target-parent-node-token", "Root", "--title", input.title, "--as", "user", "--yes", "--format", "json",
    ]]);
    expect((await callTool(ctx, "lark_doc_copy", { ...input, target: "my_library" })).text).toContain("已完整复制");
    const toRoot = calls.filter(c => c[1] === "+node-copy").at(-1)!;
    expect(toRoot).toEqual(expect.arrayContaining(["--target-space-id", PERSONAL]));
    expect(toRoot).not.toContain("--target-parent-node-token");
    const outside = { ...ctx, larkChats: undefined };
    expect((await callTool(outside, "lark_doc_copy", input)).isError).toBe(true);
    expect((await callTool(outside, "lark_doc_authorize", { under: input.target, operations: ["copy"], summary: "申请目录授权" })).isError).toBe(true);
  });

  it("reuses an explicit subtree grant across runs for current and future pages, with scoped operations", async () => {
    const { app, ctx } = await task();
    const nodes = { Root: { title: "周会" }, Quarter: { title: "本季度", parent: "Root" }, Report: { title: "周报", parent: "Quarter" } };
    const calls = fakeWiki(nodes);
    const request = { under: `${ORIGIN}/wiki/Root`, operations: ["create", "copy", "edit", "move"], summary: "定时复制周报，并在周会目录内整理" };
    await callTool(ctx, "lark_doc_authorize", request);
    const ask = (await listAsks(app))[0];
    expect(ask.question).toContain("包括以后新增的子页面");
    expect((await callTool(ctx, "lark_doc_authorize", request)).text).toContain(ask.id);
    expect(await listAsks(app)).toHaveLength(1);
    expect(calls.some(c => ["+create", "+update", "+node-copy", "+move"].includes(c[1]))).toBe(false);
    await answerAsk(app, ask.id, { approved: true, by: "owner" });
    const next = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "下一次定时任务", input: {} });
    const later = { ...ctx, runId: next.id };
    expect((await callTool(later, "lark_doc_copy", { doc: `${ORIGIN}/wiki/Report`, target: `${ORIGIN}/wiki/Quarter`, summary: "复制本周周报" })).text).toContain("已完整复制");
    expect((await callTool(later, "lark_doc_create", { title: "新季度", content: "目录", parent: request.under })).text).toContain("已在");
    expect((await callTool(later, "lark_doc_update", { doc: `${ORIGIN}/wiki/Report`, command: "append", content: "新内容" })).text).toContain("已编辑");
    expect((await callTool(later, "lark_doc_move", { doc: `${ORIGIN}/wiki/Report`, target: request.under })).text).toContain("已把");
    fakeWiki({ ...nodes, Future: { title: "下季度周报", parent: "Root" } });
    expect((await callTool(later, "lark_doc_update", { doc: `${ORIGIN}/wiki/Future`, command: "append", content: "新内容" })).text).toContain("已编辑");
    expect(await listAsks(app)).toHaveLength(1);
    expect((await callTool(later, "lark_doc_update", { doc: `${ORIGIN}/wiki/Report`, command: "overwrite", content: "重写" })).text).toContain("需要本人批准");
  });

  it("checks live ancestry and both ends of a move; same-name, cross-space and shortcut pages do not inherit grants", async () => {
    const { app, ctx } = await task();
    const nodes: Record<string, Node> = { Root: { title: "周会" }, Outside: { title: "周会" }, Report: { title: "周报", parent: "Root" }, Other: { title: "另一份", parent: "Outside" } };
    fakeWiki(nodes);
    await callTool(ctx, "lark_doc_authorize", { under: `${ORIGIN}/wiki/Root`, operations: ["edit", "move", "copy"], summary: "整理周会" });
    await answerAsk(app, (await listAsks(app))[0].id, { approved: true, by: "owner" });
    expect((await callTool(ctx, "lark_doc_move", { doc: `${ORIGIN}/wiki/Report`, target: `${ORIGIN}/wiki/Outside` })).text).toContain("需要本人批准");
    expect((await callTool(ctx, "lark_doc_move", { doc: `${ORIGIN}/wiki/Other`, target: `${ORIGIN}/wiki/Root` })).text).toContain("需要本人批准");
    expect((await callTool(ctx, "lark_doc_copy", { doc: `${ORIGIN}/wiki/Report`, target: `${ORIGIN}/wiki/Outside`, summary: "复制" })).text).toContain("需要本人批准");
    const edit = { doc: `${ORIGIN}/wiki/Report`, command: "append", content: "新内容" };
    expect((await callTool(ctx, "lark_doc_update", edit)).text).toContain("已编辑");
    fakeWiki({ ...nodes, Report: { ...nodes.Report, parent: "Outside" } });
    expect((await callTool(ctx, "lark_doc_update", edit)).text).toContain("需要本人批准");
    fakeWiki({ ...nodes, Cross: { title: "周报", space: "another-space", parent: "Root" }, Loop: { title: "环", parent: "Loop" }, Shortcut: { title: "快捷方式", parent: "Root", nodeType: "shortcut" } });
    for (const token of ["Cross", "Loop", "Shortcut"]) expect((await callTool(ctx, "lark_doc_update", { ...edit, doc: `${ORIGIN}/wiki/${token}` })).text).toContain("需要本人批准");
  });

  it("文档里的本地图片按这一轮看得到的位置找，复制到正文旁边，路径改成 lark-cli 认的相对路径", async () => {
    const { app, ctx } = await task();
    const seen: { content: string; files: string[] }[] = [];
    fakeWiki({ Root: { title: "周会" }, Report: { title: "周报", parent: "Root" } }, {
      onWrite: (args, cwd) => seen.push({ content: readFileSync(join(cwd, "content.md"), "utf8"),
        files: existsSync(join(cwd, "omem-files")) ? readdirSync(join(cwd, "omem-files")).map(f => readFileSync(join(cwd, "omem-files", f), "utf8")) : [] }),
    });
    await callTool(ctx, "lark_doc_authorize", { under: `${ORIGIN}/wiki/Root`, operations: ["edit"], summary: "更新周报" });
    await answerAsk(app, (await listAsks(app))[0].id, { approved: true, by: "owner" });
    // A sandboxed run: its /tmp is a folder of its own on the host, its workspace another.
    const privateTmp = mkdtempSync(join(tmpdir(), "omem-doc-tmp-")), work = mkdtempSync(join(tmpdir(), "omem-doc-work-"));
    writeFileSync(join(privateTmp, "趋势 图.png"), "tmp-image");
    mkdirSync(join(work, "out")); writeFileSync(join(work, "out", "flow.mmd"), "graph TD; A-->B");
    const boxed = { ...ctx, commandSandbox: { profile: {}, workspace: { ro: [], rw: [work], privateTmp } } } as never;
    const content = `<p>见图</p><img path="@/tmp/趋势 图.png" caption="趋势"/><whiteboard type="mermaid" path='@${join(work, "out", "flow.mmd")}'></whiteboard><img path="@/tmp/趋势 图.png"/><p>@@literal path="@@x"</p>`;
    expect((await callTool(boxed, "lark_doc_update", { doc: `${ORIGIN}/wiki/Report`, command: "block_insert_after", block_id: "-1", format: "xml", content })).text).toContain("已编辑");
    expect(seen.at(-1)!.content).toBe(`<p>见图</p><img path="@omem-files/1-file.png" caption="趋势"/><whiteboard type="mermaid" path='@omem-files/2-flow.mmd'></whiteboard><img path="@omem-files/1-file.png"/><p>@@literal path="@@x"</p>`);
    expect(seen.at(-1)!.files.sort()).toEqual(["graph TD; A-->B", "tmp-image"]);
    // Outside what the run sees, or missing: refused before anything is written.
    const writes = seen.length;
    for (const bad of ["@/etc/hostname", "@/tmp/没有.png"])
      expect((await callTool(boxed, "lark_doc_update", { doc: `${ORIGIN}/wiki/Report`, command: "append", content: `<img path="${bad}"/>` })).text).toContain(`文档里的本地文件 ${bad.slice(1)}`);
    expect(seen).toHaveLength(writes);
  });

  it("for a colleague's doc, sends them a link once and then adds the bot as an editor with their grant", async () => {
    await import("../../../../../src/adapters/channels/lark/auth/lark-user.ts");
    const { storeConnection } = await import("../../../../../src/kernel/identity/vault.ts");
    const { addMessage } = await import("../../../../../src/kernel/agent/session/threads.ts");
    const app = await testApp();
    app.config.approvals.waitSeconds = 0;
    testLarkConfig(app).appId = "cli_own_bot";
    app.config.webUrl = "http://omem.test";
    process.env.OMEM_LARK_APP_SECRET = "test-secret";
    const thread = await createThread(app, { spaceId: "personal", channel: "lark", userId: "owner" });
    const asked = await addMessage(app, thread.id, "user", "帮我把表格补完", null, { asker: "小李", askerId: "ou_li" });
    const r = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "补表格", input: { conversationId: thread.id, messageIds: [asked] } });
    const ctx = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: r.id, spaceId: "personal", spaces: null, tools: null, actor: "agent" })))!;
    const seen: { args: string[]; as?: string }[] = [];
    let botAdded = false;
    setLarkCliForTests(async (args, _cwd, as) => {
      seen.push({ args, as });
      if (args.includes("+member-add")) { botAdded = true; return { ok: true }; }
      if (as === "bot:cli_own_bot" && !botAdded) return { ok: false, error: { code: 3380004, message: "No permission to operate on this document" } };
      return { ok: true, data: { document: { revision_id: 3, content: "<p>表格</p>" } } };
    });
    try {
      const doc = `${ORIGIN}/docx/Li`;
      // No grant yet: a link for 小李, nothing changed.
      const first = await callTool(ctx, "lark_doc_update", { doc, command: "append", content: "补一行", identity: "bot" });
      expect(first.text).toContain("http://omem.test/api/auth/lark/grant/");
      expect(first.text).toContain("小李");
      // 小李 agreed (the grant page stored it): the bot is added to that doc with their grant, then edits.
      await storeConnection(app, { userId: "lark:ou_li", provider: "lark", accountId: "on_li", accountName: "小李", scopes: ["docs:permission.member:create", "offline_access"], accessToken: "at_li", refreshToken: "rt_li", expiresIn: 7200 });
      const done = await callTool(ctx, "lark_doc_update", { doc, command: "append", content: "补一行", identity: "bot" });
      expect(done.text).toContain("已用机器人的身份编辑");
      const add = seen.find((c) => c.args.includes("+member-add"))!;
      expect(add.as).toBe("lark:ou_li");
      expect(add.args).toEqual(expect.arrayContaining(["--member-type", "appid", "--member-id", "cli_own_bot", "--perm", "edit"]));
      expect(await listAsks(app)).toHaveLength(0);
    } finally {
      delete process.env.OMEM_LARK_APP_SECRET;
    }
  });

  it("edits a doc someone shared with the bot as the bot, when the owner has no access to it", async () => {
    const { app, ctx } = await task();
    testLarkConfig(app).appId = "cli_own_bot";
    process.env.OMEM_LARK_APP_SECRET = "test-secret";
    const seen: { args: string[]; as?: string }[] = [];
    let botShared = false;
    setLarkCliForTests(async (args, _cwd, as) => {
      seen.push({ args, as });
      if (as === "bot:cli_own_bot") {
        if (!botShared) return { ok: false, error: { code: 3380004, message: "No permission to operate on this document" } };
        return { ok: true, data: { document: { revision_id: 8, content: "<p>正文</p>" } } };
      }
      return { ok: false, error: { code: 3380004, message: "No permission to operate on this document: the current user lacks view or edit access" } };
    });
    try {
      const doc = `${ORIGIN}/docx/Theirs`;
      // As the owner: no access, and the agent is told to have the bot added instead.
      const owner = await callTool(ctx, "lark_doc_update", { doc, command: "append", content: "补一行" });
      expect(owner.text).toContain("identity=bot");
      // The bot not added yet: what to ask the person.
      const denied = await callTool(ctx, "lark_doc_fetch", { doc, identity: "bot" });
      expect(denied.text).toContain("可编辑");
      botShared = true;
      expect((await callTool(ctx, "lark_doc_fetch", { doc, identity: "bot" })).text).toContain("正文");
      const done = await callTool(ctx, "lark_doc_update", { doc, command: "append", content: "补一行", identity: "bot" });
      expect(done.text).toContain("已用机器人的身份编辑");
      const update = seen.find((c) => c.as === "bot:cli_own_bot" && c.args.includes("+update"))!;
      expect(update.args).toEqual(expect.arrayContaining(["--as", "bot"]));
      // Not the owner's identity: no approval asked.
      expect(await listAsks(app)).toHaveLength(0);
    } finally {
      delete process.env.OMEM_LARK_APP_SECRET;
    }
  });

  it("never writes omem's own src: citations into a Feishu doc", async () => {
    const { app, ctx } = await task();
    const calls = fakeWiki({ Root: { title: "周会" }, Report: { title: "周报", parent: "Root" } });
    await callTool(ctx, "lark_doc_authorize", { under: `${ORIGIN}/wiki/Root`, operations: ["edit"], summary: "补周报" });
    await answerAsk(app, (await listAsks(app))[0].id, { approved: true, by: "owner" });
    const doc = `${ORIGIN}/wiki/Report`;
    expect((await callTool(ctx, "lark_doc_update", { doc, command: "append", content: "放量见[周会记录](src:s_missing#L1-L2)。" })).text).toContain("已编辑");
    expect((await callTool(ctx, "lark_doc_update", { doc, command: "block_insert_after", block_id: "b1", content: '<p>口径<a href="src:s_missing#L3-L4">采集回执</a></p>' })).text).toContain("已编辑");
    // Another Feishu doc keeps its original link; a wiki page of omem's becomes its words.
    const now = new Date().toISOString();
    await run(app.db, "insert into sources(id,space_id,kind,uri,title,hash,text,meta,captured_at,updated_at) values('s_plan','personal','doc',?,'方案','h','正文','{}',?,?)", `${ORIGIN}/docx/Plan`, now, now);
    expect((await callTool(ctx, "lark_doc_update", { doc, command: "append", content: "详见[方案](src:s_plan#L3-L4)，背景见 [[engineering/flows|流程说明]]。" })).text).toContain("已编辑");
    const sent = JSON.stringify(calls.filter((c) => c.includes("+update")));
    for (const bad of ["src:", "/share/", "[[engineering"]) expect(sent, bad).not.toContain(bad);
    expect(sent).toContain("采集回执");
    expect(sent).toContain(`[方案](${ORIGIN}/docx/Plan`);
    expect(sent).toContain("背景见 流程说明");
  });

  it("keeps subtree permissions per operation and user, and a later refusal overrides an older grant", async () => {
    const { app, ctx } = await task();
    const calls = fakeWiki({ Root: { title: "周会" }, Report: { title: "周报", parent: "Root" } });
    const request = { under: `${ORIGIN}/wiki/Root`, operations: ["copy"], summary: "每周复制到周会目录" };
    await callTool(ctx, "lark_doc_authorize", request);
    await answerAsk(app, (await listAsks(app))[0].id, { approved: true, by: "owner" });
    const copy = { doc: `${ORIGIN}/wiki/Report`, target: request.under, summary: "复制" };
    expect((await callTool(ctx, "lark_doc_copy", copy)).text).toContain("已完整复制");
    expect((await callTool(ctx, "lark_doc_create", { title: "新页", content: "内容", parent: request.under })).text).toContain("需要本人批准");
    expect((await callTool({ ...ctx, userId: "someone-else" }, "lark_doc_copy", copy)).isError).toBe(true);
    await callTool(ctx, "lark_doc_authorize", request);
    await answerAsk(app, (await listAsks(app))[0].id, { approved: false, text: "暂时停用", by: "owner" });
    expect((await callTool(ctx, "lark_doc_copy", copy))).toMatchObject({ isError: true, text: expect.stringContaining("暂时停用") });
    expect(calls.filter(c => c[1] === "+node-copy")).toHaveLength(1);
  });

  it("approves listed documents once, including a failed edit's retry; other docs, overwrite and move still ask", async () => {
    const { app, ctx } = await task();
    const calls = fakeWiki(TREE, { failUpdates: 1 });
    const edit = { doc: `${ORIGIN}/wiki/A`, command: "str_replace", pattern: "原文", content: "<table><tr><td>新内容</td></tr></table>", format: "xml", summary: "补齐两篇文档的字段对照表，保留已有说明和图片。", approval_docs: [`${ORIGIN}/wiki/A`, `${ORIGIN}/wiki/A1`] };
    await callTool(ctx, "lark_doc_update", edit);
    const ask = (await listAsks(app))[0];
    expect(ask.question).toContain(edit.summary);
    expect(ask.question).toContain("《上手》");
    expect(ask.question).toContain("《环境搭建》");
    expect(JSON.stringify(await askCard(app, ask))).not.toContain("<table>");
    expect((await answerAsk(app, ask.id, { approved: true, by: "owner" })).result).toContain("失败");
    // A failed attempt does not spend the task's approval.
    expect((await callTool(ctx, "lark_doc_update", { ...edit, command: "append" })).text).toContain("已编辑");
    expect((await callTool(ctx, "lark_doc_update", { doc: `${ORIGIN}/wiki/A1`, command: "append", content: "第二篇" })).text).toContain("已编辑");
    expect(await listAsks(app)).toHaveLength(1);
    expect(calls.filter((c) => c[1] === "+update")).toHaveLength(3);
    expect((await callTool(ctx, "lark_doc_update", { doc: `${ORIGIN}/wiki/A2`, command: "append", content: "第三篇" })).text).toContain("需要本人批准");
    expect((await callTool(ctx, "lark_doc_update", { doc: edit.doc, command: "overwrite", content: "重写" })).text).toContain("需要本人批准");
    expect((await callTool(ctx, "lark_doc_move", { doc: edit.doc, target: `${ORIGIN}/wiki/A1` })).text).toContain("需要本人批准");
    expect(calls.filter((c) => c[1] === "+update")).toHaveLength(3);
  });

  it("reads a part of a doc with block ids and edits single blocks under the same partial-edit approval", async () => {
    const { app, ctx } = await task();
    const calls = fakeWiki(TREE);
    const read = await callTool(ctx, "lark_doc_fetch", { doc: `${ORIGIN}/wiki/A`, scope: "range", start_block_id: "tbl1", end_block_id: "tbl1" });
    expect(read.text).toContain("版本 1");
    const fetch = calls.find((c) => c[1] === "+fetch")!;
    expect(fetch).toEqual(expect.arrayContaining(["--detail", "with-ids", "--doc-format", "xml", "--scope", "range", "--start-block-id", "tbl1", "--end-block-id", "tbl1"]));
    expect((await callTool(ctx, "lark_doc_update", { doc: `${ORIGIN}/wiki/A`, command: "block_replace" })).text).toContain("需要 block_id");
    expect((await callTool(ctx, "lark_doc_update", { doc: `${ORIGIN}/wiki/A`, command: "block_insert_after", block_id: "h2" })).text).toContain("需要 content");
    const table = { doc: `${ORIGIN}/wiki/A`, command: "block_replace", block_id: "tbl1", content: "<table><tbody><tr><td><p>42</p></td></tr></tbody></table>", summary: "更新字段对照表里的数字。" };
    await callTool(ctx, "lark_doc_update", table);
    const ask = (await listAsks(app))[0];
    expect(ask.question).toContain("替换段落或表格");
    await answerAsk(app, ask.id, { approved: true, by: "owner" });
    const update = calls.filter((c) => c[1] === "+update")[0];
    expect(update).toEqual(expect.arrayContaining(["--command", "block_replace", "--block-id", "tbl1", "--doc-format", "xml"]));
    // An approval for partial edits also covers other block commands and text edits, but not overwrite.
    const del = await callTool(ctx, "lark_doc_update", { doc: `${ORIGIN}/wiki/A`, command: "block_delete", start_block_id: "p3", end_block_id: "p5" });
    expect(del.text).toContain("已编辑（block_delete）");
    const delArgs = calls.filter((c) => c[1] === "+update")[1];
    expect(delArgs).toEqual(expect.arrayContaining(["--start-block-id", "p3", "--end-block-id", "p5"]));
    expect(delArgs).not.toContain("--content");
    expect((await callTool(ctx, "lark_doc_update", { doc: `${ORIGIN}/wiki/A`, command: "str_replace", pattern: "旧", content: "新" })).text).toContain("已编辑");
    expect(calls.filter((c) => c[1] === "+update").at(-1)).toEqual(expect.arrayContaining(["--doc-format", "markdown"]));
    expect((await callTool(ctx, "lark_doc_update", { doc: `${ORIGIN}/wiki/A`, command: "overwrite", content: "重写" })).text).toContain("需要本人批准");
    expect(await listAsks(app)).toHaveLength(2);
  });

  it("shares a pending task approval without scheduling extra edits, and respects refusal", async () => {
    const { app, ctx } = await task();
    const calls = fakeWiki(TREE);
    const edit = { doc: `${ORIGIN}/wiki/A`, command: "append", content: "<h2>字段对照</h2><p>补齐事件 &amp; 属性</p>", format: "xml" };
    await callTool(ctx, "lark_doc_update", edit);
    const ask = (await listAsks(app))[0];
    expect(ask.question).toContain("字段对照 补齐事件 & 属性");
    expect(ask.question).not.toMatch(/<\/?(?:h2|p)>/);
    expect((await callTool(ctx, "lark_doc_update", edit)).text).toContain("当前这处编辑尚未执行");
    expect(await listAsks(app)).toHaveLength(1);
    await answerAsk(app, ask.id, { approved: false, text: "保留现状", by: "owner" });
    expect((await callTool(ctx, "lark_doc_update", edit))).toMatchObject({ isError: true, text: expect.stringContaining("保留现状") });
    expect(calls.filter((c) => c[1] === "+update")).toHaveLength(0);
    expect(await listAsks(app)).toHaveLength(1);
  });

  it("keeps a document's approval across turns and conversations, including legacy approvals", async () => {
    const { app, ctx, thread, runId } = await task();
    fakeWiki(TREE);
    const edit = { doc: `${ORIGIN}/wiki/A`, command: "append", content: "追加" };
    await callTool(ctx, "lark_doc_update", edit);
    const ask = (await listAsks(app))[0];
    await run(app.db, "update runs set status = 'done' where id = ?", runId);
    await answerAsk(app, ask.id, { approved: true, by: "owner" });
    const next = (await one<{ id: string }>(app.db, "select id from runs where status = 'queued' and json_extract(input, '$.fromAsk') = 1"))!;
    expect((await callTool({ ...ctx, runId: next.id }, "lark_doc_update", edit)).text).toContain("已编辑");
    expect(await listAsks(app)).toHaveLength(1);
    // An ordinary request and another conversation may edit the same approved document.
    await receive(app, { conversationId: thread.id, userId: "owner", text: "另外，改成新的方案" });
    expect((await callTool({ ...ctx, runId: next.id }, "lark_doc_update", edit)).text).toContain("已编辑");
    const other = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
    const otherRun = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "接着编辑", input: { conversationId: other.id } });
    expect((await callTool({ ...ctx, runId: otherRun.id }, "lark_doc_update", edit)).text).toContain("已编辑");
    // Old records did not carry a host-resolved docEditScope. Resolve their wiki alias on read.
    await run(app.db, "update asks set context = json_remove(context, '$.docEditScope') where id = ?", ask.id);
    expect((await callTool({ ...ctx, runId: otherRun.id }, "lark_doc_update", edit)).text).toContain("已编辑");
    expect(await listAsks(app)).toHaveLength(1);
    expect((await callTool({ ...ctx, userId: "other-user" }, "lark_doc_update", edit)).isError).toBe(true);
  });

  it("creates in the personal library directly; a shared knowledge base waits for the owner's OK with the place spelled out", async () => {
    const app = await testApp();
    app.config.approvals = { tools: [], waitSeconds: 0 };
    const calls = fakeWiki({ ...TREE, Mine: { title: "我的笔记", space: PERSONAL } });
    const ctx = await agent(app);
    const own = await callTool(ctx, "lark_doc_create", { title: "周会纪要", content: "# 周会\n- 定了方案" });
    expect(own.text).toMatch(/个人文档库.*docx_new/);
    expect(calls.find((c) => c[1] === "+create")).toContain("my_library");
    const under = await callTool(ctx, "lark_doc_create", { title: "子页", content: "x", parent: `${ORIGIN}/wiki/Mine` });
    expect(under.text).toMatch(/个人文档库 的《我的笔记》下/);

    const shared = await callTool(ctx, "lark_doc_create", { title: "排查记录", content: "x", parent: `${ORIGIN}/wiki/A` });
    expect(shared.text).toMatch(/需要本人批准/);
    const ask = (await listAsks(app, { status: "pending" }))[0];
    expect(ask.question).toMatch(/知识库「项目 A 知识库」 的《上手》下 新建文档《排查记录》/);
    expect(calls.filter((c) => c[1] === "+create")).toHaveLength(2);
    const done = await answerAsk(app, ask.id, { approved: true, by: "owner" });
    expect(done.result).toMatch(/已在.*新建《排查记录》/);
    expect(calls.filter((c) => c[1] === "+create")).toHaveLength(3);

    // Editing or moving something in the shared knowledge base waits too.
    expect((await callTool(ctx, "lark_doc_update", { doc: `${ORIGIN}/wiki/A`, command: "overwrite", content: "新内容" })).text).toMatch(/需要本人批准/);
    expect((await callTool(ctx, "lark_doc_move", { doc: `${ORIGIN}/wiki/Mine`, target: `${ORIGIN}/wiki/A` })).text).toMatch(/需要本人批准/);
    expect((await callTool(ctx, "lark_doc_update", { doc: `${ORIGIN}/wiki/Mine`, command: "append", content: "追加" })).text).toMatch(/已编辑/);
    // An outside agent (omem mcp) cannot write as the owner.
    expect((await callTool((await toolContextForToken(app, issueToolToken({ userId: "owner", runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent" })))!, "lark_doc_create", { title: "x", content: "x" })).text).toMatch(/只在 omem 自己的运行里/);
  });
});

describe("urgent and members-only messages", () => {
  function fakeBot() {
    const sent: { kind: string; args: any }[] = [];
    setLarkClient({
      contact: { user: { batchGetId: async () => ({ code: 0, data: { user_list: [] } }) } },
      im: {
        chatMembers: { get: async () => ({ code: 0, data: { items: [], has_more: false } }) },
        message: {
          create: async (args: any) => (sent.push({ kind: "create", args }), { code: 0, data: { message_id: "om_sent" } }),
          urgentApp: async (args: any) => (sent.push({ kind: "urgent", args }), { code: 0, data: {} }),
        },
      },
      request: async (args: any) => (sent.push({ kind: "ephemeral", args }), { code: 0, data: { message_id: `om_eph_${sent.length}` } }),
    } as never);
    return sent;
  }
  const ctxWith = async (app: Awaited<ReturnType<typeof testApp>>, powers?: { urgent: boolean; private: boolean }) =>
    (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: null, spaceId: "personal", spaces: null, tools: null, actor: "agent", larkChats: ["oc_team"], larkPowers: powers })))!;

  it("are refused unless the rule (or the owner) allows them; allowed, they reach only the named people", async () => {
    const app = await testApp();
    await rememberPerson(app, { botOpenId: "ou_wang", name: "小王" });
    await rememberPerson(app, { botOpenId: "ou_li", name: "小李" });
    const sent = fakeBot();
    const plain = await ctxWith(app);
    expect((await callTool(plain, "lark_send", { chat_id: "oc_team", text: "线上报错", urgent: ["小王"] })).text).toMatch(/不能加急/);
    expect((await callTool(plain, "lark_send", { chat_id: "oc_team", text: "线上报错", only_to: ["小王"] })).text).toMatch(/不能发只给部分人看/);
    expect(sent).toHaveLength(0);

    const allowed = await ctxWith(app, { urgent: true, private: true });
    const u = await callTool(allowed, "lark_send", { chat_id: "oc_team", text: "线上报错，麻烦看下", urgent: ["小王"] });
    expect(u.text).toMatch(/加急 小王/);
    expect(sent.map((s) => s.kind)).toEqual(["create", "urgent"]);
    expect(sent[1].args).toMatchObject({ path: { message_id: "om_sent" }, params: { user_id_type: "open_id" }, data: { user_id_list: ["ou_wang"] } });

    const p = await callTool(allowed, "lark_send", { chat_id: "oc_team", markdown: "你的工单已超时", only_to: ["小王", "小李"] });
    expect(p.text).toMatch(/只给 小王、小李 看/);
    const eph = sent.filter((s) => s.kind === "ephemeral");
    expect(eph.map((s) => s.args.data.open_id)).toEqual(["ou_wang", "ou_li"]);
    expect(eph[0].args).toMatchObject({ method: "POST", url: "/open-apis/ephemeral/v1/send", data: { chat_id: "oc_team", msg_type: "interactive" } });
    // A card only one person sees @s that person, each their own.
    expect(JSON.stringify(eph[0].args.data.card)).toContain("<at id=ou_wang></at>");
    expect(JSON.stringify(eph[1].args.data.card)).toContain("<at id=ou_li></at>");
    expect(JSON.stringify(eph[1].args.data.card)).not.toContain("<at id=ou_wang></at>");
    expect((await callTool(allowed, "lark_send", { chat_id: "oc_team", text: "x", urgent: ["all"] })).text).toMatch(/不能用 all/);
  });
});
