import { expect, it, vi } from "vitest";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { answerAsk } from "../../../../src/kernel/asks/asks.ts";
import { saveOperationRules } from "../../../../src/kernel/agent/commands/operation-policy.ts";
import { all, run } from "../../../../src/core/db.ts";
import { browserBridge } from "../../../../src/adapters/remote/bridge/browser-bridge.ts";
import { bridgeWatch, browserPending, judgeBrowser } from "../../../../src/adapters/remote/bridge/browser-bridge-gate.ts";
import { testApp } from "../../../helpers.ts";

async function fixture() {
  const app = await testApp(), bridge = browserBridge(app, "owner");
  bridge.hello({ browserId: "desk", name: "浏览器", version: "1", sites: ["*.example.test"], capabilities: ["bridge-v1:read"] });
  const req = { browserId: "desk", method: "POST" as const, url: "https://shop.example.test/pay?private=query-secret",
    body: '{"amount":5,"note":"body-secret"}', presence: false };
  const judge = (changes: Partial<Parameters<typeof judgeBrowser>[2]> = {}) => judgeBrowser(app, "owner", { ...req, ...changes });
  return { app, bridge, judge, poll: () => bridge.poll("desk", true) };
}
it("读放行；规则按来源和顺序；不在场默认问，在场放行或照规则询问", async () => {
  const { app, judge, poll } = await fixture();
  expect(bridgeWatch(app, "owner")).toMatchObject({ watch: [], siteWriteMethods: ["POST", "PUT", "PATCH", "DELETE"] });
  expect(await judge({ method: "HEAD" })).toMatchObject({ decision: "allow" });
  expect(await judge({ presence: true })).toMatchObject({ decision: "pending", reason: "default" });
  void poll();
  expect(await judge({ presence: true })).toMatchObject({ decision: "allow", reason: "presence" });
  const base = { id: "rule", revision: 1, enabled: true, match: { kind: "http" as const, host: "shop.example.test" } };
  await saveOperationRules(app, [{ ...base, action: "deny", match: { ...base.match, source: "executor" } }]);
  expect(await judge({ presence: true })).toMatchObject({ decision: "allow", reason: "presence" });
  await saveOperationRules(app, [{ ...base, action: "deny" }]);
  expect(bridgeWatch(app, "owner").watch).toHaveLength(1);
  expect(await judge({ method: "GET" })).toMatchObject({ decision: "allow" });
  expect(await judge({ presence: true })).toMatchObject({ decision: "deny" });
  await saveOperationRules(app, [{ ...base, action: "allow" }]);
  expect(await judge()).toMatchObject({ decision: "allow", reason: "rule" });
  await saveOperationRules(app, [{ ...base, action: "approve" }]);
  expect(await judge()).toMatchObject({ decision: "pending", reason: "rule" });
  expect(await judge({ presence: true })).toMatchObject({ decision: "allow", reason: "presence" });
  await saveOperationRules(app, [{ ...base, action: "approve", whenPresent: "ask" }]);
  expect(await judge({ presence: true })).toMatchObject({ decision: "pending", reason: "rule" });
  await saveOperationRules(app, []);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
  try { expect(await judge({ presence: true })).toMatchObject({ decision: "pending", reason: "default" }); }
  finally { clock.mockRestore(); }
});
it("正文截断只影响确实要读正文的那条规则", async () => {
  const { app, judge } = await fixture();
  const match = { kind: "http" as const, host: "shop.example.test" };
  await saveOperationRules(app, [
    { id: "preview", enabled: true, revision: 1, match: { ...match, pathRegex: "^/preview$" }, action: "allow" },
    { id: "body", enabled: true, revision: 1, match: { ...match, body: { jsonPath: "$.note", regex: ".+" } }, action: "deny" },
  ]);
  expect(await judge({ url: "https://shop.example.test/preview", bodyTruncated: true })).toMatchObject({ decision: "allow" });
  expect(await judge({ bodyTruncated: true })).toMatchObject({ decision: "deny", message: expect.stringContaining("正文已截断") });
});

