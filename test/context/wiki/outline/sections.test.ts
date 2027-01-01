import { seqMap } from "../../../../src/core/seq.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import "../../../../src/main.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../../src/agents/tools.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createApiToken, createUser } from "../../../../src/core/users.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { writeProfileFact } from "../../../../src/context/sources/profiles.ts";
import { writeWorkFile } from "../../../../src/context/sources/work.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { deleteSection, listSections, parseSection, serializeSection, writeSections } from "../../../../src/context/wiki/outline/sections.ts";
import { draftOutlineTask, planSections, plannerAI } from "../../../../src/context/wiki/outline/planning.ts";
import { outlineDirectory } from "../../../../src/context/wiki/outline/pages.ts";
import { applyOutlineSet, outlineSets } from "../../../../src/context/wiki/outline/templates.ts";
import { pagesToCheck } from "../../../../src/context/wiki/upkeep.ts";
import { pageBase, readPage, writePage } from "../../../../src/context/wiki/store.ts";
import { settleContextState } from "../../../../src/kernel/modules/context-state.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { enableDefinitions, testApp } from "../../../helpers.ts";

const DAY = 86_400_000;
const app = await testApp();
for (const id of ["shop", "help", "blank", "old"]) await createSpace(app, { id, name: id, kind: "project" });
await createUser(app, { id: "editor", name: "小王" });
await createUser(app, { id: "reader", name: "小林" });
await createUser(app, { id: "stranger", name: "小周" });
for (const space of ["shop", "help", "old"]) { await addMember(app, space, "editor", "editor"); await addMember(app, space, "reader", "reader"); }
const tokens = Object.fromEntries(await seqMap(["editor", "reader", "stranger"], async id => [id, await createApiToken(app, id)]));
let server: FastifyInstance;
beforeAll(async () => { server = await startServer(app, { port: 0, quiet: true }); });
afterAll(async () => { await server?.close(); app.db.close(); });
const request = (user: string, method: "GET" | "PUT" | "POST" | "DELETE", url: string, payload?: Record<string, unknown>) =>
  server.inject({ method, url: `/api/wiki/${url}`, headers: { authorization: `Bearer ${tokens[user]}` }, ...(payload && { payload }) });
const section = { name: "问题排查", answers: "报错了先查什么", when: "报错、不生效", folder: "cases", body: "## 现象\n\n（写原话）" };

