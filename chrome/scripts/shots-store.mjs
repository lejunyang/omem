// Chrome 应用商店的素材：5 张 1280×800 的截图（网页 + 扩展界面合成在一张图里）、440×280 的小宣传图、
// 128 图标的核对（图案要在中间 96×96、四周各留 16 像素透明）、扩展的安装包 zip。
// 用法：pnpm --filter omem-chrome run build && node chrome/scripts/shots-store.mjs [输出目录] [--only=shots,tile,icon,zip]
// 输出目录也可以用环境变量 OMEM_STORE_OUT 指定，都没给就是当前目录下的 store-assets。
//
// 截图的做法：先在真实构建里把各个界面按合成时的尺寸拍下来（侧边栏 400 宽、网页 879 宽、DevTools 面板 1280 宽），
// 再放进一张 1280×800 的合成页（顶上一行标题条，颜色和字体用扩展自己的 token）里截一张。真实的 Chrome 窗口边框不画。
// 演示数据全是虚构的：示例商城 · 退款改造，站点 shop.example.test，人是小王、小林。
// Mock 和「操作」两张复用 shots-mock.mjs、shots-act.mjs 的假 omem 和流程，只在它们拍到要的那一张时按这里的尺寸另拍一份。
// 商店要 24 位、不带透明通道的 PNG：Playwright 截出来的是 RGBA，这里自己解开再按 RGB 重新编码（不引图片库）。
import { createServer as createHttpServer } from "node:http";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync, deflateSync, inflateSync } from "node:zlib";
import vue from "@vitejs/plugin-vue";
import { chromium } from "playwright";
import { createServer } from "vite";
import { createActApi, shootAct } from "./shots-act.mjs";
import { createMockApi, shootMock } from "./shots-mock.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2);
const outDir = resolve(args.find((arg) => !arg.startsWith("--")) ?? process.env.OMEM_STORE_OUT ?? "store-assets");
const only = args.find((arg) => arg.startsWith("--only="))?.slice(7).split(",").filter(Boolean) ?? [];
const want = (part) => !only.length || only.includes(part);
const extensionPath = join(root, "dist");
const manifestPath = join(extensionPath, "manifest.json");
await mkdir(outDir, { recursive: true });

// ---------- PNG：解开 Playwright 的截图、按 RGB 重新编码 ----------

/** 解开 8 位、不隔行的 RGB / RGBA PNG（只认 Playwright 和图标这几种，别的直接报错）。 */
function decodePng(buffer) {
  if (buffer.readUInt32BE(0) !== 0x89504e47) throw new Error("不是 PNG");
  let offset = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  const idat = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("latin1", offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      const depth = data[8];
      const colorType = data[9];
      if (depth !== 8 || data[12] !== 0 || ![2, 6].includes(colorType)) throw new Error(`不支持的 PNG：位深 ${depth}，颜色类型 ${colorType}，隔行 ${data[12]}`);
      channels = colorType === 6 ? 4 : 3;
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? out[y * stride + x - channels] : 0;
      const b = y > 0 ? out[(y - 1) * stride + x] : 0;
      const c = x >= channels && y > 0 ? out[(y - 1) * stride + x - channels] : 0;
      let value = line[x];
      if (filter === 1) value += a;
      else if (filter === 2) value += b;
      else if (filter === 3) value += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[y * stride + x] = value & 0xff;
    }
  }
  return { width, height, channels, data: out };
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
  return Buffer.concat([head, data, crc]);
}

