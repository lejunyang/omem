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
  // CDP 开着也能做：页面钩子判定过的写在网络层只放一次、不问第二遍；钩子挂不住的 beacon 在网络层（Fetch 请求阶段）判定后发出
  await ext.evaluate(() => chrome.storage.local.set({ "omem.cdpMode": "on" }));
  const judgesBefore = fixture.judges.length; const writesBefore = fixture.writes.length;
  const viaHook = await result(fixture.task("act", tabId, { steps: [step("cdp-allow", "click", { locator: { css: "#allow" }, expect: { request: { method: "POST", urlPattern: fixture.origin + "/write/allow", status: 200 } } })] }));
  assert.equal(viaHook.ok, true, JSON.stringify(viaHook));
  assert.equal(fixture.judges.slice(judgesBefore).filter(j => new URL(j.url).pathname === "/write/allow").length, 1, "同一笔写不能问两遍");
  assert.equal(fixture.writes.slice(writesBefore).filter(w => w === "/write/allow").length, 1);
  await page.locator("#show").evaluate(el => el.setAttribute("onclick", `navigator.sendBeacon('/write/beacon-cdp', 'x'); const p = document.createElement('p'); p.id = 'beacon-done'; document.body.append(p);`));
  const beacon = await result(fixture.task("act", tabId, { steps: [step("cdp-beacon", "click", { locator: { css: "#show" }, expect: { appears: { css: "#beacon-done" } } })] }));
  assert.equal(beacon.ok, true, JSON.stringify(beacon));
  await until(() => fixture.writes.includes("/write/beacon-cdp"));
  assert.ok(fixture.judges.some(j => new URL(j.url).pathname === "/write/beacon-cdp"), "beacon 要在网络层判定");
  assert.equal(beacon.result?.blocked, undefined);
  await ext.evaluate(() => chrome.storage.local.set({ "omem.cdpMode": "off" }));
  await page.reload();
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
  await offListScenarios(ext, page, fixture, tabId, result, step, phase);
}

/**
 * 名单外：页面自己去拉别的站点的脚本、往别的站点上报（fetch POST、beacon）不再停任务，只记进 blocked；
 * 要打开名单外的站点时任务停在 site 阶段，侧边栏回答“只这一次”就接着做，“加进名单”写进管理页的名单。
 */
async function offListScenarios(ext: Page, page: Page, fixture: Fixture, tabId: number, result: (task: { taskId: string }) => Promise<BrowserResult>,
  step: (id: string, action: ActuatorStep["action"], extra?: Partial<ActuatorStep>) => ActuatorStep, phase: (taskId: string, expected: string) => Promise<void>) {
  const other = fixture.origin.replace("127.0.0.1", "localhost");
  const otherHost = new URL(other).host;
  const answer = (taskId: string, choice: "once" | "always" | "deny") =>
    ext.evaluate(message => chrome.runtime.sendMessage(message), { type: "omem-bridge:site", taskId, host: otherHost, choice });
  const site = async (taskId: string) => ((await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-bridge:state" }))) as BridgeReply & { state?: { tasks: { taskId: string; site?: { host: string } }[] } })
    .state?.tasks.find(t => t.taskId === taskId)?.site;

  await page.goto(fixture.origin);
  const writes = fixture.writes.length;
  await page.locator("#show").evaluate((el, origin) => el.setAttribute("onclick", `
    const s = document.createElement('script'); s.src = '${origin}/offlist.js'; document.head.append(s);
    fetch('${origin}/write/offlist', { method: 'POST', body: 'x' }).catch(() => {});
    navigator.sendBeacon('${origin}/write/beacon', 'y');
    const p = document.createElement('p'); p.id = 'offlist-done'; p.textContent = '点完了'; document.body.append(p);`), other);
  const noisy = await result(fixture.task("act", tabId, { steps: [step("noisy", "click", { locator: { css: "#show" }, expect: { appears: { css: "#offlist-done" } } }),
    step("after-noisy", "fill", { locator: { css: "#controlled" }, value: "照常往下" })] }));
  assert.equal(noisy.ok, true, JSON.stringify(noisy));
  assert.equal(await page.locator("#controlled").inputValue(), "照常往下");
  const blocked = noisy.result?.blocked as { method: string; url: string; reason: string }[];
  assert.ok(blocked.some(b => b.reason === "off-list" && b.url.includes("/write/offlist")), JSON.stringify(blocked));
  assert.ok(blocked.some(b => b.reason === "beacon"), JSON.stringify(blocked));
  assert.equal(fixture.writes.slice(writes).some(w => w.includes("offlist") || w.includes("beacon")), false, "名单外的写不能发出去");

  // 助手要它去名单外的站点：先问；只这一次 → 接着做，任务结束后不留在名单里
  const once = fixture.task("act", tabId, { steps: [step("go", "navigate", { value: other + "/page" }), step("there", "fill", { locator: { css: "#controlled" }, value: "到了别的站点" })] });
  await phase(once.taskId, "site");
  assert.equal((await site(once.taskId))?.host, otherHost);
  assert.equal((await answer(once.taskId, "once") as BridgeReply).ok, true);
  const onceResult = await result(once);
  assert.equal(onceResult.ok, true, JSON.stringify(onceResult));
  assert.equal(new URL(page.url()).host, otherHost);
  assert.equal(await page.locator("#controlled").inputValue(), "到了别的站点");
  assert.deepEqual(await ext.evaluate(async () => (await chrome.storage.local.get("omem.assistant.sites"))["omem.assistant.sites"]), ["127.0.0.1"]);

  // 页面上点了去名单外站点的链接：网络闸挡下跳转、转成提问；加进名单 → 重开那次跳转并接着做
  await page.goto(fixture.origin);
  await page.locator("#show").evaluate((el, origin) => el.setAttribute("onclick", `location.href = '${origin}/page/linked'`), other);
  const linked = fixture.task("act", tabId, { steps: [step("link", "click", { locator: { css: "#show" } }), step("linked-fill", "fill", { locator: { css: "#controlled" }, value: "跟着链接过去" })] });
  await phase(linked.taskId, "site");
  assert.equal((await answer(linked.taskId, "always") as BridgeReply).ok, true);
  const linkedResult = await result(linked);
  assert.equal(linkedResult.ok, true, JSON.stringify(linkedResult));
  assert.equal(new URL(page.url()).pathname, "/page/linked");
  assert.equal(await page.locator("#controlled").inputValue(), "跟着链接过去");
  assert.deepEqual(await ext.evaluate(async () => (await chrome.storage.local.get("omem.assistant.sites"))["omem.assistant.sites"]), ["127.0.0.1", otherHost]);

  // 不允许：任务以 site 失败
  await ext.evaluate(() => chrome.storage.local.set({ "omem.assistant.sites": ["127.0.0.1"] }));
  await page.goto(fixture.origin);
  const denied = fixture.task("act", tabId, { steps: [step("go-denied", "navigate", { value: other + "/page" })] });
  await phase(denied.taskId, "site");
  await answer(denied.taskId, "deny");
  const deniedResult = await result(denied);
  assert.equal(deniedResult.ok, false); assert.equal(deniedResult.result?.reason, "site"); assert.match(deniedResult.error!, /本人没有允许/);
  await page.goto(fixture.origin);
}
