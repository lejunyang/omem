// 「观察这里」的小表单（inject/overlay/watch-form.ts）：放在样式卡的位置（右上，主元素在右边时放左边），
// 输入框、文字域、例子胶囊照 shared/ui 的 UiInput / UiTextarea / UiChips 画，颜色只用 token。
export const WATCH_FORM_CSS = `
.watch-form {
  top: 64px; right: 12px; width: 320px; max-width: calc(100vw - 24px); max-height: calc(100vh - 120px); overflow: auto;
  display: grid; gap: 10px; padding: 10px 12px 12px; font-size: 12.5px;
}
.watch-form.left { right: auto; left: 12px; }
.wf-head { display: flex; align-items: center; gap: 6px; color: var(--accent); }
.wf-head strong { color: var(--ink); font-size: 13px; }
.wf-head .grow { flex: 1; }
.wf-field { display: grid; gap: 4px; min-width: 0; margin: 0; }
.wf-field > span { color: var(--ink-2); font-size: 12px; font-weight: 550; }
.wf-field em { margin-left: 4px; color: var(--muted); font-style: normal; font-weight: 400; }
.watch-form input, .watch-form textarea {
  box-sizing: border-box; width: 100%; min-width: 0; margin: 0; padding: 5px 8px; border: 1px solid var(--line-strong); border-radius: 7px;
  background: var(--panel); color: var(--ink); font: 12.5px/1.45 var(--sans); outline: none; resize: vertical;
}
.watch-form input:focus, .watch-form textarea:focus { border-color: var(--accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 18%, transparent); }
.watch-form input::placeholder, .watch-form textarea::placeholder { color: var(--muted); }
.wf-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
.watch-form .wf-minutes { width: 64px; flex: none; }
.watch-form .seg { justify-self: start; max-width: 100%; }
.wf-examples { display: flex; flex-wrap: wrap; gap: 4px; margin-top: -4px; }
.chip {
  appearance: none; height: 22px; padding: 0 8px; border: 1px solid var(--line); border-radius: 999px; background: var(--sunken);
  color: var(--ink-2); font: 11.5px/1 var(--sans); white-space: nowrap; cursor: pointer;
}
.chip:hover { color: var(--ink); border-color: var(--line-strong); }
.chip:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.wf-preview { margin: -4px 0 0; color: var(--muted); font-size: 11.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.wf-muted { margin: 0; color: var(--muted); font-size: 11.5px; }
.wf-weak { display: flex; gap: 6px; align-items: flex-start; margin: 0; padding: 6px 8px; border-radius: 7px; background: var(--warn-soft); color: var(--ink-2); font-size: 11.5px; }
.wf-weak .i { margin-top: 2px; color: var(--warn); }
.wf-notice {
  display: grid; gap: 6px; justify-items: start; padding: 8px 10px; border-radius: 8px; border: 1px solid color-mix(in srgb, var(--warn) 40%, transparent);
  background: var(--warn-soft); color: var(--ink); font-size: 12px;
}
.wf-error { margin: 0; color: var(--danger); font-size: 12px; }
.wf-foot { display: flex; align-items: center; gap: 6px; padding-top: 2px; }
.wf-foot .wf-muted { flex: 1; min-width: 0; }
`;
