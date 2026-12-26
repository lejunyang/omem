import { describe, expect, it, vi } from "vitest";
import { one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { nearMemories, passiveBlock, passiveRecall, sameTopicPairs } from "../../../src/context/memory/passive.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { markUsed, recallStats, recordRecalls } from "../../../src/context/memory/recall-stats.ts";
import { setRerankerForTests } from "../../../src/context/search/rerank.ts";
import { remember, updateMemoryText } from "../../../src/context/memory/store.ts";
import { embedPending, embedPendingMemories, setEmbedderForTests } from "../../../src/context/search/vectors/embeddings.ts";
import { fakeEmbedder, testApp } from "../../helpers.ts";

async function setup() {
  const app = await testApp();
  app.config.embeddings.provider = "local";
  setEmbedderForTests(fakeEmbedder());
  await createSpace(app, { id: "proj", name: "项目 A", kind: "project" });
  const ids = {
    deploy: (await remember(app, { spaceId: "personal", kind: "fact", content: "项目 A 每周二下午发布，发布前要先跑回归测试。" })).id,
    other: (await remember(app, { spaceId: "personal", kind: "fact", content: "小王的生日是三月十二日。" })).id,
    pref: (await remember(app, { spaceId: "personal", kind: "preference", content: "项目 A 发布说明用中文写，周二发布。", createdBy: "user" })).id,
    // Written by an agent and not reviewed yet: lessons are only handed out once accepted.
    unreviewed: (await remember(app, { spaceId: "personal", kind: "experience", content: "项目 A 周二发布前先在群里说一声再跑回归测试。" })).id,
    elsewhere: (await remember(app, { spaceId: "proj", kind: "fact", content: "项目 A 每周二下午发布，发布前跑回归测试。" })).id,
    spec: (await remember(app, { spaceId: "personal", kind: "fact", content: "项目 A 每周二发布前要先跑回归测试。", agent: "reviewer" })).id,
  };
  await embedPending(app);
  while (await embedPendingMemories(app)) {}
  return { app, ids };
}

describe("passive recall", () => {
  it("正文向量同分时按空间和写入顺序召回，更新向量后顺序不变", async () => {
    const { app, ids } = await setup();
    for (const id of [ids.elsewhere, ids.other, ids.deploy]) {
      await run(app.db, "update memories set embedding=(select embedding from memories where id=?) where id=?", ids.deploy, id);
    }
    const hits = await passiveRecall(app, { text: "项目 A 周二发布前要做什么？", spaces: ["proj", "personal"], userId: "owner",
      exclude: new Set([ids.pref, ids.unreviewed, ids.spec]), threshold: 0, limit: 3 });
    expect(hits.map(h => h.memory.id)).toEqual([ids.deploy, ids.other, ids.elsewhere]);
  });
  it("skips only memories carried 20 times without a citation or help in the last 90 days", async () => {
    const { app, ids } = await setup();
    const input = { text: "项目 A 周二发布前要做什么？", spaces: ["personal"], userId: "owner", threshold: 0, limit: 3 };
    const carried = async () => (await passiveRecall(app, input)).map(h => h.memory.id);
    const at = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: at - 91 * 86_400_000 });
    try {
      await recordRecalls(app, [ids.other, ids.deploy], { runId: "old", via: "passive" });
      await markUsed(app, "old", [ids.deploy]);
      vi.setSystemTime(at);
      for (let i = 0; i < 19; i++) await recordRecalls(app, [ids.deploy, ids.pref, ids.other], { runId: `chat-${i}`, via: "passive" });
      const before = await carried();
      expect(new Set(before)).toEqual(new Set([ids.deploy, ids.pref, ids.other]));
      await recordRecalls(app, [ids.deploy, ids.pref], { runId: "twentieth", via: "passive" });
      await run(app.db, "update memory_recalls set helped = 1 where run_id = ? and memory_id = ?", "twentieth", ids.pref);
      expect(await carried()).toEqual(before.filter(id => id !== ids.deploy));
    } finally { vi.useRealTimers(); }
  });

  it("fills the slot before reranking and restores it only after a recall result was used", async () => {
    const { app, ids } = await setup();
    const input = { text: "项目 A 每周二下午发布，发布前要先跑回归测试。", spaces: ["personal"], userId: "owner", threshold: 0, limit: 1 };
    const first = async () => (await passiveRecall(app, input)).map(h => h.memory.id);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      expect(await first()).toEqual([ids.deploy]);
      const asOf = new Date().toISOString();
      vi.setSystemTime(Date.now() + 1000);
      for (let i = 0; i < 20; i++) await recordRecalls(app, [ids.deploy], { runId: `chat-${i}`, via: "passive" });
      expect(await first()).toEqual([ids.pref]);
      expect((await nearMemories(app, input))[0].memory.id).toBe(ids.deploy);
      expect((await passiveRecall(app, { ...input, asOf }))[0].memory.id).toBe(ids.deploy);
      app.config.rerank = { ...app.config.rerank, enabled: true, top: 1 };
      setRerankerForTests((_q, passages) => passages.map(() => 1));
      expect(await first()).toEqual([ids.pref]);
      app.config.rerank.enabled = false;
      const ctx = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: "lookup", spaceId: "personal", spaces: ["personal"], tools: new Set(["recall"]), actor: "agent" })))!;
      const found = await callTool(ctx, "recall", { query: "发布前要先跑回归测试" });
      expect(found.text).toContain(ids.deploy);
      expect(await first()).toEqual([ids.pref]);
      await markUsed(app, "lookup", [ids.deploy]);
      expect(await first()).toEqual([ids.deploy]);
    } finally {
      setRerankerForTests(null);
      vi.useRealTimers();
    }
  });

  it("adds only memories above the gate, within the run's spaces and agent, of every kind but what the run was already told", async () => {
    const { app, ids } = await setup();
    const hits = await passiveRecall(app, { text: "项目 A 周二发布前要做什么？", spaces: ["personal"], userId: "owner", threshold: 0.5 });
    const got = hits.map((h) => h.memory.id);
    expect(got).toContain(ids.deploy);
    expect(got).not.toContain(ids.other);
    // A preference close to the message comes too, unless the run's instructions already carry it.
    expect(got).toContain(ids.pref);
    expect((await passiveRecall(app, { text: "项目 A 周二发布前要做什么？", spaces: ["personal"], userId: "owner", threshold: 0.5, exclude: new Set([ids.pref]) })).map((h) => h.memory.id)).not.toContain(ids.pref);
    expect(got).not.toContain(ids.unreviewed);
    expect(got).not.toContain(ids.elsewhere);
    expect(got).not.toContain(ids.spec);
    // The spec sees its own memories; all spaces (null) include the project's.
    const wide = (await passiveRecall(app, { text: "项目 A 周二发布前要做什么？", spaces: null, userId: "owner", spec: "reviewer", threshold: 0.5 })).map((h) => h.memory.id);
    expect(wide).toEqual(expect.arrayContaining([ids.deploy, ids.elsewhere, ids.spec]));
    // Unrelated messages add nothing; already shown ones are skipped.
    expect(await passiveRecall(app, { text: "今天天气怎么样", spaces: null, userId: "owner", threshold: 0.5 })).toEqual([]);
    expect((await passiveRecall(app, { text: "项目 A 周二发布前要做什么？", spaces: ["personal"], userId: "owner", threshold: 0.5, exclude: new Set([ids.deploy]) })).map((h) => h.memory.id)).not.toContain(ids.deploy);
    expect(await passiveBlock(hits)).toContain(`mem:${ids.deploy}`);
    expect(await passiveBlock([])).toBe("");
  });

  it("re-embeds edited memories, resets on a model change, and stays off without vectors", async () => {
    const { app, ids } = await setup();
    await updateMemoryText(app, ids.other, { content: "小王的生日改成四月一日。" });
    expect((await one<{ e: Uint8Array | null }>(app.db, "select embedding e from memories where id = ?", ids.other))?.e).toBeNull();
    app.config.embeddings.model = "new-model";
    setEmbedderForTests(fakeEmbedder("local:new-model"));
    const before = (await one<{ n: number }>(app.db, "select count(*) n from memories where embedding is not null"))!.n;
    await embedPending(app);
    expect((await one<{ n: number }>(app.db, "select count(*) n from memories where embedding is not null"))?.n).toBe(before);
    const { modelChange, replaceIndex } = await import("../../../src/context/search/vectors/embedding-index.ts");
    const preview = (await modelChange(app, app.config))!;
    expect(preview.clear).toBe(before);
    await replaceIndex(app, preview.to);
    expect((await one<{ n: number }>(app.db, "select count(*) n from memories where embedding is not null"))?.n).toBe(0);
    while (await embedPendingMemories(app)) {}
    expect((await one<{ n: number }>(app.db, "select count(*) n from memories where embedding is null"))?.n).toBe(0);
    app.config.memory.passive.enabled = false;
    expect(await passiveRecall(app, { text: "项目 A 周二发布前要做什么？", spaces: null, userId: "owner", threshold: 0 })).toEqual([]);
    app.config.memory.passive.enabled = true;
    app.config.embeddings.provider = "none";
    expect(await passiveRecall(app, { text: "项目 A 周二发布前要做什么？", spaces: null, userId: "owner", threshold: 0 })).toEqual([]);
  });

  it("counts passive additions separately in recall stats", async () => {
    const { app, ids } = await setup();
    await recordRecalls(app, [ids.deploy], { runId: "r1", via: "passive" });
    await recordRecalls(app, [ids.other], { runId: "r1" });
    const s = await recallStats(app);
    expect(s.totalRecalls).toBe(2);
    expect(s.passiveRecalls).toBe(1);
  });
});

