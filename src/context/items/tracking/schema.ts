import { z } from "zod";
import { HttpError } from "../../../core/util.ts";
import { OPS, type ConditionOf } from "../../../kernel/base/conditions.ts";
import { tierListOf, tierShape } from "../../../kernel/modules/plugins/catalog/tiers.ts";
import { fillPush, pushPatch, type Push } from "./push/schema.ts";
import { standardsSchema } from "./signals/schema.ts";

// 团队跟踪设置的形状；清单（module.ts）只引入这一份，读写在 settings.ts。
/** 没归到任何一列的阶段放在这里，名字用它原来的。 */
export const OTHER = "other";
const columnsSchema = z.array(z.object({
  name: z.string().trim().min(1).max(40).refine(n => n !== OTHER, `列名不能叫 ${OTHER}`),
  /** 阶段的 id，或插件给的分组名；同一个阶段两样都对得上时按 id。 */
  stages: z.array(z.string().trim().min(1).max(200)).max(200),
}).strict()).max(20);
/** 插件 → 外部账号 → 成员。 */
const peopleSchema = z.record(z.string().min(1).max(64), z.record(z.string().min(1).max(500), z.string().min(1).max(200)));
/** 固定条件能看的：事项的标题、说明、来源、仓库数，外部单子的状态和字段（`ticket.field.<字段名>`）。 */
export const TIER_FIELDS = ["title", "detail", "source", "repos", "ticket.status"] as const;
export type TierField = (typeof TIER_FIELDS)[number] | `ticket.field.${string}`;
export type TierCondition = ConditionOf<TierField>;
const tierField = z.union([z.enum(TIER_FIELDS), z.custom<`ticket.field.${string}`>((v) => typeof v === "string" && /^ticket\.field\..+/.test(v), "不认识的字段")]);
const conditionSchema: z.ZodType<TierCondition> = z.lazy(() => z.union([
  z.strictObject({ field: tierField, op: z.enum(OPS), value: z.union([z.string(), z.boolean(), z.array(z.string())]) }),
  z.strictObject({ all: z.array(conditionSchema).min(1) }), z.strictObject({ any: z.array(conditionSchema).min(1) }), z.strictObject({ not: conditionSchema }),
]));
const tierSchema = z.strictObject({ ...tierShape, when: conditionSchema.optional() });
export type Tier = z.infer<typeof tierSchema>;
/** 推送到哪个群；能选哪些、谁能选在 report-chats.ts。 */
const reportSchema = z.object({ chatId: z.string().min(1).max(200).nullable() }).strict();
/** 自动进需求群（./groups/）：开不开，每天最多进几个，能不能用实例主人的身份拉（只有他自己能改，settings.ts）。 */
const joinSchema = z.object({ enabled: z.boolean(), perDay: z.number().int().min(1).max(50), asOwner: z.boolean() }).partial().strict();
/** 流程里写的角色现在是谁：一个人，或按星期轮（那天没写的算没排人）。没设的角色落回事项主人。 */
const roleSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, "角色编号只能用小写字母、数字和连字符，以字母开头"),
  label: z.string().trim().min(1).max(40),
  who: z.union([z.string().min(1).max(200), z.partialRecord(z.enum(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]), z.string().min(1).max(200))]),
});
export type Role = z.infer<typeof roleSchema>;
const rolesSchema = z.array(roleSchema).max(20).superRefine((roles, ctx) => roles.forEach((r, i) => {
  if (roles.findIndex(x => x.id === r.id) !== i) ctx.addIssue({ code: "custom", path: [i, "id"], message: `有两个角色的编号都是「${r.id}」` });
}));
/** 管理者选择范围，业务开关随空间保存。执行资格另在当前设备登记。 */
const pmo = z.strictObject({
  mode: z.enum(["off", "observe", "assist"]),
  conversations: z.array(z.string().trim().min(1).max(180)).max(50).optional(),
  tickets: z.boolean().optional(),
  revision: z.string().max(80).optional(),
});
export type PmoSettings = z.infer<typeof pmo>;

/** `tiers`：团队改过的级别清单，null 回到插件或内置的；`tierList`：几份插件清单里用哪一份（`plugin:id`）。 */
export const trackingPatch = z.object({ columns: columnsSchema, people: peopleSchema, report: reportSchema, join: joinSchema, tiers: tierListOf(tierSchema).nullable(), tierList: z.string().max(200).nullable(),
  // 没设过的记成空，撤回要写得回去。
  roles: rolesSchema.nullable(),
  pmo: pmo.nullable(),
  /** 定级以后，还没有流程的事项自己按这一级的流程开始。 */
  autoFlow: z.boolean().nullable(),
  /** 什么情况给提醒（signals/）。 */
  standards: standardsSchema,
  /** 往群里发什么、谁来确认（push/）。 */
  push: pushPatch,
}).partial().strict();
export type TrackingPatch = z.infer<typeof trackingPatch>;
export type Tracking = Required<Omit<TrackingPatch, "join" | "push" | "tiers" | "tierList" | "roles" | "autoFlow" | "pmo">> & { pmo?: PmoSettings | null; join: Required<z.infer<typeof joinSchema>>; push: Push; tiers?: Tier[] | null; tierList?: string | null; roles?: Role[] | null; autoFlow?: boolean | null };
/** 没设过的用默认值补齐；级别、角色、自动开始没设过就不写。 */
export const fillTracking = ({ tiers, tierList, roles, autoFlow, push, ...t }: TrackingPatch): Tracking => ({
  columns: [], people: {}, report: { chatId: null }, standards: { own: [], off: [] }, ...t, join: { enabled: false, perDay: 10, asOwner: false, ...t.join }, push: fillPush(push),
  ...(tiers ? { tiers } : {}), ...(tierList ? { tierList } : {}), ...(roles?.length ? { roles } : {}), ...(autoFlow ? { autoFlow } : {}),
});

/** 空间设置里 `tracking` 一块的核对（模块清单的 spaceSettings）：写进去的一定是整份、合规的。 */
export function normalizeTracking(next: unknown): Tracking {
  const r = trackingPatch.safeParse(next ?? {});
  if (!r.success) throw new HttpError(400, `团队跟踪设置有误：${r.error.issues[0].path.join(".")} ${r.error.issues[0].message}`);
  const t = fillTracking(r.data);
  const names = t.columns.map(c => c.name), stages = t.columns.flatMap(c => c.stages);
  const twice = names.find((n, i) => names.indexOf(n) !== i);
  if (twice) throw new HttpError(400, `有两列都叫「${twice}」`);
  const both = stages.find((s, i) => stages.indexOf(s) !== i);
  if (both) throw new HttpError(400, `「${both}」放进了两列，只能归一列`);
  return t;
}
