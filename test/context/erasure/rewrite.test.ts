import { seqMap } from "../../../src/core/seq.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../../../src/kernel/agent/jobs.ts";
import type { App } from "../../../src/core/app.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { newId, now } from "../../../src/core/util.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { upsertItem } from "../../../src/context/items/store.ts";
import { remember, updateMemoryText } from "../../../src/context/memory/store.ts";
import { unreviewedMemories } from "../../../src/context/memory/quality.ts";
import { recordFinding } from "../../../src/context/sources/findings.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { confirm, erasure, goOn, rewriteNow, undo } from "../../../src/context/erasure/service.ts";
import { splice } from "../../../src/context/erasure/splice.ts";
import { readPage, writePage } from "../../../src/context/wiki/store.ts";
import { pagesToCheck } from "../../../src/context/wiki/upkeep.ts";
import { testApp } from "../../helpers.ts";
import { capture, clock, member, message, NOON_ZONE, tablesWith, textOf, wang } from "./fixture.ts";

const apps: App[] = [];
/** That hour by the app's own clock, some days from now. */
const at = (hour: number, days: number) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(clock(hour, days));
};
const open = async () => { const app = await testApp(); apps.push(app); app.config.timezone = NOON_ZONE; return app; };
afterEach(async () => {
  for (const app of apps.splice(0)) { try { await goOn(app); app.db.close(); } catch {} }
  vi.useRealTimers();
  await new Promise<void>((r) => setImmediate(r));
});

const LEAK = "小王下个月要调去别的城市，先别告诉大家";
/** A chat with something private in it, a document, and a page resting on both. */
async function setup(app: App) {
  const space = await member(app, "mei", "小梅");
  await capture(app, "mei", "oc_wang", [message("oc_wang", "w1", LEAK, wang), message("oc_wang", "w2", "值班表改成两周一轮", wang)]);
  const chat = (await one<{ id: string }>(app.db, "select id from sources where uri = 'lark:oc_wang'"))!.id;
  const doc = (await upsertSource(app, { spaceId: space, kind: "doc", uri: "note/duty", title: "值班", text: "值班两周一轮\n交接在周一上午\n交接单放在共享目录" })).id;
  await writePage(app, space, "duty", { meta: { title: "值班", summary: "值班怎么排" }, body: [
    "# 值班", "", `两周一轮，小王调走以后由小林接。[聊天](src:${chat}#L1-L2) [值班](src:${doc}#L1)`, "", `接的人先看交接单。另外周一上午交接。[值班](omem://spaces/${space}/sources/文档/值班.md#L2)`, "", `小王要去别的城市。[聊天](src:${chat}#L1)`,
  ].join("\n") });
  return { space, chat, doc };
}
const runs = async (app: App) => (await all<{ id: string; kind: string; input: string; title: string }>(app.db, "select id, kind, input, title from runs where kind in ('wiki-write', 'memory-review') order by created_at, id")).map((r) => ({ ...r, input: JSON.parse(r.input) }));
const tools = async (app: App, runId: string, role: string, tool: string, args: Record<string, unknown>) =>
  (await callTool((await toolContextForToken(app, issueToolToken({ userId: "mei", runId, spaceId: "personal-mei", spaces: null, tools: null, actor: "agent", role })))!, tool, args)).text;

