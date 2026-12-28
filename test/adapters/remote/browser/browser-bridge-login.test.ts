import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { all, run } from "../../../../src/core/db.ts";
import { answerAsk, cancelAsk, getAsk } from "../../../../src/kernel/asks/asks.ts";
import { issueToolToken, revokeToolToken } from "../../../../src/kernel/tools/tokens.ts";
import { saveOperationRules } from "../../../../src/kernel/agent/commands/operation-policy.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { browserBridge } from "../../../../src/adapters/remote/bridge/browser-bridge.ts";
import { browserPending, judgeBrowser, judgeSchema } from "../../../../src/adapters/remote/bridge/browser-bridge-gate.ts";
import { startServer } from "../../../../src/app/http/server.ts";
import { createApiToken } from "../../../../src/core/users.ts";
import { testApp } from "../../../helpers.ts";

const origin = "https://shop.example.test";
const secret = "DO_NOT_EXPORT_LOGIN_VALUE";
const info = { browserId: "desk", name: "Chrome", version: "1", sites: ["*.example.test"],
  capabilities: ["tabs", "read", "act", "fetch", "replay", "login-state"].map(k => "bridge-v1:" + k) };
const proposal = { name: "测试账号 A", sites: [origin + "/*"],
  keep: { cookies: ["sid"], localStorage: [], sessionStorage: [] }, reason: "试" };

async function fixture() {
  const app = await testApp();
  await run(app.db, "insert into runs(id,kind,status,title,input,created_at) values('turn','ask','running','','{}',?)", new Date().toISOString());
  mkdirSync(join(app.runsDir, "turn"), { recursive: true });
  const ctx: ToolContext = { userId: "owner", app, runId: "turn", actor: "agent", role: "assistant", spaceId: "personal", tools: null, spaces: null,
    browser: { id: "desk", tabId: 42, url: origin + "/account", title: "账号页" } };
  const bridge = browserBridge(app, "owner");
  bridge.hello(info);
  const invoke = (name: string, args: unknown = {}) => callTool(ctx, name, args);
  /** 提议的提问由这张卡回答，测试里等它出现再答。 */
  const pending = () => vi.waitFor(async () => {
    const ask = (await all<{ id: string }>(app.db, "select id from asks where run_id='turn' and status='pending' and kind='approval'"))[0];
    if (!ask) throw new Error("还没有提问");
    return getAsk(app, ask.id);
  });
  return { app, bridge, invoke, pending, ctx };
}

it("判定路由接受登录态用 omem-extension 表达的地址，其他协议仍拒", () => {
  const body = { browserId: "desk", method: "POST", url: "omem-extension://shop.example.test/login-state/apply", presence: true };
  expect(judgeSchema.parse(body)).toEqual(body);
  expect(judgeSchema.safeParse({ ...body, url: "ftp://shop.example.test/login-state/apply" }).success).toBe(false);
});

it("看登录态：档案和键名交给助手，Cookie 和存储的值不出浏览器", async () => {
  const { app, bridge, invoke } = await fixture();
  const call = invoke("browser_login_state");
  const task = (await bridge.poll("desk", true)).tasks[0]!;
  expect(task.kind).toBe("login-state");
  expect(task).toMatchObject({ tabId: 42, args: { action: "inspect", origin }, title: "看这个页面的登录态" });
  await bridge.result(task.taskId, { ok: true, result: {
    profiles: [{ id: "p1", name: "测试账号 A", sites: [origin + "/*"], active: true, updatedAt: 1,
      keep: { cookies: ["sid"], localStorage: ["token"], sessionStorage: [] } }],
    cookies: [{ name: "sid", domain: "shop.example.test", path: "/", httpOnly: true, secure: true, session: false, partitioned: false, valueLength: secret.length, value: secret }],
    localStorage: [{ key: "token", valueLength: secret.length, value: secret }],
    sessionStorage: [], identity: { label: "账号 A" },
  } });
  const reply = await call;
  expect(reply.text).toContain("测试账号 A");
  expect(reply.text).toContain("账号 A");
  expect(reply.text).not.toContain(secret);
  const audit = JSON.stringify(await all(app.db, "select * from audit_events where action='browser.task'"));
  expect(audit).toContain("login-state");
  expect(audit).not.toContain(secret);
});

it("旧扩展没有登录态通道时直接说明，不派任务", async () => {
  const { bridge, invoke } = await fixture();
  bridge.hello({ ...info, capabilities: ["bridge-v1:read"] });
  expect((await invoke("browser_login_state")).text).toContain("不支持登录态");
  expect((await invoke("browser_login_switch", { action: "disable" })).text).toContain("不支持登录态");
  expect((await invoke("browser_login_propose", { name: "测试账号 A", sites: [origin + "/*"],
    keep: { cookies: [], localStorage: [], sessionStorage: [] }, reason: "试" })).text).toContain("不支持登录态");
});

