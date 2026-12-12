import { collectProbe, type CollectOptions, type CollectResult } from "../../../src/loops/uidesign/probe/collect.ts";

/**
 * 页面快照（omem 的界面设计检查，仓库 docs/v2/loops/ui-design.md §8.3）：把页面读成带计算样式的节点树。
 * 采集代码和宿主无界面浏览器用的是同一份（仓库 src/loops/uidesign/probe/collect.ts），这里只把它挂到隔离世界的全局上，
 * 由后台 executeScript 调用；页面事件不能触发它，它也不改页面。
 */
const target = globalThis as typeof globalThis & { __omemUiProbe?: (options: CollectOptions) => CollectResult };
target.__omemUiProbe ??= (options) => collectProbe(options);
