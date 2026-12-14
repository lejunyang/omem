import type { ConsumerDeclaration } from "../../kernel/modules/context-types.ts";

// required 表示缺少此种类就失去本消费者的职责；工具可用不表示每轮都会使用。
// 共享 search/read_source/read_page 的子类按能力展开，种类开关与空间权限另行判定。
export const consumers: readonly ConsumerDeclaration[] = [
  // jobs/cards.ts：材料出卡；卡、复习状态、目标尚不在十八种知识里。
  {
    id: "tutor",
    roles: ["tutor"],
    runs: ["tutor", "learn-feed"],
    reads: [
      { kind: "sources", required: true }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "skills", required: false },
    ],
    writes: [],
    files: ["jobs/cards.ts"],
  },
  // jobs/cards.ts：按目标和新材料排出卡运行。
  {
    id: "learn.tick",
    roles: [],
    runs: [],
    reads: [{ kind: "sources", required: false }],
    writes: [],
  },
];
