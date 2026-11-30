// 由 omem 的标志（public/icons/icon.svg，和文档站 site/public/logo.svg 同一个图形：深色圆角方块 + 白色圆环）
// 生成扩展的 PNG 图标。用法：node chrome/scripts/make-icons.mjs（改了标志以后跑一次，生成的 PNG 进仓库）。
//
// - icon-16 / 32 / 48 / 128.png：满幅，工具栏（action.default_icon）和扩展管理页用。
// - icon-store-128.png：manifest 顶层 icons.128 用，按商店的版式：128×128 画布里图案占中间 96×96，四周各 16 像素透明。
// 小尺寸单独调圆环：按比例缩到 16 像素时环只有 1.5 像素宽、发虚，这里让环宽落在整像素上、外沿和大图的比例一样。
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const dir = fileURLToPath(new URL("../public/icons/", import.meta.url));
const INK = "#1f2328";

/** 一个边长 size 像素的标志：方块圆角是边长的 1/4；ring 是 { r, width }，单位像素，圆心在正中。 */
function mark(size, ring) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" shape-rendering="geometricPrecision"><rect width="${size}" height="${size}" rx="${size / 4}" fill="${INK}"/><circle cx="${size / 2}" cy="${size / 2}" r="${ring.r}" fill="none" stroke="#fff" stroke-width="${ring.width}"/></svg>`;
}

/** 照 32 网格的 r=7、宽 3 等比缩放；16 像素改成环宽 2（外沿 4.25 和等比一样，内孔 2.25）。 */
function ringFor(size) {
  if (size <= 16) return { r: 3.25, width: 2 };
  return { r: (7 * size) / 32, width: (3 * size) / 32 };
}

const browser = await chromium.launch({ headless: true, channel: "chromium" });
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  /** 在 canvas × canvas 的透明画布上，偏移 offset 处画一个 size 的标志，截成 PNG。 */
  async function render(canvas, size, offset) {
    await page.setViewportSize({ width: canvas, height: canvas });
    await page.setContent(`<!doctype html><html><head><style>html,body{margin:0;background:transparent}svg{position:absolute;left:${offset}px;top:${offset}px;display:block}</style></head><body>${mark(size, ringFor(size))}</body></html>`);
    return page.screenshot({ type: "png", omitBackground: true });
  }
  for (const size of [16, 32, 48, 128]) {
    await writeFile(join(dir, `icon-${size}.png`), await render(size, size, 0));
    console.log(`icon-${size}.png`);
  }
  await writeFile(join(dir, "icon-store-128.png"), await render(128, 96, 16));
  console.log("icon-store-128.png（图案 96×96，四周各 16 像素透明）");
} finally {
  await browser.close();
}
