import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { fakeEmbedder, testApp } from "../../helpers.ts";
import { search } from "../../../src/context/search/search.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { passiveRecall, RERANK_MISSED_GATE } from "../../../src/context/memory/passive.ts";
import { rerankStatus } from "../../../src/context/search/rerank.ts";
import { embedPending, embedPendingMemories, setEmbedderForTests } from "../../../src/context/search/vectors/embeddings.ts";

it("云端按两种协议重排、按外部分数过门槛，超时和坏响应保持原顺序", async () => {
  const app = await testApp();
  let mode = "results", calls = 0;
  const service = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    expect(req.url).toBe("/rerank");
    expect(body).toMatchObject({ model: "rank", top_n: 2 });
    expect(body.documents.every((s: string) => s.length <= 256)).toBe(true);
    calls++;
    if (mode === "timeout") return;
    const rows = (body.documents as string[]).map((s, index) => ({ index, [mode === "data" ? "score" : "relevance_score"]: s.includes("计划") ? -1 : -5 })).reverse();
    res.end(JSON.stringify({ [mode]: rows }));
  });
  await new Promise<void>(r => service.listen(0, "127.0.0.1", r));
  try {
    const a = (await remember(app, { kind: "fact", spaceId: "personal", content: "项目资料每周更新。" })).id;
    const b = (await remember(app, { kind: "fact", spaceId: "personal", content: "项目资料包括计划。" })).id;
    const opts = { userId: "owner", types: ["memory" as const] };
    const before = (await search(app, "项目资料", opts)).map(h => h.id);
    Object.assign(app.config.rerank, { enabled: true, provider: "api", maxTokens: 128, pluginPassiveThreshold: -2,
      api: { url: "http://127.0.0.1:" + (service.address() as AddressInfo).port, model: "rank", timeoutMs: 500, apiKeyEnv: "TEST_RANK_KEY" } });
    for (mode of ["results", "data"]) expect((await search(app, "项目资料", opts)).map(h => h.id)).toEqual([b, a]);
    app.config.embeddings.provider = "local";
    setEmbedderForTests(fakeEmbedder());
    app.config.memory.passive.rerank = true;
    await embedPending(app);
    await embedPendingMemories(app);
    expect((await passiveRecall(app, { text: "项目资料", spaces: ["personal"], userId: "owner", threshold: 0 })).map(h => h.memory.id)).toEqual([b]);
    for (mode of ["bad", "timeout"]) {
      expect((await search(app, "项目资料", opts)).map(h => h.id)).toEqual(before);
      expect(rerankStatus(app).lastError).toBeTruthy();
    }
    expect(calls).toBe(5);
  } finally {
    setEmbedderForTests(null);
    service.closeAllConnections();
    await new Promise<void>(r => service.close(() => r()));
    app.db.close();
  }
});

it("被动记忆只发前五条给云端，超时从全部候选里按更高的相似度门槛带", async () => {
  const app = await testApp();
  let timeout = true;
  const requests: string[][] = [];
  const service = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const { documents } = JSON.parse(raw) as { documents: string[] };
    requests.push(documents);
    if (!timeout) res.end(JSON.stringify({ results: documents.map((_, index) => ({ index, score: index })) }));
  });
  await new Promise<void>(resolve => service.listen(0, "127.0.0.1", resolve));
  try {
    for (let i = 0; i < 10; i++) await remember(app, { kind: "fact", spaceId: "personal", content: `项目资料第 ${i} 份。` });
    app.config.embeddings.provider = "local";
    setEmbedderForTests(fakeEmbedder());
    app.config.memory.passive.rerank = true;
    await embedPendingMemories(app);
    const recall = () => passiveRecall(app, { text: "项目资料", spaces: ["personal"], userId: "owner", threshold: 0.5, limit: 10 });
    const cosine = await recall();
    expect(cosine).toHaveLength(10);
    Object.assign(app.config.rerank, { enabled: true, provider: "api", top: 5,
      api: { url: "http://127.0.0.1:" + (service.address() as AddressInfo).port, model: "rank", timeoutMs: 300, apiKeyEnv: "TEST_RANK_KEY" } });
    expect(await recall()).toEqual(cosine.filter(h => h.score >= RERANK_MISSED_GATE));
    timeout = false;
    const ranked = await recall();
    const first = cosine.slice(0, 5).map(h => h.memory);
    expect(requests).toEqual([first.map(m => m.content), first.map(m => m.content)]);
    expect(ranked.map(h => h.memory.id)).toEqual(first.map(m => m.id).reverse());
  } finally {
    setEmbedderForTests(null);
    service.closeAllConnections();
    await new Promise<void>(resolve => service.close(() => resolve()));
    app.db.close();
  }
});
