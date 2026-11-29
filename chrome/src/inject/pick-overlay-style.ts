// 「选择」浮层自己的版式（设计稿 overlay-pick）：顶部居中的工具条、元素的盒模型、量距线、样式卡、记下后的提示。
// 按钮、分段、勾选、标签、框这些共用的样式在 overlay-kit-style.ts，颜色只用 token；这里不写死颜色，
// 只有盒模型三层沿用 DevTools 的配色（外边距橙、内边距绿、内容蓝），本人一眼认得。
export const PICK_OVERLAY_CSS = `
.layer > * { position: fixed; }
.toolbar { top: 12px; left: 50%; transform: translateX(-50%); max-width: calc(100vw - 24px); }
.toolbar .seg { overflow: hidden; }

/* 悬停时的盒模型：外边距、内边距、内容三层 */
.box-margin { background: rgba(246, 178, 107, 0.3); }
.box-padding { background: rgba(147, 196, 125, 0.34); outline: 1px solid color-mix(in srgb, var(--accent) 85%, transparent); }
.box-content { background: rgba(111, 168, 220, 0.4); }

/* 框选区域：框外压暗 */
.box.region { box-shadow: 0 0 0 100vmax rgba(20, 22, 26, 0.28); }

/* 量距：红色虚线，两头一道短竖线，中间等宽的数 */
.measure { pointer-events: none; }
.measure.h { height: 0; border-top: 1px dashed var(--danger); }
.measure.v { width: 0; border-left: 1px dashed var(--danger); }
.measure::before, .measure::after { content: ""; position: absolute; background: var(--danger); }
.measure.h::before, .measure.h::after { top: -5px; width: 1px; height: 9px; }
.measure.h::before { left: 0; } .measure.h::after { right: 0; }
.measure.v::before, .measure.v::after { left: -5px; height: 1px; width: 9px; }
.measure.v::before { top: 0; } .measure.v::after { bottom: 0; }
.measure.transient { opacity: 0.7; }
.measure-tag {
  transform: translate(-50%, -50%); padding: 2px 4px; border-radius: 3px; background: var(--danger); color: var(--bg);
  font: 600 10.5px/1 var(--mono); white-space: nowrap; pointer-events: none;
}

.region-catcher { inset: 0; pointer-events: auto; cursor: crosshair; }

/* 样式卡：主元素在左边时放右边，反之放左边 */
.style-card {
  top: 64px; right: 12px; width: 300px; max-height: calc(100vh - 120px); overflow: auto; padding: 10px 12px; font-size: 12.5px;
}
.style-card.left { right: auto; left: 12px; }
.style-card header { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; margin-bottom: 4px; }
.style-card header code { min-width: 0; font: 600 12px/1.4 var(--mono); color: var(--accent); overflow-wrap: anywhere; }
.style-card header span { flex: none; color: var(--muted); font: 11.5px var(--mono); }
.style-card .text { margin: 0 0 6px; color: var(--ink-2); overflow-wrap: anywhere; }
.style-card section { padding: 8px 0 2px; border-top: 1px solid var(--line); }
.style-card h4 { margin: 0 0 4px; color: var(--muted); font-size: 11px; font-weight: 600; letter-spacing: 0.04em; }
.style-card dl { display: grid; grid-template-columns: 76px minmax(0, 1fr); gap: 3px 8px; margin: 0; }
.style-card dt { color: var(--muted); }
.style-card dd { display: flex; align-items: center; gap: 6px; min-width: 0; margin: 0; font: 11.5px/1.5 var(--mono); overflow-wrap: anywhere; }
.swatch { width: 12px; height: 12px; flex: none; border-radius: 3px; box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--ink) 18%, transparent); }
.spacing { display: grid; gap: 4px; margin: 0; padding: 0; list-style: none; }
.spacing li { display: grid; grid-template-columns: 18px minmax(0, 1fr) auto 22px; align-items: center; gap: 6px; }
.spacing .badge-no { box-shadow: none; }
.spacing code { overflow: hidden; font: 11px var(--mono); text-overflow: ellipsis; white-space: nowrap; }
.spacing span { color: var(--danger); font: 600 11.5px var(--mono); }
.style-card .tip { margin: 8px 0 0; color: var(--muted); }
.style-card footer { display: flex; justify-content: flex-end; margin-top: 8px; }

/* 记下以后：右下角一张小卡 */
.toast { right: 16px; bottom: 16px; display: flex; align-items: center; gap: 8px; max-width: calc(100vw - 32px); padding: 6px 6px 6px 10px; font-size: 12.5px; }
.toast .ok { color: var(--ok); }
.toast.error { padding-right: 12px; color: var(--danger); }
.toast .btn { color: var(--accent); font-weight: 600; }
`;
