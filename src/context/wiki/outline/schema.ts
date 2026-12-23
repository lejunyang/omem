/**
 * 收录提纲的数据形状（docs/v2/context/wiki-outline.md）：栏目文件、提纲提议、没写成页面的主题。
 * 工具登记时就要用到它们，所以这里只引入 zod：从哪个文件开始加载都已经就绪。
 */
import { z } from "zod";

/** 一份提纲最多几个栏目：再多，规划和回答时就分不清该看哪一个。 */
export const MAX_SECTIONS = 6;

export const sectionIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/, "栏目 id 只能用小写字母、数字和连字符");
const text = (max: number) => z.string().trim().max(max);
const fields = {
  name: text(40).min(1).describe("栏目名，给人看的，如“排查案例”"),
  answers: text(500).min(1).describe("这个栏目回答读者的什么问题，写成读者会问的话"),
  collect: text(1000).describe("收什么：哪些材料、哪些事写进来"),
  skip: text(1000).describe("不收什么"),
  readers: z.array(text(40).min(1)).max(8).describe("写给谁看"),
  when: text(120).min(1).describe("什么时候该看这个栏目：读者提问里会出现的说法"),
  kind: text(48).min(1).describe("页面类型，和 write_page 的 kind 相同"),
  folder: text(200).min(1).describe("页面放在哪个目录"),
  body: z.string().trim().min(1).max(8000).describe("这一类页面的模板：分哪几节、每节写什么"),
  order: z.int().describe("排第几"),
};
/** 可以不写的规定。 */
const rules = {
  recheck: z.int().min(1).max(3650).describe("多少天没核对就复查"),
  limits: z.object({ chars: z.int().min(200).optional() }).describe("篇幅上限（字，不计链接地址），比全局的上限更严时才起作用"),
  sample: text(300).min(1).describe("照着写的那一页的路径"),
};
/** 栏目文件的字段：frontmatter 加正文（模板）。 */
export const sectionSchema = z.object({
  ...fields, ...z.object(rules).partial().shape, order: fields.order.optional(),
  collect: fields.collect.default(""), skip: fields.skip.default(""), readers: fields.readers.default([]), kind: fields.kind.default("guide"),
});
/** 改一个栏目时给的字段：没给的保持原样，可以不写的规定填 null 就是去掉。 */
export const sectionPatch = z.object({ ...fields, recheck: rules.recheck.nullable(), limits: rules.limits.nullable(), sample: rules.sample.nullable() }).partial();
export type SectionPatch = z.output<typeof sectionPatch>;
export type Section = z.output<typeof sectionSchema> & { id: string };

/** 提纲提议的种类名。 */
export const OUTLINE_KIND = "wiki-outline";
/** 样张写完的提问；模块关掉后不再能答（module.ts 的 askHandlers）。 */
export const SAMPLES_ASK = "wiki-outline-samples";

const plannedPage = z.object({
  slug: z.string().trim().min(1).max(200).describe("页面路径，在栏目的目录下"),
  title: z.string().trim().min(1).max(100),
  who: z.string().trim().min(1).max(300).describe("谁会带着什么问题来找这一页，一句话"),
  sources: z.array(z.string().regex(/^src:[A-Za-z0-9_-]+(#L\d+(-L?\d+)?)?$/, "写成 src:<材料id>#L起-L止")).max(10).default([]).describe("依据的材料"),
});
export type PlannedPage = z.output<typeof plannedPage>;

export const outlineSchema = z.object({
  space: z.string().min(1),
  sections: z.array(sectionSchema.omit({ order: true }).extend({ id: sectionIdSchema, pages: z.array(plannedPage).max(3).default([]).describe("打算写的两三页，第一页先写成样张；空间已有页面时不填") }))
    .min(3).max(MAX_SECTIONS).describe("三到六个栏目，按先后排"),
  questions: z.array(z.string().trim().min(1).max(300)).max(10).default([]).describe("要由决定的人回答的问题，如看不出写给谁看"),
}).strict();
export type OutlineInput = z.output<typeof outlineSchema>;
export type OutlineChange = Omit<OutlineInput, "space"> & { spaceId: string };
/** 决定的人改过的栏目。去掉几个都行，剩一个也收：三个起是对起草的要求。 */
export const editedOutline = z.object({ sections: z.array(outlineSchema.shape.sections.element).min(1, "至少留一个栏目").max(MAX_SECTIONS) });

/** 没写成页面的主题去哪了。 */
export const skippedSchema = z.array(z.object({
  topic: z.string().trim().min(1).max(200).describe("哪个主题"),
  to: z.enum(["merge", "memory", "metric", "source", "new-section"])
    .describe("merge 并进已有的页（写 page）；memory 记成记忆就够；metric 写进口径条目；source 留在原材料里，直接查就行；new-section 值得写，但现有栏目都装不下，由人决定要不要加栏目"),
  page: z.string().max(300).optional().describe("to=merge 时：并进哪一页"),
  reason: z.string().trim().min(1).max(300).describe("为什么不单独写一页"),
})).max(60);
export type Skipped = z.infer<typeof skippedSchema>[number];
