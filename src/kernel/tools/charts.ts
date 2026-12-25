import { readFileSync, statSync } from "node:fs";
import { z } from "zod";
import { HttpError } from "../../core/util.ts";
import { pictureFields } from "../charts/spec.ts";
import { def } from "./registry.ts";

const PATH_MAX = 2 * 1024 * 1024;

export function registerChartTools() {
  def({
    name: "make_chart",
    description:
      "把数据画成一张排好版的图片：周报和文档里的走势、每周柱状、两期对比、指标、排行、漏斗、增减拆解、构成、进度、小多图、热力、排期、当图看的表，带事件、阶段、点上说明和参考线。" +
      "你只给数据、结论标题和标注；字体、配色、尺寸、标注避让由宿主定，不要再自己写 matplotlib、SVG 或网页截图来画图。" +
      "在飞书里直接回答时先用 show 的 chart（卡片里原生画，能点能放大），它表达不了的、要写进文档的、专门要图片的才用这个。怎么选图和写标注看内置技能 report-charts。只在运行里可用。",
    write: true,
    schema: z.object({
      ...pictureFields,
      title: pictureFields.title.optional(),
      charts: pictureFields.charts.optional(),
      place: pictureFields.place.removeDefault().optional(),
      path: z.string().min(1).max(1000).optional().describe("或者：同样结构的 JSON 文件（工作区、$OMEM_ARTIFACTS 或 /tmp 下）。数据是脚本算出来的就让脚本写成文件，不要手抄；另外写的 title、style 等盖过文件里的"),
    }),
    handler: async (ctx, { path, ...given }) => {
      if (!ctx.runId) throw new HttpError(400, "make_chart 只在运行里可用：图存成这次运行的产物");
      const { layoutPicture, pictureName, pictureSchema, styleFor } = await import("../charts/spec.ts");
      let input: Record<string, unknown> = given;
      if (path) {
        const { runFile } = await import("./files.ts");
        const file = await runFile(ctx, path, "数据文件");
        if (statSync(file).size > PATH_MAX) throw new HttpError(400, `${path} 超过 2MB：只留要画的数`);
        let stored: unknown;
        try { stored = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")); } catch (e) { throw new HttpError(400, `${path} 不是 JSON：${(e as Error).message}`); }
        if (!stored || typeof stored !== "object" || Array.isArray(stored)) throw new HttpError(400, `${path} 里要是一个对象，和这个工具的参数一样（title、charts…）`);
        input = { ...stored, ...Object.fromEntries(Object.entries(given).filter(([, v]) => v !== undefined)) };
      }
      const parsed = pictureSchema.safeParse(input);
      if (!parsed.success) throw new HttpError(400, parsed.error.issues.slice(0, 6).map((i) => `${i.path.join(".") || "参数"}：${i.message}`).join("；"));
      const p = parsed.data, { answers: { charts } } = ctx.app.config;
      const { chartTheme, parseThemeColor, STYLE_NAMES, THEME_COLORS } = await import("../charts/theme.ts");
      const color = parseThemeColor(p.color ?? charts.color), style = p.style ?? styleFor(charts, p.place);
      if (color === null) throw new HttpError(400, `不认识主题色“${p.color}”：写${THEME_COLORS.map((c) => c.name).join("、")}，或 #1c5d99 这样的色值`);
      const theme = chartTheme(style, color), drawn = layoutPicture(theme, p);
      const { toPng, SCALE } = await import("../charts/render.ts");
      const png = await toPng(drawn), name = pictureName(p);
      const { createHash } = await import("node:crypto"), { attachBytes } = await import("../agent/run/artifacts.ts");
      const art = await attachBytes(ctx.app, ctx.runId, png, `chart-${createHash("sha256").update(png).digest("hex").slice(0, 10)}.png`, { source: "agent", by: ctx.userId, caption: name });
      const darker = color?.startsWith("#") && theme.series[0] !== color ? `主题色 ${color} 太浅，线条看不清，用了同色相稍深的 ${theme.series[0]}。` : "";
      return [
        `图画好了：${STYLE_NAMES[style].name}，${drawn.width * SCALE}×${drawn.height * SCALE}，${Math.round(png.length / 1024)} KB。${darker}`,
        `地址：${art.url}`,
        `写进飞书文档：lark_doc_create / lark_doc_update 的正文里放 <img path="@${art.url}" />（放进两栏时 place 用 document_half）；发到飞书：lark_send_file(path="${art.url}")；放进回答：show 的 image 块 path="${art.url}"。`,
        drawn.notes ? `标注较多，图上放的是编号，${drawn.notes} 条说明已经排在图里，正文不用再列。` : "",
      ].filter(Boolean).join("\n");
    },
  });
}
