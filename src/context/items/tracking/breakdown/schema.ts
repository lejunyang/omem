import { z } from "zod";
import { daySchema } from "../plan/schema.ts";

/**
 * 拆分表的形状（docs/v2/loops/team-tracking.md 4.2）：助手交来的、存成提议的、线的主人改过的。工具登记时就要用到，所以只引入
 * zod 和日期的写法。
 */
export const BREAKDOWN_KIND = "line-breakdown";
export const MAX_ROWS = 60;
const key = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/, "编号只能用字母、数字、- 和 _");
const ref = z.string().regex(/^src:[A-Za-z0-9_-]+(#L\d+(-L?\d+)?)?$/, "依据写成 src:<材料id>#L起-L止");
const columns = z.array(z.string().min(1).max(200)).max(20);

const row = z.strictObject({
  /** 已有的事项用它自己的编号。 */
  key, item: z.string().max(200).nullable(), title: z.string().trim().min(1, "有一行没写标题").max(200), detail: z.string().trim().max(4000),
  owner: z.string().max(200).nullable(), tier: z.string().max(200).nullable(), due: daySchema.nullable(),
  /** 要等表里的哪几行；已经连上的不写。 */
  waits: z.array(key).max(20), milestone: key.nullable(), basis: z.array(ref).max(10),
});
/** `id` 是线上已经有的里程碑；`columns` 是到看板哪几列算到了，空的是要做完。 */
const milestone = z.strictObject({ key, id: z.string().max(200).nullable(), name: z.string().trim().min(1, "里程碑要有名字").max(60), due: daySchema.nullable(), columns });
export const tableSchema = z.strictObject({ rows: z.array(row).min(1, "至少留一件").max(MAX_ROWS, `一次最多 ${MAX_ROWS} 件`), milestones: z.array(milestone).max(12) });
export type Row = z.infer<typeof row>;
export type Table = z.infer<typeof tableSchema>;
export type BreakdownChange = Table & { lineId: string; spaceId: string };

/** 助手交来的：人写名字或 id，日期、里程碑这些看不出来的不写。 */
export const breakdownInput = z.strictObject({
  line: z.string().trim().min(1).describe("共同的线的事项 id"),
  rows: z.array(z.strictObject({
    key: key.describe("这一行在表里的编号，自己起，短的英文，如 api；别的行用它写先后"),
    item: z.string().trim().max(200).optional().describe("已经有的事项（线下面的，或外部系统里的子单）写它的 id：只补级别、先后和里程碑，不另建"),
    title: z.string().trim().min(2).max(200).optional().describe("要做成什么；已经有的不用写"),
    detail: z.string().trim().max(4000).optional().describe("做什么、怎么算做完，照材料写"),
    owner: z.string().trim().max(200).optional().describe("谁来做：omem 里的名字或 id；材料里看不出来就不写"),
    tier: z.string().trim().max(200).optional().describe("级别的编号"),
    due: daySchema.optional().describe("计划哪天做完；材料里没写就不写，不要估"),
    waits: z.array(key).max(20).default([]).describe("要等哪几行先做完（那几行的 key）；只写材料里说得出理由的"),
    milestone: key.optional().describe("算进哪个里程碑（milestones 里的 key）"),
    basis: z.array(ref).max(10).default([]).describe("依据：需求文档或群里的哪几行，src:…#L…；新拆出来的每一行都要有"),
  })).min(1).max(MAX_ROWS),
  milestones: z.array(z.strictObject({
    key, name: z.string().trim().min(1).max(60).describe("线上已经有的里程碑写一样的名字"), due: daySchema.optional(),
    columns: columns.default([]).describe("到看板的哪几列算到了，写列名；不写就是都要做完"),
  })).max(12).default([]),
});
export type BreakdownInput = z.infer<typeof breakdownInput>;
