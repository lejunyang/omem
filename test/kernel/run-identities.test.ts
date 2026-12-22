import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyRequest } from "fastify";
import { who } from "../../src/kernel/http/request.ts";
import { invite } from "../../src/kernel/peers/peers.ts";
import { requireHostAccount } from "../../src/kernel/identity/space-jobs.ts";
import { saveContext, listContexts } from "../../src/loops/intake/listen.ts";
import { upsertItem } from "../../src/context/items/store.ts";
import { submitLineState } from "../../src/context/items/work/lines.ts";
import { takeOverRun } from "../../src/loops/chat/awareness.ts";
import { maybeSummarize } from "../../src/kernel/agent/session/live.ts";
import { receive } from "../../src/kernel/agent/session/inbox.ts";
import "../../src/kernel/agent/jobs.ts";
import { retryRun } from "../../src/kernel/agent/run/retry.ts";
import * as runner from "../../src/kernel/agent/run/runner.ts";
import { __testHandlers, cancelRun, createRun, getRun, listRuns, runUser, stopRun } from "../../src/kernel/agent/run/runs.ts";
import { saveAgentSpec } from "../../src/kernel/agent/prompt/specs.ts";
import { addMessage, createThread, getThread } from "../../src/kernel/agent/session/threads.ts";
import { revokeToolToken, toolContextForToken } from "../../src/agents/tools.ts";
import { fireWake } from "../../src/loops/supervise/wakes.ts";
import { canReadRun } from "../../src/kernel/identity/permissions.ts";
import { agentProfileSchema } from "../../src/core/config.ts";
import { one, run } from "../../src/core/db.ts";
import { createSpace } from "../../src/core/spaces.ts";
import { accessibleSpaces, addMember, createUser, removeMember, updateUser } from "../../src/core/users.ts";
import { LOOSE_PAGES, movePages, writePage } from "../../src/context/wiki/store.ts";
import { testApp } from "../helpers.ts";
import { inspectRunIdentities } from "./run-identity-cases.ts";

const spaceId = "team", userId = "editor";
const apps: ReturnType<typeof testApp>[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) app.db.close();
});

function setup() {
  const app = testApp();
  apps.push(app);
  return app;
}

function memberApp() {
  const app = setup();
  createSpace(app, { id: spaceId, name: "项目 A" });
  createUser(app, { id: userId, name: "编辑成员" });
  addMember(app, spaceId, userId, "editor");
  return app;
}

function expectUser(app: ReturnType<typeof testApp>, id: string, user: string) {
  const row = one<{ user_id: string; scope: string | null }>(app.db, "select user_id,scope from runs where id=?", id)!;
  expect(row.user_id).toBe(user);
  expect(runUser(app, id)).toBe(user);
  expect(row.scope === null ? null : JSON.parse(row.scope).sort()).toEqual(accessibleSpaces(app, user)?.sort() ?? null);
}

