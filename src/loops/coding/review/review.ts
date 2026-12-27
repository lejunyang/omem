import { seqFilter, seqMap } from "../../../core/seq.ts";
import { bumpLessonRefs } from "../code-lessons.ts";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { reviewProfileAllowed } from "../../../kernel/agent/backends/models.ts";
import { excluded } from "../../../kernel/agent/backends/capacity.ts";
import { allProfiles, excludedReviewModelsSchema } from "../../../core/config.ts";
import { all, one, run, tx } from "../../../core/db.ts";
import { HttpError, newId, now } from "../../../core/util.ts";
import { anchorHolder, dropReviewAnchors, findingHolder } from "../../../context/sources/links/cite-anchors.ts";
import { leafMatches } from "../../../kernel/base/conditions.ts";
import { isBuiltinRole } from "../../../kernel/agent/prompt/builtin-roles.ts";
import { findAgentSpec, listAgentSpecs } from "../../../kernel/agent/prompt/specs.ts";
import { independence, type AI, type Independence } from "../../../kernel/agent/backends/families.ts";
import { modules, onModuleSync } from "../../../kernel/modules/sync.ts";
import { backendLabel, modelLabel } from "../../../kernel/agent/ai/model-names.ts";

/**
 * Code review after a delegation (docs/v2/loops/coding/review.md): review-lead picks which review checks
 * run for a change (code-loop.ts leadReviewPlan); each check is a built-in review role or an agent spec,
 * runs in its own session with read-only tools, and reports structured findings with submit_review.
 */

/** What a check may use, whatever its profile allows elsewhere: reading, plus submit_review. */
const baseReviewTools = ["list_spaces", "search", "req_read", "req_tree", "scan", "read_source", "source_outline", "list_sources", "find_symbol", "list_pages", "read_page", "recall", "list_items", "read_item", "list_conversations", "read_conversation", "list_skills", "read_skill", "code_history"];
export const REVIEW_TOOLS = [...baseReviewTools];

/** Built-in checks: label and one line on what each looks at. */
export const BUILTIN_CHECKS: Record<string, { label: string; about: string }> = {
  reviewer: { label: "功能", about: "需求是否实现、边界与错误处理、测试覆盖、多余改动" },
  "review-business": { label: "业务", about: "对照需求逐条核对业务规则是否实现一致" },
  "review-arch": { label: "架构", about: "模块边界、依赖方向、抽象取舍、跨仓库接口" },
  "review-style": { label: "规范", about: "项目写明的约定有没有被违反，命名、注释和类型写法会不会误导人" },
  "review-history": { label: "历史", about: "以前类似改动踩过的坑" },
  "review-simplify": { label: "精简", about: "功能不变时能删、能合并、能内联或改用已有实现的代码" },
};

export const SEVERITIES = ["blocker", "major", "minor", "nit"] as const;
export type Severity = (typeof SEVERITIES)[number];
export const SEVERITY_LABEL: Record<Severity, string> = { blocker: "阻断", major: "严重", minor: "一般", nit: "提示" };

// ---- conditions ---------------------------------------------------------------------------

