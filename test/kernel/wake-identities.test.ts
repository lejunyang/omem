import { afterEach, expect, it } from "vitest";
import { receive } from "../../src/kernel/agent/session/inbox.ts";
import { __testHandlers, cancelRun, createRun, getRun, listRuns, runUser, setRunOutput } from "../../src/kernel/agent/run/runs.ts";
import { takeSteering } from "../../src/loops/chat/steer.ts";
import { addMessage, createThread, threadMessages } from "../../src/kernel/agent/session/threads.ts";
import { callTool, issueToolToken, revokeToolToken, toolContextForToken } from "../../src/agents/tools.ts";
import { fireWake, pendingWakes, returnChildReport, scheduleRoundWake, scheduleWake, wakeTime, type WakeInput } from "../../src/loops/supervise/wakes.ts";
import { one, run } from "../../src/core/db.ts";
import { createSpace } from "../../src/core/spaces.ts";
import { addMember, createApiToken, createUser, removeMember, updateUser } from "../../src/core/users.ts";
import { endActing, setActing } from "../../src/loops/rules/acting.ts";
import { startServer } from "../../src/app/http/server.ts";
import { testApp } from "../helpers.ts";

const apps: ReturnType<typeof testApp>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });

function team() {
  const app = testApp();
  apps.push(app);
  const spaceId = "project";
  createSpace(app, { id: spaceId, name: "项目 A" });
  for (const id of ["editor", "manager"]) {
    createUser(app, { id, name: id, role: id === "manager" ? "admin" : "member" });
    addMember(app, spaceId, id, "editor");
  }
  const thread = createThread(app, { channel: "web", spaceId, userId: "owner" });
  const target = { conversationId: thread.id };
  const origin = (userId: string) => createRun(app, { userId, spaceId, kind: "agent", title: "核对", input: { spec: "sample" } });
  const wake = (id: string): WakeInput => ({ target, note: "检查下一轮", setAt: new Date().toISOString(), setBy: { runId: id, agent: "sample" } });
  const ask = (userId: string) => receive(app, { ...target, userId, text: "整理资料" });
  return { app, thread, target, origin, wake, ask };
}

it("共享会话只把唤醒并进同一人的普通提问，备注关联实际接收的运行", async () => {
  const { app, ask, origin, wake, thread } = team();
  const first = await ask("owner");
  const source = origin("editor");
  const own = fireWake(app, wake(source.id)).runId!;
  expect(own).not.toBe(first.runId);
  expect(runUser(app, own)).toBe("editor");
  expect(getRun(app, own)).toMatchObject({ spaceId: "project", parentId: source.id, input: { userId: "editor", wake: true } });
  expect(getRun(app, first.runId!).input.messageIds).toEqual([first.messageId]);
  const joined = fireWake(app, wake(source.id));
  expect(joined.runId).toBe(own);
  const notes = threadMessages(app, thread.id).filter(m => m.meta.wake);
  expect(notes).toHaveLength(2);
  for (const note of notes) {
    expect(note.meta.userId).toBe("editor");
    expect(one(app.db, "select run_id from messages where id=?", note.id)).toEqual({ run_id: own });
  }
});

it("按回复跳过唤醒只看受益人自己说过的话，访客排队的提问不接收唤醒", async () => {
  const { app, thread, origin, wake, target } = team();
  const input = { ...wake(origin("editor").id), setAt: new Date(Date.now() - 10_000).toISOString(), skipIfOwnerSpoke: true };
  addMessage(app, thread.id, "user", "我会看一下", null, {});
  const first = fireWake(app, input);
  expect(first.runId).toBeTruthy();
  cancelRun(app, first.runId!);
  addMessage(app, thread.id, "user", "我来处理", null, { userId: "editor" });
  expect(fireWake(app, input).skipped).toBeTruthy();
  const guest = await receive(app, { ...target, userId: "owner", text: "查进度", asker: "访客", askerId: "guest" });
  expect(guest.runId).toBeTruthy();
  const fired = fireWake(app, wake(origin("owner").id));
  expect(fired.runId).not.toBe(guest.runId);
  run(app.db, "update runs set status='running' where id=?", guest.runId);
  expect(takeSteering(app, guest.runId!)).toBeNull();
});

it("正在回答的成员收不到另一人的唤醒，同一成员可以接续旧运行", async () => {
  const { app, ask, origin, wake } = team();
  const first = await ask("editor");
  // Legacy rows may have the user only on the run, outside the input.
  const initial = getRun(app, first.runId!);
  const { userId, ...input } = initial.input;
  expect(userId).toBe("editor");
  run(app.db, "update runs set status='running', input=? where id=?", JSON.stringify(input), initial.id);
  const other = fireWake(app, wake(origin("owner").id)).runId!;
  expect(takeSteering(app, initial.id)).toBeNull();
  expect(getRun(app, other).status).toBe("queued");
  cancelRun(app, other);
  const same = fireWake(app, wake(initial.id)).runId!;
  expect(takeSteering(app, initial.id)).toContain("检查下一轮");
  expect(getRun(app, same).output.steeredInto).toBe(initial.id);
});

it("已批准的一步、移交给指定运行的消息、指定 AI 的提问都不接收额外指令", () => {
  const { app, origin, wake, thread } = team();
  const source = origin("editor");
  for (const special of [{ itemStepApproval: "step" }, { passedOn: { frontRunId: "front" } }, { turnAi: { profile: "sample" } }, { aiLoginWait: true }]) {
    const queued = createRun(app, { kind: "ask", title: "限定任务", spaceId: "project", lane: thread.id, userId: "editor",
      input: { conversationId: thread.id, messageIds: ["original"], ...special } });
    const fired = fireWake(app, wake(source.id)).runId!;
    expect(fired).not.toBe(queued.id);
    expect(getRun(app, queued.id).input.messageIds).toEqual(["original"]);
    cancelRun(app, queued.id);
    cancelRun(app, fired);
  }
});

