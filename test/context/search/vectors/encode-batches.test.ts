import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { seqEach } from "../../../../src/core/seq.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { remember, updateMemoryText } from "../../../../src/context/memory/store.ts";
import { recordFinding } from "../../../../src/context/sources/findings.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import {
  EMBEDDING_TEST_TEXT, embeddingHealth, embeddingStatus, embedPending, embedPendingFindings, embedPendingMemories, embedPendingPages, resetEmbedder, resumeEmbedding, setEmbedderForTests,
} from "../../../../src/context/search/vectors/embeddings.ts";
import { asFloats, isPacked, toFloats } from "../../../../src/context/search/vectors/vector-codec.ts";
import { testApp } from "../../../helpers.ts";
import { backlog, waiting } from "./backlog.ts";

/** 每次送给模型的那一批，按先后。 */
const sent: string[][] = [];
/** 模型算到一半时发生的事，只发生一次。 */
let meanwhile: (() => unknown) | null = null;
/** 服务不收的文字，和服务整个不行了。 */
let refuses: (text: string) => boolean = () => false, broken = () => false;
const model = {
  id: "test:batches",
  async embed(texts: string[]) {
    sent.push(texts);
    const act = meanwhile;
    meanwhile = null;
    await act?.();
    if (broken() || texts.some(refuses)) throw new Error("HTTP 400 内容不合规");
    return texts.map((t) => new Float32Array(t.includes("旧") ? [1, 0] : [0, 1]));
  },
};
let app: App;
beforeEach(async () => {
  app = await testApp();
  app.config.embeddings.provider = "local";
  sent.length = 0;
  meanwhile = null;
  refuses = () => false;
  broken = () => false;
  setEmbedderForTests(model);
});
afterEach(() => {
  vi.useRealTimers();
  resetEmbedder();
  app.db.close();
});

const numbers = (batch: string[]) => batch.map((t) => Number(/第 (\d+) 段/.exec(t)?.[1])).sort((a, b) => a - b);

describe("片段按空间轮流，新的先算", () => {
  it("两个空间都有积压时一批一个空间，评审用的工作区不算", async () => {
    await createSpace(app, { id: "shop", name: "项目甲", kind: "project" });
    await createSpace(app, { id: "wt-review", name: "评审用的工作区", kind: "repo" });
    await backlog(app, "personal", "笔记", 100);
    await backlog(app, "shop", "商城", 100);
    await backlog(app, "wt-review", "工作区", 40);
    for (let i = 0; i < 4; i++) expect(await embedPending(app, 10)).toBe(10);
    const names = sent.map((batch) => [...new Set(batch.map((t) => t.split("\n")[0]))].join());
    expect(names[0]).not.toBe(names[1]);
    expect(names).toEqual([names[0], names[1], names[0], names[1]]);
    while (await embedPending(app, 64)) { /* 一批一批算完 */ }
    expect(await waiting(app)).toBe(40);
  });

  it("同一空间里新写的先算，每批留一小份给最旧的，旧的一直在推进", async () => {
    await backlog(app, "personal", "笔记", 200);
    await embedPending(app, 32);
    expect(numbers(sent[0])).toEqual([0, 1, 2, 3, ...Array.from({ length: 28 }, (_, i) => 172 + i)]);
    await upsertSource(app, { spaceId: "personal", kind: "note", uri: "fresh", title: "退款说明", text: "刚写的退款说明。" });
    await embedPending(app, 32);
    expect(sent[1].filter((t) => t.includes("刚写的退款说明"))).toHaveLength(1);
    expect(numbers(sent[1].filter((t) => /第 \d+ 段/.test(t))).slice(0, 4)).toEqual([4, 5, 6, 7]);
    // 一批只有一条的服务，旧的也轮得到。
    sent.length = 0;
    for (let i = 0; i < 16; i++) await embedPending(app, 1);
    expect(numbers(sent.flat()).slice(0, 2)).toEqual([8, 9]);
  });

  it("一个空间不够一批就接着取下一个：批数不比不分空间时多", async () => {
    await createSpace(app, { id: "shop", name: "项目甲", kind: "project" });
    await createSpace(app, { id: "refund", name: "项目乙", kind: "project" });
    for (const space of ["personal", "shop", "refund"]) await backlog(app, space, space, 20);
    while (await embedPending(app, 32)) { /* 一批一批算完 */ }
    expect(sent.map((b) => b.length)).toEqual([32, 28]);
    expect(new Set(sent.flat()).size).toBe(60);
  });
});

