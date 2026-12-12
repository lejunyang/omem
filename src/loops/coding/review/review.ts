import { bumpLessonRefs } from "../code-lessons.ts";
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { reviewProfileAllowed } from "../../../kernel/agent/backends/models.ts";
import { excluded } from "../../../kernel/agent/backends/capacity.ts";
import { allProfiles, defaultReviewTiers, excludedReviewModelsSchema } from "../../../core/config.ts";
import { all, one, run, tx } from "../../../core/db.ts";
import { HttpError, newId, now } from "../../../core/util.ts";
import { anchorHolder, dropReviewAnchors, findingHolder } from "../../../context/sources/links/cite-anchors.ts";
import { leafMatches } from "../../rules/conditions.ts";
import { isBuiltinRole } from "../../../kernel/agent/prompt/builtin-roles.ts";
import { findAgentSpec, listAgentSpecs } from "../../../kernel/agent/prompt/specs.ts";
import { independence, type AI, type Independence } from "../../../kernel/agent/backends/families.ts";
import { modules, onModuleSync } from "../../../kernel/modules/sync.ts";

/**
 * Code review after a delegation (docs/v2/loops/coding/review.md, phase 1): ordered tiers pick which review
 * checks run for a change; each check is a built-in review role or an agent spec, runs in its own
 * session with read-only tools, and reports structured findings with submit_review.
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

export type Tier = { id: string; name: string; when: ReviewCondition | null; guide?: string; checks: string[]; maxRounds: number; lead?: boolean; confirmPlan?: boolean; rotateModels?: boolean };
export type CheckSetting = { label: string; blocks: "blocker" | "major" | "minor"; when: ReviewCondition | null; guide?: string };
export type CheckInfo = CheckSetting & { name: string; builtin: boolean; about: string; missing: boolean };

export function reviewTiers(app: App): Tier[] {
  return app.config.review.tiers as Tier[];
}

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

export const tierSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]{1,32}$/, "档位 id 只能用小写字母、数字和连字符"),
  name: z.string().trim().min(1).max(20),
  when: reviewCondition.nullable(),
  guide: z.string().trim().max(2000).default(""),
  checks: z.array(z.string()).min(1, "每个档位至少要有一项评审").max(12),
  maxRounds: z.number().int().min(1).max(10),
  lead: z.boolean().default(false),
  confirmPlan: z.boolean().default(false),
  /** From the second round each check runs on the next model of `rotation`, for a different take. */
  rotateModels: z.boolean().default(false),
});
/**
 * The AI the owner (or the assistant on their word) named for one part of a review: a check by its
 * name, `review-lead`, or `split` (the requirement split). The functional check also takes the older
 * single `reviewExecution`. Named choices win over rotation and the cross-family pick.
 */
export const REVIEW_AI_PARTS = ["review-lead", "split"] as const;
export function namedReviewAI(input: { studyFindingId?: string; reviewExecutions?: Record<string, import("../../../kernel/agent/execution.ts").Execution>; reviewExecution?: import("../../../kernel/agent/execution.ts").Execution; roundReview?: { ais?: Record<string, import("../../../kernel/agent/execution.ts").Execution> } }, part: string) {
  return input.roundReview?.ais?.[part] ?? input.reviewExecutions?.[part] ?? (input.studyFindingId || part === "reviewer" || part === "split" ? input.reviewExecution : undefined);
}

/** The models review rounds rotate through (tiers with `rotateModels`). */
export const rotationSchema = z.array(z.object({ profile: z.string().min(1), model: z.string().optional(), effort: z.string().optional() })).max(12).default([]);
export const checkSettingSchema = z.object({ label: z.string().trim().min(1).max(12), blocks: z.enum(["blocker", "major", "minor"]), when: reviewCondition.nullable(), guide: z.string().trim().max(2000).default("") });
export const reviewSettingsSchema = z.object({ tiers: z.array(tierSchema).min(1).max(12), checks: z.record(z.string(), checkSettingSchema), rereviewAllEvery: z.number().int().min(1).max(10).default(2), rotation: rotationSchema, excludedModels: excludedReviewModelsSchema, crossFamily: z.enum(["off", "prefer", "require"]).default("prefer") });

