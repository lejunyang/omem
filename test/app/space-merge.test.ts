import { afterAll, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testApp, until } from "../helpers.ts";
import { registerSpaceRoutes } from "../../src/app/http/spaces.ts";
import { mergeSpace } from "../../src/app/space-merge/index.ts";
import { registerWikiRoutes } from "../../src/context/wiki/http/pages.ts";
import { readPage, writePage } from "../../src/context/wiki/store.ts";
import { importText } from "../../src/context/sources/import.ts";
import { upsertSource } from "../../src/context/sources/store.ts";
import { insertEntry } from "../../src/context/sources/shared/entries.ts";
import { markdownLinks } from "../../src/context/shared/addresses/markdown.ts";
import { sourceAt } from "../../src/context/shared/addresses/source.ts";
import * as duplicates from "../../src/context/sources/links/duplicates.ts";
import { search } from "../../src/context/search/search.ts";
import { closeReadProcess } from "../../src/context/search/read-process.ts";
import { getCrawl } from "../../src/adapters/channels/lark/docs/lark-wiki.ts";
import { all, one, run, tx } from "../../src/core/db.ts";
import { saveConfig, readConfigDocument } from "../../src/core/config.ts";
import { git } from "../../src/core/git.ts";
import { createSpace, deleteSpace, findSpace, spaceContentTables } from "../../src/core/spaces.ts";
import { changeShelf, listShelved } from "../../src/context/wiki/pages/shelved.ts";
import { createUser, addMember } from "../../src/core/users.ts";
import { HttpError } from "../../src/core/util.ts";
import { checkRoute } from "../../src/kernel/identity/routes.ts";

const app = await testApp();
const db = app.db;
const server = Fastify();
server.addHook("preHandler", async req => {
  const userId = String(req.headers.user);
  Object.assign(req, { userId });
  await checkRoute(app, req, userId);
});
server.setErrorHandler((error, _, reply) => reply.code(error instanceof HttpError ? error.status : 500).send(String(error)));
registerSpaceRoutes(server, app);
registerWikiRoutes(server, app);
afterAll(async () => { await server.close(); closeReadProcess(app); db.close(); });

const post = (from: string, body: object, user = "owner") =>
  server.inject({ method: "POST", url: `/api/spaces/${from}/merge`, headers: { user }, payload: body });
const get = (url: string, user: string) => server.inject({ method: "GET", url, headers: { user } });
const create = (id: string) => createSpace(app, { id, name: id, kind: "project" });
const head = () => git(app.libraryDir, ["rev-parse", "HEAD"]).stdout.trim();

