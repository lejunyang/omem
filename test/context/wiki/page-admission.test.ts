import { afterAll, expect, it } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createSpace } from "../../../src/core/spaces.ts";
import { headCommit } from "../../../src/core/git.ts";
import { addMember, createApiToken, createUser, personalSpaceId } from "../../../src/core/users.ts";
import { search } from "../../../src/context/search/search.ts";
import { embedPendingRows, resetEmbedder, setEmbedderForTests } from "../../../src/context/search/vectors/embeddings.ts";
import { callTool, revokeToolToken, toolContextForToken, type ToolContext } from "../../../src/agents/tools.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { prepareRun } from "../../../src/kernel/agent/run/runner.ts";
import { importText } from "../../../src/context/sources/import.ts";
import { pageContext, pageExists, readPage, writePage } from "../../../src/context/wiki/store.ts";
import { pageFile, shelvedFile } from "../../../src/context/wiki/pages/storage.ts";
import { insights } from "../../../src/loops/insights/insights.ts";
import { testApp } from "../../helpers.ts";

const app = await testApp();
const spaceId = "personal";
const source = await importText(app, spaceId, { title: "差旅制度", text: "报销单由财务审核。" });
const page = { page: "guide/expense", title: "报销审核", summary: "谁审核", body: `报销单由财务审核。[制度](src:${source.id}#L1)` };
const server = await startServer(app, { port: 0, quiet: true });
afterAll(async () => { await server.close(); app.db.close(); });
const ctx: ToolContext = { app, actor: "agent", role: "ingest", userId: "owner", runId: null, spaceId, spaces: [spaceId], tools: null, agentProfile: "fake", model: "writer-a" };

it("近况整理角色可以首次创建工作近况，保留带日期的流水记录", async () => {
  const body = "2026-12-01 小王反馈项目 A 已上线。";
  const saved = await callTool({ ...ctx, role: "work-state" }, "write_page", {
    page: "state/work", kind: "topic", title: "工作近况", summary: "项目进展", body,
  });
  expect(saved.isError, saved.text).toBe(false);
  expect((await readPage(app, spaceId, "state/work")).body.trim()).toBe(body);
});

it("规划角色可以直接新建只有导航链接的目录页", async () => {
  const body = "- [[guide/expense|报销审核]]";
  const saved = await callTool({ ...ctx, role: "wiki-planner" }, "write_page", {
    page: "guide/index", kind: "index", title: "指南", summary: "指南目录", body,
  });
  expect(saved.isError, saved.text).toBe(false);
  expect((await readPage(app, spaceId, "guide/index")).body.trim()).toBe("- [报销审核](./expense.md)");
});

it("人物卡和案例页按路径或类型直接建页，引用仍须有效", async () => {
  for (const [page, kind] of [["people/wang", "page"], ["team/lin", "person"], ["cases/errors", "page"], ["refund", "case"]]) {
    const args = { page, kind, title: page, summary: "示例", body: "记录" };
    const saved = await callTool(ctx, "write_page", args);
    expect(saved.isError, saved.text).toBe(false);
    const bad = await callTool(ctx, "write_page", { ...args, body: `[制度](src:${source.id}#L99)` });
    expect(bad.text).toContain("超出材料范围");
  }
});

it("非写作角色新建有出处的普通知识页仍须提名", async () => {
  const denied = await callTool(ctx, "write_page", { ...page, page: "guide/new" });
  expect(denied).toMatchObject({ isError: true, text: expect.stringContaining("nominate_distill") });
  expect(pageExists(app, spaceId, "guide/new")).toBe(false);
});

it("写作角色新建知识页后，收录角色可以更新", async () => {
  const saved = await callTool({ ...ctx, role: "wiki-writer" }, "write_page", page);
  expect(saved.isError, saved.text).toBe(false);
  expect((await callTool(ctx, "write_page", { ...page, base: (await readPage(app, spaceId, page.page)).revision, body: "差旅报销交财务审核。" })).isError).toBe(false);
  expect((await readPage(app, spaceId, page.page)).body.trim()).toBe("差旅报销交财务审核。");
});

