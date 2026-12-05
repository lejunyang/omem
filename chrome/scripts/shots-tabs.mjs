// shots.mjs 里整理标签页的几张：侧边栏「标签页」页（空的、本地规则「重复的」的方案、等助手、助手的方案、应用后的结果、
// 收起来的和最近关掉的）、popup 里的入口、管理页「标签页」。
// 另起一个浏览器（标签页清单是整个浏览器的，主截图浏览器里别的几段留下的网页会混进来）；manifest 预先给上 tabGroups，
// 不弹授权。演示的网站都是虚构的 *.example.test（route 接住），多久没看由 service worker 里的 windows.getAll 按地址补上。
// 演示数据：示例商城 · 退款改造。

import { rm, writeFile, readFile } from "node:fs/promises";
import { chromium } from "playwright";

/** 演示的标签页：地址、标题、多久没看（天）、是否固定。第一个是新窗口里的当前页。 */
const TABS = [
  ["https://shop.example.test/admin/refunds", "退款管理 · 示例商城后台", 0],
  ["https://shop.example.test/admin/refunds?status=pending", "待处理退款 · 示例商城后台", 0.02],
  ["https://shop.example.test/admin/refunds/r-88102", "退款单 r-88102 · 示例商城后台", 0.2],
  ["https://shop.example.test/admin/refunds/r-88102", "退款单 r-88102 · 示例商城后台", 1],
  ["https://docs.example.test/refund/approval", "退款审批流程 · 产品文档", 2],
  ["https://docs.example.test/refund/fields", "退款单字段说明 · 产品文档", 12],
  ["https://git.example.test/shop/refund-web/pull/214", "退款前端 #214 批量通过改造", 0.1],
  ["https://git.example.test/shop/refund-web/pull/209", "退款前端 #209 列表筛选", 9],
  ["https://news.example.test/tech/weekly-87", "技术周刊 第 87 期", 20],
  ["https://docs.example.test/onboarding", "新人上手指南 · 产品文档", 31],
  ["https://calendar.example.test/week", "日程 · 本周", 40, true]
];
const IDLE = Object.fromEntries(TABS.filter(([, , days]) => days > 0).map(([url, , days]) => [url, days]));
const TITLES = new Map(TABS.map(([url, title]) => [new URL(url).pathname + new URL(url).search, title]));

/** 假 omem 上整理标签页的两个接口：POST /api/browser/tabs/plan、GET /api/browser/tabs/plan/:runId。delayMs 期间回 running。 */
export function createTabsApi() {
  const runs = new Map();
  const api = { delayMs: 0 };
  let seq = 0;
  api.handle = (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (!url.pathname.startsWith("/api/browser/tabs/plan")) return false;
    void (async () => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      const send = (status, value) => {
        if (res.destroyed) return;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (req.method === "POST") {
        const runId = `run-tabs-${++seq}`;
        runs.set(runId, { at: Date.now(), delay: api.delayMs, plan: planFor(body.snapshot) });
        return send(200, { runId });
      }
      const run = runs.get(decodeURIComponent(url.pathname.split("/").pop() ?? ""));
      if (!run) return send(404, { error: "没有这次运行" });
      if (Date.now() - run.at < run.delay) return send(200, { status: "running" });
      return send(200, { status: "done", plan: run.plan });
    })();
    return true;
  };
  return api;
}

/** 照清单出一份三种动作都有的方案（像 tab-organizer 会给的）：按手头的退款改造分两组，关掉重复的和旧周刊，收起不相干的 */
function planFor(snapshot) {
  const tabs = snapshot?.tabs ?? [];
  const find = (part) => tabs.filter((tab) => tab.url.includes(part));
  const duplicate = tabs.find((tab) => tab.duplicateOf !== undefined);
  const ids = (list) => list.filter((tab) => tab !== duplicate).map((tab) => tab.tabId);
  return {
    groups: [
      { title: "退款改造 · 后台和代码", color: "blue", tabIds: ids([...find("shop.example.test"), ...find("/pull/214")]) },
      { title: "退款改造 · 文档", color: "green", tabIds: ids([...find("/refund/approval"), ...find("/refund/fields")]) }
    ],
    close: [
      ...(duplicate ? [{ tabId: duplicate.tabId, reason: "和另一个「退款单 r-88102」重复" }] : []),
      ...find("weekly-87").map((tab) => ({ tabId: tab.tabId, reason: "上一期的周刊，20 天没看" }))
    ],
    stash: [{ name: "以后再看", tabIds: ids([...find("/pull/209"), ...find("/onboarding")]), reason: "和退款改造的当前进度无关，一个多星期没看" }],
    note: "按你进行中的「退款改造」分了两组；正在看的那一页默认不动。"
  };
}

