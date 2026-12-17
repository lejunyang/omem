import type { ContextClassPort } from "../../kernel/modules/context-classes.ts";

/** 子类端口（src/kernel/modules/context-classes.ts），由 src/app/context-list.ts 登记：工作近况是 state/work 这一页（work-state.ts 的 WORK_STATE_PAGE）。 */
export const contextClasses: readonly ContextClassPort[] = [
  { kind: "work", parent: "pages", rules: [{ slug: "state/work" }] },
];
