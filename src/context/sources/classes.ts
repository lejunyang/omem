import type { ContextClassPort } from "../../kernel/modules/context-classes.ts";

/** 子类端口（src/kernel/modules/context-classes.ts），由 src/app/context-list.ts 登记：照 context.ts 里 subsetOf 的 where：聊天是 kind=chat 的材料，人物卡是 people/ 下或 kind=person 的页。 */
export const contextClasses: readonly ContextClassPort[] = [
  { kind: "chats", parent: "sources", rules: [{ kind: "chat" }] },
  { kind: "people", parent: "pages", rules: [{ slugPrefix: "people/" }, { kind: "person" }] },
];
