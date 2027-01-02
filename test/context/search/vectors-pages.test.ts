import { afterEach, describe, expect, it } from "vitest";
import { all, one, tx } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { pendingRows } from "../../../src/context/search/rows/embed.ts";
import { search } from "../../../src/context/search/search.ts";
import { embedPendingRows, resetEmbedder, setEmbedderForTests } from "../../../src/context/search/vectors/embeddings.ts";
import { vectorCounts } from "../../../src/context/search/vectors/embedding-index.ts";
import { pageSections } from "../../../src/context/wiki/pages/search-rows.ts";
import { pageBase, deletePage, movePages, writePage } from "../../../src/context/wiki/store.ts";
import { testApp } from "../../helpers.ts";

type App = Awaited<ReturnType<typeof testApp>>;
// Two ways to say the same thing share an axis; everything else is on the other one.
const seen: string[] = [];
const embedder = { id: "test:pages", async embed(texts: string[]) { seen.push(...texts); return texts.map((t) => new Float32Array(/证书过期|连不上网关/.test(t) ? [1, 0] : [0, 1])); } };
const filler = (word: string) => Array.from({ length: 30 }, (_, i) => `${word}的第 ${i} 条说明，写给第一次接手的人看。`).join("\n");
async function setup() {
  const app = await testApp();
  app.config.embeddings.provider = "local";
  app.config.rerank.enabled = false;
  seen.length = 0;
  setEmbedderForTests(embedder);
  return app;
}
const embedAll = async (app: App) => { while (await embedPendingRows(app)) { /* a batch at a time */ } };
const count = async (app: App, where = "1 = 1") => (await one<{ n: number }>(app.db, `select count(*) n from search_rows where ${where}`))!.n;
afterEach(resetEmbedder);

