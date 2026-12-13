import { afterEach, expect, it, vi } from "vitest";
import { openPairRecord, closePairRecord, finishPairWork, pairNotes, pairProgress, pairSummary, prunePairNotes, deliverLateNotes, observePairRevision } from "../../../../src/loops/chat/pair/pair-notes.ts";
import { beginSearchLog, recordSearch, recordSearchOpen, recordSearchCites } from "../../../../src/context/search/search-log.ts";
import { searchRun } from "../../../../src/context/search/trace.ts";
import { takeSteering, injectSteering } from "../../../../src/loops/chat/steer.ts";
import { addRunEvent, createRun, runUser } from "../../../../src/kernel/agent/run/runs.ts";
import { createThread } from "../../../../src/kernel/agent/session/threads.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { setVisibility } from "../../../../src/kernel/identity/visibility.ts";
import { testApp } from "../../../helpers.ts";

async function invoke(ctx: ToolContext, name: string, args: unknown) {
  const r = await callTool(ctx, name, args);
  if (r.isError) throw new Error(r.text);
  return r.text;
}
const cleanups: (() => void)[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const close of cleanups.splice(0)) close(); });
function fixture(userId = "owner", maxNotes = 3) {
  const app = testApp();
  createSpace(app, { id: "shared", name: "项目 A" });
  if (userId !== "owner") { createUser(app, { id: userId, name: "成员" }); addMember(app, "shared", userId, "reader"); }
  const thread = createThread(app, { spaceId: "shared", channel: "web", userId });
  const work = createRun(app, { kind: "ask", spaceId: "shared", lane: thread.id, title: "测试提问", input: { conversationId: thread.id }, userId });
  const scout = createRun(app, { kind: "pair-scout", spaceId: "shared", lane: `pair:${thread.id}`, parentId: work.id, title: "帮查", userId });
  app.db.prepare("update runs set status='running' where id in (?,?)").run(work.id, scout.id);
  const rec = openPairRecord(app, { runId: work.id, scoutRunId: scout.id, conversationId: thread.id, userId, spaceId: "shared", spaces: ["shared"], maxNotes });
  cleanups.push(() => { closePairRecord(app, rec); app.db.close(); });
  const ctx = { app, runId: scout.id, spaceId: "shared", spaces: ["shared"], userId, role: "pair-scout", actor: "agent" as const, tools: new Set(["pair_note", "pair_progress"]) };
  const source = (uri: string, spaceId = "shared") => upsertSource(app, { spaceId, kind: "doc", uri, title: uri, text: "项目 A 的退款最长需要七天。" });
  const note = (ref: string, why = "退款口径限制为七天") => invoke(ctx, "pair_note", { ref, why });
  return { app, work, scout, rec, ctx, source, note };
}
it("delivers a sourced note at the worker's next tool call and backfills use", async () => {
  const { app, work, rec, source, note } = fixture();
  const ref = `src:${source("refund").id}`;
  expect(await note(ref)).toContain("已记下");
  expect(pairNotes(app, work.id)[0]).toMatchObject({ state: "late", delivered_at: null });
  expect(takeSteering(app, work.id)).toContain(`Pair 查到可能相关的：退款口径限制为七天（${ref}）。供参考，用不上就不用。`);
  expect(takeSteering(app, work.id)).toBeNull();
  recordSearchOpen(app, work.id, ref);
  recordSearchCites(app, work.id, `[退款口径](${ref}#L1-L1)`);
  expect(pairNotes(app, work.id)[0]).toMatchObject({ state: "delivered", delivered_at: expect.any(String), opened: 1, cited: 1 });
  expect(pairSummary(app, rec)).toMatchObject({ notes: 1, beforeAnswer: 1 });
});
it("records immediate backend acknowledgement once, and excludes already read or cited refs", async () => {
  const { app, work, source, note } = fixture();
  const a = `src:${source("a").id}`, b = `src:${source("b").id}`, c = `src:${source("c").id}`;
  recordSearchOpen(app, work.id, a);
  recordSearchCites(app, work.id, `[依据](${b}#L1-L1)`);
  expect(await note(a)).toContain("已经看过");
  expect(await note(b)).toContain("已经看过");
  await note(c);
  const deliver = vi.fn(async () => "injected" as const);
  expect(await injectSteering(app, work.id, deliver)).toBe(true);
  expect(deliver).toHaveBeenCalledTimes(1);
  expect(takeSteering(app, work.id)).toBeNull();
  // Listed by time written, to the millisecond: three notes written in the same one come back in any order.
  expect(pairNotes(app, work.id).map(n => n.state).sort()).toEqual(["delivered", "seen", "seen"]);
});
it("rejects over-budget notes, keeps late notes, and does not call a model for progress", async () => {
  const { app, work, rec, source, note, ctx } = fixture("owner", 1);
  finishPairWork(rec);
  await note(`src:${source("a").id}`);
  await expect(note(`src:${source("b").id}`)).rejects.toThrow("已满");
  beginSearchLog(app, { ...work, userId: "owner" });
  searchRun.run(work.id, () => { for (let n = 0; n < 15; n++) recordSearch(app, `说法 ${n}`, ["shared"], []); });
  addRunEvent(app, work.id, "plan", { entries: [{ content: "核对口径", status: "in_progress" }] });
  addRunEvent(app, work.id, "tool", { id: "omem-search", title: "查找退款口径", status: "failed" });
  const prepare = vi.spyOn(app.db, "prepare");
  const progress = JSON.parse(await invoke(ctx, "pair_progress", {}));
  expect(progress.queries).toEqual(Array.from({ length: 10 }, (_, n) => `说法 ${n + 5}`));
  expect(progress.plan[0].content).toBe("核对口径");
  expect(progress.tools[0]).toMatchObject({ title: "查找退款口径", status: "failed" });
  expect(prepare.mock.calls.some(([sql]) => /from run_events/i.test(sql))).toBe(false);
  expect(pairProgress(app, rec).notes.map(n => n.state)).toEqual(["late", "dropped"]);
});
it("backfills late-note opening and citation from the internal revision", async () => {
  const { app, work, rec, source, note } = fixture();
  finishPairWork(rec);
  const ref = `src:${source("late-citation").id}`;
  await note(ref);
  deliverLateNotes(app, rec);
  const revision = createRun(app, { userId: runUser(app, work.id), kind: "pair-followup", title: "核对晚到材料", parentId: work.id });
  app.db.prepare("update runs set status='running' where id=?").run(revision.id);
  const unobserve = observePairRevision(app, rec, revision.id);
  recordSearchOpen(app, revision.id, ref);
  recordSearchCites(app, revision.id, `[规则](${ref}#L1-L1)`);
  unobserve();
  expect(pairNotes(app, work.id)[0]).toMatchObject({ state: "late", opened: 1, cited: 1, delivered_at: expect.any(String) });
});
it("binds the role, member, spaces and source visibility", async () => {
  const { app, work, ctx, source, note } = fixture("member");
  const outside = source("private", "personal"), restricted = source("restricted");
  setVisibility(app, restricted.id, "restricted");
  await expect(note(`src:${outside.id}`)).rejects.toThrow("可读范围");
  await expect(note(`src:${restricted.id}`)).rejects.toThrow();
  await expect(note("src:missing")).rejects.toThrow("不存在");
  await expect(invoke({ ...ctx, role: "assistant" }, "pair_progress", {})).rejects.toThrow("只有本轮");
  await expect(invoke({ ...ctx, userId: "owner" }, "pair_progress", {})).rejects.toThrow("只有本轮");
  expect(pairNotes(app, work.id)).toEqual([]);
});
it("prunes only notes older than ninety days", async () => {
  const { app, work, rec, source, note } = fixture();
  finishPairWork(rec);
  await note(`src:${source("old").id}`);
  app.db.prepare("update pair_notes set at=?").run(new Date(Date.now() - 91 * 86400_000).toISOString());
  await note(`src:${source("new").id}`);
  expect(prunePairNotes(app)).toBe(1);
  expect(pairNotes(app, work.id)).toHaveLength(1);
});
