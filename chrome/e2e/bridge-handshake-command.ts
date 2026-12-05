import assert from "node:assert/strict";
import type { BrowserCommand } from "vitest/node";
import type { BrowserContext } from "playwright";
import { startBridgeFixture } from "./bridge-fixture.ts";

/** 隔离测试浏览器加载真实钩子；空连接和服务离线都不影响无租约页面保存。 */
const runBridgeManualHandshake: BrowserCommand<[], void> = async ctx => {
  const { context } = ctx as unknown as { context: BrowserContext };
  const fixture = await startBridgeFixture();
  const worker = context.serviceWorkers().find(w => w.url().endsWith("/assets/background.js")) ?? await context.waitForEvent("serviceworker");
  const ext = await context.newPage(); const page = await context.newPage();
  try {
    await ext.goto(`chrome-extension://${new URL(worker.url()).host}/test-page.html`);
    // 只有 Chrome 的站点授权，助手名单和连接都为空，也没有录制、Mock 或面板任务。
    await ext.evaluate(() => chrome.storage.local.remove(["omem.connections", "omem.connection.active", "omem.assistant.sites"]));
    await page.goto(fixture.origin);
    const put = () => page.evaluate(async () => {
      const response = await fetch("/write/manual", { method: "PUT", body: '{"value":1}' });
      return response.status;
    });
    assert.equal(await put(), 200);
    assert.deepEqual(fixture.writes, ["/write/manual"]); assert.equal(fixture.judges.length, 0);
    // 同一页面配置一个不可达的 omem；它不参与无租约的握手结果。
    await ext.evaluate(() => chrome.storage.local.set({
      "omem.connections": [{ id: "offline", name: "离线测试", url: "http://127.0.0.1:1", token: "om_fixture", kind: "local", createdAt: 1 }],
      "omem.connection.active": "offline", "omem.assistant.sites": ["127.0.0.1"],
    }));
    await page.reload();
    assert.equal(await put(), 200); assert.equal(fixture.judges.length, 0);
    const status = await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-net:get-cdp-status" }));
    assert.equal(status.mode, "off"); assert.deepEqual(status.attachedTabs, []);
  } finally { await page.close(); await ext.close(); await fixture.close(); }
};
export const bridgeHandshakeCommands = { runBridgeManualHandshake };