it("交给另一档案时使用成员的个人空间，同名档案也不能借用别人的会话或权限", () => {
  const { app, origin, wake } = team();
  const source = origin("editor");
  const other = origin("owner");
  run(app.db, "update runs set input=? where id=?", JSON.stringify({ spec: "sample", lark: { chats: ["demo"] }, fullAccess: true }), other.id);
  setRunOutput(app, other.id, { sessionId: "other-session" });
  for (const target of [{ spec: "second" }, { spec: "sample", resumeRunId: other.id }]) {
    const id = fireWake(app, { ...wake(source.id), target }).runId!;
    expect(runUser(app, id)).toBe("editor");
    expect(getRun(app, id).spaceId).toBe("personal-editor");
    for (const key of ["lark", "fullAccess", "resumeSessionId"]) expect(getRun(app, id).input).not.toHaveProperty(key);
  }
  const same = { ...wake(source.id), target: { spec: "sample", resumeRunId: source.id } };
  setRunOutput(app, source.id, { sessionId: "own-session" });
  expect(getRun(app, fireWake(app, same).runId!)).toMatchObject({ spaceId: "project", input: { resumeSessionId: "own-session" } });
  removeMember(app, "project", "editor");
  expect(fireWake(app, same).skipped).toBeTruthy();
  expect(fireWake(app, wake(source.id)).skipped).toBeTruthy();
  expect(fireWake(app, { ...wake(source.id), target: { ...wake(source.id).target, spec: "second" } }).skipped).toMatch(/无权/);
  expect(fireWake(app, { ...wake(source.id), target: { conversationId: "removed", spec: "second" } }).skipped).toMatch(/不存在/);
  updateUser(app, "editor", { disabled: true });
  expect(fireWake(app, { ...wake(source.id), target: { spec: "second" } }).skipped).toBeTruthy();
});

it("子任务没有父运行时，交回报告仍归子任务的成员", async () => {
  const { app, thread, origin } = team();
  const child = origin("editor");
  const wake = returnChildReport(app, child, thread.id, "sample", "核实", "核实完成");
  const result = await __testHandlers.get("wake")!({ app, run: wake, event() {}, output() {}, signal: new AbortController().signal });
  const id = String(result?.runId);
  expect(runUser(app, id)).toBe("editor");
  expect(getRun(app, id).input).toMatchObject({ userId: "editor", wake: true });
});

it("同一会话按用户限制和去重。管理档案的成员只列出、取消自己的唤醒", async () => {
  const { app, origin, wake } = team();
  const own = wake(origin("manager").id), other = wake(origin("editor").id);
  const code = createRun(app, { kind: "code", title: "项目 A", spaceId: "project", userId: "editor" });
  const waiting = scheduleRoundWake(app, other, code.id);
  const mine = scheduleRoundWake(app, own, code.id);
  expect(mine.id).not.toBe(waiting.id);
  expect(scheduleRoundWake(app, own, code.id)).toEqual({ id: mine.id, existing: true });
  for (let i = 0; i < 4; i++) scheduleWake(app, { ...other, at: wakeTime("1h") });
  expect(() => scheduleWake(app, { ...other, at: wakeTime("1h") })).toThrow(/上限/);
  const headers = { authorization: "Bearer " + createApiToken(app, "manager") };
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    const list = await server.inject({ url: "/api/wakes", headers });
    expect(list.json().map((w: { id: string }) => w.id)).toEqual([mine.id]);
    const cancel = (id: string) => server.inject({ method: "DELETE", url: "/api/wakes/" + id, headers });
    expect((await cancel(waiting.id)).statusCode).toBe(404);
    expect((await cancel(mine.id)).statusCode).toBe(200);
    expect(getRun(app, waiting.id).status).toBe("queued");
    expect(getRun(app, mine.id).status).toBe("cancelled");
  } finally { await server.close(); }
});

it("规则只借登录时唤醒归本人，为成员做时按设定那一刻的受益人排队和执行", async () => {
  const { app, thread } = team();
  const parent = createRun(app, { title: "项目 A", kind: "ask", spaceId: "project", userId: "owner", input: { conversationId: thread.id } });
  const token = issueToolToken({ runId: parent.id, userId: "owner", spaceId: "project", spaces: null, tools: null, actor: "agent" });
  const ctx = toolContextForToken(app, token)!;
  try {
    for (const forMember of [false, true]) {
      setActing(app, parent.id, "editor", forMember);
      const result = await callTool(ctx, "wake", { note: "等待反馈", after: "5m" });
      endActing(parent.id);
      expect(result.isError, result.text).not.toBe(true);
      const id = pendingWakes(app)[0].id;
      const expected = forMember ? "editor" : "owner";
      expect(runUser(app, id)).toBe(expected);
      const fired = await __testHandlers.get("wake")!({ app, run: getRun(app, id), event() {}, output() {}, signal: new AbortController().signal });
      expect(runUser(app, String(fired?.runId))).toBe(expected);
      cancelRun(app, id);
      for (const queued of listRuns(app, { kind: "ask" })) if (queued.id !== parent.id) cancelRun(app, queued.id);
    }
  } finally { endActing(parent.id); revokeToolToken(token); }
});