/** Facts every change has, with what each means; the task's text comes after the modules' facts. */
const CHANGE_FIELDS: Record<string, [string, string]> = {
  "change.lines": ["改动行数", "所有仓库新增加删除的行数之和。"],
  "change.codeLines": ["有效代码改动行数", "只算源代码文件（按扩展名：ts、vue、go、java、py…）的增删行数，不算文档、锁文件、JSON/YAML 配置、样式和压缩文件。"],
  "change.files": ["改动文件数", "改动的文件数，几个仓库合计。"],
  "change.repos": ["改动仓库数", "有改动的仓库数。"],
  "change.paths": ["改动路径", "改动文件在仓库里的路径；“包含 auth”表示任一路径带 auth。"],
  "change.checksPassed": ["检查全部通过", "配置了检查命令的仓库是否全部通过；没有检查命令算通过。"],
};
const TASK_FIELDS: Record<string, [string, string]> = {
  "task.text": ["任务原文", "交办时的任务原文，可按关键词判断。"],
};
/** What the review settings offer (GET /api/review/fields): the facts above and the enabled modules' (loops/coding/extension-points.ts `reviewFacts`), kept in step with the modules. */
export const REVIEW_FIELDS: Record<string, string> = {};
export const REVIEW_FIELD_HELP: Record<string, string> = {};
onModuleSync((enabled) => {
  REVIEW_TOOLS.splice(0, REVIEW_TOOLS.length, ...baseReviewTools, ...enabled.flatMap(m => m.toolMarks?.review ?? []));
  for (const k of Object.keys(REVIEW_FIELDS)) delete REVIEW_FIELDS[k], delete REVIEW_FIELD_HELP[k];
  const facts = enabled.flatMap((m) => m.extends?.reviewFacts ?? []).map((f): [string, [string, string]] => [f.key, [f.label, f.help]]);
  for (const [k, [label, help]] of [...Object.entries(CHANGE_FIELDS), ...facts, ...Object.entries(TASK_FIELDS)]) {
    REVIEW_FIELDS[k] = label;
    REVIEW_FIELD_HELP[k] = help;
  }
});
/** A field's name, a module's fact included while its module is off: a condition naming one still reads and is then never true. */
const fieldLabel = (k: string) => CHANGE_FIELDS[k]?.[0] ?? TASK_FIELDS[k]?.[0] ?? modules().flatMap((m) => m.extends?.reviewFacts ?? []).find((f) => f.key === k)?.label ?? k;
const NUMERIC = new Set(["change.lines", "change.codeLines", "change.files", "change.repos"]);
export const REVIEW_OPS = ["gte", "lte", "equals", "contains", "startsWith", "endsWith", "in", "is"] as const;
export type ReviewCondition = { field: string; op: (typeof REVIEW_OPS)[number]; value: string | number | boolean | string[] } | { all: ReviewCondition[] } | { any: ReviewCondition[] } | { not: ReviewCondition };
export const reviewCondition: z.ZodType<ReviewCondition> = z.lazy(() => z.union([
  z.object({ field: z.enum([...Object.keys(CHANGE_FIELDS), ...modules().flatMap((m) => m.extends?.reviewFacts ?? []).map((f) => f.key), ...Object.keys(TASK_FIELDS)] as [string, ...string[]]), op: z.enum(REVIEW_OPS), value: z.union([z.string().max(500), z.number(), z.boolean(), z.array(z.string().max(500)).max(50)]) }).superRefine((c, ctx) => {
    const numeric = NUMERIC.has(c.field);
    if (numeric && !["gte", "lte", "equals"].includes(c.op)) ctx.addIssue({ code: "custom", message: `${fieldLabel(c.field)}只能比较大小` });
    if (numeric && !Number.isFinite(Number(c.value))) ctx.addIssue({ code: "custom", path: ["value"], message: `${fieldLabel(c.field)}要填数字` });
    if (!numeric && ["gte", "lte"].includes(c.op)) ctx.addIssue({ code: "custom", message: `${fieldLabel(c.field)}不能比较大小` });
  }),
  z.object({ all: z.array(reviewCondition).min(1).max(30) }),
  z.object({ any: z.array(reviewCondition).min(1).max(30) }),
  z.object({ not: reviewCondition }),
]));

/** A change's facts; the enabled modules' facts by their keys. */
export type ReviewMetrics = { "change.lines": number; "change.codeLines": number; "change.files": number; "change.repos": number; "change.paths": string[]; "change.checksPassed": boolean; "task.text": string; [fact: string]: number | string | string[] | boolean };

export function matchesReview(c: ReviewCondition | null | undefined, m: ReviewMetrics): boolean {
  if (!c) return true;
  if ("all" in c) return c.all.every((x) => matchesReview(x, m));
  if ("any" in c) return c.any.some((x) => matchesReview(x, m));
  if ("not" in c) return !matchesReview(c.not, m);
  const raw = m[c.field];
  if (c.op === "gte") return Number(raw) >= Number(c.value);
  if (c.op === "lte") return Number(raw) <= Number(c.value);
  if (NUMERIC.has(c.field) && c.op === "equals") return Number(raw) === Number(c.value);
  return leafMatches({ op: c.op, value: typeof c.value === "number" ? String(c.value) : c.value }, raw);
}

// ---- settings ----------------------------------------------------------------------------------

export type CheckSetting = { label: string; blocks: "blocker" | "major" | "minor"; when: ReviewCondition | null; guide?: string };
export type CheckInfo = CheckSetting & { name: string; builtin: boolean; about: string; missing: boolean };

/**
 * Profiles that offer themselves as a review check (`review:` in their frontmatter, e.g. a plugin's
 * checker) and that the owner has no entry for: a check with the offered label and condition. One whose
 * condition does not read is left out.
 */
function offeredChecks(app: App, own: Record<string, CheckSetting>): CheckInfo[] {
  return listAgentSpecs(app).flatMap((spec): CheckInfo[] => {
    if (!spec.review || own[spec.name] || BUILTIN_CHECKS[spec.name]) return [];
    const when = reviewCondition.nullable().safeParse(spec.review.when ?? null);
    if (!when.success) {
      console.warn(`[omem] Agent 档案 ${spec.name} 的 review.when 读不了，不作为评审项：${when.error.issues[0]?.message ?? ""}`);
      return [];
    }
    return [{ name: spec.name, builtin: false, about: spec.description, missing: spec.status !== "active", label: spec.review.label, blocks: spec.review.blocks, when: when.data, guide: spec.review.guide ?? "" }];
  });
}

