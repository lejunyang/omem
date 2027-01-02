import { afterAll, beforeAll, expect, it } from "vitest";
import "../../../../src/main.ts";
import { run } from "../../../../src/core/db.ts";
import { seqMap } from "../../../../src/core/seq.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { openingLeads } from "../../../../src/context/search/opening/opening.ts";
import { embedPending, embedPendingRows, resetEmbedder, setEmbedderForTests } from "../../../../src/context/search/vectors/embeddings.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { deleteSection, listSections, saveSection, sectionBase } from "../../../../src/context/wiki/outline/sections.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import type { PreparedRun } from "../../../../src/kernel/agent/run/runner.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import type { TurnLeadsInput } from "../../../../src/kernel/agent/session/leads.ts";
import { recallForTask, recallForTurn } from "../../../../src/kernel/agent/session/recall.ts";
import { chatSettings, createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { extend } from "../../../../src/kernel/modules/extension-points.ts";
import { runCommand } from "../../../../src/loops/chat/commands.ts";
import { saveFlow } from "../../../../src/loops/flows/definitions.ts";
import { getRule, saveRule } from "../../../../src/loops/rules/store.ts";
import { testApp } from "../../../helpers.ts";

const space = "shop", app = await testApp();
/** 每次找开头要列的材料时带的是哪一栏。 */
const asked: (string | undefined)[] = [];
extend("test", "turnLeads", (_app, o) => { asked.push(o.section); return Promise.resolve([]); });
const near = (text: string) => /退款/.test(text) ? 1 : 0.5;
const section = (name: string, folder: string) => ({ name, folder, kind: "guide" as const, answers: `${name}怎么办`, when: `问${name}`, collect: "", skip: "", readers: [], body: "## 规则" });
const change = (patch: object) => saveSection(app, space, "refund", patch as never, "owner", sectionBase(listSections(app, space).find(s => s.id === "refund")));
const open = async (over: Partial<TurnLeadsInput> = {}) => (await openingLeads(app, { runId: null, about: "退款多久到账", problem: "退款多久到账", origin: null, continuing: false, spaceId: space, readable: null,
  userId: "owner", materials: true, pages: true, exclude: new Set(), conversationId: null, limit: 4, ...over })).map(l => l.ref);

beforeAll(async () => {
  app.config.embeddings.provider = "local";
  app.config.rerank.enabled = false;
  setEmbedderForTests({ id: "test:picked", embed: async (texts: string[]) => texts.map(t => new Float32Array([near(t), Math.sqrt(1 - near(t) ** 2)])) });
  await createSpace(app, { id: space, name: "示例商城", kind: "project" });
  await createSpace(app, { id: "pay", name: "示例支付", kind: "project" });
  await createUser(app, { id: "lin", name: "小林" });
  await addMember(app, space, "lin", "editor");
  await saveSection(app, space, "refund", section("退款", "refund"), "owner");
  await saveSection(app, "pay", "ledger", section("对账", "ledger"), "owner");
  // 栏目里的页面说的不如别处的近，不指定栏目时排在后面。
  for (const [slug, text] of [["refund/a", "签收七天内能退。"], ["refund/b", "退回原来的付款方式。"], ["refund/c", "先看订单状态。"]])
    await writePage(app, space, slug, { meta: { title: slug, section: "refund", summary: text }, body: text }, { commit: false, userId: "owner" });
  for (const n of [1, 2, 3]) await upsertSource(app, { spaceId: space, kind: "doc", uri: `docs/${n}`, title: `说明 ${n}`, text: `退款第 ${n} 条：三天到账。` });
  while (await embedPending(app) + await embedPendingRows(app)) { /* 直到都有向量 */ }
});
afterAll(() => { resetEmbedder(); app.db.close(); });

it("指定了栏目，开头先列它的页面，最多占一半；没指定时不变", async () => {
  expect((await open()).every(ref => ref.startsWith("src:"))).toBe(false);
  const plain = await open({ limit: 3, pages: true }), picked = await open({ section: "shop/refund" });
  expect(picked.slice(0, 2).every(ref => ref.startsWith("page:shop/refund/"))).toBe(true);
  expect(picked.slice(2).every(ref => ref.startsWith("src:"))).toBe(true);
  // 栏目写了不查文档，开头也不列。栏目删了就和没指定一样。
  await change({ search: { kinds: { sources: false } } });
  expect((await open({ section: "shop/refund" })).every(ref => ref.startsWith("page:"))).toBe(true);
  await change({ search: null });
  expect(await open({ limit: 3, section: "shop/gone" })).toEqual(plain);
});

it("栏目在别的空间时，先列那边这一栏的页面，别的还是本空间的在前", async () => {
  const text = "退款三天到账，这边照同一条办。";
  await writePage(app, "pay", "ledger/a", { meta: { title: "对账", section: "ledger", summary: "先看流水。" }, body: "先看流水。" }, { commit: false, userId: "owner" });
  const [there, here] = await seqMap(["pay", space], spaceId => upsertSource(app, { spaceId, kind: "doc", uri: `docs/${spaceId}`, title: "说明", text: `${text}（${spaceId}）` }));
  while (await embedPending(app) + await embedPendingRows(app)) { /* 直到都有向量 */ }
  const leads = await open({ section: "pay/ledger", limit: 40 }), at = (id: string) => leads.indexOf(`src:${id}`);
  expect(leads[0]).toBe("page:pay/ledger/a");
  expect(at(here.id)).toBeGreaterThan(0);
  expect(at(here.id)).toBeLessThan(at(there.id));
});

it("群里用 /section 指定，之后这个群的对话都先看它", async () => {
  const thread = await createThread(app, { spaceId: space, channel: "lark", key: "oc_group#omt_1", userId: "lin" });
  const say = (text: string) => runCommand(app, thread, text, { userId: "lin", channel: "lark", text });
  const told = (r: unknown) => JSON.stringify(r);
  expect(await say("/section")).toContain("还没有指定栏目");
  expect(await say("/section 退款")).toContain("先从栏目「退款」里挑");
  expect(await chatSettings(app, "lark", "oc_group")).toEqual({ section: "shop/refund" });
  expect(await say("/section")).toContain("「退款」（shop/refund）");
  const r = await createRun(app, { kind: "ask", spaceId: space, title: "问题", userId: "lin", input: {} });
  const prep = { tools: new Set(["read_source"]), recall: { sourceSpace: space, spaces: null, agent: null, own: "assistant", userId: "lin" }, contextBase: { readable: null }, profile: { id: "p" } } as unknown as PreparedRun;
  const turn = (t = thread) => recallForTurn(app, r.id, t.id, prep, { said: "退款多久到账", continuing: false, thread: t, context: {} as never,
    messages: [{ id: "m1", role: "user", text: "退款多久到账", meta: {}, createdAt: new Date().toISOString() }] });
  asked.length = 0;
  await turn();
  await turn(await createThread(app, { spaceId: space, channel: "web", userId: "lin" }));
  expect(asked).toEqual(["shop/refund", undefined]);
  // 写错了说有哪些，看不到的空间当没有，设过的不动。
  expect(told(await say("/section 退货"))).toContain("没有栏目「退货」，有 退款");
  expect(told(await say("/section pay/对账"))).toContain("看不到它的 Wiki");
  expect(await chatSettings(app, "lark", "oc_group")).toEqual({ section: "shop/refund" });
  expect(await say("/section off")).toContain("已取消");
  expect(await chatSettings(app, "lark", "oc_group")).toEqual({});
  // 交出去的运行看它自己带的那一栏。
  asked.length = 0;
  await recallForTask(app, { runId: r.id, role: "assistant", task: "查退款多久到账" }, { kind: "agent", input: { task: "查退款多久到账", section: "shop/refund" } }, prep, { text: "", ids: [] });
  expect(asked).toEqual(["shop/refund"]);
});

it("规则和流程存下的是空间和栏目 id，没有的不收；栏目后来删了，原来那份还能改别处", async () => {
  const rule = (picked: string, id?: string) => saveRule(app, { ...(id && { id }), name: "退款答疑", description: "有人问退款时先查", trigger: { event: "omem", omemTypes: ["item.created"] }, actions: [{ type: "agent", task: "查一下", reply: "none", section: picked }], spaceId: space } as never, "user", "owner");
  const saved = await rule("退款");
  expect(saved.actions[0]).toMatchObject({ section: "shop/refund" });
  await expect(rule("退货")).rejects.toThrow("没有栏目「退货」");
  const flow = (picked: string, name = "退款处理") => saveFlow(app, JSON.stringify({ id: "refunds", name, section: picked, stages: [{ id: "look", name: "查", by: { run: {} } }] }), "owner");
  await expect(flow("shop/退款")).rejects.toThrow("section 要写成 shop/refund");
  expect((await flow("shop/refund")).section).toBe("shop/refund");
  await run(app.db, "update pages set section = null where space_id = ?", space);
  await deleteSection(app, space, "refund", "owner");
  await rule("shop/refund", saved.id);
  expect((await getRule(app, saved.id!)).actions[0]).toMatchObject({ section: "shop/refund" });
  expect((await flow("shop/refund", "退款和退货")).name).toBe("退款和退货");
});
