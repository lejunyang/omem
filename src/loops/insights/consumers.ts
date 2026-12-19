import type { ConsumerDeclaration } from "../../kernel/modules/context-types.ts";

// required 表示缺少此种类就失去本消费者的职责；工具可用不表示每轮都会使用。
// 共享 search/read_source/read_page 的子类按能力展开，种类开关与空间权限另行判定。
export const consumers: readonly ConsumerDeclaration[] = [
  // insights.ts / search-funnel.ts：洞察查询读统计。
  {
    id: "insights.statistics",
    roles: [],
    runs: [],
    reads: [
      { kind: "chats", required: false },
      { kind: "sources", required: false }, { kind: "pages", required: false }, { kind: "definitions", required: false },
      { kind: "memory", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "flows", required: false }, { kind: "cases", required: false }, { kind: "metrics", required: false },
      { kind: "search", required: false }, { kind: "skills", required: false }, { kind: "agents", required: false },
      { kind: "people", required: false }, { kind: "work", required: false }, { kind: "asks", required: false },
    ],
    writes: [],
    files: ["insights.ts", "counting.ts", "sections.ts", "sections-work.ts", "tokens.ts", "yield.ts", "search-funnel.ts"],
  },
  // learning-digest.ts：聚合学习变化后发通知，不写记忆。
  {
    id: "insights.learning-digest",
    roles: [],
    runs: [],
    reads: [
      { kind: "sources", required: false }, { kind: "pages", required: false }, { kind: "definitions", required: false },
      { kind: "memory", required: false }, { kind: "skills", required: false }, { kind: "agents", required: false },
      { kind: "cases", required: false }, { kind: "search", required: false }, { kind: "people", required: false },
      { kind: "work", required: false },
    ],
    writes: [],
    files: ["learning-digest.ts"],
  },
];
