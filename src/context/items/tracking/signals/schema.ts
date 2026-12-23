import { z } from "zod";
import { leafMatches } from "../../../../kernel/base/conditions.ts";

// 团队标准的形状（docs/v2/loops/team-tracking.md 2.3、第 7 节“标准”）；跟踪设置（../schema.ts）只引入这一份。
export const TONES = ["info", "warn", "danger"] as const;
export type Tone = (typeof TONES)[number];

/** 固定条件能写哪些：`stage` 开头那几样看现在的某一个阶段，一件需求同时在几个阶段时逐个对。天数除了离日期还有几天，都按工作日。 */
export const FIELDS = {
  stage: "choice", column: "choice", stayedDays: "number", stageDueIn: "number",
  dueIn: "number", quietDays: "number", linked: "choice", linkedStatus: "choice", blocked: "flag", waiting: "flag", coding: "choice",
} as const satisfies Record<string, "choice" | "number" | "flag">;
export type Field = keyof typeof FIELDS;

const fieldsOf = <K extends "choice" | "number" | "flag">(kind: K) => Object.keys(FIELDS).filter(f => FIELDS[f as Field] === kind) as [Field, ...Field[]];
const choice = z.object({ field: z.enum(fieldsOf("choice")), op: z.literal("in"), value: z.array(z.string().min(1).max(200)).min(1).max(100) }).strict();
const leaf = z.union([
  choice,
  z.object({ field: z.enum(fieldsOf("number")), op: z.enum(["gte", "lte"]), value: z.string().regex(/^-?\d{1,4}$/) }).strict(),
  z.object({ field: z.enum(fieldsOf("flag")), op: z.literal("is"), value: z.boolean() }).strict(),
]);
const part = z.union([leaf, z.object({ not: choice }).strict()]);
const parts = z.array(part).min(1).max(8);
const condition = z.union([z.object({ all: parts }).strict(), z.object({ any: parts }).strict()]);
export type Part = z.infer<typeof part>;
export type Condition = z.infer<typeof condition>;
/** 读不到的字段算不上，写“不是”也一样。 */
export type Values = Partial<Record<Field, string[] | number | boolean>>;
export const partsOf = (c: Condition) => ("all" in c ? c.all : c.any);
export const partHolds = (p: Part, v: Values) => ("not" in p ? v[p.not.field] !== undefined && !leafMatches(p.not, v[p.not.field]) : leafMatches(p, v[p.field]));

export const MAX_ASKS = 8;
const standard = z.object({
  id: z.string().regex(/^[a-z0-9]{1,40}$/), name: z.string().trim().min(1).max(20), tone: z.enum(TONES),
  /** 找谁：当前阶段的负责人、事项的负责人、线的主人，或者外部单子上的这个角色。 */
  who: z.enum(["stage", "owner", "line", "role"]), role: z.string().trim().min(1).max(100).optional(),
  /** 二选一：固定条件直接算；一句话交给决策模型答是不是（judge.ts）。 */
  when: condition.nullable(), ask: z.string().trim().min(1).max(600).nullable(),
}).strict().refine(s => !s.when !== !s.ask, "固定条件和一句话选一样写").refine(s => (s.who === "role") === !!s.role, "找指定角色时要写是哪个角色");
export type Standard = z.infer<typeof standard>;
export const standardInput = standard;

/** `own` 是团队自己的，按先后显示；`off` 是关掉的插件提醒，写 `<插件>:<提醒的 id>`。 */
export const standardsSchema = z.object({
  own: z.array(standard).max(20)
    .refine(list => new Set(list.map(s => s.id)).size === list.length, "有两条标准的编号一样")
    .refine(list => list.filter(s => s.ask).length <= MAX_ASKS, `一句话的标准最多 ${MAX_ASKS} 条，一次一起问`),
  off: z.array(z.string().min(1).max(200)).max(200),
}).strict();
export type Standards = z.infer<typeof standardsSchema>;
