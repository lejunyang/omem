import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run, tx } from "../../../../src/core/db.ts";
import * as db from "../../../../src/core/db.ts";
import { saveReqs } from "../../../../src/context/items/work/requirements.ts";
import { remember, retract, supersede, updateMemoryText } from "../../../../src/context/memory/store.ts";
import { rowKind } from "../../../../src/context/search/rows/kinds.ts";
import { type NearQuery, scanRows } from "../../../../src/context/search/rows/near.ts";
import { anyRows, reconcileRows, ROW_CHARS } from "../../../../src/context/search/rows/store.ts";
import { search } from "../../../../src/context/search/search.ts";
import { embedPendingRows, resetEmbedder, setEmbedderForTests } from "../../../../src/context/search/vectors/embeddings.ts";
import { deletePage, movePages, pageBase, writePage } from "../../../../src/context/wiki/store.ts";
import { queryPlan, sqlitePlan } from "../../../db-backends.ts";
import { testApp } from "../../../helpers.ts";
import { waiting } from "../vectors/backlog.ts";

// 说的是同一件事的两种说法落在同一个方向，其余都在另一个方向。
const meaning = (t: string) => new Float32Array(/证书过期|连不上网关/.test(t) ? [1, 0] : [0, 1]);
const seen: string[] = [];
async function setup() {
  const app = await testApp();
  app.config.embeddings.provider = "local";
  app.config.rerank.enabled = false;
  setEmbedderForTests({ id: "test:rows", embed: async (texts, kind) => { if (kind === "passage") seen.push(...texts); return texts.map(meaning); } });
  seen.length = 0;
  return app;
}
afterEach(resetEmbedder);

const embedAll = async (app: App) => { while (await embedPendingRows(app)) { /* 一批一批 */ } };
const rows = (app: App, item: string) => all<{ kind: string; part: string; live: number; title: string; text: string; ready: number }>(app.db,
  "select kind, part, live, title, text, embedding is not null ready from search_rows where item = ? order by id", item);
const ids = async (app: App, q: string, more = {}) => (await search(app, q, { userId: "owner", only: ["pages", "memory"], ...more })).map(h => h.id);
const page = (app: App, slug: string, title: string, body: string, asks: string[] = []) => writePage(app, "personal", slug, { meta: { title, summary: "一句话摘要。", asks }, body }, { commit: false });

