import type { ContextDeclaration } from "../../kernel/modules/context-types.ts";

export const contextDeclarations: readonly ContextDeclaration[] = [
  {
    id: "search", label: "检索支撑", switchable: false,
    scopes: ["personal", "space"],
    storage: { tables: ["chunks_fts", "pages_fts", "memories_fts", "reqs_fts", "page_rowids", "memory_rowids", "req_rowids", "ask_vectors", "vector_log", "search_log", "search_seen"] },
    // read.search 表示事实是否参加统一检索；检索服务自身没有可命中的事实正文。
    read: { tools: ["search", "scan", "find_symbol", "recall"], search: false, injections: [] },
    write: { tools: ["add_asks"], check: "cleanAsks" },
    origin: { refs: ["src:<id>#Lx-Ly", "[[slug]]", "mem:<id>", "req:<id>"], reader: "search" },
    version: ["latest", "append"], maintenance: ["wiki-write", "memory-review", "asks-backfill"], promotion: [],
  },
];
