import { z } from "zod";
import { HttpError } from "../../core/util.ts";
import { metricItem, metricTone, metricTrend } from "../asks/ui-blocks.ts";
import { columns, waterfall } from "./columns.ts";
import { figure, type Drawn, type Key, type Panel } from "./figure.ts";
import { gantt, heat, metrics, multiples, table } from "./grids.ts";
import { compare, funnel, progress, ranking, shares } from "./rows.ts";
import { isDate, num, seriesColor, textWidth } from "./pen.ts";
import { CHART_STYLES, type ChartStyle, type Theme } from "./theme.ts";
import { trend } from "./trend.ts";

/**
 * What an agent hands in for a report chart (docs/v2/kernel/report-charts.md): the numbers, what they are
 * called and what to point out. How it looks (type, colours, sizes, where labels go) is the host's.
 */
const words = (max: number) => z.string().trim().min(1).max(max);
const value = z.number().nullable();
const good = z.enum(["up", "down", "none"]).optional().describe("涨是好事 up、跌是好事 down（工单、故障、耗时）、不分好坏 none；决定变化用绿、红还是灰");
const series = z.array(z.object({
  name: words(24), values: z.array(value).min(1).max(400).describe("和 labels 一样多；没有数写 null，不写 0"), muted: z.boolean().optional().describe("只作对照的，画成灰色"),
})).min(1).max(6);
const labels = z.array(words(24)).min(1).max(400).describe("横轴，按时间先后。日期写 2026-12-09，图上自动写成 12/9");
const marks = z.array(z.object({
  at: words(24).describe("labels 里的一项"), text: words(60).describe("短句，不用写日期"),
  series: z.string().max(24).optional().describe("写了就标在这组的那个点上（最高点、首次反超）；不写是那天发生的事件（上线、公告）"),
})).max(20).optional().describe("标注，最多 20 处。位置由宿主避让；图上放不下时自动改成编号，说明排在图下面");
const phases = z.array(z.object({ from: words(24), to: words(24), text: words(20), strong: z.boolean().optional().describe("当前这一段") })).max(8).optional().describe("阶段，from、to 是 labels 里的一项：准备期、灰度、全量；柱状图里是标签下面的分组，如月份");
const lines = z.array(z.object({ value: z.number(), text: words(30) })).max(4).optional().describe("参考线：目标、门槛、均值");
const partial = z.string().trim().max(24).optional().describe("最后一项还没过完时写截止时间（截至 12:00）：画成虚线，不和整天比较");
const unit = z.string().max(8).optional().describe("单位；% 直接跟在数字后面");
const heading = z.string().trim().max(40).optional().describe("一张图里放几块时，这一块的小标题");