it("主助手自己没有 write_page：提名新页的回执里有提名编号、状态和查看位置", async () => {
  const ask = await createRun(app, { userId: "owner", kind: "ask", title: "写一页报销流程", spaceId });
  await run(app.db, "update runs set status = 'done' where id = ?", ask.id);
  const prep = await prepareRun(app, { actor: { role: "assistant" }, userId: "owner", spaceId, runId: ask.id, scene: { kind: "ask", chat: true } });
  try {
    expect(prep.tools.has("write_page")).toBe(false);
    expect(prep.tools.has("nominate_distill")).toBe(true);
    const result = await callTool((await toolContextForToken(app, prep.token))!, "nominate_distill", {
      kind: "knowledge", conclusion: "差旅报销流程", detail: "差旅结束后提交报销单，财务负责审核申请人的报销单。", refs: [`src:${source.id}#L1`],
    });
    expect(result.isError, result.text).toBe(false);
    const row = (await one<{ id: string; status: string }>(app.db, "select id,status from distill_nominations where run_id = ?", ask.id))!;
    expect(row.status).toBe("pending");
    expect(result.text).toContain(`已提名 ${row.id}（待写）`);
    expect(result.text).toContain("数据 → 知识 → 留下了什么");
  } finally { await revokeToolToken(prep.token); }
});

it("网页手工新建和编辑不受 Agent 规则限制", async () => {
  let base: string | undefined;
  for (const body of ["初稿", "修订"]) {
    const res = await server.inject({ method: "PUT", url: "/api/wiki/personal/page/manual", payload: { base, title: "手写页", body } });
    base = res.json().revision;
    expect(res.statusCode, res.body).toBe(200);
    expect((await readPage(app, spaceId, "manual")).body.trim()).toBe(body);
  }
});

it("同一次提交有多个错误也只计一次，按角色和模型分列，记忆统计单独计算", async () => {
  for (const [role, model] of [["wiki-writer", "model-a"], ["wiki-writer", "model-b"], ["wiki-linter", "model-a"]]) {
    const result = await callTool({ ...ctx, role, model }, "write_page", { ...page, page: "empty", body: "# 标题" });
    expect(result.isError).toBe(true);
  }
  const rows = await all<{ codes: string }>(app.db, "select codes from memory_rejections where tool = 'write_page' and model = 'model-b'");
  expect(rows).toHaveLength(1);
  expect(JSON.parse(rows[0].codes)).toEqual(expect.arrayContaining(["empty", "no-source"]));
  const res = await server.inject("/api/memory-quality?days=7");
  expect(res.statusCode).toBe(200);
  const { stats, rejections } = res.json();
  expect(stats).toEqual([]);
  expect(rejections).toEqual([]);
  const day = (offset: number) => new Date(Date.now() + offset * 86400_000).toISOString().slice(0, 10);
  const shown = (await insights(app, "owner", { from: day(-1), to: day(1) }, { sections: ["distill"] })).sections[0];
  // Earlier cases in this file were turned back too: only these three rows are checked.
  const total = (await one<{ n: number }>(app.db, "select count(*) as n from memory_rejections where tool = 'write_page'"))!.n;
  expect(shown.metrics.find(m => m.key === "distill:refused")?.value).toBe(total);
  const chart = shown.charts.find(x => x.title.startsWith("被退回的页面写入"))!;
  const count = (role: string, model: string) => chart.series[0].values[chart.labels.findIndex(l => l.startsWith(role) && l.includes(model))];
  expect([count("wiki-writer", "model-a"), count("wiki-writer", "model-b"), count("wiki-linter", "model-a")]).toEqual([1, 1, 1]);
});

