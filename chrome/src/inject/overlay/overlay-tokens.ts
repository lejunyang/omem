import TOKENS_CSS from "../../shared/ui/tokens.css?raw";

// 页面浮层用的 token：构建时读 shared/ui/tokens.css（和扩展其余界面、omem 网页同名同值的那一份），
// 把 :root 换成 :host，放进浮层的 Shadow DOM。这样浮层和侧边栏、popup 是同一套颜色，改 token 只改一处，不会漂。
// 深浅色跟着系统（prefers-color-scheme）：网页本身是深是浅浮层不知道，所以浮层自己带底色和边框，在两种页面上都看得清。
// 截图、组件一览可以给浮层的 host 加 data-theme="dark|light" 强制一种。

/**
 * 把 tokens.css 的三种块搬到 Shadow DOM 的宿主上：
 * - `:root:not([data-theme="light"])`（深色，跟随系统）→ `:host(:not([data-theme="light"]))`
 * - `:root[data-theme="dark"]`（深色，强制）→ `:host([data-theme="dark"])`
 * - `:root`（浅色）→ `:host`
 * 先换带条件的两种，再换剩下的 `:root`，不然前两种会被换成 `:host:not(...)` 这种在 Shadow DOM 里不生效的写法。
 */
export function scopeTokensToHost(css: string): string {
  return css
    .replace(/:root:not\(\[data-theme="light"\]\)/g, ':host(:not([data-theme="light"]))')
    .replace(/:root\[data-theme="dark"\]/g, ':host([data-theme="dark"])')
    .replace(/:root\b/g, ":host");
}

export const OVERLAY_TOKENS_CSS = scopeTokensToHost(TOKENS_CSS);
