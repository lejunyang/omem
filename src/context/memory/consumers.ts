import type { ConsumerDeclaration } from "../../kernel/modules/context-types.ts";

// required 表示缺少此种类就失去本消费者的职责；工具可用不表示每轮都会使用。
// 共享 search/read_source/read_page 的子类按能力展开，种类开关与空间权限另行判定。
export const consumers: readonly ConsumerDeclaration[] = [
  // jobs/review.ts：review_memories 必需，add_asks 是可选问法补写。
  {
    id: "memory-review",
    roles: ["memory-reviewer"],
    runs: ["memory-review"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: true }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "skills", required: false }, { kind: "people", required: false },
      { kind: "work", required: false }, { kind: "cases", required: false },
    ],
    writes: [{ kind: "memory", required: true }, { kind: "search", required: false }],
  },
  // jobs/review.ts / review_notes：原文复核标注。
  {
    id: "note-review",
    roles: ["note-reviewer"],
    runs: ["note-review"],
    reads: [
      { kind: "sources", required: true }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "skills", required: false },
    ],
    writes: [{ kind: "sources", required: true }],
  },
  // jobs/review.ts：整理记忆目录。
  {
    id: "memory-organize",
    roles: ["memory-organizer"],
    runs: ["memory-organize"],
    reads: [{ kind: "memory", required: true }, { kind: "skills", required: false }, { kind: "search", required: false }],
    writes: [{ kind: "memory", required: true }],
  },
  // periodic.ts / dreamer.md：记忆整理为核心，其余知识维护可选。
  {
    id: "dream",
    roles: ["dreamer"],
    runs: ["dream"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: true }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "metrics", required: false }, { kind: "skills", required: false }, { kind: "agents", required: false },
    ],
    writes: [
      { kind: "pages", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "memory", required: true }, { kind: "items", required: false },
      { kind: "lines", required: false }, { kind: "skills", required: false }, { kind: "agents", required: false },
      { kind: "search", required: false },
    ],
  },
  // digest-merge.ts / dream-consolidate.ts：专门合并整理记忆。
  {
    id: "memory.digest-merge",
    roles: [],
    runs: [],
    reads: [{ kind: "memory", required: true }, { kind: "sources", required: false }],
    writes: [{ kind: "memory", required: true }],
    files: ["digest-merge.ts", "dream-consolidate.ts"],
  },
];
