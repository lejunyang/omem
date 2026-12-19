import type { ConsumerDeclaration } from "../../kernel/modules/context-types.ts";

// required 表示缺少此种类就失去本消费者的职责；工具可用不表示每轮都会使用。
// 共享 search/read_source/read_page 的子类按能力展开，种类开关与空间权限另行判定。
export const consumers: readonly ConsumerDeclaration[] = [
  // settings.ts / awareness.ts / sessions.ts：跟进会话与主助手工具路径；状态存跟进对象。
  {
    id: "situations.follow",
    roles: [],
    runs: ["ask", "agent"],
    reads: [
      { kind: "chats", required: true }, { kind: "sources", required: false }, { kind: "items", required: false },
      { kind: "lines", required: false }, { kind: "memory", required: false }, { kind: "pages", required: false },
      { kind: "people", required: false }, { kind: "work", required: false }, { kind: "cases", required: false },
      { kind: "skills", required: false }, { kind: "agents", required: false }, { kind: "asks", required: false },
    ],
    writes: [
      { kind: "chats", required: false }, { kind: "sources", required: false }, { kind: "memory", required: false },
      { kind: "items", required: false }, { kind: "lines", required: false }, { kind: "cases", required: false },
      { kind: "asks", required: false },
    ],
    files: ["awareness.ts", "chat.ts", "escalations.ts", "http.ts", "instances.ts", "marks.ts", "settings.ts", "watch.ts"],
  },
  { id: "situations.metric-observation", roles: [], runs: [], reads: [{ kind: "metrics", required: true }],
    writes: [{ kind: "metrics", required: true }], files: ["metric-observation.ts"] },
  // teaching.ts + itemRoleTools：propose_situation 替代事项收尾；提议存运行/跟进对象。
  {
    id: "situations.teaching",
    roles: [],
    runs: ["item-settle"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "items", required: true }, { kind: "lines", required: false },
      { kind: "people", required: false }, { kind: "work", required: false }, { kind: "skills", required: false },
      { kind: "cases", required: false },
    ],
    writes: [],
    files: ["teaching.ts"],
  },
];