describe("looking at existing memories before writing", () => {
  const agentCtx = async (app: Awaited<ReturnType<typeof testApp>>) => (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: "r_w", spaceId: "personal", spaces: null, tools: null, actor: "agent" })))!;

  it("stops a write that is close to an existing memory until the agent says it is a different thing", async () => {
    const { app, ids } = await setup();
    const ctx = await agentCtx(app);
    const write = (extra: Record<string, unknown> = {}) => callTool(ctx, "remember", { kind: "fact", content: "项目 A 改到每周四下午发布，发布前要先跑回归测试。", ...extra });
    const first = await write();
    expect(first.isError).toBe(true);
    expect(first.text).toContain(ids.deploy);
    expect(first.text).toMatch(/supersede/);
    expect(first.text).not.toContain(ids.other);
    // Other spaces and other profiles' memories are not in the way.
    expect(first.text).not.toContain(ids.elsewhere);
    expect(first.text).not.toContain(ids.spec);
    const ok = await write({ distinct_from: [ids.deploy] });
    expect(ok.isError).toBeFalsy();
    // Unrelated memories go straight in; the owner is never stopped.
    expect((await callTool(ctx, "remember", { kind: "fact", content: "小李的工位在三楼东侧。" })).isError).toBeFalsy();
    const owner = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: null, spaceId: "personal", spaces: null, tools: null, actor: "user" })))!;
    expect((await callTool(owner, "remember", { kind: "fact", content: "项目 A 改到每周四下午发布，发布前跑回归测试和冒烟测试。" })).isError).toBeFalsy();
  });

  it("without vectors, the same subject still counts as close", async () => {
    const app = await testApp();
    const old = await remember(app, { spaceId: "personal", kind: "person", subject: "小王", content: "小王负责项目 A 的支付模块。" });
    const r = await callTool(await agentCtx(app), "remember", { kind: "person", subject: "小 王", content: "小王下个月调去项目 B。" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(old.id);
    expect(r.text).toMatch(/沿用已有的叫法（主题：小王/);
  });

  it("lists same-topic pairs among changed memories for the tidy-up", async () => {
    const { app, ids } = await setup();
    const pairs = await sameTopicPairs(app, [ids.deploy]);
    expect(pairs.map((p) => [p.a.id, p.b.id])).not.toContainEqual([ids.deploy, ids.elsewhere]);
    const dup = await remember(app, { spaceId: "personal", kind: "fact", content: "项目 A 每周二下午发布，发布前先跑回归测试。" });
    while (await embedPendingMemories(app)) {}
    expect((await sameTopicPairs(app, [dup.id])).some((p) => p.b.id === ids.deploy || p.a.id === ids.deploy)).toBe(true);
  });
});