describe("算的过程中内容变了，这次的结果不要", () => {
  const vectorOf = async (sql: string, ...params: string[]) => {
    const v = (await one<{ embedding: Uint8Array | null }>(app.db, sql, ...params))?.embedding;
    return v ? [...(isPacked(v) ? toFloats(v) : asFloats(v))].map(Math.round) : null;
  };

  it("记忆", async () => {
    const m = await remember(app, { spaceId: "personal", kind: "fact", content: "旧的退款时限是三天。" });
    meanwhile = () => updateMemoryText(app, m.id, { content: "退款时限改成七天了。" });
    await embedPendingMemories(app);
    expect(await vectorOf("select embedding from memories where id = ?", m.id)).toBeNull();
    await embedPendingMemories(app);
    expect(sent.at(-1)).toEqual(["退款时限改成七天了。"]);
    expect(await vectorOf("select embedding from memories where id = ?", m.id)).toEqual([0, 1]);
  });

  it("片段删掉重写时 SQLite 会把编号发给新的那段", async () => {
    const save = (text: string) => upsertSource(app, { spaceId: "personal", kind: "note", uri: "refund", title: "退款", text });
    await save("旧的说明。");
    meanwhile = () => save("新的说明。");
    await embedPending(app);
    expect(await vectorOf("select embedding from chunks where text = ?", "新的说明。")).toBeNull();
    await embedPending(app);
    expect(await vectorOf("select embedding from chunks where text = ?", "新的说明。")).toEqual([0, 1]);
  });

  it("整理结果连它的主题一起核对", async () => {
    const { id } = await upsertSource(app, { spaceId: "personal", kind: "note", uri: "log", title: "记录", text: "回滚就好了。" });
    await recordFinding(app, { kind: "result", summary: "回滚后恢复。", topic: "旧网关", refs: [`src:${id}#L1`] }, { userId: "owner", runId: null, by: "ingest" });
    meanwhile = () => run(app.db, "update source_findings set topic = '网关'");
    await embedPendingFindings(app);
    expect(await waiting(app, "source_findings")).toBe(1);
    await embedPendingFindings(app);
    expect(await vectorOf("select embedding from source_findings")).toEqual([0, 1]);
  });
});