/** 截图 → 24 位 RGB 的 PNG（颜色类型 2，没有 alpha 通道）；万一有半透明的像素，铺在白底上。 */
function toRgbPng(buffer) {
  const { width, height, channels, data } = decodePng(buffer);
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    rows[y * (width * 3 + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const from = (y * width + x) * channels;
      const alpha = channels === 4 ? data[from + 3] / 255 : 1;
      for (let k = 0; k < 3; k++) rows[y * (width * 3 + 1) + 1 + x * 3 + k] = Math.round(data[from + k] * alpha + 255 * (1 - alpha));
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(rows, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

/** 图标里不透明像素（alpha > 8）的外框：{ left, top, right, bottom }，都是包含的像素坐标。 */
function opaqueBox(buffer) {
  const { width, height, channels, data } = decodePng(buffer);
  if (channels !== 4) return { left: 0, top: 0, right: width - 1, bottom: height - 1, width, height };
  let left = width;
  let top = height;
  let right = -1;
  let bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] <= 8) continue;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  }
  return { left, top, right, bottom, width, height };
}

// ---------- 演示网站：示例商城的商家后台（和 src/overlay-demo.html 同一张，样式内联，补上「操作」要点的几个元素） ----------

const SITE = "https://shop.example.test";
const SHOP_URL = `${SITE}/admin/refunds`;
const demoHtml = await readFile(join(root, "src", "overlay-demo.html"), "utf8");
const demoCss = await readFile(join(root, "src", "overlay-demo", "overlay-demo.css"), "utf8");
// shots-act.mjs 的任务会点 #filter、#check-all、#bulk、#export、#remark、#drop：这里把演示页的输入框和按钮对上这些 id，
// #bulk、#remark、#export、#drop 各发一个写请求（和 shots-act.mjs 的 SHOP_HTML 一样），手机宽度下收起左侧导航。
const SHOP_HTML = demoHtml
  .replace(/<!--[\s\S]*?-->/, "")
  .replace('<link rel="stylesheet" href="./overlay-demo/overlay-demo.css" />', `<style>${demoCss}
.sbtn, .tbar .lnk { white-space: nowrap; }
.tbar input { flex: 0 1 260px; min-width: 120px; }
.tbar .lnk { height: 32px; padding: 0 6px; color: var(--s-muted); font: inherit; background: none; border: 0; }
#login:empty { display: none; }
@media (max-width: 1000px) {
  .body { grid-template-columns: 132px 1fr; }
  main { padding: 18px 16px; }
  .t th, .t td { padding: 10px 10px; }
}
@media (max-width: 600px) {
  .body { grid-template-columns: 1fr; }
  nav, .site header span:not(.who), .t th:nth-child(6), .t td:nth-child(6), .t th:nth-child(3), .t td:nth-child(3), .tbar .lnk, #remark { display: none; }
  main { padding: 14px 12px; }
  .stats { gap: 8px; }
  .stat div { font-size: 19px; }
  .tbar input { width: 100%; min-width: 0; }
  .site { height: auto; min-height: 100vh; }
}
</style>`)
  .replace('<script type="module" src="./overlay-demo/main.ts"></script>', `<script>
const post = (path, body) => fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => {});
document.querySelector("#bulk").onclick = () => post("/api/refunds/batch-approve", { ids: ["r-88102", "r-88117", "r-88120", "r-88136"] });
document.querySelector("#remark").onclick = () => post("/api/refunds/r-88090/remark", { text: "已电话确认" });
document.querySelector("#export").onclick = () => fetch("/api/export/refunds", { method: "POST" }).catch(() => {});
document.querySelector("#drop").onclick = () => fetch("/api/merchants/m-20931/settlement-account", { method: "DELETE" }).catch(() => {});
</script>`)
  .replace('id="keyword"', 'id="filter"')
  .replace('<th class="c"></th>', '<th class="c"><i class="cb" id="check-all"></i></th>')
  .replace(/<span class="grow"><\/span>\s*<button class="sbtn">导出<\/button>/, '<span class="grow"></span><button class="lnk" id="drop">解绑结算账户</button><button class="sbtn" id="remark">备注</button><button class="sbtn" id="export">导出</button>')
  .replace("<h1>退款管理</h1>", '<h1>退款管理</h1><div id="login"></div>');
if (!SHOP_HTML.includes('id="drop"') || SHOP_HTML.includes("main.ts")) throw new Error("演示页的结构变了：shots-store.mjs 里的替换对不上 src/overlay-demo.html");

/** 演示网站的路由：挂在每个新页面上（页面级的路由比 shots-act.mjs 挂在整个浏览器上的先匹配，所以「操作」那张也是这个页面）。 */
async function routeShop(page) {
  await page.route(`${SITE}/**`, (route) => {
    const request = route.request();
    if (request.method() === "GET" && new URL(request.url()).pathname.startsWith("/admin")) return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: SHOP_HTML });
    return route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' });
  });
}

// ---------- 假的 omem：侧边栏会问的几个接口，加上 Mock 和通道（shots-mock.mjs、shots-act.mjs） ----------