/** Built-in checks always exist; an agent spec is a check once it has review settings (the owner's, or what it offers). */
export function reviewChecks(app: App): CheckInfo[] {
  const own = app.config.review.checks as Record<string, CheckSetting>;
  const builtin = Object.entries(BUILTIN_CHECKS).map(([name, b]): CheckInfo => ({ name, builtin: true, about: b.about, missing: false, ...({ label: b.label, blocks: "major", when: null } as CheckSetting), ...own[name] }));
  const custom = Object.entries(own).filter(([name]) => !BUILTIN_CHECKS[name]).map(([name, s]) => {
    const spec = findAgentSpec(app, name);
    return { name, builtin: false, about: spec?.description ?? "", missing: !spec || spec.status !== "active", ...s };
  });
  return [...builtin, ...custom, ...offeredChecks(app, own)];
}

/**
 * The AI the owner (or the assistant on their word) named for one part of a review: a check by its
 * name, `review-lead`, or `split` (the requirement split). The functional check also takes the older
 * single `reviewExecution`. Named choices win over rotation and the cross-family pick.
 */
export const REVIEW_AI_PARTS = ["review-lead", "split"] as const;
export function namedReviewAI(input: { studyFindingId?: string; reviewExecutions?: Record<string, import("../../../kernel/agent/execution.ts").Execution>; reviewExecution?: import("../../../kernel/agent/execution.ts").Execution; roundReview?: { ais?: Record<string, import("../../../kernel/agent/execution.ts").Execution> } }, part: string) {
  return input.roundReview?.ais?.[part] ?? input.reviewExecutions?.[part] ?? (input.studyFindingId || part === "reviewer" || part === "split" ? input.reviewExecution : undefined);
}

/** The models review rounds rotate through from the second round, unless the owner said not to for a delegation. */
export const rotationSchema = z.array(z.object({ profile: z.string().min(1), model: z.string().optional(), effort: z.string().optional() })).max(12).default([]);
export const checkSettingSchema = z.object({ label: z.string().trim().min(1).max(12), blocks: z.enum(["blocker", "major", "minor"]), when: reviewCondition.nullable(), guide: z.string().trim().max(2000).default("") });
export const reviewSettingsSchema = z.object({ checks: z.record(z.string(), checkSettingSchema), rereviewAllEvery: z.number().int().min(1).max(10).default(2), rotation: rotationSchema, excludedModels: excludedReviewModelsSchema, crossFamily: z.enum(["off", "prefer", "require"]).default("prefer"), sessions: z.enum(["auto", "two", "separate"]).default("auto") });

/** Check names must be review checks: a built-in one or an agent spec that is not a built-in role. */
export function validateReviewSettings(app: App, input: unknown) {
  const s = reviewSettingsSchema.parse(input);
  for (const name of Object.keys(s.checks)) {
    if (BUILTIN_CHECKS[name]) continue;
    if (isBuiltinRole(name)) throw new HttpError(400, `${name} 是内置角色，不能用作评审项`);
    if (!findAgentSpec(app, name)) throw new HttpError(400, `没有 Agent 档案 ${name}`);
  }
  return s;
}

export function defaultReviewSettings() {
  return { checks: {}, rereviewAllEvery: 2, rotation: [], crossFamily: "prefer" as const, sessions: "auto" as const };
}

// ---- planning ----------------------------------------------------------------------------------

/** `focus`: what review-lead asked each check to look at this time (a delegation driven by tasks, code-loop.ts). */
export type ReviewPlan = {
  /** Checks explicitly requested for this round, including unavailable profiles. */
  required?: string[];
  checks: string[]; maxRounds: number; reasons: string[]; metrics: ReviewMetrics; focus?: Record<string, string>;
  /** Which session each check goes to, where review-lead divided them (sessions.ts reviewSessions); a check left out is in the first. */
  sessions?: Record<string, number>;
  /** Checks review-lead wants another model to look at again, beside the fixes (code-overlap.ts). */
  second?: { name: string; focus: string }[];
  /** The second looks that ran on this stage (`<check>@复看`): they may submit a review too. */
  looks?: string[];
};

/**
 * A second look at a stage by another model (code-overlap.ts) is the check under this name: its
 * reviews, findings, session and verifications stay apart from the first look's.
 */
