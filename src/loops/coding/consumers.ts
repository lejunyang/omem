import type { ConsumerDeclaration } from "../../kernel/modules/context-types.ts";

// required 表示缺少此种类就失去本消费者的职责；工具可用不表示每轮都会使用。
// 共享 search/read_source/read_page 的子类按能力展开，种类开关与空间权限另行判定。
export const consumers: readonly ConsumerDeclaration[] = [
  {
    id: "coding.environment",
    roles: ["coding-environment"],
    runs: ["code", "review", "coding-check"],
    reads: [{ kind: "asks", required: false }], writes: [{ kind: "asks", required: false }],
    files: ["environment/discovery.ts", "environment/approvals.ts", "environment/overview.ts", "tools/environment.ts"],
  },
  // coder.md / checks/pre-check.ts + code.ts：预查与编码共用 code 运行；交需求测试、待决和任务结果。
  {
    id: "code",
    roles: ["coder", "business-analyst"],
    runs: ["code"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "skills", required: false }, { kind: "repo-lessons", required: false }, { kind: "asks", required: false },
    ],
    writes: [{ kind: "requirements", required: false }, { kind: "asks", required: false }],
    files: [
      "branch/code-branch.ts", "branch/code-git.ts", "checks/code-ci.ts", "checks/pre-check.ts", "code-confirm-hold.ts",
      "code-delivery.ts", "code-questions.ts", "code-stops.ts", "code.ts", "environment/blocked.ts", "environment/wait.ts", "loop/advance.ts", "peer-code.ts", "run/apply.ts",
      "run/sync.ts", "tasks/code-tasks.ts",
    ],
  },
  // tasks/req-split.ts：save_requirements 写需求，scopeItem 将顶层节点挂到事项材料。
  {
    id: "req-split",
    roles: ["req-splitter"],
    runs: ["req-split"],
    reads: [
      { kind: "asks", required: false },
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: true }, { kind: "lines", required: false },
      { kind: "skills", required: false }, { kind: "flows", required: false },
    ],
    writes: [{ kind: "requirements", required: true }, { kind: "items", required: false }],
    files: ["tasks/req-split.ts", "tools/requirements.ts"],
  },
  // 评审角色 frontmatter + prepareRun：同一 review 运行的角色并集，负责人可显式补仓库经验提议。
  {
    id: "review",
    roles: ["reviewer", "review-business", "review-arch", "review-history", "review-simplify", "review-style", "review-lead"],
    runs: ["review", "code"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "skills", required: false }, { kind: "repo-lessons", required: false },
      { kind: "items", required: false }, { kind: "lines", required: false }, { kind: "asks", required: false },
    ],
    writes: [{ kind: "repo-lessons", required: false }, { kind: "asks", required: false }],
    files: [
      "review/context.ts", "review/decisions.ts", "review/rereview.ts", "review/review-chain.ts", "review/review-fix.ts",
      "review/review-sync.ts", "review/review.ts", "run/request.ts",
    ],
  },
  // tour/：代码写完后只读地讲解改动，引文按能读的材料核对，结果存在运行目录。
  {
    id: "coding.tour",
    roles: ["coding-tour"],
    runs: ["coding-tour"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
    ],
    writes: [],
    files: ["tour/evidence.ts", "tour/tour.ts"],
  },
  // tour/trial.ts：去掉一段代码跑仓库的检查，没有模型，也不读材料。
  { id: "coding.trial", roles: [], runs: ["coding-trial"], reads: [], writes: [], files: ["tour/trial.ts"] },
  // tasks/stage-results.ts / code-chain.ts：宿主把交办结果接回事项和阶段，记录需求验证。
  {
    id: "coding.results",
    roles: [],
    runs: [],
    reads: [
      { kind: "sources", required: false }, { kind: "items", required: false }, { kind: "requirements", required: false },
      { kind: "flows", required: false },
    ],
    writes: [
      { kind: "items", required: false }, { kind: "requirements", required: false }, { kind: "flows", required: false },
      { kind: "asks", required: false },
    ],
    files: ["tasks/code-chain.ts", "tasks/stage-results.ts"],
  },
  // code-lessons.ts：采纳评审经验，更新命中和证据。
  {
    id: "coding.repo-lessons",
    roles: [],
    runs: [],
    reads: [{ kind: "sources", required: false }, { kind: "repo-lessons", required: true }],
    writes: [{ kind: "repo-lessons", required: true }],
    files: ["code-lessons.ts"],
  },
];