const context = {
  groups: [
    { id: "url-sources", total: 2, items: [
      { type: "source", id: "s-1", title: "退款列表的错位，窄屏下按钮挤成两行", kind: "image", spaceId: "refund", updatedAt: "2026-11-27T02:00:00Z" },
      { type: "source", id: "s-2", title: "退款管理页 · 字段说明", kind: "web", spaceId: "refund", updatedAt: "2026-11-20T02:00:00Z" }
    ] },
    { id: "wiki", total: 1, items: [{ type: "page", id: "refund/approval", slug: "approval", title: "退款审批流程", spaceId: "refund" }] },
    { id: "related", total: 1, items: [{ type: "memory", id: "m-1", ref: "mem:m-1", title: "代理商账号只能看自己名下商户的退款", spaceId: "refund", snippet: "退款改造 · 记忆" }] },
    { id: "skills", total: 1, items: [{ type: "skill", name: "approve-small-refund", description: "批准小额退款 · 固定步骤 7 步" }] }
  ]
};
const mockApi = createMockApi();
const actApi = createActApi();
const fake = createHttpServer((req, res) => {
  const path = new URL(req.url ?? "/", "http://x").pathname;
  if (mockApi.handle(req, res)) return;
  if (actApi.handle(req, res)) return;
  const answers = {
    "/api/me": { id: "owner", name: "小王", writes: null },
    "/api/spaces": [{ id: "refund", name: "退款改造" }, { id: "refund-web", name: "退款前端" }, { id: "personal", name: "个人" }],
    "/api/demos": { current: null, recent: [] },
    "/api/browser/context": context,
    "/api/browser/watches": { watches: [] },
    "/api/listen": [],
    "/api/items": []
  };
  const body = answers[path];
  res.writeHead(body === undefined ? 404 : 200, { "content-type": "application/json" });
  res.end(JSON.stringify(body ?? { error: "没有这个接口" }));
});

// ---------- 合成页 ----------

const W = 1280;
const H = 800;
const BAR = 44;
const BODY = H - BAR;
const SIDE_W = 400;
const PAGE_W = W - SIDE_W - 1;
const DOCK_PAGE_H = 258;
const DOCK_PANEL_H = BODY - DOCK_PAGE_H - 1;
const tokens = await readFile(join(root, "src", "shared", "ui", "tokens.css"), "utf8");
const iconSvg = await readFile(join(root, "public", "icons", "icon-active.svg"), "utf8");
const dataUrl = (png) => `data:image/png;base64,${png.toString("base64")}`;

/** 一张商店截图的合成页：顶上标题条，下面按 layout 摆网页和扩展界面（side：左网页右侧边栏；dock：上网页下 DevTools；full：一整张）。 */
function composeHtml(title, layout, images) {
  const cell = (png, w, h) => `<img src="${dataUrl(png)}" width="${w}" height="${h}" alt="">`;
  const body =
    layout === "side"
      ? `<div class="row">${cell(images.page, PAGE_W, BODY)}<i class="vline"></i>${cell(images.side, SIDE_W, BODY)}</div>`
      : layout === "dock"
        ? `<div class="col">${cell(images.page, W, DOCK_PAGE_H)}<i class="hline"></i>${cell(images.panel, W, DOCK_PANEL_H)}</div>`
        : `<div class="col">${cell(images.full, W, BODY)}</div>`;
  return `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><style>${tokens}
* { box-sizing: border-box; }
html, body { margin: 0; width: ${W}px; height: ${H}px; overflow: hidden; background: var(--bg); }
.bar { display: flex; gap: 12px; align-items: center; height: ${BAR}px; padding: 0 20px; color: var(--ink); font: 600 16px/1 var(--sans); background: var(--panel); border-bottom: 1px solid var(--line); }
.bar svg { width: 22px; height: 22px; flex: none; }
.bar .name { color: var(--muted); font-weight: 500; font-size: 14px; }
.bar .sep { width: 1px; height: 16px; background: var(--line-strong); }
.row { display: flex; height: ${BODY}px; }
.col { display: flex; flex-direction: column; height: ${BODY}px; }
img { display: block; flex: none; }
.vline { flex: none; width: 1px; background: var(--line-strong); }
.hline { flex: none; height: 1px; background: var(--line-strong); }
</style></head><body><div class="bar">${iconSvg}<span class="name">omem 助手</span><i class="sep"></i><span>${title}</span></div>${body}</body></html>`;
}