export const LOOK_MARK = "@复看";
export const lookName = (check: string) => `${check}${LOOK_MARK}`;
export const isLook = (name: string) => name.endsWith(LOOK_MARK);
export const lookBase = (name: string) => (isLook(name) ? name.slice(0, -LOOK_MARK.length) : name);
/** A check's label, a second look's too (“业务（复看）”), and a session's of several checks (`a+b`, sessions.ts sessionName). */
export function checkLabel(infos: Map<string, CheckInfo>, name: string): string {
  if (name.includes("+")) return name.split("+").map((n) => checkLabel(infos, n)).join("、");
  const base = infos.get(lookBase(name))?.label ?? lookBase(name);
  return isLook(name) ? `${base}（复看）` : base;
}

export async function reviewPickAllowed(app: App, pick: { profile: string; model?: string }) {
  const profile = allProfiles(app.config).find(p => p.id === pick.profile);
  // A backend the owner turned off (or out of quota) is not picked for a rotation or a second look:
  // one picked before it went off failed every second look with “model not found” (2026-12-03).
  if (!profile || await excluded(app, { ...profile, model: pick.model || profile.model })) return false;
  if (!app.config.review.excludedModels?.length) return true;
  return reviewProfileAllowed({ ...profile, model: pick.model || profile.model }, app.config.review.excludedModels);
}

/**
 * The AI a check uses in a round when review rounds rotate models (unless the owner turned it off, `roundReview.rotate`):
 * round 1 keeps the check's own; from round 2 the checks walk `review.rotation`, each offset by its
 * place so the checks of one round also differ. Null keeps the check's own AI.
 */
export async function rotatedExecution(app: App, round: number, checkIndex: number, rotate: boolean | undefined) {
  const list = await seqFilter(app.config.review.rotation ?? [], p => reviewPickAllowed(app, p));
  if (!rotate || round < 2 || !list.length) return null;
  const pick = list[(round - 2 + checkIndex) % list.length];
  return { ...pick, source: "auto" as const, reason: `多轮评审换模型：第 ${round} 轮` };
}
/**
 * A plan of fixed checks, where review-lead does not choose: its fallback when it did not decide (the
 * functional check and the checks the owner named), the exact checks the owner picked for the rounds
 * on, an earlier round's checks kept, an outside Agent's review. A check that is missing (no profile,
 * or a draft) is left out and said so; with none left the functional check runs.
 */
export function fixedReviewPlan(app: App, metrics: ReviewMetrics, checks: string[], opts: { maxRounds: number; reasons: string[] }): ReviewPlan {
  const usable = new Map(reviewChecks(app).map((c) => [c.name, c]));
  const wanted = [...new Set(checks)];
  const runnable = wanted.filter((n) => usable.has(n) && !usable.get(n)!.missing);
  const dropped = wanted.filter((n) => !runnable.includes(n));
  const reasons = [...opts.reasons, ...(dropped.length ? [`缺少评审项：${dropped.join("、")}（档案不存在或是草稿），已跳过`] : [])];
  if (!runnable.length) runnable.push("reviewer");
  return { checks: runnable, maxRounds: opts.maxRounds, reasons, metrics };
}

/**
 * How a finding is written, for every check (here and an outside Agent's, review-chain.ts) and for
 * re-describing one (revise_finding): the owner decides from this alone, without hunting through
 * the evidence, so the claims carry their references inline.
 */
export const FINDING_FORMAT = `## 每条问题怎么写

本人只看这一条就要能判断要不要改，不用再去“依据”里找是哪段代码。

- title：一句话说清在什么情况下、哪里、出了什么错，用页面、按钮、状态这些看得见的说法，不写只有你懂的缩写。比如不写“重新审核后取消挂载入口消失”，写“工具重新提交审核后，已关联作品列表里的『取消挂载』按钮不再显示”。
- detail：Markdown，按下面的小节写。小节标题（如 \`**触发条件**\`）单独一行，前面空一行（紧跟在列表下面会被并进上一条列表项）。每一点后面直接带引用：代码写 \`[说明](路径:起-止)\`（几个仓库时路径写成 仓库空间id/路径），材料写 \`[说明](src:<材料id>#L起-L止)\`，记忆写 \`mem:<id>\`。
  - **现在的实现**：按执行顺序列出相关的实现点（哪个组件或函数、在什么条件下做什么），一点一行；
  - **源实现**（迁移、或对照另一套实现时才写）：源仓库里对应的实现点，同样逐点带引用，写清和现在的差别；
  - **触发条件**：什么数据、身份、操作顺序下出现，能复现就写步骤；
  - **问题**：结果是什么、应该是什么、影响谁。
- suggestion：具体改法，多处就分点，同样带引用。
- evidence：只放正文里没引用到的补充依据，可以不填。`;

