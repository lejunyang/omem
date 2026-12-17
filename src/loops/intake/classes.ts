import type { ContextClassPort } from "../../kernel/modules/context-classes.ts";

/** 子类端口（src/kernel/modules/context-classes.ts），由 src/app/context-list.ts 登记：排查与回复案例：关注/ 下的工作文件（listen-cases.ts 的 playbookPath），cases/ 下或 kind=case 的页。 */
export const contextClasses: readonly ContextClassPort[] = [
  { kind: "cases", parent: "sources", rules: [{ uriPrefix: "work/关注/" }] },
  { kind: "cases", parent: "pages", rules: [{ slugPrefix: "cases/" }, { kind: "case" }] },
];
