import { waitCondition as until } from "./wait-condition.ts";
import { restartWorker } from "./watch-browser-commands.ts";
import assert from "node:assert/strict";
import type { BrowserContext, Page } from "playwright";
import type { startBridgeFixture } from "./bridge-fixture.ts";
import type { ActuatorStep, BrowserResult } from "../src/shared/bridge-protocol.ts";
import type { BridgeReply } from "../src/shared/bridge-messages.ts";

type Fixture = Awaited<ReturnType<typeof startBridgeFixture>>;
/** 登录接管与暂停都从扩展公开消息驱动，不直接调用后台实现。 */
export async function extraBridgeScenarios(context: BrowserContext, ext: Page, page: Page, fixture: Fixture, tabId: number,
  result: (task: { taskId: string }) => Promise<BrowserResult>) {
  const step = (id: string, action: ActuatorStep["action"], extra: Partial<ActuatorStep> = {}): ActuatorStep => ({ id, description: id, action, ...extra });
  const control = (taskId: string, action: "pause" | "resume" | "stop") => ext.evaluate(message => chrome.runtime.sendMessage(message), { type: "omem-bridge:control", taskId, action });
  async function phase(taskId: string, expected: string) {
    for (let i = 0; i < 100; i++) {
      const response = await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-bridge:state" })) as BridgeReply;
      if (response.ok && response.state?.tasks.some(t => t.taskId === taskId && t.phase === expected)) return;
      await new Promise(r => setTimeout(r, 50));
    }
    throw new Error("任务没有进入 " + expected);
  }
  const request = await result(fixture.task("act", tabId, { steps: [step("request", "click", { locator: { css: "#allow" }, expect: { request: { method: "POST", urlPattern: fixture.origin + "/write/allow", status: 200 } } })] }));
  assert.equal(request.ok, true, JSON.stringify(request));
  // DNR 先通知后台再提交错误页；接管状态出现时不能抢在浏览器的失败导航前返回。
  const blockedNavigation = page.waitForEvent("framenavigated", { predicate: frame => frame === page.mainFrame() });
  const redirect = fixture.task("act", tabId, { steps: [step("login-redirect", "navigate", { value: "/login-redirect" }), step("after-redirect", "fill", { locator: { css: "#controlled" }, value: "returned" })] });
  await phase(redirect.taskId, "login");
  assert.equal(fixture.loginVisits.length, 0);
  await blockedNavigation; await page.waitForLoadState("load");
  await page.goto(fixture.origin); await control(redirect.taskId, "resume");
  assert.equal((await result(redirect)).ok, true);
  assert.equal(await page.locator("#controlled").inputValue(), "returned");
  await page.evaluate(() => { document.querySelector("#login")!.innerHTML = '<input type="password" aria-label="登录密码">'; });
  const login = fixture.task("act", tabId, { steps: [step("after-login", "fill", { locator: { css: "#controlled" }, value: "after-login" })] });
  await phase(login.taskId, "login");
  const judgments = fixture.judges.length;
  await page.locator("#allow").click();
  await page.waitForFunction(() => (window as unknown as { writes: unknown[] }).writes.length > 0);
  assert.equal(fixture.judges.length, judgments);
  await page.evaluate(() => { document.querySelector("#login")!.replaceChildren(); });
  assert.equal((await control(login.taskId, "resume")).ok, true);
  assert.equal((await result(login)).ok, true);
  const paused = fixture.task("act", tabId, { steps: [step("wait", "wait_for", { locator: { css: "#resume-target" } }), step("after-pause", "fill", { locator: { css: "#controlled" }, value: "resumed" })] });
  await phase(paused.taskId, "running");
  await control(paused.taskId, "pause"); await phase(paused.taskId, "paused");
  await page.evaluate(() => { const el = document.createElement("div"); el.id = "resume-target"; el.textContent = "继续"; document.body.append(el); });
  assert.equal(await page.locator("#controlled").inputValue(), "after-login");
  await control(paused.taskId, "resume"); assert.equal((await result(paused)).ok, true);
  const stopped = fixture.task("act", tabId, { steps: [step("wait-stop", "wait_for", { locator: { css: "#never" } }), step("not-run", "fill", { locator: { css: "#controlled" }, value: "wrong" })] });
  await phase(stopped.taskId, "running"); await control(stopped.taskId, "stop");
  assert.equal((await result(stopped)).ok, false); assert.equal(await page.locator("#controlled").inputValue(), "resumed");
  const cancelled = fixture.task("act", tabId, { steps: [step("wait-cancel", "wait_for", { locator: { css: "#never" } })] });
  await phase(cancelled.taskId, "running"); fixture.queue.push({ kind: "cancel", taskId: cancelled.taskId, runId: cancelled.runId });
  assert.equal((await result(cancelled)).ok, false);
  await page.locator("#form").evaluate(form => form.setAttribute("action", "/write/deny"));
  const deniedWrites = fixture.writes.length;
  const deniedForm = await result(fixture.task("act", tabId, { steps: [step("form-denied", "click", { locator: { css: "#form button" } })] }));
  assert.equal(deniedForm.ok, false); assert.equal(fixture.writes.length, deniedWrites);
  await page.locator("#form").evaluate(form => form.setAttribute("action", "/form"));
  const original = fixture.writes.length;
  const form = await result(fixture.task("act", tabId, { steps: [step("form", "click", { locator: { css: "#form button" }, expect: { urlPattern: fixture.origin + "/form" } })] }));
  assert.equal(form.ok, true, JSON.stringify(form)); assert.equal(fixture.writes.length, original + 1);
  await ext.evaluate(() => chrome.storage.local.set({ "omem.cdpMode": "on" }));
  const cdp = await result(fixture.task("read", tabId)); assert.equal(cdp.ok, false); assert.match(cdp.error!, /CDP/);
  await ext.evaluate(() => chrome.storage.local.set({ "omem.cdpMode": "off" }));
  const writesBeforeRestart = fixture.writes.length;
  const interrupted = fixture.task("act", tabId, { steps: [step("before-restart", "click", { locator: { css: "#allow" } }), step("during-restart", "wait_for", { locator: { css: "#never" } })] });
  await phase(interrupted.taskId, "running");
  // 前面任务也留下 writes；等本任务的原生请求和下一步状态，再停止 worker。
  await until(() => fixture.writes.length === writesBeforeRestart + 1);
  await until(() => ext.evaluate(async taskId => (await chrome.runtime.sendMessage({ type: "omem-bridge:state" })).state.tasks
    .some((task: { taskId: string; index: number }) => task.taskId === taskId && task.index === 1), interrupted.taskId));
  const count = fixture.writes.length;
  const worker = context.serviceWorkers().find(w => w.url().endsWith("/assets/background.js"))!;
  await restartWorker(context, ext, worker.url(), async () => { await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-bridge:state" })); });
  const interruptedResult = await result(interrupted);
  assert.equal(interruptedResult.ok, false); assert.match(interruptedResult.error!, /重启/);
  fixture.queue.push(interrupted, login);
  assert.equal((await result(fixture.task("tabs"))).ok, true);
  assert.equal(fixture.writes.length, count);
  assert.equal(await page.locator("#controlled").inputValue(), "");
  assert.equal((await ext.evaluate(() => chrome.alarms.get("omem.bridge.poll")))?.periodInMinutes, 0.5);
}
