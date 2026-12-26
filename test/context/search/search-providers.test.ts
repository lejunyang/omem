import { afterEach, expect, it, vi } from "vitest";
import { registerProcessHooks } from "../../../src/kernel/modules/plugins/hooks/process-hooks.ts";
import { manifestSchema } from "../../../src/kernel/modules/plugins/registry.ts";
import { searchProviderStatus } from "../../../src/context/search/providers.ts";
import { startServer } from "../../../src/app/http/server.ts";
import { search } from "../../../src/context/search/search.ts";
import { readProcess } from "../../../src/context/search/read-process.ts";
import { callTool } from "../../../src/agents/tools.ts";
import { all, one } from "../../../src/core/db.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { createSpace, updateSpace } from "../../../src/core/spaces.ts";
import { setVisibility } from "../../../src/kernel/identity/visibility.ts";
import { fedSearch, serviceAccount, setShares } from "../../../src/kernel/peers/federation.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { passiveRecall } from "../../../src/context/memory/passive.ts";
import { embedPending, embedPendingMemories, setEmbedderForTests } from "../../../src/context/search/vectors/embeddings.ts";
import { rerankStatus, setRerankerForTests } from "../../../src/context/search/rerank.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { writePage } from "../../../src/context/wiki/store.ts";
import type { Retriever, RetrievalRef } from "../../../src/kernel/modules/plugins/types.ts";
import { testApp, fakeEmbedder, until } from "../../helpers.ts";
import { warm } from "./entries/entries-fixture.ts";

const undo: (() => void)[] = [];
afterEach(() => {
  for (const stop of undo.splice(0).reverse()) stop();
  vi.restoreAllMocks();
  setRerankerForTests(null);
  setEmbedderForTests(null);
});
async function setup(spaces: string[] = []) {
  const app = await testApp();
  undo.push(() => app.db.close());
  const api = registerProcessHooks(manifestSchema.parse({ id: "demo", name: "示例", permissions: { retriever: true, reranker: true },
    spaces: spaces.map(id => ({ id, name: id })) }), undo);
  return { app, api };
}
const route = { provider: "demo:lookup", limit: 20, timeoutMs: 400 };
it("按调用人和空间回读 id，融合重复命中，忽略受限、越界和不存在的记录", async () => {
  const { app, api } = await setup(["team"]);
  await createSpace(app, { id: "team", name: "项目" });
  await createUser(app, { id: "reader", name: "用户" });
  await addMember(app, "team", "reader");
  const doc = async (spaceId: string, text: string) => (await upsertSource(app, { spaceId, uri: text, title: text, text, kind: "doc" })).id;
  const good = await doc("team", "测试采购");
  const hidden = await doc("team", "受限材料");
  const other = await doc("personal", "私有资料");
  await setVisibility(app, hidden, "restricted");
  const chunk = String((await one(app.db, "select id from chunks where source_id=?", good))!.id);
  await writePage(app, "team", "intro", { meta: { title: "概览" }, body: "从这里开始" });
  const page = String((await one(app.db, "select id from pages where slug='intro'"))!.id);
  const refs: RetrievalRef[] = [good, hidden, other, "missing"].map(id => ({ type: "source", id }));
  refs.push({ type: "chunk", id: chunk }, { type: "page", id: page });
  const opts = { userId: "reader", spaces: ["team"] };
  const before = await search(app, "采购", opts);
  const lookup = vi.fn<Retriever["search"]>(async () => refs);
  api.retriever({ id: "lookup", label: "示例", search: lookup });
  expect(await search(app, "采购", opts)).toEqual(before);
  expect(lookup).not.toHaveBeenCalled();
  app.config.search.retrievers = [{ ...route, spaces: ["team", "personal"] }];
  const hits = await search(app, "采购", opts);
  expect(hits.map(h => h.id)).toEqual([chunk, page]);
  expect(hits[0].via).toEqual(["全文", "plugin:demo:lookup"]);
  expect(hits[1].snippet).toContain("从这里开始");
  expect(lookup.mock.calls[0][0].userId).toBe("reader");
  expect(lookup.mock.calls[0][1].spaces).toEqual(["team"]);
  await search(app, "采购", { userId: "owner", spaces: ["personal"] });
  expect(lookup).toHaveBeenCalledTimes(1);
  expect((await searchProviderStatus(app)).retrievers[0]).toMatchObject({ id: route.provider, spaces: ["team"], lastMs: expect.any(Number), lastError: null });
});
it("共享设备按共享空间和种类召回，只把可外发的候选交给重排", async () => {
  const { app, api } = await setup(["team"]);
  await createSpace(app, { id: "team", name: "共享项目" });
  const userId = await serviceAccount(app, "另一个设备");
  await setShares(app, userId, [{ space: "team", kinds: ["doc"] }]);
  const source = async (uri: string, kind: "doc" | "chat" = "doc", spaceId = "team") =>
    (await upsertSource(app, { uri, kind, spaceId, title: uri, text: uri })).id;
  const first = await source("第一份材料"), second = await source("第二份材料");
  const restricted = await source("留在本机的材料");
  await setVisibility(app, restricted, "restricted", [userId]);
  const refs = [first, second, restricted, await source("会话材料", "chat"), await source("个人材料", "doc", "personal")];
  const lookup = vi.fn<Retriever["search"]>(async () => refs.map(id => ({ type: "source", id })));
  api.retriever({ id: "lookup", label: "召回", search: lookup });
  const score = vi.fn<import("../../../src/kernel/modules/plugins/types.ts").Reranker["score"]>(async (_ctx, req) =>
    req.candidates.map(c => Number(c.text.includes("第二份"))));
  api.reranker({ id: "rank", label: "排序", score });
  app.config.search.retrievers = [route];
  app.config.memory.passive.rerank = true;
  Object.assign(app.config.rerank, { enabled: true, provider: "plugin:demo:rank" });

  expect((await fedSearch(app, userId, { query: "external" })).map(h => h.id)).toEqual([second, first]);
  expect(lookup.mock.calls[0][1]).toMatchObject({ spaces: ["team"], kinds: ["chunk"] });
  expect(score.mock.calls[0][0].userId).toBe(userId);
  expect(score.mock.calls[0][1].candidates).toHaveLength(2);
  // This query reaches both shared documents and local-only results through full text alone.
  app.config.search.retrievers = [];
  expect((await fedSearch(app, userId, { query: "材料" })).map(h => h.id)).toEqual([second, first]);
  expect(score).toHaveBeenCalledTimes(2);
  const texts = score.mock.calls[1][1].candidates.map(c => c.text);
  expect(texts.sort()).toEqual([expect.stringContaining("第一份材料"), expect.stringContaining("第二份材料")]);
  await setShares(app, userId, [{ space: "team", kinds: ["wiki"] }]);
  app.config.search.retrievers = [{ ...route, kinds: ["chunk"] }];
  expect(await fedSearch(app, userId, { query: "external" })).toEqual([]);
  expect(lookup).toHaveBeenCalledTimes(1);
});

