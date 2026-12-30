import type { ConsumerDeclaration } from "../../kernel/modules/context-types.ts";

// required 表示缺少此种类就失去本消费者的职责；工具可用不表示每轮都会使用。
// 共享 search/read_source/read_page 的子类按能力展开，种类开关与空间权限另行判定。
export const consumers: readonly ConsumerDeclaration[] = [
  // profile-jobs.ts：专门复盘档案；禁 save_flow/read_flow_reviews，保留其他 coach 能力。
  {
    id: "profile-review",
    roles: ["coach"],
    runs: ["profile-review"],
    reads: [
      { kind: "asks", required: false },
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "flows", required: false }, { kind: "skills", required: false }, { kind: "agents", required: true },
      { kind: "cases", required: false }, { kind: "repo-lessons", required: false }, { kind: "people", required: false },
      { kind: "work", required: false },
    ],
    writes: [
      { kind: "agents", required: true }, { kind: "skills", required: false }, { kind: "memory", required: false },
      { kind: "cases", required: false }, { kind: "repo-lessons", required: false },
    ],
  },
  // profile-jobs.ts：三方合并自定义角色，宿主保存正文。
  {
    id: "role-merge",
    roles: [],
    runs: ["role-merge"],
    reads: [{ kind: "agents", required: true }],
    writes: [{ kind: "agents", required: true }],
  },
  // 定时检查档案状态、安排复盘。获准的编辑人可以修改待采纳的档案提议。
  {
    id: "profiles.maintenance",
    roles: [],
    runs: [],
    reads: [{ kind: "agents", required: false }],
    writes: [{ kind: "agents", required: false }],
    files: ["proposals/provider.ts"],
  },
];
