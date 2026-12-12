import assert from "node:assert/strict";
import type { BrowserContext } from "playwright";
import type { BrowserCommand } from "vitest/node";
import type { DiagnosticResponse } from "../src/shared/diagnostics/diagnostic-messages.ts";

export interface DiagnosticScenario {
  errors: number; requests: number; late: boolean; screenshot: boolean; snippet: boolean; storageKeys: string[];
  leaked: boolean; logged: boolean; consoleResult?: string; restored: boolean; status?: number;
}

async function waitFor(test: () => Promise<boolean>, description: string) {
  const deadline = Date.now() + 8000;
  while (!await test()) {
    if (Date.now() >= deadline) throw new Error(description);
    await new Promise(resolve => setTimeout(resolve, 60));
  }
}

const runDiagnosticScenario: BrowserCommand<[string], DiagnosticScenario> = async (command, origin) => {
  const { context } = command as unknown as { context: BrowserContext };
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  const ext = await context.newPage();
  const page = await context.newPage();
  try {
    await ext.goto("chrome-extension://" + new URL(worker.url()).host + "/popup.html");
    await ext.evaluate(async () => chrome.storage.local.set({ "omem.diagnostic.console": true }));
    await waitFor(() => ext.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).some(s => s.js?.includes("inject/runtime-console.js"))), "console 包装脚本未注册");
    // 使用真实 HTTP 404；Vite 会把未知的页面地址回退为 HTML。
    await page.route("**/diagnostic-missing.json?*", route => route.fulfill({ status: 404, body: "missing" }));
    await page.goto(origin + "/e2e/diagnostic-fixture.html");
    const tabId = await ext.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url)!.id!, page.url());
    const msg = (type: string): Promise<DiagnosticResponse> => ext.evaluate(([type, tabId]) => chrome.runtime.sendMessage({ type, tabId }), [type, tabId] as const);
    await page.bringToFront();
    const consoleEvent = page.waitForEvent("console", entry => entry.type() === "error" && entry.text().includes("诊断样例 console"));
    await page.click("#trigger");
    const logged = (await consoleEvent).text().includes("private-value");
    await waitFor(() => ext.evaluate(async id => {
      const r = await chrome.runtime.sendMessage({ type: "omem-diag:summary", tabId: id });
      return r.summary?.failedRequestCount >= 1 && r.summary.errorCount >= 2;
    }, tabId), "没有收到异常或 404");
    const response = await msg("omem-diag:snapshot");
    if (!response.ok || !response.snapshot) throw new Error(JSON.stringify(response));
    const { diagnostic, screenshot } = response.snapshot;
    const { errorCount: errors, failedRequestCount: requests, late } = response.summary;
    const status = diagnostic.failedRequests.find(r => r.url.includes("diagnostic-missing"))?.status;
    // 确认合并写落盘后停止 worker，然后由扩展消息唤醒；持久 profile 只属于本测试进程。
    await waitFor(() => ext.evaluate(async ([id, requests]) => (await chrome.storage.session.get("omem.diagnostic.requests." + id))["omem.diagnostic.requests." + id]?.requests?.length === requests, [tabId, requests] as const), "失败请求没有写入会话存储");
    const cdp = await context.newCDPSession(ext);
    const { targetInfos } = await cdp.send("Target.getTargets");
    const target = targetInfos.find(t => t.type === "service_worker" && t.url === worker.url())!;
    const oldOrigin = await worker.evaluate(() => performance.timeOrigin);
    await cdp.send("Target.closeTarget", { targetId: target.targetId });
    await waitFor(() => ext.evaluate(async () => (await chrome.runtime.getContexts({ contextTypes: ["BACKGROUND" as chrome.runtime.ContextType] })).length === 0), "worker 仍在运行");
    const restarted = await msg("omem-diag:snapshot");
    const newOrigin = await worker.evaluate(() => performance.timeOrigin);
    assert.notEqual(newOrigin, oldOrigin, "worker 没有重新启动");
    if (!restarted.ok || !restarted.snapshot) throw new Error("唤醒后无法取快照");
    assert.deepEqual(restarted.snapshot.diagnostic.failedRequests, diagnostic.failedRequests);
    return {
      errors, requests, late, screenshot: Boolean(screenshot?.startsWith("data:image/")), status, storageKeys: diagnostic.storageKeys.local,
      snippet: diagnostic.errors.some(e => e.snippet?.includes('throw new Error("诊断样例异常")')),
      leaked: /private-value|only-the-key-may-travel/.test(JSON.stringify(diagnostic)),
      logged, consoleResult: await page.getAttribute("body", "data-console-result") ?? undefined,
      restored: true
    };
  } finally {
    await ext.evaluate(() => chrome.storage.local.remove("omem.diagnostic.console")).catch(() => undefined);
    await page.close(); await ext.close();
  }
};
export const diagnosticBrowserCommands = { runDiagnosticScenario };
