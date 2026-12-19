import type { ConsumerDeclaration } from "../../kernel/modules/context-types.ts";

// required 表示缺少此种类就失去本消费者的职责；工具可用不表示每轮都会使用。
// 共享 search/read_source/read_page 的子类按能力展开，种类开关与空间权限另行判定。
export const consumers: readonly ConsumerDeclaration[] = [
  // triage.ts：无工具，宿主提供消息、近况、画像和案例；分诊存运行。
  {
    id: "mention",
    roles: ["mention-triage"],
    runs: ["mention"],
    reads: [
      { kind: "chats", required: true }, { kind: "sources", required: false }, { kind: "pages", required: false },
      { kind: "memory", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "people", required: false }, { kind: "work", required: false }, { kind: "cases", required: false },
      { kind: "agents", required: false },
    ],
    writes: [{ kind: "asks", required: false }],
    files: ["triage.ts"],
  },
  // handling.ts / mentionTools：按实际助手工具调查，宿主保存回复样本和待决；mention-reply.ts 记录发出的回复。
  {
    id: "mentions.handling",
    roles: [],
    runs: ["agent"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: true }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "asks", required: false }, { kind: "flows", required: false }, { kind: "skills", required: false },
      { kind: "agents", required: false }, { kind: "repo-lessons", required: false }, { kind: "metrics", required: false },
    ],
    writes: [
      { kind: "sources", required: false }, { kind: "definitions", required: false }, { kind: "people", required: false },
      { kind: "memory", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "asks", required: false }, { kind: "flows", required: false }, { kind: "requirements", required: false },
      { kind: "skills", required: false }, { kind: "agents", required: false }, { kind: "cases", required: false },
      { kind: "repo-lessons", required: false }, { kind: "metrics", required: false }, { kind: "chats", required: false },
    ],
    files: ["decide.ts", "first-look.ts", "flow.ts", "handling.ts", "mention-reply.ts", "reply-ladder.ts", "reply-learn.ts", "wording.ts"],
  },
];