it("遵守返回上限和工作区覆盖范围，停用后恢复默认路线", async () => {
  const { app } = await setup();
  await createSpace(app, { id: "project", name: "项目" });
  await createSpace(app, { id: "branch", name: "分支", kind: "worktree" });
  await updateSpace(app, "branch", { settings: { repo: "project" } });
  const source = async (spaceId: string) => (await upsertSource(app, { spaceId, uri: "a.md", title: "说明", text: spaceId + " 文本", kind: "doc" })).id;
  const main = await source("project"), branch = await source("branch");
  const unregister: (() => void)[] = [];
  registerProcessHooks(manifestSchema.parse({ id: "sample", name: "示例", permissions: { retriever: true } }), unregister)
    .retriever({ id: "lookup", label: "召回", async search() { return [main, branch].map(id => ({ type: "source", id })); } });
  undo.push(...unregister);
  app.config.search.retrievers = [{ ...route, provider: "sample:lookup", limit: 1 }];
  expect((await search(app, "unrelated", { userId: "owner" })).map(h => h.sourceId)).toEqual([main]);
  const opts = { userId: "owner", spaces: ["project"], overlays: ["branch"] };
  expect(await search(app, "unrelated", opts)).toEqual([]);
  app.config.search.retrievers[0].limit = 2;
  expect((await search(app, "unrelated", opts)).map(h => h.sourceId)).toEqual([branch]);
  for (const stop of unregister) stop();
  expect(await search(app, "unrelated", opts)).toEqual([]);
});
it("显式 recall 调用 memory 路线并保留目录和档案裁剪", async () => {
  const { app, api } = await setup();
  const mem = async (folder: string, agent?: string) => (await remember(app, { kind: "fact", content: "材料放在文件夹" + folder, spaceId: "personal", folder, agent })).id;
  const keep = await mem("资料"), other = await mem("进度"), privateId = await mem("资料", "other");
  const lookup = vi.fn<Retriever["search"]>(async () => [other, privateId, keep].map(id => ({ type: "memory", id })));
  api.retriever({ id: "lookup", label: "记忆", search: lookup });
  app.config.search.retrievers = [route];
  const result = await callTool({ userId: "owner", app, spaceId: "personal", spaces: ["personal"], runId: null, actor: "agent", tools: new Set(["recall"]) },
    "recall", { query: "unrelated", folder: "资料", agent: "example" });
  expect(result.text).toContain(keep);
  expect(result.text).not.toContain(other);
  expect(result.text).not.toContain(privateId);
  expect(lookup.mock.calls[0][1].kinds).toEqual(["memory"]);
});
it("检索插件在报错里带回成员的问题，实例通知和状态页都不展示原文", async () => {
  const { app, api } = await setup(["team"]);
  await createSpace(app, { id: "team", name: "项目" });
  await createUser(app, { id: "reader", name: "用户" });
  await addMember(app, "team", "reader");
  api.retriever({ id: "lookup", label: "示例", search: async (_ctx, input) => { throw new Error(input.query); } });
  app.config.search.retrievers = [{ ...route, spaces: ["team"] }];
  await search(app, "私下询问", { userId: "reader", spaces: ["team"] });
  expect((await searchProviderStatus(app)).retrievers[0].lastError).toBe("成员调用检索提供者失败");
  expect(await all(app.db, "select user_id,body from notifications where title like '检索提供者调用失败%'"))
    .toEqual([{ user_id: "owner", body: "成员调用检索提供者失败" }]);
});

