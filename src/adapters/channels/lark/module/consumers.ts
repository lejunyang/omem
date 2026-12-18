import type { ConsumerDeclaration } from "../../../../kernel/modules/context-types.ts";

export const consumers: readonly ConsumerDeclaration[] = [
  // curator.md / module/bind.ts：消息预览输入，set_lark_subscription 维护聊天采集。
  {
    id: "curate",
    roles: ["curator"],
    runs: ["curate"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: true }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "skills", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false },
    ],
    writes: [{ kind: "chats", required: true }],
  },
  // kb-scout.md / docs/lark-knowledge.ts：目录输入、recall 和归属提议；平台提议存运行，不把它当材料正文。
  {
    id: "kb-scout",
    roles: ["kb-scout"],
    runs: ["kb-scout"],
    reads: [
      { kind: "sources", required: false }, { kind: "memory", required: false }, { kind: "skills", required: false },
      { kind: "search", required: false },
    ],
    writes: [],
  },
];
