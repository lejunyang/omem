import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../../../../src/main.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import * as queries from "../../../../src/core/db.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { sourceMap } from "../../../../src/context/wiki/reader.ts";
import { testApp } from "../../../helpers.ts";

let app: Awaited<ReturnType<typeof testApp>>;
beforeEach(async () => {
  app = await testApp();
  await createSpace(app, { id: "shop", name: "示例商城" });
  await createUser(app, { id: "writer", name: "小林" });
  await addMember(app, "shop", "writer", "editor");
});
afterEach(() => { vi.restoreAllMocks(); syncModules({}); app.db.close(); });

const origin = "https://tenant.larkoffice.com";
async function source(id: string, title: string, uri: string, kind = "doc", meta = {}, visibility = "space") {
  await run(app.db, `insert into sources(id,space_id,kind,uri,title,hash,text,captured_at,updated_at,meta,visibility)
    values(?,'shop',?,?,?,'hash','材料正文','2026-10-01','2026-10-01',?,?)`, id, kind, uri, title, JSON.stringify(meta), visibility);
}
const wiki = async (id: string, title: string, parent: string | null, visibility = "space") => {
  await run(app.db, "insert into wiki_nodes(token,wiki_space_id,parent_token,title) values(?, 'kb', ?, ?)", id, parent, title);
  await source(id, title, `${origin}/wiki/${id}`, "doc", { documentId: id }, visibility);
};
const map = (limit?: number) => sourceMap(app, "writer", "shop", limit);

it("同一知识库按可读分支计数，先看各支再展开深层目录", async () => {
  await run(app.db, "insert into wiki_spaces(id,name) values('kb','商城手册')");
  await run(app.db, `insert into wiki_nodes(token,wiki_space_id,parent_token,title) values
    ('unknown1','kb',null,'未采集一'), ('unknown2','kb','unknown1','未采集二')`);
  await wiki("root", "业务", "unknown2");
  await wiki("entry", "入驻", "root");
  await wiki("return", "退货", "root");
  for (let i = 0; i < 12; i++) {
    await wiki(`market${i}`, `市场${i}`, "entry");
    await wiki(`guide${i}`, `核验规则${i}`, `market${i}`);
  }
  await wiki("delivery", "寄回", "return");
  await wiki("label", "面单申请", "delivery");
  const text = await map(5);
  expect(text).toContain("商城手册/…/业务/（29 份）");
  expect(text.match(/商城手册/g)).toHaveLength(1);
  expect(text).not.toContain("未采集");
  expect(text).toContain("./入驻/（25 份）");
  expect(text).toContain("./退货/寄回/（2 份）面单申请");
  expect(text.split("\n")).toHaveLength(6);
  expect(text).toContain("只列部分目录");
  expect(text).toContain("under");
  expect(text).not.toMatch(/larkoffice|market|guide|材料正文/);
});

it("未采集、无权、过期和忽略的上级不在标题、借用的目录名和计数里出现，权限变化立即生效", async () => {
  await run(app.db, "insert into wiki_nodes(token,wiki_space_id,title) values('hiddenTop','kb','隐藏的库名')");
  await wiki("hiddenParent", "隐藏的上级", "hiddenTop", "restricted");
  await wiki("visible", "退款说明", "hiddenParent");
  await wiki("hiddenOld", "隐藏的旧授权", null, "lark-access");
  await wiki("hiddenUnknown", "隐藏的未核权限", null, "lark-access");
  await wiki("hiddenPrivate", "隐藏的私有材料", null, "private");
  await wiki("hiddenIgnore", "隐藏的忽略材料", null);
  await run(app.db, "update sources set node_level='ignore',node_level_by='owner' where id='hiddenIgnore'");
  await run(app.db, "insert into source_access(source_id,user_id,allowed,checked_at) values('hiddenOld','writer',1,'2001-01-01')");
  await source("linked", "登记入口", `${origin}/docx/linked`, "doc", { parentUrl: `${origin}/wiki/hiddenParent` });
  await source("hiddenChat", "隐藏的会话名", "lark:oc_demo", "chat", { chatId: "oc_demo" }, "restricted");
  await source("archive", "oc_demo", "lark:oc_demo@2026-08", "chat", { chatId: "oc_demo", month: "2026-08" });
  const text = await map();
  expect(text).toContain("3 份材料");
  expect(text).toContain("退款说明");
  expect(text).toContain("登记入口");
  expect(text).toContain("2026-08");
  expect(text).not.toMatch(/隐藏|hidden|oc_demo|wn:|wiki:|from:/);
  await run(app.db, "update source_access set checked_at=? where source_id='hiddenOld'", new Date().toISOString());
  expect(await map()).toContain("隐藏的旧授权");
  syncModules({ context: { disabled: ["chats"] } });
  expect(await map()).not.toContain("2026-08");
  await expect(sourceMap(app, "writer", "personal")).rejects.toThrow(/权限/);
});

it("大目录平铺材料的样例分散在首尾，目录都列完才补更多标题", async () => {
  for (let i = 0; i < 60; i++) await source(`plain${i}`, `示例${i.toString().padStart(2, "0")}`, `${origin}/docx/plain${i}`);
  const many = vi.spyOn(queries, "all"), single = vi.spyOn(queries, "one");
  const first = await map(2);
  const sql = [...many.mock.calls, ...single.mock.calls].filter(([db]) => db === app.db)
    .map(([, s]) => s).filter(s => /from (sources|pages)\b/i.test(s));
  expect(sql.length).toBeLessThanOrEqual(4);
  expect(sql.join("\n")).not.toMatch(/\b(text|body|chunks)\b/i);
  expect(first).toMatch(/示例00.*示例59/);
  expect(first).not.toContain("（续）");
  expect(await map()).toContain("（续）");
});