describe("去掉依据后重写", () => {
  it("擦掉之前、反悔之后都不重写；擦掉以后夜里才排，白天不排", async () => {
    const app = await open(), { chat, space } = await setup(app);
    at(15, 1);
    const e = await confirm(app, "mei", { scope: { kind: "chat", source: chat } });
    at(3, 2);
    await goOn(app);
    expect(await runs(app)).toEqual([]);
    await expect(() => rewriteNow(app, "mei", e.id)).rejects.toThrow(/还没擦掉/);
    // Nothing else goes over the page meanwhile.
    expect(await pagesToCheck(app, space, Date.now() + 86400_000)).toEqual([]);
    await undo(app, "mei", e.id);
    at(3, 4);
    await goOn(app);
    expect(await runs(app)).toEqual([]);
    expect((await readPage(app, space, "duty")).body).toContain("小王调走以后");

    at(15, 5);
    await confirm(app, "mei", { scope: { kind: "chat", source: chat }, now: true });
    await goOn(app);
    expect(await runs(app)).toEqual([]);
    at(3, 6);
    await goOn(app);
    expect((await runs(app)).map((r) => r.kind)).toEqual(["wiki-write"]);
    await goOn(app);
    expect(await runs(app)).toHaveLength(1);
  });

  it("一页上几次删除合成一次写；交办里只有剩下的依据，没有原文", async () => {
    const app = await open(), { chat, doc, space } = await setup(app);
    const more = (await upsertSource(app, { spaceId: space, kind: "doc", uri: "note/key", title: "钥匙", text: "机房的钥匙密码是四个八，不要外传" })).id;
    const page = await readPage(app, space, "duty");
    await writePage(app, space, "duty", { meta: page.meta, body: `${page.body}\n\n机房钥匙的密码四个八。[钥匙](src:${more}#L1)` }, { base: page.revision });
    const ids = await seqMap([chat, more], async (id) => (await confirm(app, "mei", { scope: { kind: "sources", sources: [{ id }] }, now: true })).id);
    await goOn(app);
    await rewriteNow(app, "mei", ids[0]);
    const [r, ...rest] = await runs(app);
    expect(rest).toEqual([]);
    expect(r.input.erased).toHaveLength(3);
    expect(r.input.instructions).toContain(`剩下的依据是 src:${doc}#L1`);
    expect(r.input.instructions.match(/没有剩下的依据/g)).toHaveLength(2);
    expect(JSON.stringify(r)).not.toMatch(/调走|城市|四个八/);
    expect((await erasure(app, "mei", ids[1])).items.find((i) => i.kind === "page")).toMatchObject({ state: "rewriting", runId: r.id });
  });

  it("只收下遮住的几段；写回被删的话两次就停，写明是哪一段，再试一次从头算", async () => {
    const app = await open(), { chat, doc, space } = await setup(app);
    const e = await confirm(app, "mei", { scope: { kind: "chat", source: chat }, now: true });
    await goOn(app);
    await rewriteNow(app, "mei", e.id);
    const [{ id }] = await runs(app);
    await run(app.db, "update runs set status = 'running' where id = ?", id);
    const was = (await readPage(app, space, "duty")).body;
    const write = (body: string) => tools(app, id, "wiki-writer", "write_page", { space, page: "duty", title: "改了标题", summary: "改了摘要", body });
    expect(await write(was)).toMatch(/还有 2 段没有处理/);
    const bad = was.replace(/^这一段.*$/m, `${LEAK}。[值班](src:${doc}#L1)`).replace(/\n\n这一段.*$/m, "");
    expect(await write(bad)).toMatch(/第 2 段里有整段已经删掉的原文/);
    expect(await write(bad)).toMatch(/交给本人看/);
    await run(app.db, "update runs set status = 'done', finished_at = ? where id = ?", now(), id);
    await (await import("../../../src/context/wiki/verify.ts")).settleWikiRun(app, await (await import("../../../src/kernel/agent/run/runs.ts")).getRun(app, id));
    await goOn(app);
    expect((await readPage(app, space, "duty")).body).toBe(was);
    const stuck = await erasure(app, "mei", e.id);
    expect(stuck).toMatchObject({ toRewrite: 0, stuck: 1 });
    expect(stuck.items.find((i) => i.kind === "page")).toMatchObject({ state: "stuck", paragraphs: [2] });
    expect(stuck.receipt.beyond.map((b) => b.what)).toContain("stuck");
    expect(JSON.stringify(stuck)).not.toContain("城市");
    // The person asks once more: this time only the covered paragraphs are taken from what comes back.
    await rewriteNow(app, "mei", e.id);
    const again = (await runs(app)).at(-1)!;
    expect(again.id).not.toBe(id);
    await run(app.db, "update runs set status = 'running' where id = ?", again.id);
    expect(await tools(app, again.id, "wiki-writer", "write_page", { space, page: "duty", title: "改了标题", summary: "改了摘要", body: `# 值班\n\n两周轮一次。[值班](src:${doc}#L1)\n\n先看交接单。周一上午要交接。[值班](src:${doc}#L2)\n\n多写的一段。` })).toMatch(/已保存页面/);
    const draft = JSON.parse((await one<{ output: string }>(app.db, "select output from runs where id = ?", again.id))!.output);
    expect(draft.draft).toMatchObject({ title: "值班", summary: "值班怎么排" });
    expect(draft.draft.body.trim()).toBe(`# 值班\n\n两周轮一次。[值班](src:${doc}#L1)\n\n接的人先看交接单。另外周一上午交接。[值班](src:${doc}#L2)\n\n多写的一段。`);
    expect(draft.checkOnly).toContain("两周轮一次");
  });

  it("写的时候同一页又有一次删除或反悔：这次写作作废，从那之后的样子重新写", async () => {
    const app = await open(), { chat, space } = await setup(app);
    const more = (await upsertSource(app, { spaceId: space, kind: "doc", uri: "note/key", title: "钥匙", text: "机房的钥匙密码是四个八，不要外传" })).id;
    const page = await readPage(app, space, "duty");
    await writePage(app, space, "duty", { meta: page.meta, body: `${page.body}\n\n机房钥匙的密码四个八。[钥匙](src:${more}#L1)` }, { base: page.revision });
    const first = await confirm(app, "mei", { scope: { kind: "chat", source: chat }, now: true });
    await goOn(app);
    const latest = async () => ({ ...(await one<{ status: string; id: string }>(app.db, "select id, status from runs where kind = 'wiki-write' order by created_at desc, id desc limit 1"))!, n: (await runs(app)).length });
    await rewriteNow(app, "mei", first.id);
    const second = await confirm(app, "mei", { scope: { kind: "sources", sources: [{ id: more }] } });
    expect(await latest()).toMatchObject({ status: "cancelled", n: 1 });
    await goOn(app);
    await rewriteNow(app, "mei", first.id);
    expect(await latest()).toMatchObject({ status: "queued", n: 2 });
    await undo(app, "mei", second.id);
    expect(await latest()).toMatchObject({ status: "cancelled", n: 2 });
    expect((await readPage(app, space, "duty")).body).toContain("四个八");
    await goOn(app);
    expect(await erasure(app, "mei", first.id)).toMatchObject({ toRewrite: 1, stuck: 0 });
  });

  it("隐藏以后，正在跑的运行又照着写了一条：擦掉之前再查一遍，一起删", async () => {
    const app = await open(), { chat, space } = await setup(app);
    at(15, 1);
    const e = await confirm(app, "mei", { scope: { kind: "chat", source: chat } });
    await goOn(app);
    const later = await remember(app, { spaceId: space, kind: "fact", subject: "小王", content: LEAK, sourceRefs: [`src:${chat}#L1`], userId: "mei" });
    at(15, 3);
    await goOn(app);
    expect((await erasure(app, "mei", e.id)).status).toBe("erased");
    expect(await one(app.db, "select content, status from memories where id = ?", later.id)).toEqual({ content: "这条内容已删除", status: "retracted" });
    expect(await tablesWith(app, LEAK)).toEqual([]);
  });

  it("他自己改好的页面和记忆，算重写完，指纹跟着清掉", async () => {
    const app = await open(), { chat, doc, space } = await setup(app);
    const m = await remember(app, { spaceId: space, kind: "fact", subject: "值班", content: "值班两周一轮，小王调走", sourceRefs: [`src:${chat}#L1`, `src:${doc}#L1`], userId: "mei" });
    const e = await confirm(app, "mei", { scope: { kind: "chat", source: chat }, now: true });
    await goOn(app);
    expect(await unreviewedMemories(app, space)).toEqual([]);
    expect((await erasure(app, "mei", e.id)).toRewrite).toBe(2);
    expect(await all(app.db, "select 1 from erasure_prints")).toHaveLength(1);
    const page = await readPage(app, space, "duty");
    await writePage(app, space, "duty", { meta: page.meta, body: `# 值班\n\n两周一轮。[值班](src:${doc}#L1)` }, { base: page.revision, actor: "user" });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 1000 });
    await updateMemoryText(app, m.id, { content: "值班两周一轮" });
    await goOn(app);
    expect(await erasure(app, "mei", e.id)).toMatchObject({ toRewrite: 0, rewritten: 2 });
    expect((await erasure(app, "mei", e.id)).receipt.beyond.map((b) => b.what)).not.toContain("rewrite");
    expect(await all(app.db, "select 1 from erasure_prints")).toEqual([]);
  });

  it("重写记忆期间本人改好的不再自动撤回，删除前本人写的仍能按剩余依据处理", async () => {
    const app = await open(), { chat, doc, space } = await setup(app);
    const fact = (content: string) => remember(app, { spaceId: space, kind: "fact", content, sourceRefs: [`src:${chat}#L1`, `src:${doc}#L1`], userId: "mei", createdBy: "user" });
    const edited = await fact("小王调走后，值班改成两周一轮。");
    const original = await fact("小王调走前每周交接。");
    const e = await confirm(app, "mei", { scope: { kind: "chat", source: chat }, now: true });
    await goOn(app);
    await rewriteNow(app, "mei", e.id);
    const review = (await runs(app)).find(r => r.kind === "memory-review")!;
    expect(new Set(review.input.erased)).toEqual(new Set([original.id, edited.id]));
    await run(app.db, "update runs set status = 'running' where id = ?", review.id);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 1000 });
    await updateMemoryText(app, edited.id, { content: "值班两周一轮。" });
    const { erasedTask, erasedVerdict } = await import("../../../src/context/erasure/memories.ts");
    expect(await erasedTask(app, space, review.input.erased, "other-run")).toBeNull();
    expect(await erasedVerdict(app, original.id, { verdict: "retract" }, "other-run")).toContain("跳过");
    expect(await erasedVerdict(app, original.id, { verdict: "retract" }, null)).toContain("留给重写任务");
    const task = await erasedTask(app, space, review.input.erased, review.id);
    expect(task).toContain(original.id);
    expect(task).not.toContain(edited.id);
    const reply = await tools(app, review.id, "memory-reviewer", "review_memories", {
      verdicts: [edited, original].map(m => ({ memory_id: m.id, verdict: "retract", reason: "剩下的依据不够" })),
    });
    expect(reply).toContain(`${original.id} 已撤回`);
    expect(await one(app.db, "select status, content, reviewed_by from memories where id = ?", edited.id)).toEqual({ status: "active", content: "值班两周一轮。", reviewed_by: "user" });
    await run(app.db, "update runs set status = 'done' where id = ?", review.id);
    await goOn(app);
    expect((await erasure(app, "mei", e.id)).rewritten).toBe(2);
  });

  it("记忆：剩下的依据没了就停用，旧说法不留；只剩别的依据的，任务里不给原来的说法", async () => {
    const app = await open(), { chat, doc, space } = await setup(app);
    const fact = (content: string, refs: string[]) => remember(app, { spaceId: space, kind: "fact", subject: "值班", content, sourceRefs: refs, userId: "mei" });
    const both = await fact("值班两周一轮，小王要走了", [`src:${chat}#L1`, `src:${doc}#L1`]), other = (await upsertSource(app, { spaceId: space, kind: "doc", uri: "note/b", title: "另一篇", text: "另一篇说的也是值班" })).id;
    const twice = await fact("两份都这么说", [`src:${chat}#L1`, `src:${other}#L1`]);
    await confirm(app, "mei", { scope: { kind: "sources", sources: [{ id: other }] }, now: true });
    await goOn(app);
    const e = await confirm(app, "mei", { scope: { kind: "chat", source: chat }, now: true });
    await goOn(app);
    // Both of what it rested on are gone, one after the other.
    expect(await one(app.db, "select status, content from memories where id = ?", twice.id)).toEqual({ status: "retracted", content: "这条内容已删除" });
    expect(await one(app.db, "select status, source_refs from memories where id = ?", both.id)).toEqual({ status: "active", source_refs: JSON.stringify([`src:${doc}#L1`]) });
    await rewriteNow(app, "mei", e.id);
    const review = (await runs(app)).find((r) => r.kind === "memory-review")!;
    expect(review.input).toEqual({ erased: [both.id] });
    const { erasedTask } = await import("../../../src/context/erasure/memories.ts");
    const task = (await erasedTask(app, space, [both.id], review.id))!;
    expect(task).toContain("值班两周一轮\n".trim());
    expect(task).not.toContain("小王要走了");
    await run(app.db, "update runs set status = 'running' where id = ?", review.id);
    const verdict = (v: Record<string, unknown>) => tools(app, review.id, "memory-reviewer", "review_memories", { verdicts: [{ memory_id: both.id, reason: "剩下的依据不够", ...v }] });
    expect(await verdict({ verdict: "keep" })).toMatch(/只能 rewrite/);
    expect(await verdict({ verdict: "retract" })).toMatch(/已撤回/);
    await run(app.db, "update runs set status = 'done' where id = ?", review.id);
    await goOn(app);
    expect(await one(app.db, "select status, content from memories where id = ?", both.id)).toEqual({ status: "retracted", content: "这条内容已删除" });
  });

  it("事项的现状清空等下一次看，时间线写明依据已删；整理结果按剩下的重新整理", async () => {
    const app = await open(), { chat, doc, space } = await setup(app);
    const item = await upsertItem(app, undefined, { title: "排值班", spaceId: space, sourceRefs: [`src:${doc}#L1`, `src:${chat}#L1`], userId: "mei" });
    await run(app.db, "update items set now = ? where id = ?", JSON.stringify({ text: "小王要走，等小林接", people: [], weeks: [], at: now() }), item.id);
    await run(app.db, "insert into item_events(item_id, at, kind, text, source_refs, actor) values(?,?,'note',?,?,'agent')", item.id, now(), "小王要走，值班两周一轮", JSON.stringify([`src:${chat}#L1`, `src:${doc}#L1`]));
    await run(app.db, "insert into item_changes(id, item_id, at, type, summary, refs, run_id, updated_at) values(?,?,?,'progress',?,?,'r0',?)", newId("ch"), item.id, now(), "小王要走", JSON.stringify([`src:${chat}#L1`, `src:${doc}#L1`]), now());
    const finding = await recordFinding(app, { kind: "decision", summary: "两周一轮，小王要走", refs: [`src:${chat}#L1`, `src:${doc}#L1`] }, { userId: "mei", runId: null, by: "ingest" });
    await confirm(app, "mei", { scope: { kind: "chat", source: chat }, now: true });
    await goOn(app);
    expect(await one(app.db, "select title, status, now, source_refs from items where id = ?", item.id)).toEqual({ title: "排值班", status: "open", now: null, source_refs: JSON.stringify([`src:${doc}#L1`]) });
    const events = await all(app.db, "select text, source_refs from item_events where item_id = ? and source_refs <> '[]'", item.id);
    expect(events.length).toBeGreaterThan(0);
    for (const e of events) expect(e).toEqual({ text: "这条依据已删除", source_refs: JSON.stringify([`src:${doc}#L1`]) });
    expect(await one(app.db, "select summary from item_changes where item_id = ?", item.id)).toEqual({ summary: "这条依据已删除" });
    expect(await one(app.db, "select summary, retracted from source_findings where id = ?", finding)).toEqual({ summary: "这条内容已删除", retracted: 1 });
    const ingest = (await all<{ input: string }>(app.db, "select input from runs where kind = 'ingest' and status = 'queued'")).map((r) => JSON.parse(r.input).sourceIds).flat();
    expect(ingest).toContain(doc);
    expect(await tablesWith(app, "小王要走")).toEqual([]);
    expect(await textOf(app, chat)).toBe("");
  });
});