/** Check names must exist; the last tier is the catch-all (no condition), so every change has one. */
export function validateReviewSettings(app: App, input: unknown) {
  const s = reviewSettingsSchema.parse(input);
  for (const name of Object.keys(s.checks)) {
    if (BUILTIN_CHECKS[name]) continue;
    if (isBuiltinRole(name)) throw new HttpError(400, `${name} 是内置角色，不能用作评审项`);
    if (!findAgentSpec(app, name)) throw new HttpError(400, `没有 Agent 档案 ${name}`);
  }
  const known = new Set([...Object.keys(BUILTIN_CHECKS), ...Object.keys(s.checks), ...offeredChecks(app, s.checks as Record<string, CheckSetting>).map((c) => c.name)]);
  const ids = new Set<string>();
  for (const t of s.tiers) {
    if (ids.has(t.id)) throw new HttpError(400, `档位 id 重复：${t.id}`);
    ids.add(t.id);
    const unknown = t.checks.filter((c) => !known.has(c));
    if (unknown.length) throw new HttpError(400, `档位「${t.name}」引用了不存在的评审项：${unknown.join("、")}`);
  }
  if (s.tiers.at(-1)!.when || s.tiers.at(-1)!.guide) throw new HttpError(400, "最后一个档位是兜底档，不能设条件或说明");
  return s;
}

export function defaultReviewSettings() {
  return { tiers: defaultReviewTiers(), checks: {}, rereviewAllEvery: 2, rotation: [], crossFamily: "prefer" as const };
}

// ---- planning ----------------------------------------------------------------------------------