/** Written into each check's task: how to report, what blocks. */
export function checkBrief(check: CheckInfo, plan: ReviewPlan) {
  const others = plan.checks.filter((c) => c !== check.name);
  return [
    `## 你负责的评审项：${check.label}`,
    others.length ? `这次另有 ${others.length} 个评审项各自独立评审，你只看自己负责的角度，不必重复别的角度。` : "",
    `${SEVERITY_LABEL[check.blocks]}及以上的问题会要求编码 Agent 再改一轮；低于这一级的只列出来。`,
    "评审完先调用一次 `submit_review` 提交结论和问题清单，再用文字写结论：第一行 `结论：通过` 或 `结论：需要修改`。没有问题时 findings 传空数组，并在 summary 里说明你查了什么。",
    FINDING_FORMAT,
  ].filter(Boolean).join("\n\n");
}

// ---- results -----------------------------------------------------------------------------------

export const findingSchema = z.object({
  severity: z.enum(SEVERITIES),
  file: z.string().max(500).optional(),
  line: z.number().int().min(1).optional(),
  startLine: z.number().int().positive().optional(),
  side: z.enum(["LEFT","RIGHT"]).optional(),
  title: z.string().min(1).max(200),
  detail: z.string().max(4000).default(""),
  suggestion: z.string().max(4000).default(""),
  evidence: z.array(z.string().max(300)).max(20).default([]),
  confidence: z.enum(["high", "medium", "low"]).default("medium"),
  /** The design's decision it is about (designs/), when the work goes by one; none: outside the design. */
  decision: z.string().max(12).optional(),
}).refine(f => !f.startLine || !!f.line && f.startLine <= f.line, "起始行应小于等于结束行");
export type Finding = z.infer<typeof findingSchema>;
/**
 * A requirement's change point and where the change implements it (docs/v2/loops/coding/review.md §6, “变更”):
 * what the requirement says, what the code does, and the line ranges, so the run page can go from
 * a change point to its code and back. `parent` nests points into a tree (a page or module and the
 * points under it), which a large requirement reads better as; a flat list leaves it out.
 */
export const changePointSchema = z.object({
  id: z.string().min(1).max(12),
  parent: z.string().max(12).optional(),
  title: z.string().min(1).max(200),
  status: z.enum(["done", "partial", "missing", "extra"]),
  requirement: z.string().max(2000).default(""),
  implementation: z.string().max(2000).default(""),
  refs: z.array(z.string().max(300)).max(20).default([]),
  locations: z.array(z.object({ file: z.string().min(1).max(500), start: z.number().int().min(1).optional(), end: z.number().int().min(1).optional() })).max(30).default([]),
  /** The requirement node it stands for (items/requirements.ts), when the item has a tree. */
  req: z.string().max(40).optional(),
});
export type ChangePoint = z.infer<typeof changePointSchema>;

/** Why a submitted tree of change points does not hold (ids repeat, a parent missing, a loop, too deep), or null. */
export function pointTreeProblem(points: ChangePoint[]): string | null {
  const ids = new Map(points.map((p) => [p.id, p]));
  if (ids.size !== points.length) return "变更点编号有重复";
  for (const p of points) {
    if (p.parent === undefined) continue;
    if (!ids.has(p.parent)) return `${p.id} 的 parent ${p.parent} 不在这次提交的变更点里`;
    let depth = 1;
    for (let at = ids.get(p.parent); at; at = at.parent === undefined ? undefined : ids.get(at.parent)) {
      if (at.id === p.id || ++depth > 4) return depth > 4 ? `${p.id} 嵌套超过 4 层` : `${p.id} 的 parent 绕成了环`;
    }
  }
  return null;
}

/**
 * References in a review that point at nothing: a source or memory id the model got wrong (one
 * character off is common). The check is told to look them up again rather than store a dead link.
 */
export async function deadRefs(app: App, refs: string[]) {
  return seqFilter([...new Set(refs)], async (ref) => {
    const m = /^(src|mem):([A-Za-z0-9_-]+)/.exec(ref.trim());
    if (!m) return false;
    return m[1] === "src"
      ? !await one(app.db, "select 1 from sources where id = ? and deleted_at is null", m[2])
      : !await one(app.db, "select 1 from memories where id = ?", m[2]);
  });
}

/** The `src:` and `mem:` references written inside Markdown (`[说明](src:<id>#L1-L2)`, a bare `mem:<id>`). */
export const inlineRefs = (...texts: (string | null | undefined)[]) =>
  texts.flatMap((t) => [...(t ?? "").matchAll(/(?<![\w/])(src|mem):([A-Za-z0-9_-]+)/g)].map((m) => `${m[1]}:${m[2]}`));