it("名单内的飞书站点按通用规则判定，在场也要问时创建审批并保留脱敏审计", async () => {
  const { app, bridge, judge, poll } = await fixture();
  const host = "tenant.larkoffice.com";
  bridge.hello({ ...bridge.list()[0]!, sites: [host] });
  void poll();
  const req = { url: `https://${host}/write?private=query-secret`, presence: true };
  expect(await judge(req)).toMatchObject({ decision: "allow", reason: "presence" });
  await saveOperationRules(app, [{ id: "confirm", revision: 1, enabled: true, match: { kind: "http", source: "browser", host },
    action: "approve", whenPresent: "ask" }]);
  expect(await judge({ ...req, method: "GET" })).toMatchObject({ decision: "allow" });
  const decision = await judge(req);
  expect(decision).toMatchObject({ decision: "pending", reason: "rule", askId: expect.any(String) });
  expect((await browserPending(app, "owner", "desk")).pending).toMatchObject([{ askId: decision.askId, method: "POST", host, path: "/write" }]);
  await answerAsk(app, decision.askId!, { by: "owner", approved: true, choice: 0 });
  expect(await judge({ ...req, askId: decision.askId })).toMatchObject({ decision: "allow", reason: "approval" });
  const audit = JSON.stringify(await all(app.db, "select * from audit_events where action='browser.judge'"));
  expect(audit).toContain("desk");
  expect(audit).not.toMatch(/query-secret|body-secret/);
});
it("批准一次只放行原来的请求一次；拒绝后不重新发卡", async () => {
  const { app, judge } = await fixture();
  const { askId } = await judge();
  expect((await browserPending(app, "owner", "desk")).pending).toMatchObject([{ askId, method: "POST", host: "shop.example.test", path: "/pay", runId: null }]);
  expect((await browserPending(app, "owner", "other")).pending).toEqual([]);
  await answerAsk(app, askId!, { by: "owner", approved: true, choice: 0 });
  expect((await browserPending(app, "owner", "desk")).pending).toEqual([]);
  expect(await judge({ askId, body: "{}" })).toMatchObject({ decision: "deny" });
  expect(await judge({ askId })).toMatchObject({ decision: "allow", reason: "approval" });
  expect(await judge({ askId })).toMatchObject({ decision: "deny" });
  const next = await judge();
  expect(next.decision).toBe("pending");
  await answerAsk(app, next.askId!, { by: "owner", approved: false });
  expect(await judge({ askId: next.askId })).toMatchObject({ decision: "deny" });
});
it("记住的规则只开给本人的浏览器、这个方法和路径", async () => {
  const { app, judge } = await fixture();
  const { askId } = await judge();
  await answerAsk(app, askId!, { by: "owner", approved: true, choice: 1 });
  expect(app.config.security.operationRules[0]).toMatchObject({ action: "allow", scope: { members: ["owner"] },
    match: { kind: "http", source: "browser", methods: ["POST"], host: "shop.example.test", pathRegex: "^/pay$" } });
  expect(await judge({ askId })).toMatchObject({ decision: "allow" });
  expect(await judge()).toMatchObject({ decision: "allow", reason: "rule" });
  expect(await judge({ method: "DELETE" })).toMatchObject({ decision: "pending" });
});
it("工具立即拿到 askId；结束运行撤销任务及审批", async () => {
  const { app, bridge, judge } = await fixture();
  await run(app.db, "insert into runs(id,kind,status,title,input,created_at) values('r1','ask','running','','{}',?)", new Date().toISOString());
  bridge.hello({ ...bridge.list()[0]!, capabilities: ["bridge-v1:act"] });
  const tool = bridge.send({ userId: "owner", app, actor: "agent", tools: null, spaces: null, spaceId: "personal", runId: "r1" }, "desk", "act", { steps: [] }, 3);
  const { taskId } = (await bridge.poll("desk", false)).tasks[0]!;
  const progress = { stoppedAt: "save", steps: [{ id: "edit", ok: true }] };
  const pending = await judge({ taskId, runId: "r1", progress });
  expect(await tool).toMatchObject({ askId: pending.askId, ok: false, result: { ...progress, reason: "pending" } });
  expect(await judge({ taskId, runId: "other" })).toMatchObject({ decision: "deny" });
  const waiting = bridge.wait("r1", taskId);
  await app.emit({ type: "run", runId: "r1", status: "cancelled" });
  expect(await waiting).toMatchObject({ ok: false, error: expect.stringContaining("运行已结束") });
  expect(await bridge.wait("r1", taskId)).toMatchObject({ error: expect.stringContaining("本轮没有") });
  expect((await browserPending(app, "owner", "desk")).pending).toHaveLength(0);
  expect(await judge({ taskId, askId: pending.askId })).toMatchObject({ decision: "deny" });
});
it.each(["fetch", "act", "failed"])("扩展通过 HTTP 完成审批后，助手可领取 %s 的最终结果", async scenario => {
  const { startServer } = await import("../../../../src/app/http/server.ts");
  const { createApiToken } = await import("../../../../src/core/users.ts");
  const { app, bridge } = await fixture();
  await run(app.db, "insert into runs(id,kind,status,title,input,created_at) values('turn','ask','running','','{}',?)", new Date().toISOString());
  const server = await startServer(app, { port: 0, quiet: true });
  const headers = { authorization: "Bearer " + await createApiToken(app, "owner") };
  const get = (path: string) => server.inject({ url: "/api/browser/bridge/" + path, headers });
  const post = (path: string, payload: object) => server.inject({ url: "/api/" + path, method: "POST", headers, payload });
  try {
    expect((await get("watch")).json()).toEqual({ revision: expect.any(String), watch: [], siteWriteMethods: ["POST", "PUT", "PATCH", "DELETE"] });
    const ctx: ToolContext = { userId: "owner", app, actor: "agent", role: "assistant", tools: null, spaces: null, spaceId: "personal", runId: "turn" };
    bridge.hello({ ...bridge.list()[0]!, capabilities: ["bridge-v1:fetch", "bridge-v1:act"] });
    const target = { url: "https://shop.example.test/orders", tabId: 42 };
    const steps = [{ id: "save", description: "保存", action: "click", locator: { css: "#save" } }, { id: "summary", description: "读取摘要", action: "extract" }];
    const tool = scenario === "act" ? callTool(ctx, "browser_act", { ...target, steps })
      : callTool(ctx, "browser_fetch", { ...target, path: "/orders", method: "PUT" });
    const [task] = (await get("poll?browser=desk&presence=0")).json().tasks;
    const request = { browserId: "desk", runId: "turn", taskId: task.taskId, url: "https://shop.example.test/orders", method: "PUT", presence: false };
    const hold = (await post("browser/bridge/judge", request)).json();
    expect(hold).toMatchObject({ decision: "pending", askId: expect.any(String) });
    const first = JSON.parse((await tool).text.split("\n").at(-1)!);
    expect(first).toMatchObject({ askId: hold.askId, taskId: task.taskId, result: { reason: "pending" } });
    const args = { taskId: first.taskId };
    expect((await callTool({ ...ctx, runId: "other" }, "browser_wait", args)).text).toContain("本轮没有");
    const waiting = scenario === "fetch" ? callTool(ctx, "browser_wait", args) : undefined;
    expect((await get("pending?browser=desk")).json().pending).toMatchObject([{ runId: "turn", askId: hold.askId }]);
    expect((await post("asks/" + hold.askId + "/answer", { approved: true, choice: 0 })).statusCode).toBe(200);
    expect((await post("browser/bridge/judge", { ...request, askId: hold.askId })).json()).toMatchObject({ decision: "allow", reason: "approval" });
    const final = scenario === "failed" ? { ok: false, error: "执行时标签页已关闭" } : scenario === "act"
      ? { ok: true, result: { steps: [{ id: "save", ok: true }, { id: "summary", ok: true, data: { count: 3 } }] } }
      : { ok: true, result: { status: 201, text: "订单已保存" } };
    expect((await post("browser/bridge/result", { taskId: task.taskId, ...final })).statusCode).toBe(200);
    const received = await (waiting ?? callTool(ctx, "browser_wait", args));
    expect(received.text).toContain("外来材料");
    expect(JSON.parse(received.text.split("\n").at(-1)!)).toMatchObject(final);
  } finally { await server.close(); }
});

