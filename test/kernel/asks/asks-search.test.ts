import { afterEach, describe, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { all, one } from "../../../src/core/db.ts";
import { writePage, deletePage, movePages } from "../../../src/context/wiki/store.ts";
import { remember, supersede } from "../../../src/context/memory/store.ts";
import { embedPendingRows, resetEmbedder, setEmbedderForTests } from "../../../src/context/search/vectors/embeddings.ts";
import { replaceIndex, vectorCounts } from "../../../src/context/search/vectors/embedding-index.ts";
import { search } from "../../../src/context/search/search.ts";
import { nearMemories } from "../../../src/context/memory/passive.ts";
import { lessonIdsForTask } from "../../../src/kernel/agent/run/runner.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { waiting } from "../../context/search/vectors/backlog.ts";

type App = Awaited<ReturnType<typeof testApp>>;
const ask = "按钮按下毫无反应";
// Synonyms share an axis; body text occupies an orthogonal axis.
const embedder = { id: "test:questions", async embed(texts: string[]) { return texts.map(t => new Float32Array(t.includes("失效") ? [0.8, 0.6] : t.includes("按钮") || t.includes("点击没动静") ? [1, 0] : [0, 1])); } };
async function setup() {
  const app = await testApp();
  app.config.embeddings.provider = "local";
  app.config.rerank.enabled = false;
  setEmbedderForTests(embedder);
  return app;
}
const embedAll = async (app: App) => { while (await embedPendingRows(app)) { /* a batch at a time */ } };
const questions = (app: App) => all<{ item: string; text: string }>(app.db, "select item,text from search_rows where part='ask' order by id");
afterEach(resetEmbedder);

describe("question vectors", () => {
  it("embeds questions individually, returns owners once, and identifies the matching question", async () => {
    const app = await setup();
    const p = await writePage(app, "personal", "guide", { meta: { title: "服务声明", asks: [ask, "按钮失效怎么办"] }, body: "核对协议版本" }, { commit: false });
    const m = await remember(app, { spaceId: "personal", kind: "fact", content: "核对服务路由", asks: [ask] });
    // The page's title, its text and each of its questions; the memory's text and its question.
    expect(await waiting(app, "search_rows")).toBe(6);
    expect(await embedPendingRows(app, 2, ["pages"])).toBe(2);
    expect(await embedPendingRows(app)).toBe(4);
    const hits = await search(app, "点击没动静", { userId: "owner", only: ["pages", "memory"] });
    expect(hits.map(h => h.id).sort()).toEqual([p.id, m.id].sort());
    expect(hits.every(h => h.matchedAsk === ask && h.via.includes("问法语义"))).toBe(true);
    const lexical = await search(app, ask, { userId: "owner", only: ["pages", "memory"] });
    expect(lexical).toHaveLength(2);
    expect(lexical.every(h => h.matchedAsk === ask)).toBe(true);
    app.db.close();
  });

  it("counts a page once by its meaning: by its text, or at half weight by a question of its, whichever does better", async () => {
    const app = await setup();
    const asked = await writePage(app, "personal", "asked", { meta: { title: "服务声明", asks: [ask] }, body: "核对协议版本" }, { commit: false });
    const said = await writePage(app, "personal", "said", { meta: { title: "按钮手册" }, body: "按钮的接线" }, { commit: false });
    await embedAll(app);
    const find = async (routes = {}) => (await search(app, "点击没动静", { userId: "owner", only: ["pages"], routes })).map(h => [h.id, h.score, h.via]);
    // By its text the one that says it is first and the other second; by questions there is only the one that has one.
    expect(await find()).toEqual([[said.id, 1 / 61, ["页面语义"]], [asked.id, 1 / 62, ["页面语义", "问法语义"]]]);
    expect(await find({ asks: 2 })).toEqual([[asked.id, 2 / 61, ["页面语义", "问法语义"]], [said.id, 1 / 61, ["页面语义"]]]);
    expect(await find({ asks: 0 })).toEqual([[said.id, 1 / 61, ["页面语义"]], [asked.id, 1 / 62, ["页面语义"]]]);
    expect(await find({ vector: false })).toEqual([[asked.id, 0.5 / 61, ["问法语义"]]]);
    app.db.close();
  });

  it("takes the memory's best score, including an ask when the body vector is not ready", async () => {
    const app = await setup();
    const m = await remember(app, { spaceId: "personal", kind: "experience", content: "核对协议版本", asks: [ask], createdBy: "user" });
    // The newest row first: the question.
    expect(await embedPendingRows(app, 1)).toBe(1);
    expect(await all(app.db, "select part from search_rows where embedding is not null")).toEqual([{ part: "ask" }]);
    const input = { text: "点击没动静", spaces: ["personal"], threshold: 0.55, limit: 8 };
    expect((await nearMemories(app, input)).map(h => [h.memory.id, h.score, h.matchedAsk])).toEqual([[m.id, expect.closeTo(1, 5), ask]]);
    await embedAll(app);
    expect((await nearMemories(app, input)).map(h => h.memory.id)).toEqual([m.id]);
    const told = (task: string) => lessonIdsForTask(app, { userId: "owner", role: "assistant", spaceId: "personal", task });
    expect(await told("点击没动静")).toContain(m.id);
    // A long task is no question: one question of it being close is not enough, its own text has to be.
    expect(await told(`点击没动静。${"按约定整理本周的发布记录。".repeat(20)}`)).not.toContain(m.id);
    const ownWins = await nearMemories(app, { ...input, text: "协议版本校验" });
    expect(ownWins[0].score).toBeCloseTo(1, 5);
    expect(ownWins[0].matchedAsk).toBeUndefined();
    app.db.close();
  });

  it("keeps spaces, owner/profile scope and reviewed lesson gates", async () => {
    const app = await setup();
    await createSpace(app, { id: "elsewhere", name: "另一个项目", kind: "project" });
    await remember(app, { spaceId: "elsewhere", kind: "fact", content: "其他结论", asks: [ask] });
    await remember(app, { spaceId: "personal", kind: "experience", content: "尚未复核的结论", asks: [ask] });
    await remember(app, { spaceId: "personal", kind: "fact", content: "其他档案结论", asks: [ask], agent: "reviewer" });
    await remember(app, { spaceId: "personal", kind: "fact", content: "其他成员结论", asks: [ask], userId: "someone" });
    await embedAll(app);
    expect(await nearMemories(app, { text: "点击没动静", spaces: ["personal"], threshold: 0.55, limit: 8, spec: null, userId: "owner", vettedLessons: true })).toEqual([]);
    expect(await search(app, "点击没动静", { userId: "owner", only: ["pages", "memory"], spaces: [] })).toEqual([]);
    const mine = await search(app, "点击没动静", { userId: "owner", only: ["memory"], spaces: ["personal"] });
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every(h => h.spaceId === "personal")).toBe(true);
    app.db.close();
  });

  it("invalidates removed questions, moved/deleted pages and inactive memory versions", async () => {
    const app = await setup();
    await writePage(app, "personal", "guide", { meta: { title: "服务声明", asks: [ask] }, body: "核对协议版本" });
    await embedAll(app);
    await movePages(app, "personal", [{ from: "guide", to: "guides/protocol" }]);
    expect(await questions(app)).toEqual([{ item: "personal/guides/protocol", text: ask }]);
    await embedAll(app);
    await deletePage(app, "personal", "guides/protocol");
    expect(await all(app.db, "select id from search_rows")).toEqual([]);
    const m = await remember(app, { spaceId: "personal", kind: "fact", content: "旧结论", asks: [ask] });
    await embedAll(app);
    const next = await supersede(app, m.id, { content: "新结论" });
    await embedAll(app);
    expect((await search(app, "点击没动静", { userId: "owner", only: ["memory"] })).map(h => h.id)).toEqual([next.id]);
    expect((await search(app, "点击没动静", { userId: "owner", only: ["memory"], includeHistory: true }))).toHaveLength(2);
    app.db.close();
  });

  it("clears and rebuilds question vectors together with the selected model, and skips embedding when disabled", async () => {
    const app = await setup();
    await remember(app, { spaceId: "personal", kind: "fact", content: "核对协议版本", asks: [ask] });
    await embedAll(app);
    expect((await vectorCounts(app)).clear).toBe(2);
    await replaceIndex(app, embedder.id);
    expect((await one<{ n: number }>(app.db, "select count(*) n from search_rows where embedding is not null"))!.n).toBe(0);
    expect(await embedPendingRows(app, 1)).toBe(1);
    app.config.embeddings.provider = "none";
    // Production has no injected embedder; the disabled provider bypasses all encoding.
    resetEmbedder();
    expect(await waiting(app, "search_rows")).toBe(1);
    expect(await embedPendingRows(app)).toBe(0);
    expect((await search(app, ask, { userId: "owner", only: ["memory"] }))[0].matchedAsk).toBe(ask);
    app.db.close();
  });

  it("ranks what has no questions by its words and by what it says, and names no question", async () => {
    const app = await setup();
    for (let i = 0; i < 5; i++) {
      await writePage(app, "personal", `p${i}`, { meta: { title: `服务协议${i}` }, body: `校验版本${i}` }, { commit: false });
      await remember(app, { spaceId: "personal", kind: "fact", subject: `服务协议${i}`, content: `校验版本${i}` });
    }
    const find = () => search(app, "服务协议 校验版本", { userId: "owner", only: ["pages", "memory"] });
    const words = await find();
    // One list of pages and one of memories, with the same weight by rank.
    expect(words.map(h => h.score)).toEqual([0, 0, 1, 1, 2, 2, 3, 3, 4, 4].map(rank => 1 / (61 + rank)));
    await embedAll(app);
    const both = await find();
    expect(both.map(h => h.id).sort()).toEqual(words.map(h => h.id).sort());
    // Everything is as near as the rest: one list of both kinds, in the order written.
    const written = (await all<{ item: string }>(app.db, "select item from search_rows group by item order by min(id)")).map(r => r.item);
    const before = new Map(words.map(h => [h.id, h.score]));
    for (const h of both) expect(h.score, h.id).toBeCloseTo(before.get(h.id)! + 1 / (61 + written.indexOf(h.id)), 12);
    expect(both.every(h => h.via.length === 2 && h.via[1] === (h.type === "page" ? "页面语义" : "记忆语义"))).toBe(true);
    expect([...words, ...both].some(h => "matchedAsk" in h)).toBe(false);
    const memories = (await all<{ item: string }>(app.db, "select item from search_rows where kind='memory' order by id")).map(r => ({ id: r.item, score: expect.closeTo(1, 5) }));
    expect((await nearMemories(app, { text: "协议版本校验", spaces: null, threshold: 0.5, limit: 8 })).map(h => ({ id: h.memory.id, score: h.score }))).toEqual(memories);
    app.db.close();
  });
});