describe("成员发起的运行", () => {
  it("未认证请求拿不到本人权限，配对也不能借用缺失或停用的账号", () => {
    const app = memberApp();
    const tokens = () => one<{ n: number }>(app.db, "select count(*) n from api_tokens")!.n;
    const before = tokens();
    for (const missing of [undefined, null, "", "  "]) {
      expect(() => who({ userId: missing } as unknown as FastifyRequest)).toThrowError(expect.objectContaining({ status: 401 }));
      expect(() => requireHostAccount(app, missing as string)).toThrowError(expect.objectContaining({ status: 403 }));
      expect(() => invite(app, { userId: missing as string })).toThrow("配对需要有效的用户账号");
    }
    updateUser(app, userId, { disabled: true });
    expect(() => invite(app, { userId })).toThrow("配对需要有效的用户账号");
    expect(tokens()).toBe(before);
  });

  it("接手旧子运行按父运行找发起人，实例主人不能代替成员接手", () => {
    const app = memberApp();
    const parent = createRun(app, { kind: "agent", title: "发起整理", userId, spaceId });
    const child = createRun(app, { kind: "ingest", title: "继续整理", userId, spaceId, parentId: parent.id });
    run(app.db, "update runs set user_id=null where id=?", child.id);
    expect(() => takeOverRun(app, { runId: null, userId: "owner" }, child.id)).toThrow("只能接手自己的运行");
    expect(getRun(app, child.id).status).toBe("queued");
    takeOverRun(app, { runId: null, userId }, child.id);
    expect(getRun(app, child.id).output?.takenOverBy).toBe(userId);
  });

  it("新关注必须有归属，更新沿用原账号，找不到的事项不能记到本人名下", () => {
    const app = memberApp();
    const place = { kind: "place" as const, chats: ["oc_room"] };
    const before = listContexts(app).length;
    expect(() => saveContext(app, { ...place, userId: "" })).toThrow("新建关注需要指定用户");
    expect(() => saveContext(app, { ...place, id: "ctx-missing" })).toThrow("新建关注需要指定用户");
    expect(() => saveContext(app, { kind: "item", itemId: "missing" })).toThrow("关注的事项不存在");
    expect(listContexts(app)).toHaveLength(before);
    const member = saveContext(app, { ...place, userId });
    const update = saveContext(app, { id: member.id, kind: "place", status: "paused" });
    expect(update.userId).toBe(userId);
    updateUser(app, userId, { disabled: true });
    expect(() => saveContext(app, { ...place, userId })).toThrow("关注需要有效的用户账号");
  });

  it("成员事项的关注会话和旧工作线子运行都沿用原成员", () => {
    const app = memberApp();
    const item = (userId: string) => upsertItem(app, undefined, { userId, spaceId, kind: "line", title: "项目进度" }, "user");
    const line = item(userId);
    const ctx = saveContext(app, { kind: "item", itemId: line.id, spaceId });
    expect(ctx.userId).toBe(userId);
    expect(one<{ user_id: string }>(app.db, "select user_id from conversations where id=?", ctx.conversationId)?.user_id).toBe(userId);
    const parent = createRun(app, { kind: "work-state", userId, spaceId, title: "归工作线" });
    const child = (lineState: string) => {
      const r = createRun(app, { kind: "agent", userId, spaceId, title: "看进度", input: { lineState }, parentId: parent.id });
      run(app.db, "update runs set status='running', user_id=null where id=?", r.id);
      return r.id;
    };
    expect(() => submitLineState(app, child(line.id), { now: "进度已核对" })).not.toThrow();
    expect(() => submitLineState(app, child(item("owner").id), { now: "进度已核对" })).toThrow("不是这条线本人的运行");
  });

  it("新运行必须写明发起人，父运行和输入里的用户不能补这个字段", () => {
    const app = memberApp();
    const parent = createRun(app, { kind: "agent", title: "发起请教", userId, spaceId });
    const rows = () => one<{ n: number }>(app.db, "select count(*) n from runs")!.n;
    const before = rows();
    for (const missing of [undefined, null, "", "  "]) {
      expect(() => createRun(app, { title: "未写发起人", kind: "agent", parentId: parent.id, input: { userId },
        userId: missing as string })).toThrow("需要明确发起人");
    }
    expect(rows()).toBe(before);
  });

  it("只读成员不能排队，编辑成员能读自己的运行，范围不含未授权的项目", async () => {
    const app = setup();
    const rows = await inspectRunIdentities(app);
    expect(rows).toHaveLength(7);
    expect(rows.filter(r => !r.ok)).toEqual([]);
    for (const { id, label } of rows) {
      expectUser(app, id, userId);
      expect(canReadRun(app, userId, id), label).toBe(true);
      expect(canReadRun(app, "reader", id), label).toBe(false);
    }
  });

  it("准备工具时核对当前权限，成员离开项目后不能再以旧运行启动", async () => {
    const app = setup();
    const rows = await inspectRunIdentities(app);
    app.baseUrl = "http://127.0.0.1:1";
    const profile = agentProfileSchema.parse({ id: "fixture", transport: "acp", command: process.execPath });
    // Only the run id identifies the caller. Ask for more than the member can read.
    const toolScope = (runId: string) => {
      const { token } = runner.prepareRun(app, {
        actor: { role: "assistant" }, profile, spaceId, runId,
        spaces: [spaceId, "personal", "other"], alsoRead: ["other"],
      });
      try {
        const { userId, spaces, writable } = toolContextForToken(app, token)!;
        return { userId, spaces, writable };
      } finally { revokeToolToken(token); }
    };
    for (const { id, label } of rows) {
      expect(toolScope(id), label).toEqual({ userId, spaces: [spaceId], writable: [spaceId] });
    }
    removeMember(app, spaceId, userId);
    for (const { id, label } of rows) {
      expect(() => toolScope(id), label).toThrow(expect.objectContaining({ status: 403 }));
    }
  });

  it("重试和 Wiki 自动重写仍归原成员，原档案唤醒时重算范围", async () => {
    const app = setup();
    const rows = await inspectRunIdentities(app);
    const agent = listRuns(app, { kind: "agent" })[0];
    const wake = () => fireWake(app, {
      note: "继续整理项目说明", setAt: new Date().toISOString(),
      target: { spec: "sample", resumeRunId: agent.id }, setBy: { agent: "sample", runId: agent.id },
    }).runId!;
    addMember(app, "other", userId, "reader");
    expectUser(app, wake(), userId);
    removeMember(app, "other", userId);
    expectUser(app, wake(), userId);

    const write = listRuns(app, { kind: "wiki-write" })[0];
    await stopRun(app, write.id, "写作未完成");
    await vi.waitFor(() => {
      const rewrite = listRuns(app, { kind: "wiki-write" }).find(r => r.input.attempt === 2);
      expect(rewrite).toBeDefined();
      expectUser(app, rewrite!.id, userId);
    });
    for (const { id } of rows) {
      if (id !== write.id) cancelRun(app, id);
      expectUser(app, (await retryRun(app, id)).id, userId);
    }
  });

  it("缺少发送人时拒绝在已有会话里下命令，也不自动创建会话", async () => {
    const app = memberApp();
    const t = createThread(app, { userId, channel: "web", spaceId });
    // @ts-expect-error 模拟未传发送人的旧入口。
    await expect(receive(app, { conversationId: t.id, text: "/todo 新任务" })).rejects.toThrow(/发送人/);
    await expect(receive(app, { userId: " ", conversationId: "unknown", text: "整理问题" })).rejects.toThrow(/发送人/);
    expect(one(app.db, "select id from conversations where id='unknown'")).toBeUndefined();
    expect(listRuns(app)).toHaveLength(0);
  });

  it("/as 单次交办按当前消息的发起人归属，即使会话由另一个人创建", async () => {
    const app = memberApp();
    saveAgentSpec(app, { name: "sample", description: "整理示例", prompt: "整理项目说明。" }, "user");
    for (const [creator, sender] of [["owner", userId], [userId, "owner"]] as const) {
      const thread = createThread(app, { userId: creator, channel: "web", spaceId });
      const sent = await receive(app, { conversationId: thread.id, userId: sender, text: "/as sample 整理项目说明" });
      const task = listRuns(app, { kind: "agent" }).find(r => r.input.threadId === thread.id)!;
      expect(sent.reply).toContain(task.id);
      expectUser(app, task.id, sender);
    }
  });
});

