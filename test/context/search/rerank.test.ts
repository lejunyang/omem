import { afterEach, describe, expect, it, vi } from "vitest";
import { all } from "../../../src/core/db.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { nearMemories, noteRecallGate, passiveRecall, RERANK_MISSED_GATE, type RecallGate } from "../../../src/context/memory/passive.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { embedPending, embedPendingMemories, setEmbedderForTests } from "../../../src/context/search/vectors/embeddings.ts";
import { rerankScores, rerankStatus, scoreInBatches, setRerankerForTests } from "../../../src/context/search/rerank.ts";
import { search } from "../../../src/context/search/search.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { fakeEmbedder, testApp, rested } from "../../helpers.ts";

afterEach(() => setRerankerForTests(null));

async function library() {
  const app = await testApp();
  for (const [uri, text] of [
    ["a.md", "# 报销\n报销流程：报销单提交后由部门经理审批。"],
    ["b.md", "# 差旅\n报销标准：一线城市住宿每晚 600 元，报销时附发票。"],
    ["c.md", "# 周报\n报销相关的问题统一在周报里汇总。"],
  ]) await upsertSource(app, { spaceId: "personal", kind: "doc", uri, title: uri, text });
  return app;
}

describe("rerank", () => {
  it("reorders the head of the fused list by the reranker and keeps the order when off or failing", async () => {
    const app = await library();
    const fused = (await search(app, "报销", { userId: "owner", types: ["chunk"] })).map((h) => h.uri);
    expect(fused).toHaveLength(3);

    app.config.rerank.enabled = true;
    setRerankerForTests((_q, passages) => passages.map((p) => (p.includes("600 元") ? 0.9 : p.includes("审批") ? 0.5 : 0.1)));
    const hits = await search(app, "报销", { userId: "owner", types: ["chunk"] });
    expect(hits.map((h) => h.uri)).toEqual(["b.md", "a.md", "c.md"]);
    expect(hits[0].rerank).toBe(0.9);
    // The reranker reads the whole chunk with its heading, not the snippet.
    let seen: string[] = [];
    setRerankerForTests((_q, passages) => ((seen = passages), passages.map(() => 0.5)));
    await search(app, "报销", { userId: "owner", types: ["chunk"] });
    expect(seen.some((p) => p.startsWith("差旅\n") && p.includes("附发票"))).toBe(true);

    expect((await search(app, "报销", { userId: "owner", types: ["chunk"], rerank: false })).map((h) => h.uri)).toEqual(fused);
    setRerankerForTests(() => {
      throw new Error("boom");
    });
    const kept = await search(app, "报销", { userId: "owner", types: ["chunk"] });
    expect(kept.map((h) => h.uri)).toEqual(fused);
    expect(kept[0].rerank).toBeUndefined();
  });

  it("puts the ones scored first when there was time for only some, and leaves the others as they were", async () => {
    const app = await library();
    const fused = (await search(app, "报销", { userId: "owner", types: ["chunk"] })).map((h) => h.uri);
    app.config.rerank.enabled = true;
    setRerankerForTests(() => [0.2, 0.7]);
    const hits = await search(app, "报销", { userId: "owner", types: ["chunk"] });
    expect(hits.map((h) => h.uri)).toEqual([fused[1], fused[0], fused[2]]);
    expect(hits.map((h) => h.rerank)).toEqual([0.7, 0.2, undefined]);
  });

  it("returns more than the limit only internally: the first `top` are reranked, then cut", async () => {
    const app = await library();
    app.config.rerank = { ...app.config.rerank, enabled: true, top: 5 };
    setRerankerForTests((_q, passages) => passages.map((p) => (p.includes("周报") ? 0.99 : 0.2)));
    const hits = await search(app, "报销", { userId: "owner", types: ["chunk"], limit: 1 });
    expect(hits.map((h) => h.uri)).toEqual(["c.md"]);
  });

  it("is off by default and reports its state", async () => {
    const app = await library();
    expect(await rerankScores(app, "报销", [{ id: "a", text: "a", type: "page", spaceId: "personal" }], { userId: "owner" })).toEqual({ scores: null, provider: null });
    expect(rerankStatus(app)).toMatchObject({ enabled: false });
  });

  it("gates passive recall on the reranker's relevance, falling back to the cosine gate", async () => {
    const app = await testApp();
    app.config.embeddings.provider = "local";
    setEmbedderForTests(fakeEmbedder());
    const deploy = (await remember(app, { spaceId: "personal", kind: "fact", content: "项目 A 每周二下午发布，发布前要先跑回归测试。" })).id;
    const near = (await remember(app, { spaceId: "personal", kind: "fact", content: "项目 A 每周二下午开周会。" })).id;
    await embedPending(app);
    while (await embedPendingMemories(app)) {}
    const ask = { text: "项目 A 周二发布前要做什么？", spaces: ["personal"], userId: "owner", threshold: 0.5 };
    const cosine = (await passiveRecall(app, ask)).map((h) => h.memory.id);
    expect(cosine).toContain(deploy);

    app.config.rerank = { ...app.config.rerank, enabled: true, passiveThreshold: 0.5 };
    app.config.memory.passive.rerank = true;
    setRerankerForTests((_q, passages) => passages.map((p) => (p.includes("回归测试") ? 0.8 : 0.1)));
    const hits = await passiveRecall(app, ask);
    expect(hits.map((h) => h.memory.id)).toEqual([deploy]);
    expect(hits[0].score).toBe(0.8);
    expect(hits.map((h) => h.memory.id)).not.toContain(near);

    // No scores in time: only what is a good deal closer than the usual gate comes, or nothing.
    const gates: RecallGate[] = [];
    const missed = async (threshold = 0.5) => (await passiveRecall(app, { ...ask, threshold, trace: (t) => gates.push(t) })).map((h) => h.memory.id);
    setRerankerForTests(() => {
      throw new Error("boom");
    });
    const scored = (await nearMemories(app, { ...ask, threshold: 0, limit: 20 }));
    expect(await missed()).toEqual(scored.filter((h) => h.score >= RERANK_MISSED_GATE).map((h) => h.memory.id));
    expect(cosine.length).toBeGreaterThan(scored.filter((h) => h.score >= RERANK_MISSED_GATE).length);
    // A stricter gate of the owner's own still counts.
    expect(await missed(0.99)).toEqual([]);
    expect(gates).toEqual([
      expect.objectContaining({ gate: "missed", candidates: 2, scored: 0 }),
      expect.objectContaining({ gate: "missed", scored: 0, carried: 0 }),
    ]);
  });

  it("carries only what the reranker got to, the closest first, and keeps with the run how it was decided", async () => {
    const app = await testApp();
    app.config.embeddings.provider = "local";
    setEmbedderForTests(fakeEmbedder());
    const close = (await remember(app, { spaceId: "personal", kind: "fact", content: "项目 A 每周二下午发布，发布前要先跑回归测试。" })).id;
    const further = (await remember(app, { spaceId: "personal", kind: "fact", content: "项目 A 每周二下午开周会。" })).id;
    await embedPending(app);
    while (await embedPendingMemories(app)) {}
    app.config.rerank = { ...app.config.rerank, enabled: true, passiveThreshold: 0.5 };
    app.config.memory.passive.rerank = true;
    const run = await createRun(app, { kind: "ask", spaceId: "personal", title: "问发布", userId: "owner" });
    const ask = { text: "项目 A 周二发布前要做什么？", spaces: ["personal"], userId: "owner", trace: (t: RecallGate) => noteRecallGate(app, run.id, "turn", t) };
    const before = rerankStatus(app).passive;

    setRerankerForTests((_q, passages) => passages.map(() => 0.9));
    expect((await passiveRecall(app, ask)).map((h) => h.memory.id)).toEqual([close, further]);
    setRerankerForTests(() => [0.9]);
    expect((await passiveRecall(app, ask)).map((h) => h.memory.id)).toEqual([close]);
    setRerankerForTests(() => null);
    await passiveRecall(app, ask);
    await rested();

    const events = (await all<{ data: string }>(app.db, "select data from run_events where run_id = ? and type = 'memories' order by seq", run.id)).map((e) => JSON.parse(e.data));
    expect(events).toEqual([
      expect.objectContaining({ about: "turn", gate: "rerank", candidates: 2, scored: 2, carried: 2 }),
      expect.objectContaining({ about: "turn", gate: "partial", candidates: 2, scored: 1, carried: 1 }),
      expect.objectContaining({ about: "turn", gate: "missed", candidates: 2, scored: 0 }),
    ]);
    const after = rerankStatus(app).passive;
    expect([after.turns - before.turns, after.partial - before.partial, after.missed - before.missed]).toEqual([3, 1, 1]);
  });

  it("scores in the given order until time is up for a partial answer, and all or nothing otherwise", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 0 });
    try {
      const passages = Array.from({ length: 20 }, (_, i) => "字".repeat(20 - i));
      const seen: number[][] = [];
      const slow = async (group: number[]) => { seen.push(group); vi.setSystemTime(Date.now() + 1000); return group.map((i) => i / 100); };
      // Two batches fit in 3 s; a third could end after it.
      expect(await scoreInBatches(passages, 3000, true, slow)).toEqual(Array.from({ length: 8 }, (_, i) => i / 100));
      expect(seen).toEqual([[0, 1, 2, 3], [4, 5, 6, 7]]);
      vi.setSystemTime(0);
      expect(await scoreInBatches(passages, 1500, false, slow)).toBeNull();
      vi.setSystemTime(0);
      expect(await scoreInBatches(passages, 9000, false, slow)).toEqual(passages.map((_, i) => i / 100));
      // Out of time before the first batch: nothing to give back.
      expect(await scoreInBatches(passages, Date.now() - 1, true, slow)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