const chart = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("trend"), heading, labels, series, unit, area: z.boolean().optional(), start: z.number().optional().describe("纵轴起点，默认 0；只在变化相对总量很小时改"), marks, phases, lines, partial,
    missing: z.array(z.object({ from: words(24), to: words(24), text: words(20) })).max(6).optional().describe("没有数的一段和原因（埋点中断）") }).describe("走势：一到六条线"),
  z.object({ kind: z.literal("columns"), heading, labels, series, unit, highlight: z.string().max(24).optional().describe("标题说的那一根，其余变淡"), beside: z.boolean().optional().describe("几组并排比较（上周和本周、计划和实际），默认叠成一根看合计"), marks, phases, lines, partial }).describe("柱状：每周、每月的量，几组时堆叠或并排"),
  z.object({ kind: z.literal("compare"), heading, unit, good, names: z.tuple([words(12), words(12)]).default(["上期", "本期"]).describe("两期叫什么：先前一期，再这一期"), rows: z.array(z.object({ name: words(24), before: z.number(), after: z.number(), change: z.string().max(16).optional().describe("默认算百分比"), note: z.string().max(40).optional().describe("为什么变"), good })).min(1).max(12) }).describe("两期对比：每行一项，量级要接近"),
  z.object({ kind: z.literal("metrics"), heading, items: z.array(metricItem).min(1).max(8) }).describe("几个大数字和各自的变化"),
  z.object({ kind: z.literal("ranking"), heading, unit, good, before_name: z.string().max(12).optional().describe("before 是哪一期，默认“上期”"), rows: z.array(z.object({ name: words(24), value: z.number().min(0), before: z.number().min(0).optional(), highlight: z.boolean().optional(), note: z.string().max(20).optional() })).min(1).max(20) }).describe("排行，按给的顺序画"),
  z.object({ kind: z.literal("funnel"), heading, unit, steps: z.array(z.object({ name: words(16), value: z.number().min(0), note: z.string().max(24).optional().describe("这一步为什么掉") })).min(2).max(8) }).describe("一条流程各步剩多少"),
  z.object({ kind: z.literal("waterfall"), heading, unit, good, steps: z.array(z.object({ name: words(16), value: z.number().describe("起点和终点写总数并加 total，中间写增减"), total: z.boolean().optional() })).min(2).max(12) }).describe("总数的变化由哪几项组成"),
  z.object({ kind: z.literal("shares"), heading, unit, parts: z.array(words(16)).min(2).max(6), rows: z.array(z.object({ name: words(16), values: z.array(z.number().min(0)) })).min(1).max(12) }).describe("构成：每行一个时间或分组，各部分占多少"),
  z.object({ kind: z.literal("progress"), heading, rows: z.array(z.object({ name: words(24), value: z.number().min(0).max(100), goal: z.number().min(0).max(100).optional(), note: z.string().max(24).optional(), late: z.boolean().optional() })).min(1).max(12) }).describe("进度百分比和各自的目标"),
  z.object({ kind: z.literal("multiples"), heading, unit, labels, same_scale: z.boolean().optional().describe("几张小图用同一刻度，要比大小时用"), partial, items: z.array(z.object({ name: words(16), note: z.string().max(24).optional(), tone: z.enum(["good", "bad"]).optional(), series })).min(2).max(9) }).describe("几个对象各一张小走势图，量级差得远时用它，不画双纵轴"),
  z.object({ kind: z.literal("heat"), heading, unit, rows: z.array(words(12)).min(1).max(31), columns: z.array(words(12)).min(2).max(31), values: z.array(z.array(value)).describe("一行一组，和 rows、columns 对应") }).describe("热力：星期 × 小时这类"),
  z.object({ kind: z.literal("gantt"), heading, today: z.string().refine(isDate, "写成 2026-12-25").optional(), rows: z.array(z.object({
    name: words(20), from: z.string().refine(isDate, "写成 2026-12-25"), to: z.string().refine(isDate, "写成 2026-12-25"), done: z.number().min(0).max(100).optional(), late: z.boolean().optional(), note: z.string().max(30).optional(),
    milestones: z.array(z.object({ at: z.string().refine(isDate, "写成 2026-12-25"), done: z.boolean().optional() })).max(6).optional(),
  })).min(1).max(16) }).describe("项目排期"),
  z.object({ kind: z.literal("table"), heading, columns: z.array(z.object({ name: words(16), type: z.enum(["text", "number", "bar", "change"]).default("text").describe("bar 数字加条，change 带方向的增减"), unit: z.string().max(6).optional(), good, merge: z.boolean().optional().describe("上下相同的格子只写一次") })).min(2).max(10), rows: z.array(z.object({ cells: z.array(z.union([z.string().max(60), z.number(), z.null()])), total: z.boolean().optional(), highlight: z.boolean().optional() })).min(1).max(30) }).describe("当图看的表，代替看板截图；普通表格直接写进文档或卡片"),
]);
export type ReportChart = z.infer<typeof chart>;

export const PLACES = { message: 520, document: 960, document_half: 470 } as const;
export const pictureFields = {
  title: words(80).describe("一句结论，带上关键数字（“本周工单 12 单，比上周少 9 单”），不写成“工单趋势图”"),
  subtitle: z.string().trim().max(160).optional().describe("量的是什么、时间范围、口径"),
  note: z.string().trim().max(240).optional().describe("图下的来源和说明"),
  charts: z.array(chart).min(1).max(6).describe("通常一块；几块要一起看时才放在一张图里"),
  beside: z.boolean().optional().describe("几块左右并排，默认上下排"),
  place: z.enum(["message", "document", "document_half"]).describe("放在哪，决定排版宽度：message 发消息或放卡片（默认）；document 飞书文档整栏；document_half 文档两栏里的一栏").default("message"),
  style: z.enum(CHART_STYLES).optional().describe("只在有人指定主题时写：press 报刊、lark 飞书原生、soft 柔光面板。默认按去处：文档用报刊，消息用飞书原生"),
  color: z.string().max(12).optional().describe("只在有人指定主题色时写：蓝、靛、紫、玫红、红、橙、金、绿、青、墨，或 #1c5d99"),
};
export const pictureSchema = z.object(pictureFields);
export type PictureSpec = z.infer<typeof pictureSchema>;

