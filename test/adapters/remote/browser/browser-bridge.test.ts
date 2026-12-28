import { afterEach, expect, it, vi } from "vitest";
import { browserBridge } from "../../../../src/adapters/remote/bridge/browser-bridge.ts";
import type { ToolContext } from "../../../../src/kernel/tools/context.ts";
import { one, run } from "../../../../src/core/db.ts";
import { createApiToken, createUser } from "../../../../src/core/users.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { rested, testApp, until } from "../../../helpers.ts";

const info = { browserId: "home", name: "Chrome", version: "1", sites: ["example.test"], capabilities: ["bridge-v1:read"] };
async function fixture() {
  const app = await testApp();
  await run(app.db, "insert into runs(id,kind,status,title,input,created_at) values('r1','ask','running','','{}',?)", new Date().toISOString());
  const ctx: ToolContext = { userId: "owner", app, actor: "agent", runId: "r1", tools: null, spaces: null, spaceId: "personal" };
  const bridge = browserBridge(app, "owner");
  bridge.hello(info);
  const waitQueued = async (n: number) => {
    expect(await until(async () =>
      (await one<{ n: number }>(app.db, "select count(*) n from audit_events where action='browser.task'"))!.n === n)).toBe(true);
    // 审计写入返回后，send 才挂上任务和取消回调。
    await rested();
  };
  return { app, bridge, waitQueued, read: (tab: number) => bridge.send(ctx, "home", "read", {}, tab) };
}
afterEach(() => vi.useRealTimers());
it("长轮询报告在场，25 秒返回，90 秒离线", async () => {
  const { bridge } = await fixture();
  vi.useFakeTimers();
  const poll = bridge.poll("home", true);
  expect(bridge.list()[0]?.presence).toBe(true);
  await vi.advanceTimersByTimeAsync(25_000);
  expect(await poll).toEqual({ tasks: [] });
  await vi.advanceTimersByTimeAsync(5001);
  expect(bridge.list()[0]?.presence).toBe(false);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(bridge.list()).toEqual([]);
  await expect(bridge.poll("home", true)).rejects.toThrow("没连上");
});
it("各标签页独立领取，同页收到结果后才发下一项", async () => {
  const { bridge, read, waitQueued } = await fixture();
  const first = read(2), next = read(2), other = read(3);
  await waitQueued(3);
  const { tasks } = await bridge.poll("home", false);
  expect(tasks).toHaveLength(2);
  await bridge.result(tasks[0]!.taskId, { ok: true, result: { text: "页".repeat(100_000), data: "a".repeat(200_000), screenshot: "A".repeat(4 * 1024 * 1024 + 4) } });
  expect(await first).toMatchObject({ ok: true, truncated: ["data", "text", "screenshot"] });
  await bridge.result(tasks[1]!.taskId, { ok: true });
  expect(await other).toEqual({ ok: true });
  const second = (await bridge.poll("home", false)).tasks[0]!;
  await bridge.result(second.taskId, { ok: false, error: "标签页已关闭" });
  expect(await next).toEqual({ ok: false, error: "标签页已关闭" });
});
it.each(["cancelled", "done", "timeout"])("%s 撤销待领任务，通知已领取的任务停止", async status => {
  const { bridge, read, app, waitQueued } = await fixture();
  vi.useFakeTimers();
  const first = read(2), queued = read(2);
  await waitQueued(2);
  const task = (await bridge.poll("home", false)).tasks[0]!;
  if (status === "timeout") {
    await vi.advanceTimersByTimeAsync(120_000);
    bridge.hello(info);
  } else await app.emit({ type: "run", runId: "r1", status });
  expect((await first).ok).toBe(false);
  expect((await queued).ok).toBe(false);
  expect((await bridge.poll("home", false)).tasks).toEqual([{ kind: "cancel", taskId: task.taskId, runId: "r1" }]);
  await expect(() => bridge.result(task.taskId, { ok: true })).rejects.toThrow("已失效");
});
it("通道只接受有浏览器权限的用户自己的 bearer 令牌", async () => {
  const app = await testApp();
  const server = await startServer(app, { port: 0, quiet: true });
  const hello = (token?: string) => server.inject({ method: "POST", url: "/api/browser/bridge/hello", payload: info,
    headers: token ? { authorization: "Bearer " + token } : {} });
  try {
    expect((await hello()).statusCode).toBe(401);
    const member = await createUser(app, { name: "成员" });
    expect((await hello(await createApiToken(app, member.id))).statusCode).toBe(403);
    expect((await hello(await createApiToken(app, "owner"))).statusCode).toBe(200);
    const grant = async (cap: string) => run(app.db, "insert into member_capability_overrides(user_id,capability,scope_kind,scope_id,effect,created_at,created_by) values(?,?,'global','','allow',?,'owner')", member.id, cap, new Date().toISOString());
    await grant("browser.view");
    const key = await createApiToken(app, member.id);
    expect((await hello(key)).statusCode).toBe(200);
    const mine = browserBridge(app, member.id), host = browserBridge(app, "owner");
    mine.hello({ ...info, name: "个人浏览器" });
    expect(mine.list().map(b => b.name)).toEqual(["个人浏览器"]);
    expect(host.list().map(b => b.name)).toEqual(["Chrome"]);
    const { callTool } = await import("../../../../src/agents/tools.ts");
    const { answerAsk, getAsk } = await import("../../../../src/kernel/asks/asks.ts");
    await run(app.db, "insert into runs(id,kind,status,title,input,created_at,user_id) values('r2','ask','running','','{}',?,?)", new Date().toISOString(), member.id);
    const ctx: ToolContext = { userId: member.id, app, actor: "agent", role: "assistant", runId: "r2", tools: null, spaces: null, spaceId: "personal-" + member.id };
    const read = () => callTool(ctx, "browser_read", { browserId: "home", url: "https://example.test/", tabId: 3 });
    expect((await read()).deniedCapability).toBe("browser.read");
    await grant("browser.read");
    const result = read();
    const [task] = (await mine.poll("home", false)).tasks;
    expect(task?.kind).toBe("read");
    await expect(host.result(task!.taskId, { ok: true })).rejects.toThrow("已失效");
    await mine.result(task!.taskId, { ok: true, result: { text: "本次页面" } });
    expect((await result).text).toContain("本次页面");
    await grant("browser.fetch");
    expect((await callTool(ctx, "browser_fetch", { url: "https://example.test/", method: "POST", path: "/save" })).isError).toBe(true);
    const judge = (token: string, askId?: string) => server.inject({ method: "POST", url: "/api/browser/bridge/judge", headers: { authorization: "Bearer " + token },
      payload: { browserId: "home", method: "POST", url: "https://example.test/save", presence: false, askId } });
    const first = (await judge(key)).json();
    expect(first.decision).toBe("pending");
    expect((await getAsk(app, first.askId)).userId).toBe(member.id);
    await expect(answerAsk(app, first.askId, { by: "owner", approved: true })).rejects.toThrow();
    await answerAsk(app, first.askId, { by: member.id, approved: true });
    expect((await judge(await createApiToken(app, "owner"), first.askId)).json().decision).toBe("deny");
    expect((await judge(key, first.askId)).json().decision).toBe("allow");
    await run(app.db, "update member_capability_overrides set revoked=1 where user_id=?", member.id);
    expect((await hello(key)).statusCode).toBe(403);
  } finally { await server.close(); }
});
it("替换和断开的轮询不领取新任务，取消运行后旧令牌不能再排队", async () => {
  const { app, bridge, read } = await fixture();
  const { stopRun, trackAbort } = await import("../../../../src/kernel/agent/run/runs.ts");
  const old = bridge.poll("home", true);
  const abandoned = new AbortController();
  const closed = bridge.poll("home", false, abandoned.signal);
  abandoned.abort();
  expect((await old).tasks).toEqual([]);
  expect((await closed).tasks).toEqual([]);
  const poll = bridge.poll("home", false);
  const result = read(1);
  const task = (await poll).tasks[0]!;
  const untrack = trackAbort("r1", new AbortController());
  try {
    await stopRun(app, "r1");
    expect(await result).toMatchObject({ ok: false });
    expect(await read(1)).toMatchObject({ ok: false });
    expect((await bridge.poll("home", false)).tasks).toMatchObject([{ kind: "cancel", taskId: task.taskId }]);
  } finally { untrack(); }
});

