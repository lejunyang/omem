import type { ConsumerDeclaration } from "../../kernel/modules/context-types.ts";

// required 表示缺少此种类就失去本消费者的职责；工具可用不表示每轮都会使用。
// 共享 search/read_source/read_page 的子类按能力展开，种类开关与空间权限另行判定。
export const consumers: readonly ConsumerDeclaration[] = [
  {
    id: "sources.products", roles: [], runs: [],
    files: ["products/manifest.ts", "products/links.ts", "products/read.ts", "products/store.ts"],
    reads: [{ kind: "sources", required: true }, { kind: "definitions", required: false }, { kind: "items", required: false },
      { kind: "pages", required: false }, { kind: "memory", required: false }, { kind: "search", required: false }],
    writes: [{ kind: "sources", required: true }, { kind: "search", required: false }],
  },
  // jobs/ingest.ts / ingest.md：材料专门整理；画像、页面、记忆、事项是可选产物。
  {
    id: "ingest",
    roles: ["ingest"],
    runs: ["ingest", "ingest-shadow"],
    reads: [
      { kind: "asks", required: false },
      { kind: "sources", required: true }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "skills", required: false }, { kind: "flows", required: false },
    ],
    writes: [
      { kind: "sources", required: true }, { kind: "pages", required: false }, { kind: "people", required: false },
      { kind: "work", required: false }, { kind: "cases", required: false }, { kind: "memory", required: false },
      { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "asks", required: false }, // 精读抽查给决策记录标注结果。
    ],
    files: ["jobs/ingest.ts", "jobs/ingest-queue.ts", "jobs/ingest-judge.ts", "jobs/ingest-ai.ts", "jobs/ingest-schedule.ts", "jobs/ingest-follow.ts", "intake/reading-tier.ts", "intake/reading.ts", "intake/reading-pace.ts", "intake/reading-store.ts", "intake/ingest-context.ts", "intake/ingest-result.ts"],
  },
  // jobs/ingest.ts / archivist.md：classify_source 改归属。
  {
    id: "archive",
    roles: ["archivist"],
    runs: ["archive"],
    reads: [
      { kind: "sources", required: true }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "skills", required: false }, { kind: "people", required: false },
      { kind: "work", required: false }, { kind: "cases", required: false },
    ],
    writes: [{ kind: "sources", required: true }, { kind: "chats", required: false }],
  },
  // draftArchiveRule：只交归档规则提议；规则不在十八种知识里。
  {
    id: "archive-rule-draft",
    roles: ["archive-rule-writer"],
    runs: ["archive-rule-draft"],
    reads: [{ kind: "skills", required: false }],
    writes: [],
  },
  // memory/digest.ts 的 triage 批次，实际角色在 sources；set_source_attention 定级。
  {
    id: "triage",
    roles: ["triager"],
    runs: ["triage"],
    reads: [
      { kind: "sources", required: true }, { kind: "chats", required: false }, { kind: "definitions", required: false },
      { kind: "cases", required: false }, { kind: "skills", required: false }, { kind: "memory", required: false },
    ],
    writes: [{ kind: "sources", required: true }],
  },
  // quality/audit.ts：Wiki 检查与定级抽样，宿主落质量记录和复查标记。
  {
    id: "quality-audit",
    roles: [],
    runs: ["quality-audit"],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "definitions", required: false }, { kind: "memory", required: false }, { kind: "requirements", required: false },
      { kind: "search", required: false }, { kind: "people", required: false }, { kind: "work", required: false },
      { kind: "cases", required: false }, { kind: "skills", required: false },
    ],
    writes: [{ kind: "sources", required: false }, { kind: "pages", required: false }],
    files: ["quality/audit.ts"],
  },
  // activity.ts recordCodeActivity：读代码活动并以 appendToSource 写每日材料。
  {
    id: "sources.activity",
    roles: [],
    runs: [],
    reads: [{ kind: "sources", required: false }],
    writes: [{ kind: "sources", required: true }],
    files: ["activity.ts"],
  },
  // code/code-baseline.ts / code-index.ts：仓库基线与代码材料刷新。
  {
    id: "sources.repo-sync",
    roles: [],
    runs: [],
    reads: [{ kind: "sources", required: true }],
    writes: [{ kind: "sources", required: true }],
    files: ["code/code-baseline.ts", "code/code-index.ts"],
  },
  // intake/homing.ts / member-homing.ts：夜间归位维护；member-moves.ts：成员移回；doc-homing.ts：归队前的成稿判断（记判断记录）。
  {
    id: "sources.archive-sweep",
    roles: [],
    runs: [],
    reads: [{ kind: "sources", required: true }, { kind: "chats", required: false }, { kind: "pages", required: false }],
    writes: [{ kind: "sources", required: true }, { kind: "chats", required: false }, { kind: "asks", required: false }],
    files: ["intake/member-homing.ts", "intake/member-moves.ts", "intake/doc-homing.ts"],
  },
  // links/cite-backfill.ts / cite-anchors.ts：补引用支撑记录，过期画像另写 stale_at。
  {
    id: "sources.cite-backfill",
    roles: [],
    runs: [],
    reads: [
      { kind: "sources", required: false }, { kind: "chats", required: false }, { kind: "pages", required: false },
      { kind: "memory", required: false }, { kind: "items", required: false }, { kind: "lines", required: false },
      { kind: "people", required: false }, { kind: "work", required: false }, { kind: "cases", required: false },
    ],
    writes: [{ kind: "people", required: false }],
    files: ["links/cite-backfill.ts"],
  },
];