it.each([true, false].flatMap(presence => ["$.items.0.credential", "$.items[0].credential", "$.items.0", "$.items[0]"].map(jsonPath => ({ presence, jsonPath }))))(
  "数组遮盖字段及元素父路径 $jsonPath 在 presence=$presence 时只供原请求批准一次", async ({ presence, jsonPath }) => {
    const { app, bridge, judge } = await fixture();
    bridge.presence("desk", presence);
    const match = { kind: "http" as const, host: "shop.example.test", body: { jsonPath, regex: "synthetic-value" } };
    await saveOperationRules(app, [{ id: "array-rule", enabled: true, revision: 1, match, action: "deny" }]);
    const input = { requestId: "array-one", body: '{"items":[{"credential":{"value":"synthetic-value"},"amount":5}]}', presence };
    const decision = await judge(input);
    expect(decision).toMatchObject({ decision: "pending", reason: "rule" });
    expect((await browserPending(app, "owner", "desk")).pending).toMatchObject([{ askId: decision.askId, remember: false, reason: expect.stringContaining("已遮盖") }]);
    await answerAsk(app, decision.askId!, { by: "owner", approved: true, choice: 0 });
    expect(await judge({ ...input, requestId: "array-two", askId: decision.askId })).toMatchObject({ decision: "deny" });
    expect(await judge({ ...input, askId: decision.askId })).toMatchObject({ decision: "allow", reason: "approval" });
    expect(await judge({ ...input, askId: decision.askId })).toMatchObject({ decision: "deny" });
    for (const path of ["$.items.0.amount", "$.items[0].amount"]) {
      await saveOperationRules(app, [{ id: "amount-rule", enabled: true, revision: 1, match: { ...match, body: { jsonPath: path, regex: "^5$" } }, action: "deny" }]);
      expect(await judge({ ...input, requestId: path })).toMatchObject({ decision: "deny", reason: "rule" });
    }
  });

