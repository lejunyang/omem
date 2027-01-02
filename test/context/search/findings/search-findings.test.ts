import { afterEach, describe, expect, it, vi } from "vitest";
import "../../../../src/app/module-code.ts";
import { persistChatMessages } from "../../../../src/adapters/channels/lark/messages/lark-messages.ts";
import { callTool } from "../../../../src/agents/tools.ts";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, linkIdentity, personalSpaceId } from "../../../../src/core/users.ts";
import { planRecut, recutSome } from "../../../../src/context/sources/chunk-index.ts";
import { recordFinding, reviseFinding, type FindingInput } from "../../../../src/context/sources/findings.ts";
import { moveSource } from "../../../../src/context/sources/intake/archive.ts";
import { deleteSource, upsertSource } from "../../../../src/context/sources/store.ts";
import { openingLeads } from "../../../../src/context/search/opening/opening.ts";
import { presentHits } from "../../../../src/context/search/present.ts";
import { reconcileRows } from "../../../../src/context/search/rows/store.ts";
import { search } from "../../../../src/context/search/search.ts";
import { embedPending, embedPendingRows, resetEmbedder, setEmbedderForTests } from "../../../../src/context/search/vectors/embeddings.ts";
import { embeddedVectorCounts, pendingVectorCount } from "../../../../src/context/search/vectors/embedding-index.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { hitFilter } from "../../../../src/kernel/identity/visibility.ts";
import { testApp } from "../../../helpers.ts";
import { cutAsBefore } from "../../sources/chat/chat-lines.ts";

// What was said in the chat is far from the question; what was noted of it is near.
const NEAR: [RegExp, number][] = [[/付款回调超时/, 1], [/网关证书/, 0.8], [/排班/, 0.1]];
const embedder = { id: "test:findings", async embed(texts: string[]) {
  return texts.map((t) => { const c = NEAR.find(([re]) => re.test(t))?.[1] ?? 0; return new Float32Array([c, Math.sqrt(1 - c * c)]); });
} };
const CHAT = ["[12-03 10:21] 小王：又挂了，帮看下", "[12-03 10:25] 小林：我看看日志", "[12-03 11:02] 小林：回滚就好了", ...Array.from({ length: 60 }, (_, i) => `[12-04 09:${String(i).padStart(2, "0")}] 小王：第 ${i} 条，和上面的事没有关系，只是把这一段撑长一些好另起一片`), "[12-05 14:00] 小林：证书换好了"];
async function setup() {
  const app = await testApp();
  app.config.embeddings.provider = "local";
  app.config.rerank.enabled = false;
  setEmbedderForTests(embedder);
  for (const [id, name] of [["mei", "小梅"], ["lin", "小林"]] as const) await createUser(app, { id, name });
  await createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  await createSpace(app, { id: "closed", name: "只有小梅能看", kind: "project" });
  for (const u of ["mei", "lin"]) await addMember(app, "team", u, "editor");
  await addMember(app, "closed", "mei", "editor");
  const chat = (await upsertSource(app, { spaceId: "team", kind: "chat", uri: "lark:oc_1", title: "值班群", text: CHAT.join("\n") })).id;
  const secret = (await upsertSource(app, { spaceId: "closed", kind: "doc", uri: "docs/keys", title: "密钥清单", text: "密钥放在保险柜。" })).id;
  const note = (input: Partial<FindingInput> & { summary: string; refs: string[] }) => recordFinding(app, { kind: "result", ...input }, { userId: "owner", runId: null, by: "ingest" });
  return { app, chat, secret, note };
}
const ready = async (app: App) => { while (await embedPending(app)) {} while (await embedPendingRows(app)) {} };
const rows = (app: App) => all<{ item: string; space_id: string; title: string; text: string; place: string; embedded: number }>(app.db,
  "select item, space_id, title, text, place, embedding is not null embedded from search_rows where kind = 'findings' order by id");
const found = async (app: App, userId: string, query: string, extra: object = {}) =>
  (await search(app, query, { userId, visible: await hitFilter(app, userId), only: ["sources"], ...extra })).filter((h) => h.via.includes("整理结果"));
afterEach(() => { resetEmbedder(); vi.useRealTimers(); });