it("短等到期仍可续等，同一任务再次挂起后沿用原期限", async () => {
  const { bridge, read } = await fixture();
  vi.useFakeTimers();
  const sent = read(2);
  const { taskId } = (await bridge.poll("home", false)).tasks[0]!;
  const job = bridge.claimed("home", taskId)!;
  bridge.hold(job, "first", () => {});
  expect(await sent).toMatchObject({ taskId, askId: "first" });
  const firstWait = bridge.wait("r1", taskId);
  bridge.hold(job, "second", () => {});
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await firstWait).toBeUndefined();
  await vi.advanceTimersByTimeAsync(105_000);
  expect(await bridge.wait("r1", taskId)).toMatchObject({ ok: false, error: expect.stringContaining("超时") });
});

it("响应发出后被对端中止，同一浏览器重新 poll 收到原任务，确认后不再重发", async () => {
  const { bridge, read } = await fixture();
  const abort = new AbortController();
  const poll = bridge.poll("home", false, abort.signal);
  const output = read(1);
  const first = (await poll).tasks[0]!;
  abort.abort();
  const resent = (await bridge.poll("home", true)).tasks;
  expect(resent).toEqual([first]);
  expect(() => bridge.acknowledge("other", first.taskId)).toThrow("已失效");
  bridge.acknowledge("home", first.taskId);
  const stop = new AbortController();
  const empty = bridge.poll("home", false, stop.signal); stop.abort();
  expect((await empty).tasks).toEqual([]);
  await bridge.result(first.taskId, { ok: true }); expect(await output).toEqual({ ok: true });
});
it("独立上报在场不唤醒或丢弃挂着的 poll", async () => {
  const { bridge, read } = await fixture();
  const poll = bridge.poll("home", false);
  bridge.presence("home", true); expect(bridge.isPresent("home")).toBe(true);
  const output = read(1); const task = (await poll).tasks[0]!;
  await bridge.result(task.taskId, { ok: true }); await output;
});

it("任务来源只按运行和会话主键查询，带标题、渠道和发起人", async () => {
  const { app, bridge, read } = await fixture();
  await run(app.db, "insert into conversations(id,space_id,title,channel,created_at,updated_at) values('source','personal','项目 A','web',?,?)", new Date().toISOString(), new Date().toISOString());
  await run(app.db, "update runs set title='核对项目 A',input=? where id='r1'", JSON.stringify({ conversationId: "source" }));
  const output = read(1); const task = (await bridge.poll("home", true)).tasks[0]!;
  expect(task).toMatchObject({ runTitle: "核对项目 A", initiator: { channel: "web", conversationId: "source", conversationTitle: "项目 A" } });
  await bridge.result(task.taskId, { ok: true }); await output;
});