it.each([true, false].flatMap(presence => ["amount.secret", "amount[0].secret", 'amount."secret"', "amount\\secret", "amount secret"].map(key => ({ presence, key }))))(
  "保存字面键 $key 的规则后，presence=$presence 时遮盖字段仍只供原请求批准一次", async ({ presence, key }) => {
    const { app, bridge, judge } = await fixture();
    bridge.presence("desk", presence);
    const jsonPath = `$.items[0][${JSON.stringify(key)}]`;
    await saveOperationRules(app, [{ id: "literal-rule", enabled: true, revision: 1, action: "deny",
      match: { kind: "http", host: "shop.example.test", body: { jsonPath, regex: "^synthetic-value$" } } }]);
    const input = { requestId: "literal-one", presence, body: JSON.stringify({ items: [{ amount: 5, [key]: "[REDACTED]" }] }), redactedBodyPaths: [jsonPath] };
    const decision = await judge(input);
    expect(decision).toMatchObject({ decision: "pending", reason: "rule" });
    expect((await browserPending(app, "owner", "desk")).pending).toMatchObject([{ askId: decision.askId, remember: false, reason: expect.stringContaining("已遮盖") }]);
    await answerAsk(app, decision.askId!, { by: "owner", approved: true, choice: 0 });
    expect(await judge({ ...input, requestId: "literal-two", askId: decision.askId })).toMatchObject({ decision: "deny" });
    expect(await judge({ ...input, askId: decision.askId })).toMatchObject({ decision: "allow", reason: "approval" });
    expect(await judge({ ...input, askId: decision.askId })).toMatchObject({ decision: "deny" });
  });

