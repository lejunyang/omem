// Chrome 应用商店的素材：5 张 1280×800 的截图（网页 + 扩展界面合成在一张图里，另有一张备选）、每张一份 2560×1600 的 @2x 大图、
// 440×280 的小宣传图、扩展图标的核对（manifest 的 128 图标要图案在中间 96×96、四周各留 16 像素透明）、扩展的安装包 zip。
// 用法：pnpm --filter omem-chrome run build && node chrome/scripts/shots-store.mjs [输出目录] [--only=shots,tile,icon,zip]
// 输出目录也可以用环境变量 OMEM_STORE_OUT 指定，都没给就是当前目录下的 store-assets。
//
// 清晰度：商店只收 1280×800。第一版按 1:1 排，字和控件在图里很小、看着糊。现在按逻辑尺寸 1024×640 排版，
// 再按 1.25 倍输出 1280×800（@2x 那份按 2.5 倍输出 2560×1600）：字和控件比第一版大一圈，每张只讲一件事。
// 各个界面在真实构建里拍，扩展所在的浏览器整体按 2.5 倍渲染（--force-device-scale-factor），拍下来的图在两种输出里都只缩不放。
// Playwright 的 setViewportSize 会把像素比改回 1：这里定尺寸用 CDP 的 Emulation.setDeviceMetricsOverride、截图用 Page.captureScreenshot。
// 拍好的图放进合成页（顶上一行标题条：标志、「omem 助手」、一句不超过 12 字的标题；颜色和字体用扩展自己的 token）里截一张。真实的 Chrome 窗口边框不画。
//
// 演示数据全是虚构的：示例商城 · 退款改造，站点 shop.example.test，人是小王、小林。演示网页的结构取 src/overlay-demo.html，
// 样式另写一份简洁的浅色版（STORE_SHOP_CSS）：overlay-demo 那份故意和 omem 不像，是给浮层截图看对比用的，不改它。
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

// ---------- 演示网站：示例商城的商家后台（结构取 src/overlay-demo.html，样式换成简洁的浅色版，补上「操作」要点的几个元素） ----------

const SITE = "https://shop.example.test";
const SHOP_URL = `${SITE}/admin/refunds`;
const demoHtml = await readFile(join(root, "src", "overlay-demo.html"), "utf8");