/** 整理标签页的几张。wanted 一张都不要就什么都不做。 */
export async function shootTabs({ extensionPath, manifestPath, profile, dark, shoot, wanted, omemUrl, api, widths, log = console.log }) {
  const states = ["empty", "duplicates", "asking", "plan", "plan-end", "result", "lists"];
  const names = [...states.flatMap((state) => widths.map((width) => `side-tabs-${width}-${state}`)), "popup-tabs", "admin-tabs-1440", "admin-tabs-390"];
  if (!names.some((name) => wanted(name))) return;

  // 预先给上 tabGroups（截图里点「应用」不会弹授权）和 *.example.test 的主机权限；截完换回原来的 manifest
  const before = await readFile(manifestPath, "utf8");
  const manifest = JSON.parse(before);
  manifest.permissions = [...new Set([...(manifest.permissions ?? []), "tabGroups"])];
  manifest.host_permissions = [...new Set([...(manifest.host_permissions ?? []), "http://127.0.0.1/*", "https://*.example.test/*"])];
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const dir = `${profile}-tabs`;
  const browser = await chromium.launchPersistentContext(dir, {
    headless: true,
    channel: "chromium",
    colorScheme: dark ? "dark" : "light",
    reducedMotion: "reduce",
    args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`, "--no-first-run"]
  });
  try {
    await browser.route("https://*.example.test/**", (route) => {
      const url = new URL(route.request().url());
      const title = TITLES.get(url.pathname + url.search) ?? "示例页面";
      return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: `<!doctype html><meta charset=utf-8><title>${title}</title><h1>${title}</h1>` }).catch(() => undefined);
    });
    const worker = browser.serviceWorkers()[0] ?? (await browser.waitForEvent("serviceworker"));
    const id = new URL(worker.url()).host;
    const extUrl = (path) => `chrome-extension://${id}/${path}`;
    /** 补上多久没看：新开的标签页 lastAccessed 都是刚才，按地址换成演示的天数（service worker 重启后要重新补，所以每次取清单前调） */
    const patchIdle = async () => {
      const current = browser.serviceWorkers().find((item) => item.url().includes(id)) ?? worker;
      await current.evaluate((idle) => {
        if (globalThis.__omemIdlePatched) return;
        globalThis.__omemIdlePatched = true;
        const getAll = chrome.windows.getAll.bind(chrome.windows);
        chrome.windows.getAll = async (query) => {
          const windows = await getAll(query);
          const now = Date.now();
          for (const window of windows) for (const tab of window.tabs ?? []) if (idle[tab.url] !== undefined) tab.lastAccessed = now - idle[tab.url] * 86_400_000;
          return windows;
        };
      }, IDLE);
    };

    const side = await browser.newPage();
    await side.setViewportSize({ width: 320, height: 760 });
    await side.goto(extUrl("sidepanel.html"));
    await side.evaluate(
      async ({ url, tabs }) => {
        await chrome.storage.local.set({
          "omem.connections": [{ id: "c-demo", name: "本机 omem", kind: "local", url, token: "om_demo", space: "refund", createdAt: 1 }],
          "omem.connection.active": "c-demo",
          "omem.sidepanel.view": "tabs"
        });
        // 演示的标签页开在一个新窗口里：第一个是那个窗口的当前页（方案里默认不勾）
        const window = await chrome.windows.create({ url: tabs[0][0], focused: false });
        for (const [address, , , pinned] of tabs.slice(1)) await chrome.tabs.create({ windowId: window.id, url: address, active: false, pinned: !!pinned });
      },
      { url: omemUrl, tabs: TABS }
    );
    // 等每一页都有了自己的标题（没加载完的标签页标题是空的或地址，清单里就只剩站点名）
    const loaded = () => side.evaluate(async () => (await chrome.tabs.query({ url: "https://*.example.test/*" })).filter((tab) => tab.status === "complete" && tab.title && !tab.title.includes("example.test")).length);
    // 扩展开的标签页第一次加载时 Playwright 可能还没接上它（route 接不住，落到解析不了的域名、标题只剩主机）：没标题的重新载入一次
    await side.waitForTimeout(500);
    await side.evaluate(async () => {
      for (const tab of await chrome.tabs.query({ url: "https://*.example.test/*" })) if (!tab.title || tab.title.includes("example.test")) await chrome.tabs.reload(tab.id);
    });
    for (let waited = 0; (await loaded()) < TABS.length; waited += 200) {
      if (waited > 20_000) {
        log("标签页：演示网页没有全部打开", JSON.stringify(await side.evaluate(async () => (await chrome.tabs.query({})).map((tab) => [tab.status, tab.title, tab.url]))));
        break;
      }
      await side.waitForTimeout(200);
    }
    await patchIdle();
    const at = async (name, prepare) => {
      for (const width of widths) {
        await side.setViewportSize({ width, height: 760 });
        if (prepare) await prepare();
        await side.waitForTimeout(250);
        await shoot(side, `${name.replace("{w}", String(width))}`);
      }
    };

    // 1. 空的：没有方案、没有收起和关掉的
    await side.reload();
    await side.getByTestId("tabs-page").waitFor();
    await side.getByTestId("tabs-rule-duplicates").locator(".ui-count").waitFor({ timeout: 10_000 }).catch(() => log("标签页：快捷按钮上没有数"));
    await side.getByTestId("tabs-stash-empty").waitFor({ timeout: 10_000 }).catch(() => log("标签页：没有等到收起来的空状态"));
    await side.getByTestId("tabs-closed-toggle").click();
    await at("side-tabs-{w}-empty");

    // 2. 本地规则「重复的」
    await patchIdle();
    await side.getByTestId("tabs-rule-duplicates").click();
    await side.getByTestId("tabs-plan").waitFor();
    await at("side-tabs-{w}-duplicates");
    await side.getByTestId("tabs-dismiss").click();

    // 3. 等助手（假 omem 一直回 running），截完取消
    api.delayMs = 120_000;
    await side.getByTestId("tabs-ask-input").fill("只留和退款改造有关的");
    await side.getByTestId("tabs-ask").click();
    await side.getByTestId("tabs-asking").waitFor();
    await side.waitForTimeout(1200);
    await at("side-tabs-{w}-asking");
    await side.getByTestId("tabs-ask-cancel").click();
    await side.getByTestId("tabs-asking").waitFor({ state: "detached", timeout: 10_000 }).catch(() => log("标签页：取消以后还在等"));

    // 4. 助手的方案：三种动作都有，正在看的那一页默认不勾
    api.delayMs = 0;
    await patchIdle();
    await side.getByTestId("tabs-ask").click();
    await side.getByTestId("tabs-plan").waitFor({ timeout: 20_000 });
    await at("side-tabs-{w}-plan", () => side.locator(".side-scroll").first().evaluate((element) => element.scrollTo(0, 0)));
    await at("side-tabs-{w}-plan-end", () => side.getByTestId("tabs-plan-close").scrollIntoViewIfNeeded());

    // 5. popup 的入口：有一份待处理的方案
    if (wanted("popup-tabs")) {
      const popup = await browser.newPage();
      await popup.setViewportSize({ width: 360, height: 640 });
      await popup.goto(extUrl("popup.html"));
      await popup.getByTestId("popup-tabs-pending").waitFor({ timeout: 10_000 }).catch(() => log("popup：没有待处理方案的点"));
      await popup.waitForTimeout(300);
      await shoot(popup, "popup-tabs", { element: ".popup" });
      await popup.close();
    }

    // 6. 应用：之前关掉一页、换掉一页的地址，结果里逐个写没动的原因
    await side.evaluate(async () => {
      const tabs = await chrome.tabs.query({ url: "https://*.example.test/*" });
      const weekly = tabs.find((tab) => tab.url.includes("weekly-87"));
      const pull = tabs.find((tab) => tab.url.includes("/pull/209"));
      if (weekly) await chrome.tabs.remove(weekly.id);
      if (pull) await chrome.tabs.update(pull.id, { url: "https://git.example.test/shop/refund-web/pull/209/files" });
    });
    await side.waitForTimeout(600);
    await side.getByTestId("tabs-apply").click();
    await side.getByTestId("tabs-outcome").waitFor({ timeout: 20_000 });
    await at("side-tabs-{w}-result", () => side.locator(".side-scroll").first().evaluate((element) => element.scrollTo(0, 0)));

    // 7. 两个列表：再加一组自动收起的和几条更早关掉的（直接写扩展的存储），展开看
    await side.evaluate(async () => {
      const now = Date.now();
      const day = 86_400_000;
      const { "omem.tabs.stash": stash = [], "omem.tabs.closed": closed = [] } = await chrome.storage.local.get(["omem.tabs.stash", "omem.tabs.closed"]);
      const tab = (url, title, extra = {}) => ({ url, title, pinned: false, ...extra });
      await chrome.storage.local.set({
        "omem.tabs.stash": [
          ...stash,
          { id: "s-auto", name: `${new Date(now - 3 * day).toISOString().slice(0, 10)} 收起的`, createdAt: now - 3 * day, source: "auto", tabs: [
            tab("https://docs.example.test/settlement/rules", "结算规则 · 产品文档"),
            tab("https://shop.example.test/admin/merchants/m-20931", "商户 m-20931 · 示例商城后台"),
            tab("https://git.example.test/shop/refund-api/issues/88", "退款接口 #88 超时重试")
          ] },
          { id: "s-manual", name: "退款改造 · 上线检查", createdAt: now - 9 * day, source: "manual", tabs: [
            tab("https://shop.example.test/admin/refunds?env=staging", "待处理退款 · 预发", { group: { title: "上线检查", color: "orange" } }),
            tab("https://docs.example.test/refund/release-checklist", "上线检查清单 · 产品文档", { group: { title: "上线检查", color: "orange" } })
          ] }
        ],
        "omem.tabs.closed": [...closed, { id: "c-old", closedAt: now - 2 * day, url: "https://news.example.test/tech/weekly-86", title: "技术周刊 第 86 期", reason: "上一期的周刊" }],
        "omem.tabs.auto": { at: now - 3 * day, count: 3 }
      });
    });
    await side.reload();
    await side.getByTestId("tabs-page").waitFor();
    await side.getByTestId("tabs-set-s-auto").waitFor({ timeout: 10_000 }).catch(() => log("标签页：没有等到收起来的列表"));
    await side.getByTestId("tabs-set-s-auto").locator(".tabs-set-toggle").click();
    await side.getByTestId("tabs-closed-toggle").click();
    await at("side-tabs-{w}-lists", () => side.getByTestId("tabs-stash").scrollIntoViewIfNeeded());

    // 8. 管理页「标签页」
    if ([1440, 390].some((width) => wanted(`admin-tabs-${width}`))) {
      const admin = await browser.newPage();
      for (const width of [1440, 390]) {
        await admin.setViewportSize({ width, height: width > 400 ? 900 : 844 });
        await admin.goto(extUrl("options.html#tabs"));
        await admin.reload();
        await admin.getByTestId("admin-tabs").waitFor();
        await admin.waitForTimeout(300);
        await shoot(admin, `admin-tabs-${width}`, { fullPage: true });
      }
      await admin.close();
    }
  } finally {
    await browser.close();
    await writeFile(manifestPath, before);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
