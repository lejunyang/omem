import type { ContextClassPort } from "../../kernel/modules/context-classes.ts";

/** 子类端口（src/kernel/modules/context-classes.ts），由 src/app/context-list.ts 登记：工作线是 kind=line 的事项；需求另存 req_*，不是 items 的子类。 */
export const contextClasses: readonly ContextClassPort[] = [
  { kind: "lines", parent: "items", rules: [{ kind: "line" }] },
];
