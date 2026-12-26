import { describe, expect, it } from "vitest";
import { callTool } from "../../../src/agents/tools.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { itemEvents, listItems, upsertItem } from "../../../src/context/items/store.ts";
import { createCard, dueCards, reviewCard } from "../../../src/loops/learn/cards.ts";
import { listMemories, memoryHistory, remember, supersede } from "../../../src/context/memory/store.ts";
import { search } from "../../../src/context/search/search.ts";
import { importText } from "../../../src/context/sources/import.ts";
import { appendToSource, deleteSource, markIngestedTo, readSource, upsertSource } from "../../../src/context/sources/store.ts";
import { listPages, pageContext, readPage, writePage } from "../../../src/context/wiki/store.ts";
import { testApp } from "../../helpers.ts";

describe("sources and search", () => {
  it("finds Chinese text, code symbols and keeps only the latest original", async () => {
    const app = await testApp();
    const doc = await importText(app, "personal", { title: "项目A 约定", text: "# 项目A\n\n## 预算\n项目A 的预算上限是 80 元，由小王负责。\n" });
    await upsertSource(app, { spaceId: "personal", kind: "code", uri: "src/budget.ts", title: "src/budget.ts", text: "export function checkBudget(limit: number) {\n  return limit <= 80;\n}\n" });
    const zh = await search(app, "预算上限是多少", { userId: "owner" });
    expect(zh[0].sourceId).toBe(doc.id);
    expect(zh[0].path).toBe("项目A / 预算");
    const sym = await search(app, "checkBudget", { userId: "owner" });
    expect(sym[0].uri).toBe("src/budget.ts");
    expect(sym[0].via).toContain("符号");

    const again = await upsertSource(app, { spaceId: "personal", kind: "note", uri: ((await readSource(app, doc.id)).source.uri), title: "项目A 约定", text: "# 项目A\n\n## 预算\n预算上限改为 120 元。\n" });
    expect(again).toEqual({ id: doc.id, status: "updated" });
    expect((await search(app, "80 元 小王负责", { userId: "owner" })).some((h) => h.sourceId === doc.id && h.snippet.includes("80"))).toBe(false);
    expect((await upsertSource(app, { spaceId: "personal", kind: "note", uri: (await readSource(app, doc.id)).source.uri, title: "x", text: "# 项目A\n\n## 预算\n预算上限改为 120 元。\n" })).status).toBe("unchanged");

    await deleteSource(app, doc.id);
    expect((await readSource(app, doc.id)).source.deletedAt).toBeTruthy();
    expect((await search(app, "预算上限", { userId: "owner" })).some((h) => h.sourceId === doc.id)).toBe(false);
  });

  it("keeps spaces apart unless asked", async () => {
    const app = await testApp();
    await createSpace(app, { id: "english", name: "英语", kind: "learning" });
    await importText(app, "english", { title: "words", text: "serendipity 意外发现的好运" });
    expect(await search(app, "serendipity", { userId: "owner", spaces: ["personal"] })).toHaveLength(0);
    expect(await search(app, "serendipity", { userId: "owner", spaces: ["english"] })).toHaveLength(1);
  });

  it("appends chat lines and remembers where new content starts", async () => {
    const app = await testApp();
    const a = await appendToSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_1", title: "群", lines: ["[10:00] 甲: 你好"] });
    const b = await appendToSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_1", title: "群", lines: ["[10:01] 乙: 收到", "[10:02] 甲: 明天开会"] });
    expect(b.appendedFrom).toBe(2);
    expect((await readSource(app, a.id)).text.split("\n")).toHaveLength(3);
    // Nothing has read the first line yet: what is unread still begins there.
    expect((await readSource(app, a.id)).source.meta.appendedFrom).toBe(1);
    // Once a run was handed the chat this far, the next lines are where the unread part begins.
    await markIngestedTo(app, a.id);
    await appendToSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_1", title: "群", lines: ["[10:03] 乙: 好"] });
    expect((await readSource(app, a.id)).source.meta.appendedFrom).toBe(4);
  });
});

describe("memories", () => {
  it("supersedes without losing history", async () => {
    const app = await testApp();
    const m1 = await remember(app, { spaceId: "personal", kind: "agreement", subject: "项目A 预算", content: "项目A 预算上限 80 元" });
    const m2 = await supersede(app, m1.id, { content: "项目A 预算上限 120 元（由 80 改为 120）" });
    expect((await listMemories(app, { status: "active" })).map((m) => m.id)).toEqual([m2.id]);
    const chain = await memoryHistory(app, m2.id);
    expect(chain.map((m) => [m.id, m.status])).toEqual([
      [m1.id, "superseded"],
      [m2.id, "active"],
    ]);
    expect(chain[0].validTo).toBe(chain[1].validFrom);
    await expect(() => supersede(app, m1.id, { content: "again" })).rejects.toThrow(/已不是当前有效/);
    const active = await search(app, "项目A 预算", { userId: "owner", types: ["memory"] });
    expect(active.map((h) => h.id)).toEqual([m2.id]);
    const all = await search(app, "项目A 预算", { userId: "owner", types: ["memory"], includeHistory: true });
    expect(all).toHaveLength(2);
  });
});

