import type { ContextClassPort } from "../../kernel/modules/context-classes.ts";

/** 子类端口（src/kernel/modules/context-classes.ts），由 src/app/context-list.ts 登记：口径是 数据/口径/ 下的工作文件（definitions.ts 的 DEF_DIR）。 */
export const contextClasses: readonly ContextClassPort[] = [
  { kind: "definitions", parent: "sources", rules: [{ uriPrefix: "work/数据/口径/" }] },
];
