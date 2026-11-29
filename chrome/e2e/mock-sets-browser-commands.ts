import { createServer } from "node:http";
import type { BrowserContext } from "playwright";
import type { BrowserCommand } from "vitest/node";
import { startOmem, connectSidepanel } from "./omem-browser-commands.ts";
import { extensionPage, readStore } from "./record-browser-commands.ts";
import type { MockContent } from "../src/shared/mock-set.ts";
import { HOOK_EVENT_SCRIPT, HOOK_EVENT_SCRIPT_RESULT } from "../src/shared/page-hook-protocol.ts";
import type { MockMutation } from "../src/shared/mock-messages.ts";

const content: MockContent = {
  interfaces: [{ id: "items", label: "列表", match: { method: "GET", path: "/api/items" }, variants: [
    { id: "real", label: "放行", passthrough: true }, { id: "empty", label: "空", body: [] },
    { id: "patch", label: "改字段", patch: { n: 6 } }, { id: "slow", label: "慢", body: "slow", delayMs: 120 },
    { id: "script", label: "脚本", script: 'return { ...response, body: "scripted" }' },
    { id: "off", label: "断网", fail: true }, { id: "after", label: "提交后", body: { id: "{{chosen}}" } },
  ] }, { id: "submit", label: "提交", match: { method: "POST", path: "/api/submit" }, variants: [
    { id: "ok", label: "成功", body: {}, delayMs: 250 },
    { id: "async", label: "异步提交", script: 'await new Promise(r => setTimeout(r, 750)); return { ...response, body: "finished" };' },
  ] }],
  dimensions: [], switches: [{ id: "empty", label: "空", variants: { items: "empty" } }],
  scenes: [{ id: "none", label: "没有订单", switches: ["empty"] }],
  flows: [{ id: "order", label: "订单", initial: "start", states: [
    { id: "start", on: ["ok", "async"].map(variant => ({ interface: "submit", variant, goto: "done", remember: { chosen: "$.id" } })) },
    { id: "done", variants: { items: "after" } },
  ] }],
};