it("有人在对话里要这一页时直接新建（回答的那一轮和它交办出去的运行），后台运行里仍须提名", async () => {
  const answer = await createRun(app, { userId: "owner", kind: "ask", title: "建一页发票流程", spaceId, input: { answer: true } });
  const background = await createRun(app, { userId: "owner", kind: "ask", title: "后台跟进", spaceId });
  const args = { page: "guide/invoice", title: "发票开具", summary: "多久开出来", body: `发票在申请后三个工作日内开出，寄到登记的地址。[制度](src:${source.id}#L1)` };
  const denied = await callTool({ ...ctx, role: "assistant", runId: background.id }, "write_page", args);
  expect(denied).toMatchObject({ isError: true, text: expect.stringContaining("nominate_distill") });
  const saved = await callTool({ ...ctx, role: "assistant", runId: answer.id }, "write_page", args);
  expect(saved.isError, saved.text).toBe(false);
  expect(pageExists(app, spaceId, "guide/invoice")).toBe(true);
  // The answering run handed the writing on: the agent it started may create the page too.
  const handed = await createRun(app, { userId: "owner", kind: "agent", title: "写发票寄送", spaceId, parentId: answer.id });
  const child = await callTool({ ...ctx, role: "researcher", runId: handed.id }, "write_page",
    { page: "guide/invoice-post", title: "发票寄送", summary: "寄到哪", body: `纸质发票只寄到登记过的公司地址，电子发票发到申请人的邮箱。[制度](src:${source.id}#L1)` });
  expect(child.isError, child.text).toBe(false);
  // The shape checks still apply to a page asked for in the conversation.
  const empty = await callTool({ ...ctx, role: "assistant", runId: answer.id }, "write_page", { ...args, page: "guide/blank", body: "无" });
  expect(empty.isError).toBe(true);
});

it("预览给出反链，收起后只按路径读，恢复时保留原文、页面 id 和引用", async () => {
  const slug = "travel/train", title = "车票改签手续", why = "项目 A 结束，留档 #1";
  const saved = await writePage(app, spaceId, slug, { meta: { title, summary: "改签规定", aliases: ["old-train"] },
    body: `改签要事先联系车站。[依据](src:${source.id}#L1)\n[[${slug}]]` });
  const file = pageFile(app, spaceId, slug), stored = shelvedFile(app, spaceId, slug);
  const raw = readFileSync(file, "utf8").replace("title:", "# 原样保留\ncustom: '001'\ntitle:").replace(/\r?\n/g, "\r\n") + "  \r\n";
  writeFileSync(file, raw);
  await writePage(app, spaceId, "travel/info", { meta: { title: "乘车须知" }, body: `[[${slug}|改签]] [[${slug}]] [[missing]]` });
  const root = "/api/wiki/personal";
  const count = async () => (await server.inject("/api/spaces")).json().find((s: { id: string }) => s.id === spaceId).pages;
  const hits = async () => (await search(app, title, { userId: "owner", types: ["page"] })).map(p => p.id);
  const vector = () => one(app.db, "select 1 from search_rows where item = ? and embedding is not null", saved.id);
  const cites = () => one(app.db, "select 1 from page_cites where page_id = ?", saved.id);
  await server.inject(root);
  const before = await count();
  const provider = app.config.embeddings.provider;
  app.config.embeddings.provider = "local";
  setEmbedderForTests({ id: "test:shelve", async embed(texts) { return texts.map(() => new Float32Array([1, 0])); } });
  try { while (await embedPendingRows(app)) {} }
  finally { resetEmbedder(); app.config.embeddings.provider = provider; }
  expect(await vector()).toBeTruthy();
  const shelve = (dryRun: boolean) => server.inject({ method: "POST", url: root + "/shelve", payload: { slugs: [slug], why, dryRun } });
  const head = headCommit(app.libraryDir);
  const preview = await shelve(true);
  expect(headCommit(app.libraryDir)).toEqual(head);
  expect(preview.json()).toEqual({ results: [{ slug, ok: true, backlinks: { count: 1, titles: ["乘车须知"] } }] });
  expect(readFileSync(file, "utf8")).toBe(raw);
  expect(existsSync(stored)).toBe(false);
  expect(await hits()).toContain(saved.id);
  expect(await one(app.db, "select 1 from audit_events where action = 'wiki.shelve'")).toBeFalsy();
  expect((await shelve(false)).json()).toEqual(preview.json());
  expect(headCommit(app.libraryDir)).not.toEqual(head);
  expect(existsSync(file)).toBe(false);
  expect(readFileSync(stored, "utf8")).toContain("shelvedBy:");
  const tree = (await server.inject(root)).json();
  expect(JSON.stringify(tree.nav)).not.toContain(slug);
  expect(tree.aliases).not.toContain("old-train");
  expect(await count()).toBe(before - 1);
  expect(await vector()).toBeFalsy();
  expect(await cites()).toBeFalsy();
  expect(await hits()).not.toContain(saved.id);
  expect((await pageContext(app, spaceId, "travel/info")).missingLinks).toEqual(["personal/missing"]);
  const [entry] = (await server.inject(root + "/shelved")).json();
  expect(entry).toEqual({ slug, title, summary: "改签规定", at: expect.any(String), by: "owner", why });
  expect((await server.inject(`${root}/page/${slug}`)).json()).toMatchObject({ id: saved.id, body: expect.stringContaining("联系车站"), shelved: { at: entry.at, by: "owner", why } });
  const read = await callTool(ctx, "read_page", { page: slug });
  expect(read.text.startsWith(`这页在 ${entry.at.slice(0, 10)} 收起了，不再更新`)).toBe(true);
  expect(read.text).toContain("联系车站");
  const edit = await server.inject({ method: "PUT", url: `${root}/page/${slug}`, payload: { title, body: "新正文" } });
  expect(edit.statusCode).toBe(409);
  expect(edit.body).toContain("这页收起了，先恢复再改");
  expect((await server.inject({ method: "POST", url: root + "/unshelve", payload: { slugs: [slug] } })).json()).toEqual({ results: [{ slug, ok: true }] });
  expect(existsSync(stored)).toBe(false);
  expect(readFileSync(file, "utf8")).toBe(raw);
  expect((await readPage(app, spaceId, "old-train")).id).toBe(saved.id);
  expect(await count()).toBe(before);
  expect(await cites()).toBeTruthy();
  expect(await hits()).toContain(saved.id);
  expect(await all(app.db, "select action from audit_events where action in ('wiki.shelve','wiki.unshelve') order by id")).toEqual([{ action: "wiki.shelve" }, { action: "wiki.unshelve" }]);
});

