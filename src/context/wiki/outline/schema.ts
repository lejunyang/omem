/**
 * 目录提纲的数据形状（docs/v2/context/wiki-outline.md）：栏目文件、提纲提议、没写成页面的主题。
 * 工具登记时就要用到它们，所以这里只引入常量和 zod：从哪个文件开始加载都已经就绪。
 */
import { z } from "zod";
import { pageFields, type PageField } from "./field-list.ts";
export const sectionIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/, "栏目 id 只能用小写字母、数字和连字符");
const text = (max: number) => z.string().trim().max(max);
const fields = {
  name: text(40).min(1).describe("栏目名，给人看的，如“排查案例”"),
  answers: text(500).min(1).describe("这个栏目回答什么问题，按用户的问法写"),
  collect: text(1000).describe("收什么：哪些材料、哪些事写进来"),
  skip: text(1000).describe("不收什么"),
  readers: z.array(text(40).min(1)).max(8).describe("写给谁看"),
  when: text(120).min(1).describe("什么时候该看这个栏目：用户提问时常用的说法"),
  kind: text(48).min(1).describe("页面类型，和 write_page 的 kind 相同"),
  folder: text(200).min(1).describe("页面放在哪个目录"),
  body: z.string().trim().min(1).max(8000).describe("这一类页面的模板：分哪几节、每节写什么"),
  order: z.int().describe("排第几"),
};
const mapping = z.strictObject({
  field: z.enum(Object.keys(pageFields) as [PageField, ...PageField[]]),
  heading: text(80).min(1).regex(/^[^#\n\r]+$/, "只写小节名，去掉前面的井号"),
  mode: z.enum(["hint", "required", "evidence"]).default("hint").describe("缺项提示、要求填写、要求填写并带材料行号"),
});
const mappings = z.array(mapping).min(1).max(Object.keys(pageFields).length).refine(rows =>
  new Set(rows.map(r => r.field)).size === rows.length && new Set(rows.map(r => r.heading.normalize("NFKC"))).size === rows.length,
  "一个字段只对应一个小节，同一小节不能对应不同字段");
export type Mapping = z.output<typeof mapping>;

/** 可以不写的规定。 */
const rules = {
  templateFrom: sectionIdSchema.describe("沿用本空间另一栏的文章写法，填栏目 id。引用时不另填 body、kind、limits 和 mappings"),
  definitions: z.boolean().describe("本栏目收录数据口径。空间至少有一个栏目启用时才可写入口径，关闭后保留已有正文和引用"),
  views: z.array(z.enum(["profiles", "lines"])).max(2).refine(v => new Set(v).size === v.length, "同一类记录只列一次")
    .describe("本栏下展示的本空间实时记录。profiles 人物与群聊画像，lines 进行中的工作线。只影响目录位置"),
  mappings,
  recheck: z.int().min(1).max(3650).describe("多少天没核对就复查"),
  limits: z.object({ chars: z.int().min(200).optional() }).describe("篇幅上限（字，不计链接地址），比全局的上限更严时才起作用"),
  sample: text(300).min(1).describe("照着写的那一页的路径"),
};
/** 栏目文件的字段：frontmatter 加正文（模板）。 */
const sectionData = z.object({
  ...fields, ...z.object(rules).partial().shape, order: fields.order.optional(),
  collect: fields.collect.default(""), skip: fields.skip.default(""), readers: fields.readers.default([]), kind: fields.kind.optional(), body: fields.body.optional(),
});
function checkWriting(s: z.output<typeof sectionData>, ctx: z.RefinementCtx) {
  if (!s.templateFrom && !s.body) ctx.addIssue({ code: "custom", path: ["body"], message: "写明文章模板，或用 templateFrom 指定本空间的栏目" });
  if (s.templateFrom && (s.body || s.kind || s.mappings || s.limits))
    ctx.addIssue({ code: "custom", path: ["templateFrom"], message: "引用写法时不能另填 body、kind、mappings 或 limits" });
}
export const sectionSchema = sectionData.superRefine(checkWriting);
export type Section = z.output<typeof sectionData> & { id: string; body: string; kind: string };
export function sectionDefaults(id: string, s: z.output<typeof sectionData>): Section {
  const { name, answers, collect, skip, readers, when, kind, body, ...other } = s;
  return { id, name, answers, collect, skip, readers, when, kind: kind ?? "guide", body: body ?? "", ...other };
}
/** 改一个栏目时给的字段：没给的保持原样，可以不写的规定填 null 就是去掉。 */
export const sectionPatch = z.object({
  ...fields, templateFrom: rules.templateFrom.nullable(), templateBase: z.string().regex(/^[a-f0-9]{64}$/).describe("预览或选择写法时看到的来源栏目修订"),
  definitions: rules.definitions.nullable(), views: rules.views.nullable(),
  mappings: mappings.nullable(), recheck: rules.recheck.nullable(), limits: rules.limits.nullable(), sample: rules.sample.nullable(),
}).partial();
export const sectionEdit = sectionPatch.extend({ base: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional().describe("已有栏目的栏目修订，修改写法引用、小节映射、数据口径或实时记录设置时必填") });
export type SectionPatch = z.output<typeof sectionPatch>;

/** 提纲提议的种类名。 */
export const OUTLINE_KIND = "wiki-outline";

const plannedPage = z.object({
  slug: z.string().trim().min(1).max(200).describe("页面路径，在栏目的目录下"),
  title: z.string().trim().min(1).max(100),
  who: z.string().trim().min(1).max(300).describe("谁会带着什么问题来找这一页，一句话"),
  sources: z.array(z.string().regex(/^src:[A-Za-z0-9_-]+(#L\d+(-L?\d+)?)?$/, "写成 src:<材料id>#L起-L止")).max(10).default([]).describe("依据的材料"),
});
export type PlannedPage = z.output<typeof plannedPage>;

export const outlineSchema = z.object({
  space: z.string().min(1),
  sections: z.array(sectionData.omit({ order: true }).extend({ id: sectionIdSchema, pages: z.array(plannedPage).max(3).default([]).describe("打算写的两三页，第一页先写成样张；空间已有页面时不填") }).superRefine(checkWriting))
    .min(1).optional().describe("首次起草用，建议先列三到六个栏目，按先后排"),
  edits: z.array(z.strictObject({
    action: z.enum(["add", "update", "remove"]),
    id: sectionIdSchema,
    patch: sectionPatch.strict().optional().describe("新增时写全必填字段，修改时只写有变化的字段，删除时不传"),
  })).min(1).optional().describe("修改已有提纲用。每个栏目只列一次，没列的全部保留。与 sections 二选一"),
  questions: z.array(z.string().trim().min(1).max(300)).max(10).default([]).describe("要由决定的人回答的问题，如看不出写给谁看"),
}).strict();
export type OutlineInput = z.output<typeof outlineSchema>;
export type OutlineChange = {
  spaceId: string; questions: string[];
  sections: (Section & { pages: PlannedPage[] })[];
  /** 局部调整时 sections 只含新增和修改后的栏目，before 只含修改或明确删除的栏目。 */
  revision?: { base: string; before: Section[]; affected?: string[] };
};
/** 决定的人改过的栏目。去掉几个都行，剩一个也收：三到六个只是建议。 */
export const editedOutline = z.object({ sections: z.array(outlineSchema.shape.sections.unwrap().element).min(1, "至少留一个栏目") });

/** 没写成页面的主题去哪了。 */
export const skippedSchema = z.array(z.object({
  topic: z.string().trim().min(1).max(200).describe("哪个主题"),
  to: z.enum(["merge", "memory", "metric", "source", "new-section"])
    .describe("merge 并进已有的页（写 page）；memory 记成记忆就够；metric 写进口径条目；source 留在原材料里，直接查就行；new-section 值得写，但现有栏目都装不下，由人决定要不要加栏目"),
  page: z.string().max(300).optional().describe("to=merge 时：并进哪一页"),
  reason: z.string().trim().min(1).max(300).describe("为什么不单独写一页"),
})).max(60);
export type Skipped = z.infer<typeof skippedSchema>[number];
