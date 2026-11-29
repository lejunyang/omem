import { chromium, type LaunchOptions } from "playwright";
import type { BrowserCommand } from "vitest/node";

/** 通道用例有后台任务、journal 和 IndexedDB；每条命令用临时 profile，收尾整体关闭，避免恢复 storage 的异步监听串到下一条。 */
export function isolateBridgeCommands<T extends Record<string, BrowserCommand<any, any>>>(commands: T, launchOptions: LaunchOptions): T {
  return Object.fromEntries(Object.entries(commands).map(([name, command]) => [name, async (ctx: Parameters<BrowserCommand>[0], ...args: unknown[]) => {
    // 空路径由 Playwright 创建和删除临时资料目录；与 Vitest 主浏览器采用同一套扩展与启动参数。
    const context = await chromium.launchPersistentContext("", launchOptions);
    try {
      const worker = context.serviceWorkers().find(w => w.url().endsWith("/assets/background.js")) ?? await context.waitForEvent("serviceworker");
      const ready = await context.newPage();
      try {
        await ready.goto(`chrome-extension://${new URL(worker.url()).host}/test-page.html`);
        // 首次启动还没有持久注册脚本。沿用后台的注册完成确认，避免在 XHR 实例创建后才补注入钩子。
        await ready.evaluate(() => chrome.runtime.sendMessage({ type: "omem-net:get-cdp-status" }));
      } finally { await ready.close(); }
      return await command({ ...ctx, context } as typeof ctx, ...args);
    }
    finally { await context.close(); }
  }])) as T;
}
