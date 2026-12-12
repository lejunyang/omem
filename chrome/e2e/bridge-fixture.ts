import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import { randomUUID } from "node:crypto";
import type { BrowserCancel, BrowserResult, BrowserTask, JudgeInput } from "../src/shared/bridge/bridge-protocol.ts";
import type { TabSnapshot } from "../src/shared/tabs/tab-tidy.ts";

export const bridgeHtml = `<!doctype html><html><head><meta charset="utf-8"><title>项目 A 操作页</title></head><body>
<h1>项目 A</h1><p id="text">订单列表</p><input id="controlled" aria-label="订单号"><output id="controlled-result"></output>
<button id="show" onclick="document.querySelector('#later').hidden=false">显示详情</button><p id="later" hidden>详情已加载</p>
<button class="same">重复</button><button class="same">重复</button>
<button id="allow" onclick="window.write('allow')">允许提交</button><button id="deny" onclick="window.write('deny')">拒绝提交</button>
<button id="pending" onclick="window.write('pending')">等待批准</button><button id="timeout" onclick="window.write('timeout')">等到超时</button>
<button id="offline" onclick="window.write('offline')">断线提交</button><button id="xhr" onclick="xhr()">XHR提交</button>
<form id="form" action="/form" method="post"><input name="value" value="one"><button type="submit">原生提交</button></form>
<div id="login"></div><script>
window.writes=[]; window.errors=[];
window.write=async function(kind){try { const r=await fetch('/write/'+kind,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({value:1,token:'private'})}); window.writes.push(await r.json()); } catch(e){window.errors.push(e.message)} };
window.xhr=function(kind='allow'){const x=new XMLHttpRequest();x.open('POST','/write/'+kind);x.setRequestHeader('content-type','application/json');x.onload=()=>window.writes.push(JSON.parse(x.responseText));x.onerror=()=>window.errors.push('xhr error');x.send(JSON.stringify({value:2}))};
const input=document.querySelector('#controlled');let tracked='';const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
Object.defineProperty(input,'value',{get(){return Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').get.call(this)},set(v){tracked=v;setter.call(this,v)}});
input.addEventListener('input',()=>{if(input.value!==tracked){tracked=input.value;document.querySelector('#controlled-result').textContent=tracked}});
</script></body></html>`;
async function jsonBody(req: IncomingMessage, allowText = false) {
  const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString() || "{}";
  try { return JSON.parse(text); } catch (error) { if (allowText) return text; throw error; }
}
export async function startBridgeFixture(options: { mockUnavailable?: boolean; delayMs?: number; pageDelayMs?: number; pageTitleDelayMs?: number; redirectDelayMs?: number; writeDelayMs?: number; concurrentWrites?: boolean; redirectMock?: boolean; holdWrites?: boolean } = {}) {
  const approvals = new EventEmitter();
  const queue: (BrowserTask | BrowserCancel)[] = [];
  const results = new Map<string, BrowserResult>();
  const tabPlans: { snapshot: TabSnapshot; instruction?: string; browser?: string }[] = [];
  const judges: JudgeInput[] = [];
  const hellos: unknown[] = [];
  const writes: string[] = [];
  const writeBodies: unknown[] = [];
  /** 上传步骤的一次性地址（照 omem 的 browser-files.ts）：令牌 → 内容；取一次就删，记下来的请求头给测试核对令牌。 */
  const files = new Map<string, { body: string; type: string; browser: string }>();
  const fileFetches: { token: string; authorization?: string; browser?: string | null }[] = [];
  const writeHeaders: IncomingMessage["headers"][] = [];
  const events: string[] = [];
  const writeResults: { path: string; taskIds: string[] }[] = [];
  const redirectResults: { path: string; taskIds: string[] }[] = [];
  const loginVisits: string[] = [];
  const asks = new Map<string, { approved?: boolean; expired?: boolean; input: JudgeInput }>();
  const mockSet = { id: "bridge-mock", name: "测试写响应", space: "personal", revision: 1,
    sites: [{ host: "127.0.0.1" }], repo: null, scenes: [], updatedBy: "owner", updatedAt: new Date().toISOString(),
    content: { interfaces: [{ id: "write", label: "写请求", match: { method: "POST", path: "/write/:kind" },
      variants: [{ id: "real", label: "真实", passthrough: true, delayMs: options.delayMs }, { id: "patched", label: "透传后改", delayMs: options.delayMs, patch: { patched: true } }, { id: "mocked", label: "替换", body: { mocked: true, token: "secret" } }] }], dimensions: [], switches: [], flows: [], scenes: [] } };
  if (options.concurrentWrites) mockSet.content.interfaces = ["SaveOrder", "SaveNote"].map((operationName, i) => ({
    id: operationName, label: operationName, match: { method: "POST", path: "/write/pending", operationName },
    variants: [{ id: "patched", label: "透传后改", delayMs: i === 0 ? 1800 : 6000, patch: { patched: true } }],
  }));
  if (options.redirectMock) mockSet.content.interfaces = [{
    id: "redirect", label: "跳转透传", match: { method: "POST", path: "/redirect/:status" },
    variants: [{ id: "real", label: "真实", passthrough: true, delayMs: options.delayMs }],
  }];
  let origin = "";
  let disconnected = false;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost");
    const json = (value: unknown, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    try {
      if (url.pathname === "/login-redirect") { res.writeHead(302, { location: origin.replace("127.0.0.1", "login.localhost") + "/external-login" }); return res.end(); }
      if (url.pathname === "/external-login") { loginVisits.push(url.pathname); return res.end("login"); }
      if (/^\/redirect\/(307|308)$/.test(url.pathname)) {
        writes.push(url.pathname);
        if (options.redirectDelayMs) await new Promise(r => setTimeout(r, options.redirectDelayMs));
        if (res.destroyed) return;
        redirectResults.push({ path: url.pathname, taskIds: [...results.keys()] });
        res.writeHead(Number(url.pathname.split("/")[2]), { location: "/write/redirected" }); return res.end();
      }
      if (url.pathname === "/initialize") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        return res.end(`<!doctype html><html><head><meta charset="utf-8"><title>项目 A 初始化页</title><script>
          window.order=[]; window.errors=[];
          for (const [type, delay] of [['omem:gate-state', ${url.searchParams.get("order") === "rules-first" ? 250 : 50}], ['omem:hook-rules', ${url.searchParams.get("order") === "rules-first" ? 50 : 250}]]) {
            let released=false;
            window.addEventListener(type, event=>{
              if (released || (type==='omem:gate-state' && !JSON.parse(event.detail).documentId)) return;
              event.stopImmediatePropagation();event.stopPropagation();const detail=event.detail;
              setTimeout(()=>{released=true;window.order.push(type);document.dispatchEvent(new CustomEvent(type,{detail}))},delay);
            },true);
          }
          window.order.push('post-start');
          fetch('/write/initial',{method:'POST',headers:{'content-type':'application/json'},body:'{"value":1}'})
            .then(r=>r.json()).then(()=>{const el=document.createElement('p');el.id='initialized';el.textContent='初始化完成';document.body.append(el)})
            .catch(e=>window.errors.push(e.message));
        </script></head><body><h1>项目 A 初始化</h1></body></html>`);
      }
      if (url.pathname === "/save-status") return json({ saved: writes.includes("/write/pending") });
      if (["/", "/page", "/form", "/list"].includes(url.pathname) || url.pathname.startsWith("/page/")) {
        if (req.method === "POST") writes.push(url.pathname);
        if (options.pageDelayMs) await new Promise(resolve => setTimeout(resolve, options.pageDelayMs));
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        if (options.pageTitleDelayMs) {
          // 首段足以提交地址，但标题稍后才到，覆盖流式响应被过早休眠的情况。
          const titleAt = bridgeHtml.indexOf("<title>");
          res.write(bridgeHtml.slice(0, titleAt) + " ".repeat(1024));
          await new Promise(resolve => setTimeout(resolve, options.pageTitleDelayMs));
          return res.end(bridgeHtml.slice(titleAt));
        }
        return res.end(bridgeHtml);
      }
      if (url.pathname.startsWith("/write/")) {
        writeBodies.push(await jsonBody(req, true)); writeHeaders.push(req.headers);
        writes.push(url.pathname); writeResults.push({ path: url.pathname, taskIds: [...results.keys()] }); events.push("write:" + url.pathname); approvals.emit("write", url.pathname);
        // timeout 用例等收到原生请求再验证超时；响应由浏览器取消结束，不拿固定延迟猜它已发送。
        if (options.holdWrites) return;
        if (options.writeDelayMs) await new Promise(r => setTimeout(r, options.writeDelayMs));
        if (res.destroyed) return;
        return json({ ok: true, value: 1, token: "secret" });
      }
      if (url.pathname === "/read") return json({ ok: true, value: 7, token: "secret" });
      if (url.pathname === "/api/browser/tabs/plan") { tabPlans.push(await jsonBody(req)); return json({ runId: String(tabPlans.length) }); }
      if (/^\/api\/browser\/tabs\/plan\/\d+$/.test(url.pathname)) {
        const input = tabPlans[Number(url.pathname.split("/").at(-1)) - 1];
        return json({ status: "done", plan: { groups: [], stash: [], close: input.snapshot.tabs.filter(t => t.duplicateOf !== undefined).map(t => ({ tabId: t.tabId, reason: "和另一个标签页重复" })) } });
      }
      if (url.pathname === "/api/browser/bridge/hello") { hellos.push(await jsonBody(req)); return json({ ok: true }); }
      if (url.pathname === "/api/browser/bridge/poll") { if (!queue.length) await new Promise(r => setTimeout(r, 100)); if (res.destroyed) return; // poll 在途可能被在场变化取消。任务保留到 ack / result，cancel 包只交一次。
        const tasks = [...queue];
        for (let i = queue.length - 1; i >= 0; i--) if (queue[i].kind === "cancel") queue.splice(i, 1);
        return json({ tasks }); }
      if (url.pathname === "/api/browser/bridge/ack") {
        const { taskId } = await jsonBody(req);
        const index = queue.findIndex(task => task.taskId === taskId);
        if (index >= 0) queue.splice(index, 1);
        return json({ ok: true });
      }
      if (url.pathname === "/api/browser/bridge/presence") return json({ ok: true });
      if (url.pathname === "/api/browser/bridge/result") { const { taskId, ...result } = await jsonBody(req); results.set(taskId, result);
        const index = queue.findIndex(task => task.taskId === taskId);
        if (index >= 0) queue.splice(index, 1);
        approvals.emit("result", taskId);
        return json({ ok: true }); }
      if (url.pathname.startsWith("/api/browser/bridge/files/")) {
        const token = url.pathname.split("/").at(-1)!;
        fileFetches.push({ token, authorization: req.headers.authorization, browser: url.searchParams.get("browser") });
        const file = files.get(token);
        if (!file || file.browser !== url.searchParams.get("browser") || !req.headers.authorization?.startsWith("Bearer om_")) { res.writeHead(404); return res.end(); }
        files.delete(token);
        res.writeHead(200, { "content-type": file.type, "content-length": String(Buffer.byteLength(file.body)) }); return res.end(file.body);
      }
      if (url.pathname === "/api/browser/bridge/watch") return json({ revision: "1", watch: [], siteWriteMethods: ["POST", "PUT", "PATCH", "DELETE"] });
      if (url.pathname === "/api/browser/bridge/judge") {
        const input = await jsonBody(req) as JudgeInput; judges.push(input); events.push("judge:" + new URL(input.url).pathname);
        // 和真实判定路由同一层入参校验：页面写请求是 http(s)，登录态用 omem-extension 表达。
        if (!["http:", "https:", "omem-extension:"].includes(new URL(input.url).protocol)) return json({ error: "Invalid URL" }, 400);
        if (disconnected || input.url.endsWith("/offline")) return json({ error: "测试断线" }, 503);
        if (new URL(input.url).pathname.endsWith("/deny")) return json({ decision: "deny", reason: "rule", message: "测试规则拒绝" });
        if (input.askId) {
          const answer = asks.get(input.askId);
          if (answer?.expired) return json({ decision: "deny", reason: "approval", message: "测试审批已超时，请求未发送" });
          if (answer?.approved !== undefined) return json({ decision: answer.approved ? "allow" : "deny", reason: "approval" });
        }
        if (/\/(pending|timeout)$/.test(input.url)) {
          const askId = input.askId ?? "ask-" + randomUUID(); if (!asks.has(askId)) { asks.set(askId, { input }); approvals.emit("pending", input.taskId); }
          return json({ decision: "pending", reason: "approval", askId });
        }
        return json({ decision: "allow", reason: "presence" });
      }
      if (url.pathname === "/api/browser/bridge/pending") return json({ pending: [...asks].filter(([, a]) => a.approved === undefined && !a.expired).map(([askId, a]) => ({ askId, runId: a.input.runId, method: a.input.method, host: new URL(a.input.url).host, path: new URL(a.input.url).pathname, rule: "测试规则" })) });
      if (/^\/api\/asks\/[^/]+\/answer$/.test(url.pathname)) { const ask = asks.get(url.pathname.split("/")[3]!); if (ask) ask.approved = (await jsonBody(req)).approved; return json({ ok: true }); }
      if (url.pathname === "/api/mocks") return options.mockUnavailable ? json({ error: "测试服务未提供 Mock 接口" }, 404) : json({ sets: [mockSet] });
      if (url.pathname === "/api/mocks/bridge-mock") return json(mockSet);
      return json({ error: "测试未实现此接口" }, 404);
    } catch (error) { json({ error: String(error) }, 500); }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { origin, files, fileFetches, results, tabPlans, judges, hellos, writes, writeBodies, writeHeaders, writeResults, redirectResults, events, loginVisits, asks, queue, disconnect: () => { disconnected = true; },
    waitResult(task: { taskId: string; expiresAt?: number }) {
      if (results.has(task.taskId)) return Promise.resolve(results.get(task.taskId)!);
      return new Promise<BrowserResult>((resolve, reject) => {
        const done = (id: string) => {
          if (id !== task.taskId) return;
          clearTimeout(timer); approvals.off("result", done); resolve(results.get(id)!);
        };
        const timer = setTimeout(() => { approvals.off("result", done); reject(new Error("未收到原任务的 result 事件：" + task.taskId)); },
          task.expiresAt ? Math.max(1, task.expiresAt - Date.now() + 5000) : 25_000);
        approvals.on("result", done);
      });
    },
    waitWrite(path: string) {
      if (writes.includes(path)) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const done = (value: string) => {
          if (value !== path) return;
          clearTimeout(timer); approvals.off("write", done); resolve();
        };
        const timer = setTimeout(() => { approvals.off("write", done); reject(new Error("未收到原生写请求：" + path)); }, 10_000);
        approvals.on("write", done);
      });
    },
    waitApproval(taskId: string) {
      if ([...asks.values()].some(ask => ask.input.taskId === taskId)) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const done = (id: string) => {
          if (id !== taskId) return;
          clearTimeout(timer); approvals.off("pending", done); resolve();
        };
        const timer = setTimeout(() => { approvals.off("pending", done); reject(new Error("未收到原任务的 pending 事件")); }, 20_000);
        approvals.on("pending", done);
      });
    },
    expireApproval(taskId: string) {
      const ask = [...asks.values()].find(ask => ask.input.taskId === taskId);
      if (!ask) throw new Error("测试审批尚未创建");
      ask.expired = true;
    },
    task(kind: BrowserTask["kind"], tabId?: number, args: Record<string, unknown> = {}, ms = 20_000) {
      const task: BrowserTask = { kind, taskId: randomUUID(), runId: "test-run", tabId, args: { origin, ...args }, expiresAt: Date.now() + ms }; queue.push(task); return task;
    }, async close() { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); }
  };
}
