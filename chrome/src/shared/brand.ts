// omem 的标志：深色圆角方块 + 白色圆环（和文档站 site/public/logo.svg、扩展图标 public/icons/icon.svg 同一个图形）。
// 以前界面里是在小方块里放一个文字 “o”：字形受基线和字体影响，看上去偏左下。现在一律画出来，几何居中。
// Vue 界面用 shared/ui/icons/UiBrand.vue，注入网页的浮层（不能用 Vue）用 brandSvg() 的字符串：两边读同一份几何参数。
//
// 颜色：方块填 var(--ink)、圆环描 var(--panel)。浅色主题是深底白环；深色主题 token 反过来（浅底深环），
// 和以前文字标记的反色做法一样。图标文件（PNG）不跟主题，固定深底白环。

/** 画布 32×32（和 logo.svg 一样），方块铺满。 */
export const BRAND_VIEWBOX = 32;
export const BRAND_RADIUS = 8;
export const BRAND_CENTER = 16;

/**
 * 圆环的半径和粗细。外沿半径都是 8.5（和 logo.svg 一致）；显示得很小（≤ 20 像素）时线细了会发虚，
 * 往里加粗一点（内沿从 5.5 收到 5），外沿不变，整体大小看上去一样。
 */
export function brandRing(size: number): { r: number; width: number } {
  return size <= 20 ? { r: 6.75, width: 3.5 } : { r: 7, width: 3 };
}

/** 注入浮层用的 SVG 字符串（颜色走 token；class 由调用方给，宽高由样式定）。 */
export function brandSvg(size: number, className = "brand"): string {
  const { r, width } = brandRing(size);
  const v = BRAND_VIEWBOX;
  return `<svg class="${className}" viewBox="0 0 ${v} ${v}" width="${size}" height="${size}" aria-hidden="true" focusable="false"><rect width="${v}" height="${v}" rx="${BRAND_RADIUS}" fill="var(--ink)"/><circle cx="${BRAND_CENTER}" cy="${BRAND_CENTER}" r="${r}" fill="none" stroke="var(--panel)" stroke-width="${width}"/></svg>`;
}
