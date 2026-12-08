// shots.mjs 里「操作」的那几张：侧边栏「操作」页的各个状态、别的页上的横幅、popup 的胶囊。
// 通道照后台 e2e 的假服务搭（e2e/bridge-fixture.ts 的几个接口）：假的 omem 上 hello / poll / result / watch / judge / pending / answer
// 由这里接（createActApi().handle 挂在 shots.mjs 的假 omem 上），假网站 shop.example.test 用 route 接住，任务是真的派给扩展、真的在页面上做。
// 在场的第一条依据（一分钟内有键鼠）和窗口焦点在无头浏览器里不可控：在 service worker 里换成脚本能拨的值（和 e2e/act-ui 同一个办法）。
// 演示数据全是虚构的：示例商城 · 退款改造。

// https：页面钩子要在安全上下文里才能判定写请求（http 的非本机站点上 crypto.randomUUID 不存在，见设计文档的已知问题）
const SITE = "https://shop.example.test";
const PAGE = `${SITE}/admin/refunds`;

const SHOP_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>退款管理 · 示例商城后台</title>
<style>body{font:14px system-ui,sans-serif;margin:24px;color:#222}table{border-collapse:collapse;margin-top:12px}td,th{padding:6px 12px;border-bottom:1px solid #ddd}</style></head>
<body><h1>退款管理</h1><input id="filter" aria-label="状态" placeholder="状态"> <label><input type="checkbox" id="check-all"> 全选</label>
<button id="bulk" onclick="approve()">批量通过</button><button id="remark" onclick="remark()">备注</button><button id="export" onclick="exportRefunds()">导出</button><button id="drop" onclick="dropAccount()">删结算账户</button>
<div id="login"></div>
<table><tr><th>退款单</th><th>商户</th><th>金额</th></tr><tr><td>r-88102</td><td>华东一店</td><td>58.00</td></tr><tr><td>r-88117</td><td>华东二店</td><td>300.00</td></tr></table>
<script>
window.approve=()=>fetch('/api/refunds/batch-approve',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({ids:['r-88102','r-88120','r-88124','r-88136']})}).catch(()=>{});
window.remark=()=>fetch('/api/refunds/r-88090/remark',{method:'POST',headers:{'content-type':'application/json'},body:'{"text":"已电话确认"}'}).catch(()=>{});
window.exportRefunds=()=>fetch('/api/export/refunds',{method:'POST'}).catch(()=>{});
window.dropAccount=()=>fetch('/api/merchants/m-20931/settlement-account',{method:'DELETE'}).catch(()=>{});
</script></body></html>`;

/** 假 omem 上通道的几个接口；down 为真时这些接口答 502（“通道断了在重连”） */
export function createActApi() {
  const queue = [];
  const results = new Map();
  const asks = new Map();
  const api = { queue, results, asks, down: false, hellos: 0, extraPending: [] };
  let seq = 0;
  api.handle = (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (!url.pathname.startsWith("/api/browser/bridge/") && !/^\/api\/asks\/[^/]+\/answer$/.test(url.pathname)) return false;
    void (async () => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      const send = (status, value) => {
        if (res.destroyed) return;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (api.down) return send(502, { error: "omem 没有响应" });
      const path = url.pathname.replace("/api/browser/bridge/", "");
      if (path === "hello") { api.hellos++; return send(200, { ok: true }); }
      if (path === "poll") {
        // 和真实通道一样保留到确认领取：在场变化取消 poll 后仍可重发，ack 后交给 journal 负责恢复。
        if (!queue.length) await new Promise((ok) => setTimeout(ok, 150));
        return send(200, { tasks: [...queue] });
      }
      if (path === "ack") {
        const at = queue.findIndex((task) => task.taskId === body.taskId);
        if (at >= 0) queue.splice(at, 1);
        return send(200, { ok: true });
      }
      if (path === "presence") return send(200, { ok: true });
      if (path === "result") {
        for (const [id, ask] of asks) if (ask.input.taskId === body.taskId) asks.delete(id);
        results.set(body.taskId, body);
        const at = queue.findIndex((task) => task.taskId === body.taskId);
        if (at >= 0) queue.splice(at, 1);
        return send(200, { ok: true });
      }
      if (path === "watch") return send(200, { revision: "1", watch: [], siteWriteMethods: ["POST", "PUT", "PATCH", "DELETE"] });
      if (path === "judge") {
        const target = new URL(body.url);
        if (body.askId && asks.get(body.askId)?.approved !== undefined) return send(200, { decision: asks.get(body.askId).approved ? "allow" : "deny", reason: "approval" });
        if (body.method === "DELETE") return send(200, { decision: "deny", reason: "rule", message: "规则：结算账户不让助手删" });
        // 登录态的存、切、停用（扩展 login-state-task.ts 判定的 omem-extension://<主机>/login-state/<动作>）：不在场时要批准，和 omem 一样
        if (target.pathname.startsWith("/login-state/")) {
          const askId = body.askId ?? `ask-${++seq}`;
          if (!asks.has(askId)) asks.set(askId, { input: body, rule: "未配置放行规则", login: true });
          return send(200, { decision: "pending", reason: "default", askId });
        }
        if (target.pathname.endsWith("/batch-approve")) {
          const askId = body.askId ?? `ask-${++seq}`;
          if (!asks.has(askId)) asks.set(askId, { input: body, rule: api.rule ?? null });
          return send(200, { decision: "pending", reason: "approval", askId });
        }
        return send(200, { decision: "allow", reason: "presence" });
      }
      if (path.startsWith("pending")) {
        const pending = [...asks].filter(([, a]) => a.approved === undefined).map(([askId, a]) => ({ askId, runId: a.input.runId, method: a.input.method, host: new URL(a.input.url).host, path: new URL(a.input.url).pathname, rule: a.rule,
          // 登录态的卡片带 omem 存下的摘要（动作、档案、站点，没有值）；别的卡片照旧不带，截图不变
          ...(a.login ? { body: a.input.body, reason: "没见过的写接口", remember: true } : {}) }));
        // omem 那边直接建的提问（助手提议一份登录态设定，browser_login_propose）：不经过判定，挂在这里
        return send(200, { pending: [...pending, ...api.extraPending] });
      }
      const ask = asks.get(url.pathname.split("/")[3]);
      if (ask) ask.approved = body.approved;
      return send(200, { ok: true });
    })();
    return true;
  };
  api.task = (tabId, steps, ms = 120_000) => {
    const task = { kind: "act", taskId: `t-${++seq}`, runId: "r0mx1refund", tabId, args: { origin: SITE, steps }, expiresAt: Date.now() + ms };
    queue.push(task);
    return task;
  };
  return api;
}

const step = (id, description, action, extra = {}) => ({ id, description, action, ...extra });
/** 稿子里的五步：前三步真的做完，第 4 步按需要换成“等一个不会出现的元素”（停住）或点「批量通过」（发写请求） */
function refundSteps(fourth) {
  return [
    step("s1", "打开退款管理，筛选“待处理”", "fill", { locator: { css: "#filter" }, value: "待处理" }),
    step("s2", "读出 6 条，金额 200 以下的 4 条", "extract", { extract: { rows: "td" } }),
    step("s3", "勾选这 4 条", "click", { locator: { css: "#check-all" } }),
    fourth,
    step("s5", "确认弹窗里点「确定」", "click", { locator: { css: "#confirm" } })
  ];
}

export async function shootAct({ browser, extUrl, shoot, wanted, omemUrl, api }) {
  if (!["side-act", "popup-act", "side-act-320-login-state", "side-act-400-login-state"].some((name) => wanted(name))) return;
  const worker = browser.serviceWorkers().find((item) => item.url().endsWith("/assets/background.js")) ?? browser.serviceWorkers()[0];
  await browser.route(`${SITE}/**`, (route) => {
    const request = route.request();
    if (request.method() === "GET" && new URL(request.url()).pathname.startsWith("/admin")) return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: SHOP_HTML });
    return route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' });
  });
  await worker.evaluate(() => {
    const g = globalThis;
    if (g.__actRestore) return;
    const queryState = chrome.idle.queryState;
    const getWindow = chrome.windows.get;
    g.__actIdle = "active";
    g.__actFocused = true;
    chrome.idle.queryState = () => Promise.resolve(g.__actIdle);
    chrome.windows.get = async (id) => ({ ...(await getWindow.call(chrome.windows, id)), focused: g.__actFocused });
    g.__actRestore = () => {
      chrome.idle.queryState = queryState;
      chrome.windows.get = getWindow;
      delete g.__actRestore;
    };
  });
  const presence = (idle, focused) => worker.evaluate(([i, f]) => { globalThis.__actIdle = i; globalThis.__actFocused = f; }, [idle, focused]);

  const side = await browser.newPage();
  const shop = await browser.newPage();
  const connect = (url) => side.evaluate((target) => chrome.storage.local.set({
    "omem.connections": [{ id: "c-demo", name: "本机 omem", kind: "local", url: target, token: "om_demo", space: "refund", createdAt: 1 }],
    "omem.connection.active": "c-demo",
    // 「这一页」先同意过（截的是「操作」页，询问本身在 shots.mjs 的 side-here-consent-*）
    "omem.here.settings": { allowAll: true }
  }), url);
  const widths = [320, 400];
  const shots = async (name, ready) => {
    await side.bringToFront();
    for (const width of widths) {
      await side.setViewportSize({ width, height: 900 });
      await ready?.();
      await side.waitForTimeout(400);
      await shoot(side, name.replace("{w}", width));
    }
  };
  const wait = async (check, timeout = 20_000) => {
    const deadline = Date.now() + timeout;
    while (!(await check())) {
      if (Date.now() > deadline) throw new Error("「操作」截图：等待超时");
      await new Promise((ok) => setTimeout(ok, 150));
    }
  };
  const result = (task) => wait(() => api.results.has(task.taskId), 30_000).catch(async (error) => {
    const state = await side.evaluate(() => chrome.runtime.sendMessage({ type: "omem-bridge:state" }));
    throw new Error(`${error.message}，任务 ${task.taskId} 没有交回结果：${JSON.stringify(state.state?.tasks)}`);
  });
  try {
    await side.goto(extUrl("sidepanel.html"));
    await side.evaluate(() => chrome.storage.local.set({ "omem.assistant.sites": [], "omem.sidepanel.view": "act", "omem.cdpMode": "off", "omem.bridge.identity": { id: "b-demo", name: "Windows 上的 Chrome" } }));
    await connect(omemUrl);
    await side.reload();
    // 功能没开
    await shots("side-act-{w}-off", () => side.getByTestId("act-off").waitFor({ timeout: 10_000 }));

    // 没连 omem（连接指到一个没人听的端口）
    await side.evaluate(() => chrome.storage.local.set({ "omem.assistant.sites": ["shop.example.test", "*.staging.example.test"] }));
    await connect("http://127.0.0.1:9");
    await side.reload();
    await shots("side-act-{w}-offline", () => side.getByTestId("act-no-omem").waitFor({ timeout: 15_000 }));

    // 通道断了在重连（omem 的别的接口好好的，通道的接口答 502）
    api.down = true;
    await connect(omemUrl);
    await side.reload();
    await shots("side-act-{w}-reconnecting", () => side.getByTestId("act-reconnecting").waitFor({ timeout: 15_000 }));
    api.down = false;

    // 空闲：在场
    await side.reload();
    await wait(() => api.hellos > 0);
    await shop.goto(PAGE);
    await shop.locator("#bulk").waitFor();
    await shots("side-act-{w}-empty", () => side.getByTestId("act-idle").waitFor({ timeout: 15_000 }));
    const tabId = await side.evaluate(async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id ?? -1, PAGE);

    // 先攒几条记录：规则拒绝的、放行的写请求、做完和停下的任务
    for (const button of ["#drop", "#export", "#remark"]) await result(api.task(tabId, [step("w", "发一个写请求", "click", { locator: { css: button } })]));

    // 登录态：助手切档案（不在场，等你批准）+ 助手提议一份设定（omem 那边的提问）。值不出现，只有键名、站点和探针
    if (wanted("side-act-320-login-state") || wanted("side-act-400-login-state")) {
      await side.evaluate((site) => chrome.storage.local.set({ "omem.userStateProfiles": [
        { id: "p-a", name: "测试账号 A", enabled: false, matchPatterns: [`${site}/*`], controls: { cookie: true, webStorage: false }, applyMode: "patch-only", cookieJar: [], storageByScope: {}, createdAt: 1, updatedAt: 1 }
      ] }), SITE);
      await presence("idle", false);
      const loginTask = { kind: "login-state", taskId: "t-login", runId: "r0mx1login", tabId, title: "切到登录态档案「测试账号 A」",
        args: { action: "apply", origin: SITE, profileId: "p-a" }, expiresAt: Date.now() + 120_000 };
      api.queue.push(loginTask);
      api.extraPending = [{ askId: "ask-propose", runId: "r0mx1login", method: "POST", host: "shop.example.test", path: "/login-state/propose", rule: "登录态设定", remember: false,
        reason: "退出再登录时只有这三项变了",
        body: JSON.stringify({ 档案: "p-a", 站点: `${SITE}/*`, "Cookie 键": "session_id、csrf_token", 本地存储键: "auth.accessToken", 会话存储键: "这一类不存",
          身份探针: `${SITE}/api/me 的 $.data.user.name`, 理由: "退出再登录时只有这三项变了；/api/me 返回当前账号名" }) }];
      // 前面攒记录的三个任务卡还在，侧边栏拉高一些，任务卡和两张待批卡片一起截进来
      await side.bringToFront();
      for (const width of widths) {
        await side.setViewportSize({ width, height: 1700 });
        await wait(() => side.evaluate(() => document.querySelectorAll("[data-testid=act-pending][data-login]").length === 2), 20_000)
          .catch(() => console.log("「操作」截图：没有等到两张登录态的待批卡片"));
        await side.waitForTimeout(400);
        await shoot(side, `side-act-${width}-login-state`);
      }
      api.extraPending = [];
      await side.locator('[data-testid=act-pending][data-login="switch"]').getByTestId("act-deny").click().catch(() => undefined);
      await result(loginTask);
      await presence("active", true);
    }

    // 在场，有一个任务停在第 4 步
    const running = api.task(tabId, refundSteps(step("s4", "点击「批量通过」", "wait_for", { locator: { css: "#confirm-dialog" }, timeoutMs: 110_000 })));
    // 刚结束的任务卡还会保留 30 秒；只能在这个任务卡里等待和点“停下”，不能点第一张旧卡。
    const runningCard = side.locator(`[data-testid=act-task][data-task="${running.taskId}"]`);
    await shots("side-act-{w}", () => runningCard.locator('[data-testid=act-steps] li:nth-child(4)[data-state="current"]').waitFor({ timeout: 20_000 }));
    await runningCard.getByTestId("act-stop").click();
    await result(running);

    // 不在场：第 4 步点「批量通过」发写请求，等你批准；别的页上的横幅、popup 的胶囊
    await presence("idle", false);
    const pending = api.task(tabId, refundSteps(step("s4", "点击「批量通过」", "click", { locator: { css: "#bulk" } })));
    await shots("side-act-{w}-away", () => side.getByTestId("act-pending").waitFor({ timeout: 20_000 }));
    await side.getByTestId("side-tab-pick").click();
    await shots("side-act-banner-{w}", () => side.getByTestId("act-banner").waitFor({ timeout: 10_000 }));
    if (wanted("popup-act")) {
      const popup = await browser.newPage();
      // popup 当普通标签页打开时“当前标签页”是它自己：指到被操作的网页上（和 shots.mjs 的 popup 同一个办法）
      await popup.addInitScript((url) => {
        const query = chrome.tabs.query.bind(chrome.tabs);
        chrome.tabs.query = (info) => (info?.active && info?.currentWindow ? query({ url }) : query(info));
      }, PAGE);
      await popup.setViewportSize({ width: 360, height: 640 });
      await popup.goto(extUrl("popup.html"));
      await popup.getByTestId("popup-assistant").waitFor({ timeout: 10_000 }).catch(() => console.log("popup：没有等到“等你批准”"));
      await popup.waitForTimeout(300);
      await shoot(popup, "popup-act", { element: ".popup" });
      await popup.close();
    }
    await side.getByTestId("side-tab-act").click();
    await side.getByTestId("act-deny").first().click();
    await result(pending);

    // 等你登录：页面上出了密码框（等上一个任务真的结束，同一个标签页上的任务排队）
    await presence("active", true);
    await wait(() => side.evaluate(() => chrome.runtime.sendMessage({ type: "omem-bridge:state" }).then((r) => !r.state.tasks.some(task => !["done", "failed"].includes(task.phase)) && !r.state.pending.length)), 30_000);
    await shop.evaluate(() => (document.querySelector("#login").innerHTML = '<input type="password" aria-label="密码">'));
    const login = api.task(tabId, refundSteps(step("s4", "点击「批量通过」", "click", { locator: { css: "#remark" } })));
    await shots("side-act-{w}-login", () => side.getByTestId("act-login").waitFor({ timeout: 20_000 }).catch(async (error) => {
      console.log("「操作」截图：没有等到登录卡", JSON.stringify((await side.evaluate(() => chrome.runtime.sendMessage({ type: "omem-bridge:state" }))).state?.tasks), JSON.stringify(api.results.get(login.taskId)), api.queue.length, api.hellos, [...api.results.keys()].join(","), await worker.evaluate(() => typeof globalThis.__actRestore));
      throw error;
    }));
    await side.getByTestId("act-login-stop").click();
    await result(login);

    // 要打开名单外的站点：第 4 步去另一个站点（虚构的合作方后台），等你允许
    await wait(() => side.evaluate(() => chrome.runtime.sendMessage({ type: "omem-bridge:state" }).then((r) => !r.state.tasks.some(task => !["done", "failed"].includes(task.phase)))), 30_000);
    await shop.evaluate(() => (document.querySelector("#login").innerHTML = ""));
    const site = api.task(tabId, refundSteps(step("s4", "打开合作方后台核对这 4 笔", "navigate", { value: "https://partner.example.test/refunds/batch?ids=1,2,3,4" })));
    await shots("side-act-{w}-site", () => side.getByTestId("act-site").waitFor({ timeout: 20_000 }));
    await side.getByTestId("act-site-deny").click();
    await result(site);
  } finally {
    await worker.evaluate(() => globalThis.__actRestore?.()).catch(() => undefined);
    await side.evaluate(() => chrome.storage.local.remove(["omem.assistant.sites", "omem.sidepanel.view", "omem.bridge.identity", "omem.userStateProfiles", "omem.activeUserStateProfileId"])).catch(() => undefined);
    await browser.unroute(`${SITE}/**`).catch(() => undefined);
    await shop.close();
    await side.close();
  }
}