it("previews all tables and moves documents, wiki, knowledge progress, settings and history together", async () => {
  await create("alpha");
  await create("beta");
  await createSpace(app, { id: "repo", kind: "repo", name: "代码", rootPath: app.home, parentId: "alpha" });
  for (const id of ["both", "left"]) {
    await createUser(app, { id, name: id });
    await addMember(app, "alpha", id, "manager");
  }
  await addMember(app, "beta", "both", "reader");
  const { id } = await importText(app, "alpha", { kind: "doc", uri: "first", text: "skyblueharbor" });
  const addCopy = (space: string) => importText(app, space, { kind: "doc", uri: "same", text: "同一份" });
  const a = await addCopy("alpha"), b = await addCopy("beta");
  const original = await importText(app, "beta", { kind: "doc", uri: "original", text: "原文" });
  const copy = await importText(app, "alpha", { kind: "doc", uri: "copy", text: "原文" });
  await run(db, "update sources set origin_key='doc-key' where id in (?,?)", original.id, copy.id);
  await importText(app, "alpha", { kind: "work", uri: "work:report", text: "工作记录" });
  const chunk = await one(db, "select id,text from chunks where source_id = ?", id);
  await run(db, "update source_routes set mode='rule' where source_id=?", id);
  await writePage(app, "alpha", "one", { meta: { title: "第一页", aliases: ["intro"] }, body: `[[two]] [出处](src:${id}#L1)` });
  await writePage(app, "alpha", "two", { meta: { title: "第二页" }, body: "[[one#段|第一]]" });
  await writePage(app, "personal", "external", { meta: { title: "索引" }, body: "[[alpha:one]] [第二页](wiki:alpha:two)" });
  await run(db, "insert into memories(id,space_id,kind,content,created_at,updated_at) values('m','alpha','fact','约定','1','1')");
  await run(db, "insert into distill_nominations(id,space_id,kind,conclusion,target,created_at,updated_at) values('n','alpha','page','知识','page:alpha/one','1','1')");
  await run(db, "insert into runs(id,kind,space_id,status,scope,created_at) values('r','ask','alpha','done',?,'1')", JSON.stringify(["alpha", "beta"]));
  await run(db, "update distill_nominations set ready_since='1' where id='n'");
  for (const state of ["waiting", "candidate", "queued", "checked"]) {
    await run(db, `insert into eval_leads(id,user_id,run_id,space_id,conversation_id,reason,question,gap,scope_key,state,created_at,updated_at)
      values(?,'left',?,'alpha','chat','followup','退款日期','核查日期依据','original-scope',?,'1','1')`, state, "turn-" + state, state);
  }
  await run(db, "insert into rules(id,name,description,trigger,conditions,actions,space_id,created_at,updated_at) values('rule','规则','','{}',?,?,'alpha','1','1')",
    JSON.stringify({ field: "doc.space", op: "equals", value: "alpha" }), JSON.stringify([{ type: "agent", space: "alpha" }]));
  await run(db, "insert into space_relations(space_a,space_b,origin,created_at,updated_at) values('alpha','personal','owner','1','1')");
  app.config.onebot.groupSpaces = { example: "alpha" };
  app.config.plugins.eventSpaces = { example: ["alpha", "beta"] };
  await saveConfig(app.config, app.home);
  await run(db, "insert into wiki_questions(id,space_id,page,question,source,status,created_at,updated_at) values('q','alpha','one','问题','agent','open','1','1')");
  await run(db, "insert into page_corrections(id,space_id,slug,wrong,\"right\",\"by\",at,updated_at) values('c','alpha','two','甲','乙','owner','1','1')");
  await run(db, "insert into wiki_spaces(id,target_space,crawl_id,checked_at) values('kb','alpha','task','1')");
  await run(db, "insert into wiki_node_homes(token,wiki_space_id,space_id,at) values('folder','kb','alpha','1')");
  await run(db, "insert into lark_kb_reads(at,kb_id,space_id,read) values('1','kb','alpha',10)");
  await run(db, "insert into lark_kb_pending(source_id,kb_id,space_id,read_at) values(?,'kb','alpha','1')", id);
  await run(db, "insert into lark_kb_failures(space_id,url,at,tries) values('alpha','url','1',3)");
  const crawl = { id: "task", spaceId: "alpha", status: "paused", ids: [id], queue: ["next"] };
  await run(db, "insert into kv(key,value) values('lark_wiki_crawl/task',?)", JSON.stringify(crawl));
  await run(db, "insert into chat_settings(channel,chat_id,settings) values('example','room',?)", JSON.stringify({ spaceId: "alpha" }));
  await run(db, "insert into archive_rules(id,body) values('rule',?)", JSON.stringify({ target: "alpha", name: "alpha" }));
  for (const s of ["alpha", "beta"]) await run(db, "insert into memory_folders(space_id,path,description,created_at,updated_at) values(?,'notes',?,'1','1')", s, s);
  const profile = join(app.libraryDir, "_agents", "example.md");
  mkdirSync(join(app.libraryDir, "_agents"), { recursive: true });
  writeFileSync(profile, "---\nspace: alpha\nspaces: [alpha, beta]\n---\nalpha");
  mkdirSync(join(app.libraryDir, "alpha", "sections"));
  writeFileSync(join(app.libraryDir, "alpha", "sections", "first.md"), "目录提纲");
  const before = head();
  const opts = { into: "beta", dir: "old" };
  expect((await post("alpha", opts, "both")).statusCode).toBe(403);
  const preview = await post("alpha", opts);
  expect(preview.statusCode, preview.body).toBe(200);
  const plan = preview.json();
  for (const t of await spaceContentTables(app, true)) expect(plan.counts, t).toHaveProperty(t);
  expect(plan).toMatchObject({ dryRun: true, blockers: [], counts: { sources: 4, pages: 2, lark_wiki_crawl: 1, eval_leads: 4 },
    members: [{ user_id: "left" }], kept: { memory_folders: 1, space_members: 1 } });
  expect(await one(db, "select count(*) n from eval_leads where space_id='alpha' and state=id")).toEqual({ n: 4 });
  expect(plan.duplicates).toContainEqual(expect.objectContaining({ id: a.id, mergeInto: b.id }));
  expect(plan.duplicates).toContainEqual(expect.objectContaining({ id: copy.id, mergeInto: original.id }));
  expect(plan.change).toContain("config.onebot.groupSpaces.example");
  expect(app.config.plugins.eventSpaces.example).toEqual(["alpha", "beta"]);
  expect(plan.review).toContain("archive_rules.body[rule].name");
  expect(head()).toBe(before);
  expect(await getCrawl(app, "task")).toEqual(crawl);
  expect(await one(db, "select 1 from source_moves where reason='空间合并'")).toBeUndefined();
  expect((await readPage(app, "alpha", "two")).body).toContain("[[one#");
  expect((await post("alpha", { ...opts, dryRun: false })).json()).toMatchObject({ running: true });
  const progress = "/api/spaces/alpha/merge?into=beta";
  const result = await until(async () => {
    const p = (await get(progress, "owner")).json();
    return !p.running && p;
  }, 15000);
  expect(result).toMatchObject({ phase: "done", counts: plan.counts, kept: plan.kept, guide: plan.guide, outline: [{ text: "目录提纲" }] });
  expect((await get(progress, "both")).statusCode).toBe(403);
  expect(await findSpace(app, "alpha")).toBeNull();
  expect((await findSpace(app, "repo"))?.parentId).toBe("beta");
  expect(git(app.libraryDir, ["rev-parse", "HEAD^"]).stdout.trim()).toBe(before);
  for (const t of await spaceContentTables(app, true)) expect(await one(db, `select 1 from ${t} where space_id='alpha'`), t).toBeUndefined();
  expect(await one(db, "select id,text from chunks where source_id=? and space_id='beta'", id)).toEqual(chunk);
  expect(await duplicates.aliasTarget(app, a.id)).toBe(b.id);
  expect(await one(db, "select mode from source_routes where source_id=?", id)).toEqual({ mode: "rule" });
  expect(await duplicates.aliasTarget(app, copy.id)).toBe(original.id);
  expect(await one(db, "select count(*) n from source_moves where reason='空间合并'")).toEqual({ n: 4 });
  expect(await one(db, "select space_id from sources where kind='work'")).toEqual({ space_id: "beta" });
  expect(await one(db, "select scope from runs where id='r'")).toEqual({ scope: '["beta"]' });
  expect(await one(db, "select space_a,space_b from space_relations")).toEqual({ space_a: "beta", space_b: "personal" });
  const rule = await one<{ actions: string; conditions: string }>(db, "select actions,conditions from rules where id='rule'");
  expect(JSON.parse(rule!.actions)).toEqual([{ type: "agent", space: "beta" }]);
  expect(JSON.parse(rule!.conditions)).toEqual({ field: "doc.space", op: "equals", value: "beta" });
  expect(app.config.plugins.eventSpaces.example).toEqual(["beta"]);
  expect(readConfigDocument(app.home)).toMatchObject({ onebot: { groupSpaces: { example: "beta" } } });
  expect(await all(db, "select user_id,role from space_members where space_id='beta'")).toEqual([{ user_id: "both", role: "reader" }]);
  expect(await one(db, "select description from memory_folders where space_id='beta'")).toEqual({ description: "beta" });
  expect((await readPage(app, "alpha", "intro")).body).toContain("[[old/two]]");
  expect((await readPage(app, "beta", "old/two")).body).toContain("[[old/one#段|第一]]");
  expect((await readPage(app, "personal", "external")).body).toContain("[[beta:old/one]] [第二页](wiki:beta:old/two)");
  expect((await get("/api/wiki/alpha/page/one", "both")).json()).toMatchObject({ id: "beta/old/one" });
  expect((await get("/api/wiki/alpha/page/one", "left")).statusCode).toBe(403);
  expect(await one(db, "select page from wiki_questions where id='q'")).toEqual({ page: "old/one" });
  expect(await one(db, "select slug from page_corrections where id='c'")).toEqual({ slug: "old/two" });
  expect(await one(db, "select target,ready_since from distill_nominations where id='n'")).toEqual({ target: "page:beta/old/one", ready_since: null });
  expect(await one(db, "select count(*) n from eval_leads where space_id='beta' and user_id='left' and scope_key='original-scope' and state='blocked'")).toEqual({ n: 3 });
  expect(await one(db, "select space_id,state,note,updated_at from eval_leads where id='checked'"))
    .toEqual({ space_id: "beta", state: "checked", note: "", updated_at: "1" });
  for (const t of ["memories", "runs", "wiki_node_homes", "lark_kb_pending"]) expect(await one(db, `select space_id from ${t} where space_id='beta'`)).toBeTruthy();
  expect(await one(db, "select target_space,crawl_id,checked_at from wiki_spaces")).toEqual({ target_space: "beta", crawl_id: "task", checked_at: "1" });
  expect(await getCrawl(app, "task")).toEqual({ ...crawl, spaceId: "beta" });
  expect(await all(db, "select read from lark_kb_reads where space_id='beta'")).toEqual([{ read: 10 }]);
  expect(await one(db, "select tries from lark_kb_failures where space_id='beta'")).toEqual({ tries: 3 });
  expect(readFileSync(profile, "utf8")).toContain("space: beta");
  expect(await one(db, "select settings from chat_settings where chat_id='room'")).toEqual({ settings: JSON.stringify({ spaceId: "beta" }) });
  expect(await one(db, "select action from audit_events where action='space.merge'")).toBeTruthy();
  expect(await search(app, "skyblueharbor", { userId: "owner", spaces: ["beta"] })).toContainEqual(expect.objectContaining({ sourceId: id }));
});

