import type { ConsumerDeclaration } from "../../kernel/modules/context-types.ts";

// required 表示缺少此种类就失去本消费者的职责；工具可用不表示每轮都会使用。
// 共享 search/read_source/read_page 的子类按能力展开，种类开关与空间权限另行判定。
export const consumers: readonly ConsumerDeclaration[] = [
  // assistant.md 的工具组与排除项；write_file 可写口径，correct_page 交更正，主助手不直接写页面。
  // jobs.ts / say.ts：宿主把普通回答和进展写回会话；agent 也可无会话运行，所以聊天写入可选。
  {
    id: "chat.assistant",
    roles: ["assistant"],
    runs: ["ask", "agent", "agent-followup", "lark-command"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "asks", required: false }, { kind: "flows", required: false }, { kind: "skills", required: false },
      { kind: "agents", required: false }, { kind: "repo-lessons", required: false }, { kind: "metrics", required: false },
      { kind: "answers", required: false }, { kind: "topics", required: false },
    ],
    writes: [
      { kind: "sources", required: false }, { kind: "definitions", required: false }, { kind: "people", required: false },
      { kind: "memory", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "asks", required: false }, { kind: "flows", required: false }, { kind: "requirements", required: false },
      { kind: "skills", required: false }, { kind: "agents", required: false }, { kind: "cases", required: false },
      { kind: "repo-lessons", required: false }, { kind: "metrics", required: false }, { kind: "chats", required: false }, { kind: "search", required: false },
      { kind: "topics", required: false },
    ],
    files: ["say.ts"],
  },
  // researcher.md：write_page / write_file / remember / ask_user；角色的 writes 管工作区，jobs.ts 可把 agent 结果写回会话。
  {
    id: "chat.researcher",
    roles: ["researcher"],
    runs: ["agent"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "skills", required: false }, { kind: "agents", required: false },
    ],
    writes: [
      { kind: "sources", required: false }, { kind: "definitions", required: false }, { kind: "pages", required: false },
      { kind: "people", required: false }, { kind: "work", required: false }, { kind: "cases", required: false },
      { kind: "memory", required: false }, { kind: "asks", required: false }, { kind: "chats", required: false },
    ],
  },
  // front-desk.ts：read_source / search / read_item；转交和停止结果由宿主写会话。
  {
    id: "chat.front-desk",
    roles: ["front-desk"],
    runs: ["front"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "skills", required: false },
    ],
    writes: [{ kind: "chats", required: false }],
    files: ["front-desk.ts", "front-separate.ts"],
  },
  // guest.md 的受限阅读工具；不补技能。search/read_source 仍可返回记忆，访问范围另由权限裁剪。
  {
    id: "chat.guest",
    roles: ["guest"],
    runs: ["guest", "lark-guest-trial"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "answers", required: false },
    ],
    writes: [],
  },
  // lark-guest.ts：消息和最近上下文作任务输入，判定存运行，不是新的知识种类。
  {
    id: "chat.gatekeeper",
    roles: ["gatekeeper"],
    runs: ["guest"],
    reads: [{ kind: "chats", required: true }],
    writes: [],
  },
  // jobs.ts 的 thread-summary：peopleChatsContext 输入，updateThread 保存滚动摘要；不走常规知识工具。
  {
    id: "thread-summary",
    roles: ["summarizer"],
    runs: ["thread-summary"],
    reads: [
      { kind: "chats", required: true }, { kind: "people", required: false }, { kind: "items", required: false },
      { kind: "lines", required: false },
    ],
    writes: [{ kind: "chats", required: true }],
  },
  // Pair 角色的 search / read_page / read_profile，加共享画像中的事项与线；结果存 Pair 运行。
  {
    id: "pair-scout",
    roles: ["pair-scout"],
    runs: ["pair-scout"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "skills", required: false },
    ],
    writes: [],
  },
  // Pair 角色的 search / read_page / read_profile，加共享画像中的事项与线；结果存 Pair 运行。
  {
    id: "pair-check",
    roles: ["pair-checker"],
    runs: ["pair-check"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "skills", required: false },
    ],
    writes: [],
  },
  // Pair 角色的 search / read_page / read_profile，加共享画像中的事项与线；结果存 Pair 运行。
  {
    id: "pair-watch",
    roles: ["pair-watcher"],
    runs: ["pair-watch"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "skills", required: false },
    ],
    writes: [],
    files: ["pair/pair-watch.ts"],
  },
  // pair-double.ts：第二份回答只读并交给主回答合并。
  {
    id: "pair-second",
    roles: [],
    runs: ["pair-second"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "skills", required: false }, { kind: "agents", required: false },
    ],
    writes: [],
    files: ["pair/pair-double.ts"],
  },
  // pair-scout.ts：补充回答由宿主交回原会话；pair-rewrite.ts：改稿的两版以哪版为准，记在消息上。
  {
    id: "pair-followup",
    roles: [],
    runs: ["pair-followup"],
    reads: [{ kind: "chats", required: true }],
    writes: [{ kind: "chats", required: false }],
    files: ["pair/pair-rewrite.ts"],
  },
  // browser-tabs-plan.ts：浏览器页和计划存运行；这两者不在十八种知识里。
  {
    id: "tab-plan",
    roles: ["tab-organizer"],
    runs: ["tab-plan"],
    reads: [],
    writes: [],
  },
  // reply-outcomes.ts：从回答及后续反应记录回复样本。
  {
    id: "chat.reply-outcomes",
    roles: [],
    runs: [],
    reads: [{ kind: "chats", required: true }, { kind: "cases", required: false }],
    writes: [{ kind: "cases", required: true }, { kind: "asks", required: false }],
    files: ["reply-outcomes.ts"],
  },
];
