import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PageHookApi } from "../src/shared/page-hook-protocol.ts";
import type { BrowserContext, Page } from "playwright";
import type { BrowserCommand } from "vitest/node";
import type { RecordedRequest, RecordingSession } from "../src/shared/recording.ts";
import { extensionPage, readStore } from "./record-browser-commands.ts";

export interface BodyScenarioResult {
  beforeClones: number;
  afterStopClones: number;
  json: RecordedRequest;
  xhr: RecordedRequest;
  sse: RecordedRequest;
  large: RecordedRequest;
  originalLargeLength: number;
  bodies: number;
  requests: number;
  mockedFetch: string;
  mockedXhr: string;
  mocked: RecordedRequest[];
  navigationBody: string;
  navigationBootstrapBody: string;
  navigationBootstrapXhrBody: string;
  childBootstrapBody: string;
  childBootstrapXhrBody: string;
  childBody: string;
  resumeBody: string;
  workerBody: string;
  workerRestarted: boolean;
  attachedTabs: number;
  fetchInitiator: boolean;
  xhrInitiator: boolean;
}

type TestPage = { cloneCount: number; jsonFetch(path: string): Promise<string>; jsonXhr(path: string, type?: string): Promise<string>; readSse(): Promise<void> };
const functions = (page: Page, action: "fetch" | "xhr", path: string) => page.evaluate(({ action, path }) => {
  const test = window as unknown as TestPage;
  return action === "fetch" ? test.jsonFetch(path) : test.jsonXhr(path, "json");
}, { action, path });

