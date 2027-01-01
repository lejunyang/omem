import type { ConsumerDeclaration } from "../../kernel/modules/context-types.ts";

// required 表示缺少此种类就失去本消费者的职责；工具可用不表示每轮都会使用。
// 共享 search/read_source/read_page 的子类按能力展开，种类开关与空间权限另行判定。
export const consumers: readonly ConsumerDeclaration[] = [
  // asks/asks-backfill.ts：旧页面或记忆二选一输入，add_asks 专门补检索问法。
  {
    id: "asks-backfill",
    roles: ["asks-writer"],
    runs: ["asks-backfill"],
    reads: [
      { kind: "pages", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "sources", required: false }, { kind: "chats", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "skills", required: false },
    ],
    writes: [{ kind: "search", required: true }],
    files: ["asks/asks-backfill.ts"],
  },
  // 仅为明确请求的检索重建可见对象词表。对象或关联依据停用时，原文检索仍然可用。
  {
    id: "search.objects",
    roles: [],
    runs: [],
    reads: [
      { kind: "sources", required: false }, { kind: "definitions", required: false }, { kind: "chats", required: false },
      { kind: "pages", required: false }, { kind: "cases", required: false }, { kind: "people", required: false },
      { kind: "work", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
    ],
    writes: [],
    files: ["objects/catalog.ts", "objects/evidence.ts", "objects/records.ts", "opening/recovery.ts"],
  },
  // 派生索引重建与问法向量，按回答检索记录统计知识页的使用情况。
  {
    id: "search.indexes",
    roles: [],
    runs: [],
    reads: [
      { kind: "sources", required: false }, { kind: "pages", required: false }, { kind: "memory", required: false },
      { kind: "requirements", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false },
    ],
    writes: [{ kind: "search", required: true }],
    files: [
      "rows/embed.ts", "rows/kinds.ts", "rows/near.ts", "rows/store.ts", "rows/words.ts", "sql/page-move.ts", "sql/text-read.ts", "search-log.ts", "sqlite-text-index.ts", "text-index.ts", "text-query.ts", "text-reindex.ts", "uses/uses.ts",
      "vectors/chunk-backlog.ts", "vectors/embedding-index.ts", "vectors/embedding-provider.ts", "vectors/embeddings.ts", "vectors/encode-refused.ts", "vectors/encode-turns.ts", "vectors/finding-vectors.ts", "vectors/vector-codec.ts", "vectors/vector-graph-build.ts",
      "vectors/vector-graph-worker.ts", "vectors/vector-graph.ts", "vectors/vectors.ts",
    ],
  },
];
