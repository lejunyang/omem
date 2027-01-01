/** 检索方式存成什么样（plan.ts 的 PlanPatch），各处能写的数。只引入常量和 zod，工具登记时就能用。 */
import { z } from "zod";
import { type PlanPatch, type Route, ROUTES } from "./plan.ts";

export const share = z.number().min(0).max(10);
export const kindNumbers = {
  weight: share, max: z.number().int().min(1).max(50), days: z.number().int().min(1).max(3650), halfLife: z.number().int().min(1).max(3650),
};
export const rerankTop = z.number().int().min(5).max(100);
export const routeName = z.enum(Object.keys(ROUTES) as [Route, ...Route[]]);

/** 一组只认这几个名字的项。写了别的，连能写的一起说。 */
export const only = <S extends z.ZodRawShape>(shape: S) => z.strictObject(shape, {
  error: i => i.code === "unrecognized_keys" ? `不认识 ${i.keys.join("、")}，能写的有 ${Object.keys(shape).join("、")}` : undefined,
});

/** 整份存着的一层，没写的照上一层。种类的名字在存的时候核对（change.ts 的 planKinds），这里只管形状。 */
export const planPatch = only({
  kinds: z.record(z.string().min(1).max(40), z.union([z.literal(false), only(z.object(kindNumbers).partial().shape)],
    { error: `要写 false（不查），或者 ${Object.keys(kindNumbers).join("、")} 里的几项` })),
  routes: z.partialRecord(routeName, z.union([z.boolean(), share], { error: "要写份数，或者 false（不用这一种找法）" })),
  rerank: z.union([z.literal(false), rerankTop], { error: "要写重排前几条，或者 false（不重排）" }),
  here: share,
}).partial() satisfies z.ZodType<PlanPatch>;