describe("page vectors", () => {
  it("cuts a page at its headings and keeps the lines of every stretch", () => {
    const body = ["开头一段。", "", "## 部署", filler("部署"), "## 排查", "网关证书过期时先换证书。", "```", "# 不是标题", "```"].join("\n");
    const parts = pageSections(body), lines = body.split("\n");
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((p) => p.text.length < 1600)).toBe(true);
    // Every line once, in order.
    expect(parts.flatMap((p) => lines.slice(p.from - 1, p.to))).toEqual(lines);
    expect(parts.at(-1)).toMatchObject({ heading: "排查", to: lines.length });
    expect(parts.at(-1)!.text).toContain("证书过期");
    // An address of a material says nothing about what the passage is about.
    expect(pageSections("先换证书。[记录](src:abc123#L1-L4)")).toEqual([{ heading: "", from: 1, to: 1, text: "先换证书。[记录]" }]);
  });

  it("finds a page by what one stretch of its body says, and shows that stretch", async () => {
    const app = await setup();
    const page = await writePage(app, "personal", "gateway", { meta: { title: "网关手册", summary: "部署和排查。" }, body: `## 部署\n${filler("部署")}\n## 排查\n网关证书过期时先换证书，再重启。` }, { commit: false });
    await writePage(app, "personal", "other", { meta: { title: "报销", summary: "怎么报销。" }, body: filler("报销") }, { commit: false });
    // The title with the summary, and every stretch.
    expect(await count(app, `item = '${page.id}'`)).toBe(3);
    expect(await pendingRows(app, "pages")).toBe(await count(app));
    expect((await vectorCounts(app)).pending).toBe(await count(app));
    await embedAll(app);
    expect(await pendingRows(app, "pages")).toBe(0);
    const [hit] = await search(app, "为什么连不上网关", { userId: "owner", only: ["pages"] });
    expect(hit).toMatchObject({ id: page.id, section: "排查" });
    expect(hit.via).toContain("页面语义");
    expect(hit.snippet).toContain("部署和排查。");
    expect(hit.snippet).toContain("证书过期时先换证书");
    app.db.close();
  });

  it("makes vectors only for the stretches that changed", async () => {
    const app = await setup();
    const body = (last: string) => `## 部署\n${filler("部署")}\n## 排查\n${last}`;
    await writePage(app, "personal", "gateway", { meta: { title: "网关手册", summary: "部署和排查。" }, body: body("先看日志。") }, { commit: false });
    await embedAll(app);
    const first = seen.length;
    expect(first).toBe(3);
    await writePage(app, "personal", "gateway", { meta: { title: "网关手册", summary: "部署和排查。" }, body: body("网关证书过期时先换证书。") }, { base: pageBase(app, "personal", "gateway"), commit: false });
    expect(await pendingRows(app, "pages")).toBe(1);
    // Until it is made the page is still found by the stretches that stayed as they were.
    expect(await count(app, "embedding is not null")).toBe(first - 1);
    await embedAll(app);
    expect(seen.slice(first)).toEqual([expect.stringContaining("证书过期")]);
    app.db.close();
  });

  it("改链的段落等复算，整批回滚和连续换址都保留每一页自己的向量", async () => {
    const app = await setup();
    const save = (slug: string, title: string, body: string) =>
      writePage(app, "personal", slug, { meta: { title }, body }, { commit: false });
    await save("guide", "使用须知", "请查看[手册](./details.md)。");
    await save("details", "网关手册", "网关证书过期时先换证书。");
    await embedAll(app);
    const vectors = async () => (await all<{ item: string; part: string; embedding: Uint8Array | null }>(app.db,
      "select item, part, embedding from search_rows order by item, id")).map(v => [v.item, v.part, Buffer.from(v.embedding ?? []).toString("hex")]);
    const original = await vectors();
    expect(original.map(v => v.slice(0, 2))).toEqual([["personal/details", "title"], ["personal/details", "body"], ["personal/guide", "title"], ["personal/guide", "body"]]);
    const [title, gateway, guide] = original.map(v => v[2]);
    expect(gateway).not.toBe(guide);
    const move = () => movePages(app, "personal", [{ from: "guide", to: "details" }, { from: "details", to: "docs/gateway" }]);
    await expect(tx(app.db, async () => { await move(); throw Error("回滚换址"); })).rejects.toThrow("回滚换址");
    expect(await vectors()).toEqual(original);
    expect(await pendingRows(app, "pages")).toBe(0);
    await move();
    expect(await vectors()).toEqual([
      ["personal/details", "title", guide], ["personal/details", "body", ""],
      ["personal/docs/gateway", "title", title], ["personal/docs/gateway", "body", gateway],
    ]);
    expect(await pendingRows(app, "pages")).toBe(1);
    seen.length = 0;
    await embedAll(app);
    expect(seen).toEqual([expect.stringContaining("docs/gateway.md")]);
    expect(await pendingRows(app, "pages")).toBe(0);
    app.db.close();
  });

  it("stays inside the spaces asked for, and goes with the page", async () => {
    const app = await setup();
    await createSpace(app, { id: "elsewhere", name: "项目 B", kind: "project" });
    await writePage(app, "elsewhere", "gateway", { meta: { title: "网关手册" }, body: "网关证书过期时先换证书。" }, { commit: false });
    await writePage(app, "personal", "notes", { meta: { title: "随手记" }, body: "网关证书过期时先换证书。" }, { commit: false });
    await embedAll(app);
    const found = async (spaces?: string[]) => (await search(app, "为什么连不上网关", { userId: "owner", only: ["pages"], spaces })).filter((h) => h.via.includes("页面语义")).map((h) => h.id).sort();
    expect(await found()).toEqual(["elsewhere/gateway", "personal/notes"]);
    expect(await found(["personal"])).toEqual(["personal/notes"]);
    const before = seen.length;
    await movePages(app, "personal", [{ from: "notes", to: "notes/gateway" }]);
    expect(await pendingRows(app, "pages")).toBe(0);
    expect(seen).toHaveLength(before);
    expect(await found()).toEqual(["elsewhere/gateway", "personal/notes/gateway"]);
    await embedAll(app);
    expect(await found(["personal"])).toEqual(["personal/notes/gateway"]);
    await deletePage(app, "personal", "notes/gateway");
    expect(await all(app.db, "select distinct item from search_rows")).toEqual([{ item: "elsewhere/gateway" }]);
    expect(await found(["personal"])).toEqual([]);
    app.db.close();
  });
});