/** 小宣传图（440×280）：图标、名字、一句话，留足边距。 */
function tileHtml() {
  return `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><style>${tokens}
* { box-sizing: border-box; }
html, body { margin: 0; width: 440px; height: 280px; overflow: hidden; }
body { display: flex; flex-direction: column; justify-content: center; gap: 18px; padding: 0 40px; color: var(--ink); font-family: var(--sans); background: var(--panel); border-top: 6px solid var(--accent); }
.head { display: flex; gap: 16px; align-items: center; }
.head svg { width: 72px; height: 72px; flex: none; }
h1 { margin: 0; font-size: 34px; font-weight: 700; letter-spacing: 0.5px; }
p { margin: 0; color: var(--ink-2); font-size: 18px; line-height: 1.5; }
</style></head><body><div class="head">${iconSvg}<h1>omem 助手</h1></div><p>把网页上的内容、报错和操作<br>交给自己部署的 omem</p></body></html>`;
}

/** 把一页拍成 PNG Buffer（不落盘，交给合成页）。 */
async function grab(page, width, height) {
  await page.setViewportSize({ width, height });
  await page.waitForTimeout(400);
  return page.screenshot({ type: "png" });
}

const results = [];
async function writeComposite(browser, file, title, layout, images) {
  const page = await browser.newPage();
  await page.setViewportSize({ width: W, height: H });
  await page.setContent(composeHtml(title, layout, images), { waitUntil: "load" });
  await page.waitForTimeout(200);
  const png = toRgbPng(await page.screenshot({ type: "png" }));
  await writeFile(join(outDir, file), png);
  results.push(file);
  await page.close();
}

// ---------- 截图 ----------