// 商店图里的网页：白底、细边框、留白足、中性灰字，只用一个克制的强调色（取扩展 token 的 --accent），顶栏也是浅色。
// 状态是小而淡的标签（浅灰底 + 一个小色点），不用大色块和重阴影。颜色值抄自扩展的 tokens.css 浅色那一块，
// 用 --s- 前缀：不和页面浮层（Shadow DOM 里自己的 --ink 那些）撞名。
const STORE_SHOP_CSS = `
:root {
  --s-bg: #ffffff; --s-soft: #fafaf8; --s-sunken: #f3f2ee; --s-ink: #1f2328; --s-ink-2: #4b5059; --s-muted: #7a7f88;
  --s-line: #ebe9e4; --s-line-strong: #dcd9d2; --s-accent: #2f5bd3;
  --s-amber: #c08a2e; --s-red: #c4554f; --s-green: #4f9a6b;
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--s-bg); }
.site { display: grid; grid-template-rows: 52px 1fr; height: 100vh; color: var(--s-ink); font: 14px/1.5 "Inter", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif; -webkit-font-smoothing: antialiased; }
.site header { display: flex; gap: 12px; align-items: center; padding: 0 24px; background: var(--s-bg); border-bottom: 1px solid var(--s-line); }
.site header b { font-size: 15px; font-weight: 650; letter-spacing: 0.2px; }
.site header b::after { content: "商家后台"; margin-left: 10px; padding-left: 10px; color: var(--s-muted); font-weight: 400; font-size: 13.5px; border-left: 1px solid var(--s-line-strong); }
.site header b { white-space: nowrap; }
.site header span { padding: 1px 9px; color: var(--s-muted); font-size: 12px; white-space: nowrap; border: 1px solid var(--s-line); border-radius: 999px; }
.site header .who { display: inline-flex; gap: 8px; align-items: center; margin-left: auto; padding: 0; color: var(--s-ink-2); font-size: 13px; border: 0; }
.site header .who::before { content: "王"; display: grid; place-items: center; width: 24px; height: 24px; color: var(--s-ink-2); font-size: 12px; background: var(--s-sunken); border-radius: 999px; }
.body { display: grid; grid-template-columns: 176px 1fr; min-height: 0; }
nav { display: grid; gap: 2px; align-content: start; padding: 16px 12px; background: var(--s-bg); border-right: 1px solid var(--s-line); }
nav a { display: block; padding: 6px 12px; color: var(--s-muted); text-decoration: none; border-radius: 6px; }
nav a.on { color: var(--s-ink); font-weight: 600; background: var(--s-sunken); }
main { display: grid; gap: 18px; align-content: start; min-width: 0; padding: 24px 28px; overflow: hidden; }
h1 { margin: 0; font-size: 20px; font-weight: 650; letter-spacing: 0.2px; }
.stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; }
.stat { padding: 14px 16px; background: var(--s-bg); border: 1px solid var(--s-line); border-radius: 10px; }
.stat small { color: var(--s-muted); font-size: 12.5px; }
.stat div { margin-top: 2px; font-size: 22px; font-weight: 600; font-variant-numeric: tabular-nums; }
.tbar { display: flex; gap: 8px; align-items: center; }
.tbar .grow { flex: 1; }
.tbar input { flex: 0 1 240px; min-width: 120px; height: 32px; padding: 0 12px; color: var(--s-ink); font: inherit; font-size: 13.5px; background: var(--s-bg); border: 1px solid var(--s-line-strong); border-radius: 8px; outline: none; }
.tbar input::placeholder { color: var(--s-muted); }
.sbtn { height: 32px; padding: 0 14px; color: var(--s-ink); font: inherit; font-size: 13.5px; white-space: nowrap; background: var(--s-bg); border: 1px solid var(--s-line-strong); border-radius: 8px; }
.sbtn.pri { color: #fff; font-weight: 500; background: var(--s-accent); border-color: var(--s-accent); }
.tbar .lnk { height: 32px; padding: 0 6px; color: var(--s-muted); font: inherit; font-size: 13.5px; white-space: nowrap; background: none; border: 0; }
table.t { width: 100%; border: 1px solid var(--s-line); border-spacing: 0; border-radius: 10px; overflow: hidden; font-variant-numeric: tabular-nums; }
.t th, .t td { padding: 11px 14px; font-size: 13.5px; text-align: left; white-space: nowrap; border-bottom: 1px solid var(--s-line); }
.t tr:last-child td { border-bottom: 0; }
.t th { color: var(--s-muted); font-size: 12.5px; font-weight: 500; background: var(--s-soft); }
.t th.c { width: 40px; }
.t td:nth-child(2) { color: var(--s-ink-2); }
.tag { display: inline-flex; gap: 6px; align-items: center; padding: 1px 8px 1px 7px; color: var(--s-ink-2); font-size: 12px; line-height: 18px; background: var(--s-sunken); border-radius: 999px; }
.tag::before { content: ""; width: 6px; height: 6px; border-radius: 999px; background: var(--s-muted); }
.tag.p::before { background: var(--s-amber); }
.tag.f::before { background: var(--s-red); }
.tag.o::before { background: var(--s-green); }
.cb { position: relative; display: inline-block; width: 15px; height: 15px; vertical-align: -3px; background: var(--s-bg); border: 1px solid var(--s-line-strong); border-radius: 4px; }
.cb.on { background: var(--s-accent); border-color: var(--s-accent); }
.cb.on::after { content: ""; position: absolute; left: 4.5px; top: 1.5px; width: 4px; height: 8px; border: solid #fff; border-width: 0 1.6px 1.6px 0; transform: rotate(45deg); }
#login:empty { display: none; }
@media (max-width: 760px) {
  .body { grid-template-columns: 1fr; }
  nav { display: none; }
  main { padding: 20px 22px; }
  .t th, .t td { padding: 10px 12px; }
}
`;

