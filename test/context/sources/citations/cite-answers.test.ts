import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { addRunEvent, createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { addMessage, ensureConversation } from "../../../../src/kernel/agent/session/threads.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addItemEvent, itemEvents, upsertItem } from "../../../../src/context/items/store.ts";
import { remember } from "../../../../src/context/memory/store.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { holderAnchors, type Anchor } from "../../../../src/context/sources/links/cite-anchors.ts";
import { citeBackfillDone, citeBackfillReport, resumeCiteBackfill, setBackfillSliceForTests, startCiteBackfill } from "../../../../src/context/sources/links/cite-backfill.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { testApp } from "../../../helpers.ts";

// Answers (`msg:<id>`) and item timeline entries (`item-event:<sync_key>`) hold citations as records (docs/v2/context/cite-anchors.md §15).

const app = await testApp();
afterAll(() => app.db.close());

const env = (date?: string) => ({ ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) });
const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: env() });
const ctx: ToolContext = { userId: "owner", app, runId: null, spaceId: "shop", spaces: null, tools: null, actor: "agent" };
const tool = async (name: string, args: Record<string, unknown>) => (await callTool(ctx, name, args)).text;
const anchor = async (holder: string): Promise<Anchor> => (await holderAnchors(app, holder))[0];
const unanchor = (holder: string) => run(app.db, "delete from cite_anchors where holder = ?", holder);

await createSpace(app, { id: "shop", name: "示例商城", kind: "project" });

const refund = [
  "export function refund(order) {",
  "  if (order.paid) {",
  "    return issueRefund(order.id);",
  "  }",
  "  return null;",
  "}",
].join("\n");
const code = async (uri: string, text: string) => (await upsertSource(app, { spaceId: "shop", kind: "code", uri, title: uri, text })).id;
const conversation = await ensureConversation(app, { spaceId: "shop", title: "退款改造" });
const item = await upsertItem(app, undefined, { spaceId: "shop", kind: "todo", title: "退款改造验收" }, "user");
const lastEvent = async () => (await itemEvents(app, item.id)).at(-1)!;