const runMockSets: BrowserCommand<[boolean], string[]> = async (ctx, cdp) => {
  const { context } = ctx as unknown as { context: BrowserContext };
  const host = await startOmem();
  const server = createServer((req, res) => {
    res.setHeader("cache-control", "no-store");
    if (req.url?.endsWith("?plain")) { res.setHeader("content-type", "text/plain"); res.end("upstream text"); }
    else if (req.url?.endsWith("?broken")) { req.socket.destroy(); }
    else if (req.url?.startsWith("/api/")) { res.setHeader("content-type", "application/json"); res.end('{"real":true,"n":2}'); }
    else { res.setHeader("content-type", "text/html"); res.end("<!doctype html><title>Mock 测试</title>"); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const url = "http://127.0.0.1:" + address.port + "/orders";
  const ext = await extensionPage(context);
  const page = await context.newPage();
  const side = await context.newPage();
  const results: string[] = [];
  try {
    const reply = await fetch(host.url + "/api/mocks", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "订单", space: "personal", sites: [{ host: "127.0.0.1", pathPrefix: "/orders" }], content }) });
    if (!reply.ok) throw new Error("创建测试集失败 " + await reply.text());
    const { id } = await reply.json();
    await connectSidepanel(context, side, new URL(ext.url()).host, host.url);
    await ext.evaluate(mode => chrome.storage.local.set({ "omem.cdpMode": mode, "omem.mockRules": [] }), cdp ? "on" : "off");
    await page.goto(url);
    const tabId = await ext.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url)!.id!, url);
    async function command(op: string, args: object = {}) {
      const response = await ext.evaluate(m => chrome.runtime.sendMessage(m), { ...args, type: "omem-mock:command", tabId, op });
      if (!response?.ok) throw new Error(op + ": " + JSON.stringify(response));
      return response.value;
    }
    const change = (mutation: MockMutation) => command("change", { mutation });
    const override = (value: string | null) => change({ kind: "override", setId: id, id: "items", value });
    const items = () => page.evaluate(async () => (await fetch("/api/items")).text());
    if (!(await command("state")).sets.some((s: { id: string }) => s.id === id)) throw new Error("未同步站点集");
    await change({ kind: "scene", id: "none", setId: id });
    await command("sampling", { enabled: true });
    await ext.evaluate(tabId => chrome.runtime.sendMessage({ type: "omem-record:start", tabId, goal: "订单响应" }), tabId);
    await page.evaluate(async () => (await fetch("/api/real")).text());
    results.push(await items());
    await override("patch");
    const patchAt = Date.now();
    results.push(await page.evaluate(async () => (await fetch("/api/items?case=har")).text()));
    // 面板从 HAR 读到补丁前的正文，用它实际发送的消息补交同一请求。
    await ext.evaluate(async ({ tabId, url, at }) => chrome.runtime.sendMessage({ type: "omem-record:har", tabId, entries: [{
      id: "har-patch", tabId, at, method: "GET", url, type: "Fetch", source: "devtools",
      responseBody: '{"real":true,"n":2}', status: 200,
    }] }), { tabId, url: new URL("/api/items?case=har", url).href, at: patchAt });
    const plain = await page.evaluate(async () => (await fetch("/api/items?plain")).text());
    const broken = await page.evaluate(() => fetch("/api/items?broken").then(() => false, () => true));
    if (plain !== "upstream text" || !broken) throw new Error("补丁失败改变了原始响应或错误");
    const misses = await command("hits") as { patchMiss: boolean; returned: boolean }[];
    if (!misses.some(h => h.patchMiss && h.returned) || !misses.some(h => h.patchMiss && !h.returned)) throw new Error("补丁失败未记入命中");
    await override("script");
    if (await items() !== "scripted") throw new Error("脚本未在沙箱执行");
    await override("slow");
    const at = Date.now();
    if (await items() !== "slow" || Date.now() - at < 100) throw new Error("延迟未生效");
    await override("off");
    results.push(await page.evaluate(async () => { try { await fetch("/api/items"); return "load"; } catch { return "reject"; } }));
    results.push(await page.evaluate(() => new Promise<string>(resolve => {
      const xhr = new XMLHttpRequest(); xhr.open("GET", "/api/items"); xhr.onerror = () => resolve("error:" + xhr.status); xhr.onload = () => resolve("load"); xhr.send();
    })));
    await override(null);
    // 用真实页面的取消和超时打断会 remember 的变体，再用成功请求作对照。
    const cancelled = await page.evaluate(async () => {
      const init = { method: "POST", body: '{"id":17}' };
      const request = new AbortController();
      const fetchResult = fetch(new Request(new URL("/api/submit?cancel=fetch", location.href), { ...init, signal: request.signal }))
        .then(() => "load", error => error.name);
      setTimeout(() => request.abort(), 30);
      const preAborted = fetch("/api/submit?cancel=before", { ...init, signal: AbortSignal.abort() }).then(() => "load", error => error.name);
      function stopXhr(mode: "abort" | "timeout") {
        return new Promise<string>(resolve => {
          const xhr = new XMLHttpRequest();
          xhr.open("POST", "/api/submit?cancel=" + mode);
          for (const event of ["abort", "timeout", "load", "error"]) {
            xhr.addEventListener(event, () => resolve(event + ":" + xhr.status));
          }
          if (mode === "timeout") xhr.timeout = 40;
          xhr.send(init.body);
          if (mode === "abort") setTimeout(() => xhr.abort(), 30);
        });
      }
      return Promise.all([fetchResult, preAborted, stopXhr("abort"), stopXhr("timeout")]);
    });
    if (cancelled.join() !== "AbortError,AbortError,abort:0,timeout:0") throw new Error("取消或超时事件不符 " + cancelled);
    await page.waitForTimeout(350);
    if (!cdp) {
      await change({ kind: "override", setId: id, id: "submit", value: "async" });
      // 桥发出脚本请求意味着上游正文已读完，用同一请求的实际回包核对取消顺序。
      const order = await page.evaluate(async ([start, finish]) => {
        const events: string[] = [];
        const controller = new AbortController();
        const reason = new Error("结束本次试用");
        const lateReply = new Promise<void>(resolve => {
          document.addEventListener(start, event => {
            const request = JSON.parse((event as CustomEvent).detail);
            const onReply = (event: Event) => {
              const reply = JSON.parse((event as CustomEvent).detail);
              if (reply.id !== request.id) return;
              document.removeEventListener(finish, onReply);
              events.push(reply.ok ? reply.result.body : "script-error");
              resolve();
            };
            document.addEventListener(finish, onReply);
            setTimeout(() => controller.abort(reason), 20);
          }, { once: true });
        });
        await fetch("/api/submit?cancel=script", { method: "POST", body: '{"id":27}', signal: controller.signal })
          .then(() => events.push("load"), error => events.push(error === reason ? "aborted" : "wrong-reason"));
        await lateReply;
        return events.join(",");
      }, [HOOK_EVENT_SCRIPT, HOOK_EVENT_SCRIPT_RESULT]);
      if (order !== "aborted,finished") throw new Error("脚本执行期间取消 fetch 的顺序不符 " + order);
      const hits = (await command("hits") as { url: string; returned: boolean }[]).filter(h => h.url.endsWith("?cancel=script"));
      if (hits.length !== 1 || hits[0].returned) throw new Error("迟到脚本回包改变了取消命中");
      await change({ kind: "override", setId: id, id: "submit", value: null });
    }
    const afterCancel = await command("state");
    const cancelHits = (await command("hits") as { url: string; returned: boolean }[]).filter(h => h.url.includes("cancel="));
    if (!cancelHits.length || cancelHits.some(h => h.returned) || afterCancel.state.selections[id]?.flows.order === "done" || afterCancel.state.remembered[id]?.chosen !== undefined) {
      throw new Error("取消后延迟变体仍推进流程 " + JSON.stringify(cancelHits));
    }
    await page.evaluate(async () => { await fetch("/api/submit", { method: "POST", body: '{"id":42}' }); });
    results.push(await items());
    await override("empty");
    await page.reload();
    results.push(await items());
    await change({ kind: "inherit", value: false });
    const link: string = await command("link");
    const replay = await context.newPage();
    try {
      await replay.goto(link);
      await replay.waitForFunction(() => !new URL(location.href).searchParams.has("__omem_mock"));
      const newTab = await ext.evaluate(async target => (await chrome.tabs.query({})).find(t => t.url === target.url && t.id !== target.tabId)?.id, { url, tabId });
      if (!newTab) throw new Error("复现页未打开");
      const getState = () => ext.evaluate(tabId => chrome.runtime.sendMessage({ type: "omem-mock:command", op: "state", tabId }), newTab);
      await replay.evaluate(() => document.dispatchEvent(new CustomEvent("mock-control:ready", { detail: JSON.stringify({
        protocol: "1", runtime: "demo", version: "2", enabled: true,
      }) })));
      let last;
      for (let i = 0; i < 50; ++i) {
        last = await getState();
        if (last?.value?.state?.runtime?.runtime === "demo" && last.value.state.setIds.includes(id)) break;
        await replay.waitForTimeout(50);
      }
      if (!last?.value?.state?.setIds.includes(id) || !last?.value?.state?.runtime) throw new Error("复现或项目运行时探测失败 " + last?.value?.state?.notice);
      if (await replay.evaluate(async () => (await fetch("/api/items")).text()) !== "[]") throw new Error("复现内容不符");
    } finally { await replay.close(); }
    const samples = await command("samples");
    if (!samples.some((s: {path: string}) => s.path === "/api/real") || samples.some((s: {responseBody?: string}) => s.responseBody === "[]") || !(await command("hits")).length) throw new Error("未收到样本或命中记录");
    const records = await readStore(ext, "requests") as { url: string; source: string; partners?: { devtools?: string }; responseMocked?: boolean; responseBody?: string }[];
    const patched = records.filter(r => r.url.endsWith("/api/items?case=har"));
    if (patched.length !== 1 || patched[0].partners?.devtools !== "har-patch" || patched[0].source !== "hook" || !patched[0].responseMocked || patched[0].responseBody !== results[1]) {
      throw new Error("录制和页面收到的补丁结果不一致 " + JSON.stringify(patched));
    }
    if (!records.some(r => r.responseMocked && r.responseBody === "[]")) throw new Error("录制缺少页面看到的 Mock 正文");
    await change({ kind: "enabled", value: false });
    results.push(await items());
    return results;
  } finally {
    await ext.evaluate(async () => {
      await chrome.runtime.sendMessage({ type: "omem-record:discard" });
      await chrome.storage.local.remove(["omem.connections", "omem.connection.active", "omem.cdpMode"]);
    }).catch(() => undefined);
    await Promise.all([page.close(), side.close(), ext.close()]);
    host.stop();
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
  }
};
export const mockSetsBrowserCommands = { runMockSets };