describe("一份索引：内容的行", () => {
  it("写完马上能按关键词搜到，向量补上以后按意思也搜得到", async () => {
    const app = await setup();
    const p = await page(app, "gateway", "网关手册", "网关证书过期时先换证书。", ["网关怎么换证书"]);
    const m = await remember(app, { spaceId: "personal", kind: "fact", subject: "网关", content: "证书过期那次是时钟不准", tags: ["运维"] });
    expect(await rows(app, p.id)).toMatchObject([{ kind: "pages", part: "title", text: "一句话摘要。" }, { part: "body", ready: 0 }, { part: "ask", text: "网关怎么换证书" }]);
    expect((await ids(app, "证书")).sort()).toEqual([m.id, p.id].sort());
    // 标签也能碰到，但不显示，也不进向量。
    expect(await ids(app, "运维")).toEqual([m.id]);
    expect(await ids(app, "连不上网关")).not.toContain("x");
    await embedAll(app);
    expect(await waiting(app, "search_rows")).toBe(0);
    expect(seen).toContain("网关手册\n网关证书过期时先换证书。");
    expect(seen).toContain("网关怎么换证书");
    expect(seen.some(t => t.includes("运维"))).toBe(false);
    const hits = await search(app, "为什么总是连不上网关", { userId: "owner", only: ["pages", "memory"] });
    expect(hits.find(h => h.id === p.id)?.via).toContain("页面语义");
    expect(hits.find(h => h.id === m.id)?.via).toContain("记忆语义");
    app.db.close();
  });

  it("只给变了的那几行重算向量，问法跟着新标题走", async () => {
    const app = await setup();
    const long = (word: string) => Array.from({ length: 60 }, (_, i) => `${word}的第 ${i} 条说明，写给第一次接手的人看。`).join("\n");
    const body = (last: string) => `## 部署\n${long("部署")}\n## 排查\n${last}`;
    await page(app, "gateway", "网关手册", body("先看日志。"), ["网关怎么换证书"]);
    await embedAll(app);
    const save = (title: string, last: string) => writePage(app, "personal", "gateway", { meta: { title, summary: "一句话摘要。", asks: ["网关怎么换证书"] }, body: body(last) }, { base: pageBase(app, "personal", "gateway"), commit: false });
    seen.length = 0;
    await save("网关手册", "网关证书过期时先换证书。");
    expect(await waiting(app, "search_rows")).toBe(1);
    await embedAll(app);
    expect(seen).toEqual([expect.stringContaining("证书过期")]);
    seen.length = 0;
    await save("接入层手册", "网关证书过期时先换证书。");
    // 标题进了每一段的向量，问法的没有。
    expect((await rows(app, "personal/gateway")).filter(r => r.ready)).toMatchObject([{ part: "ask", title: "接入层手册" }]);
    expect(await ids(app, "接入层")).toEqual(["personal/gateway"]);
    app.db.close();
  });

  it("换目录留着向量，删掉就搜不到，子类写在行上", async () => {
    const app = await setup();
    await page(app, "gateway", "网关手册", "网关证书过期时先换证书。");
    await embedAll(app);
    await expect(tx(app.db, async () => { await movePages(app, "personal", [{ from: "gateway", to: "people/gateway" }]); throw Error("回滚"); })).rejects.toThrow("回滚");
    expect(await rows(app, "personal/gateway")).toHaveLength(2);
    await movePages(app, "personal", [{ from: "gateway", to: "people/gateway" }]);
    expect(await rows(app, "personal/gateway")).toEqual([]);
    expect(await rows(app, "personal/people/gateway")).toMatchObject([{ kind: "people", ready: 1 }, { kind: "people", ready: 1 }]);
    expect(await ids(app, "连不上网关")).toEqual(["personal/people/gateway"]);
    await deletePage(app, "personal", "people/gateway");
    expect(await all(app.db, "select id from search_rows")).toEqual([]);
    expect(await ids(app, "证书")).toEqual([]);
    app.db.close();
  });

  it("需求点也按意思搜得到，标题是树里的路径，上级改名跟着变；测试点不收", async () => {
    const app = await setup();
    const save = (ops: Parameters<typeof saveReqs>[1]) => saveReqs(app, ops, { by: "user", label: "本人" }, { canRead: () => {}, canWrite: () => {}, defaultSpace: "personal" });
    const { keys } = await save([
      { op: "add", key: "root", kind: "system", title: "接入层" },
      { op: "add", key: "cert", parent: "$root", kind: "feature", title: "换证书", body: "证书过期时先换新的。" },
      { op: "add", key: "case", parent: "$cert", kind: "test", title: "过期前一天", body: "证书过期前提醒。" },
    ]);
    expect(await rows(app, keys.cert)).toMatchObject([{ kind: "requirements", part: "body", title: "接入层 / 换证书", text: "证书过期时先换新的。", ready: 0 }]);
    expect(await rows(app, keys.case)).toEqual([]);
    const find = async (q: string) => (await search(app, q, { userId: "owner", only: ["requirements"] })).map(h => [h.id, h.via]);
    expect(await find("怎么连不上网关")).toEqual([]);
    await embedAll(app);
    expect((await find("怎么连不上网关"))[0]).toEqual([keys.cert, ["需求点语义"]]);
    await save([{ op: "edit", id: keys.root, change: "correct", title: "网络入口" }]);
    expect(await rows(app, keys.cert)).toMatchObject([{ title: "网络入口 / 换证书", ready: 0 }]);
    expect((await find("网络入口")).map(h => h[0]).sort()).toEqual([keys.root, keys.cert].sort());
    await save([{ op: "delete", id: keys.cert, change: "correct" }]);
    expect(await rows(app, keys.cert)).toEqual([]);
    app.db.close();
  });

  it("不再有效的记忆退出普通检索，含历史时还在", async () => {
    const app = await setup();
    const old = await remember(app, { spaceId: "personal", kind: "fact", content: "证书过期后找值班换" });
    const next = await supersede(app, old.id, { content: "证书过期后自动续期" });
    await embedAll(app);
    expect(await ids(app, "证书过期")).toEqual([next.id]);
    expect((await ids(app, "证书过期", { includeHistory: true })).sort()).toEqual([old.id, next.id].sort());
    await retract(app, next.id);
    expect(await ids(app, "证书过期")).toEqual([]);
    expect(await ids(app, "连不上网关")).toEqual([]);
    app.db.close();
  });

  it("按意思找、问有没有，都只碰这几类、这几个空间的行，别的种类再多也不拖慢", async () => {
    const app = await setup();
    const memory = await remember(app, { spaceId: "personal", kind: "fact", content: "证书过期那次是时钟不准", createdBy: "user" });
    await embedAll(app);
    const lanes = [{ kinds: ["memory"], parts: ["body"] as const, limit: 3 }], sent: [string, unknown[]][] = [];
    for (const name of ["iterate", "one"] as const) {
      const real = db[name] as (...args: unknown[]) => never;
      vi.spyOn(db, name).mockImplementation(((on: unknown, sql: string, ...params: unknown[]) => { sent.push([sql, params]); return real(on, sql, ...params); }) as never);
    }
    const plan = async (go: () => Promise<unknown>, index: string) => {
      sent.length = 0;
      await go();
      const [sql, params] = sent[0], { sqlite } = await queryPlan(app.db, sql, params as never, [index]);
      return sqlite?.split("\n").filter((step) => step.includes("search_rows"));
    };
    const near = (o: Partial<NearQuery> = {}) => async () => expect((await scanRows(app.db, new Float32Array([1, 0]), { lanes, ...o }))[0].map((h) => h.item)).toEqual([memory.id]);
    const byId = "SEARCH search_rows USING INTEGER PRIMARY KEY (rowid=?)", embedded = "SEARCH search_rows USING INDEX search_rows_embedded";
    try {
      const all = await plan(near(), "search_rows_embedded"), here = await plan(near({ spaces: ["personal"] }), "search_rows_embedded");
      const named = await plan(near({ among: { sql: "select id from memories", params: [] } }), "search_rows_item");
      const any = await plan(async () => expect(await anyRows(app, ["memory"], ["body"])).toBe(true), "search_rows_embedded");
      if (all) expect({ all, here, named, any }).toEqual({
        all: [byId, `${embedded} (kind=?)`], here: [byId, `${embedded} (kind=? AND space_id=?)`],
        named: ["SEARCH search_rows USING INDEX search_rows_item (kind=? AND item=?)"], any: [`${embedded} (kind=?)`],
      });
    } finally { vi.restoreAllMocks(); }
  });

  it("没经过登记的改动由对账补上", async () => {
    const app = await setup();
    const p = await page(app, "gateway", "网关手册", "网关证书过期时先换证书。");
    const [a, b] = [await remember(app, { spaceId: "personal", kind: "fact", content: "退款三天到账" }), await remember(app, { spaceId: "personal", kind: "fact", content: "发货走顺丰" })];
    expect(await reconcileRows(app)).toBe(0);
    await embedAll(app);
    await run(app.db, "update memories set content = '退款五天到账', updated_at = '2030-01-01T00:00:00.000Z' where id = ?", a.id);
    await run(app.db, "delete from memories where id = ?", b.id);
    await run(app.db, "delete from search_rows where item = ?", p.id);
    expect(await reconcileRows(app)).toBe(3);
    expect(await rows(app, a.id)).toMatchObject([{ text: "退款五天到账", ready: 0 }]);
    expect(await rows(app, b.id)).toEqual([]);
    expect(await ids(app, "五天")).toEqual([a.id]);
    expect(await ids(app, "证书")).toEqual([p.id]);
    expect(await reconcileRows(app)).toBe(0);
    app.db.close();
  });

  it("对账时画像不翻材料的正文，产出的问法从产出连过去，不把材料挨份过一遍", async () => {
    const app = await setup(), plan = async (kind: string) => (await sqlitePlan(app.db, rowKind(kind).versions))?.filter(step => /\b[psfo]\b/.test(step));
    const [profiles, products] = [await plan("profiles"), await plan("sources")];
    if (profiles) expect([profiles.at(-1), products![0]]).toEqual([expect.stringContaining("SEARCH o USING COVERING INDEX sources_space_visibility (space_id=? AND deleted_at=? AND kind=? AND visibility=? AND id=?)"), "SCAN p"]);
    app.db.close();
  });

  it("太长的一段拆成几行，字一个不丢，结果里还是一条", async () => {
    const app = await setup();
    const words = Array.from({ length: 900 }, (_, i) => `第${i}句`).join("。");
    const m = await remember(app, { spaceId: "personal", kind: "fact", subject: "长记忆", content: `${words}。最后说证书过期` });
    const body = (await rows(app, m.id)).filter(r => r.part === "body");
    expect(body.length).toBeGreaterThan(1);
    expect(body.every(r => r.text.length <= ROW_CHARS)).toBe(true);
    expect(body.map(r => r.text).join("")).toBe(`${words}。最后说证书过期`);
    expect(await ids(app, "证书过期")).toEqual([m.id]);
    await updateMemoryText(app, m.id, { content: "短了" });
    expect((await one<{ n: number }>(app.db, "select count(*) n from search_rows where item = ?", m.id))!.n).toBe(1);
    app.db.close();
  });
});
