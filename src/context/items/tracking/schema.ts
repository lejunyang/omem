import { z } from "zod";
import { HttpError } from "../../../core/util.ts";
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
/** 推送到哪个群；能选哪些、谁能选在 report-chats.ts。 */
const reportSchema = z.object({ chatId: z.string().min(1).max(200).nullable() }).strict();
/** 什么情况给提醒（signals/）。 */
export const trackingPatch = z.object({ columns: columnsSchema, people: peopleSchema, report: reportSchema, standards: standardsSchema }).partial().strict();
export type Tracking = Required<z.infer<typeof trackingPatch>>;

/** 空间设置里 `tracking` 一块的核对（模块清单的 spaceSettings）：写进去的一定是整份、合规的。 */
export function normalizeTracking(next: unknown): Tracking {
  const r = trackingPatch.safeParse(next ?? {});
  if (!r.success) throw new HttpError(400, `团队跟踪设置有误：${r.error.issues[0].path.join(".")} ${r.error.issues[0].message}`);
  const t = { columns: r.data.columns ?? [], people: r.data.people ?? {}, report: r.data.report ?? { chatId: null }, standards: r.data.standards ?? { own: [], off: [] } };
  const names = t.columns.map(c => c.name), stages = t.columns.flatMap(c => c.stages);
  const twice = names.find((n, i) => names.indexOf(n) !== i);
  if (twice) throw new HttpError(400, `有两列都叫「${twice}」`);
  const both = stages.find((s, i) => stages.indexOf(s) !== i);
  if (both) throw new HttpError(400, `「${both}」放进了两列，只能归一列`);
  return t;
}