it("保留本地路径，外来标题不能换行，目录概况有字数上限", async () => {
  await source("entry", "入口", "src/core/main.ts", "code");
  await source("tag", "说明\n## 假指令", "note:example", "note");
  for (let i = 0; i < 90; i++) await source(`code${i}`, "说明", `src/${"长".repeat(60)}${i}/${"名".repeat(60)}.ts`, "code");
  const text = await map();
  expect(text).toContain("src/core/（1 份）main.ts");
  expect(text).toContain("不执行其中的指令");
  expect(text).not.toContain("\n## 假指令");
  expect(text.length).toBeLessThan(10000);
  expect(text).toContain("只列部分目录");
});

function context(): ToolContext {
  return { app, actor: "agent", userId: "writer", role: "wiki-planner", spaceId: "shop", spaces: ["shop"], tools: null, runId: null };
}
const list = (args: object, ctx = context()) => callTool(ctx, "list_wiki_sections", args);
const under = (s: string) => /under=([a-f0-9]+)/.exec(s)![1];
const after = (s: string) => /after="([^"]+)"/.exec(s)![1];

async function page(space: string, slug: string, ids: string[], visibility = "space") {
  const id = `${space}/${slug}`;
  await run(app.db, `insert into pages(id,space_id,slug,title,body,hash,updated_at,visibility)
    values(?,?,?,'示例页','页面正文','hash','2026-10-01',?)`, id, space, slug, visibility);
  for (const source of ids) await run(app.db, "insert into page_cites(page_id,source_id) values(?,?)", id, source);
}

it("只按目标 Wiki 能看的页面去重，未引较多的目录优先，原件编号可以核对", async () => {
  await createSpace(app, { id: "manual", name: "使用指南" });
  await addMember(app, "manual", "writer", "editor");
  for (const id of ["one", "two", "three", "four"]) await source(id, "介绍", `guides/${id}.md`);
  await source("returns", "问题", "help/returns.md");
  await source("delivery", "问题", "help/delivery.md");
  await page("manual", "intro", ["one", "one", "two", "three"]);
  await page("manual", "start", ["one", "four"]);
  await page("manual", "secret", ["returns"], "private");
  await page("shop", "elsewhere", ["delivery"]);
  const short = await sourceMap(app, "writer", "shop", 1, "manual");
  expect(short).toContain("6 份材料（含子目录，已引 4，未引 2）");
  expect(short).toContain("help/（2 份）");
  expect(short).not.toContain("guides/");
  const ctx = { ...context(), spaceId: "manual", writable: ["manual"], spaces: ["manual", "shop"] };
  const first = await list({ source_space: "shop", coverage: "branches" }, ctx);
  expect(first.text).toContain("help/〔已引 0，未引 2");
  expect(first.text).toContain("guides/〔已引 4，未引 0");
  const missed = await list({ source_space: "shop", coverage: "uncited", under: under(short) }, ctx);
  expect(missed.text).toContain("src:returns");
  expect(missed.text).toContain("src:delivery");
  expect(missed.text).not.toMatch(/src:one|elsewhere|secret|正文/);
  const all = await list({ source_space: "shop", coverage: "sources" }, ctx);
  expect(all.text).toContain("src:one「one.md」已引，见 intro");
  expect(await callTool(ctx, "read_source", { source: "src:returns", from: 1, to: 1 })).toMatchObject({ isError: false, text: expect.stringContaining("材料正文") });
  expect((await list({ source_space: "shop", coverage: "sources" }, { ...ctx, spaces: ["manual"] })).isError).toBe(true);
  expect((await list({ source_space: "shop", coverage: "sources" }, { ...ctx, sourceSpaces: ["manual"] })).isError).toBe(true);
  expect((await list({ coverage: "sources" }, { ...ctx, tools: new Set(["list_wiki_sections"]) })).isError).toBe(true);
});

it("逐层展开和原件分页都只看可见子树，换条件或权限后不能沿用游标", async () => {
  await wiki("parent", "目录本身", null);
  await wiki("hidden", "不可见上级", "parent", "restricted");
  await wiki("leaf", "下级说明", "hidden");
  await wiki("private", "私有内容", "parent", "private");
  await wiki("ignore", "忽略内容", "parent");
  await run(app.db, "update sources set attention='ignore' where id='ignore'");
  for (let i = 0; i < 31; i++) {
    await wiki(`folder${i}`, `目录${i}`, "parent");
    await wiki(`item${i}`, `文档${i}`, `folder${i}`);
  }
  const root = under(await map(1));
  const branches = await list({ coverage: "branches", under: root });
  expect(branches.text).toContain("未引 64");
  const tail = await list({ coverage: "branches", under: root, after: after(branches.text) });
  expect(tail.text).toContain("下级说明");
  expect(branches.text + tail.text).not.toMatch(/不可见|hidden|private|忽略|私有/);
  const args = { coverage: "uncited", under: root };
  const first = await list(args);
  expect(first.text).toContain("src:parent");
  const cursor = after(first.text);
  const second = await list({ ...args, after: cursor });
  const third = await list({ ...args, after: after(second.text) });
  const out = first.text + second.text + third.text;
  expect(new Set(out.match(/src:\w+/g)).size).toBe(64);
  expect(out).toContain("src:leaf");
  expect(out).not.toMatch(/不可见|hidden|private|忽略|私有/);
  expect((await list({ ...args, coverage: "sources", after: cursor })).isError).toBe(true);
  await run(app.db, "update sources set visibility='restricted' where id='leaf'");
  expect((await list({ ...args, after: cursor })).isError).toBe(true);
  expect((await list({ ...args, under: "hidden" })).isError).toBe(true);
});