/** 用真正的 HTTP 响应测 webRequest 与页面钩子，避免路由 mock 绕过扩展的请求观察。 */
const runRecordBodiesScenario: BrowserCommand<[], BodyScenarioResult> = async commandContext => {
  const { context } = commandContext as unknown as { context: BrowserContext };
  const html = await readFile(new URL("./record-body-fixture.html", import.meta.url), "utf8");
  const large = JSON.stringify({ list: "x".repeat(1024 * 1024), token: "fixture-secret" });
  const server = createServer((request, response) => {
    const path = new URL(request.url!, "http://example.test").pathname;
    response.setHeader("cache-control", "no-store");
    if (path === "/") { response.setHeader("content-type", "text/html"); response.end(html); return; }
    if (path === "/sse") {
      response.setHeader("content-type", "text/event-stream"); response.write("data: {\"ok\":true}\n\n");
      request.on("close", () => response.end()); return;
    }
    response.setHeader("content-type", "application/json");
    const body = path === "/large" ? large : JSON.stringify({ path, amount: 300, token: "fixture-secret" });
    // 首屏 XHR 在解析 HTML 时 send，响应稍后完成，让异步录制状态回包有机会赶在 loadend 前。
    if (path.endsWith("-xhr") && path.startsWith("/boot-")) setTimeout(() => response.end(body), 200);
    else response.end(body);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const ext = await extensionPage(context);
  const page = await context.newPage();
  let child: Page | undefined;
  try {
    await ext.evaluate(() => chrome.storage.local.set({ "omem.cdpMode": "off", "omem.mockRules": [], "omem.mockGroups": [] }));
    await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-record:discard" }));
    await page.goto(origin);
    await page.waitForFunction(() => Boolean((window as unknown as { __omemPageHook?: unknown }).__omemPageHook));
    await functions(page, "fetch", "/before");
    const beforeClones = await page.evaluate(() => (window as unknown as TestPage).cloneCount);
    const tabId = await ext.evaluate(async target => (await chrome.tabs.query({})).find(tab => tab.url === target)?.id ?? -1, `${origin}/`);
    const started = await ext.evaluate(id => chrome.runtime.sendMessage({ type: "omem-record:start", goal: "响应体测试", tabId: id }), tabId);
    if (!started.ok) throw new Error(JSON.stringify(started));
    await functions(page, "fetch", "/json");
    await functions(page, "xhr", "/xhr");
    await page.evaluate(() => (window as unknown as TestPage).readSse());
    const originalLargeLength = (await functions(page, "fetch", "/large")).length;
    const getRequests = () => readStore(ext, "requests") as Promise<RecordedRequest[]>;
    // 后台写库异步：等正文与 webRequest 的合并完成，再继续下一段时序。
    const waitBody = async (path: string) => {
      let match: RecordedRequest | undefined;
      for (let i = 0; i < 100; i++) {
        match = (await getRequests()).find(r => new URL(r.url).pathname === path && r.responseBody !== undefined);
        if (match) return match;
        await page.waitForTimeout(50);
      }
      throw new Error(`正文没有入库：${path}；${JSON.stringify(await getRequests())}`);
    };
    const json = await waitBody("/json"), xhr = await waitBody("/xhr"), big = await waitBody("/large");
    const sse = (await getRequests()).find(r => r.url.endsWith("/sse"))!;
    const initiators = await page.evaluate(origin => {
      const hook = (window as unknown as { __omemPageHook: PageHookApi }).__omemPageHook;
      return { fetchInitiator: !!hook.initiator(`GET ${origin}/json`)?.stack?.length, xhrInitiator: !!hook.initiator(`GET ${origin}/xhr`)?.stack?.length };
    }, origin);

    await page.goto(`${origin}/?navigation=1`);
    await functions(page, "fetch", "/navigation");
    const navigationBody = (await waitBody("/navigation")).responseBody!;
    const navigationBootstrapBody = (await waitBody("/boot-navigation")).responseBody!;
    const navigationBootstrapXhrBody = (await waitBody("/boot-navigation-xhr")).responseBody!;
    const popup = page.waitForEvent("popup"); await page.click("#new-tab"); child = await popup;
    await child.waitForLoadState();
    await functions(child, "fetch", "/child");
    const childBody = (await waitBody("/child")).responseBody!;
    const childBootstrapBody = (await waitBody("/boot-child")).responseBody!;
    const childBootstrapXhrBody = (await waitBody("/boot-child-xhr")).responseBody!;
    await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-record:stop" }));
    const clones = await page.evaluate(() => (window as unknown as TestPage).cloneCount);
    await functions(page, "fetch", "/stopped");
    const afterStopClones = await page.evaluate(before => (window as unknown as TestPage).cloneCount - before, clones);
    await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-record:resume" }));
    await functions(page, "fetch", "/resume");
    const resumeBody = (await waitBody("/resume")).responseBody!;

    // 测试驱动只停止扩展 worker，扩展本身不连接 debugger；下一条消息重新唤醒它。
    const cdp = await context.newCDPSession(ext);
    const targets = await cdp.send("Target.getTargets");
    const target = targets.targetInfos.find(t => t.type === "service_worker" && t.url.startsWith(ext.url().split("/popup.html")[0]));
    if (!target) throw new Error("没有找到扩展 worker");
    // ServiceWorker 域给出真正的运行状态，关闭调试目标未必终止执行。
    const versions: Array<{ versionId: string; scriptURL: string; runningStatus: string }> = [];
    cdp.on("ServiceWorker.workerVersionUpdated", event => versions.push(...event.versions));
    await cdp.send("ServiceWorker.enable");
    await page.waitForTimeout(200);
    const version = versions.find(v => v.scriptURL === target.url);
    if (!version) throw new Error("没有收到扩展 worker 版本");
    // Playwright 会附着 worker；停止要等明确的 stopped 事件，再用下一条消息唤醒。
    const stopped = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("worker 没有进入 stopped 状态")), 5000);
      cdp.on("ServiceWorker.workerVersionUpdated", event => {
        if (event.versions.some(v => v.versionId === version.versionId && v.runningStatus === "stopped")) {
          clearTimeout(timer); resolve();
        }
      });
    });
    await cdp.send("ServiceWorker.stopWorker", { versionId: version.versionId });
    await stopped;
    await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-record:state" }));
    await functions(page, "fetch", "/worker");
    const workerBody = (await waitBody("/worker")).responseBody!;
    // Chrome 可复用同一版本的 targetId，以 stopped → running 的事件验证执行实例重启。
    const stoppedIndex = versions.findIndex(v => v.versionId === version.versionId && v.runningStatus === "stopped");
    const workerRestarted = stoppedIndex >= 0 && versions.slice(stoppedIndex + 1).some(v => v.versionId === version.versionId && v.runningStatus === "running");
    await cdp.detach();

    await ext.evaluate(() => chrome.storage.local.set({
      "omem.mockGroups": [{ id: "default", name: "测试组", enabled: true, pageUrlContains: "", createdAt: 0, updatedAt: 0 }],
      "omem.mockRules": [{ id: "body-rule", groupId: "default", name: "替换正文", enabled: true, scope: "global", domain: "", matcherQuery: "url:/mock", method: "GET", url: "", action: "replace-body", responseHeaders: [], responseBody: '{"amount":900,"token":"mock-secret"}', script: "", createdAt: 0, updatedAt: 0 }]
    }));
    // 明确等桥已下发规则，而不是靠固定延迟猜状态。
    await page.goto(`${origin}/?mock=1`);
    const mockedFetch = await functions(page, "fetch", "/mock-fetch");
    const mockedXhr = await functions(page, "xhr", "/mock-xhr");
    const mocked = [await waitBody("/mock-fetch"), await waitBody("/mock-xhr")];
    await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-record:stop" }));
    const [session] = await readStore(ext, "session") as RecordingSession[];
    const all = await getRequests();
    const status = await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-net:get-cdp-status" }));
    const result: BodyScenarioResult = { beforeClones, afterStopClones, json, xhr, sse, large: big, originalLargeLength, bodies: session.bodies ?? 0, requests: all.length,
      mockedFetch, mockedXhr, mocked, navigationBody, navigationBootstrapBody, navigationBootstrapXhrBody, childBootstrapBody, childBootstrapXhrBody, childBody, resumeBody, workerBody, workerRestarted, attachedTabs: status.attachedTabs.length, ...initiators };
    if (process.env.OMEM_ARTIFACTS) {
      const directory = join(process.env.OMEM_ARTIFACTS, "T3");
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "录制响应体样本.json"), JSON.stringify(result, null, 2));
    }
    return result;
  } finally {
    await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-record:discard" })).catch(() => undefined);
    await ext.evaluate(() => chrome.storage.local.remove(["omem.mockRules", "omem.mockGroups"])).catch(() => undefined);
    await child?.close(); await page.close(); await ext.close();
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
  }
};

export const recordBodyBrowserCommands = { runRecordBodiesScenario };
