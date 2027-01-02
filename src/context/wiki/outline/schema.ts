/**
 * 目录提纲的数据形状（docs/v2/context/wiki-outline.md）：栏目文件、提纲提议、没写成页面的主题。
 * 工具登记时就要用到它们，所以这里只引入常量和 zod：从哪个文件开始加载都已经就绪。
 */
import { z } from "zod";
import { only, planPatch } from "../../search/plan/patch.ts";
import { fieldTypes, type FieldType } from "./field-list.ts";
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
/** read_page(pick) 里另有含义的名字。 */
const taken = ["title", "question", "field"];
const sectionField = only({
  name: text(40).min(1).regex(/^[^#\n\r]+$/, "字段名不写井号和换行").refine(s => !taken.includes(s), `不能叫 ${taken.join("、")}`).describe("字段名，如“生效日期”"),
  type: z.enum(Object.keys(fieldTypes) as [FieldType, ...FieldType[]]).default("text").describe("text 文字，date 日期，number 数字，choice 选项"),
  options: z.array(text(40).min(1)).min(1).max(30).optional().describe("type=choice 时写有哪些选项"),
  check: z.enum(["hint", "required", "evidence"]).default("hint").describe("hint 缺了只提示，required 必须写，evidence 必须写并引用原文行段"),
  heading: text(80).min(1).regex(/^[^#\n\r]+$/, "只写小节名，去掉前面的井号").optional().describe("写在页面的哪个小节，不填就是同名小节"),
}).superRefine((f, ctx) => {
  const wrong = (message: string) => ctx.addIssue({ code: "custom", path: ["options"], message });
  if (f.type !== "choice" && f.options) wrong("只有选项字段（type: choice）才写 options");
  if (f.type === "choice" && !f.options) wrong("选项字段要写有哪些选项");
  if (f.options && new Set(f.options.map(o => o.normalize("NFKC"))).size !== f.options.length) wrong("选项有重复");
});
export type SectionField = z.output<typeof sectionField>;
/** 字段写在哪个小节。 */
export const headingOf = (f: Pick<SectionField, "name" | "heading">) => (f.heading ?? f.name).normalize("NFKC");
const sectionFields = z.array(sectionField).min(1).max(20).superRefine((rows, ctx) => {
  for (const [what, key] of [["字段名", (f: SectionField) => f.name.normalize("NFKC")], ["小节", headingOf]] as const) {
    const seen = new Set<string>();
    for (const [i, f] of rows.entries()) {
      if (seen.has(key(f))) ctx.addIssue({ code: "custom", path: [i], message: `${what}「${key(f)}」写了两次` });
      seen.add(key(f));
    }
  }
});

/** 有哪些类别、各能按什么条件挑，由登记的各类说（contents.ts 的 contentProblem），这里只管形状。 */
const sectionContent = only({
  kind: text(40).min(1).describe("哪一类"),
  where: only({
    title: z.union([text(60).min(1), z.array(text(60).min(1)).min(1).max(10)]).optional().describe("标题含哪些字，给几个时有一个就列"),
    status: text(20).min(1).optional().describe("什么状态，如“进行中”。不写就是没结束的"),
    days: z.int().min(1).max(3650).optional().describe("多少天内改过"),
    under: text(300).min(1).optional().describe("在哪个目录下，按目录挑的那几类才写"),
  }).optional(),
});
export type SectionContent = z.output<typeof sectionContent>;

/** 可以不写的规定。 */
const rules = {
  templateFrom: sectionIdSchema.describe("沿用本空间另一栏的文章写法，填栏目 id。引用时不另填 body、kind、limits 和 fields"),
  contents: z.array(sectionContent).min(1).max(12).describe("打开这一栏时现查出来的内容，和页面列在一起"),
  fields: sectionFields.describe("这一栏的页面要写明什么：每项是页面里的一个小节。写了才能按它的值筛页面"),
  search: planPatch.describe("在这一栏里查时和平时不一样的地方，如 {kinds: {definitions: {weight: 2}, chat: {days: 30}}} 是口径算两份、聊天只看最近 30 天。写法同检索方式"),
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
  if (s.templateFrom && (s.body || s.kind || s.fields || s.limits))
    ctx.addIssue({ code: "custom", path: ["templateFrom"], message: "引用写法时不能另填 body、kind、fields 或 limits" });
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
  contents: rules.contents.nullable(),
  fields: sectionFields.nullable().describe("整组替换，没改的也要带上"), search: rules.search.nullable(), recheck: rules.recheck.nullable(), limits: rules.limits.nullable(), sample: rules.sample.nullable(),
}).partial();
export const sectionEdit = sectionPatch.extend({ base: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional().describe("已有栏目的栏目修订，修改 templateFrom、fields、contents 或 search 时必填") });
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
