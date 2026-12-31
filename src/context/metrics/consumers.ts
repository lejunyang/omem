import type { ConsumerDeclaration } from "../../kernel/modules/context-types.ts";

// required 表示缺少此种类就失去本消费者的职责；工具可用不表示每轮都会使用。
// 共享 search/read_source/read_page 的子类按能力展开，种类开关与空间权限另行判定。
export const consumers: readonly ConsumerDeclaration[] = [
  {
    id: "definitions.inspect", roles: [], runs: [], files: ["object.ts", "fields.ts", "definitions.ts", "definition/review.ts", "definition/quality.ts", "definition/markdown.ts"],
    reads: [{ kind: "definitions", required: true }, { kind: "sources", required: true }], writes: [],
  },
  {
    // 已有的材料与工作文件写入共用索引，按子类列出可能接触的内容。
    id: "metrics.promotion",
    roles: [], runs: [], files: ["proposals/promotion.ts", "proposals/provider.ts"],
    reads: [{ kind: "sources", required: true }, { kind: "definitions", required: true }, { kind: "work", required: true },
      { kind: "memory", required: false }, { kind: "chats", required: false }],
    writes: [{ kind: "sources", required: true }, { kind: "definitions", required: true }, { kind: "work", required: true }, { kind: "people", required: false }],
  },
  // collect.ts collectDue、script-take.ts 取数，metrics.ts recordPoints / tellChange：采集指标，记录关联事项和会话。
  {
    id: "metrics.collect-due",
    roles: [],
    runs: [],
    reads: [
      { kind: "metrics", required: true }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "sources", required: false }, { kind: "cases", required: false }, { kind: "search", required: false },
      { kind: "chats", required: false },
    ],
    writes: [
      { kind: "metrics", required: true }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "chats", required: false }, { kind: "asks", required: false },
    ],
    files: ["metrics.ts", "collect.ts", "script-take.ts"],
  },
  // agent-collection.ts：主助手采指标；metric_record 仍经 tellChange 写关联事项和会话。
  {
    id: "metrics.agent-collection",
    roles: [],
    runs: ["agent"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "asks", required: false }, { kind: "flows", required: false }, { kind: "skills", required: false },
      { kind: "agents", required: false }, { kind: "repo-lessons", required: false }, { kind: "metrics", required: true },
    ],
    writes: [
      { kind: "metrics", required: true }, { kind: "sources", required: false }, { kind: "definitions", required: false },
      { kind: "memory", required: false }, { kind: "people", required: false }, { kind: "cases", required: false },
      { kind: "asks", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "chats", required: false },
    ],
    files: ["agent-collection.ts"],
  },
];
