import { afterEach, describe, expect, it } from "vitest";
import { run } from "../../../src/core/db.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { passiveRecall } from "../../../src/context/memory/passive.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { setRerankerForTests } from "../../../src/context/search/rerank.ts";
import { embedPendingMemories, resetEmbedder, setEmbedderForTests } from "../../../src/context/search/vectors/embeddings.ts";
import { aboutTurn, turnWords } from "../../../src/kernel/agent/session/about.ts";
import { addMessage, createThread, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { testApp } from "../../helpers.ts";

afterEach(resetEmbedder);

describe("what a turn is about", () => {
  it("puts what stands around a brief message after it, without names, addresses and references", () => {
    expect(aboutTurn({
      text: "@小助手 这个现在什么情况", quote: "网关证书今晚过期 https://example.com/a?b=c", titles: ["网关迁移", undefined, "网关迁移"],
      asked: "证书谁在管？", answered: "小王在管，见 [手册](src:abc123#L1-L4)。", around: "10:02 小林: 先看证书\n10:05 小王: 我来换",
    })).toBe("这个现在什么情况\n网关证书今晚过期\n网关迁移\n证书谁在管？\n小王在管，见 [手册]。\n10:02 小林: 先看证书\n10:05 小王: 我来换");
    expect(aboutTurn({ text: "", titles: ["网关迁移"], around: "先看证书" })).toBe("");
    expect(aboutTurn({ text: "", quote: "网关证书今晚过期" })).toBe("网关证书今晚过期");
    // The message keeps its place however long the talk around it is; of that, the latest counts.
    const long = aboutTurn({ text: "怎么办", around: "早".repeat(5000) + "最后一句" });
    expect(long.startsWith("怎么办\n")).toBe(true);
    expect(long.endsWith("最后一句") && long.length < 700).toBe(true);
  });

  it("takes them from the messages, the item and the exchange before", () => {
    const app = testApp();
    const t = createThread(app, { spaceId: "personal", channel: "web", title: "网关", userId: "owner" });
    const say = (role: "user" | "assistant", text: string, at: string, meta: Record<string, unknown> = {}) => { run(app.db, "update messages set created_at = ? where id = ?", at, addMessage(app, t.id, role, text, null, meta)); };
    say("user", "更早的问题", "2026-12-01T00:00:00.000Z");
    say("assistant", "更早的回答", "2026-12-01T00:01:00.000Z");
    say("user", "证书谁在管", "2026-12-01T00:02:00.000Z");
    say("assistant", "先查一下", "2026-12-01T00:03:00.000Z", { interim: true });
    say("assistant", "小王在管", "2026-12-01T00:04:00.000Z");
    say("user", "那现在呢", "2026-12-01T00:05:00.000Z", { quote: { text: "今晚过期" }, context: "群里：先换证书" });
    const last = threadMessages(app, t.id, { limit: 1 });
    expect(turnWords(app, t, last, { item: { id: "i1", title: "网关迁移", via: "linked" } })).toEqual({
      text: "那现在呢", quote: "今晚过期", titles: ["网关迁移", undefined, "网关"], asked: "证书谁在管", answered: "小王在管", around: "群里：先换证书",
    });
    app.db.close();
  });
});

describe("memories for a turn", () => {
  it("asks more of an old one and of one from elsewhere, and leaves the reranker out unless told otherwise", async () => {
    const app = testApp();
    app.config.embeddings.provider = "local";
    // Every memory is as near as the others.
    setEmbedderForTests({ id: "test:same", async embed(texts) { return texts.map((t) => (/问/.test(t) ? new Float32Array([1, 0]) : new Float32Array([0.66, Math.sqrt(1 - 0.66 ** 2)]))); } });
    createSpace(app, { id: "team", name: "项目 A", kind: "project" });
    const note = (spaceId: string, content: string, days: number) => { const m = remember(app, { spaceId, kind: "fact", content }); run(app.db, "update memories set created_at = ? where id = ?", new Date(Date.now() - days * 86_400_000).toISOString(), m.id); return m.id; };
    const fresh = note("team", "项目 A 的网关这周换证书。", 0), week = note("team", "项目 A 的发布窗口改到周四。", 7), old = note("team", "项目 A 去年的值班表已经作废。", 300), other = note("personal", "本人的差旅报销走新流程。", 0);
    await embedPendingMemories(app);
    const ids = async (home?: string) => (await passiveRecall(app, { text: "问一下网关", spaces: null, userId: "owner", home })).map((h) => h.memory.id);
    expect((await ids()).sort()).toEqual([fresh, week, old, other].sort());
    // 0.66 as it is for one that is new and from here; 0.64 a week later, 0.61 from elsewhere, 0.59 (out) long after.
    expect(await ids("team")).toEqual([fresh, week, other]);
    app.config.rerank = { ...app.config.rerank, enabled: true };
    setRerankerForTests((_q, passages) => passages.map((p) => (p.includes("值班表") ? 1 : 0)));
    expect(await ids("team")).toEqual([fresh, week, other]);
    app.config.memory.passive.rerank = true;
    expect(await ids("team")).toEqual([old]);
    setRerankerForTests(null);
    app.db.close();
  });
});