it("resumes after the last committed batch without repeating moves", async () => {
  await create("batch");
  await create("target");
  await tx(db, async () => {
    for (let i = 0; i < 100; i++) await run(db, "insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at) values(?,'batch','doc',?,'','','','1','1')", "doc" + i, "doc" + i);
  });
  for (const s of ["batch", "target"]) await importText(app, s, { kind: "doc", uri: "zzz", text: "末尾" });
  const fail = vi.spyOn(duplicates, "mergeSources").mockRejectedValueOnce(new Error("中断"));
  const go = () => mergeSpace(app, "batch", { into: "target", dryRun: false }, "owner", false);
  await expect(go()).rejects.toThrow("中断");
  fail.mockRestore();
  expect(await one(db, "select count(*) n from sources where space_id='batch'")).toEqual({ n: 1 });
  // Collected into both spaces while it was interrupted, and one gone: neither stops it nor is left behind.
  for (const s of ["batch", "target"]) await importText(app, s, { kind: "doc", uri: "late", text: "后来的" });
  await run(db, "delete from sources where space_id='batch' and uri='zzz'");
  expect(await go()).toMatchObject({ phase: "done", done: 101, total: 101 });
  expect(await one(db, "select count(*) n from source_moves where from_space='batch'")).toEqual({ n: 101 });
});