describe("items", () => {
  it("records every change on the timeline", async () => {
    const app = await testApp();
    const i = await upsertItem(app, undefined, { title: "交报销单", kind: "reminder", remindAt: "2026-10-19T09:00:00+09:00" }, "user");
    await upsertItem(app, i.id, { remindAt: "2026-10-20T09:00:00+09:00", note: "本人改期" }, "agent");
    await upsertItem(app, i.id, { status: "done" });
    const events = await itemEvents(app, i.id);
    expect(events.map((e) => e.kind)).toEqual(["created", "reminder-scheduled", "updated", "updated"]);
    expect(events[2].text).toContain("本人改期");
    expect(events[2].text).toContain("提醒");
    expect(await listItems(app, { status: "active" })).toHaveLength(0);
    expect((await listItems(app, { status: "all" }))[0].closedAt).toBeTruthy();
  });
});

describe("wiki", () => {
  it("indexes links and citations and flags stale sources", async () => {
    const app = await testApp();
    const s = await upsertSource(app, { spaceId: "personal", kind: "code", uri: "a.ts", title: "a.ts", text: "export const a = 1;\n" });
    await writePage(app, "personal", "overview", { meta: { title: "概览", summary: "整体" }, body: "见 [[flows/a|流程]]。定义在 [a.ts:1](src:a.ts#L1-L1)。" });
    await writePage(app, "personal", "flows/a", { meta: { title: "流程 A" }, body: "返回 [[overview]]" });
    expect((await listPages(app, "personal")).map((p) => p.slug).sort()).toEqual(["flows/a", "overview"]);
    const ctx = await pageContext(app, "personal", "flows/a");
    expect(ctx.backlinks.map((b) => b.slug)).toEqual(["overview"]);
    const c1 = await pageContext(app, "personal", "overview");
    expect(c1.sources).toMatchObject([{ sourceId: s.id, lineStart: 1, stale: false }]);
    await upsertSource(app, { spaceId: "personal", kind: "code", uri: "a.ts", title: "a.ts", text: "export const a = 2;\n" });
    expect((await pageContext(app, "personal", "overview")).sources[0].stale).toBe(true);
    expect((await listPages(app, "personal")).find((p) => p.slug === "overview")!.staleSources).toBe(1);
    expect((await search(app, "整体 概览", { userId: "owner", types: ["page"] }))[0].path).toBe("overview");
    expect((await readPage(app, "personal", "overview")).meta.title).toBe("概览");
    await expect(() => writePage(app, "personal", "../escape", { meta: { title: "x" }, body: "" })).rejects.toThrow();
  });
});

describe("tools", () => {
  it("enforces space scope and tool allow-lists", async () => {
    const app = await testApp();
    await createSpace(app, { id: "secret", name: "secret" });
    const s = await importText(app, "secret", { title: "s", text: "机密内容" });
    const ctx = { userId: "owner", app, runId: null, spaceId: "personal", spaces: ["personal"], tools: new Set(["read_source", "search"]), actor: "agent" as const };
    expect((await callTool(ctx, "read_source", { source: s.id })).isError).toBe(true);
    expect((await callTool(ctx, "search", { query: "机密", space: "secret" })).text).toMatch(/不能访问/);
    expect((await callTool(ctx, "remember", { content: "x", kind: "fact" })).text).toMatch(/不可用/);
    const { remember } = await import("../../../src/context/memory/store.ts");
    const foreign = await remember(app, { spaceId: "secret", kind: "fact", content: "外部记忆" });
    const writer = { ...ctx, tools: null };
    expect((await callTool(writer, "supersede", { memory_id: foreign.id, content: "改" })).text).toMatch(/不能修改空间 secret/);
    expect((await callTool(writer, "forget", { memory_id: foreign.id, reason: "x" })).isError).toBe(true);
    const open = { ...ctx, spaces: null, tools: null };
    const r = await callTool(open, "read_source", { source: s.id });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("机密内容");
    expect(r.text).toContain(`src:${s.id}#L1-L1`);
    const note = await importText(app, "personal", { title: "记录", text: "正文示例" });
    const w = await callTool({ ...open, role: "wiki-writer" }, "write_page", { page: "notes/x", title: "X", summary: "s", body: `# X\n正文示例[记录](src:${note.id}#L1)` });
    expect(w.text).toMatch(/已创建页面/);
    expect((await readPage(app, "personal", "notes/x")).body.startsWith("正文")).toBe(true);
  });
});

describe("cards", () => {
  it("schedules with FSRS and dedupes", async () => {
    const app = await testApp();
    const { card } = await createCard(app, { userId: "owner", spaceId: "personal", front: "serendipity", back: "意外发现的好运" });
    expect((await createCard(app, { userId: "owner", spaceId: "personal", front: "serendipity", back: "x" })).created).toBe(false);
    expect((await dueCards(app, { userId: "owner" })).map((c) => c.id)).toEqual([card.id]);
    const after = await reviewCard(app, card.id, 3, "owner");
    expect(new Date(after.dueAt).getTime()).toBeGreaterThan(Date.now());
    expect(await dueCards(app, { userId: "owner" })).toHaveLength(0);
  });
});