it("旧点号规则只匹配嵌套字段，字面点号键要另存引号下标规则", async () => {
  const { app, bridge, judge } = await fixture();
  bridge.presence("desk", true);
  const input = { requestId: "legacy-literal", presence: true, body: '{"items":[{"amount":5,"amount.secret":"[REDACTED]"}]}', redactedBodyPaths: ['$.items[0]["amount.secret"]'] };
  const match = { kind: "http" as const, host: "shop.example.test", body: { jsonPath: "$.items[0].amount.secret", regex: "value" } };
  await saveOperationRules(app, [{ id: "field", enabled: true, revision: 1, action: "deny", match }]);
  expect(await judge(input)).toMatchObject({ decision: "allow", reason: "presence" });
  await saveOperationRules(app, [{ id: "field", enabled: true, revision: 1, action: "deny", match: { ...match, body: { ...match.body, jsonPath: '$.items[0]["amount.secret"]' } } }]);
  expect(await judge(input)).toMatchObject({ decision: "pending", reason: "rule" });
});

it.each(["$.items.0.amount", "$.items[0].amount"])("普通字段 %s 与带空格的敏感键并存时仍按规则放行", async jsonPath => {
  const { app, bridge, judge } = await fixture();
  bridge.presence("desk", false);
  await saveOperationRules(app, [{ id: "amount-rule", enabled: true, revision: 1,
    match: { kind: "http", host: "shop.example.test", body: { jsonPath, regex: "^5$" } }, action: "allow" }]);
  const body = JSON.stringify({ items: [{ amount: 5, "amount secret": "synthetic-value" }] });
  expect(await judge({ requestId: "ordinary-with-secret", body, redactedBodyPaths: ["$.items[0].amount secret"] })).toMatchObject({ decision: "allow", reason: "rule" });
  expect((await browserPending(app, "owner", "desk")).pending).toHaveLength(0);
});

it.each(["$.items.0.amount", "$.items[0].amount"])("普通字段 %s 与字面点号敏感键并存时仍按规则放行", async jsonPath => {
  const { app, bridge, judge } = await fixture();
  bridge.presence("desk", false);
  await saveOperationRules(app, [{ id: "amount-rule", enabled: true, revision: 1,
    match: { kind: "http", host: "shop.example.test", body: { jsonPath, regex: "^5$" } }, action: "allow" }]);
  const body = JSON.stringify({ items: [{ amount: 5, "amount.secret": "synthetic-value" }] });
  const maskedBody = JSON.stringify({ items: [{ amount: 5, "amount.secret": "[REDACTED]" }] });
  for (const input of [
    { body },
    { body: maskedBody, redactedBodyPaths: ["$.items[0].amount.secret"] },
    { body: maskedBody, redactedBodyPaths: ['$.items[0]["amount.secret"]'] },
  ]) {
    expect(await judge({ requestId: "literal-key", ...input })).toMatchObject({ decision: "allow", reason: "rule" });
    expect((await browserPending(app, "owner", "desk")).pending).toHaveLength(0);
  }
});

it.each([true, false].flatMap(presence => [true, false].map(flatFirst => ({ presence, flatFirst }))))(
  "嵌套 URL 的完整遮盖路径不被同级字面键消费，presence=$presence flatFirst=$flatFirst", async ({ presence, flatFirst }) => {
    const { app, bridge, judge } = await fixture();
    bridge.presence("desk", presence);
    await saveOperationRules(app, [{ id: "url-rule", enabled: true, revision: 1, action: "deny",
      match: { kind: "http", host: "shop.example.test", body: { jsonPath: "$.payment.url", regex: "private" } } }]);
    // 扩展已经移除 URL 的片段，正文没有占位符，宿主只能依赖上报的遮盖路径。
    const payment = { url: "https://example.test/" };
    const body = JSON.stringify(flatFirst ? { "payment.url": "metadata", payment } : { payment, "payment.url": "metadata" });
    const input = { requestId: "url-one", body, redactedBodyPaths: ["$.payment.url"], presence };
    const decision = await judge(input);
    expect(decision).toMatchObject({ decision: "pending", reason: "rule" });
    expect((await browserPending(app, "owner", "desk")).pending).toMatchObject([{ askId: decision.askId, remember: false }]);
    await answerAsk(app, decision.askId!, { by: "owner", approved: true, choice: 0 });
    expect(await judge({ ...input, requestId: "url-two", askId: decision.askId })).toMatchObject({ decision: "deny" });
    expect(await judge({ ...input, askId: decision.askId })).toMatchObject({ decision: "allow", reason: "approval" });
    expect(await judge({ ...input, askId: decision.askId })).toMatchObject({ decision: "deny" });
  });