export type ReviewRow = { id: string; code_run_id: string; round: number; check_name: string; profile_id: string | null; model: string | null; effort: string | null; independence: Independence | null; verdict: string; summary: string; status: string; created_at: string; change_points: string | null };
export type FindingRow = { id: number; review_id: string; reviewed_head?: string | null; start_line?: number | null; diff_side?: "LEFT" | "RIGHT" | null; severity: Severity; file_path: string | null; line: number | null; title: string; detail: string; suggestion: string; evidence: string; confidence: string; state: string; merged_into: number | null; triage_note: string; decision?: "fix" | "later" | "wontfix" | null; design_decision?: string | null; decision_note?: string; owner_suggestion?: string | null; fixed_by?: string | null; revised?: string | null; resolution?: "fixed" | "still" | "moot" | "unchecked" | null; resolution_note?: string | null; checked_run?: string | null; resolved_run?: string | null; external?: string | null };
/** The suggestion to act on: the owner's rewrite when there is one (review-fix.ts setFindingSuggestion). */
export const suggestionOf = (f: Pick<FindingRow, "suggestion" | "owner_suggestion">) => f.owner_suggestion?.trim() || f.suggestion;

const RANK: Record<Severity, number> = { blocker: 0, major: 1, minor: 2, nit: 3 };
export const blocksAt = (severity: Severity, level: CheckSetting["blocks"]) => RANK[severity] <= RANK[level];

/** Prefer the AI actually recorded for this round, then the work's requested execution. */
export async function coderAI(app: App, codeRunId: string): Promise<AI | null> {
  const row = await one<{ ai: string | null; input: string }>(app.db, "select ai, input from runs where id = ?", codeRunId);
  if (!row) return null;
  if (row.ai) return JSON.parse(row.ai) as AI;
  const input = JSON.parse(row.input) as { execution?: AI; continueFrom?: string };
  if (input.execution) return input.execution;
  if (input.continueFrom && input.continueFrom !== codeRunId) {
    const root = await one<{ input: string }>(app.db, "select input from runs where id = ?", input.continueFrom);
    return root ? (JSON.parse(root.input) as { execution?: AI }).execution ?? null : null;
  }
  return null;
}

/** A warning is informational: even require never blocks a round. */
export async function independenceWarnings(app: App, codeRunId: string, round: number): Promise<string> {
  if ((app.config.review.crossFamily ?? "prefer") !== "require") return "";
  const infos = new Map(reviewChecks(app).map((c) => [c.name, c]));
  return (await all<{ check_name: string }>(app.db, "select check_name from reviews where code_run_id = ? and round = ? and independence = 'same'", codeRunId, round))
    .map((r) => `${checkLabel(infos, r.check_name)} 和编码是同一家模型，没有别家的可换：这一项不算独立评审`).join("\n");
}

/** Replacing a review also deletes its findings. Preserve decisions, edits and links made after submission. */
export async function requireReplaceableReviews(app: App, codeRunId: string, round: number, checks: string[], hint = "请只重试失败项，或另开一轮评审。") {
  if (!checks.length) return;
  const kept = await all<{ id: number; check_name: string }>(app.db, `select f.id, r.check_name from reviews r join review_findings f on f.review_id = r.id
    where r.code_run_id = ? and r.round = ? and (f.decision is not null or f.owner_suggestion is not null or f.revised is not null
      or f.external is not null or f.fixed_by is not null or f.checked_run is not null or f.task_id is not null)`, codeRunId, round);
  const conflict = kept.find(f => checks.includes(f.check_name));
  if (conflict) throw new HttpError(409, `重新评审会覆盖问题 #${conflict.id} 上的决定、改写或关联记录。${hint}`);
}