/** Everything wrong with what was handed in, at once, each with what to do about it. */
export function checkPicture(p: PictureSpec) {
  const wrong: string[] = [];
  p.charts.forEach((c, i) => {
    const at = p.charts.length > 1 ? `第 ${i + 1} 块（${c.kind}）` : `图（${c.kind}）`, say = (s: string) => wrong.push(`${at}${s}`);
    if (c.kind === "trend" || c.kind === "columns" || c.kind === "multiples") {
      const all = c.kind === "multiples" ? c.items.flatMap((it) => it.series.map((s) => ({ ...s, name: `${it.name} ${s.name}` }))) : c.series;
      if (new Set(c.labels).size !== c.labels.length) say("的 labels 有重复，标注会对不上：写成不同的名字");
      for (const s of all) {
        if (s.values.length !== c.labels.length) say(`的“${s.name}”有 ${s.values.length} 个值，labels 有 ${c.labels.length} 个，要一样多`);
        if (s.values.every((v) => v === null)) say(`的“${s.name}”一个数都没有：去掉这组`);
      }
      if (c.labels.every(isDate) && c.labels.some((l, k) => k && l <= c.labels[k - 1])) say("的日期没有按先后排");
    }
    if (c.kind === "trend" || c.kind === "columns") {
      const known = new Set(c.labels), names = new Set(c.series.map((s) => s.name));
      const places: [string, string][] = [...(c.marks ?? []).map((m): [string, string] => ["标注", m.at]), ...[...(c.phases ?? []), ...(c.kind === "trend" ? c.missing ?? [] : [])].flatMap((q): [string, string][] => [["阶段", q.from], ["阶段", q.to]])];
      for (const [what, l] of places) if (!known.has(l)) say(`的${what}写了“${l}”，labels 里没有这一项`);
      for (const q of [...(c.phases ?? []), ...(c.kind === "trend" ? c.missing ?? [] : [])]) if (known.has(q.from) && known.has(q.to) && c.labels.indexOf(q.from) > c.labels.indexOf(q.to)) say(`的“${q.text}”起止反了`);
      for (const m of c.marks ?? []) if (m.series && !names.has(m.series)) say(`的标注“${m.text}”写了 series“${m.series}”，没有这一组`);
      if (c.kind === "columns") {
        if (c.highlight !== undefined && !known.has(c.highlight)) say(`的 highlight“${c.highlight}”不在 labels 里`);
        if (c.series.length > 1 && c.series.some((s) => s.values.some((v) => (v ?? 0) < 0))) say("几组堆叠时不能有负数：改用 trend，或只给一组");
        if (c.labels.length > 60) say(`有 ${c.labels.length} 根柱子，太密：改用 trend，或按周、按月合并`);
      }
    }
    if (c.kind === "shares") for (const r of c.rows) if (r.values.length !== c.parts.length) say(`的“${r.name}”有 ${r.values.length} 个值，parts 有 ${c.parts.length} 个，要一样多`);
    if (c.kind === "compare" && c.rows.some((r) => r.before < 0 || r.after < 0)) say("不能有负数：改用 table，变化用 change 列");
    if (c.kind === "heat" && (c.values.length !== c.rows.length || c.values.some((r) => r.length !== c.columns.length))) say(`的 values 要有 ${c.rows.length} 行，每行 ${c.columns.length} 个`);
    if (c.kind === "table") for (const [k, r] of c.rows.entries()) if (r.cells.length !== c.columns.length) say(`的第 ${k + 1} 行有 ${r.cells.length} 格，列有 ${c.columns.length} 个，要一样多`);
    if (c.kind === "gantt") for (const r of c.rows) if (r.from > r.to) say(`的“${r.name}”起止反了`);
  });
  if (wrong.length) throw new HttpError(400, wrong.slice(0, 8).join("；"));
}

