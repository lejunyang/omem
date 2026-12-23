import { z } from "zod";
import { HttpError } from "../../../core/util.ts";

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
/** 推送到哪个群；能选哪些、谁能选在 report-chats.ts。 */
const reportSchema = z.object({ chatId: z.string().min(1).max(200).nullable() }).strict();
/** 自动进需求群（./groups/）：开不开，每天最多进几个，能不能用实例主人的身份拉（只有他自己能改，settings.ts）。 */
const joinSchema = z.object({ enabled: z.boolean(), perDay: z.number().int().min(1).max(50), asOwner: z.boolean() }).partial().strict();
export const trackingPatch = z.object({ columns: columnsSchema, people: peopleSchema, report: reportSchema, join: joinSchema }).partial().strict();
export type TrackingPatch = z.infer<typeof trackingPatch>;
export type Tracking = Required<Omit<TrackingPatch, "join">> & { join: Required<z.infer<typeof joinSchema>> };
/** 没设过的用默认值补齐。 */
export const fillTracking = (t: TrackingPatch): Tracking => ({ columns: [], people: {}, report: { chatId: null }, ...t, join: { enabled: false, perDay: 10, asOwner: false, ...t.join } });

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
