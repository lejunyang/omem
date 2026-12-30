import type { ConsumerDeclaration } from "../../kernel/modules/context-types.ts";

// required 表示缺少此种类就失去本消费者的职责；工具可用不表示每轮都会使用。
// 共享 search/read_source/read_page 的子类按能力展开，种类开关与空间权限另行判定。
export const consumers: readonly ConsumerDeclaration[] = [
  // itemRoleTools + periodic.ts：禁 note_item_change/req_read，settle_items；checks 分支补 nominate_distill。
  {
    id: "item-settle",
    roles: ["item-follow"],
    runs: ["item-settle"],
    reads: [
      { kind: "asks", required: false },
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: true }, { kind: "lines", required: false },
      { kind: "skills", required: false }, { kind: "flows", required: false },
    ],
    writes: [{ kind: "items", required: true }, { kind: "lines", required: false }, { kind: "sources", required: false }],
    files: ["item-role.ts"],
  },
  // 事项群提醒只执行本人确认过的操作，需要代拉时另问成员。
  {
    id: "items-notice-send",
    roles: [],
    runs: ["items-notice-send"],
    reads: [{ kind: "items", required: true }, { kind: "sources", required: false }, { kind: "chats", required: true }, { kind: "asks", required: false }],
    writes: [{ kind: "items", required: true }, { kind: "asks", required: false }],
    files: ["notice-send/plan.ts", "notice-send/execute.ts"],
  },
  // 成员答复对应的事项变化，只有核实后的记录才可安排本地复查。
  {
    id: "items.commitments",
    roles: [], runs: [],
    reads: [{ kind: "items", required: true }, { kind: "lines", required: false }, { kind: "flows", required: false },
      { kind: "asks", required: true }],
    writes: [{ kind: "items", required: true }, { kind: "lines", required: false }],
    files: ["commitments/access.ts", "commitments/answers.ts", "commitments/store.ts", "commitments/proposal.ts"],
  },
  // 事项正式改期和旧卡片共用的有效性检查。
  {
    id: "items.deadlines",
    roles: [], runs: [],
    reads: [{ kind: "items", required: true }, { kind: "sources", required: false }, { kind: "chats", required: false }],
    writes: [{ kind: "items", required: true }],
    files: ["changes/due.ts"],
  },
  // changes/deadline-check.ts：assistant 的 investigationTools 白名单只读；宿主提供到期卡。
  {
    id: "item-deadline-check",
    roles: [],
    runs: ["item-deadline-check"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: true }, { kind: "lines", required: false },
      { kind: "skills", required: false },
    ],
    writes: [{ kind: "asks", required: false }],
    files: ["changes/deadline-check.ts"],
  },
  // changes/expiry.ts / periodic.ts sweepItems：事项到期与推断收尾。
  {
    id: "items.sweep",
    roles: [],
    runs: [],
    reads: [
      { kind: "items", required: true }, { kind: "lines", required: false }, { kind: "sources", required: false },
      { kind: "chats", required: false },
    ],
    writes: [{ kind: "items", required: true }, { kind: "lines", required: false }],
    files: ["changes/expiry.ts"],
  },
  // periodic.ts sendItemDigests：事项摘要通知及发送状态。
  {
    id: "items.digest",
    roles: [],
    runs: [],
    reads: [
      { kind: "items", required: true }, { kind: "lines", required: false }, { kind: "flows", required: false },
      { kind: "asks", required: false },
    ],
    writes: [{ kind: "items", required: false }],
  },
  // providers.ts syncItemProviders：同步外部事项状态。
  {
    id: "items.provider-sync",
    roles: [],
    runs: [],
    reads: [{ kind: "items", required: true }, { kind: "sources", required: false }, { kind: "flows", required: false }],
    writes: [{ kind: "items", required: true }],
    files: ["providers.ts"],
  },
  // work/lines.ts / members/shared-lines.ts / changes/lifecycle.ts：现状、下一步与观察期维护。
  {
    id: "items.lines",
    roles: [],
    runs: [],
    reads: [
      { kind: "items", required: false }, { kind: "lines", required: true }, { kind: "sources", required: false },
      { kind: "chats", required: false }, { kind: "metrics", required: false }, { kind: "asks", required: false }, { kind: "flows", required: false },
    ],
    writes: [{ kind: "items", required: false }, { kind: "lines", required: true }, { kind: "asks", required: false }, { kind: "chats", required: false }],
    files: ["changes/lifecycle.ts", "members/line-overview.ts", "members/member-progress.ts", "members/shared-lines.ts", "members/ask-people.ts", "members/reminder-budget.ts", "members/team-line-ask.ts", "members/unanswered.ts",
      "members/team-line-replies.ts", "members/team-line-results.ts", "notice-actions.ts", "work/lines.ts"],
  },
];