async function shootStore() {
  await new Promise((ok) => fake.listen(0, "127.0.0.1", ok));
  const omemUrl = `http://127.0.0.1:${fake.address().port}`;
  // 和 shots.mjs 一样临时给构建的 manifest 加上主机权限（「选择」截图要 <all_urls>），结束时还原
  const originalManifest = await readFile(manifestPath, "utf8");
  const manifest = JSON.parse(originalManifest);
  manifest.host_permissions = [...new Set([...(manifest.host_permissions ?? []), "http://127.0.0.1/*", "<all_urls>"])];
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const server = await createServer({ root, configFile: false, cacheDir: join(root, "node_modules", ".cache", `vite-store-${process.pid}`), plugins: [vue()], server: { port: 0, host: "127.0.0.1" }, logLevel: "error" });
  await server.listen();
  const origin = server.resolvedUrls.local[0].replace(/\/$/, "");
  const profile = join(root, "node_modules", ".cache", `store-${process.pid}`);
  const browser = await chromium.launchPersistentContext(profile, {
    headless: true,
    channel: "chromium",
    colorScheme: "light",
    reducedMotion: "reduce",
    locale: "zh-CN",
    // 不用 Playwright 的视口模拟：「选择」的截图走 captureVisibleTab，截的是真实窗口，模拟的视口和窗口对不上时裁出来是空的。
    // 窗口就开成网页那一格的大小，「选择」那一页不改视口；别的页面拍之前各自 setViewportSize。
    viewport: null,
    args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`, "--no-first-run", `--window-size=${PAGE_W},${BODY}`]
  });
  browser.on("page", (page) => void routeShop(page));
  // 合成页另开一个不带扩展的浏览器：合成页是 about:blank，开在扩展的浏览器里会被「这一页」当成上一个网页
  const plain = await chromium.launch({ headless: true, channel: "chromium" });
  try {
    const worker = browser.serviceWorkers()[0] ?? (await browser.waitForEvent("serviceworker"));
    const extensionId = new URL(worker.url()).host;
    const extUrl = (path) => `chrome-extension://${extensionId}/${path}`;
    const connection = { id: "c-demo", name: "本机 omem", kind: "local", url: omemUrl, token: "om_demo", space: "refund", createdAt: 1 };

    // 干净的网页（DevTools 两张的上半截）
    const shop = await browser.newPage();
    await routeShop(shop);
    await shop.setViewportSize({ width: W, height: DOCK_PAGE_H });
    await shop.goto(SHOP_URL);
    await shop.locator("#bulk").waitFor();
    // 浏览器启动时自带的空白页也关掉，免得侧边栏的「这一页」落到它上面
    for (const page of browser.pages()) if (page !== shop) await page.close();
    const dockPage = await grab(shop, W, DOCK_PAGE_H);
    await shop.close();

    // 1. 侧边栏「选择」：记下两条，写一句引用一条；网页上正在选“审核中”，Shift 加选申请时间量距离
    {
      // 新开一个不改视口的网页标签（窗口本身就是 PAGE_W × BODY）
      const shop = await browser.newPage();
      await routeShop(shop);
      await shop.goto(SHOP_URL);
      await shop.locator("#bulk").waitFor();
      const side = await browser.newPage();
      await side.goto(extUrl("sidepanel.html"));
      await side.evaluate(async (conn) => {
        await new Promise((ok) => {
          const request = indexedDB.deleteDatabase("omem-pick");
          request.onsuccess = request.onerror = request.onblocked = () => ok(undefined);
        });
        await chrome.storage.local.set({ "omem.connections": [conn], "omem.connection.active": conn.id, "omem.sidepanel.view": "pick", "omem.here.settings": { allowAll: true } });
      }, connection);
      await side.reload();
      await side.locator(".omem-dot.is-ok").waitFor({ timeout: 10_000 }).catch(() => console.log("「选择」：没有连上假的 omem"));
      const tabId = await side.evaluate(async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id ?? -1, SHOP_URL);
      // 两次之间隔开：截图走 captureVisibleTab，每秒最多 2 次
      for (const [selector, count] of [[".tag.f", 1], ["#bulk", 2]]) {
        await side.evaluate((id) => chrome.runtime.sendMessage({ type: "omem-pick:start", mode: "element", tabId: id }), tabId);
        await shop.bringToFront();
        await shop.locator("omem-pick-root .toolbar").waitFor({ state: "visible" });
        await shop.click(selector);
        await shop.keyboard.press("Enter");
        await side.waitForFunction((n) => document.querySelectorAll(".record-card").length >= n, count, { timeout: 15_000 });
        await shop.waitForTimeout(1200);
        await shop.keyboard.press("Escape");
        await shop.keyboard.press("Escape");
      }
      // 「这一页」查一次：网页在前面停 3 秒多
      await shop.bringToFront();
      await shop.waitForTimeout(3800);
      await side.bringToFront();
      await side.setViewportSize({ width: SIDE_W, height: BODY });
      await side.reload();
      await side.locator(".record-card").first().waitFor();
      await side.locator("[data-testid=here-counts]").waitFor({ timeout: 8000 }).catch(() => console.log("「选择」：「这一页」没有等到计数"));
      await side.getByTestId("pick-composer").click();
      await side.keyboard.type("这条为什么失败？");
      await side.locator(".record-cite").nth(1).click();
      await side.keyboard.type("批量通过会不会跳过它");
      await side.locator(".record-row").nth(1).click();
      const sidePng = await grab(side, SIDE_W, BODY);
      // 网页：选中“审核中”，Shift 加选“申请时间”，鼠标停在主元素上
      await side.evaluate((id) => chrome.runtime.sendMessage({ type: "omem-pick:start", mode: "element", tabId: id }), tabId);
      await shop.bringToFront();
      await shop.locator("omem-pick-root .toolbar").waitFor({ state: "visible" });
      await shop.click("#tag-2");
      await shop.click("#time-2", { modifiers: ["Shift"] });
      await shop.hover("#tag-2");
      const pagePng = await grab(shop, PAGE_W, BODY);
      await shop.keyboard.press("Escape");
      await shop.keyboard.press("Escape");
      await side.close();
      await shop.close();
      await writeComposite(plain, "01-pick.png", "选中页面内容，直接问 omem", "side", { page: pagePng, side: sidePng });
    }

    // 2. DevTools「Mock」：复用 shots-mock.mjs 的流程，只在它拍 panel-mock 时按合成的尺寸另拍一份
    {
      let panelPng = null;
      const shoot = async (page, name) => {
        if (name !== "panel-mock") return;
        panelPng = await grab(page, W, DOCK_PANEL_H);
      };
      await shootMock({ browser, extUrl, shoot, wanted: (name) => name === "panel-mock", omemUrl, api: mockApi, log: () => undefined });
      if (!panelPng) throw new Error("Mock：没有拍到面板");
      await writeComposite(plain, "02-mock.png", "接口变体和场景，一处编好", "dock", { page: dockPage, panel: panelPng });
    }

    // 3. DevTools 网络页：e2e 的 harness 模拟 DevTools API，几条请求（一条 500），点开第一条看响应
    {
      const page = await browser.newPage();
      await page.setViewportSize({ width: W, height: DOCK_PANEL_H });
      await page.goto(`${origin}/e2e/panel-network-harness.html`);
      await page.getByTestId("panel-tab-network").waitFor();
      for (const [method, url, body, requestBody] of [
        ["GET", `${SITE}/api/refunds?status=pending&page=1`, JSON.stringify({ list: [{ id: "r-88102", merchant: "华东一店", amount: 58, status: "pending" }, { id: "r-88117", merchant: "华东二店", amount: 300, status: "pending" }, { id: "r-88131", merchant: "华东一店", amount: 128.5, status: "failed", failReason: "余额不足" }], total: 3 })],
        ["POST", `${SITE}/api/refunds/batch-approve`, JSON.stringify({ ok: true, approved: 4 }), JSON.stringify({ ids: ["r-88102", "r-88117", "r-88120", "r-88136"] })],
        ["GET", `${SITE}/api/merchants/m-20931/settlement-accounts?include=bank,limits`, JSON.stringify({ accounts: [] })],
        ["GET", `${SITE}/api/me`, JSON.stringify({ data: { user: { name: "小王" } } })],
        ["GET", `${SITE}/api/refunds/summary`, JSON.stringify({ pending: 6, failed: 1 })]
      ]) {
        await page.evaluate(([m, u, b, q]) => window.__omemHarness.emitRequest({ method: m, url: u, responseBody: b, requestBody: q }), [method, url, body, requestBody]);
      }
      await page.getByTestId("request-row").first().click();
      await page.getByTestId("detail-tab-response").click();
      await page.getByTestId("response-json-toggle").click();
      // 展开失败的那一条（带失败原因）
      await page.locator(".json-tree-row").filter({ hasText: "Object(5)" }).locator(".json-tree-toggle").first().click().catch(() => console.log("网络页：没有展开第三条"));
      const panelPng = await grab(page, W, DOCK_PANEL_H);

      // 登录态（备选）：同一个 harness，四份档案，第二份在用
      await page.getByTestId("panel-tab-user-state").click();
      await page.evaluate(() => {
        const now = Date.now();
        const day = 86_400_000;
        const scope = { origin: "https://shop.example.test", topLevelSite: "https://example.test", frameUrl: "https://shop.example.test/admin" };
        const cookie = (name, length, httpOnly = false) => ({ name, value: "x".repeat(length), domain: ".example.test", path: "/", secure: true, httpOnly });
        const profile = (id, name, patterns, enabled, updatedAt, cookies, local) => ({
          id, name, enabled, matchPatterns: patterns, controls: { cookie: true, webStorage: !!local }, applyMode: "patch-only",
          cookieJar: cookies, storageByScope: local ? { s: { scope, localStorage: local, sessionStorageByTab: {} } } : {}, createdAt: updatedAt, updatedAt
        });
        return chrome.storage.local.set({
          "omem.userStateProfiles": [
            profile("p-a", "测试账号 A · 商家", ["*.example.test"], false, now - 3 * day, [cookie("session_id", 64, true)], null),
            profile("p-b", "测试账号 B · 代理商", ["*.example.test", "https://sso.example.test/*"], true, now - day, [cookie("session_id", 64, true), cookie("csrf_token", 32), cookie("_ga", 26)], { "auth.accessToken": "y".repeat(412), "refund.table.columns": "z".repeat(188) }),
            profile("p-c", "平台运营（只读）", ["*.example.test"], false, now - 9 * day, [cookie("session_id", 64, true)], null),
            profile("p-d", "小林的测试账号", ["https://console.example.test/*"], false, now - day, [], null)
          ],
          "omem.activeUserStateProfileId": "p-b"
        });
      });
      await page.getByTestId("user-state-keys").waitFor({ timeout: 5000 }).catch(() => console.log("登录态：没有等到存了什么"));
      const loginPng = await grab(page, W, DOCK_PANEL_H);
      await page.close();
      await writeComposite(plain, "03-network.png", "看清每一条请求和响应", "dock", { page: dockPage, panel: panelPng });
      await writeComposite(plain, "alt-04-login.png", "测试账号登录态，一键切换", "dock", { page: dockPage, panel: loginPng });
    }

    // 4. 设备模拟：居中的手机预览（扩展自己的页面，整张）
    {
      const page = await browser.newPage();
      await routeShop(page);
      await page.setViewportSize({ width: W, height: BODY });
      await page.goto(extUrl(`simulator.html?${new URLSearchParams({ url: SHOP_URL, profile: "iphone-15" })}`));
      await page.getByTestId("simulator-frame").waitFor({ timeout: 10_000 }).catch(() => console.log("模拟器：没有等到画布"));
      await page.waitForTimeout(1200);
      const full = await grab(page, W, BODY);
      await page.close();
      await writeComposite(plain, "04-device.png", "手机尺寸预览这一页", "full", { full });
    }

    // 5. 侧边栏「操作」：复用 shots-act.mjs，助手在第 4 步点「批量通过」，写请求等你批准（不在场），网页顶上是“助手在操作”的胶囊
    {
      let sidePng = null;
      let pagePng = null;
      const shoot = async (page, name) => {
        if (name !== "side-act-400-away") return;
        const target = browser.pages().find((item) => item.url() === SHOP_URL && !item.isClosed());
        // shots-act.mjs 开网页时它还是 about:blank：切到它停一下再切回侧边栏，「这一页」才是这个网页（切回来以后它仍不是前台标签页）
        if (target) {
          await target.bringToFront();
          await target.waitForTimeout(1500);
          await page.bringToFront();
          await page.locator("[data-testid=here-counts]").waitFor({ timeout: 8000 }).catch(() => console.log("「操作」：「这一页」没有等到计数"));
        }
        sidePng = await grab(page, SIDE_W, BODY);
        if (target) pagePng = await grab(target, PAGE_W, BODY);
      };
      await shootAct({ browser, extUrl, shoot, wanted: (name) => name.startsWith("side-act"), omemUrl, api: actApi });
      if (!sidePng || !pagePng) throw new Error("「操作」：没有拍到侧边栏或网页");
      await writeComposite(plain, "05-act.png", "助手操作网页，写请求先问", "side", { page: pagePng, side: sidePng });
    }
  } finally {
    await plain.close();
    await browser.close();
    await server.close();
    fake.close();
    await writeFile(manifestPath, originalManifest);
    await rm(profile, { recursive: true, force: true }).catch(() => undefined);
    await rm(join(root, "node_modules", ".cache", `vite-store-${process.pid}`), { recursive: true, force: true }).catch(() => undefined);
  }
}

// ---------- 小宣传图、商店用的图标 ----------

async function shootTileAndIcon() {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  try {
    if (want("tile")) {
      const page = await browser.newPage({ viewport: { width: 440, height: 280 } });
      await page.setContent(tileHtml(), { waitUntil: "load" });
      await page.waitForTimeout(200);
      await writeFile(join(outDir, "promo-small-440x280.png"), toRgbPng(await page.screenshot({ type: "png" })));
      results.push("promo-small-440x280.png");
      await page.close();
    }
    if (want("icon")) {
      const icon = JSON.parse(await readFile(join(root, "public", "manifest.json"), "utf8")).icons["128"];
      const box = opaqueBox(await readFile(join(root, "public", icon)));
      const ok = box.left >= 16 && box.top >= 16 && box.right <= 111 && box.bottom <= 111;
      console.log(`manifest 的 128 图标 ${icon}：${box.width}×${box.height}，图案占 x ${box.left}–${box.right}、y ${box.top}–${box.bottom}（要求在 16–111 以内）：${ok ? "符合" : "不符合"}`);
      if (!ok) {
        // 同一张 SVG 缩到 96×96 放在 128×128 的正中，四周透明
        for (const [name, svg] of [["icon-128-store.png", icon.replace(/-128\.png$/, ".svg")], ["icon-128-store-active.png", "icons/icon-active.svg"]]) {
          const source = await readFile(join(root, "public", svg), "utf8");
          const page = await browser.newPage({ viewport: { width: 128, height: 128 } });
          await page.setContent(`<!doctype html><html><head><style>html,body{margin:0;background:transparent}div{width:96px;height:96px;margin:16px}svg{display:block;width:96px;height:96px}</style></head><body><div>${source}</div></body></html>`);
          const png = await page.screenshot({ type: "png", omitBackground: true });
          await writeFile(join(outDir, name), png);
          const check = opaqueBox(png);
          console.log(`${name}：图案占 x ${check.left}–${check.right}、y ${check.top}–${check.bottom}`);
          results.push(name);
          await page.close();
        }
      }
    }
  } finally {
    await browser.close();
  }
}

// ---------- 安装包 ----------

async function listFiles(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listFiles(full)));
    else out.push(full);
  }
  return out;
}

