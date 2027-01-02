import { afterEach, expect, it } from "vitest";
import "../../../../src/app/module-code.ts";
import type { App } from "../../../../src/core/app.ts";
import { setRerankerForTests } from "../../../../src/context/search/rerank.ts";
import { search } from "../../../../src/context/search/search.ts";
import { embedPendingRows, resetEmbedder, setEmbedderForTests } from "../../../../src/context/search/vectors/embeddings.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { enableDefinitions, testApp } from "../../../helpers.ts";

const apps: App[] = [];
afterEach(() => { resetEmbedder(); setRerankerForTests(null); for (const app of apps.splice(0)) app.db.close(); });

/** Twenty pages that only mention `word`, found by their words as well as by their meaning. */
async function mentioned(word: string) {
  const app = await testApp();
  apps.push(app);
  app.config.embeddings.provider = "local";
  app.config.rerank.enabled = false;
  setEmbedderForTests({ id: "test:one", embed: async (texts) => texts.map(() => new Float32Array([1, 0])) });
  for (let i = 0; i < 20; i++) await writePage(app, "personal", `note-${i}`, { meta: { title: `说明 ${i}` }, body: `第 ${i} 条：${word} 之前先看一遍。` }, { commit: false });
  return app;
}
const code = (app: App, name: string, text: string) => upsertSource(app, { spaceId: "personal", kind: "code", uri: `src/${name}.ts`, title: `src/${name}.ts`, text });
const ready = async (app: App) => { while (await embedPendingRows(app)) { /* a batch at a time */ } };

it("puts what is called exactly that above what only mentions it, when the question is nothing but the name", async () => {
  const app = await mentioned("placeOrder");
  await code(app, "cart", "export class Cart {\n  placeOrder(id: string) { return id; }\n}\n");
  await ready(app);
  for (const q of ["placeOrder", " placeorder() ", "Cart.placeOrder", "Cart#placeOrder"])
    expect((await search(app, q, { userId: "owner" }))[0], q).toMatchObject({ type: "symbol", path: "Cart.placeOrder", via: expect.arrayContaining(["符号"]) });
  // Another class's method of that name is not what was asked for.
  expect((await search(app, "Shelf.placeOrder", { userId: "owner" }))[0].type).toBe("page");
});

it("leaves a name that many things have where it was", async () => {
  const app = await mentioned("render");
  for (let i = 0; i < 6; i++) await code(app, `view-${i}`, `export function render() { return ${i}; }\n`);
  await ready(app);
  expect((await search(app, "render", { userId: "owner" }))[0].type).toBe("page");
});

it("does the same for a definition asked for by its name", async () => {
  const app = await mentioned("退单量");
  await enableDefinitions(app, "personal");
  const own = await upsertSource(app, { spaceId: "personal", kind: "work", uri: "work/数据/口径/系统/退单量.md", title: "退单量", text: "# 退单量\n- 种类：指标\n\n按退款单号去重。" });
  await ready(app);
  expect((await search(app, "「退单量」", { userId: "owner" }))[0]).toMatchObject({ sourceId: own.id, via: expect.arrayContaining(["按原名"]) });
});

it("does the same for what is titled exactly that, a page as well as a document", async () => {
  const app = await mentioned("退款规则");
  const page = await writePage(app, "personal", "refund", { meta: { title: "退款规则" }, body: "按实付金额退。" }, { commit: false });
  const doc = await upsertSource(app, { spaceId: "personal", kind: "doc", uri: "doc:refund", title: "退款规则", text: "部分发货时只退没发的几件。" });
  await ready(app);
  const hits = await search(app, "《退款规则》", { userId: "owner" });
  expect(hits.slice(0, 2).map((h) => h.type === "page" ? h.id : h.sourceId).sort()).toEqual([page.id, doc.id].sort());
});

it("keeps it in front when a reranker reads what was found, whose text need not say what it is called", async () => {
  const app = await mentioned("值班群");
  const chat = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "chat:duty", title: "值班群", text: "昨晚的告警已经恢复，原因是连接数满了。" });
  await ready(app);
  app.config.rerank.enabled = true;
  setRerankerForTests((_query, passages) => passages.map((p) => (p.includes("告警") ? 0.1 : 0.9)));
  const order = async (q: string) => (await search(app, q, { userId: "owner" })).map((h) => h.sourceId ?? h.id);
  expect((await order("值班群"))[0]).toBe(chat.id);
  expect((await order("值班群 告警"))[0]).not.toBe(chat.id);
});