describe("citations in answers and item timelines", () => {
  setBackfillSliceForTests(5);

  it("an answer keeps the cited passage; after the code changes the drawer and the read tools say so", async () => {
    const id = await code("src/answer-refund.ts", refund);
    const msg = await addMessage(app, conversation, "assistant", `已支付订单直接退款，见 [退款](src:${id}#L2-L4)。`);
    expect(await anchor(`msg:${msg}`)).toMatchObject({ source_id: id, line_start: 2, line_end: 4, state: "same", snapshot: "  if (order.paid) {\n    return issueRefund(order.id);\n  }" });
    // A question cites nothing to keep.
    const asked = await addMessage(app, conversation, "user", `看看 src:${id}#L2-L4`);
    expect(await holderAnchors(app, `msg:${asked}`)).toEqual([]);

    await code("src/answer-refund.ts", refund.replace("issueRefund(order.id)", "issueRefund(order.id, { reason: order.reason })"));
    expect(await anchor(`msg:${msg}`)).toMatchObject({ state: "changed", snapshot: "  if (order.paid) {\n    return issueRefund(order.id);\n  }" });

    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const got = (await server.inject({ url: `/api/sources/${id}?from=2&to=4&holder=${encodeURIComponent(`msg:${msg}`)}` })).json();
      expect(got.cite).toMatchObject({ state: "changed", class: "record", lines: [2, 4], snapshot: "  if (order.paid) {\n    return issueRefund(order.id);\n  }" });
    } finally { await server.close(); }

    const conv = await tool("read_conversation", { conversation });
    expect(conv).toContain("（材料已改）");
    expect(conv).toContain(`as_cited="msg:<那条回答的 id>"`);
    expect(await tool("read_source", { source: `msg:${msg}` })).toContain("材料已改");
    const cited = await tool("read_source", { source: id, as_cited: `msg:${msg}`, from: 2, to: 4 });
    expect(cited).toContain("return issueRefund(order.id);");
    expect(cited).not.toContain("reason: order.reason");
  });

  it("an item timeline entry keeps its passage too, and read_item follows moved lines", async () => {
    const id = await code("src/item-refund.ts", refund);
    await addItemEvent(app, item.id, "note", `退款分支见 [退款](src:${id}#L2-L4)`, "agent", [`src:${id}#L3-L3`]);
    const e = await lastEvent();
    expect(e.syncKey).toMatch(/^[0-9a-f]{32}$/);
    const holder = `item-event:${e.syncKey}`;
    expect((await holderAnchors(app, holder)).map((a) => [a.line_start, a.line_end, a.state])).toEqual(expect.arrayContaining([[2, 4, "same"], [3, 3, "same"]]));
    // Nothing cited, nothing anchored.
    await addItemEvent(app, item.id, "note", "已和财务确认");
    expect(await holderAnchors(app, `item-event:${(await lastEvent()).syncKey}`)).toEqual([]);

    // Lines inserted above: the timeline reads the lines as they are now, the stored entry is untouched.
    await code("src/item-refund.ts", `import { issueRefund } from "./pay";\n// 退款入口\n\n${refund}`);
    const read = JSON.parse(await tool("read_item", { item_id: item.id }));
    const entry = read.events.find((x: { id: number }) => x.id === e.id);
    expect(entry.text).toContain(`src:${id}#L5-L7`);
    expect(entry.sourceRefs).toEqual([`src:${id}#L6`]);
    expect(entry.syncKey).toBeUndefined();
    expect(entry.asCited).toBeUndefined();
    expect((await one<{ text: string }>(app.db, "select text from item_events where id = ?", e.id))!.text).toContain(`#L2-L4`);

    // Then edited: marked, with where to read it as cited.
    await code("src/item-refund.ts", `import { issueRefund } from "./pay";\n// 退款入口\n\n${refund.replace("issueRefund(order.id)", "issueRefund(order.id, order.amount)")}`);
    const again = JSON.parse(await tool("read_item", { item_id: item.id }));
    const changed = again.events.find((x: { id: number }) => x.id === e.id);
    expect(changed.text).toContain("（材料已改）");
    expect(changed.asCited).toBe(holder);
    expect(again.citeNote).toContain("asCited");

    const server = await startServer(app, { port: 0, quiet: true });
    try {
      const got = (await server.inject({ url: `/api/sources/${id}?from=3&to=3&holder=${encodeURIComponent(holder)}` })).json();
      expect(got.cite).toMatchObject({ state: "changed", class: "record", snapshot: "    return issueRefund(order.id);" });
      // The page's timeline carries the key the drawer asks with.
      const detail = (await server.inject({ url: `/api/items/${item.id}` })).json();
      expect(detail.events.find((x: { id: number }) => x.id === e.id).syncKey).toBe(e.syncKey);
    } finally { await server.close(); }
  });

  it("a finished backfill from before answers and timelines goes through just those kinds at the next start", async () => {
    const id = await code("src/old-refund.ts", refund);
    const msg = await addMessage(app, conversation, "assistant", `退款入口见 src:${id}#L1-L1`);
    await addItemEvent(app, item.id, "note", `入口 src:${id}#L1-L1`);
    const ev = `item-event:${(await lastEvent()).syncKey}`;
    const m = await remember(app, { spaceId: "shop", kind: "fact", content: `退款入口在第一行（src:${id}#L1）`, sourceRefs: [`src:${id}#L1`] });
    for (const h of [`msg:${msg}`, ev, `mem:${m.id}`]) await unanchor(h);

    // As a server finished it before there were more kinds: no `covered`.
    const old = { status: "done", startedAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T01:00:00Z", finishedAt: "2026-12-01T01:00:00Z", error: null, kind: 6, after: null,
      kinds: { mem: { holders: 7, anchored: 7, anchors: 9, oldCommit: 0, fellBack: 0, states: { same: 9, moved: 0, changed: 0, gone: 0 }, drift: {}, skipped: 0, dead: 0, repaired: 0, unrecoverable: 0, errors: 0 } },
      repairedVia: {}, lost: [], lostTotal: 0 };
    await run(app.db, "delete from kv where key = 'cite_anchors_backfill'");
    await run(app.db, "insert into kv(key, value) values('cite_anchors_backfill', ?)", JSON.stringify(old));

    expect(await resumeCiteBackfill(app)).toBe(true);
    await citeBackfillDone();
    const r = await citeBackfillReport(app);
    if (r.status === "never") throw new Error("没有跑过");
    expect(r.status).toBe("done");
    expect(r.covered).toEqual(["finding", "design", "mem", "pf", "sf", "page", "msg", "item-event"]);
    expect(r.extended).toEqual([{ at: expect.any(String), kinds: ["msg", "item-event"] }]);
    expect(await anchor(`msg:${msg}`)).toMatchObject({ source_id: id, line_start: 1, origin: "backfill", state: "same" });
    expect(await anchor(ev)).toMatchObject({ source_id: id, line_start: 1, origin: "backfill" });
    // The kinds gone through before are not gone through again; their report is kept.
    expect(await holderAnchors(app, `mem:${m.id}`)).toEqual([]);
    expect(r.kinds.mem).toMatchObject({ holders: 7, anchors: 9 });
    expect(r.kinds.msg!.holders).toBeGreaterThan(0);
    expect(r.kinds["item-event"]!.holders).toBeGreaterThan(0);
    // Nothing left to add: not started again.
    expect(await resumeCiteBackfill(app)).toBe(false);
  });

  it("repairs a dead citation in an answer from what its run printed", async () => {
    const root = mkdtempSync(join(tmpdir(), "omem-cite-answers-"));
    sh(root, "init", "-q");
    writeFileSync(join(root, "refund.ts"), refund);
    execFileSync("git", ["add", "-A"], { cwd: root, env: env("2026-01-01T00:00:00Z") });
    execFileSync("git", ["commit", "-q", "-m", "退款"], { cwd: root, env: env("2026-01-01T00:00:00Z") });
    sh(root, "checkout", "-q", "-b", "feat/refund-note");
    writeFileSync(join(root, "note.ts"), "// 退款备注\nexport const note = (order) => order.note ?? \"\";\n");
    execFileSync("git", ["add", "-A"], { cwd: root, env: env("2026-01-03T00:00:00Z") });
    execFileSync("git", ["commit", "-q", "-m", "退款备注"], { cwd: root, env: env("2026-01-03T00:00:00Z") });
    const branchHead = sh(root, "rev-parse", "HEAD").trim();
    sh(root, "checkout", "-q", "-");
    await createSpace(app, { id: "shop-api", name: "示例订单服务", kind: "repo", rootPath: root });

    // The run behind the answer read a branch index's copy, long expired, and printed the index's commit.
    const asker = await createRun(app, { userId: "owner", kind: "agent", spaceId: "shop", title: "回答退款备注", input: {} });
    await addRunEvent(app, asker.id, "tool", { type: "tool", id: "t1", title: "Tool: omem/read_source", status: "completed",
      output: `材料 s0ansbranch00000 · br-shop-api-feat-refund-note-1a2b3c:note.ts · code · 共 2 行 · 更新于 2026-01-03\n代码来自：分支 feat/refund-note 的提交 ${branchHead.slice(0, 8)}（2026-01-03），相对 origin/main 改过的文件；其余文件按 shop-api\n\n    1│// 退款备注` });
    const msg = await addMessage(app, conversation, "assistant", "备注取订单上的字段，见 [备注](src:s0ansbranch00000#L2-L2)", asker.id);
    await unanchor(`msg:${msg}`);

    await startCiteBackfill(app, { fresh: true });
    await citeBackfillDone();
    expect(await anchor(`msg:${msg}`)).toMatchObject({ source_id: "s0ansbranch00000", state: "gone", origin: "git-repair", version: `git:${branchHead}:note.ts`, snapshot: "export const note = (order) => order.note ?? \"\";" });
    const r = await citeBackfillReport(app);
    if (r.status === "never") throw new Error("没有跑过");
    expect(r.kinds.msg).toMatchObject({ dead: 1, repaired: 1 });
    expect(r.repairedVia).toMatchObject({ "运行记录+分支索引的提交": 1 });
    const cited = await tool("read_source", { source: "s0ansbranch00000", as_cited: `msg:${msg}`, from: 2, to: 2 });
    expect(cited).toContain("材料已删");
    expect(cited).toContain("order.note");
  });
});
