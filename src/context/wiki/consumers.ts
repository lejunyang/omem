import type { ConsumerDeclaration } from "../../kernel/modules/context-types.ts";

// required 表示缺少此种类就失去本消费者的职责；工具可用不表示每轮都会使用。
// 共享 search/read_source/read_page 的子类按能力展开，种类开关与空间权限另行判定。
export const consumers: readonly ConsumerDeclaration[] = [
  // jobs/pages.ts：规划、读画像及整理结果，write_page / move_page。
  {
    id: "wiki-plan",
    roles: ["wiki-planner"],
    runs: ["wiki-plan"],
    reads: [
      { kind: "sources", required: true }, { kind: "chats", required: false }, { kind: "pages", required: true },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: true }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "skills", required: false }, { kind: "flows", required: false },
    ],
    writes: [
      { kind: "sources", required: false }, { kind: "pages", required: true }, { kind: "people", required: false },
      { kind: "work", required: false }, { kind: "cases", required: false },
    ],
  },
  // wiki-writer.md：页面写作，revise_source_finding / add_asks。
  {
    id: "wiki-write",
    roles: ["wiki-writer"],
    runs: ["wiki-write"],
    reads: [
      { kind: "sources", required: true }, { kind: "chats", required: false }, { kind: "pages", required: true },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: true }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "skills", required: false },
    ],
    writes: [
      { kind: "sources", required: false }, { kind: "pages", required: true }, { kind: "people", required: false },
      { kind: "work", required: false }, { kind: "cases", required: false }, { kind: "search", required: false },
    ],
  },
  // verify.ts / quality/levels.ts：submit_page_check / submit_level_check 后宿主保存核对与定级。
  {
    id: "wiki.wiki-checker",
    roles: ["wiki-checker"],
    runs: ["wiki-write", "quality-audit", "distill", "wiki-resolve"],
    reads: [
      { kind: "sources", required: true }, { kind: "chats", required: false }, { kind: "pages", required: true },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: true }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "skills", required: false },
    ],
    writes: [{ kind: "pages", required: false }, { kind: "sources", required: false }],
  },
  // jobs/pages.ts：材料变化后的页面修正和未决状态。
  {
    id: "wiki-lint",
    roles: ["wiki-linter"],
    runs: ["wiki-lint"],
    reads: [
      { kind: "sources", required: true }, { kind: "chats", required: false }, { kind: "pages", required: true },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: true }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "skills", required: false },
    ],
    writes: [
      { kind: "pages", required: true }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false },
    ],
  },
  // wiki-organizer.md：move_page / write_page。
  {
    id: "wiki-organize",
    roles: ["wiki-organizer"],
    runs: ["wiki-organize"],
    reads: [
      { kind: "pages", required: true }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "skills", required: false },
    ],
    writes: [
      { kind: "pages", required: true }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false },
    ],
  },
  // memory/digest.ts：精读出页面/案例/记忆与标注；这些产物可分别为空。
  {
    id: "digest",
    roles: ["distiller"],
    runs: ["digest"],
    reads: [
      { kind: "sources", required: true }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "skills", required: false }, { kind: "flows", required: false },
    ],
    writes: [
      { kind: "pages", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "memory", required: false }, { kind: "sources", required: false },
    ],
  },
  // distill.ts：按 knowledge/case/data/method/experience 分支写，具体写目标取决于提名类型。
  {
    id: "distill",
    roles: [],
    runs: ["distill"],
    reads: [
      { kind: "sources", required: true }, { kind: "chats", required: false }, { kind: "pages", required: true },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: true }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "skills", required: false }, { kind: "agents", required: false },
    ],
    writes: [
      { kind: "pages", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "sources", required: false }, { kind: "definitions", required: false },
      { kind: "memory", required: false }, { kind: "skills", required: false }, { kind: "search", required: false },
    ],
  },
  // distill.ts / 对应角色：读线索和旧查询，nominate_distill / settle_leads / add_asks；提名不直接写正文。
  {
    id: "distill-scout",
    roles: ["distill-scout"],
    runs: ["distill-scout"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: true }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "skills", required: false }, { kind: "flows", required: false },
    ],
    writes: [{ kind: "search", required: false }],
  },
  // distill.ts / 对应角色：读线索和旧查询，nominate_distill / settle_leads / add_asks；提名不直接写正文。
  {
    id: "file-scout",
    roles: ["file-scout"],
    runs: ["file-scout"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: true }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "skills", required: false }, { kind: "flows", required: false },
    ],
    writes: [{ kind: "search", required: false }],
  },
  // distill.ts / 对应角色：读线索和旧查询，nominate_distill / settle_leads / add_asks；提名不直接写正文。
  {
    id: "miss-scout",
    roles: ["miss-scout"],
    runs: ["miss-scout"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: true }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "skills", required: false }, { kind: "flows", required: false },
    ],
    writes: [{ kind: "search", required: false }],
    files: ["miss-leads.ts", "miss-scout.ts"],
  },
  // verify.ts：Wiki 未决调查，宿主保存页面问题处理。
  {
    id: "wiki-resolve",
    roles: [],
    runs: ["wiki-resolve"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: true },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "skills", required: false }, { kind: "agents", required: false },
    ],
    writes: [
      { kind: "pages", required: true }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "asks", required: false },
    ],
  },
  // migrate.ts：旧未决段迁到页面问题记录。
  {
    id: "wiki-migrate",
    roles: [],
    runs: ["wiki-migrate"],
    reads: [
      { kind: "pages", required: true }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false },
    ],
    writes: [{ kind: "pages", required: true }],
    files: ["migrate.ts"],
  },
  // corrections.ts：页面更正回扫。
  {
    id: "wiki-sweep",
    roles: [],
    runs: ["wiki-sweep"],
    reads: [
      { kind: "pages", required: true }, { kind: "sources", required: false }, { kind: "chats", required: false },
      { kind: "people", required: false }, { kind: "work", required: false }, { kind: "cases", required: false },
    ],
    writes: [{ kind: "pages", required: true }],
    files: ["corrections.ts"],
  },
  // jobs/pages.ts syncSpace：同步目录材料，页面可选读取，只排 wiki-lint。
  {
    id: "sync",
    roles: [],
    runs: ["sync"],
    reads: [
      { kind: "sources", required: true }, { kind: "pages", required: false }, { kind: "skills", required: false },
      { kind: "people", required: false }, { kind: "work", required: false }, { kind: "cases", required: false },
    ],
    writes: [{ kind: "sources", required: true }],
  },
  // coverage.ts / upkeep.ts：读覆盖和原文变化，排写作/巡检；实际页面写入由对应运行消费。
  {
    id: "wiki.coverage",
    roles: [],
    runs: [],
    reads: [
      { kind: "sources", required: true }, { kind: "pages", required: true }, { kind: "search", required: true },
      { kind: "people", required: false }, { kind: "work", required: false }, { kind: "cases", required: false },
    ],
    writes: [],
    files: ["coverage.ts", "upkeep.ts"],
  },
  // 未接线的只读发布预审，只核对候选引用的原件版本，不读取或写入页面。
  {
    id: "wiki.publication-dry-run",
    roles: [],
    runs: [],
    reads: [{ kind: "sources", required: true }],
    writes: [],
    files: ["publication-dry-run.ts"],
  },
  // 仅合成宿主调用的正式提交路径。试点没有生产入口。
  {
    id: "wiki.publication-commit",
    roles: [],
    runs: [],
    reads: [{ kind: "sources", required: true }, { kind: "pages", required: true }],
    writes: [{ kind: "pages", required: true }],
    files: ["publication-commit.ts", "verified-note.ts"],
  },
  {
    id: "wiki.publication-current-read",
    roles: [],
    runs: [],
    reads: [{ kind: "sources", required: true }, { kind: "pages", required: true }],
    writes: [],
    files: ["publication-read.ts"],
  },
];