it("reports page conflicts before moving anything and rejects active runs and protected spaces", async () => {
  for (const s of ["west", "east"]) {
    await create(s);
    await writePage(app, s, "home", { meta: { title: s }, body: s });
  }
  expect((await post("west", { into: "east" })).json().collisions).toEqual(["home"]);
  expect((await post("west", { into: "east", dryRun: false })).statusCode).toBe(409);
  expect((await readPage(app, "west", "home")).body.trim()).toBe("west");
  const go = { into: "east", dir: "prefix", dryRun: false };
  for (const status of ["running", "queued"]) {
    await run(db, "insert into runs(id,space_id,kind,status,created_at) values(?,'west','ask',?,'1')", status, status);
    expect((await post("west", go)).statusCode).toBe(409);
    await run(db, "delete from runs where id=?", status);
  }
  expect((await post("personal", go)).statusCode).toBe(409);
});

it("takes along the pages put away, and never deletes a space that still has some", async () => {
  await create("north");
  await create("south");
  await writePage(app, "north", "now", { meta: { title: "在用的" }, body: "[[past]]" });
  await writePage(app, "north", "past", { meta: { title: "收起的" }, body: "[[now]]" });
  await writePage(app, "personal", "outside", { meta: { title: "别处" }, body: "[[north:past]]" });
  await changeShelf(app, "owner", "north", { slugs: ["past"], why: "暂时不用" });
  await create("only");
  await writePage(app, "only", "kept", { meta: { title: "只剩这页" }, body: "正文" });
  await changeShelf(app, "owner", "only", { slugs: ["kept"], why: "暂时不用" });
  await run(db, "delete from page_writes where space_id = 'only'");
  await expect(deleteSpace(app, "only")).rejects.toThrow("收起的 Wiki 页 1");
  expect(await mergeSpace(app, "north", { into: "south", dir: "old", dryRun: false }, "owner", false)).toMatchObject({ phase: "done" });
  expect(await listShelved(app, "owner", "south")).toEqual([expect.objectContaining({ slug: "old/past", title: "收起的", why: "暂时不用" })]);
  expect((await readPage(app, "south", "old/now")).body).toContain("[[old/past]]");
  expect((await readPage(app, "personal", "outside")).body).toContain("[[south:old/past]]");
  expect((await get("/api/wiki/north/page/past", "owner")).json()).toMatchObject({ body: expect.stringContaining("[[old/now]]"), shelved: { why: "暂时不用" } });
  expect((await changeShelf(app, "owner", "south", { slugs: ["old/past"] })).results).toEqual([{ slug: "old/past", ok: true }]);
});