describe("服务不收其中几条", () => {
  const later = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000);
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); });

  it("别的照常算完，那一条隔一阵单独再试，一次比一次隔得久", async () => {
    await backlog(app, "personal", "笔记", 60);
    await upsertSource(app, { spaceId: "personal", kind: "note", uri: "bad", title: "公告", text: "拒收的一段。" });
    refuses = (t) => t.includes("拒收");
    while (await embedPending(app)) { /* 一批一批算完 */ }
    expect(await all(app.db, "select text from chunks where embedding is null")).toEqual([{ text: "拒收的一段。" }]);
    const tries = () => sent.filter((b) => b.some(refuses)).length;
    // 三十二条对半拆到剩它自己，一共送六次。
    expect(tries()).toBeLessThanOrEqual(6);
    expect(embeddingHealth(app)).toEqual({ lastMs: 0, lastError: null });

    const first = tries();
    later(5);
    expect(await embedPending(app)).toBe(0);
    expect(tries()).toBe(first);
    later(6);
    await embedPending(app);
    expect(sent.filter((b) => b.some(refuses)).at(-1)).toHaveLength(1);
    expect(tries()).toBe(first + 1);
    later(11);
    await embedPending(app);
    expect(tries()).toBe(first + 1);
    later(60);
    await embedPending(app);
    expect(tries()).toBe(first + 2);
    refuses = () => false;
    later(6 * 60 + 1);
    // 上一批就是单独再试的，这一批先让给别的。
    await embedPending(app);
    await embedPending(app);
    expect(await waiting(app)).toBe(0);
  });

  it("记忆也一样：被退的不挡后面的，改过就马上再试", async () => {
    await seqEach(Array.from({ length: 5 }), (_, i) => remember(app, { spaceId: "personal", kind: "fact", content: i === 2 ? "拒收的记忆内容。" : `退款规则第 ${i} 条写在手册里。` }));
    refuses = (t) => t.includes("拒收");
    for (let i = 0; i < 6; i++) await embedPendingMemories(app, 2);
    const left = await all<{ id: string; content: string }>(app.db, "select id, content from memories where embedding is null");
    expect(left.map((m) => m.content)).toEqual(["拒收的记忆内容。"]);
    await updateMemoryText(app, left[0].id, { content: "改好的记忆内容。" });
    await embedPendingMemories(app, 2);
    expect(await waiting(app, "memories")).toBe(0);
  });

  it("再试时收下了一条，别的也不用等到各自的时候", async () => {
    await backlog(app, "personal", "笔记", 10);
    refuses = (t) => /第 [357] 段/.test(t);
    while (await embedPending(app)) { /* 一批一批算完 */ }
    expect(await waiting(app)).toBe(3);
    later(11);
    refuses = (t) => t.includes("第 3 段");
    await embedPending(app);
    await embedPending(app);
    expect(await all(app.db, "select text from chunks where embedding is null")).toEqual([{ text: "笔记 第 3 段" }]);
  });

  it("只剩不收的那些，一条条再试又都没收：不当成服务的事", async () => {
    await backlog(app, "personal", "笔记", 42);
    refuses = (t) => /第 \d 段/.test(t);
    while (await embedPending(app)) { /* 一批一批算完 */ }
    expect(await waiting(app)).toBe(10);
    later(11);
    sent.length = 0;
    for (let i = 0; i < 25; i++) await embedPending(app);
    expect(sent.filter((b) => b.some(refuses))).toHaveLength(10);
    expect(embeddingHealth(app)).not.toHaveProperty("writeError");
  });

  it("一页里有一段不收，其余的段先存下，这一页仍算没算完", async () => {
    const filler = (word: string) => Array.from({ length: 30 }, (_, i) => `${word}的第 ${i} 条说明，写给第一次接手的人看。`).join("\n");
    await writePage(app, "personal", "guide", { meta: { title: "网关手册" }, body: `## 部署\n${filler("部署")}\n## 排查\n${filler("拒收")}` }, { commit: false });
    await writePage(app, "personal", "other", { meta: { title: "报销手册" }, body: filler("报销") }, { commit: false });
    refuses = (t) => t.includes("拒收");
    while (await embedPendingPages(app)) { /* 一批一批算完 */ }
    const stored = async () => (await one<{ sections: string }>(app.db, "select sections from page_vectors where page_id = 'personal/guide'"))?.sections ?? "[]";
    expect(JSON.parse(await stored()).map((s: { heading: string }) => s.heading)).toContain("部署");
    expect(await stored()).not.toContain("排查");
    expect((await embeddingStatus(app)).pending).toBe(1);
    refuses = () => false;
    sent.length = 0;
    later(11);
    while (await embedPendingPages(app)) { /* 一批一批算完 */ }
    expect(sent.flat().every((t) => t.includes("拒收"))).toBe(true);
    expect(await stored()).toContain("排查");
    expect((await embeddingStatus(app)).pending).toBe(0);
  });

  it("什么都不收就是服务的事：整个停三十秒，不怪哪一条", async () => {
    await backlog(app, "personal", "笔记", 40);
    broken = () => true;
    expect(await embedPending(app)).toBe(0);
    expect(embeddingHealth(app).writeError).toContain("HTTP 400");
    const tried = sent.length;
    expect(tried).toBeLessThanOrEqual(2);
    expect(await embedPending(app)).toBe(0);
    expect(sent).toHaveLength(tried);
    broken = () => false;
    resumeEmbedding(app);
    while (await embedPending(app)) { /* 一批一批算完 */ }
    expect(await waiting(app)).toBe(0);
  });

  it("正拆开找是哪一条时服务断了：不把后面的都当成不收", async () => {
    await backlog(app, "personal", "笔记", 32);
    refuses = (t) => t.includes("第 3 段");
    broken = () => sent.length > 4;
    expect(await embedPending(app)).toBe(0);
    expect(embeddingHealth(app).writeError).toContain("HTTP 400");
    expect((await embeddingStatus(app)).queues.find((q) => q.id === "chunks")).toEqual({ id: "chunks", label: "材料片段", pending: 32 });
  });

  it("只收那句检测的话，别的一条接一条都不收：也当成服务的事", async () => {
    await backlog(app, "personal", "笔记", 20);
    refuses = (t) => t !== EMBEDDING_TEST_TEXT;
    for (let i = 0; i < 20; i++) await embedPending(app, 1);
    expect(embeddingHealth(app).writeError).toContain("HTTP 400");
    expect(sent.filter((b) => b.some(refuses))).toHaveLength(8);
    expect((await embeddingStatus(app)).queues.find((q) => q.id === "chunks")).toEqual({ id: "chunks", label: "材料片段", pending: 20, refused: 8, reason: "HTTP 400 内容不合规" });
  });
});

it("向量状态按类列出还差多少", async () => {
  await backlog(app, "personal", "笔记", 3);
  await remember(app, { spaceId: "personal", kind: "fact", content: "退款规则写在手册里。" });
  await writePage(app, "personal", "guide", { meta: { title: "手册" }, body: "退款说明。" }, { commit: false });
  const status = await embeddingStatus(app);
  expect(status.queues).toEqual([
    { id: "pages", label: "Wiki 页", pending: 1 }, { id: "memories", label: "记忆", pending: 1 }, { id: "asks", label: "问法", pending: 0 },
    { id: "chunks", label: "材料片段", pending: 3 }, { id: "findings", label: "整理结果", pending: 0 }, { id: "uses", label: "以往用过", pending: 0 },
  ]);
  expect(status.pending).toBe(5);
});
