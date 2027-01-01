import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import "../../../../src/main.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { run } from "../../../../src/core/db.ts";
import { createSpace, spaceDir } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { planFor } from "../../../../src/context/search/plan/layers.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import type { Section } from "../../../../src/context/wiki/outline/schema.ts";
import { revisionRows } from "../../../../src/context/wiki/outline/revisions.ts";
import { listSections, saveSection, sectionBase, serializeSection } from "../../../../src/context/wiki/outline/sections.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { testApp } from "../../../helpers.ts";

const space = "shop", app = await testApp();
const outline = (name: string, folder: string): Omit<Section, "id"> => ({
  name, folder, kind: "guide", answers: `${name}怎么办`, when: `问${name}`, collect: "", skip: "", readers: [], body: "## 规则" });
const ctx = (rest: Partial<ToolContext> = {}): ToolContext => ({ app, runId: null, spaceId: space, spaces: null, tools: null, actor: "agent", userId: "owner", ...rest });
const tool = async (name: string, args: object, rest?: Partial<ToolContext>) => callTool(ctx(rest), name, args);
const look = async (args: object = {}, rest?: Partial<ToolContext>) => (await tool("search", { query: "退款", limit: 20, ...args }, rest)).text;
const pages = (text: string) => [...text.matchAll(/页面 shop\/(\S+?)「/g)].map(m => m[1]);
const change = (patch: object) => saveSection(app, space, "refund", patch as never, "owner", sectionBase(listSections(app, space).find(s => s.id === "refund")));

beforeAll(async () => {
  app.config.embeddings.provider = "none";
  await createSpace(app, { id: space, name: "示例商城", kind: "project" });
  await createSpace(app, { id: "empty", name: "示例支付", kind: "project" });
  await createUser(app, { id: "lin", name: "小林" });
  await addMember(app, space, "lin", "reader");
  await saveSection(app, space, "refund", outline("退款", "refund"), "owner");
  await saveSection(app, space, "guide", outline("办事", "guide"), "owner");
  const page = (slug: string, section: string, title: string, body: string) =>
    writePage(app, space, slug, { meta: { title, section, summary: body }, body }, { commit: false, userId: "owner" });
  await page("guide/refund", "guide", "退款退款退款", "退款找谁，退款多久，退款怎么退。");
  await page("refund/rule", "refund", "七天无理由", "签收七天内能退，退款按原路退回。别的情况先看订单状态，再找小店确认，最后才转给人工。");
  const old = await upsertSource(app, { spaceId: space, kind: "chat", uri: "chat:old", title: "退款群", text: "退款到账慢，小王在查。" });
  await run(app.db, "update sources set updated_at = '2020-01-01T00:00:00.000Z' where id = ?", old.id);
  await run(app.db, "update chunks set at = null where source_id = ?", old.id);
});
afterAll(() => app.db.close());

it("在这一栏里查时，它自己的页面排在前面，别处的照样有；不说栏目时和以前一样", async () => {
  expect(pages(await look())).toEqual(["guide/refund", "refund/rule"]);
  expect(pages(await look({ section: "退款" }))).toEqual(["refund/rule", "guide/refund"]);
  for (const section of ["refund", "/refund/", "退款 "]) expect(pages(await look({ section }))[0], section).toBe("refund/rule");
  // 栏目属于要查的那个空间，写错了说有哪些，不当成没有结果。
  const missing = await tool("search", { query: "退款", section: "退货" });
  expect(missing).toMatchObject({ isError: true, text: expect.stringContaining("空间 shop 没有栏目「退货」，有 退款、办事") });
  expect((await tool("search", { query: "退款", section: "退款", space: "empty" })).text).toContain("空间 empty 还没有栏目");
  expect((await tool("list_pages", { section: "退款" })).text).toContain("refund/rule");
});