it("提议总要本人确认：批准才保存，摘要里只有键名", async () => {
  const { app, bridge, invoke, pending } = await fixture();
  const settings = { name: "测试账号 A", sites: [origin + "/*"], keep: { cookies: ["sid"], localStorage: ["token"], sessionStorage: [] },
    identity: { url: origin + "/whoami", path: "$.account" }, reason: "用这个字段认账号" };
  const call = invoke("browser_login_propose", settings);
  const ask = await pending();
  expect(ask.question).toContain("Cookie 键：sid");
  expect((await browserPending(app, "owner", "desk")).pending).toMatchObject([{ askId: ask.id, method: "POST", host: "shop.example.test", path: "/login-state/propose" }]);
  expect(JSON.stringify(ask)).not.toContain(secret);
  await expect(answerAsk(app, ask.id, { by: "member", approved: true })).rejects.toThrow("只有本人");
  await answerAsk(app, ask.id, { by: "owner", approved: true, choice: 0 });
  const task = (await bridge.poll("desk", true)).tasks[0]!;
  expect(task).toMatchObject({ kind: "login-state", tabId: 42, title: "保存登录态设定「测试账号 A」",
    args: { action: "configure", origin } });
  await bridge.result(task.taskId, { ok: true, result: { ok: true, profile: { id: "p1", name: "测试账号 A" } } });
  expect((await call).text).toContain("已保存登录态设定");
  const audit = await all<{ detail: string }>(app.db, "select * from audit_events where action='browser.login.propose'");
  expect(audit[0]?.detail).toContain('"approved":true');
});

it("提议被拒绝时不保存，也不派任务", async () => {
  const { app, bridge, invoke, pending } = await fixture();
  const call = invoke("browser_login_propose", { name: "测试账号 B", sites: [origin + "/*"],
    keep: { cookies: [], localStorage: [], sessionStorage: [] }, reason: "试" });
  const ask = await pending();
  await answerAsk(app, ask.id, { by: "owner", approved: false });
  expect((await call).text).toContain("本人没同意");
  expect(await all(app.db, "select * from audit_events where action='browser.task'")).toEqual([]);
});

it("发卡时本人已答复，只执行仍在有效期和本轮授权内的同意", async () => {
  const { app, bridge, invoke, ctx } = await fixture();
  const token = issueToolToken(ctx);
  ctx.token = token;
  const propose = () => invoke("browser_login_propose", proposal);
  const send = vi.spyOn(bridge, "send");
  const emit = app.emit.bind(app);
  const approve = (id: string) => answerAsk(app, id, { by: "owner", approved: true, choice: 0 });
  let settle: (id: string) => Promise<unknown> = approve;
  const delivery = vi.spyOn(app, "emit").mockImplementation(async event => {
    await emit(event);
    if (event.type === "ask" && event.status === "pending") await settle(event.id);
  });
  try {
    const call = propose();
    const { tasks } = await bridge.poll("desk", true, AbortSignal.timeout(3000));
    expect(tasks).toMatchObject([{ kind: "login-state", tabId: 42, args: { action: "configure", origin } }]);
    await bridge.result(tasks[0]!.taskId, { ok: true, result: { profile: { id: "p1", name: "测试账号 A" } } });
    expect((await call).text).toContain("已保存登录态设定");

    settle = id => answerAsk(app, id, { by: "owner", approved: false });
    expect((await propose()).text).toContain("本人没同意");
    settle = id => cancelAsk(app, id);
    expect((await propose()).text).toContain("没有保存");

    vi.useFakeTimers({ toFake: ["Date"] });
    settle = async id => {
      await approve(id);
      vi.setSystemTime(Date.now() + app.config.browserBridge.timeoutSeconds * 1000);
    };
    expect((await propose()).text).toContain("没有保存");
    vi.useRealTimers();

    settle = async id => { await approve(id); await revokeToolToken(token); };
    expect((await propose()).text).toContain("没有保存");
    expect(send).toHaveBeenCalledTimes(1);
    const audit = await all<{ detail: string }>(app.db, "select detail from audit_events where action='browser.login.propose'");
    expect(audit.map(row => JSON.parse(row.detail).approved).sort()).toEqual([false, true, true, true]);
  } finally {
    vi.useRealTimers();
    delivery.mockRestore();
    send.mockRestore();
    await revokeToolToken(token);
  }
});

it("等待中撤卡、撤销令牌或结束运行会及时收卡，不派发配置", async () => {
  const { app, ctx, invoke, pending } = await fixture();
  const listeners = app.events.listenerCount("event");
  for (const action of ["撤卡", "收回令牌", "结束运行"]) {
    const token = issueToolToken(ctx);
    ctx.token = token;
    try {
      const call = invoke("browser_login_propose", proposal);
      const ask = await pending();
      if (action === "撤卡") {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.now() + app.config.browserBridge.timeoutSeconds * 1000);
        await expect(answerAsk(app, ask.id, { by: "owner", approved: true })).rejects.toThrow("已过期");
        vi.useRealTimers();
        await cancelAsk(app, ask.id);
      } else if (action === "收回令牌") await revokeToolToken(token);
      else {
        await run(app.db, "update runs set status='cancelled' where id='turn'");
        await app.emit({ type: "run", runId: "turn", status: "cancelled" });
      }
      expect((await call).text).toContain("没有保存");
      expect((await getAsk(app, ask.id)).status).toBe("cancelled");
      expect(app.events.listenerCount("event")).toBe(listeners);
    } finally {
      vi.useRealTimers();
      await revokeToolToken(token);
    }
  }
  expect(await all(app.db, "select action from audit_events where action in ('browser.task', 'browser.login.propose')")).toEqual([]);
});

