import type { ConsumerDeclaration } from "../../kernel/modules/context-types.ts";

// required 表示缺少此种类就失去本消费者的职责；工具可用不表示每轮都会使用。
// 共享 search/read_source/read_page 的子类按能力展开，种类开关与空间权限另行判定。
export const consumers: readonly ConsumerDeclaration[] = [
  // 会后整理核对关联事项、来源和已有的截止决定。
  {
    id: "improve.meeting-outcomes",
    roles: [], runs: [],
    reads: [{ kind: "items", required: true }, { kind: "lines", required: false }, { kind: "sources", required: true },
      { kind: "chats", required: false }, { kind: "requirements", required: false }],
    writes: [{ kind: "items", required: true }, { kind: "lines", required: false }, { kind: "asks", required: false }],
    files: ["meeting-outcomes.ts"],
  },
  // coach.md：复盘写记忆、档案/技能提议、流程、回复结果和仓库经验。
  {
    id: "improve.coach",
    roles: ["coach"],
    runs: ["agent"],
    reads: [
      { kind: "asks", required: false },
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "flows", required: false }, { kind: "skills", required: false }, { kind: "agents", required: false },
      { kind: "cases", required: false }, { kind: "repo-lessons", required: false }, { kind: "people", required: false },
      { kind: "work", required: false },
    ],
    writes: [
      { kind: "memory", required: false }, { kind: "agents", required: false }, { kind: "skills", required: false },
      { kind: "flows", required: false }, { kind: "cases", required: false }, { kind: "repo-lessons", required: false }, { kind: "asks", required: false },
    ],
  },
  // outcome-review.ts / wiki/distill.ts afterSweep：保存回复结果，并将已更正的记忆、页面送回复核。
  {
    id: "outcome-review",
    roles: ["outcome-reviewer"],
    runs: ["outcome-review"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: true }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "skills", required: false }, { kind: "cases", required: false },
      { kind: "people", required: false }, { kind: "work", required: false }, { kind: "flows", required: false }, { kind: "items", required: false },
      { kind: "repo-lessons", required: false },
    ],
    writes: [{ kind: "cases", required: true }, { kind: "memory", required: false }, { kind: "pages", required: false }],
    files: ["outcome-review.ts", "personal-outcomes.ts"],
  },
  // replay.ts judgeCall：无工具、输入冻结证据，评分写运行/回放记录。
  {
    id: "replay-judge",
    roles: ["replay-judge"],
    runs: ["replay-judge"],
    reads: [
      { kind: "chats", required: false }, { kind: "sources", required: false }, { kind: "pages", required: false },
      { kind: "memory", required: false }, { kind: "cases", required: false }, { kind: "people", required: false },
      { kind: "work", required: false },
    ],
    writes: [],
  },
  {
    id: "eval-author", roles: ["eval-author"], runs: ["eval-author"],
    reads: [{ kind: "search", required: true }, { kind: "chats", required: true }, { kind: "sources", required: false },
      { kind: "pages", required: false }, { kind: "memory", required: false }, { kind: "cases", required: false }, { kind: "work", required: false }],
    writes: [],
    files: ["evals/knowledge/author.ts", "tools/eval-evidence.ts"],
  },
  // evals/scoring.ts / judgeCall：无工具、按冻结输入判分，评分写评测/运行记录。
  {
    id: "eval-judge",
    roles: ["eval-judge"],
    runs: ["eval-judge"],
    reads: [
      { kind: "chats", required: false }, { kind: "sources", required: false }, { kind: "pages", required: false },
      { kind: "memory", required: false }, { kind: "cases", required: false }, { kind: "people", required: false },
      { kind: "work", required: false },
    ],
    writes: [],
    files: ["evals/scoring.ts"],
  },
  // replay.ts applyEffects：调整记忆、事项和材料；关页的作用是排巡检而非直接改页。
  {
    id: "replay",
    roles: [],
    runs: ["replay"],
    reads: [
      { kind: "chats", required: false }, { kind: "sources", required: false }, { kind: "pages", required: false },
      { kind: "memory", required: false }, { kind: "skills", required: false }, { kind: "agents", required: false },
      { kind: "cases", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
    ],
    writes: [{ kind: "memory", required: false }, { kind: "items", required: false }, { kind: "sources", required: false }],
    files: ["replay-skills.ts", "replay.ts"],
  },
  // replay/arms.ts：独立冻结视图，只读；某 arm 所需种类按该 arm 的变量再判。
  {
    id: "replay-arm",
    roles: [],
    runs: ["replay-arm"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "skills", required: false }, { kind: "agents", required: false },
    ],
    writes: [],
    files: ["replay/arms.ts"],
  },
  // evals/run.ts：评测数据和运行结果不另造知识种类。
  {
    id: "eval",
    roles: [],
    runs: ["eval"],
    reads: [
      { kind: "chats", required: false }, { kind: "sources", required: false }, { kind: "pages", required: false },
      { kind: "memory", required: false }, { kind: "skills", required: false }, { kind: "agents", required: false },
      { kind: "cases", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
    ],
    writes: [],
    files: ["evals/run.ts", "worlds/jobs/wiki-plan.ts"],
  },
  {
    // 搜索共用的入口也能记候选。独立评测显式关闭记录，不落使用历史。
    id: "improve.retrieval",
    roles: [], runs: [], files: ["evals/retrieval.ts", "worlds/retrieval/run.ts", "evals/knowledge/probe.ts", "evals/knowledge/reports.ts", "evals/knowledge/experiment.ts", "worlds/jobs/knowledge.ts"],
    reads: [{ kind: "search", required: true }, { kind: "sources", required: false }, { kind: "pages", required: false },
      { kind: "memory", required: false }, { kind: "work", required: false }, { kind: "definitions", required: false }],
    writes: [{ kind: "search", required: false }],
  },
  // evals/run.ts：按冻结上下文运行回答，生产知识只读。
  {
    id: "eval-arm",
    roles: [],
    runs: ["eval-arm"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "skills", required: false }, { kind: "agents", required: false },
    ],
    writes: [],
  },
  // evals/cases.ts：将原问答与引用材料收录成可复用评测案例。
  {
    id: "improve.eval-collect",
    roles: [],
    runs: [],
    reads: [
      { kind: "chats", required: false }, { kind: "sources", required: false }, { kind: "pages", required: false },
      { kind: "memory", required: false }, { kind: "cases", required: false }, { kind: "people", required: false },
      { kind: "work", required: false },
    ],
    writes: [{ kind: "cases", required: false }],
    files: ["evals/cases.ts", "evals/knowledge/evidence.ts", "evals/knowledge/delivery.ts", "evals/knowledge/expectations.ts", "evals/knowledge/cohorts.ts", "evals/knowledge/leads.ts", "evals/knowledge/diagnostics.ts"],
  },
  // prompt/ai-policy-proposal.ts：propose_ai_policy 起确认卡；AI 配置本身不另起知识种类。
  {
    id: "ai-policy-draft",
    roles: ["ai-policy-writer"],
    runs: ["ai-policy-draft"],
    reads: [{ kind: "agents", required: false }, { kind: "skills", required: false }],
    writes: [{ kind: "asks", required: true }],
  },
  // behavior-changes.ts：撤回技能、档案或经验改动，更新待决并把恢复结果记回原运行的会话。
  {
    id: "improve.behavior-changes",
    roles: [],
    runs: [],
    reads: [
      { kind: "chats", required: false }, { kind: "asks", required: false }, { kind: "sources", required: false },
      { kind: "skills", required: false }, { kind: "agents", required: false }, { kind: "cases", required: false },
    ],
    writes: [
      { kind: "chats", required: false }, { kind: "asks", required: false }, { kind: "sources", required: false },
      { kind: "skills", required: false }, { kind: "agents", required: false }, { kind: "cases", required: false },
    ],
    files: ["behavior-changes.ts"],
  },
];