it("栏目写了怎么查就按它查：盖在空间那一层上面，只在这一栏里起作用", async () => {
  expect(await look({ section: "退款" })).toContain("chat:old");
  await change({ search: { kinds: { chat: { days: 30 }, pages: { max: 1 } } } });
  expect(await planFor(app, { spaceId: space, section: "refund" })).toEqual({ home: space, kinds: { chat: { days: 30 }, pages: { max: 1 } } });
  expect(await planFor(app, { spaceId: space })).toEqual({ home: space });
  const inside = await look({ section: "退款" });
  expect(inside).not.toContain("chat:old");
  expect(pages(inside)).toEqual(["refund/rule"]);
  expect(inside).toContain("30 天");
  expect(await look()).toContain("chat:old");
  expect(pages(await look({ section: "办事" }))).toHaveLength(2);
  // 整理知识的角色要查全，不看这些。
  expect(await look({ section: "退款" }, { role: "wiki-writer", spaces: [space] })).toContain("chat:old");
});

it("写错了说清哪里错、能写什么；改之前要核对修订", async () => {
  const wrong = async (search: unknown) => change({ search }).then(() => "", e => (e as Error).message);
  expect(await wrong({ kinds: { 聊天: { days: 30 } } })).toMatch(/search\.kinds 里没有「聊天」这一类，能写的有 .*chat 聊天/);
  expect(await wrong({ kinds: { chat: { day: 30 } } })).toContain("search.kinds.chat: 不认识 day，能写的有 weight、max、days、halfLife");
  expect(await wrong({ kinds: { chat: { days: "一个月" } } })).toContain("search.kinds.chat.days 的类型不对：要数字");
  expect(await wrong({ kinds: { chat: { weight: 20 } } })).toContain("search.kinds.chat.weight 太大：最大 10");
  expect(await wrong({ routes: { 全文: 1 } })).toMatch(/search\.routes 里没有 全文 这一项，只能是 fts/);
  expect(await wrong({ rerank: true })).toContain("search.rerank: 要写重排前几条，或者 false（不重排）");
  await expect(saveSection(app, space, "refund", { search: null }, "owner")).rejects.toMatchObject({ status: 409 });
  // 关着的种类照样能写，打开以后照它查。
  const { settleContextState } = await import("../../../../src/kernel/modules/context-state.ts");
  settleContextState({ modules: [], off: ["requirements"], disabled: [] });
  await change({ search: { kinds: { requirements: false } } });
  settleContextState({ modules: [], off: [], disabled: [] });
  await change({ search: null });
  expect(serializeSection(listSections(app, space).find(s => s.id === "refund")!)).not.toContain("search");
});

it("手改的文件里种类写错了，别的照样起作用，看这一栏时说出来", async () => {
  const at = join(spaceDir(app, space), "sections", "refund.md"), s = listSections(app, space).find(s => s.id === "refund")!;
  writeFileSync(at, serializeSection({ ...s, search: { kinds: { 聊天: false, chat: { days: 30 } } } }));
  expect(await look({ section: "退款" })).not.toContain("chat:old");
  expect((await tool("list_wiki_sections", { section: "refund" })).text).toContain("search.kinds 里没有「聊天」这一类");
  writeFileSync(at, serializeSection({ ...s, search: { kinds: { chat: { days: 0 } } } as never }));
  expect((await tool("search", { query: "退款", section: "退款" })).text).toContain("没有栏目「退款」");
  writeFileSync(at, serializeSection(s));
});

it("提纲提议里，改了什么写成话，没改的不提", () => {
  const before: Section = { id: "refund", ...outline("退款", "refund") };
  const after: Section = { ...before, fields: [{ name: "生效日期", type: "date", check: "evidence" }], contents: [{ kind: "items", where: { title: "退款", status: "进行中" } }],
    search: { kinds: { definitions: { weight: 2 }, chat: { days: 30 } } } };
  const [row] = revisionRows({ spaceId: space, questions: [], sections: [{ ...after, pages: [] }], revision: { base: "", before: [before] } });
  expect(row.before).toBe("（没写）");
  expect(row.after!.split("\n")).toEqual(["每页写明生效日期：日期，要写明并引用原文行段", "打开时另外列出：事项，标题含“退款”，进行中",
    "在这一栏里查时，口径：算 2 份", expect.stringMatching(/^在这一栏里查时，.+：只要最近 30 天的$/)]);
});