// shots-act.mjs 的任务会点 #filter、#check-all、#bulk、#export、#remark、#drop：这里把演示页的输入框和按钮对上这些 id，
// #bulk、#remark、#export、#drop 各发一个写请求（和 shots-act.mjs 的 SHOP_HTML 一样），窄的时候收起左侧导航。
const SHOP_HTML = demoHtml
  .replace(/<!--[\s\S]*?-->/, "")
  .replace("<header><b>示例商城 · 商家后台</b>", "<header><b>示例商城</b>")
  .replace('<link rel="stylesheet" href="./overlay-demo/overlay-demo.css" />', `<style>${STORE_SHOP_CSS}</style>`)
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
if (!SHOP_HTML.includes('id="drop"') || !SHOP_HTML.includes("<header><b>示例商城</b>") || SHOP_HTML.includes("overlay-demo.css") || SHOP_HTML.includes("main.ts")) throw new Error("演示页的结构变了：shots-store.mjs 里的替换对不上 src/overlay-demo.html");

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

// 逻辑尺寸（CSS 像素）。输出：商店那份 ×1.25 = 1280×800，@2x 那份 ×2.5 = 2560×1600。
const W = 1024;
const H = 640;
const OUTPUTS = [
  { suffix: "", scale: 1.25 },
  { suffix: "@2x", scale: 2.5 }
];
// 拍界面时的像素比：取两种输出里大的那个，合成时只缩不放
const SOURCE_SCALE = 2.5;
const BAR = 44;
const BODY = H - BAR;
const SIDE_W = 360;
const PAGE_W = W - SIDE_W - 1;
const DOCK_PAGE_H = 168;
const DOCK_PANEL_H = BODY - DOCK_PAGE_H - 1;
const tokens = await readFile(join(root, "src", "shared", "ui", "tokens.css"), "utf8");
// 扩展的图标（和文档站的 logo 同一个图形：深色圆角方块 + 白色圆环），标题条和宣传图都用它
const iconSvg = (await readFile(join(root, "public", "icons", "icon.svg"), "utf8")).trim();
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
html, body { margin: 0; width: ${W}px; height: ${H}px; overflow: hidden; background: var(--bg); -webkit-font-smoothing: antialiased; }
.bar { display: flex; gap: 10px; align-items: center; height: ${BAR}px; padding: 0 18px; color: var(--ink); font-family: var(--sans); background: var(--panel); border-bottom: 1px solid var(--line); }
.bar svg { width: 22px; height: 22px; flex: none; }
.bar .name { font-size: 14px; font-weight: 650; }
.bar .sep { width: 1px; height: 16px; margin: 0 4px; background: var(--line-strong); }
.bar .title { color: var(--ink-2); font-size: 14.5px; font-weight: 500; }
.row { display: flex; height: ${BODY}px; }
.col { display: flex; flex-direction: column; height: ${BODY}px; }
img { display: block; flex: none; }
.vline { flex: none; width: 1px; background: var(--line); }
.hline { flex: none; height: 1px; background: var(--line); }
</style></head><body><div class="bar">${iconSvg}<span class="name">omem 助手</span><i class="sep"></i><span class="title">${title}</span></div>${body}</body></html>`;
}

/** 小宣传图（440×280）：标志、名字、一句话，底下一排能做的事，版面撑满。 */
function tileHtml() {
  return `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><style>${tokens}
