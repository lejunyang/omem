import { afterEach, describe, expect, it } from "vitest";
import { testApp } from "../../helpers.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { writePage, deletePage, movePages } from "../../../src/context/wiki/store.ts";
import { remember, supersede } from "../../../src/context/memory/store.ts";
import { embedPendingAsks, embedPendingMemories, resetEmbedder, setEmbedderForTests } from "../../../src/context/search/vectors/embeddings.ts";
import { replaceIndex, vectorCounts } from "../../../src/context/search/vectors/embedding-index.ts";
import { search } from "../../../src/context/search/search.ts";
import { nearMemories } from "../../../src/context/memory/passive.ts";
import { lessonIdsForTask } from "../../../src/kernel/agent/run/runner.ts";
import { createSpace } from "../../../src/core/spaces.ts";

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
afterEach(resetEmbedder);

describe("question vectors", () => {
  it("embeds questions individually, returns owners once, and identifies the matching question", async () => {
    const app = await setup();
    const p = await writePage(app, "personal", "guide", { meta: { title: "服务声明", asks: [ask, "按钮失效怎么办"] }, body: "核对协议版本" }, { commit: false });
    const m = await remember(app, { spaceId: "personal", kind: "fact", content: "核对服务路由", asks: [ask] });
    expect(await embedPendingAsks(app, 2)).toBe(2);
    expect(await embedPendingAsks(app, 2)).toBe(1);
    await embedPendingMemories(app);
    const hits = await search(app, "点击没动静", { userId: "owner", types: ["page", "memory"] });
    expect(hits.map(h => h.id).sort()).toEqual([p.id, m.id].sort());
    expect(hits.every(h => h.matchedAsk === ask && h.via.includes("问法语义"))).toBe(true);
    const lexical = await search(app, ask, { userId: "owner", types: ["page", "memory"] });
    expect(lexical).toHaveLength(2);
    expect(lexical.every(h => h.matchedAsk === ask)).toBe(true);
    app.db.close();
  });

  it("takes the memory's best score, including an ask when the body vector is not ready", async () => {
    const app = await setup();
    const m = await remember(app, { spaceId: "personal", kind: "experience", content: "核对协议版本", asks: [ask], createdBy: "user" });
    await embedPendingAsks(app);
    const input = { text: "点击没动静", spaces: ["personal"], threshold: 0.55, limit: 8 };
    expect((await nearMemories(app, input)).map(h => [h.memory.id, h.score, h.matchedAsk])).toEqual([[m.id, 1, ask]]);
    await embedPendingMemories(app);
    expect((await nearMemories(app, input)).map(h => h.memory.id)).toEqual([m.id]);
    const told = (task: string) => lessonIdsForTask(app, { userId: "owner", role: "assistant", spaceId: "personal", task });
    expect(await told("点击没动静")).toContain(m.id);
    // A long task is no question: one question of it being close is not enough, its own text has to be.
    expect(await told(`点击没动静。${"按约定整理本周的发布记录。".repeat(20)}`)).not.toContain(m.id);
    const ownWins = await nearMemories(app, { ...input, text: "协议版本校验" });
    expect(ownWins[0].score).toBe(1);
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
    while (await embedPendingAsks(app)) {}
    expect(await nearMemories(app, { text: "点击没动静", spaces: ["personal"], threshold: 0.55, limit: 8, spec: null, userId: "owner", vettedLessons: true })).toEqual([]);
    expect(await search(app, "点击没动静", { userId: "owner", types: ["page", "memory"], spaces: [] })).toEqual([]);
    expect((await search(app, "点击没动静", { userId: "owner", types: ["memory"], spaces: ["personal"] })).every(h => h.spaceId === "personal")).toBe(true);
    app.db.close();
  });

  it("invalidates removed questions, moved/deleted pages and inactive memory versions", async () => {
    const app = await setup();
    await writePage(app, "personal", "guide", { meta: { title: "服务声明", asks: [ask] }, body: "核对协议版本" });
    await embedPendingAsks(app);
    await movePages(app, "personal", [{ from: "guide", to: "guides/protocol" }]);
    expect(await all(app.db, "select target_id from ask_vectors")).toEqual([{ target_id: "personal/guides/protocol" }]);
    await embedPendingAsks(app);
    await deletePage(app, "personal", "guides/protocol");
    expect(await all(app.db, "select id from ask_vectors")).toEqual([]);
    const m = await remember(app, { spaceId: "personal", kind: "fact", content: "旧结论", asks: [ask] });
    await embedPendingAsks(app);
    const next = await supersede(app, m.id, { content: "新结论" });
    await embedPendingAsks(app);
    expect((await search(app, "点击没动静", { userId: "owner", types: ["memory"] })).map(h => h.id)).toEqual([next.id]);
    expect((await search(app, "点击没动静", { userId: "owner", types: ["memory"], includeHistory: true }))).toHaveLength(2);
    app.db.close();
  });

  it("clears and rebuilds question vectors together with the selected model, and skips embedding when disabled", async () => {
    const app = await setup();
    await remember(app, { spaceId: "personal", kind: "fact", content: "核对协议版本", asks: [ask] });
    await embedPendingAsks(app);
    await embedPendingMemories(app);
    expect((await vectorCounts(app)).clear).toBe(2);
    await replaceIndex(app, embedder.id);
    expect((await one<{ n: number }>(app.db, "select count(*) n from ask_vectors where embedding is not null"))!.n).toBe(0);
    expect(await embedPendingAsks(app)).toBe(1);
    app.config.embeddings.provider = "none";
    // Production has no injected embedder; the disabled provider bypasses all encoding.
    resetEmbedder();
    expect(await embedPendingAsks(app)).toBe(0);
    expect((await search(app, ask, { userId: "owner", types: ["memory"] }))[0].matchedAsk).toBe(ask);
    app.db.close();
  });

  it("without questions keeps the pages' results and scores, and lets memories gain only what their own text is worth", async () => {
    const app = await setup();
    for (let i = 0; i < 5; i++) {
      await writePage(app, "personal", `p${i}`, { meta: { title: `服务协议${i}` }, body: `校验版本${i}` }, { commit: false });
      await remember(app, { spaceId: "personal", kind: "fact", subject: `服务协议${i}`, content: `校验版本${i}` });
    }
    const find = () => search(app, "服务协议 校验版本", { userId: "owner", types: ["page", "memory"] });
    const before = await find();
    await embedPendingMemories(app);
    expect(await embedPendingAsks(app)).toBe(0);
    const after = await find();
    // Original RRF used one page list and one memory list with identical rank weights.
    expect(before.map(h => h.score)).toEqual([0, 0, 1, 1, 2, 2, 3, 3, 4, 4].map(rank => 1 / (61 + rank)));
    expect(after.filter(h => h.type === "page")).toEqual(before.filter(h => h.type === "page"));
    const memories = (hits: typeof after) => hits.filter(h => h.type === "memory");
    expect(memories(after).map(h => h.via)).toEqual(Array(5).fill(["记忆", "记忆语义"]));
    // The same five once more, in a list of the same weight.
    const worth = (hits: typeof after) => memories(hits).reduce((sum, h) => sum + h.score, 0);
    expect(worth(after)).toBeCloseTo(2 * worth(before), 10);
    expect([...before, ...after].some(h => "matchedAsk" in h)).toBe(false);
    const old = (await all<{ id: string; embedding: Uint8Array }>(app.db, "select id,embedding from memories where status='active' and embedding is not null")).map(r => ({ id: r.id, score: 1 }));
    expect((await nearMemories(app, { text: "协议版本校验", spaces: null, threshold: 0.5, limit: 8 })).map(h => ({ id: h.memory.id, score: h.score }))).toEqual(old);
    app.db.close();
  });
});
