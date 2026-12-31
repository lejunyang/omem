import type { ConsumerDeclaration } from "../../../kernel/modules/context-types.ts";

// required 表示缺少此种类就失去本消费者的职责；工具可用不表示每轮都会使用。
// 共享 search/read_source/read_page 的子类按能力展开，种类开关与空间权限另行判定。
export const consumers: readonly ConsumerDeclaration[] = [
  // commits.ts finishCommitClaim：提交归属落事项/线时间线，并记录编码阶段。
  {
    id: "commit-claim",
    roles: ["commit-claim"],
    runs: ["commit-claim"],
    reads: [
      { kind: "asks", required: false },
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "items", required: true }, { kind: "lines", required: false },
      { kind: "skills", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "flows", required: false },
    ],
    writes: [{ kind: "items", required: true }, { kind: "lines", required: false }, { kind: "flows", required: false }],
    files: ["commits.ts"],
  },
  // follow/index.ts + itemRoleTools：排除 settle_items/list_items，note_item_change 交变化。
  {
    id: "item-follow",
    roles: ["item-follow"],
    runs: ["item-follow"],
    reads: [
      { kind: "asks", required: false },
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "items", required: true }, { kind: "lines", required: false },
      { kind: "people", required: false }, { kind: "work", required: false }, { kind: "skills", required: false },
      { kind: "cases", required: false }, { kind: "flows", required: false },
    ],
    writes: [{ kind: "items", required: true }, { kind: "sources", required: false }, { kind: "lines", required: false }],
    files: ["follow/evidence.ts", "follow/findings.ts", "follow/index.ts", "follow/places.ts", "follow/sources.ts"],
  },
  // reconcile.ts：只读工具加 submit_flow_reconcile；原角色的 stage_report/stage_reopen 被过滤。
  {
    id: "flow-reconcile",
    roles: ["flow-reconcile"],
    runs: ["flow-reconcile"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "items", required: true }, { kind: "lines", required: false },
      { kind: "flows", required: true }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "skills", required: false }, { kind: "cases", required: false },
    ],
    writes: [{ kind: "flows", required: true }],
    files: ["reconcile.ts"],
  },
  // review.ts：coach 禁记忆、档案、经验和回复写；save_flow 保留。
  {
    id: "flow-review",
    roles: ["coach"],
    runs: ["flow-review"],
    reads: [
      { kind: "asks", required: false },
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "flows", required: true }, { kind: "skills", required: false }, { kind: "agents", required: false },
      { kind: "people", required: false }, { kind: "work", required: false }, { kind: "cases", required: false },
    ],
    writes: [{ kind: "flows", required: true }, { kind: "asks", required: false }],
    files: ["review.ts"],
  },
  // blocker-review.ts：阻塞与新事实输入，宿主记信号并可能补事项变化。
  {
    id: "flow-blocker-check",
    roles: [],
    runs: ["flow-blocker-check"],
    reads: [
      { kind: "items", required: true }, { kind: "lines", required: false }, { kind: "flows", required: true },
      { kind: "asks", required: false }, { kind: "sources", required: false }, { kind: "chats", required: false },
    ],
    writes: [{ kind: "flows", required: false }, { kind: "items", required: false }],
    files: ["blocker-facts.ts", "blocker-review.ts"],
  },
  // takeover.ts：只读调查后宿主应用承接结果，确认的步骤经 addMessage 写入执行会话。
  {
    id: "item-takeover",
    roles: [],
    runs: ["item-takeover"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: true }, { kind: "lines", required: false },
      { kind: "flows", required: false }, { kind: "skills", required: false },
    ],
    writes: [{ kind: "items", required: false }, { kind: "flows", required: false }, { kind: "asks", required: false }, { kind: "chats", required: false }],
    files: ["takeover.ts"],
  },
  // engine.ts：动态角色/档案的额外读写仍由对应消费者声明，stage_report 为阶段交结果。
  {
    id: "flow-stage",
    roles: [],
    runs: ["flow-stage"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: true }, { kind: "lines", required: false },
      { kind: "flows", required: true }, { kind: "skills", required: false }, { kind: "agents", required: false },
    ],
    writes: [{ kind: "flows", required: true }, { kind: "asks", required: false }],
  },
  // plugins/runner.ts：声明式 runner 的阶段与关联事项。
  {
    id: "flow-runner",
    roles: [],
    runs: ["flow-runner"],
    reads: [{ kind: "items", required: true }, { kind: "flows", required: true }, { kind: "skills", required: false }],
    writes: [{ kind: "items", required: false }, { kind: "flows", required: true }, { kind: "asks", required: false }],
    files: ["plugins/runner.ts"],
  },
  // requests/：受理需求、替人建单、上线以后收尾。
  {
    id: "flow-requests",
    roles: [],
    runs: ["flows-request"],
    // 级别要拆成多件的，点头以后建一条共同的线（context/items/tracking/plan/upgrade.ts）。
    reads: [{ kind: "items", required: true }, { kind: "lines", required: false }, { kind: "flows", required: true }, { kind: "asks", required: false }, { kind: "chats", required: false }, { kind: "topics", required: false }],
    writes: [{ kind: "items", required: true }, { kind: "lines", required: false }, { kind: "flows", required: true }, { kind: "asks", required: false }],
    files: ["requests/receipts.ts", "requests/reviewers.ts", "engine/acceptance-check.ts", "requests/preview.ts", "requests/policy.ts", "requests/accept.ts", "requests/begin.ts", "requests/draft.ts", "requests/finish.ts", "requests/tickets.ts", "plugins/object-create.ts"],
  },
  // engine.ts / store.ts：启动、关联与 changeStage。
  {
    id: "flows.engine",
    roles: [],
    runs: [],
    reads: [
      { kind: "lines", required: false },
      { kind: "items", required: true }, { kind: "sources", required: false }, { kind: "requirements", required: false },
      { kind: "flows", required: true }, { kind: "skills", required: false }, { kind: "asks", required: false },
    ],
    writes: [{ kind: "flows", required: true }, { kind: "items", required: false }, { kind: "asks", required: false }],
    files: [
      "engine.ts", "engine/acceptance.ts", "engine/actions.ts", "engine/advance.ts", "engine/execution.ts", "engine/questions.ts", "engine/retry.ts",
      "engine/state.ts", "engine/view.ts", "gates.ts", "objects.ts", "plugins/gates.ts", "plugins/objects.ts", "signals.ts",
      "store.ts", "stages/dependencies.ts", "context/object.ts", "tools/objects.ts",
    ],
  },
];