describe("只换掉遮住的几段", () => {
  const mark = (n: number) => `<!--erased:er1:${n}-->`, covered = (n: number) => `这一段的依据已删除，正在重写${mark(n)}`, marks = new Set([0, 1, 2].map(mark));
  const page = ["# 周五", "", covered(0), "", "下午三点碰头。[安排](src:o#L1)", "", "- 带上电脑", `- ${covered(1)}`, "", "如上所述，别迟到。记得带伞。[伞](src:o#L2)", "", "## 散场以后", "", covered(2), "", "## 联系人", "", "小林。"].join("\n");
  it("别的段落改了、删了、挪了都换回原文，承接的半句可以改", () => {
    const got = splice(page, ["名单由小王带来。[安排](src:o#L2)", "", "下午三点整碰头。[安排](src:o#L1)", "", "- 带电脑", "", "如上所述，别迟到。不用带伞。[伞](src:o#L2)", "", "## 联系方式", "", "小林。"].join("\n"), marks);
    expect(got.body).toBe(["# 周五", "", "名单由小王带来。[安排](src:o#L2)", "", "下午三点碰头。[安排](src:o#L1)", "", "- 带上电脑", "", "如上所述，别迟到。记得带伞。[伞](src:o#L2)", "", "## 联系人", "", "小林。"].join("\n"));
    expect(got.written).toEqual([{ n: 2, text: "名单由小王带来。[安排](src:o#L2)" }]);
    const beside = ["第一段。", "", covered(0), "", "如上所述，别迟到。记得带伞。[伞](src:o#L2)"].join("\n");
    expect(splice(beside, "第一段。\n\n别迟到。记得带伞。[伞](src:o#L2)", marks).body).toBe("第一段。\n\n别迟到。记得带伞。[伞](src:o#L2)");
    expect(splice(beside, "第一段。\n\n别迟到。不用带伞。[伞](src:o#L2)", marks).body).toBe("第一段。\n\n如上所述，别迟到。记得带伞。[伞](src:o#L2)");
  });
});