describe("栏目文件", () => {
  it("两套内置模板都读得出来，每套三到六个栏目，正文分了小节", () => {
    const sets = outlineSets();
    expect(sets.map(s => s.name).sort()).toEqual(["团队项目", "学习与笔记"]);
    for (const { name, sections } of sets) {
      expect(sections.length, name).toBeGreaterThanOrEqual(3);
      expect(sections.length, name).toBeLessThanOrEqual(6);
      for (const s of sections) {
        expect(s.body.match(/^## /gm)?.length, `${name}/${s.id}`).toBeGreaterThanOrEqual(2);
        expect(s.collect && s.skip && s.readers.length, `${name}/${s.id}`).toBeTruthy();
        expect(parseSection(s.id, serializeSection(s))).toEqual(s);
      }
    }
  });

  it("写坏的文件单独列出来，不影响别的栏目；写坏的也能删", async () => {
    await applyOutlineSet(app, "help", "学习与笔记", "owner");
    const dir = join(app.libraryDir, "help", "sections");
    writeFileSync(join(dir, "concepts.md"), readFileSync(join(dir, "concepts.md"), "utf8").replace(/^when:.*\n/m, ""));
    const { sections, problems } = (await request("reader", "GET", "help/sections")).json();
    expect(sections.map((s: { id: string }) => s.id)).toEqual(["howto", "mistakes", "decisions"]);
    expect(problems).toEqual([{ id: "concepts", message: expect.stringContaining("when") }]);
    expect((await request("reader", "GET", "help/sections?view=summary")).json()).toEqual({
      count: 3, names: sections.map((s: { name: string }) => s.name), problemCount: 1,
    });
    await deleteSection(app, "help", "concepts", "owner");
    expect((await request("reader", "GET", "help/sections")).json().problems).toEqual([]);
  });
});

it("读、存、删、排序和套用模板：只读成员看得到，改不了；空间外的人看不到", async () => {
  expect((await request("reader", "GET", "outlines")).json().map((s: { name: string }) => s.name)).toContain("团队项目");
  for (const [method, url, body] of [["PUT", "shop/sections/cases", section], ["DELETE", "shop/sections/cases"], ["POST", "shop/sections/order", { ids: [] }],
    ["POST", "shop/sections/template", { name: "团队项目" }], ["POST", "shop/sections/derive", {}]] as const)
    expect((await request("reader", method, url, body)).statusCode, url).toBe(403);
  expect([403, 404]).toContain((await request("stranger", "GET", "shop/sections")).statusCode);
  expect((await request("reader", "GET", "shop/sections")).json()).toEqual({ sections: [], problems: [] });

  expect((await request("editor", "POST", "shop/sections/template", { name: "团队项目" })).json().map((s: { id: string }) => s.id)).toEqual(["rules", "systems", "analysis", "cases", "owners", "milestones"]);
  expect((await request("editor", "POST", "shop/sections/template", { name: "学习与笔记" })).statusCode).toBe(409);
  // 只改给了的字段；可以不写的规定填 null 去掉。
  const before = listSections(app, "shop").find(s => s.id === "cases")!;
  const saved = (await request("editor", "PUT", "shop/sections/cases", { skip: "只对一个用户成立的处理", recheck: null })).json();
  expect(saved).toEqual({ ...before, skip: "只对一个用户成立的处理", recheck: undefined });
  expect(listSections(app, "shop").find(s => s.id === "cases")!).not.toHaveProperty("recheck");
  const patch = { fields: [{ name: "适用场景", heading: "现象" }] };
  for (const user of ["reader", "stranger"]) expect((await request(user, "POST", "shop/sections/cases/preview", { patch })).statusCode).toBe(403);
  expect((await request("editor", "POST", "shop/sections/cases/preview", { patch })).json().error).toContain("专用页面");
  const preview = (await request("editor", "POST", "shop/sections/rules/preview", { patch })).json();
  expect(preview).toMatchObject({ changes: ["fields"], rows: [], fields: [{ type: "text", check: "hint" }] });
  expect(listSections(app, "shop").find(s => s.id === "rules")!.fields).toBeUndefined();
  expect((await request("editor", "PUT", "shop/sections/rules", { ...patch, base: preview.base })).statusCode).toBe(200);
  expect((await request("editor", "PUT", "shop/sections/rules", { fields: null, base: preview.base })).statusCode).toBe(409);
  const current = (await request("editor", "GET", "shop/sections")).json().sections.find((s: { id: string }) => s.id === "rules");
  expect((await request("editor", "PUT", "shop/sections/rules", { fields: null, base: current.base })).statusCode).toBe(200);
  expect((await request("editor", "PUT", "shop/sections/new", { name: "新栏目" })).json().error).toMatch(/answers|when|folder|body/);
  expect((await request("editor", "PUT", "shop/sections/cases", { kind: "nope" })).json().error).toContain("页面类型没有登记");
  expect((await request("editor", "PUT", "shop/sections/cases", { sample: "cases/none" })).json().error).toContain("样张页面不存在");
  expect((await request("editor", "PUT", "shop/sections/faq", { ...section, name: "常见问题", folder: "faq" })).json()).toMatchObject({ id: "faq", kind: "guide", order: 7 });
  await request("editor", "PUT", "shop/sections/extra", { ...section, folder: "extra" });
  for (let i = 9; i <= 12; i++) expect((await request("editor", "PUT", `shop/sections/s${i}`, section)).statusCode).toBe(200);
  expect((await request("editor", "PUT", "shop/sections/thirteenth", section)).statusCode).toBe(200);
  await request("editor", "DELETE", "shop/sections/thirteenth");
  for (let i = 9; i <= 12; i++) await request("editor", "DELETE", `shop/sections/s${i}`);
  expect((await request("editor", "DELETE", "shop/sections/extra")).statusCode).toBe(200);
  expect((await request("editor", "DELETE", "shop/sections/extra")).statusCode).toBe(404);

  expect((await request("editor", "POST", "shop/sections/order", { ids: ["faq"] })).statusCode).toBe(400);
  expect((await request("editor", "POST", "shop/sections/order", { ids: ["faq", "cases", "rules", "systems", "analysis", "owners", "milestones"] })).json().map((s: { id: string }) => s.id)).toEqual(["faq", "cases", "rules", "systems", "analysis", "owners", "milestones"]);
  expect((await request("editor", "POST", "shop/sections/derive", {})).statusCode).toBe(409);
});

it("对话里改栏目按写 Wiki 的权限；没有权限的成员读得到环境里的目录", async () => {
  const use = async (user: string, name: string, args: object) => {
    const r = await createRun(app, { kind: "ask", spaceId: "shop", userId: user, title: "问答" });
    return callTool((await toolContextForToken(app, issueToolToken({ userId: user, runId: r.id, actor: "agent", role: "assistant", spaceId: "shop", spaces: ["shop"], tools: null })))!, name, args);
  };
  expect(await use("reader", "save_wiki_section", { id: "cases", skip: "别的" })).toMatchObject({ isError: true });
  expect(listSections(app, "shop").find(s => s.id === "cases")!.skip).toBe("只对一个用户成立的处理");
  expect(await use("editor", "save_wiki_section", { id: "cases", limits: { chars: 1800 } })).not.toMatchObject({ isError: true });
  expect(listSections(app, "shop").find(s => s.id === "cases")!.limits).toEqual({ chars: 1800 });
  expect((await use("editor", "list_wiki_sections", {})).text).toContain("- cases「问题排查」（cases/，0 页）");
  expect((await use("editor", "list_wiki_sections", { section: "cases" })).text).toContain("## 先看哪里");
  expect((await use("editor", "submit_outline", { sections: ["a", "b", "c"].map(id => ({ ...section, id })) })).text).toContain("只在规划目录提纲的运行里用");

  const { prepareRun } = await import("../../../../src/kernel/agent/run/runner.ts");
  app.config.agents.profiles = [agentProfileSchema.parse({ id: "strong", transport: "acp", command: process.execPath, model: "model-x" })];
  app.config.agents.default = "strong";
  const system = async (spaceId: string) => {
    const r = await createRun(app, { kind: "ask", spaceId, userId: "reader", title: "问答" });
    return (await prepareRun(app, { role: "assistant", runId: r.id, task: "退款没到账怎么查", spaceId, spaces: [spaceId], actor: { role: "assistant" }, scene: { kind: "ask", chat: false } } as never)).system;
  };
  expect(await system("shop")).toContain(await outlineDirectory(app, "shop"));
  expect(await outlineDirectory(app, "shop")).toContain("- 问题排查（cases/，0 页）：报错、不生效");
  await addMember(app, "blank", "reader", "reader");
  expect(await system("blank")).not.toContain("Wiki 栏目");
});

it("到了栏目的复查周期还没改过也没查过的页进巡检；别的页不进", async () => {
  await writePage(app, "shop", "rules/refund", { meta: { title: "退款规则", summary: "", kind: "reference", section: "rules" }, body: "七天内可退。" }, { actor: "user" });
  await writePage(app, "shop", "faq/other", { meta: { title: "别的", summary: "", kind: "guide", section: "faq" }, body: "没有复查周期。" }, { actor: "user" });
  const days = listSections(app, "shop").find(s => s.id === "rules")!.recheck!;
  expect(await pagesToCheck(app, "shop", Date.now() + (days - 1) * DAY)).toEqual([]);
  expect(await pagesToCheck(app, "shop", Date.now() + (days + 1) * DAY)).toEqual([expect.objectContaining({ slug: "rules/refund", note: `已到栏目「产品与业务」规定的 ${days} 天复查周期` })]);
  // 改页面不写 section，保持原来的栏目；数据库里的哈希变了就重新读。
  await writePage(app, "shop", "rules/refund", { meta: { title: "退款规则", summary: "", kind: "reference" }, body: "七天内可以自己退。" }, { base: pageBase(app, "shop", "rules/refund"), actor: "user" });
  expect(await outlineDirectory(app, "shop")).toContain("产品与业务（rules/，1 页）");
});

it("规划用强的那一组；人点名的、给角色或写作这一类设的仍然以人为准", async () => {
  const { agents } = app.config, base = await createRun(app, { kind: "wiki-plan", spaceId: "shop", userId: "owner", title: "规划", input: {} });
  agents.profiles = ["weak", "strong"].map(id => agentProfileSchema.parse({ id, transport: "acp", command: process.execPath, model: `model-${id}` }));
  agents.default = "weak";
  agents.groups = [{ id: "strong", name: "强", items: [{ profile: "strong" }] }] as never;
  expect(await plannerAI(app, base, "owner")).toMatchObject({ profileId: "strong" });
  expect(await plannerAI(app, { ...base, input: { ai: { profile: "weak" } } }, "owner")).toEqual({});
  agents.roles["wiki-planner"] = "weak";
  expect(await plannerAI(app, base, "owner")).toEqual({});
  delete agents.roles["wiki-planner"];
  await run(app.db, "delete from runs where id = ?", base.id);
});

it("两套模板按需混选，已有提纲可以继续加；同名、过期或重复选择整批不写", async () => {
  const catalog = (await request("editor", "GET", "outlines")).json();
  const pick = (id: string) => {
    const set = catalog.find((s: { sections: { id: string }[] }) => s.sections.some(c => c.id === id));
    return { key: set.key, id, base: set.sections.find((c: { id: string }) => c.id === id).base };
  };
  const apply = (picks: unknown[]) => request("editor", "POST", "old/sections/template", { picks });
  expect((await apply([pick("analysis"), pick("concepts")])).statusCode).toBe(200);
  expect((await apply([pick("cases"), pick("analysis")])).statusCode).toBe(409);
  expect((await apply([pick("cases"), { ...pick("rules"), base: "0".repeat(64) }])).statusCode).toBe(409);
  expect((await apply([pick("rules"), pick("rules")])).statusCode).toBe(409);
  expect(listSections(app, "old").map(s => s.id)).toEqual(["analysis", "concepts"]);
  expect((await apply([pick("cases")])).statusCode).toBe(200);
  expect(listSections(app, "old").map(s => s.id)).toEqual(["analysis", "concepts", "cases"]);
});

it("旧页归栏只改元数据，略过目录、个人卡和私密页，先核对整批修订、栏目和权限", async () => {
  const add = (slug: string, kind: string, section?: string) => writePage(app, "old", slug, {
    meta: { title: slug, kind, section, asks: ["具体怎么做"] }, body: "## 说明\n\n手写的说明。\n",
  }, { actor: "user" });
  await add("index", "index"); await add("people/a", "person"); await add("secret", "guide");
  await run(app.db, "update pages set visibility='private' where id=?", "old/secret");
  const original = await add("flow/a", "guide", "removed");
  await add("cases/a", "case"); await add("already", "guide", "analysis"); await add("flow/b", "guide");
  const path = "old/sections/filing";
  const report = (await request("reader", "GET", path)).json();
  expect(report).toMatchObject({ total: 4, pending: 3, orphans: 1, rows: [
    { slug: "cases/a", example: true }, { slug: "flow/a", orphan: true }, { slug: "flow/b", orphan: false },
  ] });
  const pages = report.rows.map(({ slug, revision }: { slug: string; revision: string }) => ({ slug, revision }));
  const action = (user: string, rows: unknown[], section = "analysis", base = report.base) =>
    request(user, "POST", path, { section, base, pages: rows });
  expect((await action("reader", [pages[1]])).statusCode).toBe(403);
  expect((await action("stranger", [pages[1]])).statusCode).toBe(404);
  expect([403, 404]).toContain((await request("stranger", "GET", path)).statusCode);
  expect((await action("editor", [pages[0]])).statusCode).toBe(400);
  expect((await action("editor", [pages[1], { ...pages[2], revision: "changed" }])).statusCode).toBe(409);
  expect((await action("editor", [pages[1]], "analysis", "0".repeat(64))).statusCode).toBe(409);
  expect((await readPage(app, "old", "flow/a")).revision).toBe(original.revision);
  expect((await action("editor", pages.slice(1))).json()).toEqual({ count: 2 });
  const updated = await readPage(app, "old", "flow/a");
  expect(updated.body).toBe(original.body);
  expect(updated.meta).toEqual({ ...original.meta, section: "analysis" });
  expect((await action("editor", pages.slice(1))).statusCode).toBe(409);
  expect((await action("editor", [pages[0]], "cases")).statusCode).toBe(200);
  expect((await request("reader", "GET", path)).json()).toMatchObject({ total: 4, pending: 0, rows: [] });
});

it("目录只引用当前空间的口径、画像和工作线，按模块重新查权限、核实每份依据", async () => {
  for (const space of ["old", "help"]) {
    await enableDefinitions(app, space);
    await writeWorkFile(app, { spaceId: space, path: `数据/口径/示例系统/orders-${space}.md`, text: `# 订单 ${space}\n- 别名：orders` });
    await upsertItem(app, undefined, { spaceId: space, title: `工作线 ${space}`, userId: "owner", kind: "line" }, "user");
  }
  const source = await upsertSource(app, { spaceId: "old", kind: "chat", uri: "lark:oc_docs", title: "项目 A", text: "讨论退款对账\n确认负责人" });
  await upsertSource(app, { spaceId: "help", kind: "chat", uri: "lark:oc_docs@copy", title: "空间外的名称", text: "其他讨论" });
  const runId = (await createRun(app, { kind: "ingest", userId: "owner", spaceId: "old", title: "整理" })).id;
  await writeProfileFact(app, { subject: "chat:oc_docs", aspect: "purpose", text: "讨论退款对账", refs: [`src:${source.id}#L1`] }, { userId: "owner", runId, by: "ingest" });
  const directory = (kind: string) => server.inject({ method: "GET", url: `/api/wiki/old/directory/${kind}` });
  expect((await directory("definitions")).json()).toMatchObject([{ title: expect.stringContaining("old") }]);
  expect((await directory("lines")).json()).toMatchObject([{ title: "工作线 old" }]);
  expect((await directory("people")).json()).toMatchObject([{ title: "项目 A", facts: [{ text: "讨论退款对账" }] }]);
  try {
    settleContextState({ modules: [], off: [], disabled: ["chats"] });
    expect((await directory("people")).json()).toEqual([]);
    settleContextState({ modules: [], off: [], disabled: ["definitions", "people", "lines"] });
    for (const kind of ["definitions", "people", "lines"]) expect((await directory(kind)).statusCode).toBe(404);
  } finally {
    settleContextState({ modules: [], off: [], disabled: [] });
  }
  await run(app.db, "update sources set visibility='private' where id=?", source.id);
  expect((await directory("people")).json()).toEqual([]);
  for (const kind of ["definitions", "lines", "people"]) {
    expect([403, 404]).toContain((await request("stranger", "GET", `old/directory/${kind}`)).statusCode);
  }
});

it("一百二十栏照样保存。环境与规划只读简目，助手能按用途、路径、名称或翻页找到最后一栏", async () => {
  await createSpace(app, { id: "wide", name: "大项目", kind: "project" });
  const sections = Array.from({ length: 120 }, (_, i) => ({
    id: `s${i}`, name: `流程 ${i}`, when: i === 119 ? "渠道回执查不到" : "看运行结果", folder: `flows/f${i}`,
    answers: "从什么地方查", collect: "", skip: "", readers: [], body: "## 说明\n" + "例子".repeat(60), kind: "guide", order: i + 1,
  }));
  await writeSections(app, "wide", sections, "owner", "测试多栏目");
  const first = listSections(app, "wide");
  expect(first).toHaveLength(120);
  first[0].name = "在返回结果里修改";
  first[0].readers.push("访问者");
  expect(listSections(app, "wide")[0]).toMatchObject({ name: "流程 0", readers: [] });
  const preview = (await server.inject("/api/wiki/wide/sections?view=summary")).json();
  expect(preview).toEqual({ count: 120, names: sections.slice(0, 6).map(s => s.name), problemCount: 0 });
  const file = join(app.libraryDir, "wide", "sections", "s0.md");
  writeFileSync(file, readFileSync(file, "utf8").replace("流程 0", "校验 0"));
  expect((await server.inject("/api/wiki/wide/sections?view=summary")).json().names[0]).toBe("校验 0");
  const full = (await server.inject("/api/wiki/wide/sections")).json();
  expect(full.sections).toHaveLength(120);
  expect(full.sections[0]).toMatchObject({ name: "校验 0", body: sections[0].body, pages: 0 });
  expect([403, 404]).toContain((await request("stranger", "GET", "wide/sections?view=summary")).statusCode);
  const menu = await outlineDirectory(app, "wide"), planning = await planSections(app, "wide");
  expect(menu).toContain("共 120 个栏目");
  expect(menu.length).toBeLessThan(1700);
  expect(planning.length).toBeLessThan(7500);
  expect(draftOutlineTask(false, "改一处", sections)).toContain("list_wiki_sections");
  const r = await createRun(app, { kind: "wiki-plan", spaceId: "wide", userId: "owner", title: "看提纲" });
  const ctx = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: r.id, actor: "agent", role: "wiki-planner", spaceId: "wide", spaces: ["wide"], tools: null })))!;
  const list = async (args: object) => (await callTool(ctx, "list_wiki_sections", args)).text;
  for (const query of ["渠道回执", "流程 119", "flows/F119"]) expect(await list({ query })).toContain("s119「流程 119」");
  expect(await list({ after: "s89" })).toContain("s119「流程 119」");
  expect(await list({})).toContain('after="s29"');
  expect(await list({ section: "s119" })).toContain("## 说明");
  expect(await list({ template: "*", query: "交叉核对" })).toContain("没有匹配");
  expect(await list({ template: "*", query: "指标差异" })).toContain('template="/团队项目"');
  expect(await list({ template: "/团队项目", section: "analysis" })).toContain("## 验证与边界");
});
