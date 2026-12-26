// The caller's own Figma canvas, through the omem Figma plugin they paired and have open (docs/v2/loops/ui-design.md §9.3, figma-plugin/).
import { moduleDef } from "../../../kernel/tools/registry.ts";
import { space } from "../../../kernel/tools/scope.ts";
import * as args from "../figma-plugin/args.ts";

const def = moduleDef("uidesign");

const canvas = () => import("../figma-plugin/tools.ts");
def({
  name: "figma_canvas_status",
  description: "看你的 omem Figma 插件开没开着：开在哪个文件、哪一页，选中了什么（数量和名字），是不是在等设计同学确认。插件只在 Figma 里从菜单启动、开着的时候才接任务。",
  schema: args.statusArgs,
  handler: async (ctx) => (await canvas()).canvasStatus(ctx),
});
def({
  name: "figma_canvas_selection",
  description: "读 Figma 里当前选中的图层（经你自己开着的 omem 插件，不走 REST、不占限额）：节点树整理成页面快照（和 uidesign_probe 一样的结构，source=figma），返回快照句柄，能直接交给 uidesign_check 检查或当对照的 baseline；render=true 时同时导出渲染图存成运行产物。设计同学说“我选中的这个”时用它。",
  schema: args.selectionArgs,
  handler: async (ctx, a) => (await canvas()).canvasSelection(ctx, a, await space(ctx, a.space)),
});
def({
  name: "figma_canvas_draw",
  description: "经你自己开着的 omem Figma 插件，在 Figma 画布上按声明式的图层描述画图（frame、text、rect、ellipse、按 key 放组件实例、内嵌 SVG；颜色和数值可写死或按 key 绑变量；不下发脚本）。默认画在“AI 草稿”页（没有就建），一次是一步撤销；返回新图层的链接和读回的快照句柄（用 uidesign_check 检查，有 error 就改，最多三轮）。changes 改已有图层时插件先列出会动哪些图层，设计同学点了“执行”才改，拒绝或超时就是没有执行。每次记审计。只画到你自己开着的文件里。",
  write: true,
  schema: args.drawArgs,
  handler: async (ctx, a) => (await canvas()).canvasDraw(ctx, a, await space(ctx, a.space)),
});
def({
  name: "figma_canvas_annotate",
  description: "把检查问题标到 Figma 画布上（经你自己开着的 omem 插件）：给 check（检查 id，检查的要是 Figma 稿）或 items（节点 id 和要标的话）。优先用 Figma 的标注，节点不支持时画成带编号的小标签，放在“omem 标注”分组里；clear=true 清掉 omem 以前标的。每次记审计。",
  write: true,
  schema: args.annotateArgs,
  handler: async (ctx, a) => (await canvas()).canvasAnnotate(ctx, a),
});
def({
  name: "figma_canvas_from_proto",
  description: "按原型确认版本的页面快照在 Figma 里生成图层（经你自己开着的 omem 插件）：规范 components.yaml 里有 Figma key 的组件换成组件库实例，自有块和其余节点按样式画，颜色和间距对上规范令牌且 tokens.json 记了变量 key（figmaVars）的绑变量，其余写死。默认画在“AI 草稿”页，然后和 figma_canvas_draw 一样读回快照。",
  write: true,
  schema: args.fromProtoArgs,
  handler: async (ctx, a) => (await canvas()).canvasFromProto(ctx, a, await space(ctx, a.space)),
});
