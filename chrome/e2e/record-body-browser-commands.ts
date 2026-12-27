import { createServer } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HOOK_EVENT_RULES, HOOK_RECORDING_SYNC } from "../src/shared/network/page-hook-protocol.ts";
import type { PageHookApi } from "../src/shared/network/page-hook-protocol.ts";
import type { BrowserContext, Page } from "playwright";
import type { BrowserCommand } from "vitest/node";
import type { RecordedRequest, RecordingSession } from "../src/shared/recording/recording.ts";
import { extensionPage, readStore } from "./record-browser-commands.ts";
import { dropLocalMockSet, useLocalMockSet } from "./mock-local-set.ts";

export interface BodyScenarioResult {
  beforeClones: number;
  afterStopClones: number;
  keptLateHar: boolean;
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
    // 首屏 fetch / XHR 都立即响应，不能用服务端延迟掩盖状态握手竞态。
    response.end(body);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const ext = await extensionPage(context);
  const page = await context.newPage();
  let child: Page | undefined;
  let tabId = -1;
  let mockSetId = "";
  let mockTab: number | null = null;
  try {
    await ext.evaluate(() => chrome.storage.local.set({ "omem.cdpMode": "off" }));
    await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-record:discard" }));
    await page.goto(origin);
    await page.waitForFunction(() => Boolean((window as unknown as { __omemPageHook?: unknown }).__omemPageHook));
    tabId = await ext.evaluate(async target => (await chrome.tabs.query({})).find(tab => tab.url === target)?.id ?? -1, `${origin}/`);
    // 明确等录制关闭回包，再检查只留下诊断所需的一次 clone。
    await ext.evaluate(({ id, type }) => chrome.tabs.sendMessage(id, { type }), { id: tabId, type: HOOK_RECORDING_SYNC });
    await functions(page, "fetch", "/before");
    const beforeClones = await page.evaluate(() => (window as unknown as TestPage).cloneCount);
    const started = await ext.evaluate(id => chrome.runtime.sendMessage({ type: "omem-record:start", goal: "响应体测试", tabId: id }), tabId);
    if (!started.ok) throw new Error(JSON.stringify(started));
    await functions(page, "fetch", "/json");
    await functions(page, "xhr", "/xhr");
    await page.evaluate(() => (window as unknown as TestPage).readSse());
    const originalLargeLength = (await functions(page, "fetch", "/large")).length;
    const getRequests = () => readStore(ext, "requests") as Promise<RecordedRequest[]>;
    // 后台写库异步：等正文与 webRequest 的合并完成，再继续下一段时序。
    const waitRecord = async (path: string, body = true) => {
      let match: RecordedRequest | undefined;
      for (let i = 0; i < 100; i++) {
        match = (await getRequests()).find(r => new URL(r.url).pathname === path && (!body || (r.responseBody !== undefined && r.durationMs !== undefined)));
        if (match) return match;
        await page.waitForTimeout(50);
      }
      throw new Error(`请求${body ? "正文" : ""}没有入库：${path}；${JSON.stringify(await getRequests())}`);
    };
    const waitBody = (path: string) => waitRecord(path);
    const json = await waitBody("/json"), xhr = await waitBody("/xhr"), big = await waitBody("/large");
    const sse = await waitRecord("/sse", false);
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
    // DevTools 读完旧请求的响应体时可能已经接着录了。模拟这条迟到的 HAR 消息，检查真实后台与 IndexedDB。
    await ext.evaluate(async ({ id, origin }) => {
      const { session } = await chrome.runtime.sendMessage({ type: "omem-record:state" });
      await chrome.runtime.sendMessage({ type: "omem-record:har", tabId: id, entries: [
        { id: "dt-late", at: session.bodyStartedAt - 1, method: "GET", url: origin + "/stopped", type: "Fetch", source: "devtools", responseBody: "{}" }
      ] });
    }, { id: tabId, origin });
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
    // 版本发现和 stopped / running 都等事件；固定睡眠会在慢机器上错过版本或重启完成。
    const waitVersion = (predicate: (version: typeof versions[number]) => boolean, label: string, from = 0) =>
      new Promise<typeof versions[number]>((resolve, reject) => {
        const check = () => {
          const match = versions.slice(from).find(predicate);
          if (!match) return;
          clearTimeout(timer); cdp.off("ServiceWorker.workerVersionUpdated", check); resolve(match);
        };
        const timer = setTimeout(() => {
          cdp.off("ServiceWorker.workerVersionUpdated", check); reject(new Error(label));
        }, 5000);
        cdp.on("ServiceWorker.workerVersionUpdated", check);
        check();
      });
    const discovered = waitVersion(v => v.scriptURL === target.url && v.runningStatus === "running", "没有收到扩展 worker 版本");
    await cdp.send("ServiceWorker.enable");
    const version = await discovered;
    const stopped = waitVersion(v => v.versionId === version.versionId && v.runningStatus === "stopped", "worker 没有进入 stopped 状态", versions.length);
    await cdp.send("ServiceWorker.stopWorker", { versionId: version.versionId });
    await stopped;
    const restarted = waitVersion(v => v.versionId === version.versionId && v.runningStatus === "running", "worker 没有重新运行", versions.length);
    // 第一条页面请求直接唤醒 worker，不能先发状态消息替它完成恢复。
    await functions(page, "fetch", "/worker");
    await restarted;
    const workerBody = (await waitBody("/worker")).responseBody!;
    // Chrome 可复用同一版本的 targetId，以 stopped → running 的事件验证执行实例重启。
    const stoppedIndex = versions.findIndex(v => v.versionId === version.versionId && v.runningStatus === "stopped");
    const workerRestarted = stoppedIndex >= 0 && versions.slice(stoppedIndex + 1).some(v => v.versionId === version.versionId && v.runningStatus === "running");
    await cdp.detach();

    // 这个标签页选一个本地 Mock 集：两个接口透传后改（真实请求照发，正文换成 Mock 的），录制要记下页面实际看到的 Mock 响应。
    const patch = { path: null, amount: 900, token: "mock-secret" };
    mockSetId = await useLocalMockSet(ext, tabId, "127.0.0.1", [{ method: "GET", path: "/mock-fetch", patch }, { method: "GET", path: "/mock-xhr", patch }]);
    mockTab = tabId;
    // 新文档里的钩子要等桥从后台取到 Mock 集的编译结果：在页面最开始记下桥下发的配置，等到带着两个接口再发请求，
    // 不靠固定延迟，也不多发请求（录下的正文数要对得上）。
    await page.addInitScript((event) => {
      document.addEventListener(event, (e) => { (window as unknown as { __omemE2eRules?: string }).__omemE2eRules = (e as CustomEvent).detail; });
    }, HOOK_EVENT_RULES);
    await page.goto(`${origin}/?mock=1`);
    await page.waitForFunction(() => {
      const raw = (window as unknown as { __omemE2eRules?: string }).__omemE2eRules;
      return !!raw && (JSON.parse(raw).engine?.entries?.length ?? 0) >= 2;
    }, undefined, { timeout: 10_000 });
    const mockedFetch = await functions(page, "fetch", "/mock-fetch");
    const mockedXhr = await functions(page, "xhr", "/mock-xhr");
    const mocked = [await waitBody("/mock-fetch"), await waitBody("/mock-xhr")];
    await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-record:stop" }));
    const [session] = await readStore(ext, "session") as RecordingSession[];
    const all = await getRequests();
    const status = await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-net:get-cdp-status" }));
    const result: BodyScenarioResult = { beforeClones, afterStopClones, keptLateHar: all.some(r => r.url === origin + "/stopped"), json, xhr, sse, large: big, originalLargeLength, bodies: session.bodies ?? 0, requests: all.length,
      mockedFetch, mockedXhr, mocked, navigationBody, navigationBootstrapBody, navigationBootstrapXhrBody, childBootstrapBody, childBootstrapXhrBody, childBody, resumeBody, workerBody, workerRestarted, attachedTabs: status.attachedTabs.length, ...initiators };
    if (process.env.OMEM_ARTIFACTS) {
      const directory = join(process.env.OMEM_ARTIFACTS, "T2");
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "录制响应体样本.json"), JSON.stringify(result, null, 2));
    }
    return result;
  } finally {
    await ext.evaluate(() => chrome.runtime.sendMessage({ type: "omem-record:discard" })).catch(() => undefined);
    if (mockSetId && mockTab !== null) await dropLocalMockSet(ext, mockTab, mockSetId);
    await child?.close(); await page.close(); await ext.close();
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
  }
};

export const recordBodyBrowserCommands = { runRecordBodiesScenario };
