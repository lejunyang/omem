import { afterEach, expect, it, vi } from "vitest";
import { callTool, issueToolToken, revokeToolToken, toolContextForToken } from "../../src/agents/tools.ts";
import { scheduleMemoryOrganize, scheduleMemoryReview, scheduleNoteReview } from "../../src/kernel/agent/jobs.ts";
import * as runner from "../../src/kernel/agent/run/runner.ts";
import { __testHandlers, createRun, listRuns, runUser, type Run } from "../../src/kernel/agent/run/runs.ts";
import { setVisibility } from "../../src/kernel/identity/visibility.ts";
import { one, run } from "../../src/core/db.ts";
import { createSpace, relateSpaces } from "../../src/core/spaces.ts";
import { addMember, createUser, personalSpaceId, removeMember, updateUser } from "../../src/core/users.ts";
import { remember } from "../../src/context/memory/store.ts";
import { markReviewed } from "../../src/context/memory/quality.ts";
import { addSourceNote } from "../../src/context/sources/intake/attention.ts";
import { upsertSource } from "../../src/context/sources/store.ts";
import { testApp } from "../helpers.ts";

const userId = "editor", personal = personalSpaceId(userId);
const apps: Awaited<ReturnType<typeof testApp>>[] = [];
const result = { profileId: "test", text: "已核对" } as Awaited<ReturnType<typeof runner.runRole>>;

afterEach(() => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) app.db.close();
});

async function setup() {
  const app = await testApp();
  apps.push(app);
  await createUser(app, { id: userId, name: "编辑成员" });
  app.config.notes.review.enabled = true;
  app.config.memory.review.enabled = true;
  const handle = (job: Run) => __testHandlers.get(job.kind)!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
  const doc = async (spaceId: string, uri: string, text: string) => (await upsertSource(app, { spaceId, kind: "doc", uri, title: uri, text })).id;
  const note = (sourceId: string, kind: "key" | "wrong" = "wrong") =>
    addSourceNote(app, { sourceId, kind, note: "复核这一条", by: "agent", lineStart: 1 });
  const memory = (spaceId: string, id: string) => remember(app, {
    spaceId, kind: "fact", content: "退款申请超过七天要人工复核。", sourceRefs: [`src:${id}#L1`], createdBy: "agent",
  });
  return { app, handle, doc, note, memory };
}

it("标注复核、记忆复核、目录维护归个人空间的主人，停用时既不排队也不处理旧任务", async () => {
  const { app, handle, doc, note, memory } = await setup();
  const source = await doc(personal, "流程.md", "超过七天人工复核");
  await note(source);
  await memory(personal, source);
  const queue = async () => [...await scheduleNoteReview(app), ...await scheduleMemoryReview(app), ...await scheduleMemoryOrganize(app)];
  await updateUser(app, userId, { disabled: true });
  expect(await queue()).toEqual([]);
  await updateUser(app, userId, { disabled: false });
  const jobs = await queue();
  expect(jobs.map(r => r.kind)).toEqual(["note-review", "memory-review", "memory-organize"]);
  const role = vi.spyOn(runner, "runRole").mockResolvedValue(result);
  for (const job of jobs) {
    expect(await runUser(app, job.id)).toBe(userId);
    expect(await one(app.db, "select user_id, beneficiary_id, identity_id from runs where id=?", job.id))
      .toEqual({ user_id: userId, beneficiary_id: userId, identity_id: userId });
    const old = await createRun(app, { userId: "owner", kind: job.kind, spaceId: personal, title: "旧任务" });
    await run(app.db, "update runs set user_id=null, beneficiary_id=null, identity_id=null, scope=null where id=?", old.id);
    await expect(handle(old)).rejects.toMatchObject({ status: 403 });
  }
  await updateUser(app, userId, { disabled: true });
  for (const job of jobs) await expect(handle(job)).rejects.toMatchObject({ status: 403 });
  expect(role).not.toHaveBeenCalled();
  await updateUser(app, userId, { disabled: false });
  for (const job of jobs) await handle(job);
  expect(role.mock.calls.map(([, input]) => input.role)).toEqual(["note-reviewer", "memory-reviewer", "memory-organizer"]);
  for (const [, input] of role.mock.calls) expect(input.readScope).toEqual([personal]);
});

it("标注按排队后的材料权限过滤，前面的受限标注不占用本批名额", async () => {
  const { app, handle, doc, note } = await setup();
  await createSpace(app, { id: "shop", name: "示例商城" });
  await addMember(app, "shop", userId, "editor");
  await run(app.db, "update spaces set owner_id=? where id='shop'", userId);
  const hidden = await doc("shop", "内部流程.md", "仅限值班同事的原文");
  await note(hidden);
  await note(await doc("shop", "公开流程.md", "退款须提交申请"), "key");
  app.config.notes.review.batch = 1;
  const [job] = await scheduleNoteReview(app);
  await setVisibility(app, hidden, "restricted");
  const role = vi.spyOn(runner, "runRole").mockResolvedValue(result);
  await handle(job);
  const input = role.mock.calls[0][1];
  expect(input.userId).toBe(userId);
  expect(input.task).toContain("退款须提交申请");
  expect(input.task).not.toMatch(/内部流程|仅限值班/);
  await run(app.db, "update spaces set owner_id='owner' where id='shop'");
  await expect(handle(job)).rejects.toMatchObject({ status: 403 });
  expect(role).toHaveBeenCalledTimes(1);
});

