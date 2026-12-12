import assert from "node:assert/strict";
import { join } from "node:path";
import type { BrowserCommand } from "vitest/node";
import type { BrowserContext } from "playwright";
import { startBridgeFixture } from "./bridge-fixture.ts";
import { restartWorker } from "./watch-browser-commands.ts";
import type { ActuatorStep, BrowserResult } from "../src/shared/bridge/bridge-protocol.ts";
import type { BridgeState } from "../src/shared/bridge/bridge-messages.ts";

export type ReplayScenario = "complete" | "expectation" | "missing" | "ambiguous" | "page_error" | "login" | "pending-allow" | "pending-deny" | "site" | "pause" | "stop" | "recovery" | "timeout";
async function until(check: () => boolean | Promise<boolean>, ms = 20_000) {
  const end = Date.now() + ms;
  while (!await check()) { if (Date.now() > end) throw new Error("等待回放现场超时"); await new Promise(r => setTimeout(r, 50)); }
}

/** 使用真实扩展的任务通道和页面执行器；服务只派任务、判定和记录网站收件。 */
const runReplayBridge: BrowserCommand<[ReplayScenario], void> = async (ctx, mode) => {
  const { context } = ctx as unknown as { context: BrowserContext };
  const fixture = await startBridgeFixture();
  const worker = context.serviceWorkers().find(w => w.url().endsWith("/assets/background.js")) ?? await context.waitForEvent("serviceworker");
  const ext = await context.newPage(); const page = await context.newPage();
  await ext.goto(`chrome-extension://${new URL(worker.url()).host}/test-page.html`);
  const keys = ["omem.connections", "omem.connection.active", "omem.assistant.sites", "omem.cdpMode"];
  const saved = await ext.evaluate(keys => chrome.storage.local.get(keys), keys);
  const state = async (): Promise<BridgeState> => (await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-bridge:state" }))).state;
  const control = (taskId: string, action: "pause" | "resume" | "stop") => ext.evaluate(m => chrome.runtime.sendMessage(m), { type: "omem-bridge:control", taskId, action });
  const result = async (taskId: string): Promise<BrowserResult> => {
    await until(() => fixture.results.has(taskId)).catch(async error => { throw new Error(`${error} ${JSON.stringify(await state())}`); });
    return fixture.results.get(taskId)!;
  };
  try {
    await ext.evaluate(origin => chrome.storage.local.set({ "omem.connections": [{ id: "replay", kind: "local", name: "测试连接", url: origin, token: "om_fixture", createdAt: 1 }],
      "omem.connection.active": "replay", "omem.assistant.sites": ["127.0.0.1"], "omem.cdpMode": "off" }), fixture.origin);
    await page.goto(fixture.origin + "/page"); await until(() => fixture.hellos.length > 0);
    assert.ok((fixture.hellos.at(-1) as { capabilities: string[] }).capabilities.includes("bridge-v1:replay"));
    const tabId = await ext.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url)!.id!, page.url());
    const step = (id: string, action: ActuatorStep["action"], extra: Partial<ActuatorStep> = {}): ActuatorStep => ({ id, action, description: `步骤 ${id}`, ...extra });
    const fill = step("edit", "fill", { locator: { css: "#controlled" }, value: "订单 A" });
    const read = step("read", "extract", { extract: { value: "#controlled-result" } });
    let steps: ActuatorStep[] = [fill, step("show", "click", { locator: { css: "#show" }, expect: { appears: { css: "#later" } } }), read];
    if (["expectation", "missing", "ambiguous", "page_error", "login", "site", "timeout"].includes(mode)) {
      const middle = mode === "expectation" ? step("fail", "click", { locator: { css: "#show" }, expect: { appears: { css: "#absent" } }, timeoutMs: 1500 })
        : mode === "ambiguous" ? step("fail", "click", { locator: { role: "button", name: "重复" } })
        : mode === "page_error" ? step("fail", "fill", { locator: { css: "#text" }, value: "不可填写" })
        : mode === "site" ? step("fail", "navigate", { value: "http://localhost/outside" })
        : mode === "login" ? step("fail", "click", { locator: { css: "#show" } })
        : step("fail", mode === "timeout" ? "wait_for" : "click", { locator: { css: "#absent" }, timeoutMs: 200 });
      if (mode === "login") await page.locator("#show").evaluate(el => el.setAttribute("onclick", `document.querySelector('#login').innerHTML='<input type="password" aria-label="密码">'`));
      steps = [fill, middle, read];
    }
    if (mode.startsWith("pending")) {
      await page.locator("#pending").evaluate(el => el.setAttribute("onclick", `window.write('pending').then(()=>{if(window.writes.length){const p=document.createElement('p');p.id='saved';p.textContent='保存完成';document.body.append(p)}})`));
      steps = [fill, step("save", "click", { locator: { css: "#pending" }, expect: { appears: { css: "#saved" }, request: { method: "POST", urlPattern: "^http://127\\.0\\.0\\.1:[0-9]+/write/pending$", status: 200 } } }), read];
    }
    if (["pause", "stop", "recovery"].includes(mode)) steps = [step("saved", "click", { locator: { css: "#allow" }, expect: { request: { method: "POST", urlPattern: "/write/allow$", status: 200 } } }),
      step("wait", "wait_for", { locator: { css: "#resume-target" } }), read];
    const task = fixture.task("replay", tabId, { site: "127.0.0.1", from: steps[0]!.id, startStep: mode === "complete" ? 2 : 1,
      totalSteps: steps.length + (mode === "complete" ? 1 : 0), steps }, mode === "pending-allow" ? 60_000 : 20_000); task.skill = "order-save";
    if (mode.startsWith("pending")) {
      await until(() => fixture.asks.size > 0);
      const askId = [...fixture.asks.keys()][0]!;
      // 默认单步期限为 15 秒；模拟本人 20 秒后才看到卡片，原请求仍须挂住。
      if (mode === "pending-allow") await new Promise(resolve => setTimeout(resolve, 20_000));
      assert.equal(fixture.results.has(task.taskId), false, "等待审批不能当成最终失败");
      assert.equal(fixture.writes.length, 0);
      const input = fixture.asks.get(askId)!.input;
      assert.equal(input.taskId, task.taskId); assert.equal(input.runId, task.runId);
      assert.equal("skill" in input, false, "扩展不自报技能授权");
      assert.ok(String((input.progress as { text: string }).text).includes("项目 A"));
      const shown = (await state()).tasks.find(t => t.taskId === task.taskId)!;
      assert.equal(shown.skill, "order-save"); assert.equal(shown.phase, "pending"); assert.equal(shown.scene?.reason, "pending");
      const answer = await ext.evaluate(m => chrome.runtime.sendMessage(m), { type: "omem-bridge:answer", askId, approved: mode === "pending-allow", choice: 0 });
      assert.equal(answer.ok, true, JSON.stringify(answer));
    }
    if (mode === "site") {
      // 名单外的站点不再直接失败：任务停在 site 阶段等本人；侧边栏点“不允许”后才按 site 结束（宿主映射成 page_error）。
      await until(async () => (await state()).tasks.some(t => t.taskId === task.taskId && t.phase === "site"));
      const shown = (await state()).tasks.find(t => t.taskId === task.taskId)!;
      assert.equal(shown.site?.host, "localhost");
      assert.equal(fixture.results.has(task.taskId), false, "等本人回答时不能交结果");
      const wrong = await ext.evaluate(m => chrome.runtime.sendMessage(m), { type: "omem-bridge:site", taskId: task.taskId, host: "other.example.test", choice: "always" });
      assert.equal(wrong.ok, false, "只认任务自己提出的主机");
      const denied = await ext.evaluate(m => chrome.runtime.sendMessage(m), { type: "omem-bridge:site", taskId: task.taskId, host: "localhost", choice: "deny" });
      assert.equal(denied.ok, true, JSON.stringify(denied));
    }
    if (["pause", "stop", "recovery"].includes(mode)) {
      await until(async () => (await state()).tasks.some(t => t.taskId === task.taskId && t.index === 1 && t.results.length === 1));
      if (mode === "pause") {
        await control(task.taskId, "pause");
        await page.evaluate(() => { const el = document.createElement("p"); el.id = "resume-target"; el.textContent = "继续"; document.body.append(el); });
        assert.equal((await state()).tasks.find(t => t.taskId === task.taskId)?.phase, "paused");
        assert.equal(fixture.results.has(task.taskId), false);
        await control(task.taskId, "resume");
      } else if (mode === "stop") await control(task.taskId, "stop");
      else {
        await restartWorker(context, ext, worker.url(), async () => { await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-bridge:state" })); });
        fixture.queue.push(task);
      }
    }
    const output = await result(task.taskId);
    // 用宿主真正的结果归一化核对每个场景，避免假服务接受了扩展自己发明的字段。
    const { normalizeReplayResult } = await import("../../src/adapters/remote/browser/browser-replay.ts");
    const normalized = normalizeReplayResult(task, output);
    assert.equal(normalized.result?.skill, "order-save");
    if (["complete", "pending-allow", "pause"].includes(mode)) {
      assert.equal(output.ok, true, JSON.stringify(output));
      assert.deepEqual((output.result!.steps as { id: string; ok: boolean; actionDone: boolean }[]).map(s => [s.id, s.ok, s.actionDone]), steps.map(s => [s.id, true, true]));
      if (mode === "pending-allow") assert.equal(fixture.writes.length, 1);
      if (mode === "complete" && process.env.OMEM_ARTIFACTS) await page.screenshot({ path: join(process.env.OMEM_ARTIFACTS, "T2", "指定起始步回放后的页面.png") });
    } else {
      assert.equal(output.ok, false, JSON.stringify(output));
      assert.equal(output.result?.reason, ["site", "stop", "recovery", "pending-deny"].includes(mode) ? "page_error" : mode === "missing" ? "timeout" : mode);
      if (mode === "missing") assert.match(output.error!, /等了.*秒，元素还没出现/);
      assert.ok(String(output.result?.text).includes("项目 A"));
      const record = (await state()).recent.find(r => r.kind === "task" && r.taskId === task.taskId)!;
      assert.equal(record.scene?.reason, output.result?.reason); assert.equal(record.skill, "order-save");
      if (mode === "pending-deny") assert.equal(fixture.writes.length, 0);
      if (mode === "ambiguous") assert.equal((output.result?.candidates as unknown[]).length, 2);
      if (mode === "recovery") { assert.match(output.error!, /第 1 步之后中断/); assert.equal(fixture.writes.length, 1); }
      if (mode === "site") assert.match(output.error!, /本人没有允许 localhost/);
      if (mode === "expectation") {
        assert.deepEqual((output.result?.steps as unknown[])[1], { id: "fail", ok: false, actionDone: true });
        if (process.env.OMEM_ARTIFACTS) await page.screenshot({ path: join(process.env.OMEM_ARTIFACTS, "T2", "预期失败停下时的页面.png") });
        // 临场处理后，新回放的 from 包含当前步骤；不是恢复旧执行器或重复已做前缀。
        await page.locator("#show").evaluate(el => el.setAttribute("onclick", `if(!document.querySelector('#absent')){const p=document.createElement('p');p.id='absent';p.textContent='已修复';document.body.append(p)}`));
        assert.equal((await result(fixture.task("act", tabId, { steps: [step("fix", "click", { locator: { css: "#show" } })] }).taskId)).ok, true);
        const continuation = fixture.task("replay", tabId, { site: "127.0.0.1", from: "fail", startStep: 2, totalSteps: 3, steps: steps.slice(1) }); continuation.skill = task.skill;
        const continued = await result(continuation.taskId); assert.equal(continued.ok, true, JSON.stringify(continued));
        assert.equal(await page.locator("#controlled").inputValue(), "订单 A");
      }
    }
  } finally {
    await ext.evaluate(async ({ keys, saved }) => { await chrome.storage.local.remove(keys); await chrome.storage.local.set(saved); }, { keys, saved }).catch(() => undefined);
    await page.close(); await ext.close(); await fixture.close();
  }
};
export const replayBridgeCommands = { runReplayBridge };
