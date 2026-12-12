import type { BrowserContext } from "playwright";
import type { BrowserCommand } from "vitest/node";
import { DIAGNOSTIC_CONSOLE_STORAGE_KEY } from "../src/shared/diagnostics/diagnostic-console";

export const runDiagnosticBufferScenario: BrowserCommand<[string]> = async (commandContext, origin) => {
  const { context } = commandContext as unknown as { context: BrowserContext };
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  const page = await context.newPage();
  const url = origin + "/diagnostic-fixture.html";
  await page.route(url, route => route.fulfill({ contentType: "text/html", body: `
    <script>console.warn("first-script"); throw new Error("startup");</script>
    <script>Promise.reject(new Error("rejected"));</script>
    <link rel="stylesheet" href="missing-diagnostic.css">
    <img src="missing-diagnostic.png"><script src="missing-diagnostic.js"></script>` }));
  await page.route("**/missing-diagnostic.*", route => route.fulfill({ status: 404, body: "" }));
  const key = DIAGNOSTIC_CONSOLE_STORAGE_KEY;
  try {
    await worker.evaluate(key => chrome.storage.local.remove(key), key);
    await waitForRegistration(false);
    await page.goto(url);
    const read = () => JSON.parse(window.__omemRuntimeBuffer!.dump()).errors;
    await page.waitForFunction(() => JSON.parse(window.__omemRuntimeBuffer!.dump()).errors.length >= 5);
    const startup = await page.evaluate(read);
    const native = await page.evaluateHandle(() => console.warn);
    await worker.evaluate(key => chrome.storage.local.set({ [key]: true }), key);
    await page.waitForFunction(original => console.warn !== original, native);
    const data = await page.evaluate(() => {
      for (let i = 0; i < 55; i++) {
        console.error("console " + i);
        window.dispatchEvent(new ErrorEvent("error", { message: "error " + i }));
      }
      const cycle: Record<string, unknown> = { id: 42 };
      cycle.self = cycle;
      Object.defineProperty(cycle, "unsafe", { enumerable: true, get() { throw new Error("读取了 getter"); } });
      const button = document.createElement("button");
      button.textContent = "节点正文";
      console.warn(button, new Error("参数中的异常"), cycle, 10n, "x".repeat(4000));
      return { late: window.__omemRuntimeBuffer!.late, raw: window.__omemRuntimeBuffer!.dump() };
    });
    // 新文档要在页面首个 console 调用前就完成包装。
    await waitForRegistration(true);
    await page.reload();
    const reloaded = await page.evaluate(read);
    await worker.evaluate(key => chrome.storage.local.remove(key), key);
    await page.waitForFunction(() => console.warn.toString().includes("[native code]"));
    await waitForRegistration(false);

    // 暂时撤下自动注册，让下一份文档走后台现注入所用的两个文件。
    await worker.evaluate(() => chrome.scripting.unregisterContentScripts({ ids: ["omem-runtime-buffer", "omem-diagnostic-bridge"] }));
    await page.reload();
    const late = await worker.evaluate(async url => {
      const tab = (await chrome.tabs.query({})).find(t => t.url === url)!;
      const target = { tabId: tab.id! };
      const inject = () => chrome.scripting.executeScript({ target, world: "MAIN", files: ["inject/runtime-buffer-late.js"] });
      await chrome.scripting.executeScript({ target, world: "ISOLATED", files: ["inject/diagnostic-bridge.js"] });
      await inject();
      await inject();
      const notice = new Promise(resolve => {
        const receive = (message: { type: string }, sender: chrome.runtime.MessageSender) => {
          if (sender.tab?.id !== tab.id || message.type !== "omem-diag:page-changed") return;
          chrome.runtime.onMessage.removeListener(receive);
          resolve(message);
        };
        chrome.runtime.onMessage.addListener(receive);
      });
      const [result] = await chrome.scripting.executeScript({ target, world: "MAIN", func: () => {
        window.dispatchEvent(new ErrorEvent("error", { message: "after injection" }));
        return { late: window.__omemRuntimeBuffer!.late, dump: window.__omemRuntimeBuffer!.dump() };
      } });
      return { ...result.result, notice: await notice };
    }, url);
    return { startup, data, reloaded, late };
  } finally {
    // 触发同一条后台设置监听，恢复后续用例的默认注册。
    await worker.evaluate(async key => {
      await chrome.storage.local.set({ [key]: true });
      await chrome.storage.local.remove(key);
    }, key);
    await waitForRegistration(false);
    await page.close();
  }

  async function waitForRegistration(enabled: boolean) {
    await worker.evaluate(async wanted => {
      for (let i = 0; i < 100; i++) {
        const [script] = await chrome.scripting.getRegisteredContentScripts({ ids: ["omem-runtime-buffer"] });
        if (script?.js?.includes("inject/runtime-console.js") === wanted) return;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw new Error("诊断脚本的 console 设置没有更新");
    }, enabled);
  }
};