it("合并后外部引用、收起页、共享入口和已改名的同名材料仍指向原件", async () => {
  for (const id of ["left-docs", "right-docs", "other-docs"]) await create(id);
  const doc = { spaceId: "left-docs", kind: "doc" as const, uri: "old.md", title: "说明", text: "第一段\n第二段" };
  const source = await upsertSource(app, doc);
  const other = await upsertSource(app, { ...doc, spaceId: "right-docs", uri: "new.md", text: "同名材料" });
  const original = await upsertSource(app, { ...doc, spaceId: "personal", uri: "shared.md", title: "共享资料" });
  const share = (spaceId: string) => insertEntry(app, { spaceId, sourceId: original.id, proposalId: null, createdBy: "owner" });
  const prior = await share("left-docs"), kept = await share("right-docs");
  const before = "omem://spaces/left-docs/sources/文档/说明.md#L2";
  const shared = "omem://spaces/left-docs/sources/共享/共享资料.md#L1";
  const evidence = `[依据](${before} "保留")`;
  const save = (space: string, slug: string, body: string) => writePage(app, space, slug, { meta: { title: slug }, body });
  await save("right-docs", "existing", "[同名](omem://spaces/right-docs/sources/文档/说明.md#L1)");
  await save("left-docs", "section/intro", `[收起页](../stored.md) ${evidence} [共享](${shared})`);
  await save("left-docs", "stored", "[正文](./section/intro.md) " + evidence);
  await save("other-docs", "external", evidence + " `" + evidence + "`");
  await save("other-docs", "encoded", evidence.replace("left-docs", "%6Ceft-docs"));
  await save("other-docs", "hidden", `[正文](omem://spaces/left-docs/wiki/section/intro.md#摘要) ${evidence}`);
  await save("other-docs", "legacy", `[旧入口](src:${prior.id}#L1)`);
  for (const [space, slug] of [["left-docs", "stored"], ["other-docs", "hidden"]])
    await changeShelf(app, "owner", space, { slugs: [slug], why: "备用" });
  await upsertSource(app, { ...doc, title: "新标题", text: "前言\n" + doc.text });
  const cite = (page: string) => one(db, "select source_id,line_start,hash from page_cites where page_id=? and entry_id is null", page);
  const priorCite = await cite("left-docs/section/intro");
  expect(priorCite).toMatchObject({ source_id: source.id, line_start: 2 });
  expect(await mergeSpace(app, "left-docs", { into: "right-docs", dir: "archive", dryRun: false }, "owner", false)).toMatchObject({
    phase: "done", counts: { source_addresses: 2 }, kept: { source_entries: 1 },
  });
  const path = "right-docs/archive/section/intro";
  const body = (await readPage(app, "right-docs", "archive/section/intro")).body;
  const href = markdownLinks(body).find(l => l.label === "依据")!;
  expect(href.href).toMatch(/^omem:\/\/spaces\/right-docs\/sources\/文档\/说明~[a-f0-9]{12}\.md#L2$/);
  expect(await sourceAt(app, href.target!)).toBe(source.id);
  expect(await sourceAt(app, markdownLinks(body).find(l => l.label === "共享")!.target!)).toBe(kept.id);
  expect(await cite(path)).toEqual(priorCite);
  expect(await one(db, "select space_id,title from source_versions where source_id=?", source.id))
    .toEqual({ space_id: "right-docs", title: "说明" });
  expect(await cite("right-docs/existing")).toMatchObject({ source_id: other.id });
  expect(await one(db, "select entry_id from page_cites where page_id=? and entry_id is not null", path)).toEqual({ entry_id: kept.id });
  expect(await one(db, "select space_id,state,cur_start from cite_anchors where holder=? and source_id=?", "page:" + path, source.id))
    .toEqual({ space_id: "right-docs", state: "moved", cur_start: 3 });
  expect((await readPage(app, "other-docs", "external")).body.trim()).toBe(evidence.replace(before, href.href) + " `" + evidence + "`");
  expect((await readPage(app, "other-docs", "encoded")).body.trim()).toBe(evidence.replace(before, href.href));
  expect((await readPage(app, "other-docs", "legacy")).body).toContain("src:" + kept.id);
  for (const [space, slug, link] of [["right-docs", "archive/stored", "./section/intro.md"], ["other-docs", "hidden", "omem://spaces/right-docs/wiki/archive/section/intro.md#摘要"]]) {
    expect((await changeShelf(app, "owner", space, { slugs: [slug] })).results).toEqual([{ slug, ok: true }]);
    const restored = await readPage(app, space, slug);
    expect(restored.body).toContain(link);
    expect(restored.body).toContain(href.href);
    expect(await cite(space + "/" + slug)).toMatchObject({ source_id: source.id });
  }
});