describe("整理目录的续轮", () => {
  it.each(["memory-organize", "wiki-organize"] as const)("%s 继承发起人，并按下一轮的成员资格重算范围", async kind => {
    const app = memberApp();
    createSpace(app, { id: "other", name: "项目 B" });
    addMember(app, "other", userId, "reader");
    const first = createRun(app, { kind, spaceId, userId, title: "整理目录" });
    expectUser(app, first.id, userId);
    if (kind === "memory-organize") {
      for (let i = 0; i < 61; i++) {
        const at = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
        run(app.db, "insert into memories(id,space_id,kind,subject,content,created_by,created_at,updated_at) values(?,?,?,?,?,?,?,?)",
          `m_${i}`, spaceId, "fact", "", `项目 A 的第 ${i} 条约定`, "user", at, at);
      }
    } else {
      for (let i = 0; i <= LOOSE_PAGES; i++) {
        const title = `项目说明 ${i}`;
        writePage(app, spaceId, `p${i}`, { meta: { title, summary: title, kind: "guide" }, body: title }, { commit: false });
      }
    }
    // Drive the real handler through one full batch without contacting a model.
    const role = vi.spyOn(runner, "runRole").mockImplementation(async () => {
      removeMember(app, "other", userId);
      if (kind === "wiki-organize") movePages(app, spaceId, [{ from: "p0", to: "指南/p0" }]);
      return { text: "已整理", profileId: "fake" } as Awaited<ReturnType<typeof runner.runRole>>;
    });
    await __testHandlers.get(kind)!({ app, run: first, signal: new AbortController().signal, event() {}, output() {} });
    expect(role).toHaveBeenCalledTimes(1);
    const next = listRuns(app, { kind }).filter(r => r.id !== first.id);
    expect(next).toHaveLength(1);
    expect(next[0].input.round).toBe(2);
    expect(next[0].parentId).toBe(first.parentId);
    expect(accessibleSpaces(app, userId)).not.toContain("other");
    expectUser(app, next[0].id, userId);
  });
});

it("summarizes with the conversation owner's actual workspace without moving the conversation", async () => {
  const app = setup();
  createUser(app, { id: userId, name: userId });
  createSpace(app, { id: spaceId, name: "项目 A" });
  addMember(app, spaceId, userId, "reader");
  const memberSpace = `personal-${userId}`;
  const summarize = __testHandlers.get("thread-summary")!;
  const model = vi.spyOn(runner, "runRole").mockResolvedValue({
    text: "摘要", agent: "fake", stopReason: "end_turn", profileId: "fake", ai: { profile: "fake" },
  });
  for (const [owner, original, queued, execution] of [
    ["owner", "personal", "personal", "personal"],
    [userId, "personal", memberSpace, memberSpace],
    [userId, spaceId, spaceId, memberSpace],
  ]) {
    const thread = createThread(app, { userId: owner, channel: "lark", spaceId: original });
    addMessage(app, thread.id, "user", "测试摘要");
    const job = maybeSummarize(app, thread.id, 1)!;
    expect(job.spaceId).toBe(queued);
    expect(runUser(app, job.id)).toBe(owner);
    if (original === spaceId) removeMember(app, spaceId, owner);
    const mismatched = createRun(app, {
      kind: "thread-summary", title: "测试", userId: owner === "owner" ? userId : "owner",
      spaceId: original, input: { threadId: thread.id },
    });
    const context = { app, signal: new AbortController().signal, event() {}, output() {} };
    const previous = model.mock.calls.length;
    await summarize({ ...context, run: mismatched });
    expect(model.mock.calls).toHaveLength(previous);
    await summarize({ ...context, run: job });
    expect(model.mock.calls.at(-1)?.[1]).toMatchObject({ runId: job.id, spaceId: execution, spaces: [execution] });
    expect(getThread(app, thread.id)).toMatchObject({ summary: "摘要", spaceId: original });
  }
});
