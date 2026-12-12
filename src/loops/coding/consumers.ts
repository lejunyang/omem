import type { ConsumerDeclaration } from "../../kernel/modules/context-types.ts";

// required 表示缺少此种类就失去本消费者的职责；工具可用不表示每轮都会使用。
// 共享 search/read_source/read_page 的子类按能力展开，种类开关与空间权限另行判定。
export const consumers: readonly ConsumerDeclaration[] = [
  // coder.md + code.ts 的交结果工具：需求测试、待决和任务结果；可直接从本地代码工作区运行。
  {
    id: "code",
    roles: ["coder"],
    runs: ["code"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "skills", required: false }, { kind: "repo-lessons", required: false },
    ],
    writes: [{ kind: "requirements", required: false }, { kind: "asks", required: false }],
  },
  // tasks/req-split.ts：按事项拆需求，save_requirements 是专门写目标。
  {
    id: "req-split",
    roles: ["req-splitter"],
    runs: ["req-split"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: true }, { kind: "lines", required: false },
      { kind: "skills", required: false },
    ],
    writes: [{ kind: "requirements", required: true }],
  },
  // business-analyst.md / checks/pre-check.ts：交简报入运行。
  {
    id: "coding.business-analyst",
    roles: ["business-analyst"],
    runs: ["code"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "skills", required: false }, { kind: "repo-lessons", required: false },
    ],
    writes: [],
  },
  // 评审角色 frontmatter 和 prepareRun 的 REVIEW_TOOLS；问题与变更点写评审记录。
  {
    id: "coding.reviewer",
    roles: ["reviewer"],
    runs: ["review", "code"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "skills", required: false }, { kind: "repo-lessons", required: false },
    ],
    writes: [],
  },
  // 评审角色 frontmatter 和 prepareRun 的 REVIEW_TOOLS；问题与变更点写评审记录。
  {
    id: "coding.review-business",
    roles: ["review-business"],
    runs: ["review", "code"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "skills", required: false }, { kind: "repo-lessons", required: false },
      { kind: "items", required: false }, { kind: "lines", required: false },
    ],
    writes: [],
  },
  // 评审角色 frontmatter 和 prepareRun 的 REVIEW_TOOLS；问题与变更点写评审记录。
  {
    id: "coding.review-arch",
    roles: ["review-arch"],
    runs: ["review", "code"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "skills", required: false }, { kind: "repo-lessons", required: false },
    ],
    writes: [],
  },
  // 评审角色 frontmatter 和 prepareRun 的 REVIEW_TOOLS；问题与变更点写评审记录。
  {
    id: "coding.review-history",
    roles: ["review-history"],
    runs: ["review", "code"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "skills", required: false }, { kind: "repo-lessons", required: false },
      { kind: "items", required: false }, { kind: "lines", required: false },
    ],
    writes: [],
  },
  // 评审角色 frontmatter 和 prepareRun 的 REVIEW_TOOLS；问题与变更点写评审记录。
  {
    id: "coding.review-simplify",
    roles: ["review-simplify"],
    runs: ["review", "code"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "skills", required: false }, { kind: "repo-lessons", required: false },
    ],
    writes: [],
  },
  // 评审角色 frontmatter 和 prepareRun 的 REVIEW_TOOLS；问题与变更点写评审记录。
  {
    id: "coding.review-style",
    roles: ["review-style"],
    runs: ["review", "code"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "skills", required: false }, { kind: "repo-lessons", required: false },
    ],
    writes: [],
  },
  // 评审任务带仓库经验；prepareRun 过滤后交问题入运行，负责人在 code-overlap.ts 显式补 propose_repo_lesson。
  {
    id: "coding.review-lead",
    roles: ["review-lead"],
    runs: ["review", "code"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "skills", required: false }, { kind: "repo-lessons", required: false },
      { kind: "items", required: false }, { kind: "lines", required: false },
    ],
    writes: [{ kind: "repo-lessons", required: false }],
  },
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
  },
  // code-lessons.ts：采纳评审经验，更新命中和证据。
  {
    id: "coding.repo-lessons",
    roles: [],
    runs: [],
    reads: [{ kind: "sources", required: false }, { kind: "repo-lessons", required: true }],
    writes: [{ kind: "repo-lessons", required: true }],
  },
];
