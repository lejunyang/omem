import type { ConsumerDeclaration } from "../../kernel/modules/context-types.ts";

// required 表示缺少此种类就失去本消费者的职责；工具可用不表示每轮都会使用。
// 共享 search/read_source/read_page 的子类按能力展开，种类开关与空间权限另行判定。
export const consumers: readonly ConsumerDeclaration[] = [
  // work-state-job.ts：专门更新近况页；人物、事项、指标和提议工作线均可选。
  {
    id: "work-state",
    roles: ["work-state"],
    runs: ["work-state"],
    reads: [
      { kind: "asks", required: false },
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: true },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "skills", required: false }, { kind: "metrics", required: false }, { kind: "flows", required: false },
    ],
    writes: [
      { kind: "pages", required: true }, { kind: "people", required: false }, { kind: "work", required: true },
      { kind: "cases", required: false }, { kind: "lines", required: false }, { kind: "items", required: false },
    ],
    files: ["work-state-job.ts", "work-state.ts"],
  },
  // agent-work.ts / work-board.ts：创建工作会话、记录各轮报告和派活进展；工作表本身不另起知识种类。
  {
    id: "work.agent-work",
    roles: [],
    runs: [],
    reads: [{ kind: "chats", required: false }, { kind: "asks", required: false }],
    writes: [{ kind: "chats", required: false }, { kind: "asks", required: false }],
    files: ["agent-work.ts", "work-board.ts", "work-supplement.ts"],
  },
];
