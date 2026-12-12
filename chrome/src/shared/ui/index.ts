// 扩展的组件库（设计说明 chrome/docs/changes/surfaces/design.md 第 7 节）。侧边栏、popup、DevTools 面板、
// 管理页都从这里引，不再用浏览器原生的 select / checkbox / radio / confirm。
// 用的页面先引入一次 base.css（token 和底子），再在最外层放一个 UiDialogHost。
export { default as UiBadge } from "./feedback/UiBadge.vue";
export { default as UiBrand } from "./icons/UiBrand.vue";
export { default as UiButton } from "./controls/UiButton.vue";
export { default as UiButtonGroup } from "./controls/UiButtonGroup.vue";
export { default as UiCheckbox } from "./controls/UiCheckbox.vue";
export { default as UiChips } from "./controls/UiChips.vue";
export { default as UiCode } from "./UiCode.vue";
export { default as UiCountDot } from "./feedback/UiCountDot.vue";
export { default as UiDialogHost } from "./UiDialogHost.vue";
export { default as UiDiff } from "./UiDiff.vue";
export { default as UiDisclosure } from "./UiDisclosure.vue";
export { default as UiDot } from "./feedback/UiDot.vue";
export { default as UiEmpty } from "./feedback/UiEmpty.vue";
export { default as UiIcon } from "./icons/UiIcon.vue";
export { default as UiInput } from "./controls/UiInput.vue";
export { default as UiListRow } from "./UiListRow.vue";
export { default as UiNotice } from "./feedback/UiNotice.vue";
export { default as UiSegmented } from "./controls/UiSegmented.vue";
export { default as UiSelect } from "./controls/UiSelect.vue";
export { default as UiSheet } from "./UiSheet.vue";
export { default as UiSkeleton } from "./feedback/UiSkeleton.vue";
export { default as UiTabs } from "./controls/UiTabs.vue";
export { default as UiTextarea } from "./controls/UiTextarea.vue";
export { confirmDialog, promptDialog } from "./dialog";
export type { DiffLine } from "./code";
export type { IconName } from "./icons/icons";
export type { SelectOption } from "./keys";