it("全文读进程和召回同时工作，超时、异常和无效结果保留原顺序，连续失败只提醒一次", async () => {
  const { app, api } = await setup();
  await upsertSource(app, { spaceId: "personal", uri: "a", title: "费用", text: "费用报销", kind: "doc" });
  await warm(app);
  const before = await search(app, "费用", { userId: "owner" });
  const worker = readProcess(app), request = worker.request.bind(worker);
  let release!: () => void;
  const started = new Promise<void>(resolve => { release = resolve; });
  const reader = vi.spyOn(worker, "request").mockImplementation(async (job, ms) => {
    const [result] = await Promise.all([request(job, ms), started]);
    return result;
  });
  let signal: AbortSignal | undefined;
  let beganBeforeSql = false;
  const lookup = vi.fn<Retriever["search"]>(async ctx => {
    beganBeforeSql = !reader.mock.settledResults.some(r => (r.type as string) !== "incomplete");
    signal = ctx.signal;
    release();
    await new Promise(resolve => ctx.signal.addEventListener("abort", resolve, { once: true }));
    return [];
  });
  api.retriever({ id: "lookup", label: "召回", search: lookup });
  app.config.search.retrievers = [{ ...route, timeoutMs: 50 }];
  const pending = search(app, "费用", { userId: "owner" });
  await until(() => reader.mock.calls.length && signal);
  expect(reader).toHaveBeenCalled();
  expect(signal?.aborted).toBe(false);
  expect(await pending).toEqual(before);
  expect(beganBeforeSql).toBe(true);
  expect(signal?.aborted).toBe(true);
  lookup.mockRejectedValueOnce(new Error("不可用"));
  expect(await search(app, "费用", { userId: "owner" })).toEqual(before);
  lookup.mockResolvedValueOnce([{ type: "memory", id: "" }]);
  expect(await search(app, "费用", { userId: "owner" })).toEqual(before);
  expect((await searchProviderStatus(app)).retrievers[0].lastError).toBeTruthy();
  expect((await one(app.db, "select count(*) n from notifications where title like '检索提供者调用失败%'"))?.n).toBe(1);
});
it("搜索和被动记忆使用选中的重排，数量、非有限分数或超时回退本地", async () => {
  const { app, api } = await setup();
  app.config.embeddings.provider = "local";
  setEmbedderForTests(fakeEmbedder());
  const a = (await remember(app, { kind: "fact", spaceId: "personal", content: "项目资料每周更新。" })).id;
  const b = (await remember(app, { kind: "fact", spaceId: "personal", content: "项目资料包括计划。" })).id;
  await embedPending(app);
  while (await embedPendingMemories(app)) {}
  const score = vi.fn<import("../../../src/kernel/modules/plugins/types.ts").Reranker["score"]>(async (_ctx, req) => req.candidates.map(c => Number(c.id === b)));
  api.reranker({ id: "rank", label: "示例排序", score });
  app.config.memory.passive.rerank = true;
  Object.assign(app.config.rerank, { enabled: true, provider: "plugin:demo:rank", pluginPassiveThreshold: 0.5, timeoutMs: 50 });
  const opts = { userId: "owner", types: ["memory" as const] };
  expect((await search(app, "项目资料", opts)).map(h => h.id)).toEqual([b, a]);
  expect(rerankStatus(app).provider).toBe("plugin:demo:rank");
  expect((await passiveRecall(app, { text: "项目资料", spaces: ["personal"], userId: "owner", threshold: 0 })).map(h => h.memory.id)).toEqual([b]);
  setRerankerForTests((_q, passages) => passages.map(p => Number(p.includes("每周"))));
  score.mockResolvedValueOnce([1]).mockResolvedValueOnce([NaN, 1]).mockImplementationOnce(() => new Promise(() => {}));
  for (let i = 0; i < 3; i++) expect((await search(app, "项目资料", opts)).map(h => h.id)).toEqual([a, b]);
  expect(score.mock.calls.at(-1)![0].signal.aborted).toBe(true);
});