describe("materials by what was noted when they were read", () => {
  it("brings back the lines a sentence cites, the sentence first", async () => {
    const { app, chat, secret, note } = await setup();
    await note({ summary: "付款回调超时是网关升级引起的，回滚后恢复。", refs: [`src:${chat}#L1-L3`] });
    await note({ summary: "网关证书已经换好。", refs: [`src:${chat}#L64`], topic: "证书" });
    await note({ summary: "下周的排班已经定了。", refs: [`src:${chat}#L4`] });
    await ready(app);
    const hits = await found(app, "lin", "付款回调超时怎么处理");
    const day = new Date().toISOString().slice(5, 10);
    expect(hits.map((h) => h.snippet.split("\n")[0])).toEqual([`整理结果（${day}）：付款回调超时是网关升级引起的，回滚后恢复。`, `整理结果（${day}）：网关证书已经换好。`]);
    expect([hits[0].lineStart, hits[1].lineEnd]).toEqual([1, 64]);
    expect(hits[0].snippet).toContain("又挂了，帮看下");
    expect(hits[0]).not.toHaveProperty("said");
    expect((await presentHits(app, hits, "付款回调超时怎么处理"))[0].display.text).toContain("回滚后恢复");
    // Turned off; another kind of material; another space.
    for (const extra of [{ routes: { findings: false } }, { only: ["doc"] }, { spaces: ["personal"] }, { sourceIds: [secret] }]) expect(await found(app, "lin", "付款回调超时怎么处理", extra)).toEqual([]);
    expect((await found(app, "lin", "付款回调超时怎么处理", { sourceIds: [chat] })).length).toBe(2);
    app.db.close();
  });

  it("keeps the sentence from those who may not read all it cites, and the lines from those who may not read them", async () => {
    const { app, chat, secret, note } = await setup();
    await note({ summary: "付款回调超时时用保险柜里的密钥重启。", refs: [`src:${chat}#L1-L3`, `src:${secret}#L1`] });
    await ready(app);
    const [hit] = await found(app, "lin", "付款回调超时怎么处理");
    expect([hit.sourceId, hit.snippet.includes("密钥")]).toEqual([chat, false]);
    await note({ summary: "付款回调超时要找保管密钥的人。", refs: [`src:${secret}#L1`] });
    await ready(app);
    expect((await found(app, "lin", "付款回调超时怎么处理")).map((h) => h.sourceId)).toEqual([chat]);
    expect((await found(app, "mei", "付款回调超时怎么处理")).map((h) => h.sourceId).sort()).toEqual([chat, secret].sort());
    app.db.close();
  });

  it("tells a newcomer nothing of the talk before they came", async () => {
    const { app, note } = await setup();
    await linkIdentity(app, "lin", "lark", "ou_lin");
    const at = (i: number) => Date.now() - 86_400_000 + i * 60_000;
    await persistChatMessages(app, { chatId: "oc_2", spaceId: "closed", name: "项目群", messages: Array.from({ length: 70 }, (_, i) => ({
      message_id: `om_${i}`, create_time: String(at(i)), msg_type: "text", content: JSON.stringify({ text: i < 30 ? `早先第 ${i} 条` : `后来第 ${i} 条` }), sender: { id: "ou_wu", name: "小吴" },
    })) });
    const chat = (await one<{ id: string }>(app.db, "select id from sources where uri = 'lark:oc_2'"))!.id;
    await run(app.db, "insert into lark_chat_members(chat_id, user_id, since_ms, since_checked, listed_at) values('oc_2', 'lin', ?, 1, ?)", at(30), new Date().toISOString());
    // About what was said before; it also cites a line they may read. Only the sentence leads there: the passages have no vectors.
    await note({ summary: "付款回调超时是网关升级引起的。", refs: [`src:${chat}#L50`, `src:${chat}#L5`] });
    await ready(app);
    await run(app.db, "update chunks set embedding = null where source_id = ?", chat);
    const mine = personalSpaceId("lin"), look = async (query: string) => (await callTool({ app, runId: null, spaceId: mine, spaces: [mine], tools: null, actor: "agent", userId: "lin" }, "search", { query })).text;
    expect(await look("付款回调超时")).not.toContain(chat);
    const seen = await look("付款回调超时 后来第 50 条");
    expect([seen.includes(chat), seen.includes("网关升级"), seen.includes("早先")]).toEqual([true, false, false]);
    expect((await found(app, "mei", "付款回调超时"))[0].snippet).toContain("网关升级");
    app.db.close();
  });

  it("leaves out what was corrected, what was wrong and what the lines no longer say", async () => {
    const { app, chat, note } = await setup();
    const doc = (await upsertSource(app, { spaceId: "team", kind: "doc", uri: "docs/pay", title: "支付手册", text: "# 支付手册\n\n回调超过三秒算超时。" })).id;
    const wrong = await note({ summary: "付款回调超时是机房断电。", refs: [`src:${chat}#L1-L3`] });
    await note({ summary: "付款回调超时的门槛是三秒。", refs: [`src:${doc}#L3`] });
    await ready(app);
    expect((await found(app, "lin", "付款回调超时怎么处理")).length).toBe(2);
    const w = { userId: "owner", runId: null, by: "user:owner" };
    const fixed = await reviseFinding(app, wrong, { patch: { summary: "付款回调超时是网关升级引起的。" }, reason: "记错了" }, w);
    await upsertSource(app, { spaceId: "team", kind: "doc", uri: "docs/pay", title: "支付手册", text: "# 支付手册\n\n改成五秒了。" });
    await ready(app);
    expect((await found(app, "lin", "付款回调超时怎么处理")).map((h) => h.snippet.split("：")[1].split("\n")[0])).toEqual(["付款回调超时是网关升级引起的。"]);
    expect((await rows(app)).map((r) => r.text)).toEqual(["付款回调超时的门槛是三秒。", "付款回调超时是网关升级引起的。"]);
    await reviseFinding(app, fixed, { retract: true, reason: "也不对" }, w);
    await ready(app);
    expect(await found(app, "lin", "付款回调超时怎么处理")).toEqual([]);
    app.db.close();
  });

  it("follows lines that moved, and looks three months back", async () => {
    const { app, note } = await setup();
    const long = Array.from({ length: 80 }, (_, i) => `## 第 ${i} 节\n\n这一节说的是别的事情，写得长一些，好让它自己成为一片，不和前后的内容放在一起。`).join("\n\n");
    const doc = (await upsertSource(app, { spaceId: "team", kind: "doc", uri: "docs/pay", title: "支付手册", text: "回调超过三秒算超时。" })).id;
    await note({ summary: "付款回调超时的门槛是三秒。", refs: [`src:${doc}#L1`] });
    await upsertSource(app, { spaceId: "team", kind: "doc", uri: "docs/pay", title: "支付手册", text: `${long}\n\n回调超过三秒算超时。` });
    await ready(app);
    const [hit] = await found(app, "lin", "付款回调超时怎么处理");
    expect(hit.lineEnd).toBe(long.split("\n").length + 2);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 91 * 86_400_000 });
    expect(await found(app, "lin", "付款回调超时怎么处理")).toEqual([]);
    // Its vector goes, and is not made again.
    await reconcileRows(app);
    expect([await rows(app), await pendingVectorCount(app)]).toEqual([[], 0]);
    app.db.close();
  });

  it("goes where its material goes, and with it", async () => {
    const { app, chat, note } = await setup();
    await note({ summary: "付款回调超时是网关升级引起的。", refs: [`src:${chat}#L1-L3`] });
    await ready(app);
    await moveSource(app, chat, "closed", "归到项目里");
    const moved = await rows(app);
    expect(moved).toMatchObject([{ space_id: "closed", embedded: 1 }]);
    const look = async (userId: string, spaces: string[]) => (await found(app, userId, "付款回调超时怎么处理", { spaces })).map((h) => h.sourceId);
    expect([await look("mei", ["closed"]), await look("mei", ["team"]), await look("lin", ["closed", "team"])]).toEqual([[chat], [], []]);
    await reconcileRows(app);
    expect(await rows(app)).toEqual(moved);
    await deleteSource(app, chat);
    expect(await look("mei", ["closed"])).toEqual([]);
    await reconcileRows(app);
    expect(await rows(app)).toEqual([]);
    app.db.close();
  });

  it("brings back the piece of a long message the sentence is about", async () => {
    const { app, note } = await setup();
    const log = `[12-06 09:00] 小王：${"日志里都是别的内容。".repeat(400)}最后一行是网关返回五百。${"再往后又是别的内容。".repeat(300)}`;
    const chat = (await upsertSource(app, { spaceId: "team", kind: "chat", uri: "lark:oc_3", title: "日志群", text: ["[12-06 08:59] 小林：发一下日志", log, "[12-06 09:10] 小林：好了"].join("\n") })).id;
    await note({ summary: "付款回调超时的日志里，最后一行是网关返回五百。", refs: [`src:${chat}#L2`] });
    await ready(app);
    const [hit] = await found(app, "lin", "付款回调超时怎么处理");
    expect([hit.sourceId, hit.lineStart, hit.lineEnd]).toEqual([chat, 2, 2]);
    expect((await one<{ text: string }>(app.db, "select text from chunks where id = ?", Number(hit.id)))!.text).toContain("最后一行是网关返回五百。");
    app.db.close();
  });

  it("brings them back from a chat that was cut another way since, and a page's citation stays on its line", async () => {
    const { app, chat, note } = await setup();
    await cutAsBefore(app, chat);
    await note({ summary: "付款回调超时是网关升级引起的，回滚后恢复。", refs: [`src:${chat}#L1-L3`] });
    await note({ summary: "网关证书已经换好。", refs: [`src:${chat}#L64`], topic: "证书" });
    await writePage(app, "team", "cases/证书", { meta: { title: "证书过期" }, body: `证书已经换好。[依据](src:${chat}#L64)` });
    const look = async () => {
      await ready(app);
      const hits = await found(app, "lin", "付款回调超时怎么处理");
      const [cite] = await all<{ line: number; fresh: number }>(app.db, "select c.line_start line, c.hash = s.hash fresh from page_cites c join sources s on s.id = c.source_id where c.source_id = ?", chat);
      const held = await all<{ text: string }>(app.db, "select text from chunks where source_id = ? and line_start <= ? and line_end >= ?", chat, cite.line, cite.line);
      expect([cite, held.every((c) => c.text.includes("证书换好了")), held.length > 0]).toEqual([{ line: 64, fresh: 1 }, true, true]);
      return hits.map((h) => [h.lineStart, h.lineEnd]);
    };
    expect(await look()).toEqual([[1, 24], [41, 64]]);
    expect((await recutSome(app, (await planRecut(app, chat))!, 100))!.done).toBe(true);
    const [first, last] = await look();
    expect([first[0], first[1]! >= 3, first[1] !== 24, last[1]]).toEqual([1, true, true, 64]);
    app.db.close();
  });

  it("counts them with the other vectors", async () => {
    const { app, chat, note } = await setup();
    await ready(app);
    const before = await embeddedVectorCounts(app);
    await note({ summary: "付款回调超时已经恢复。", refs: [`src:${chat}#L1-L3`] });
    expect(await pendingVectorCount(app)).toBe(1);
    await ready(app);
    expect(await pendingVectorCount(app)).toBe(0);
    expect(await embeddedVectorCounts(app)).toMatchObject({ rows: before.rows + 1, total: before.total + 1 });
    app.db.close();
  });

  it("says what was noted in the list a turn opens with", async () => {
    const { app, chat, note } = await setup();
    await note({ summary: "付款回调超时是网关升级引起的，回滚后恢复。", refs: [`src:${chat}#L1-L3`] });
    await ready(app);
    const leads = await openingLeads(app, { runId: null, about: "付款回调超时怎么处理", problem: "付款回调超时怎么处理", origin: null, continuing: false, spaceId: "team", readable: null, userId: "lin", materials: true, pages: true, exclude: new Set(), conversationId: null, limit: 8 });
    const day = new Date().toISOString().slice(5, 10);
    expect(leads.map((l) => l.text)).toEqual([expect.stringMatching(new RegExp(`^src:${chat}#L1-L\\d+「值班群」（聊天，${day}）：整理结果（${day}）：付款回调超时是网关升级引起的，回滚后恢复。$`))]);
    app.db.close();
  });
});