/** 最小的 zip 写法（deflate，文件名 UTF-8）：zip 的根就是 dist/，manifest.json 在最上层。 */
function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  // 时间固定成 2026-01-01 00:00（DOS 格式），同样的构建打出同样的包
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const packed = deflateRawSync(data, { level: 9 });
    const crc = crc32(data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, packed);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + packed.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

/** manifest 里引用到的文件（图标、页面、service worker、沙箱页），打包前核对都在。 */
function manifestRefs(manifest) {
  const refs = new Set([...Object.values(manifest.icons ?? {}), ...Object.values(manifest.action?.default_icon ?? {})]);
  for (const page of [manifest.devtools_page, manifest.options_page, manifest.action?.default_popup, manifest.background?.service_worker, manifest.side_panel?.default_path, ...(manifest.sandbox?.pages ?? [])]) if (page) refs.add(page);
  for (const item of manifest.web_accessible_resources ?? []) for (const res of item.resources ?? []) if (!res.includes("*")) refs.add(res);
  return [...refs];
}

async function pack() {
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  if (manifest.host_permissions?.includes("<all_urls>")) throw new Error("dist/manifest.json 带着截图时临时加的主机权限：重新构建再打包");
  const files = (await listFiles(extensionPath)).sort();
  const entries = [];
  for (const file of files) entries.push({ name: relative(extensionPath, file).split(sep).join("/"), data: await readFile(file) });
  const names = new Set(entries.map((entry) => entry.name));
  const missing = manifestRefs(manifest).filter((ref) => !names.has(ref.replace(/^\//, "")));
  if (missing.length) throw new Error(`manifest 引用的文件不在构建产物里：${missing.join("、")}`);
  console.log(`构建产物 ${entries.length} 个文件：`);
  for (const entry of entries) console.log(`  ${String(entry.data.length).padStart(8)}  ${entry.name}`);
  // 只列出来，不剔除：测试页、fixture、source map 留不留由本人定
  const testOnly = entries.filter((entry) => /(^|\/)(test-page|testPage|fixtures\/|.*fixture)|\.map$/.test(entry.name)).map((entry) => entry.name);
  if (testOnly.length) console.log(`测试用的文件（照原样留着）：${testOnly.join("、")}`);
  // inject/ 下面若有 public/ 的整份副本（第二份 manifest.json、图标），也只提示
  const copied = entries.filter((entry) => entry.name.startsWith("inject/") && names.has(entry.name.slice("inject/".length))).map((entry) => entry.name);
  if (copied.length) console.log(`inject/ 里和根目录重复的文件：${copied.join("、")}`);
  const zipName = `omem-chrome-${manifest.version}.zip`;
  const zip = buildZip(entries);
  await writeFile(join(outDir, zipName), zip);
  results.push(zipName);
  console.log(`${zipName}：${zip.length} 字节，${entries.length} 个文件`);
}

try {
  if (want("shots")) await shootStore();
  if (want("tile") || want("icon")) await shootTileAndIcon();
  if (want("zip")) await pack();
} finally {
  fake.close();
}
for (const file of results) console.log(`  ${file}  ${(await stat(join(outDir, file))).size} 字节`);
console.log(`已写入 ${outDir}`);
