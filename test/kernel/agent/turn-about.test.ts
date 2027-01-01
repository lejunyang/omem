import { afterEach, describe, expect, it } from "vitest";
import { run } from "../../../src/core/db.ts";
import { reindexMemory, remember } from "../../../src/context/memory/store.ts";
import { passiveRecall } from "../../../src/context/memory/passive.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { setRerankerForTests } from "../../../src/context/search/rerank.ts";
import { embedPendingRows, resetEmbedder, setEmbedderForTests } from "../../../src/context/search/vectors/embeddings.ts";
import { setOff } from "../../../src/kernel/agent/run/set-off.ts";
import { ABOUT_NOTHING, aboutTask, aboutTurn, turnWords } from "../../../src/kernel/agent/session/about.ts";
import { addMessage, createThread, threadMessages } from "../../../src/kernel/agent/session/threads.ts";
import { testApp } from "../../helpers.ts";

afterEach(resetEmbedder);

describe("what a turn is about", () => {
  it("puts what stands around a brief message after it, without names, addresses and references", () => {
    expect(aboutTurn({
      text: "@小助手 证书这个现在什么情况", quote: "网关证书今晚过期 https://example.com/a?b=c", titles: ["网关迁移", undefined], name: "网关迁移",
      asked: "证书谁在管？", answered: "小王在管，见 [手册](src:abc123#L1-L4)。", around: "10:02 小林: 先看证书\n10:05 小王: 我来换",
    })).toEqual({
      about: "证书这个现在什么情况\n网关证书今晚过期\n网关迁移\n证书谁在管？\n小王在管，见 [手册]。\n10:02 小林: 先看证书\n10:05 小王: 我来换",
      problem: "证书这个现在什么情况\n网关证书今晚过期", origin: null,
    });
    expect(aboutTurn({ text: "", titles: ["网关迁移"], around: "先看证书" })).toEqual(ABOUT_NOTHING);
    expect(aboutTurn({ text: "", quote: "网关证书今晚过期" }).about).toBe("网关证书今晚过期");
    // The message keeps its place however long the talk around it is; of that, the latest counts.
    const long = aboutTurn({ text: "证书怎么换", around: "早".repeat(5000) + "最后一句" }).about;
    expect(long.startsWith("证书怎么换\n")).toBe(true);
    expect(long.endsWith("最后一句") && long.length < 700).toBe(true);
  });

  it("finds the problem in the talk when all that is said is to look at it", () => {
    const before = { chatId: "oc_team", began: "网关今天一直连不上", lately: ["刚才说的先不管", "报的是证书过期", "重启过了没用", "晚上要发布"] };
    const called = aboutTurn({ text: "@小助手 看一下问题", before, titles: ["值班"], name: "项目 A 值班群" });
    expect(called.problem).toBe("网关今天一直连不上\n报的是证书过期\n重启过了没用\n晚上要发布");
    expect(called.about).toBe(`${called.problem}\n值班\n项目 A 值班群`);
    expect(called.origin).toBe("chat:oc_team");
    // Asked in so many words, the question itself comes first and is what is kept.
    const asked = aboutTurn({ text: "@小助手 证书过期了怎么换", before });
    expect(asked.problem).toBe("证书过期了怎么换\n网关今天一直连不上");
    expect(asked.about.split("\n").slice(2)).toEqual(before.lately);
    // What it replies to is the problem, and in a conversation of its own the question before it is.
    expect(aboutTurn({ text: "看一下", quote: "网关证书今晚过期" }).problem).toBe("网关证书今晚过期");
    expect(aboutTurn({ text: "再看看", asked: "网关为什么连不上", answered: "证书过期了。" })).toEqual({ about: "网关为什么连不上\n证书过期了。", problem: "网关为什么连不上", origin: null });
    expect(aboutTurn({ text: "看下进展", titles: ["网关迁移"] }).problem).toBe("看下进展");
    expect(aboutTurn({ text: "看一下", titles: ["网关迁移"], name: "和小王的私聊" }).problem).toBe("网关迁移");
    // With nothing around it there is nothing to look up, and nothing to keep.
    expect(aboutTurn({ text: "看一下", asked: "在吗", name: "和小王的私聊" })).toEqual(ABOUT_NOTHING);
  });

  it("puts what set a task off ahead of what the host wrote around it", () => {
    expect(aboutTask("# 规则「值班」触发\n\n本人的规则：有人报障就先查。", { problem: "网关连不上", origin: "rule:r1" })).toEqual({ about: "网关连不上\n# 规则「值班」触发\n\n本人的规则：有人报障就先查。", problem: "网关连不上", origin: "rule:r1" });
    // A flow's stage has only its task; a task handed over by hand is nobody's report.
    expect(aboutTask("写网关迁移的方案", { problem: "", origin: "item:i1" }).problem).toBe("写网关迁移的方案");
    expect(aboutTask("写网关迁移的方案").problem).toBe("");
    expect(setOff("agent", { rule: { id: "r1" }, triggers: [{ problem: "网关连不上" }, { problem: "" }, { problem: "网关连不上" }, { problem: "域名过期" }] })).toEqual({ problem: "网关连不上\n域名过期", origin: "rule:r1" });
    expect(setOff("agent", { problem: "有人问网关" })).toEqual({ problem: "有人问网关", origin: null });
    expect([setOff("flow-stage", { itemId: "i1" }).origin, setOff("ask", { itemId: "i1" }).origin]).toEqual(["item:i1", null]);
  });

  it("takes them from the messages, the item and the exchange before", async () => {
    const app = await testApp();
    const t = await createThread(app, { spaceId: "personal", channel: "web", title: "网关", userId: "owner" });
    const say = async (role: "user" | "assistant", text: string, at: string, meta: Record<string, unknown> = {}) => { await run(app.db, "update messages set created_at = ? where id = ?", at, await addMessage(app, t.id, role, text, null, meta)); };
    await say("user", "更早的问题", "2026-12-01T00:00:00.000Z");
    await say("assistant", "更早的回答", "2026-12-01T00:01:00.000Z");
    await say("user", "证书谁在管", "2026-12-01T00:02:00.000Z");
    await say("assistant", "先查一下", "2026-12-01T00:03:00.000Z", { interim: true });
    await say("assistant", "小王在管", "2026-12-01T00:04:00.000Z");
    await say("user", "那现在呢", "2026-12-01T00:05:00.000Z", { quote: { text: "今晚过期" }, context: "群里：先换证书" });
    const last = await threadMessages(app, t.id, { limit: 1 });
    expect(await turnWords(app, t, last, { item: { id: "i1", title: "网关迁移", via: "linked" } }, "owner")).toEqual({
      text: "那现在呢", quote: "今晚过期", titles: ["网关迁移", undefined], name: "网关", asked: "证书谁在管", answered: "小王在管", around: "群里：先换证书", before: null,
    });
    // A message on the chat's record: the talk before it is read from there. One that was given no talk around it goes without.
    const heard = (id: string, text: string, ms: number) => run(app.db, "insert into lark_messages(message_id, chat_id, thread_id, content, create_ms) values(?,'oc_team','omt_1',?,?)", id, text, ms);
    await heard("om_first", "网关今天一直连不上", 1);
    await heard("om_ask", "看一下", 2);
    await say("user", "看一下", "2026-12-01T00:06:00.000Z", { context: "群里的几行", externalId: "om_ask" });
    expect((await turnWords(app, t, await threadMessages(app, t.id, { limit: 1 }), {}, "owner")).before).toEqual({ chatId: "oc_team", began: "网关今天一直连不上", lately: [] });
    await say("user", "看一下", "2026-12-01T00:07:00.000Z", { externalId: "om_ask" });
    expect(await turnWords(app, t, await threadMessages(app, t.id, { limit: 1 }), {}, "owner")).not.toHaveProperty("before");
    app.db.close();
  });
});

describe("memories for a turn", () => {
  it("asks more of an old one and of one from elsewhere, and leaves the reranker out unless told otherwise", async () => {
    const app = await testApp();
    app.config.embeddings.provider = "local";
    // Every memory is as near as the others.
    setEmbedderForTests({ id: "test:same", async embed(texts) { return texts.map((t) => (/问/.test(t) ? new Float32Array([1, 0]) : new Float32Array([0.66, Math.sqrt(1 - 0.66 ** 2)]))); } });
    await createSpace(app, { id: "team", name: "项目 A", kind: "project" });
    const note = async (spaceId: string, content: string, days: number) => { const m = await remember(app, { spaceId, kind: "fact", content }); await run(app.db, "update memories set created_at = ? where id = ?", new Date(Date.now() - days * 86_400_000).toISOString(), m.id); await reindexMemory(app, m.id); return m.id; };
    const fresh = await note("team", "项目 A 的网关这周换证书。", 0), week = await note("team", "项目 A 的发布窗口改到周四。", 7), old = await note("team", "项目 A 去年的值班表已经作废。", 300), other = await note("personal", "本人的差旅报销走新流程。", 0);
    await embedPendingRows(app);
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
