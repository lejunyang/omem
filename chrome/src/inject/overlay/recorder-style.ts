// 录制浮层自己的版式（设计稿 overlay-record）：右下角的控制条、视口四周的细红框、指元素时的提示、加标记的小框、
// 停止以后的一句提示。共用的按钮、框、胶囊在 overlay-kit-style.ts，颜色只用 token。
export const RECORD_OVERLAY_CSS = `
/* 视口四周一圈细红框：只是提醒在录，不挡鼠标 */
.rec-frame { inset: 0; pointer-events: none; box-shadow: inset 0 0 0 1.5px color-mix(in srgb, var(--danger) 80%, transparent); }

.rec-bar { right: 16px; bottom: 16px; gap: 8px; padding-left: 10px; }
.rec-time { font-size: 12.5px; font-variant-numeric: tabular-nums; }
.rec-bar .rec-limit {
  position: absolute; right: 0; bottom: calc(100% + 6px); width: 100%; padding: 6px 10px;
  font-size: 12px; line-height: 1.5; white-space: normal; pointer-events: none;
}

/* 指元素时：上方居中一条提示（底部右边是控制条） */
.point-hint { top: 12px; bottom: auto; }
.point-box { border-radius: 4px; }

/* 加标记的小框：贴在元素下面，左边对齐 */
.mark-pop { width: 280px; max-width: calc(100vw - 16px); padding: 10px; display: grid; gap: 8px; }
.mark-pop .row { display: flex; align-items: center; gap: 6px; min-width: 0; }
.mark-pop .row > .i { color: var(--warn); }
.mark-target { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.input {
  display: block; width: 100%; min-width: 0; height: 28px; padding: 3px 8px; border: 1px solid var(--line-strong); border-radius: 7px;
  background: var(--panel); color: var(--ink); font: 12.5px/1.4 var(--sans); outline: none;
}
.input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
.input::placeholder { color: var(--muted); }

/* 停止以后：控制条的位置上一张小卡 */
.rec-toast { right: 16px; bottom: 16px; display: flex; align-items: center; gap: 8px; max-width: calc(100vw - 32px); padding: 6px 6px 6px 12px; font-size: 12.5px; }
.rec-toast .btn { color: var(--accent); font-weight: 600; }
`;
