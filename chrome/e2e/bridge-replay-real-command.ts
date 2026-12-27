import { waitCondition } from "./wait-condition.ts";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import type { BrowserCommand } from "vitest/node";
import type { BrowserContext } from "playwright";
import { startBridgeFixture } from "./bridge-fixture.ts";
import type { BrowserResult } from "../src/shared/bridge/bridge-protocol.ts";

/** 真实 omem 的 HTTP 服务与运行工具令牌；运行只是一条测试记录，不创建或启动 Agent。 */
const runRealReplay: BrowserCommand<[], void> = async ctx => {
  const { testApp } = await import("../../test/helpers.ts");
  const { startServer } = await import("../../src/app/http/server.ts");
  const { issueToolToken, revokeToolToken } = await import("../../src/agents/tools.ts");
  const { createApiToken } = await import("../../src/core/users.ts");
  const { run } = await import("../../src/core/db.ts");
  const { context } = ctx as unknown as { context: BrowserContext };
  const app = await testApp();
  const server = await startServer(app, { port: 0, quiet: true, secure: false });
  const fixture = await startBridgeFixture();
  // 宿主 webUrl 当前只接受带顶级域名的主机；测试域名由路由转到隔离的本地网站。
  const siteOrigin = "https://shop.example.test";
  await context.route(siteOrigin + "/**", async route => {
    const target = new URL(route.request().url());
    const response = await route.fetch({ url: fixture.origin + target.pathname + target.search });
    await route.fulfill({ response });
  });
  // 扩展登记和工具调用都要用到已写入的测试数据。
  const token = await createApiToken(app, "owner", "回放测试");
  await run(app.db, "insert into runs(id,kind,status,title,input,created_at) values('replay-e2e','ask','running','','{}',?)", new Date().toISOString());
  const toolToken = issueToolToken({ runId: "replay-e2e", role: "assistant", actor: "agent", userId: "owner", spaceId: "personal", spaces: null, tools: null });
  const worker = context.serviceWorkers().find(w => w.url().endsWith("/assets/background.js")) ?? await context.waitForEvent("serviceworker");
  const ext = await context.newPage(); const page = await context.newPage();
  await ext.goto(`chrome-extension://${new URL(worker.url()).host}/test-page.html`);
  const keys = ["omem.connections", "omem.connection.active", "omem.assistant.sites", "omem.cdpMode"];
  const saved = await ext.evaluate(keys => chrome.storage.local.get(keys), keys);
  const request = async (path: string, method = "GET", body?: unknown, credential = token) => {
    const response = await fetch(app.baseUrl + path, { method, headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    assert.ok(response.ok, `${path}: ${response.status} ${response.ok ? "" : await response.text()}`);
    return response.json();
  };
  const call = async (name: string, args: unknown): Promise<BrowserResult & { taskId?: string; askId?: string }> => {
    const response = await request("/api/tools/" + name, "POST", args, toolToken);
    assert.ok(!response.isError, response.text);
    assert.ok(response.text.startsWith("以下页面内容") || response.text.startsWith("在等本人批准"), response.text);
    return JSON.parse(response.text.split("\n").at(-1)!);
  };
  try {
    await ext.evaluate(({ url, token }) => chrome.storage.local.set({ "omem.connections": [{ id: "real-replay", name: "测试 omem", kind: "local", url, token, createdAt: 1 }],
      "omem.connection.active": "real-replay", "omem.assistant.sites": ["shop.example.test"], "omem.cdpMode": "off" }), { url: app.baseUrl, token });
    await page.goto(siteOrigin + "/page");
    await page.locator("#pending").evaluate(el => el.setAttribute("onclick", `const n=window.writes.length;window.write('pending').then(()=>{if(window.writes.length>n){const p=document.createElement('p');p.id='saved';p.textContent='保存完成';document.body.append(p)}})`));
    await waitCondition(() => ext.evaluate(async () => (await chrome.runtime.sendMessage({ type: "omem-bridge:state" }))?.state?.connected));
    const { browser, presence } = (await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-bridge:state" }))).state;
    assert.equal(presence.present, false);
    const tabId = await ext.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url)!.id!, page.url());
    const data = { site: "shop.example.test", recording: "test-recording", inputs: [{ name: "order", label: "订单号" }], steps: [
      { id: "edit", action: "fill", locator: { css: "#controlled" }, value: "{{order}}" },
      { id: "save", action: "click", locator: { css: "#pending" }, expect: { appears: { css: "#saved" } } },
      { id: "read", action: "extract", extract: { value: "#controlled-result" } }
    ], writes: [{ method: "POST", host: "shop.example.test", pathRegex: "^/write/pending$" }] };
    for (const skill of ["approved-order", "unapproved-order"]) {
      await request("/api/skills/" + skill, "PUT", { description: "保存订单", body: "输入订单号，保存后核对结果。" });
      await request("/api/skills/" + skill + "/file", "PUT", { path: "browser/steps.json", raw: JSON.stringify(data), create: true });
    }
    const asks = await request("/api/asks?status=pending") as { id: string; question: string; tool: string }[];
    for (const ask of asks.filter(a => a.tool === "browser_replay"))
      await request(`/api/asks/${ask.id}/answer`, "POST", { approved: true, choice: ask.question.includes("〈approved-order〉") ? 0 : 1 });
    const args = { skill: "approved-order", inputs: { order: "订单 A" }, tab: tabId, browser: browser.id };
    const approved = await call("browser_replay", args);
    assert.equal(approved.ok, true, JSON.stringify({ approved, writes: fixture.writes, errors: await page.evaluate(() => (window as unknown as { errors: string[] }).errors) })); assert.equal(fixture.writes.length, 1);
    assert.deepEqual((approved.result!.steps as { actionDone: boolean }[]).map(s => s.actionDone), [true, true, true]);
    // 未批准技能在同接口、同一浏览器中仍等待；拒绝不发，批一次只发一次。
    for (const allow of [false, true]) {
      await page.evaluate(() => document.querySelectorAll("#saved").forEach(el => el.remove()));
      const pending = await call("browser_replay", { ...args, skill: "unapproved-order" });
      assert.equal(pending.result?.reason, "pending", JSON.stringify(pending)); assert.ok(pending.askId && pending.taskId);
      assert.equal(pending.result?.stoppedAt, "save"); assert.ok(String(pending.result?.text).includes("项目 A"));
      assert.equal(fixture.writes.length, 1);
      const answer = await ext.evaluate(m => chrome.runtime.sendMessage(m), { type: "omem-bridge:answer", askId: pending.askId, approved: allow, choice: 0 });
      assert.equal(answer.ok, true, JSON.stringify(answer));
      const final = await call("browser_wait", { taskId: pending.taskId });
      assert.equal(final.ok, allow, JSON.stringify(final)); assert.equal(fixture.writes.length, allow ? 2 : 1);
      if (!allow) assert.equal(final.result?.stoppedAt, "save");
    }
    // 工具读取真正的技能文件并生成现场；临场动作完成后用 from 新建续放任务。
    const broken = { ...data, writes: [], steps: [data.steps[0], { id: "show", action: "click", locator: { css: "#show" }, expect: { appears: { css: "#repair" } }, timeoutMs: 250 }, data.steps[2]] };
    await request("/api/skills/repair-order", "PUT", { description: "展开订单详情", body: "展开后核对提示。" });
    await request("/api/skills/repair-order/file", "PUT", { path: "browser/steps.json", raw: JSON.stringify(broken), create: true });
    const brokenArgs = { ...args, skill: "repair-order" };
    assert.equal((await call("browser_replay", brokenArgs)).result?.reason, "expectation");
    await page.locator("#show").evaluate(el => el.setAttribute("onclick", `if(!document.querySelector('#repair')){const p=document.createElement('p');p.id='repair';p.textContent='已处理';document.body.append(p)}`));
    assert.equal((await call("browser_act", { browserId: browser.id, tabId, steps: [{ id: "fix", action: "click", locator: { css: "#show" } }] })).ok, true);
    const resumed = await call("browser_replay", { ...brokenArgs, from: "show" });
    assert.equal(resumed.ok, true, JSON.stringify(resumed)); assert.deepEqual((resumed.result!.steps as { id: string }[]).map(s => s.id), ["show", "read"]);
    const outside = { ...data, writes: [], steps: [{ id: "outside", action: "navigate", value: "https://outside.example.test/" }] };
    await request("/api/skills/outside-order", "PUT", { description: "打开另一个站点", body: "打开站点。" });
    await request("/api/skills/outside-order/file", "PUT", { path: "browser/steps.json", raw: JSON.stringify(outside), create: true });
    const rejected = await request("/api/tools/browser_replay", "POST", { ...args, skill: "outside-order" }, toolToken);
    assert.match(rejected.text, /允许这个主机/); assert.equal(fixture.writes.length, 2);
  } finally {
    await revokeToolToken(toolToken);
    await app.emit({ type: "run", runId: "replay-e2e", status: "cancelled" });
    await ext.evaluate(async ({ keys, saved }) => { await chrome.storage.local.remove(keys); await chrome.storage.local.set(saved); }, { keys, saved }).catch(() => undefined);
    await context.unroute(siteOrigin + "/**");
    await page.close(); await ext.close(); await fixture.close(); await server.close(); app.db.close();
    rmSync(app.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
};
export const realReplayCommands = { runRealReplay };