/** `focus`: what review-lead asked each check to look at this time (a delegation driven by tasks, code-loop.ts). */
export type ReviewPlan = {
  tier: string; tierName: string; checks: string[]; maxRounds: number; reasons: string[]; metrics: ReviewMetrics; lead?: boolean; confirmPlan?: boolean; rotateModels?: boolean; focus?: Record<string, string>;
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
/** A check's label, a second look's too (“业务（复看）”). */
export function checkLabel(infos: Map<string, CheckInfo>, name: string) {
  const base = infos.get(lookBase(name))?.label ?? lookBase(name);
  return isLook(name) ? `${base}（复看）` : base;
}

export function reviewPickAllowed(app: App, pick: { profile: string; model?: string }) {
  const profile = allProfiles(app.config).find(p => p.id === pick.profile);
  // A backend the owner turned off (or out of quota) is not picked for a rotation or a second look:
  // one picked before it went off failed every second look with “model not found” (2026-12-03).
  if (!profile || excluded(app, { ...profile, model: pick.model || profile.model })) return false;
  if (!app.config.review.excludedModels?.length) return true;
  return reviewProfileAllowed({ ...profile, model: pick.model || profile.model }, app.config.review.excludedModels);
}

/**
 * The AI a check uses in a round when its tier (or the owner, `roundReview.rotate`) rotates models:
 * round 1 keeps the check's own; from round 2 the checks walk `review.rotation`, each offset by its
 * place so the checks of one round also differ. Null keeps the check's own AI.
 */
export function rotatedExecution(app: App, round: number, checkIndex: number, rotate: boolean | undefined) {
  const list = (app.config.review.rotation ?? []).filter(p => reviewPickAllowed(app, p));
  if (!rotate || round < 2 || !list.length) return null;
  const pick = list[(round - 2 + checkIndex) % list.length];
  return { ...pick, source: "auto" as const, reason: `多轮评审换模型：第 ${round} 轮` };
}
/** review-lead's guess before any code is written: which tier the task will likely need. */
export type ReviewEstimate = { tier: string; tierName: string; reason: string };

/**
 * First tier whose condition matches, unless the task named one; checks whose own condition
 * matches are added. A later round never goes to a lighter tier than an earlier one chose.
 */
/** `only`: the owner named the exact checks (a round “只做功能评审”); the tier then only sets rounds and the lead. */
export function planReview(app: App, metrics: ReviewMetrics, opts: { tier?: string; extraChecks?: string[]; previous?: ReviewPlan; only?: string[] } = {}): ReviewPlan {
  const tiers = reviewTiers(app);
  const reasons: string[] = [];
  // A tier with only words ("guide") and no condition is reached through refineReviewPlan, never by
  // the conditions; only a tier with neither is a catch-all here.
  let index = tiers.findIndex((t) => (t.when ? matchesReview(t.when, metrics) : !t.guide?.trim()));
  if (index < 0) index = tiers.length - 1;
  reasons.push(`按改动指标落在「${tiers[index].name}」档（${metrics["change.lines"]} 行（有效代码 ${metrics["change.codeLines"]} 行）、${metrics["change.files"]} 个文件、${metrics["change.repos"]} 个仓库）`);
  if (opts.tier) {
    const named = tiers.findIndex((t) => t.id === opts.tier || t.name === opts.tier);
    if (named < 0) throw new HttpError(400, `没有评审档位 ${opts.tier}`);
    reasons.push(named === index ? `任务指定用「${tiers[named].name}」档，改动指标也落在这一档` : `任务指定用「${tiers[named].name}」档`);
    index = named;
  }
  const before = opts.previous ? tiers.findIndex((t) => t.id === opts.previous!.tier) : -1;
  if (before >= 0 && before < index) {
    reasons.push(`上一轮已是「${tiers[before].name}」档，不降档`);
    index = before;
  }
  const tier = tiers[index];
  const usable = new Map(reviewChecks(app).map((c) => [c.name, c]));
  if (opts.only?.length) {
    const unknown = opts.only.filter((n) => !usable.has(n));
    if (unknown.length) throw new HttpError(400, `没有评审项 ${unknown.join("、")}`);
  }
  const checks = opts.only?.length ? [...opts.only] : [...tier.checks];
  for (const c of opts.only?.length ? [] : usable.values()) {
    if (c.when && !checks.includes(c.name) && matchesReview(c.when, metrics)) {
      checks.push(c.name);
      reasons.push(`改动满足「${c.label}」评审的加入条件`);
    }
  }
  for (const name of opts.extraChecks ?? []) {
    if (!usable.has(name)) throw new HttpError(400, `没有评审项 ${name}`);
    if (!checks.includes(name)) { checks.push(name); reasons.push(`任务要求加上「${usable.get(name)!.label}」评审`); }
  }
  for (const name of opts.previous?.checks ?? []) if (!checks.includes(name) && usable.has(name)) checks.push(name);
  const runnable = checks.filter((n) => usable.has(n) && !usable.get(n)!.missing);
  const dropped = checks.filter((n) => !runnable.includes(n));
  if (dropped.length) reasons.push(`缺少评审项：${dropped.join("、")}（档案不存在或是草稿），已跳过`);
  if (!runnable.length) runnable.push("reviewer");
  return { tier: tier.id, tierName: tier.name, checks: runnable, maxRounds: tier.maxRounds, reasons, metrics, lead: !!tier.lead, confirmPlan: !!tier.confirmPlan, rotateModels: !!tier.rotateModels };
}

/**
 * What conditions cannot say: tiers above the matched one and checks not yet in the plan whose
 * owner wrote "when to use" in words. One model call weighs them against the change; it may only
 * move to a heavier tier and add checks, never drop what the conditions chose. Without an answer
 * the plan stays as it is.
 */
export async function refineReviewPlan(app: App, plan: ReviewPlan, change: { task: string; diff: string; tierNamed?: boolean; estimate?: ReviewEstimate }, ask: (prompt: string) => Promise<string | null>): Promise<ReviewPlan> {
  const tiers = reviewTiers(app);
  const at = tiers.findIndex((t) => t.id === plan.tier);
  // Heavier: tiers with words that may fit, and what review-lead guessed before coding.
  const tierCandidates = change.tierNamed ? [] : tiers.slice(0, Math.max(0, at)).filter((t) => t.guide?.trim() || t.id === change.estimate?.tier);
  // A tier with a lead may also be judged one step too heavy for what was actually written.
  const lighter = !change.tierNamed && tiers[at]?.lead && at < tiers.length - 1 ? tiers[at + 1] : null;
  const checkCandidates = reviewChecks(app).filter((c) => c.guide?.trim() && !c.missing && !plan.checks.includes(c.name));
  if (!tierCandidates.length && !checkCandidates.length && !lighter) return plan;
  const m = plan.metrics;
  const prompt = [
    `你是评审负责人，给一次已经写好的代码改动定评审方式。按改动本身和本人写的说明判断，拿不准就维持现在的选择。只输出一个 JSON：{"tier": 档位 id 或 null（维持）, "checks": [额外加上的评审项名], "reason": "一句话理由"}`,
    `## 改动\n\n任务：${change.task.slice(0, 3000)}\n\n${m["change.lines"]} 行（有效代码 ${m["change.codeLines"]} 行）、${m["change.files"]} 个文件、${m["change.repos"]} 个仓库；检查${m["change.checksPassed"] ? "通过" : "没通过"}。\n文件：${m["change.paths"].slice(0, 80).join("、")}\n\n${change.diff.slice(0, 12000)}`,
    `## 现在的选择\n\n按条件落在「${plan.tierName}」档，评审项：${plan.checks.join("、")}。${change.estimate ? `编码前预估是「${change.estimate.tierName}」档：${change.estimate.reason}` : ""}`,
    tierCandidates.length ? `## 可以换成的更重档位（符合说明或预估确实成立才选）\n\n${tierCandidates.map((t) => `- ${t.id}（${t.name}）：${t.guide || "编码前预估的档位"}`).join("\n")}` : "",
    lighter ? `## 可以降一档\n\n- ${lighter.id}（${lighter.name}）：只有改动明显比条件估计的小而简单（例如大多是生成文件、重命名、测试数据）时才选，并写清理由。` : "",
    checkCandidates.length ? `## 可以额外加上的评审项（符合说明才加）\n\n${checkCandidates.map((c) => `- ${c.name}（${c.label}）：${c.guide}`).join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
  let answer: { tier?: string | null; checks?: string[]; reason?: string } | null = null;
  try {
    const { jsonIn } = await import("../../../kernel/agent/backends/oneshot.ts");
    answer = jsonIn(await ask(prompt));
  } catch {
    answer = null;
  }
  if (!answer) return { ...plan, reasons: [...plan.reasons, "没能请模型按说明判断，只按条件选择"] };
  const next = { ...plan, checks: [...plan.checks], reasons: [...plan.reasons] };
  const tier = tierCandidates.find((t) => t.id === answer!.tier);
  const usable = (c: string) => reviewChecks(app).some((x) => x.name === c && !x.missing);
  if (tier) {
    Object.assign(next, { tier: tier.id, tierName: tier.name, maxRounds: tier.maxRounds, lead: !!tier.lead, confirmPlan: !!tier.confirmPlan });
    for (const c of tier.checks) if (!next.checks.includes(c) && usable(c)) next.checks.push(c);
    next.reasons.push(`评审负责人改用「${tier.name}」档${answer.reason ? `：${answer.reason}` : ""}`);
  } else if (lighter && answer.tier === lighter.id) {
    // Keep what conditions or the owner added on top of the tier.
    const extra = next.checks.filter((c) => !tiers[at].checks.includes(c));
    Object.assign(next, { tier: lighter.id, tierName: lighter.name, maxRounds: lighter.maxRounds, lead: !!lighter.lead, confirmPlan: !!lighter.confirmPlan, checks: [...lighter.checks.filter(usable), ...extra.filter((c) => !lighter.checks.includes(c))] });
    next.reasons.push(`评审负责人降到「${lighter.name}」档${answer.reason ? `：${answer.reason}` : ""}`);
  }
  const added = checkCandidates.filter((c) => answer!.checks?.includes(c.name));
  for (const c of added) next.checks.push(c.name);
  if (added.length) next.reasons.push(`按说明加上${added.map((c) => `「${c.label}」`).join("")}评审${!tier && answer.reason ? `：${answer.reason}` : ""}`);
  return next;
}

/**
 * Before any code is written, review-lead guesses the tier from the task alone (shown with the
 * progress, and offered to the post-coding triage as a heavier option). Null without an answer.
 */
export async function estimateReview(app: App, task: string, ask: (prompt: string) => Promise<string | null>): Promise<ReviewEstimate | null> {
  const tiers = reviewTiers(app);
  if (tiers.length < 2) return null;
  const prompt = [
    `你是评审负责人。下面的编码任务还没开始写，先按任务本身估计它大概需要哪一档评审（改动会有多大、碰不碰关键逻辑）。只输出一个 JSON：{"tier": 档位 id, "reason": "一句话理由"}`,
    `## 任务\n\n${task.slice(0, 6000)}`,
    `## 档位（从重到轻）\n\n${tiers.map((t) => `- ${t.id}（${t.name}）：${t.checks.length} 项评审${t.guide ? `；本人说明：${t.guide}` : ""}${t.when ? "；有按改动大小的条件" : t.guide?.trim() ? "；只按说明判断" : "；兜底档"}`).join("\n")}`,
  ].join("\n\n");
  try {
    const { jsonIn } = await import("../../../kernel/agent/backends/oneshot.ts");
    const a = jsonIn<{ tier?: string; reason?: string }>(await ask(prompt));
    const t = tiers.find((x) => x.id === a?.tier);
    return t ? { tier: t.id, tierName: t.name, reason: (a?.reason ?? "").slice(0, 300) } : null;
  } catch {
    return null;
  }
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
    others.length ? `这次是「${plan.tierName}」档，另有 ${others.length} 个评审项各自独立评审，你只看自己负责的角度，不必重复别的角度。` : "",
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
export function deadRefs(app: App, refs: string[]) {
  return [...new Set(refs)].filter((ref) => {
    const m = /^(src|mem):([A-Za-z0-9_-]+)/.exec(ref.trim());
    if (!m) return false;
    return m[1] === "src"
      ? !one(app.db, "select 1 from sources where id = ? and deleted_at is null", m[2])
      : !one(app.db, "select 1 from memories where id = ?", m[2]);
  });
}

/** The `src:` and `mem:` references written inside Markdown (`[说明](src:<id>#L1-L2)`, a bare `mem:<id>`). */
export const inlineRefs = (...texts: (string | null | undefined)[]) =>
  texts.flatMap((t) => [...(t ?? "").matchAll(/(?<![\w/])(src|mem):([A-Za-z0-9_-]+)/g)].map((m) => `${m[1]}:${m[2]}`));

export type ReviewRow = { id: string; code_run_id: string; round: number; check_name: string; tier: string | null; profile_id: string | null; model: string | null; effort: string | null; independence: Independence | null; verdict: string; summary: string; status: string; created_at: string; change_points: string | null };
export type FindingRow = { id: number; review_id: string; reviewed_head?: string | null; start_line?: number | null; diff_side?: "LEFT" | "RIGHT" | null; severity: Severity; file_path: string | null; line: number | null; title: string; detail: string; suggestion: string; evidence: string; confidence: string; state: string; merged_into: number | null; triage_note: string; decision?: "fix" | "later" | "wontfix" | null; design_decision?: string | null; decision_note?: string; owner_suggestion?: string | null; fixed_by?: string | null; revised?: string | null; resolution?: "fixed" | "still" | "moot" | "unchecked" | null; resolution_note?: string | null; checked_run?: string | null; resolved_run?: string | null; external?: string | null };
/** The suggestion to act on: the owner's rewrite when there is one (review-fix.ts setFindingSuggestion). */
export const suggestionOf = (f: Pick<FindingRow, "suggestion" | "owner_suggestion">) => f.owner_suggestion?.trim() || f.suggestion;

const RANK: Record<Severity, number> = { blocker: 0, major: 1, minor: 2, nit: 3 };
export const blocksAt = (severity: Severity, level: CheckSetting["blocks"]) => RANK[severity] <= RANK[level];

/** Prefer the AI actually recorded for this round, then the work's requested execution. */
export function coderAI(app: App, codeRunId: string): AI | null {
  const row = one<{ ai: string | null; input: string }>(app.db, "select ai, input from runs where id = ?", codeRunId);
  if (!row) return null;
  if (row.ai) return JSON.parse(row.ai) as AI;
  const input = JSON.parse(row.input) as { execution?: AI; continueFrom?: string };
  if (input.execution) return input.execution;
  if (input.continueFrom && input.continueFrom !== codeRunId) {
    const root = one<{ input: string }>(app.db, "select input from runs where id = ?", input.continueFrom);
    return root ? (JSON.parse(root.input) as { execution?: AI }).execution ?? null : null;
  }
  return null;
}

/** A warning is informational: even require never blocks a round. */
export function independenceWarnings(app: App, codeRunId: string, round: number): string {
  if ((app.config.review.crossFamily ?? "prefer") !== "require") return "";
  const infos = new Map(reviewChecks(app).map((c) => [c.name, c]));
  return all<{ check_name: string }>(app.db, "select check_name from reviews where code_run_id = ? and round = ? and independence = 'same'", codeRunId, round)
    .map((r) => `${checkLabel(infos, r.check_name)} 和编码是同一家模型，没有别家的可换：这一项不算独立评审`).join("\n");
}

/** One check's result for one round; a resubmission in the same round replaces the earlier one. */
export function recordReview(app: App, r: { codeRunId: string; round: number; check: string; tier?: string; verdict: "approved" | "changes_requested" | "failed"; summary: string; findings: Finding[]; changePoints?: ChangePoint[]; ai?: { profile?: string; model?: string; effort?: string } }) {
  const id = newId("rv");
  tx(app.db, () => {
    dropReviewAnchors(app, r.codeRunId, r.round, r.check);
    run(app.db, "delete from reviews where code_run_id = ? and round = ? and check_name = ?", r.codeRunId, r.round, r.check);
    const relation = r.ai && !r.ai.profile?.startsWith("peer:") ? independence(coderAI(app, r.codeRunId), r.ai) : null;
    run(app.db, "insert into reviews(id, code_run_id, round, check_name, tier, profile_id, model, effort, verdict, summary, change_points, created_at, independence) values(?,?,?,?,?,?,?,?,?,?,?,?,?)",
      id, r.codeRunId, r.round, r.check, r.tier ?? null, r.ai?.profile ?? null, r.ai?.model ?? null, r.ai?.effort ?? null, r.verdict, r.summary, r.changePoints?.length ? JSON.stringify(r.changePoints) : null, now(), relation);
    const sourceRun = one<{ input: string; space_id: string }>(app.db, "select input, space_id from runs where id=?", r.codeRunId)!;
    const repoSpaces = (JSON.parse(sourceRun.input).repos ?? [sourceRun.space_id]) as string[];
    const headsColumn = r.check.endsWith(LOOK_MARK) ? "$.lookReviewHeads" : "$.reviewHeads";
    const heads = JSON.parse(one<{ heads: string | null }>(app.db, "select json_extract(output,?) heads from runs where id=?", headsColumn, r.codeRunId)?.heads ?? "{}") as Record<string, string>;
    for (const f of r.findings) {
      const namedRepo = repoSpaces.find(space => f.file?.startsWith(space + "/"));
      bumpLessonRefs(app, namedRepo ? [namedRepo] : repoSpaces, [f.detail, ...f.evidence].join("\n"));
      const added = run(app.db, "insert into review_findings(review_id, severity, file_path, line, title, detail, suggestion, evidence, confidence, design_decision, reviewed_head, start_line, diff_side) values(?,?,?,?,?,?,?,?,?,?,?,?,?)",
        id, f.severity, f.file ?? null, f.line ?? null, f.title, f.detail, f.suggestion, JSON.stringify(f.evidence), f.confidence, f.decision ?? null, heads[namedRepo ?? (repoSpaces.length === 1 ? repoSpaces[0] : "")] ?? null, f.startLine ?? null, f.side ?? null);
      anchorHolder(app, findingHolder(app, Number(added.lastInsertRowid)));
    }
  });
  return id;
}

export function reviewFor(app: App, codeRunId: string, round: number, check: string) {
  return one<ReviewRow>(app.db, "select * from reviews where code_run_id = ? and round = ? and check_name = ?", codeRunId, round, check);
}

/** Every round of a delegation (its runs share the first round's id as continueFrom). */
export function reviewsOf(app: App, codeRunIds: string[]) {
  if (!codeRunIds.length) return [];
  const marks = codeRunIds.map(() => "?").join(",");
  const reviews = all<ReviewRow>(app.db, `select * from reviews where code_run_id in (${marks}) order by round, created_at`, ...codeRunIds);
  // task_seq: the task a finding is on (T5) in a task-driven delegation.
  const findings = reviews.length ? all<FindingRow & { task_seq: number | null }>(app.db, `select f.*, t.seq as task_seq from review_findings f left join code_tasks t on t.id = f.task_id where f.review_id in (${reviews.map(() => "?").join(",")}) order by f.id`, ...reviews.map((r) => r.id)) : [];
  return reviews.map((r) => ({ ...r, change_points: r.change_points ? (JSON.parse(r.change_points) as ChangePoint[]) : [], findings: findings.filter((f) => f.review_id === r.id).map((f) => ({ ...f, evidence: JSON.parse(f.evidence) as string[] })) }));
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
export function roundFindings(app: App, codeRunId: string, round: number) {
  return all<FindingRow & { check_name: string }>(app.db, "select f.*, r.check_name from review_findings f join reviews r on r.id = f.review_id where r.code_run_id = ? and r.round = ? order by f.id", codeRunId, round);
}

/** review-lead's decisions, checked against this round's findings; unknown ids are refused. */
export function applyRulings(app: App, codeRunId: string, round: number, rulings: Ruling[]) {
  const mine = new Set(roundFindings(app, codeRunId, round).map((f) => f.id));
  for (const r of rulings) {
    if (!mine.has(r.id)) throw new HttpError(400, `问题 ${r.id} 不是这一轮的`);
    if (r.decision === "merge" && !r.task && (!r.into || !mine.has(r.into) || r.into === r.id)) throw new HttpError(400, `问题 ${r.id} 合并到的 ${r.into ?? "（空）"} 不是这一轮的另一条问题`);
  }
  tx(app.db, () => {
    for (const r of rulings) {
      // Deferred: the problem stands, but is not worth doing in this change (a task set aside for later).
      // The lead may rule again in the same turn: a deferral it takes back does not stay.
      const state = r.decision === "accept" || r.decision === "defer" ? "accepted" : r.decision === "reject" ? "rejected" : "merged";
      run(app.db, "update review_findings set state = ?, merged_into = ?, triage_note = ?, decision = case when ? then 'later' when decision = 'later' then null else decision end where id = ?", state, r.decision === "merge" && !r.task ? r.into! : null, (r.note ?? "").slice(0, 1000), r.decision === "defer" ? 1 : 0, r.id);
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
export function blockingAccepted(app: App, codeRunId: string, round: number) {
  const level = new Map(reviewChecks(app).map((c) => [c.name, c.blocks]));
  return roundFindings(app, codeRunId, round).filter((f) => ["accepted", "open"].includes(f.state) && blocksAt(f.severity, level.get(f.check_name) ?? "major"));
}

/**
 * Whether automatic rounds must stop here even though changes are asked for. `rounds` is the code
 * run of every round so far, in order, the current one last.
 */
export function stopReason(app: App, rounds: { runId: string; round: number }[], maxRounds: number, leadVerdict: LeadResult["verdict"]): StopReason | null {
  if (leadVerdict === "escalate") return "escalated";
  const cur = rounds.at(-1)!;
  if (cur.round >= maxRounds) return "auto-limit";
  const now = blockingAccepted(app, cur.runId, cur.round);
  const prev = rounds.at(-2);
  if (prev) {
    const before = blockingAccepted(app, prev.runId, prev.round);
    // The more specific reason first: one problem that two fixes did not remove.
    const older = rounds.at(-3);
    if (older) {
      const keys = (list: { check_name: string; file_path: string | null; title: string }[]) => new Set(list.map(findingKey));
      const a = keys(blockingAccepted(app, older.runId, older.round));
      const b = keys(before);
      if (now.some((f) => a.has(findingKey(f)) && b.has(findingKey(f)))) return "stalemate";
    }
    if (before.length && now.length >= before.length) return "not-converging";
  }
  return null;
}