it.each([true, false].flatMap(presence => [true, false].map(flatFirst => ({ presence, flatFirst }))))(
  "歧义旧别名的嵌套候选保留单次审批，presence=$presence flatFirst=$flatFirst", async ({ presence, flatFirst }) => {
    const { app, bridge, judge } = await fixture();
    bridge.presence("desk", presence);
    await saveOperationRules(app, [{ id: "legacy-rule", enabled: true, revision: 1, action: "deny",
      match: { kind: "http", host: "shop.example.test", body: { jsonPath: "$.payment", regex: "private" } } }]);
    const flat = { url: "https://example.test/" }, payment = { "route.url": "https://example.test/" };
    const body = JSON.stringify(flatFirst ? { "payment.route": flat, payment } : { payment, "payment.route": flat });
    const input = { requestId: "legacy-one", body, redactedBodyPaths: ["$.payment.route.url"], presence };
    const decision = await judge(input);
    expect(decision).toMatchObject({ decision: "pending", reason: "rule" });
    expect((await browserPending(app, "owner", "desk")).pending).toMatchObject([{ askId: decision.askId, remember: false }]);
    await answerAsk(app, decision.askId!, { by: "owner", approved: true, choice: 0 });
    expect(await judge({ ...input, requestId: "legacy-two", askId: decision.askId })).toMatchObject({ decision: "deny" });
    expect(await judge({ ...input, askId: decision.askId })).toMatchObject({ decision: "allow", reason: "approval" });
    expect(await judge({ ...input, askId: decision.askId })).toMatchObject({ decision: "deny" });
  });

it("被遮盖的字段要求单次批准，其他未遮盖字段仍照规则匹配，待批摘要有界", async () => {
  const { app, bridge, judge } = await fixture();
  bridge.presence("desk", true);
  const match = { kind: "http" as const, host: "shop.example.test", body: { jsonPath: "$.credentials.token", regex: "^secret$" } };
  await saveOperationRules(app, [{ id: "token-rule", title: "敏感字段规则", enabled: true, revision: 1, match, action: "deny" }]);
  const input = { requestId: "request-one", body: '{"credentials":{"token":"secret"},"amount":5}', presence: true };
  const decision = await judge(input);
  expect(decision).toMatchObject({ decision: "pending", reason: "rule", rule: "敏感字段规则" });
  expect((await browserPending(app, "owner", "desk")).pending).toMatchObject([{ body: '{"credentials":"[REDACTED]","amount":5}', remember: false, reason: expect.stringContaining("已遮盖") }]);
  await answerAsk(app, decision.askId!, { by: "owner", approved: true, choice: 0 });
  expect(await judge({ ...input, askId: decision.askId })).toMatchObject({ decision: "allow", reason: "approval" });
  expect(await judge({ ...input, requestId: "request-two", askId: decision.askId })).toMatchObject({ decision: "deny" });
  await saveOperationRules(app, [{ id: "parent-rule", enabled: true, revision: 1, match: { ...match, body: { jsonPath: "$.payload", regex: "secret" } }, action: "deny" }]);
  expect(await judge({ requestId: "parent", body: '{"payload":{"token":"secret","amount":5}}', presence: true })).toMatchObject({ decision: "pending", reason: "rule" });
  await saveOperationRules(app, [{ id: "amount-rule", enabled: true, revision: 1, match: { ...match, body: { jsonPath: "$.amount", regex: "^5$" } }, action: "deny" }]);
  expect(await judge(input)).toMatchObject({ decision: "deny", reason: "rule" });
  await saveOperationRules(app, []);
  const pending = await judge({ body: JSON.stringify({ note: "x".repeat(6000), token: "secret" }) });
  const row = (await browserPending(app, "owner", "desk")).pending.find(p => p.askId === pending.askId)!;
  expect(String(row.body).length).toBeLessThanOrEqual(4000); expect(row.remember).toBe(true);
  expect(String(row.body)).not.toContain("secret");
});