* { box-sizing: border-box; }
html, body { margin: 0; width: 440px; height: 280px; overflow: hidden; -webkit-font-smoothing: antialiased; }
body { display: flex; flex-direction: column; justify-content: space-between; padding: 30px 32px 28px; color: var(--ink); font-family: var(--sans); background: var(--panel); }
.head { display: flex; gap: 18px; align-items: center; }
.head svg { width: 76px; height: 76px; flex: none; }
h1 { margin: 0; font-size: 44px; font-weight: 700; letter-spacing: 0.5px; }
p { margin: 0; color: var(--ink-2); font-size: 20px; line-height: 1.5; }
.chips { display: flex; gap: 8px; }
.chips span { flex: 1 1 auto; padding: 4px 10px; color: var(--ink-2); font-size: 14px; text-align: center; border: 1px solid var(--line-strong); border-radius: 999px; }
</style></head><body><div class="head">${iconSvg}<h1>omem 助手</h1></div><p>把网页上的内容、报错和操作<br>交给自己部署的 omem</p><div class="chips"><span>选择</span><span>录制</span><span>Mock</span><span>网络</span><span>助手操作</span></div></body></html>`;
}

// 每个页面一个 CDP 会话：会话断开时它设的尺寸也会撤掉，所以留着不断
const cdpSessions = new WeakMap();
async function cdp(page) {
  if (!cdpSessions.has(page)) cdpSessions.set(page, await page.context().newCDPSession(page));
  return cdpSessions.get(page);
}

/** 页面的视口定成逻辑尺寸 width × height、SOURCE_SCALE 倍（代替 setViewportSize，见文件开头）。 */
async function sizePage(page, width, height) {
  await (await cdp(page)).send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: SOURCE_SCALE, mobile: false });
}

/** 把一页按逻辑尺寸 width × height、SOURCE_SCALE 倍拍成 PNG Buffer（不落盘，交给合成页）。 */
async function grab(page, width, height, options = {}) {
  const session = await cdp(page);
  await sizePage(page, width, height);
  await page.waitForTimeout(450);
  if (options.trim) await trimPartial(page);
  const { data } = await session.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  return Buffer.from(data, "base64");
}

/**
 * 滚动区最底下被截了一半的行藏起来（第一版「操作」页最后一条记录只露出半行）：
 * 列表行（li）和表单里的一项（.ui-field）跨过所在滚动区（或视口）的底边就设成不可见；
 * 一个列表的行全藏了，连它所在的那一节（标题）一起藏。
 */
async function trimPartial(page) {
  await page.evaluate(() => {
    /** 元素实际能露出来的下沿：往上找会裁内容的祖先（overflow 不是 visible），取它们和视口里最靠上的那个 */
    const clipBottom = (el) => {
      let bottom = window.innerHeight;
      for (let node = el.parentElement; node; node = node.parentElement) {
        if (getComputedStyle(node).overflowY !== "visible") bottom = Math.min(bottom, node.getBoundingClientRect().bottom);
      }
      return bottom;
    };
    for (const el of document.querySelectorAll("li, .ui-field")) {
      const rect = el.getBoundingClientRect();
      const bottom = clipBottom(el);
      if (rect.height && rect.top < bottom && rect.bottom > bottom + 0.5) el.style.visibility = "hidden";
    }
    for (const list of document.querySelectorAll("ol, ul")) {
      const rect = list.getBoundingClientRect();
      const bottom = clipBottom(list);
      if (!(rect.top < bottom && rect.bottom > bottom)) continue;
      const shown = [...list.children].some((li) => li.style.visibility !== "hidden" && li.getBoundingClientRect().top < bottom);
      if (!shown) (list.closest("section") ?? list).style.visibility = "hidden";
    }
  });
}

/** 让这个标签页所在的窗口里网页的可视区正好是 width × height（「选择」的截图走 captureVisibleTab，截的是真实窗口，不能靠模拟视口）。 */
async function fitWindow(page, width, height) {
  const session = await cdp(page);
  const { windowId } = await session.send("Browser.getWindowForTarget");
  for (let i = 0; i < 3; i++) {
    const [w, h] = await page.evaluate(() => [window.innerWidth, window.innerHeight]);
    // 窗口按整数 DIP 设，乘上 2.5 倍以后可视区可能差 1 个逻辑像素：差 1 以内就算对上（最后拍网页时 grab 还会再定一次尺寸）
    if (Math.abs(w - width) <= 1 && Math.abs(h - height) <= 1) return;
    const { bounds } = await session.send("Browser.getWindowBounds", { windowId });
    await session.send("Browser.setWindowBounds", { windowId, bounds: { width: bounds.width + width - w, height: bounds.height + height - h } });
    await page.waitForTimeout(300);
  }
  console.log(`「选择」：网页可视区没能调到 ${width}×${height}（现在 ${(await page.evaluate(() => [window.innerWidth, window.innerHeight])).join("×")}）`);
}

const results = [];
/** 合成页按两种倍数各截一张：商店用的 1280×800 和 @2x 的 2560×1600。 */
async function writeComposite(browser, file, title, layout, images) {
  const html = composeHtml(title, layout, images);
  for (const { suffix, scale } of OUTPUTS) {
    const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: scale });
    await page.setContent(html, { waitUntil: "load" });
    await page.waitForTimeout(200);
    const name = file.replace(/\.png$/, `${suffix}.png`);
    await writeFile(join(outDir, name), toRgbPng(await page.screenshot({ type: "png" })));
    results.push(name);
    await page.close();
  }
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
    // 「选择」那一页用 fitWindow 把窗口调到网页那一格的大小；别的页面拍之前由 grab 用 CDP 定尺寸。
    // 整个浏览器按 SOURCE_SCALE 倍渲染：captureVisibleTab 截出来的记录缩略图也是高清的。
    viewport: null,
    args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`, "--no-first-run", `--window-size=${PAGE_W},${BODY}`, `--force-device-scale-factor=${SOURCE_SCALE}`]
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
    await shop.goto(SHOP_URL);
    await shop.locator("#bulk").waitFor();
    // 浏览器启动时自带的空白页也关掉，免得侧边栏的「这一页」落到它上面
    for (const page of browser.pages()) if (page !== shop) await page.close();
    const dockPage = await grab(shop, W, DOCK_PAGE_H);
    await shop.close();

    // 1. 侧边栏「选择」：记下两条（三个统计数的那一块、「批量通过」按钮），展开统计那一条，写一句引用它；
    //    网页上正在选“审核中”，Shift 加选申请时间量距离。展开的那条选大块的：第一版展开的是一个小标签，缩略图被放大得发糊。
    {
      // 新开一个不改视口的网页标签，窗口调到 PAGE_W × BODY
      const shop = await browser.newPage();
      await routeShop(shop);
      await shop.goto(SHOP_URL);
      await shop.locator("#bulk").waitFor();
      await fitWindow(shop, PAGE_W, BODY);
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
      for (const [selector, count] of [[".stats", 1], ["#bulk", 2]]) {
        await side.evaluate((id) => chrome.runtime.sendMessage({ type: "omem-pick:start", mode: "element", tabId: id }), tabId);
        await shop.bringToFront();
        await shop.locator("omem-pick-root .toolbar").waitFor({ state: "visible" });
        if (selector === ".stats") {
          // 点在两张统计卡中间的空隙上：选中的是整排统计（.stats），不是其中一张
          const at = await shop.evaluate(() => {
            const [a, b] = [...document.querySelectorAll(".stat")].map((el) => el.getBoundingClientRect());
            return { x: (a.right + b.left) / 2, y: (a.top + a.bottom) / 2 };
          });
          await shop.mouse.move(at.x, at.y);
          await shop.mouse.click(at.x, at.y);
        } else await shop.click(selector);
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
      await side.reload();
      await side.locator(".record-card").first().waitFor();
      await side.locator("[data-testid=here-counts]").waitFor({ timeout: 8000 }).catch(() => console.log("「选择」：「这一页」没有等到计数"));
      // 列表新的在上：nth(1) 是第一条记下的（统计那一块）
      await side.getByTestId("pick-composer").click();
      await side.keyboard.type("今日退款");
      await side.locator(".record-cite").nth(1).click();
      await side.keyboard.type("算不算失败的那笔？");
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
      await writeComposite(plain, "01-pick.png", "选中页面内容，直接提问", "side", { page: pagePng, side: sidePng });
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
      await sizePage(page, W, DOCK_PANEL_H);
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

    // 4. 设备模拟：居中模拟器，左边设备选择那一栏，手机横过来铺满画布（第一版竖屏的手机只占画布中间一小条，两侧大片空白）
    {
      const page = await browser.newPage();
      await routeShop(page);
      await sizePage(page, W, BODY);
      await page.goto(extUrl(`simulator.html?${new URLSearchParams({ url: SHOP_URL, profile: "iphone-15" })}`));
      await page.getByTestId("simulator-frame").waitFor({ timeout: 10_000 }).catch(() => console.log("模拟器：没有等到画布"));
      await page.getByTestId("simulator-orientation").getByText("横屏").click();
      await page.getByRole("button", { name: "应用并载入" }).click();
      await page.waitForFunction(() => /852 × 393/.test(document.querySelector(".sim-caption")?.textContent ?? ""), null, { timeout: 10_000 }).catch(() => console.log("模拟器：没有换成横屏"));
      await page.waitForTimeout(1500);
      // 点「横屏」「应用并载入」时左栏跟着滚下去了：滚回顶上，让设备预设那一项露出来
      await page.evaluate(() => document.querySelectorAll("*").forEach((el) => { if (el.scrollTop) el.scrollTop = 0; }));
      const full = await grab(page, W, BODY, { trim: true });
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
        // 等批准的那条写请求是这张图要讲的事：滚到它整个露出来（上面在不在场那一块往上滚走一截）。
        // trim：再往下“最近的记录”跨过底边的行藏掉（第一版最后一行只露出半行）
        await sizePage(page, SIDE_W, BODY);
        await page.waitForTimeout(300);
        // 先让任务卡顶到滚动区上沿（留 10px），上面那块整块滚走、不留半截字；等批准那条放不下时再退回“刚好露出它”
        await page.evaluate(() => {
          const task = document.querySelector("[data-testid=act-task]");
          const pending = document.querySelector("[data-testid=act-pending]");
          if (!pending) return;
          if (task) {
            task.scrollIntoView({ block: "start" });
            let scroller = task.parentElement;
            while (scroller && getComputedStyle(scroller).overflowY === "visible") scroller = scroller.parentElement;
            scroller?.scrollBy(0, -10);
          }
          if (pending.getBoundingClientRect().bottom > window.innerHeight) pending.scrollIntoView({ block: "end" });
        });
        sidePng = await grab(page, SIDE_W, BODY, { trim: true });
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

// ---------- 小宣传图、图标核对 ----------

async function shootTileAndIcon() {
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  try {
    if (want("tile")) {
      // 商店用 440×280；另出一份 2 倍的给别处用
      for (const [name, scale] of [["promo-small-440x280.png", 1], ["promo-small-440x280@2x.png", 2]]) {
        const page = await browser.newPage({ viewport: { width: 440, height: 280 }, deviceScaleFactor: scale });
        await page.setContent(tileHtml(), { waitUntil: "load" });
        await page.waitForTimeout(200);
        await writeFile(join(outDir, name), toRgbPng(await page.screenshot({ type: "png" })));
        results.push(name);
        await page.close();
      }
    }
    if (want("icon")) {
      // 图标在扩展里（public/icons，由 scripts/make-icons.mjs 生成）：这里只核对 manifest 引用的每一个的尺寸和版式
      const manifest = JSON.parse(await readFile(join(root, "public", "manifest.json"), "utf8"));
      const refs = [...Object.entries(manifest.icons ?? {}).map(([size, file]) => ["icons", size, file]), ...Object.entries(manifest.action?.default_icon ?? {}).map(([size, file]) => ["action", size, file])];
      for (const [where, size, file] of refs) {
        const box = opaqueBox(await readFile(join(root, "public", file)));
        const n = Number(size);
        // 商店的 128 图标：图案在中间 96×96（四周各 16 像素透明）；其余满幅
        const store = where === "icons" && n === 128;
        const ok = box.width === n && box.height === n && (store ? box.left >= 16 && box.top >= 16 && box.right <= 111 && box.bottom <= 111 : box.left <= 1 && box.top <= 1);
        console.log(`${where}.${size} ${file}：${box.width}×${box.height}，图案占 x ${box.left}–${box.right}、y ${box.top}–${box.bottom}${store ? "（要求在 16–111 以内）" : "（满幅）"}：${ok ? "符合" : "不符合"}`);
        if (!ok) process.exitCode = 1;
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