it("标注送审后收回材料权限，即使仍有空间编辑权限也不能提交复核结论", async () => {
  const { app, doc, note } = await setup();
  await createSpace(app, { id: "shop", name: "示例商城" });
  await addMember(app, "shop", userId, "editor");
  const hidden = await doc("shop", "内部.md", "内部原文");
  const blocked = await note(hidden), allowed = await note(await doc("shop", "流程.md", "可见原文"));
  const job = await createRun(app, { kind: "note-review", spaceId: "shop", userId, title: "复核" });
  const token = issueToolToken({ actor: "agent", runId: job.id, role: "note-reviewer", spaceId: "shop", spaces: ["shop"], tools: null, userId });
  try {
    const ctx = (await toolContextForToken(app, token))!;
    await setVisibility(app, hidden, "restricted");
    const ack = await callTool(ctx, "review_notes", { verdicts: [blocked, allowed].map(n => ({ note_id: n.id, verdict: "keep", reason: "已核对" })) });
    expect(ack.isError, ack.text).toBe(false);
    expect(ack.text).toContain("跳过");
    const status = (id: number) => one(app.db, "select status from source_notes where id=?", id);
    expect(await status(blocked.id)).toEqual({ status: "pending" });
    expect(await status(allowed.id)).toEqual({ status: "reviewed" });
  } finally {
    await revokeToolToken(token);
  }
});

it("记忆复核只带入队和开工时都可读的关联空间，撤权后不再带引用原文", async () => {
  const { app, handle, doc, memory } = await setup();
  for (const id of ["before", "later", "both"]) {
    await createSpace(app, { id, name: id });
    await relateSpaces(app, personal, id, { origin: "owner" });
    if (id !== "later") await addMember(app, id, userId, "reader");
  }
  const src = await doc("before", "规则.md", "原文需要复核");
  const m = await memory(personal, src);
  await markReviewed(app, m.id, "keep", "有来源", { agentProfile: "test" });
  // Only a change checked after the review sends the memory back (a strict comparison of millisecond stamps).
  await new Promise(resolve => setTimeout(resolve, 5));
  await doc("before", "规则.md", "修订后的原文");
  const [job] = await scheduleMemoryReview(app);
  expect(job.input.cited).toContain(m.id);
  await removeMember(app, "before", userId);
  await addMember(app, "later", userId, "reader");
  const role = vi.spyOn(runner, "runRole").mockResolvedValue(result);
  await handle(job);
  const input = role.mock.calls[0][1];
  expect(input.userId).toBe(userId);
  expect(input.readScope).toEqual([personal, "both"]);
  expect(input.task).toContain("both");
  expect(input.task).not.toMatch(/before|later|原文|规则\.md/);
  expect(input.task).not.toContain(src);
});

it("复核期间停用成员，不替复核者标记未作答的记忆", async () => {
  const { app, handle, doc, memory } = await setup();
  const m = await memory(personal, await doc(personal, "退款.md", "超过七天人工复核"));
  const [job] = await scheduleMemoryReview(app);
  vi.spyOn(runner, "runRole").mockImplementation(async () => {
    await updateUser(app, userId, { disabled: true });
    return result;
  });
  await expect(handle(job)).rejects.toMatchObject({ status: 403 });
  expect(await one(app.db, "select reviewed_at from memories where id=?", m.id)).toEqual({ reviewed_at: null });
});

it("成员手动整理团队目录时可用自己的权限，中途失去授权不再排下一批", async () => {
  const { app, handle } = await setup();
  await createSpace(app, { id: "shop", name: "示例商城" });
  await addMember(app, "shop", userId, "editor");
  for (let i = 0; i < 60; i++) {
    const at = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
    await run(app.db, "insert into memories(id,space_id,kind,subject,content,created_by,created_at,updated_at) values(?,'shop','fact','','待整理','agent',?,?)", `m${i}`, at, at);
  }
  const job = await createRun(app, { kind: "memory-organize", spaceId: "shop", userId, title: "整理目录" });
  const role = vi.spyOn(runner, "runRole").mockImplementation(async () => {
    await removeMember(app, "shop", userId);
    return result;
  });
  await expect(handle(job)).rejects.toMatchObject({ status: 403 });
  expect(role).toHaveBeenCalledTimes(1);
  expect((await listRuns(app, { kind: "memory-organize" })).map(r => r.id)).toEqual([job.id]);
});
