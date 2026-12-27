import { describe, expect, it, vi } from "vitest";
import { run } from "../../../src/core/db.ts";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { scheduleMemoryOrganize } from "../../../src/kernel/agent/jobs.ts";
import * as runner from "../../../src/kernel/agent/run/runner.ts";
import { addMember, createUser, personalSpaceId, removeMember } from "../../../src/core/users.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { assignRun, releaseAssignment } from "../../../src/kernel/identity/run-subjects.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { setRange } from "../../../src/context/shared/range.ts";
import { __testHandlers, createRun, listRuns, type Run } from "../../../src/kernel/agent/run/runs.ts";
import { ensureFolder, folderOverview, listFolders, folderTreeText, moveMemories, relocateFolder } from "../../../src/context/memory/folders.ts";
import { getMemory, listMemories, memoryHistory, remember, retract, supersede } from "../../../src/context/memory/store.ts";
import { testApp } from "../../helpers.ts";

const agentCtx = async (app: Awaited<ReturnType<typeof testApp>>) =>
  (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: "r_test", spaceId: "personal", spaces: null, tools: null, actor: "agent", role: "assistant" })))!;
const userCtx = async (app: Awaited<ReturnType<typeof testApp>>) => (await toolContextForToken(app, issueToolToken({ userId: "owner", runId: null, spaceId: "personal", spaces: null, tools: null, actor: "user" })))!;