function panel(th: Theme, c: ReportChart): Panel {
  const named = (list: { name: string; muted?: boolean }[], shape?: Key["shape"]) => (list.length > 1 ? list.map((s, k): Key => ({ name: s.name, color: seriesColor(th, k, s.muted), shape })) : []);
  const base = { heading: c.heading };
  switch (c.kind) {
    case "trend": return { ...base, sub: c.start ? `纵轴从 ${num(c.start, c.unit)} 起` : undefined, draw: trend(c) };
    case "columns": return { ...base, keys: named(c.series), draw: columns(c) };
    case "compare": return { ...base, keys: [{ name: c.names[0], color: th.contextInk, shape: "ring" }, { name: c.names[1], color: th.series[0], shape: "dot" }], draw: compare(c) };
    case "metrics": return { ...base, draw: metrics({ items: c.items.map((m) => {
      const tone = metricTone(m), direction = metricTrend(m) ?? undefined;
      // The arrow already says which way.
      return { label: m.label, value: typeof m.value === "number" ? m.value.toLocaleString("zh-CN") : m.value, unit: m.unit?.trim(), change: direction && direction !== "flat" ? m.change?.replace(/^\s*[-+＋−–↑↓▲▼]\s*/, "") : m.change, direction, tone: tone === "good" ? true : tone === "bad" ? false : null, note: m.note, spark: m.spark };
    }) }) };
    case "ranking": return { ...base, sub: c.rows.some((r) => r.before !== undefined) ? `竖线是${c.before_name ?? "上期"}` : undefined, draw: ranking(c) };
    case "funnel": return { ...base, draw: funnel(c) };
    case "waterfall": return { ...base, draw: waterfall(c) };
    case "shares": return { ...base, keys: c.parts.map((name, k) => ({ name, color: seriesColor(th, k) })), draw: shares(c) };
    case "progress": return { ...base, sub: c.rows.some((r) => r.goal !== undefined) ? "竖线是目标" : undefined, draw: progress(c) };
    case "multiples": return { ...base, sub: [c.same_scale ? "" : "每张小图用自己的刻度", c.partial ?? ""].filter(Boolean).join("，") || undefined, keys: named(c.items.reduce((a, b) => (b.series.length > a.series.length ? b : a)).series, "line"), draw: multiples({ ...c, sameScale: c.same_scale, partial: !!c.partial }) };
    case "heat": return { ...base, draw: heat(c) };
    case "gantt": return { ...base, sub: [c.rows.some((r) => r.done !== undefined) ? "深色是已完成" : "", c.rows.some((r) => r.milestones?.length) ? "菱形是里程碑" : ""].filter(Boolean).join("，") || undefined, draw: gantt(c) };
    case "table": return { ...base, draw: table(c) };
  }
}

/** The picture laid out for where it goes. One chart carries its unit and reading hints in the subtitle, several under their own headings. */
export function layoutPicture(th: Theme, p: PictureSpec): Drawn {
  checkPicture(p);
  // Calendars, wide tables and drawings side by side do not fit a message's width: it is shown smaller, and opens larger.
  const roomy = p.charts.some((c) => c.kind === "gantt" || (c.kind === "table" && c.columns.length > 4)) || (p.beside && p.charts.length > 1);
  const width = p.place === "message" && roomy ? 760 : PLACES[p.place];
  const unitOf = (c: ReportChart) => ("unit" in c && typeof c.unit === "string" && c.unit.trim() && c.unit !== "%" ? `单位：${c.unit.trim()}` : "");
  const said = `${p.title}${p.subtitle ?? ""}`, join = (...parts: (string | undefined)[]) => parts.filter(Boolean).join("。") || undefined;
  const panels = p.charts.map((c) => {
    const made = panel(th, c), own = said.includes("单位") ? "" : unitOf(c);
    return { ...made, sub: join(made.sub, own) };
  });
  const single = panels.length === 1 && !panels[0].heading;
  const sub = single ? join(p.subtitle?.replace(/。$/, ""), panels[0].sub) : p.subtitle;
  return figure(th, { title: p.title, sub, foot: p.note, width, beside: p.beside && p.place !== "document_half", panels: panels.map((q) => (single ? { ...q, sub: undefined } : q)) });
}

/** What a picture says, for a file name and a caption. */
export const pictureName = (p: Pick<PictureSpec, "title">) => (textWidth(p.title, 1) > 60 ? `${p.title.slice(0, 60)}…` : p.title);

/** The style a picture gets when nobody named one: by where it goes (settings → Agent → 回答方式 → 图表). */
export const styleFor = (charts: { document: ChartStyle; message: ChartStyle }, place: PictureSpec["place"]) => (place === "message" ? charts.message : charts.document);
