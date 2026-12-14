import type { ConsumerDeclaration } from "../../kernel/modules/context-types.ts";

// required 表示缺少此种类就失去本消费者的职责；工具可用不表示每轮都会使用。
// 共享 search/read_source/read_page 的子类按能力展开，种类开关与空间权限另行判定。
export const consumers: readonly ConsumerDeclaration[] = [
  // designer.ts / assess.ts / work.ts：方案版本独立存储，宿主保存确认和阶段结果。
  {
    id: "design",
    roles: ["tech-designer"],
    runs: ["design", "code", "flow-stage"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "skills", required: false }, { kind: "agents", required: false },
    ],
    writes: [{ kind: "asks", required: false }, { kind: "flows", required: false }, { kind: "chats", required: false }],
    files: ["assess.ts", "designer.ts", "work.ts"],
  },
  // store.ts / tools/objects.ts：方案出处和工作/事项关联，不把方案版本当页面。
  {
    id: "designs.store",
    roles: [],
    runs: [],
    reads: [
      { kind: "sources", required: false }, { kind: "items", required: false }, { kind: "flows", required: false },
      { kind: "requirements", required: false },
    ],
    writes: [{ kind: "items", required: false }, { kind: "flows", required: false }, { kind: "asks", required: false }],
    files: ["http.ts", "store.ts", "tools/objects.ts", "tools/read.ts"],
  },
];
