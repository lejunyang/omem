/** The arguments of the figma_canvas_* tools (tools.ts), apart so agents/tools.ts can import them statically. */
import { z } from "zod";
import { changeSchema, DRAFT_PAGE, layerSchema } from "../canvas-layers.ts";

const NODE_ID = /^I?\d+:\d+(;I?\d+:\d+)*$/;

export const statusArgs = z.strictObject({});
export const selectionArgs = z.strictObject({
  render: z.boolean().optional().describe("同时导出选中节点的渲染图（PNG，最多 3 个），存成运行产物"),
  depth: z.number().int().min(0).max(8).optional().describe("节点树读几层，默认 6"),
  file: z.string().max(300).optional().describe("插件开在几个文件里时选哪个（文件 key 或文件名），默认最近在用的"),
  space: z.string().max(100).optional().describe("快照算哪个空间的（认组件和检查用它的规范），默认当前空间"),
});
export const drawArgs = z.strictObject({
  layers: z.array(layerSchema).max(50).optional().describe("要画的新图层（声明式的图层描述，见 omem_help(\"figma-canvas\")）"),
  changes: z.array(changeSchema).max(100).optional().describe("要改的已有图层：插件先列出来，设计同学在插件里点“执行”才改"),
  page: z.string().max(100).optional().describe(`画在哪一页，没有就建，默认“${DRAFT_PAGE}”`),
  parent: z.string().regex(NODE_ID).optional().describe("画进这个已有的 frame 里（节点 id）"),
  at: z.tuple([z.number(), z.number()]).optional().describe("第一个顶层图层放在页面的哪里，默认接在已有内容的右边"),
  file: selectionArgs.shape.file,
  space: selectionArgs.shape.space,
});
export const annotateArgs = z.strictObject({
  check: z.string().max(80).optional().describe("检查 id：把这次检查里还开着的问题标上去（检查的要是 Figma 稿，问题的节点是 Figma 节点 id）"),
  items: z.array(z.strictObject({
    node: z.string().regex(NODE_ID, "节点 id 写成 1:2"),
    text: z.string().trim().min(1).max(1000),
    level: z.enum(["error", "warn", "design"]).optional(),
  })).max(200).optional().describe("直接给问题清单：节点 id 和要标的话"),
  clear: z.boolean().optional().describe("清掉 omem 之前标的（标注和“omem 标注”分组）；只给 clear 时只清不标"),
  labels: z.boolean().optional().describe("不用 Figma 的标注，直接画成带编号的小标签（放在“omem 标注”分组里）"),
  file: selectionArgs.shape.file,
});
export const fromProtoArgs = z.strictObject({
  proto: z.string().min(1).max(300).describe("原型确认版本的场景 proto:<原型 id>[:<版本>]:<场景>（不写版本是确认的那一版），或页面快照句柄 prb…"),
  node: z.string().max(500).optional().describe("只画快照里的这一块（节点 id 或选择器），默认整页"),
  page: drawArgs.shape.page,
  at: drawArgs.shape.at,
  file: selectionArgs.shape.file,
  space: selectionArgs.shape.space,
});