/** One check's result for one round; a resubmission in the same round replaces the earlier one. */
export async function recordReview(app: App, r: { codeRunId: string; round: number; check: string; verdict: "approved" | "changes_requested" | "failed"; summary: string; findings: Finding[]; changePoints?: ChangePoint[]; ai?: { profile?: string; model?: string; effort?: string } }) {
  const id = newId("rv");
  await tx(app.db, async () => {
    await requireReplaceableReviews(app, r.codeRunId, r.round, [r.check]);
    await dropReviewAnchors(app, r.codeRunId, r.round, r.check);
    await run(app.db, "delete from reviews where code_run_id = ? and round = ? and check_name = ?", r.codeRunId, r.round, r.check);
    const relation = r.ai && !r.ai.profile?.startsWith("peer:") ? independence(await coderAI(app, r.codeRunId), r.ai) : null;
    await run(app.db, "insert into reviews(id, code_run_id, round, check_name, profile_id, model, effort, verdict, summary, change_points, created_at, independence) values(?,?,?,?,?,?,?,?,?,?,?,?)",
      id, r.codeRunId, r.round, r.check, r.ai?.profile ?? null, r.ai?.model ?? null, r.ai?.effort ?? null, r.verdict, r.summary, r.changePoints?.length ? JSON.stringify(r.changePoints) : null, now(), relation);
    const sourceRun = (await one<{ input: string; space_id: string }>(app.db, "select input, space_id from runs where id=?", r.codeRunId))!;
    const repoSpaces = (JSON.parse(sourceRun.input).repos ?? [sourceRun.space_id]) as string[];
    const headsColumn = r.check.endsWith(LOOK_MARK) ? "$.lookReviewHeads" : "$.reviewHeads";
    const heads = JSON.parse((await one<{ heads: string | null }>(app.db, "select json_extract(output,?) heads from runs where id=?", headsColumn, r.codeRunId))?.heads ?? "{}") as Record<string, string>;
    for (const f of r.findings) {
      const namedRepo = repoSpaces.find(space => f.file?.startsWith(space + "/"));
      await bumpLessonRefs(app, namedRepo ? [namedRepo] : repoSpaces, [f.detail, ...f.evidence].join("\n"));
      const added = await run(app.db, "insert into review_findings(review_id, severity, file_path, line, title, detail, suggestion, evidence, confidence, design_decision, reviewed_head, start_line, diff_side) values(?,?,?,?,?,?,?,?,?,?,?,?,?)",
        id, f.severity, f.file ?? null, f.line ?? null, f.title, f.detail, f.suggestion, JSON.stringify(f.evidence), f.confidence, f.decision ?? null, heads[namedRepo ?? (repoSpaces.length === 1 ? repoSpaces[0] : "")] ?? null, f.startLine ?? null, f.side ?? null);
      await anchorHolder(app, await findingHolder(app, Number(added.lastInsertRowid)));
    }
  });
  return id;
}

export async function reviewFor(app: App, codeRunId: string, round: number, check: string) {
  return one<ReviewRow>(app.db, "select * from reviews where code_run_id = ? and round = ? and check_name = ?", codeRunId, round, check);
}

/** Every round of a delegation (its runs share the first round's id as continueFrom). */
export async function reviewsOf(app: App, codeRunIds: string[]) {
  if (!codeRunIds.length) return [];
  const marks = codeRunIds.map(() => "?").join(",");
  const reviews = await all<ReviewRow>(app.db, `select * from reviews where code_run_id in (${marks}) order by round, created_at`, ...codeRunIds);
  // task_seq: the task a finding is on (T5) in a task-driven delegation.
  const findings = reviews.length ? await all<FindingRow & { task_seq: number | null }>(app.db, `select f.*, t.seq as task_seq from review_findings f left join code_tasks t on t.id = f.task_id where f.review_id in (${reviews.map(() => "?").join(",")}) order by f.id`, ...reviews.map((r) => r.id)) : [];
  // The model and backend each review ran on, by name (kernel/agent/ai/model-names.ts).
  return seqMap(reviews, async (r) => ({ ...r, ...(r.model ? { modelLabel: await modelLabel(r.model, r.profile_id) } : {}), ...(r.profile_id ? { backendLabel: backendLabel(r.profile_id) } : {}), change_points: r.change_points ? (JSON.parse(r.change_points) as ChangePoint[]) : [], findings: findings.filter((f) => f.review_id === r.id).map((f) => ({ ...f, evidence: JSON.parse(f.evidence) as string[] })) }));
}

// ---- review-lead: rulings and when to stop -------------------------------------------------------

/** `task`: merged into a task the work already has (its seq; code-tasks.ts joinTask), not into a finding of this round. */
export type Ruling = { id: number; decision: "accept" | "reject" | "merge" | "defer"; into?: number; task?: number; note?: string };
export type LeadResult = {
  round: number;
  verdict: "approve" | "revise" | "escalate";
  summary: string;
  changeRequest: string;
  rerun: string[];
  escalation?: { summary: string; options: string[] };
  /** Accepted findings the owner has to decide (business or product choices), by finding id. */
  owner?: Record<string, { question: string; options: string[] }>;
  /** Accepted findings that are follow-up fixes of a task (it did not come out right, or broke something), by finding id: the task's number. */
  goals?: Record<string, string>;
  follows?: Record<string, number>;
  stop?: StopReason;
  by: "lead" | "host";
};
export type StopReason = "auto-limit" | "not-converging" | "stalemate" | "escalated";
export const STOP_LABEL: Record<StopReason, string> = {
  "auto-limit": "到了这一档的自动修改轮数上限",
  "not-converging": "这一轮要改的问题不比上一轮少，修改没有收敛",
  stalemate: "同一个问题连续两轮修改后仍被报出，编码和评审僵持",
  escalated: "评审负责人判断是需求或方案上的分歧，需要你决定",
};