it("只读成员只能打开收起的页，个人空间可以收起，恢复遇到同名新页时只跳过这一页", async () => {
  const user = "reader-a", own = personalSpaceId(user);
  await createUser(app, { id: user, name: "小林" });
  const headers = { authorization: `Bearer ${await createApiToken(app, user, "test")}` };
  await createSpace(app, { id: "travel", name: "项目 A" });
  await addMember(app, "travel", user, "reader");
  const payload = { slugs: ["a", "b"], why: "合并旧资料" };
  for (const [slug, kind] of [["cases/old", "case"], ["people/lin", "person"], ["rules/index", "index"], ["state/work", "topic"]])
    await writePage(app, "travel", slug, { meta: { title: slug, kind }, body: "旧正文" });
  const kinds = await server.inject({ method: "POST", url: "/api/wiki/travel/shelve", payload: { slugs: ["cases/old", "people/lin", "rules/index", "state/work"], why: "不用了" } });
  expect(kinds.json().results.map((r: { ok: boolean }) => r.ok)).toEqual([true, true, false, false]);
  for (const space of ["travel", own]) for (const slug of payload.slugs)
    await writePage(app, space, slug, { meta: { title: slug }, body: "旧正文" });
  const post = { method: "POST" as const, url: "/api/wiki/travel/shelve", payload };
  expect((await server.inject({ ...post, headers })).statusCode).toBe(403);
  expect((await server.inject(post)).statusCode).toBe(200);
  expect((await server.inject({ url: "/api/wiki/travel/page/a", headers })).json().body).toContain("旧正文");
  const root = `/api/wiki/${own}`;
  expect((await server.inject({ ...post, headers, url: root + "/shelve" })).statusCode).toBe(200);
  expect((await server.inject({ url: root + "/shelved", headers })).json()).toHaveLength(2);
  await expect(writePage(app, own, "a", { meta: { title: "新页" }, body: "新正文" })).rejects.toMatchObject({ status: 409 });
  // A file placed manually still must not be overwritten by restoration.
  writeFileSync(pageFile(app, own, "a"), "# 新页\n\n新正文");
  const result = await server.inject({ method: "POST", url: root + "/unshelve", headers, payload: { slugs: payload.slugs } });
  expect(result.json().results).toEqual([{ slug: "a", ok: false, error: "原路径已被新页占用" }, { slug: "b", ok: true }]);
  expect((await readPage(app, own, "a")).body).toContain("新正文");
  expect((await readPage(app, own, "b")).body).toContain("旧正文");
  expect((await server.inject({ url: root + "/shelved", headers })).json()).toMatchObject([{ slug: "a", by: user }]);
  const file = pageFile(app, own, "b");
  writeFileSync(file, readFileSync(file, "utf8").replace("title:", "visibility: private\ntitle:"));
  await server.inject({ ...post, headers, url: root + "/shelve", payload: { slugs: ["b"], why: "留档" } });
  expect((await server.inject({ url: root + "/page/b", headers })).json().shelved.by).toBe(user);
  expect((await server.inject(root + "/page/b")).statusCode).toBe(404);
  expect((await server.inject(root + "/shelved")).json()).toMatchObject([{ slug: "a" }]);
});