describe("memory folders", () => {
  it("files a memory on write: a new folder needs a description, look-alike or too-deep folders are refused", async () => {
    const app = await testApp();
    const ctx = await agentCtx(app);
    const base = { kind: "fact", source_refs: [] as string[] };
    const user = await userCtx(app);
    let r = await callTool(ctx, "remember", { ...base, content: "项目 A 每周二下午发布。", folder: "工作/项目A" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/folder_description/);
    expect(await listMemories(app, {})).toHaveLength(0);

    r = await callTool(user, "remember", { ...base, content: "项目 A 每周二下午发布。", folder: "工作 / 项目A", folder_description: "项目 A 的发布、环境与值班" });
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(/放在「工作\/项目A」/);
    expect((await listFolders(app, "personal")).map((f) => [f.path, f.description, f.total])).toEqual([
      ["工作", "", 1],
      ["工作/项目A", "项目 A 的发布、环境与值班", 1],
    ]);

    r = await callTool(ctx, "remember", { ...base, content: "项目 A 只有预发环境。", folder: "工作/项目 a", folder_description: "x" });
    expect(r.text).toMatch(/已有目录「工作\/项目A」/);
    r = await callTool(ctx, "remember", { ...base, content: "项目 A 的值班表每月初更新。", folder: "工作/项目A/值班/早班", folder_description: "x" });
    expect(r.text).toMatch(/最多 3 层/);
    // An existing folder needs nothing more; no folder at all is fine and waits for the organizer.
    expect((await callTool(ctx, "remember", { ...base, content: "项目 A 只有预发环境，没有测试环境。", folder: "工作/项目A", distinct_from: (await listMemories(app, {})).map((m) => m.id) })).isError).toBe(false);
    expect((await callTool(ctx, "remember", { ...base, kind: "preference", content: "本人喜欢先看结论再看细节。" })).text).toMatch(/未放目录/);
    expect((await folderOverview(app, "personal")).unfiled).toEqual({ personal: 1 });
    expect(await folderTreeText(app, "personal")).toMatch(/- 工作\/项目A（2）：项目 A 的发布/);
  });

  it("keeps the folder through corrections and moves whole version chains; recall filters by folder", async () => {
    const app = await testApp();
    const ctx = await agentCtx(app);
    const user = await userCtx(app);
    await callTool(user, "remember", { kind: "fact", content: "项目 A 每周二发布。", folder: "项目A", folder_description: "项目 A 的约定" });
    const first = (await listMemories(app, {}))[0];
    await callTool(user, "supersede", { memory_id: first.id, content: "项目 A 改为每周四发布。" });
    const now = (await listMemories(app, { status: "active" }))[0];
    expect(now.folder).toBe("项目A");

    let r = await callTool(ctx, "organize_memories", { actions: [{ op: "create", folder: "生活/出行", description: "差旅和出行安排" }, { op: "move", folder: "生活/出行", memory_ids: [now.id] }, { op: "move", folder: "生活/新目录", memory_ids: [now.id] }] });
    expect(r.text).toMatch(/1\. 已建「生活\/出行」/);
    expect(r.text).toMatch(/2\. 1 条放进「生活\/出行」/);
    expect(r.text).toMatch(/3\. 失败：.*folder_description|3\. 失败：.*新目录/);
    expect((await getMemory(app, first.id)).folder).toBe("生活/出行");

    expect((await callTool(ctx, "recall", { folder: "生活" })).text).toMatch(/目录 生活\/出行/);
    expect((await callTool(ctx, "recall", { folder: "项目A" })).text).toBe("没有相关记忆。");
    await remember(app, { spaceId: "personal", kind: "fact", content: "本人的工位在三楼。" });
    expect((await callTool(ctx, "recall", { folder: "未归档" })).text).toMatch(/工位在三楼/);
    const corrected = await callTool(user, "supersede", { memory_id: now.id, content: "项目 A 改为每周三发布。", folder: "项目A" });
    expect(corrected.isError).toBe(false);
    expect((await memoryHistory(app, now.id)).map(m => m.folder)).toEqual(["项目A", "项目A", "项目A"]);
  });

  it("renames, merges and removes folders without losing memories", async () => {
    const app = await testApp();
    const ctx = await agentCtx(app);
    const a = await remember(app, { spaceId: "personal", kind: "fact", content: "甲", folder: "工作/项目A/发布" });
    const b = await remember(app, { spaceId: "personal", kind: "fact", content: "乙", folder: "工作/项目B" });
    await run(app.db, "insert into memory_folders(space_id, path, description, created_at, updated_at) values('personal','工作/项目B','项目 B 的约定','x','x')");

    let r = await callTool(ctx, "organize_memories", { actions: [{ op: "rename", folder: "工作/项目A", to: "工作/项目B" }] });
    expect(r.text).toMatch(/并入「工作\/项目B」，涉及 1 条/);
    expect((await getMemory(app, a.id)).folder).toBe("工作/项目B/发布");
    expect((await listFolders(app, "personal")).find((f) => f.path === "工作/项目B")).toMatchObject({ description: "项目 B 的约定", count: 1, total: 2 });
    expect((await listFolders(app, "personal")).some((f) => f.path.startsWith("工作/项目A"))).toBe(false);

    r = await callTool(ctx, "organize_memories", { actions: [{ op: "remove", folder: "工作/项目B" }] });
    expect((await getMemory(app, a.id)).folder).toBe("工作/发布");
    expect((await getMemory(app, b.id)).folder).toBe("工作");
    r = await callTool(ctx, "organize_memories", { actions: [{ op: "remove", folder: "工作" }] });
    expect((await getMemory(app, b.id)).folder).toBe("");
    expect((await getMemory(app, a.id)).folder).toBe("发布");
    expect((await callTool(ctx, "organize_memories", { actions: [{ op: "rename", folder: "发布", to: "发布/子目录", description: "x" }] })).text).toMatch(/自己下面/);
  });

  it("queues an organizing pass only when something was filed nowhere since the last one", async () => {
    const app = await testApp();
    await remember(app, { spaceId: "personal", kind: "fact", content: "项目 A 每周二发布。" });
    const runs = await scheduleMemoryOrganize(app);
    expect(runs.map((r) => r.title)).toEqual(["整理记忆目录（1 条未归档）"]);
    expect(await scheduleMemoryOrganize(app)).toEqual([]);
    const later = new Date(Date.now() + 1000).toISOString();
    await run(app.db, "update runs set status = 'done', started_at = ? where id = ?", later, runs[0].id);
    expect(await scheduleMemoryOrganize(app)).toEqual([]);
    await run(app.db, "update memories set created_at = ?", new Date(Date.now() + 5000).toISOString());
    expect(await scheduleMemoryOrganize(app)).toHaveLength(1);
    expect(await listRuns(app, { kind: "memory-organize" })).toHaveLength(2);
  });
});

it("同一毫秒写入的记忆分两批归档，续批不遗漏也不重读", async () => {
  const app = await testApp();
  const at = "2026-01-01T00:00:00.000Z";
  const ids = Array.from({ length: 61 }, (_, i) => `m_${String(i).padStart(2, "0")}`);
  const role = vi.spyOn(runner, "runRole").mockResolvedValue({ text: "已检查", profileId: "test" } as Awaited<ReturnType<typeof runner.runRole>>);
  try {
    for (const id of ids)
      await run(app.db, "insert into memories(id,space_id,kind,content,created_by,created_at,updated_at) values(?,'personal','fact','待归档','agent',?,?)", id, at, at);
    const [first] = await scheduleMemoryOrganize(app);
    const handle = (job: Run) => __testHandlers.get(job.kind)!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
    await handle(first);
    const second = (await listRuns(app, { kind: "memory-organize" })).find(r => r.id !== first.id)!;
    await handle(second);
    const batches = role.mock.calls.map(([, input]) => input.task.match(/m_\d+/g) ?? []);
    expect(batches.map(b => b.length)).toEqual([60, 1]);
    expect(batches.flat().sort()).toEqual(ids);
  } finally {
    role.mockRestore();
    app.db.close();
  }
});

it("含表情的目录改名时，记忆和目录说明一起带到新路径", async () => {
  const app = await testApp();
  try {
    const m = await remember(app, { spaceId: "personal", kind: "fact", content: "项目 A 每周一发布。", folder: "🚀发布/项目 A" });
    await ensureFolder(app, "personal", m.folder, "发布流程");
    expect(await relocateFolder(app, "personal", "🚀发布", "交付", { userId: "owner", actor: "user" })).toBe(1);
    expect((await getMemory(app, m.id)).folder).toBe("交付/项目 A");
    expect(await listFolders(app, "personal")).toContainEqual(expect.objectContaining({ path: "交付/项目 A", count: 1, description: "发布流程" }));
  } finally { app.db.close(); }
});

it("一条记忆在两台设备分别更正后，按当前版本看历史和移目录都沿着它自己的分支", async () => {
  const app = await testApp();
  try {
    const old = await remember(app, { spaceId: "personal", kind: "agreement", content: "发布定在周一。" });
    const local = await supersede(app, old.id, { content: "发布改到周二。" });
    const imported = await remember(app, { spaceId: "personal", kind: "agreement", content: "发布改到周三。" });
    await run(app.db, "update memories set supersedes=? where id=?", old.id, imported.id);
    expect((await memoryHistory(app, imported.id)).map(m => m.id)).toEqual([old.id, imported.id]);
    expect(await moveMemories(app, "personal", [imported.id], "发布", { userId: "owner", actor: "user" })).toBe(1);
    expect((await getMemory(app, imported.id)).folder).toBe("发布");
    expect((await getMemory(app, local.id)).folder).toBe("");
  } finally { app.db.close(); }
});

it("手动整理成员个人空间时，未归档批次不含该成员的仅私下记忆", async () => {
  const app = await testApp();
  const role = vi.spyOn(runner, "runRole").mockResolvedValue({ text: "已检查", profileId: "test" } as Awaited<ReturnType<typeof runner.runRole>>);
  try {
    await createUser(app, { id: "editor", name: "项目成员" });
    const spaceId = personalSpaceId("editor");
    const secret = await remember(app, { spaceId, kind: "fact", content: "仅供个人参考。" });
    await setRange(app, "editor", "memory", secret.id, "private");
    await remember(app, { spaceId, kind: "fact", content: "会议室在三楼。" });
    const job = await createRun(app, { userId: "owner", kind: "memory-organize", spaceId, title: "整理记忆目录" });
    await __testHandlers.get(job.kind)!({ app, run: job, signal: new AbortController().signal, event() {}, output() {} });
    expect(role.mock.calls[0][1].task).toContain("会议室在三楼");
    expect(role.mock.calls[0][1].task).not.toContain("仅供个人参考");
    expect(role.mock.calls[0][1].task).toContain("1 条记忆未归档");
    expect((await folderOverview(app, spaceId, "editor")).unfiled).toEqual({ [spaceId]: 2 });
    await remember(app, { spaceId: "personal", kind: "fact", content: "周五开会。" });
    expect((await folderOverview(app, ["personal", spaceId], "owner")).unfiled).toEqual({ personal: 1, [spaceId]: 1 });
    await moveMemories(app, spaceId, [secret.id], "工作", { userId: "editor", actor: "user" });
    expect(await listFolders(app, spaceId, "owner")).toContainEqual(expect.objectContaining({ path: "工作", count: 0 }));
    expect(await listFolders(app, spaceId, "editor")).toContainEqual(expect.objectContaining({ path: "工作", count: 1 }));
  } finally {
    role.mockRestore();
    app.db.close();
  }
});

it("同一条记忆反复撤回，不改写撤回时间和原因，过期的更正前版本也保持原样", async () => {
  const app = await testApp();
  try {
    const old = await remember(app, { spaceId: "personal", kind: "fact", content: "会议在周一。" });
    const next = await supersede(app, old.id, { content: "会议改为周三。" });
    const original = await getMemory(app, old.id);
    const gone = await retract(app, next.id, "取消会议");
    expect(await retract(app, next.id, "再次取消")).toEqual(gone);
    expect(await retract(app, old.id, "过时请求")).toEqual(original);
    const reply = await callTool(await agentCtx(app), "forget", { memory_id: old.id, reason: "重复提交" });
    expect(reply.text).toContain("未改动");
  } finally { app.db.close(); }
});

it("合并进来的版本链接断开、成环或跨空间时，只展示本空间里能接上的版本", async () => {
  const app = await testApp();
  try {
    const old = await remember(app, { spaceId: "personal", kind: "agreement", content: "发布定在周一。" });
    const next = await supersede(app, old.id, { content: "发布改到周二。" });
    await run(app.db, "update memories set superseded_by=? where id=?", next.id, old.id);
    const history = async () => (await memoryHistory(app, old.id)).map(m => m.id);
    expect(await history()).toEqual([old.id, next.id]);
    await run(app.db, "update memories set superseded_by='missing' where id=?", next.id);
    expect(await history()).toEqual([old.id, next.id]);
    await createUser(app, { id: "editor", name: "项目成员" });
    await run(app.db, "update memories set space_id=? where id=?", personalSpaceId("editor"), next.id);
    expect(await history()).toEqual([old.id]);
  } finally { app.db.close(); }
});

it("不能从父目录批量改动别人的仅私下记忆，目录主人仍能操作", async () => {
  const app = await testApp();
  try {
    await createUser(app, { id: "editor", name: "项目成员" });
    const space = personalSpaceId("editor");
    const secret = await remember(app, { spaceId: space, kind: "fact", content: "周二到访。", folder: "工作/排期" });
    await setRange(app, "editor", "memory", secret.id, "private");
    const elsewhere = await remember(app, { spaceId: "personal", kind: "fact", content: "周四开会。" });
    await expect(moveMemories(app, space, [elsewhere.id], "工作", { userId: "editor", actor: "user" })).rejects.toMatchObject({ status: 404 });
    const actions = [{ op: "rename", folder: "工作", to: "项目", description: "项目进展" }, { op: "remove", folder: "工作" }];
    const ctx = { ...await agentCtx(app), spaceId: space, runId: null };
    const denied = await callTool(ctx, "organize_memories", { space, actions });
    expect(denied.text.match(/失败/g)).toHaveLength(2);
    expect(denied.text).not.toMatch(/1 条记忆|周二到访/);
    expect((await getMemory(app, secret.id)).folder).toBe("工作/排期");
    const mine = await callTool({ ...ctx, userId: "editor" }, "organize_memories", { space, actions: [actions[1]] });
    expect(mine.text).toContain("已删除");
    expect((await getMemory(app, secret.id)).folder).toBe("排期");
  } finally { app.db.close(); }
});

it("通过可见的新版本移动记忆，也要核对链上其他版本，不能只改动半批", async () => {
  const app = await testApp();
  try {
    await createUser(app, { id: "editor", name: "项目成员" });
    const spaceId = personalSpaceId("editor");
    const doc = await upsertSource(app, { spaceId, kind: "doc", uri: "排期", title: "排期", text: "周二发布" });
    const old = await remember(app, { spaceId, kind: "fact", content: "周二发布。", sourceRefs: [`src:${doc.id}#L1`] });
    const current = await supersede(app, old.id, { content: "周三发布。" });
    const other = await remember(app, { spaceId, kind: "fact", content: "周五复盘。" });
    await setRange(app, "editor", "source", doc.id, "private");
    expect((await getMemory(app, old.id)).visibility).toBe("private");
    expect((await getMemory(app, current.id)).visibility).toBeUndefined();
    await expect(moveMemories(app, spaceId, [other.id, current.id], "发布", { userId: "owner", actor: "user" })).rejects.toMatchObject({ status: 404 });
    for (const id of [old.id, current.id, other.id]) expect((await getMemory(app, id)).folder).toBe("");
    expect(await listFolders(app, spaceId)).toEqual([]);
    const correction = await callTool({ ...await userCtx(app), spaceId }, "supersede", { memory_id: current.id, content: "改到周四发布。", folder: "发布" });
    expect(correction.isError).toBe(true);
    expect(await getMemory(app, current.id)).toMatchObject({ status: "active", supersededBy: null });
    expect((await memoryHistory(app, current.id)).map(m => m.id)).toEqual([old.id, current.id]);
  } finally { app.db.close(); }
});

it("为成员做时记忆目录只计双方可读的条目，仅借登录和切回后仍按发起人读取", async () => {
  const app = await testApp();
  const rule = await createRun(app, { kind: "agent", title: "规则查目录", userId: "owner", spaceId: "personal" });
  try {
    app.config.members.ownerSeesPersonal = true;
    // Even a second owner may see counts only for records both accounts can read.
    const member = await createUser(app, { id: "co-owner", name: "协管人", role: "owner" });
    const other = personalSpaceId(member.id);
    for (const userId of ["owner", member.id]) {
      const spaceId = personalSpaceId(userId);
      await ensureFolder(app, spaceId, "工作/发布", "发布安排", "user");
      const save = (folder: string) => remember(app, { spaceId, kind: "fact", content: "每周二发布。", folder });
      const prior = await save("工作/发布");
      await supersede(app, prior.id, { content: "改为每周三发布。" });
      await save("");
      for (const folder of ["工作/发布", "单独安排", ""]) {
        const secret = await save(folder);
        await setRange(app, userId, "memory", secret.id, "private");
      }
    }
    const ctx = { ...await agentCtx(app), runId: rule.id };
    const read = (space: string) => callTool(ctx, "list_memory_folders", { space });
    const mine = (await read("personal")).text;
    expect(mine).toContain("发布（2）：发布安排");
    expect(mine).toContain("单独安排（1）");
    expect(mine).toContain("未归档：2 条");
    await assignRun(app, rule.id, member.id);
    expect((await read("personal")).text).toBe(mine);
    await assignRun(app, rule.id, member.id, true);
    for (const id of ["personal", other]) {
      const shared = await read(id);
      expect(shared.isError).toBe(false);
      expect(shared.text).toContain("工作（0 / 1）");
      expect(shared.text).toContain("发布（1）：发布安排");
      expect(shared.text).toContain("未归档：1 条");
      expect(shared.text).not.toContain("单独安排");
    }
    const started = read("personal");
    releaseAssignment(rule.id);
    expect((await started).text).toContain("未归档：1 条");
    expect((await read("personal")).text).toBe(mine);
    await assignRun(app, rule.id, member.id, true);
    app.config.members.ownerSeesPersonal = false;
    for (const id of ["personal", other]) expect((await read(id)).isError).toBe(true);
    await assignRun(app, rule.id, null);
    expect((await read("personal")).text).toBe(mine);
    expect((await read(other)).isError).toBe(true);
  } finally { releaseAssignment(rule.id); app.db.close(); }
});

it("为成员做时撤回读空间权限立即生效，改成仅借登录后恢复发起人的权限", async () => {
  const app = await testApp();
  const rule = await createRun(app, { kind: "agent", title: "查项目目录", userId: "owner", spaceId: "personal" });
  try {
    app.config.members.ownerSeesPersonal = true;
    const member = await createUser(app, { id: "reader", name: "项目成员" });
    const home = personalSpaceId(member.id);
    const secret = await remember(app, { spaceId: home, kind: "fact", content: "周五到访。", folder: "个人安排" });
    await setRange(app, member.id, "memory", secret.id, "private");
    await remember(app, { spaceId: home, kind: "fact", content: "会议改到周四。", folder: "会议" });
    const project = await createSpace(app, { id: "project-a", name: "项目 A" });
    await addMember(app, project.id, member.id, "reader");
    await ensureFolder(app, project.id, "进度", "项目进展");
    const ctx = { ...await agentCtx(app), runId: rule.id };
    const read = (space = project.id) => callTool(ctx, "list_memory_folders", { space });
    await assignRun(app, rule.id, member.id, true);
    const personal = await read(home);
    expect(personal.text).toContain("会议（1）");
    expect(personal.text).not.toContain("个人安排");
    expect((await read("personal")).isError).toBe(true);
    app.config.members.ownerSeesPersonal = false;
    expect((await read(home)).isError).toBe(true);
    expect((await read()).text).toContain("项目进展");
    await removeMember(app, project.id, member.id);
    const denied = await read();
    expect(denied.isError).toBe(true);
    expect(denied.text).not.toContain("项目进展");
    await assignRun(app, rule.id, member.id);
    expect((await read()).text).toContain("项目进展");
  } finally { releaseAssignment(rule.id); app.db.close(); }
});