/** Findings of one round of a delegation, with the check that reported them. */
export async function roundFindings(app: App, codeRunId: string, round: number) {
  return all<FindingRow & { check_name: string }>(app.db, "select f.*, r.check_name from review_findings f join reviews r on r.id = f.review_id where r.code_run_id = ? and r.round = ? order by f.id", codeRunId, round);
}

/** review-lead's decisions, checked against this round's findings; unknown ids are refused. */
export async function applyRulings(app: App, codeRunId: string, round: number, rulings: Ruling[]) {
  const findings = await roundFindings(app, codeRunId, round);
  const targets = new Map(findings.map(f => [f.id, f.merged_into]));
  for (const r of rulings) {
    if (!targets.has(r.id)) throw new HttpError(400, `问题 ${r.id} 不是这一轮的`);
    if (r.decision === "merge" && !r.task) {
      if (!r.into || !targets.has(r.into) || r.into === r.id) throw new HttpError(400, `问题 ${r.id} 合并到的 ${r.into ?? "（空）"} 不是这一轮的另一条问题`);
      targets.set(r.id, r.into);
    } else targets.set(r.id, null);
  }
  // A later submission can complete a cycle via an earlier merge, or replace its target in this batch.
  // Check the resulting chains before hiding any finding as a duplicate.
  const checked = new Set<number>();
  for (const r of rulings) {
    const path = new Set<number>();
    for (let id: number | null | undefined = r.id; id != null && !checked.has(id); id = targets.get(id)) {
      if (path.has(id)) throw new HttpError(400, `问题 #${id} 出现循环合并，请保留一条问题，把重复的合到它。`);
      path.add(id);
    }
    for (const id of path) checked.add(id);
  }
  // Only a task-driven review can defer an issue itself. On a partial retry of an ordinary review,
  // “later” on a retained finding is the user's decision, even if the lead rules on it again.
  const userLater = new Set(findings.filter(f => f.decision === "later").map(f => f.id));
  if (userLater.size && await (await import("../tasks/code-tasks.ts")).isTaskWork(app, codeRunId)) userLater.clear();
  await tx(app.db, async () => {
    for (const r of rulings) {
      // Deferred: the problem stands, but is not worth doing in this change (a task set aside for later).
      // The lead may rule again in the same turn: a deferral it takes back does not stay.
      const state = r.decision === "accept" || r.decision === "defer" ? "accepted" : r.decision === "reject" ? "rejected" : "merged";
      await run(app.db, "update review_findings set state = ?, merged_into = ?, triage_note = ?, decision = case when ? then 'later' when decision = 'later' then null else decision end where id = ?", state, r.decision === "merge" && !r.task ? r.into! : null, (r.note ?? "").slice(0, 1000), r.decision === "defer" || userLater.has(r.id) ? 1 : 0, r.id);
    }
  });
}

/** The same problem across rounds: same check, same file, same words once punctuation and case are gone. */
export const findingKey = (f: { check_name: string; file_path: string | null; title: string }) =>
  `${f.check_name}|${(f.file_path ?? "").replace(/:\d+$/, "")}|${f.title.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "")}`;

/**
 * Accepted findings at or above the check's blocking level. Without a lead every blocking
 * finding counts as accepted (open).
 */
export async function blockingAccepted(app: App, codeRunId: string, round: number) {
  const level = new Map(reviewChecks(app).map((c) => [c.name, c.blocks]));
  return (await roundFindings(app, codeRunId, round)).filter((f) => ["accepted", "open"].includes(f.state) && blocksAt(f.severity, level.get(f.check_name) ?? "major"));
}

/**
 * Whether automatic rounds must stop here even though changes are asked for. `rounds` is the code
 * run of every round so far, in order, the current one last.
 */
export async function stopReason(app: App, rounds: { runId: string; round: number }[], maxRounds: number, leadVerdict: LeadResult["verdict"]): Promise<StopReason | null> {
  if (leadVerdict === "escalate") return "escalated";
  const cur = rounds.at(-1)!;
  if (cur.round >= maxRounds) return "auto-limit";
  const now = await blockingAccepted(app, cur.runId, cur.round);
  const prev = rounds.at(-2);
  if (prev) {
    const before = await blockingAccepted(app, prev.runId, prev.round);
    // The more specific reason first: one problem that two fixes did not remove.
    const older = rounds.at(-3);
    if (older) {
      const keys = (list: { check_name: string; file_path: string | null; title: string }[]) => new Set(list.map(findingKey));
      const a = keys(await blockingAccepted(app, older.runId, older.round));
      const b = keys(before);
      if (now.some((f) => a.has(findingKey(f)) && b.has(findingKey(f)))) return "stalemate";
    }
    if (before.length && now.length >= before.length) return "not-converging";
  }
  return null;
}