it("存和切按在场和规则判定：在场放行，规则可以拒绝，每次判定都记审计", async () => {
  const { app, bridge, invoke } = await fixture();
  const call = invoke("browser_login_switch", { action: "apply", profile: "p1" });
  const task = (await bridge.poll("desk", true)).tasks[0]!;
  expect(task).toMatchObject({ kind: "login-state", tabId: 42, title: "切到登录态档案", args: { action: "apply", origin, profileId: "p1" } });
  expect(await judgeBrowser(app, "owner", { browserId: "desk", taskId: task.taskId, runId: task.runId, method: "POST",
    url: "omem-extension://shop.example.test/login-state/apply", presence: true })).toMatchObject({ decision: "allow", reason: "presence" });
  await bridge.result(task.taskId, { ok: true, result: { ok: true, profile: { id: "p1", name: "测试账号 A" },
    changed: { cookies: 2, storageKeys: 1 }, needsReload: true, otherMatchedTabs: 1 } });
  const reply = await call;
  expect(reply.text).toContain("测试账号 A");
  expect(reply.text).not.toContain(secret);
  expect(JSON.stringify(await all(app.db, "select * from audit_events where action='browser.judge'"))).toContain("login-state/apply");

  await saveOperationRules(app, [{ id: "login", revision: 1, enabled: true, action: "deny",
    match: { kind: "http", source: "browser", host: "shop.example.test", methods: ["POST"], pathRegex: "^/login-state/(capture|apply|disable)$" } }]);
  const denied = invoke("browser_login_switch", { action: "capture", name: "测试账号 B" });
  const capture = (await bridge.poll("desk", true)).tasks[0]!;
  const decision = await judgeBrowser(app, "owner", { browserId: "desk", taskId: capture.taskId, runId: capture.runId, method: "POST",
    url: "omem-extension://shop.example.test/login-state/capture", presence: true });
  expect(decision).toMatchObject({ decision: "deny" });
  await bridge.result(capture.taskId, { ok: false, error: decision.message });
  expect((await denied).text).toContain("操作规则");
  await saveOperationRules(app, []);
});

it("不在场时为存和切创建审批卡，批准后按原摘要重判并带回结果", async () => {
  const { app, bridge, invoke } = await fixture();
  const call = invoke("browser_login_switch", { action: "apply", profile: "p1" });
  const task = (await bridge.poll("desk", false)).tasks[0]!;
  bridge.acknowledge("desk", task.taskId);
  const url = "omem-extension://shop.example.test/login-state/apply";
  const decision = await judgeBrowser(app, "owner", { browserId: "desk", taskId: task.taskId, runId: task.runId, method: "POST", url, presence: false });
  expect(decision).toMatchObject({ decision: "pending", reason: "default" });
  const held = await call;
  expect(held.text).toContain("在等本人批准");
  const askId = decision.askId!;
  expect((await browserPending(app, "owner", "desk")).pending).toMatchObject([{ askId, method: "POST", path: "/login-state/apply" }]);
  await answerAsk(app, askId, { by: "owner", approved: true, choice: 0 });
  expect(await judgeBrowser(app, "owner", { browserId: "desk", taskId: task.taskId, runId: task.runId, method: "POST", url, presence: false, askId }))
    .toMatchObject({ decision: "allow", reason: "approval" });
  await bridge.result(task.taskId, { ok: true, result: { ok: true, profile: { id: "p1", name: "测试账号 A" },
    changed: { cookies: 1, storageKeys: 0 }, needsReload: true, otherMatchedTabs: 0 } });
  // 第一轮带回的是“在等批准”，最终结果用 browser_wait 领取。
  expect((await invoke("browser_wait", { taskId: task.taskId })).text).toContain("测试账号 A");
});

it("登录态判定的地址不合法时返回 400", async () => {
  const app = await testApp();
  const server = await startServer(app, { port: 0, quiet: true });
  try {
    for (const url of ["not a URL", "omem-extension://[invalid/login-state/apply"]) {
      const response = await server.inject({ method: "POST", url: "/api/browser/bridge/judge",
        headers: { authorization: "Bearer " + await createApiToken(app, "owner") },
        payload: { browserId: "desk", method: "POST", url, presence: true } });
      expect(response.statusCode).toBe(400);
    }
  } finally { await server.close(); }
});