it("本地回退保持三位小数的同分顺序，插件成功时使用原分", async () => {
  const { app, api } = await setup();
  for (const content of ["项目资料每周更新。", "项目资料包括计划。"])
    await remember(app, { kind: "fact", spaceId: "personal", content });
  const opts = { userId: "owner", types: ["memory" as const] };
  const score = vi.fn(async () => [0.8001, 0.8004]);
  api.reranker({ id: "rank", label: "排序", score });
  app.config.rerank.enabled = true;
  setRerankerForTests(() => [0.8001, 0.8004]);
  const local = await search(app, "项目资料", opts);
  expect(local.map(h => h.rerank)).toEqual([0.8, 0.8]);
  app.config.rerank.provider = "plugin:demo:rank";
  const server = await startServer(app, { port: 0, quiet: true });
  const settingsStatus = async () => (await server.inject({ url: "/api/settings" })).json().rerank;
  try {
    const plugin = await search(app, "项目资料", opts);
    expect(plugin.map(h => h.id)).toEqual([local[1].id, local[0].id]);
    expect(plugin.map(h => h.rerank)).toEqual([0.8004, 0.8001]);
    expect(await settingsStatus()).toMatchObject({ provider: "plugin:demo:rank", lastProvider: "plugin:demo:rank" });
    score.mockResolvedValueOnce([]);
    expect(await search(app, "项目资料", opts)).toEqual(local);
    expect(await settingsStatus()).toMatchObject({ provider: "plugin:demo:rank", lastProvider: "local" });
  } finally {
    await server.close();
  }
});

it("被动记忆按实际评分来源使用门槛，插件可使用负数、大于一和零", async () => {
  const { app, api } = await setup();
  app.config.embeddings.provider = "local";
  setEmbedderForTests(fakeEmbedder());
  const a = (await remember(app, { kind: "fact", spaceId: "personal", content: "项目资料每周更新。" })).id;
  await remember(app, { kind: "fact", spaceId: "personal", content: "项目资料包括计划。" });
  await embedPending(app);
  while (await embedPendingMemories(app)) {}
  let relevant = 0.8, unrelated = 0.74;
  const score = vi.fn<import("../../../src/kernel/modules/plugins/types.ts").Reranker["score"]>(async (_ctx, req) =>
    req.candidates.map(c => c.id === a ? relevant : unrelated));
  api.reranker({ id: "rank", label: "排序", score });
  app.config.memory.passive.rerank = true;
  Object.assign(app.config.rerank, { enabled: true, provider: "plugin:demo:rank", passiveThreshold: 0.75 });
  const ask = { text: "项目资料", spaces: ["personal"], userId: "owner", threshold: 0 };
  const ids = async () => (await passiveRecall(app, ask)).map(h => h.memory.id);
  expect(await ids()).toHaveLength(2); // Uncalibrated provider: cosine gates, external scores order.
  for (const [gate, high, low] of [[-2, -1, -5], [4, 5, 3], [0, 0, -0.1]]) {
    app.config.rerank.pluginPassiveThreshold = gate;
    relevant = high;
    unrelated = low;
    expect(await ids()).toEqual([a]);
  }
  score.mockResolvedValueOnce([]);
  setRerankerForTests((_q, passages) => passages.map(p => p.includes("每周") ? 0.75 : 0.7499));
  expect(await ids()).toEqual([a]);
  expect(rerankStatus(app).lastProvider).toBe("local");
});
