import assert from "node:assert/strict";
import type { Page } from "playwright";
import type { startBridgeFixture } from "./bridge-fixture.ts";
import type { BrowserResult } from "../src/shared/bridge/bridge-protocol.ts";

/** 同一审批入口的不同页面发送路径都要验证失败语义，不能只验证 fetch。 */
export async function bridgeWriteScenarios(ext: Page, page: Page, fixture: Awaited<ReturnType<typeof startBridgeFixture>>, tabId: number,
  result: (task: { taskId: string }) => Promise<BrowserResult>) {
  const click = (css: string, ms = 20_000) => fixture.task("act", tabId, { steps: [{ id: "submit", description: "提交测试请求", action: "click", locator: { css } }] }, ms);
  async function answer(taskId: string, approved: boolean) {
    for (let i = 0; i < 100; i++) {
      const ask = [...fixture.asks].find(([, value]) => value.input.taskId === taskId);
      if (ask) {
        const reply = await ext.evaluate(({ askId, approved }) => chrome.runtime.sendMessage({ type: "omem-bridge:answer", askId, approved, choice: 0 }), { askId: ask[0], approved });
        assert.equal(reply.ok, true, JSON.stringify(reply)); return;
      }
      await new Promise(r => setTimeout(r, 50));
    }
    throw new Error("未收到此任务的审批");
  }
  await page.locator("#xhr").evaluate(el => el.setAttribute("onclick", "xhr('deny')"));
  let before = fixture.writes.length;
  assert.equal((await result(click("#xhr"))).ok, false);
  assert.equal(fixture.writes.length, before);
  assert.ok(await page.evaluate(() => (window as unknown as { errors: string[] }).errors.includes("xhr error")));
  for (const approved of [false, true]) {
    await page.locator("#form").evaluate(el => el.setAttribute("action", "/write/pending"));
    before = fixture.writes.length;
    const task = click("#form button"); await answer(task.taskId, approved);
    assert.equal((await result(task)).ok, approved);
    assert.equal(fixture.writes.length, before + Number(approved));
    if (approved) await page.goto(fixture.origin);
  }
  for (const mode of ["timeout", "offline"]) {
    await page.locator("#form").evaluate((el, mode) => el.setAttribute("action", "/write/" + mode), mode);
    before = fixture.writes.length;
    const timed = click("#form button");
    if (mode === "timeout") {
      await fixture.waitApproval(timed.taskId);
      fixture.expireApproval(timed.taskId);
    }
    assert.equal((await result(timed)).ok, false);
    assert.equal(fixture.writes.length, before);
  }
  before = fixture.writes.length;
  const task = fixture.task("fetch", tabId, { path: "/write/pending", method: "POST", body: '{"value":4}', headers: { "content-type": "application/json" } });
  await answer(task.taskId, true);
  assert.equal((await result(task)).ok, true);
  assert.equal(fixture.writes.length, before + 1);
  // 完整链路保留字面键边界；只有判定材料遮盖，真正发送的正文仍是网站的原请求。
  const literalBody = { items: [{ amount: 5, "amount.secret": "synthetic-value" }] };
  await page.locator("#allow").evaluate((el, body) => el.setAttribute("onclick",
    `fetch('/write/literal-key',{method:'POST',headers:{'content-type':'application/json'},body:${JSON.stringify(JSON.stringify(body))}}).catch(e=>window.errors.push(e.message))`), literalBody);
  const literalTask = click("#allow");
  assert.equal((await result(literalTask)).ok, true);
  const judged = fixture.judges.find(input => input.taskId === literalTask.taskId)!;
  assert.deepEqual(judged.redactedBodyPaths, ['$.items[0]["amount.secret"]']);
  assert.deepEqual(JSON.parse(judged.body!), { items: [{ amount: 5, "amount.secret": "[REDACTED]" }] });
  assert.deepEqual(fixture.writeBodies.at(-1), literalBody);
}