it("按标题和路径拦下自动提名，用户在对话里点名写的页照收并提示恢复", async () => {
  const slug = "rules/calendar", title = "出差日期安排";
  await writePage(app, spaceId, slug, { meta: { title }, body: "原文" });
  await server.inject({ method: "POST", url: "/api/wiki/personal/shelve", payload: { slugs: [slug], why: "暂时不用" } });
  const args = { kind: "knowledge", conclusion: title, detail: "出差之前先提交出差申请，写清地点和往返日期，说明出差缘由。" };
  const auto = await createRun(app, { userId: "owner", kind: "ask", spaceId, title });
  for (const target of [undefined, `page:personal/${slug}`]) {
    const result = await callTool({ ...ctx, runId: auto.id }, "nominate_distill", { ...args, target });
    expect(result.text).toContain("这页已经收起");
  }
  expect(await one(app.db, "select id from distill_nominations where run_id = ?", auto.id)).toBeFalsy();
  const ask = await createRun(app, { userId: "owner", kind: "ask", spaceId, title, input: { answer: true } });
  const result = await callTool({ ...ctx, role: "assistant", runId: ask.id }, "nominate_distill", args);
  expect(result.isError, result.text).toBe(false);
  expect(result.text).toContain("有一页收起了，恢复它可能更快");
  expect(await one(app.db, "select status from distill_nominations where run_id = ?", ask.id)).toEqual({ status: "pending" });
  const plan = await createRun(app, { userId: "owner", kind: "wiki-plan", spaceId, title, input: { auto: true } });
  const brief = { slug, title: "新标题", kind: "guide", question: title, outline: title, entry_points: [] };
  const submitted = await callTool({ ...ctx, role: "wiki-planner", runId: plan.id }, "submit_plan", { pages: [brief, { ...brief, slug: "other", title }] });
  expect(submitted.text).toContain("这页已经收起");
  expect(JSON.parse((await one<{ output: string }>(app.db, "select output from runs where id = ?", plan.id))!.output).plan).toEqual([]);
});

it("恢复不算重新核对：写完之后变过的材料，引用仍算已变化，没变的照旧", async () => {
  const slug = "rules/hotel", id = `${spaceId}/${slug}`;
  const text = (limit: string) => `住宿标准\n每晚不超过 ${limit} 元。`;
  const doc = await importText(app, spaceId, { title: "住宿标准", text: text("三百"), uri: "note:hotel" });
  await writePage(app, spaceId, slug, { meta: { title: "住宿报销" }, body: `[标准](src:${doc.id}#L2) [全文](src:${doc.id}) [审核](src:${source.id}#L1)` });
  await run(app.db, "update page_writes set at = '2026-12-01T00:00:00.000Z' where slug = ?", slug);
  await run(app.db, "update sources set updated_at = '2026-11-01T00:00:00.000Z' where id = ?", source.id);
  const post = (path: string, payload: object) => server.inject({ method: "POST", url: `/api/wiki/personal/${path}`, payload });
  await post("shelve", { slugs: [slug], why: "暂时不用" });
  await importText(app, spaceId, { title: "住宿标准", text: text("四百"), uri: "note:hotel" });
  expect((await post("unshelve", { slugs: [slug] })).json().results).toEqual([{ slug, ok: true }]);
  const stale = Object.fromEntries((await pageContext(app, spaceId, slug)).sources.map(s => [s.title, s.stale]));
  expect(stale).toEqual({ "住宿标准": true, "差旅制度": false });
  expect(await one(app.db, "select 1 from cite_anchors where holder = ? and state = 'changed'", `page:${id}`)).toBeTruthy();
});
