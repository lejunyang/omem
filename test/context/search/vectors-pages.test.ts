import { afterEach, describe, expect, it } from "vitest";
import { all, one, tx } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { search } from "../../../src/context/search/search.ts";
import { embedPendingPages, resetEmbedder, setEmbedderForTests } from "../../../src/context/search/vectors/embeddings.ts";
import { vectorCounts } from "../../../src/context/search/vectors/embedding-index.ts";
import { pageSections, pendingPages } from "../../../src/context/search/vectors/page-vectors.ts";
import { pageBase, deletePage, movePages, writePage } from "../../../src/context/wiki/store.ts";
import { testApp } from "../../helpers.ts";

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
afterEach(resetEmbedder);

describe("page vectors", () => {
  it("cuts a page at its headings and keeps the lines of every stretch", () => {
    const body = ["开头一段。", "", "## 部署", filler("部署"), "## 排查", "网关证书过期时先换证书。", "```", "# 不是标题", "```"].join("\n");
    const parts = pageSections("网关手册", "怎么部署和排查网关。", body), lines = body.split("\n");
    expect(parts[0]).toMatchObject({ from: 0, text: "网关手册\n怎么部署和排查网关。" });
    expect(parts.slice(1).every((p) => p.text.startsWith("网关手册\n") && p.text.length < 1600)).toBe(true);
    // Every line once, in order.
    expect(parts.slice(1).flatMap((p) => lines.slice(p.from - 1, p.to))).toEqual(lines);
    expect(parts.at(-1)).toMatchObject({ heading: "排查", to: lines.length });
    expect(parts.at(-1)!.text).toContain("证书过期");
    // An address of a material says nothing about what the passage is about.
    expect(pageSections("网关手册", "", "先换证书。[记录](src:abc123#L1-L4)")[1].text).toBe("网关手册\n先换证书。[记录]");
  });

  it("finds a page by what one stretch of its body says, and shows that stretch", async () => {
    const app = await setup();
    const page = await writePage(app, "personal", "gateway", { meta: { title: "网关手册", summary: "部署和排查。" }, body: `## 部署\n${filler("部署")}\n## 排查\n网关证书过期时先换证书，再重启。` }, { commit: false });
    await writePage(app, "personal", "other", { meta: { title: "报销", summary: "怎么报销。" }, body: filler("报销") }, { commit: false });
    expect(await pendingPages(app)).toBe(2);
    expect((await vectorCounts(app)).pending).toBeGreaterThanOrEqual(2);
    while (await embedPendingPages(app)) {}
    expect(await pendingPages(app)).toBe(0);
    const [hit] = await search(app, "为什么连不上网关", { userId: "owner", types: ["page"] });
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
    while (await embedPendingPages(app)) {}
    const first = seen.length;
    expect(first).toBeGreaterThanOrEqual(3);
    await writePage(app, "personal", "gateway", { meta: { title: "网关手册", summary: "部署和排查。" }, body: body("网关证书过期时先换证书。") }, { base: pageBase(app, "personal", "gateway"), commit: false });
    expect(await pendingPages(app)).toBe(1);
    // Until it is made again the page is still found by what it said before.
    expect((await one<{ n: number }>(app.db, "select count(*) n from page_vectors"))!.n).toBe(1);
    while (await embedPendingPages(app)) {}
    expect(seen.slice(first)).toEqual([expect.stringContaining("证书过期")]);
    app.db.close();
  });

  it("改链的段落等复算，整批回滚和连续换址都保留每一页自己的向量", async () => {
    const app = await setup();
    const save = (slug: string, title: string, body: string) =>
      writePage(app, "personal", slug, { meta: { title }, body }, { commit: false });
    await save("guide", "使用须知", "请查看[手册](./details.md)。");
    await save("details", "网关手册", "网关证书过期时先换证书。");
    while (await embedPendingPages(app)) {}
    const vectors = async () => (await all<{ page_id: string; sections: string }>(app.db,
      "select page_id, sections from page_vectors order by page_id")).map(v => [v.page_id, v.sections]);
    const original = await vectors();
    expect(original).toHaveLength(2);
    const move = () => movePages(app, "personal", [{ from: "guide", to: "details" }, { from: "details", to: "docs/gateway" }]);
    await expect(tx(app.db, async () => { await move(); throw Error("回滚换址"); })).rejects.toThrow("回滚换址");
    expect(await vectors()).toEqual(original);
    expect(await pendingPages(app)).toBe(0);
    await move();
    expect(await vectors()).toEqual([["personal/details", original[1][1]], ["personal/docs/gateway", original[0][1]]]);
    expect(await pendingPages(app)).toBe(1);
    seen.length = 0;
    while (await embedPendingPages(app)) {}
    expect(seen).toEqual([expect.stringContaining("docs/gateway.md")]);
    expect(await pendingPages(app)).toBe(0);
    app.db.close();
  });

  it("stays inside the spaces asked for, and goes with the page", async () => {
    const app = await setup();
    await createSpace(app, { id: "elsewhere", name: "项目 B", kind: "project" });
    await writePage(app, "elsewhere", "gateway", { meta: { title: "网关手册" }, body: "网关证书过期时先换证书。" }, { commit: false });
    await writePage(app, "personal", "notes", { meta: { title: "随手记" }, body: "网关证书过期时先换证书。" }, { commit: false });
    while (await embedPendingPages(app)) {}
    const found = async (spaces?: string[]) => (await search(app, "为什么连不上网关", { userId: "owner", types: ["page"], spaces })).filter((h) => h.via.includes("页面语义")).map((h) => h.id).sort();
    expect(await found()).toEqual(["elsewhere/gateway", "personal/notes"]);
    expect(await found(["personal"])).toEqual(["personal/notes"]);
    const before = seen.length;
    await movePages(app, "personal", [{ from: "notes", to: "notes/gateway" }]);
    expect(await pendingPages(app)).toBe(0);
    expect(seen).toHaveLength(before);
    expect(await found()).toEqual(["elsewhere/gateway", "personal/notes/gateway"]);
    while (await embedPendingPages(app)) {}
    expect(await found(["personal"])).toEqual(["personal/notes/gateway"]);
    await deletePage(app, "personal", "notes/gateway");
    expect((await all<{ page_id: string }>(app.db, "select page_id from page_vectors")).map((r) => r.page_id)).toEqual(["elsewhere/gateway"]);
    expect(await found(["personal"])).toEqual([]);
    app.db.close();
  });
});
