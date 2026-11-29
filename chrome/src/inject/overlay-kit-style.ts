// 页面浮层共用的样式（overlay-kit.ts 放进每个浮层的 Shadow DOM）：按钮、分段、勾选、kbd、状态点、
// 悬浮条、提示胶囊、等宽标签、跟随元素的框和气泡。照设计稿 mockups/overlay.html 和 shared/ui 的组件画，
// 颜色只用 token（overlay-tokens.ts 从 shared/ui/tokens.css 换来的），不写死。各浮层自己的版式写在自己的样式里。
//
// 宿主元素上有 `all: initial` 的行内样式（挡住网页对它的样式），:host 上的普通属性会被它盖掉，
// 所以字体、颜色写在里面的 .kit 上；变量（--ink 这些）不受 all 影响，放在 :host 上照样生效。
export const OVERLAY_KIT_CSS = `
* { box-sizing: border-box; }
[hidden] { display: none !important; }
.kit {
  position: fixed; inset: 0; pointer-events: none;
  font: 13px/1.5 var(--sans); color: var(--ink); -webkit-font-smoothing: antialiased;
  letter-spacing: normal; text-align: left; text-transform: none; white-space: normal;
}
.kit > *, .kit .fixed { position: fixed; }

/* 截图时：data-capture="hide" 的（工具条、卡片、提示、控制条、红框）一律藏；data-capture="mark" 的（高亮、距离线）
   只在不要标注时藏。藏用 visibility，不改布局，恢复时不跳。 */
:host([data-capturing="all"]) [data-capture] { visibility: hidden !important; }
:host([data-capturing="chrome"]) [data-capture="hide"] { visibility: hidden !important; }

/* ---------- 图标 ---------- */
.i { width: 16px; height: 16px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
.i.sm { width: 14px; height: 14px; }
.i.xs { width: 12px; height: 12px; }

/* ---------- 悬浮条（工具条、控制条）：面板底、实线边、大阴影；深色页面上靠边框和阴影分开 ---------- */
.bar {
  pointer-events: auto; display: flex; align-items: center; gap: 6px; padding: 5px 6px; min-width: 0;
  background: var(--panel); border: 1px solid var(--line-strong); border-radius: 10px; box-shadow: var(--shadow-lg);
  white-space: nowrap;
}
.vsep { width: 1px; height: 18px; flex: none; background: var(--line); }
.brand {
  display: grid; place-items: center; width: 20px; height: 20px; flex: none; border-radius: 6px;
  color: var(--panel); background: var(--ink); font-weight: 700; font-size: 12px; line-height: 1;
}

/* ---------- 按钮（shared/ui/UiButton 的 sm / xs 两档） ---------- */
button { font: inherit; color: inherit; margin: 0; }
.btn {
  appearance: none; display: inline-flex; align-items: center; justify-content: center; gap: 4px; flex: none;
  height: 26px; padding: 0 8px; border-radius: 7px; border: 1px solid var(--line-strong); background: var(--panel);
  color: var(--ink); font-size: 12.5px; line-height: 1; white-space: nowrap; cursor: pointer;
}
.btn:hover:not(:disabled) { background-image: linear-gradient(var(--hover), var(--hover)); }
.btn:disabled { opacity: 0.45; cursor: default; }
.btn:focus-visible, .seg button:focus-visible, .check:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.btn.primary { background: var(--ink); border-color: var(--ink); color: var(--bg); }
.btn.primary:hover:not(:disabled) { background-image: none; opacity: 0.88; }
.btn.ghost { border-color: transparent; background: transparent; }
.btn.ghost:hover:not(:disabled) { background: var(--hover); }
.btn.icon { width: 26px; padding: 0; color: var(--ink-2); }
.btn.xs { height: 22px; padding: 0 6px; font-size: 12px; border-radius: 6px; }
.btn.xs.icon { width: 22px; padding: 0; }
.btn.danger { color: var(--danger); }
.btn kbd { margin-left: 2px; }
.btn.primary kbd { color: inherit; background: transparent; border-color: color-mix(in srgb, var(--bg) 40%, transparent); }

/* ---------- 分段（shared/ui/UiSegmented） ---------- */
.seg { display: inline-flex; flex: none; gap: 2px; padding: 2px; border-radius: 9px; background: var(--sunken); border: 1px solid var(--line); }
.seg button {
  appearance: none; height: 24px; padding: 0 9px; border: 0; border-radius: 7px; background: none;
  color: var(--ink-2); font-size: 12.5px; white-space: nowrap; cursor: pointer;
}
.seg button:hover { color: var(--ink); }
.seg button.on { background: var(--panel); color: var(--ink); font-weight: 550; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08); }

/* ---------- 勾选（shared/ui/UiCheckbox 的方块） ---------- */
.check {
  appearance: none; display: inline-flex; align-items: center; gap: 6px; flex: none; height: 26px; padding: 0 6px;
  border: 0; border-radius: 7px; background: none; color: var(--ink-2); font-size: 12.5px; cursor: pointer; user-select: none;
}
.check:hover { background: var(--hover); color: var(--ink); }
.check .box {
  display: inline-flex; align-items: center; justify-content: center; flex: none; width: 15px; height: 15px; border-radius: 4px;
  border: 1.5px solid var(--line-strong); background: var(--panel); color: var(--accent-ink);
}
.check .box .i { width: 11px; height: 11px; stroke-width: 2.6; }
.check[aria-checked="true"] .box { background: var(--accent); border-color: var(--accent); }
.check[aria-checked="false"] .box .i { display: none; }

/* ---------- kbd、状态点、文字 ---------- */
kbd {
  display: inline-block; padding: 0 4px; border: 1px solid var(--line-strong); border-bottom-width: 2px; border-radius: 4px;
  background: var(--panel); color: var(--muted); font: 10.5px/1.5 var(--mono);
}
.dot { display: inline-block; width: 7px; height: 7px; flex: none; border-radius: 50%; background: var(--line-strong); }
.dot.live { background: var(--danger); box-shadow: 0 0 0 3px var(--danger-soft); }
.dot.accent { background: var(--accent); }
.mono { font-family: var(--mono); }
.strong { font-weight: 600; }
.muted { color: var(--muted); }
.small { font-size: 12px; }
.grow { flex: 1; min-width: 0; }

/* ---------- 底部的快捷键提示：深色胶囊（浅色模式是墨色，深色模式是浅色），外面一圈底色，深色页面上也分得开 ---------- */
.hint-pill {
  left: 50%; bottom: 16px; transform: translateX(-50%); max-width: calc(100vw - 32px);
  padding: 4px 12px; border-radius: 999px; background: var(--ink); color: var(--bg);
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--bg) 30%, transparent), var(--shadow-lg);
  font-size: 12px; line-height: 20px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.hint-pill kbd { color: inherit; background: transparent; border-color: color-mix(in srgb, var(--bg) 40%, transparent); }

/* ---------- 等宽标签（元素的选择器和尺寸）、角标 ---------- */
.lab {
  padding: 2px 5px; border-radius: 4px; background: var(--accent); color: var(--accent-ink);
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--bg) 45%, transparent);
  font: 11px/14px var(--mono); white-space: nowrap; max-width: 360px; overflow: hidden; text-overflow: ellipsis;
}
.lab.dark { background: var(--ink); color: var(--bg); }
.lab.warn { background: var(--warn); color: var(--bg); }
.badge-no {
  display: grid; place-items: center; min-width: 18px; height: 18px; padding: 0 4px; border-radius: 9px;
  background: var(--ink); color: var(--bg); font: 600 10.5px/1 var(--sans); box-shadow: 0 0 0 2px var(--panel);
}

/* ---------- 跟随元素的框：选中（实线蓝）、加选（虚线）、正在操作（蓝框外发光）、盯住（虚线蓝）、标记（暖色） ---------- */
.box { border-radius: 4px; pointer-events: none; }
.box.sel { border: 2px solid var(--accent); background: color-mix(in srgb, var(--accent) 10%, transparent); }
.box.alt { border: 2px dashed var(--accent); }
.box.focus { border: 2px solid var(--accent); border-radius: 6px; box-shadow: 0 0 0 5px color-mix(in srgb, var(--accent) 22%, transparent); }
.box.watch { border: 1.5px dashed var(--accent); border-radius: 8px; }
.box.warn { border: 2px solid var(--warn); background: color-mix(in srgb, var(--warn) 10%, transparent); }

/* 一句说明的深色气泡，带小三角（--arrow-x 由 overlay-place.ts 算） */
.callout {
  pointer-events: auto; display: flex; align-items: center; gap: 8px; max-width: min(420px, calc(100vw - 16px));
  padding: 6px 6px 6px 10px; border-radius: 10px; background: var(--ink); color: var(--bg); box-shadow: var(--shadow-lg);
  font-size: 12.5px; line-height: 1.4;
}
.callout > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.callout::before {
  content: ""; position: absolute; left: calc(var(--arrow-x, 24px) - 5px); width: 10px; height: 10px; background: inherit; transform: rotate(45deg);
}
.callout.below::before { top: -5px; }
.callout.above::before { bottom: -5px; }
.callout .btn { background: transparent; color: var(--bg); border-color: color-mix(in srgb, var(--bg) 35%, transparent); }
.callout .btn:hover { background: color-mix(in srgb, var(--bg) 12%, transparent); }

/* 小胶囊（盯住 · 条件 · 间隔） */
.tag {
  display: inline-flex; align-items: center; gap: 4px; height: 20px; padding: 0 8px; border-radius: 999px;
  background: var(--accent); color: var(--accent-ink); font-size: 11px; line-height: 1; white-space: nowrap;
  max-width: min(360px, calc(100vw - 16px)); overflow: hidden; text-overflow: ellipsis;
}
.tag .tag-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.tag.clickable { pointer-events: auto; border: 0; margin: 0; font: inherit; font-size: 11px; cursor: pointer; }
.tag.clickable:hover { filter: brightness(1.08); }
.tag.clickable:focus-visible { outline: 2px solid var(--ink); outline-offset: 1px; }
/* 胶囊是蓝底：状态点加一圈底色才分得开 */
.tag-dot { width: 7px; height: 7px; box-shadow: 0 0 0 1px var(--accent-ink); }
.tag-dot.is-ok { background: var(--ok); }
.tag-dot.is-warn { background: var(--warn); }
.tag-dot.is-danger { background: var(--danger); }
.tag-dot.is-muted { background: var(--line-strong); }

/* 一块浮起的小面板（样式卡、加标记的弹层、提示） */
.card {
  pointer-events: auto; background: var(--panel); border: 1px solid var(--line-strong); border-radius: 10px; box-shadow: var(--shadow-lg);
}
`;
