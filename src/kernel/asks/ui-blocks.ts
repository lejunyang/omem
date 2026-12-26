import { z } from "zod";
import { HttpError, truncate } from "../../core/util.ts";
import { CHART_STYLES, parseThemeColor } from "../charts/theme.ts";

/**
 * Component blocks (docs/v2/kernel/interactive-ui.md): what an agent puts in front of a person besides
 * text. Display components go under a reply (`show`) or above a question; input fields make a
 * question a form (`ask_user` with `fields`). The host validates them here, renders them on the web
 * (packages/plugin-sdk/blocks.ts, web/src/modules/asks/components/UiFields.vue) and falls back to text elsewhere.
 * Answers are normalized and checked here too, so an agent gets clean values whatever the client.
 */

const text = (max: number) => z.string().trim().min(1).max(max);
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,40}$/, "id 只能用字母、数字、_ 和 -，最多 40 个字符");

// ------------------------------------------------------------------ display

const markdown = z.object({ type: z.literal("markdown"), text: text(6000).describe("Markdown，可带 src:/mem: 引用") });
const heading = z.object({ type: z.literal("heading"), text: text(120) });
const table = z.object({
  type: z.literal("table"),
  title: z.string().max(120).optional(),
  columns: z.array(text(60)).min(1).max(12),
  rows: z.array(z.array(z.union([z.string().max(1000), z.number(), z.boolean(), z.null()]))).max(200),
  note: z.string().max(500).optional(),
});
const chart = z.object({
  type: z.literal("chart"),
  title: text(80),
  kind: z
    .enum(["bar", "line", "area", "hbar", "pie", "funnel"])
    .default("bar")
    .describe("bar 柱状（对比）；line 折线（趋势）；area 面积（趋势里看量）；hbar 横向条形（排行、标签长）；pie 饼图（构成，最多 8 块）；funnel 漏斗（一条流程各步剩多少，labels 是各步）"),
  labels: z.array(z.string().max(40)).min(1).max(60).describe("横轴标签（饼图是各块的名字；hbar 是每一行的名字，按要展示的顺序）"),
  series: z.array(z.object({ name: z.string().max(40), values: z.array(z.number().nullable()) })).min(1).max(4).describe("饼图和漏斗只用第一组；没有数写 null，不写 0"),
  stack: z.boolean().optional().describe("几组数据堆叠起来（bar / hbar / area），看合计和构成"),
  goal: z.number().optional().describe("目标线的值（bar / hbar / line / area）"),
  unit: z.string().max(10).optional(),
  note: z.string().max(500).optional().describe("口径、时间范围、来源"),
  highlight: z.string().max(40).optional().describe("要强调的那个横轴标签（和 labels 里的一项一样）：那一点画成实心点并写上数，单组柱子时其余变淡。不给时折线标最高点和最后一点"),
  marks: z.array(z.object({
    at: z.string().max(40).describe("labels 里的一项"), text: text(60).describe("短句，不用重复日期"),
    series: z.string().max(40).optional().describe("写了就标在这组的那个点上（首次反超、最高点）；不写是那天发生的事件（上线、公告）"),
  })).max(20).optional().describe("标注（bar / line / area）。飞书卡片里超过三处或挤不下时，宿主自动画成排好版的图片"),
  phases: z.array(z.object({ from: z.string().max(40), to: z.string().max(40), text: text(20) })).max(8).optional().describe("阶段（bar / line / area），from、to 是 labels 里的一项：灰度、全量"),
  partial: z.string().trim().max(24).optional().describe("最后一项还没过完时写截止时间（截至 12:00），不会画成暴跌"),
  style: z.enum(CHART_STYLES).optional().describe("飞书卡片里的图表风格，只在有人指定主题时写：press 报刊、lark 飞书原生（默认）、soft 柔光面板"),
  color: z.string().max(12).optional().describe("飞书卡片里的主题色，只在有人指定时写：蓝、靛、紫、玫红、红、橙、金、绿、青、墨，或 #1c5d99"),
});
export type ChartComponent = z.infer<typeof chart>;
export const metricItem = z.object({
  label: text(40),
  value: z.union([z.string().max(40), z.number()]),
  unit: z.string().max(10).optional(),
  change: z.string().max(40).optional().describe("变化，如 +12% / 比上周少 3"),
  trend: z.enum(["up", "down", "flat"]).optional().describe("变化的方向；不给时按 change 开头的 + / - / ↑ / ↓ 判断"),
  good: z.enum(["up", "down", "none"]).optional().describe("哪个方向是好事：up（默认，涨是好事）、down（成本、故障、耗时这类越少越好）、none（不分好坏）"),
  note: z.string().max(40).optional().describe("对比基准或口径，如 较上周、近 7 天"),
  spark: z.array(z.number()).min(2).max(60).optional().describe("这项指标最近的走势（按时间先后），网页上画成小折线"),
});
const metric = z.object({
  type: z.literal("metric"),
  title: z.string().max(80).optional(),
  items: z.array(metricItem).min(1).max(8),
  note: z.string().max(500).optional().describe("口径、时间范围、来源"),
});
const callout = z.object({
  type: z.literal("callout"),
  tone: z.enum(["info", "success", "warning", "danger", "neutral"]).default("info").describe("info 结论 / 说明；success 达成、通过；warning 需要关注；danger 故障、失败、严重风险；neutral 中性"),
  title: z.string().max(80).optional().describe("一句话结论"),
  text: text(2000).describe("Markdown：依据、影响或建议的下一步，短一些"),
});
const card = z.object({
  id,
  title: text(80),
  summary: z.string().max(1000).optional(),
  pros: z.array(z.string().max(200)).max(8).default([]),
  cons: z.array(z.string().max(200)).max(8).default([]),
});
const compare = z.object({ type: z.literal("compare"), title: z.string().max(120).optional(), items: z.array(card).min(2).max(6) });
const timeline = z.object({ type: z.literal("timeline"), items: z.array(z.object({ time: text(40), title: text(120), text: z.string().max(1000).optional() })).min(1).max(50) });
const tone = z.enum(["info", "success", "warning", "danger", "neutral"]);
const webUrl = z.string().max(2000).regex(/^https?:\/\//i, "只能是 http(s) 地址");
const list = z.object({
  type: z.literal("list"),
  title: z.string().max(120).optional(),
  items: z.array(z.object({
    title: text(200),
    text: z.string().max(1000).optional().describe("标题下的一两句 Markdown"),
    tag: z.string().trim().max(12).optional().describe("标题前的短标签，如 新增、要你定、通过、P1"),
    tone: tone.optional().describe("标签的颜色：info 说明、success 通过 / 完成、warning 要注意 / 要你定、danger 失败 / 严重、neutral 中性（默认）"),
    url: webUrl.optional().describe("点标题打开的地址（文档、文件、运行页）"),
  })).min(1).max(30),
}).describe("一条一行的清单：决定、发现、文件和产物、方向、待办；每条可带彩色标签和链接");
const fields = z.object({
  type: z.literal("fields"),
  items: z.array(z.object({ label: text(30), value: text(200) })).min(1).max(12),
}).describe("名字和值成对排开：状态、负责人、分支、轮次、截止时间");
const fold = z.object({
  type: z.literal("fold"),
  title: text(80),
  text: text(6000).describe("Markdown"),
  open: z.boolean().optional().describe("默认收起"),
}).describe("收起的细节：依据、完整记录、长日志，先看结论的人不用读");
/**
 * This machine and addresses only it can reach (loopback, a server started in the agent's sandbox): nobody
 * else opens them, and a card never fetches them (channels/lark-ui.ts).
 */
export const LOCAL_HOST = /^(localhost|.*\.localhost|0\.0\.0\.0|127\.\d+\.\d+\.\d+|\[?::1?\]?|\[?::ffff:(127\.[\d.]+|7f[0-9a-f]{2}:[0-9a-f]{1,4})\]?|169\.254\.\d+\.\d+|\[?fe80:.*)$/i;
export const localOnlyUrl = (url: string) => {
  try {
    return LOCAL_HOST.test(new URL(url).hostname);
  } catch {
    return false;
  }
};
const image = z.object({
  type: z.literal("image"),
  url: webUrl
    .refine((u) => !localOnlyUrl(u), "这是只有这台机器能打开的地址（127.0.0.1、localhost 之类），看的人打不开：本机生成的图改用 path 给文件路径，不要自己起 HTTP 服务")
    .optional()
    .describe("网上的图片地址（http/https，看的人能打开的）；本机生成的图用 path"),
  path: z.string().min(1).max(1000).optional().describe("本机图片文件（png / jpg / gif / webp，≤10MB）：工作区里的相对路径、$OMEM_ARTIFACTS 或 /tmp 下的文件，或这次运行的产物地址（/api/artifacts/…，make_qr 返回的）。宿主存下来，网页和飞书卡片里都能看。url 和 path 给一个"),
  alt: z.string().max(120).optional(),
  caption: z.string().max(200).optional().describe("图下的一句说明"),
});

const page = z.object({
  type: z.literal("page"),
  id: z.string().min(1).max(40).describe("ui_page 返回的 page_id"),
  version: z.number().int().min(1).optional().describe("固定显示某一版（默认最新）"),
  height: z.number().int().min(120).max(1200).optional().describe("页面里的初始高度（像素），之后按内容自动调整"),
  title: z.string().max(80).optional().describe("（宿主填）"),
});

export const viewComponent = z.discriminatedUnion("type", [markdown, heading, callout, metric, table, chart, compare, timeline, list, fields, fold, image, page]);
export type ViewComponent = z.infer<typeof viewComponent>;
export const viewSchema = z.array(viewComponent).min(1).max(40);

// ------------------------------------------------------------------ fields

const showIf = z
  .object({ field: id, equals: z.union([z.string(), z.number(), z.boolean()]).optional(), in: z.array(z.string()).max(20).optional() })
  .describe("满足条件才显示：另一个字段等于 equals，或在 in 里（多选字段含有其中之一）");
const base = { id, label: text(200), help: z.string().max(500).optional(), required: z.boolean().default(false), show_if: showIf.optional() };
const fieldSchema = z.discriminatedUnion("type", [
  z.object({ ...base, type: z.literal("text"), placeholder: z.string().max(200).optional(), default: z.string().max(4000).optional() }),
  z.object({ ...base, type: z.literal("textarea"), placeholder: z.string().max(200).optional(), default: z.string().max(4000).optional() }),
  z.object({ ...base, type: z.literal("number"), min: z.number().optional(), max: z.number().optional(), default: z.number().optional() }),
  z.object({ ...base, type: z.literal("choice"), options: z.array(text(200)).min(2).max(12), default: z.string().optional() }),
  z.object({ ...base, type: z.literal("multi"), options: z.array(text(200)).min(2).max(12), default: z.array(z.string()).optional() }),
  z.object({ ...base, type: z.literal("scale") }),
  z.object({ ...base, type: z.literal("date") }),
  z.object({ ...base, type: z.literal("datetime") }),
  z.object({ ...base, type: z.literal("toggle"), default: z.boolean().optional() }),
  z.object({ ...base, type: z.literal("pick"), items: z.array(card).min(2).max(6).describe("并排的方案卡片，选一个") }),
  z.object({
    ...base,
    type: z.literal("checklist"),
    items: z.array(z.object({ id, title: text(200), detail: z.string().max(1000).optional() })).min(1).max(50),
    choices: z.array(text(20)).min(2).max(4).default(["通过", "不通过"]).describe("每条可选的处理"),
    note: z.boolean().default(true).describe("每条能不能写备注"),
  }),
  z.object({ ...base, type: z.literal("rank"), items: z.array(z.object({ id, title: text(200), detail: z.string().max(500).optional() })).min(2).max(20).describe("要排顺序的条目，按你建议的顺序给") }),
  z.object({
    ...base,
    type: z.literal("table"),
    columns: z
      .array(z.object({ id, label: text(60), type: z.enum(["text", "number", "choice"]).default("text"), options: z.array(text(100)).max(12).optional().describe("choice 列的选项") }))
      .min(1)
      .max(8),
    rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))).max(50).default([]).describe("预先填好的行（按列 id），本人可以改、删、加"),
    max_rows: z.number().int().min(1).max(50).default(20),
  }).describe("可编辑的表格：一行一条，按列填"),
]);
/** `group`: a heading over this field and the ones after it with the same group (the host's own forms, e.g. items/today.ts; not taken from agents). */
export type UiField = z.infer<typeof fieldSchema> & { group?: string };
export const fieldsSchema = z.array(fieldSchema).min(1).max(30);
/** The kinds in a few words, for a tool list where the whole shape would be too long (kernel/tools/registry.ts Tool.brief). */
export const FIELD_TYPES = "text、textarea、number、date、datetime、toggle、scale（1–5 分）、choice 和 multi（选项写 options）、pick（并排的方案选一个，方案写 items：id、title、summary、pros、cons）、checklist（逐条处理）和 rank（排先后），条目写 items：id、title、detail、table（填几行，写 columns：id、label、type）";

/** What a question carries besides its text: a form, and what to look at while answering. */
export type AskUi = {
  fields?: UiField[];
  view?: ViewComponent[];
  submitLabel?: string;
  /** The host's own cards: what the card is about, what it belongs to, and its state as a coloured tag. */
  head?: CardHead;
  /** Shown by the card and the web in place of the question (which stays the text for agents, notifications and plain-text channels). */
  body?: string;
  /** Pages to open, as buttons under the content (the full design, the item's flow). */
  links?: { text: string; url: string }[];
  /**
   * The host's own cards: buttons beside the answer that do something else (pause the long task the question
   * belongs to). The channel carries out `action` and the question stays open (channels/lark-actions.ts); they
   * are kept out of the form that answers.
   */
  actions?: { text: string; action: string }[];
};
export type Tone = "info" | "success" | "warning" | "danger" | "neutral";
export type CardHead = { title?: string; subtitle?: string; tag?: { text: string; tone: Tone } };
/** Whether a question's `ui` has anything to keep. */
export const hasUi = (ui: AskUi | null | undefined) => !!ui && !!(ui.fields?.length || ui.view?.length || ui.head || ui.body || ui.links?.length || ui.actions?.length);

/** Check a question's fields once, when the agent hands them in. */
export function checkFields(fields: UiField[]) {
  const ids = new Set<string>();
  for (const f of fields) {
    if (ids.has(f.id)) throw new HttpError(400, `字段 id 重复：${f.id}`);
    ids.add(f.id);
    if (f.type === "number" && f.min !== undefined && f.max !== undefined && f.min > f.max) throw new HttpError(400, `字段 ${f.id} 的 min 大于 max`);
    if (f.type === "table") {
      if (new Set(f.columns.map((c) => c.id)).size !== f.columns.length) throw new HttpError(400, `字段 ${f.id} 里有重复的列 id`);
      for (const c of f.columns) if (c.type === "choice" && (c.options?.length ?? 0) < 2) throw new HttpError(400, `字段 ${f.id} 的列 ${c.id} 是 choice，至少要两个选项`);
    }
    if (f.type === "pick" || f.type === "checklist" || f.type === "rank") {
      const seen = new Set<string>();
      for (const it of f.items) {
        if (seen.has(it.id)) throw new HttpError(400, `字段 ${f.id} 里有重复的 id：${it.id}`);
        seen.add(it.id);
      }
    }
  }
  for (const f of fields) if (f.show_if && !ids.has(f.show_if.field)) throw new HttpError(400, `字段 ${f.id} 的 show_if 指向不存在的字段 ${f.show_if.field}`);
}

/** What a chart points out must be on it, and only charts along an axis of labels can point things out. */
function checkChartMarks(c: ChartComponent) {
  const extra = [c.marks?.length && "marks", c.phases?.length && "phases", c.partial && "partial"].filter(Boolean).join("、"), at = `图表“${c.title}”`;
  if (extra && !["bar", "line", "area"].includes(c.kind)) throw new HttpError(400, `${at}是 ${c.kind}，不能带 ${extra}：把要说的写进 note`);
  if (c.kind === "funnel" && c.series[0].values.some((v) => v === null || v < 0)) throw new HttpError(400, `${at}是漏斗，每一步都要有数，不能是负数`);
  for (const l of [...(c.marks ?? []).map((m) => m.at), ...(c.phases ?? []).flatMap((p) => [p.from, p.to])]) if (!c.labels.includes(l)) throw new HttpError(400, `${at}的标注写了“${l}”，labels 里没有这一项`);
  for (const p of c.phases ?? []) if (c.labels.indexOf(p.from) > c.labels.indexOf(p.to)) throw new HttpError(400, `${at}的阶段“${p.text}”起止反了`);
  for (const m of c.marks ?? []) if (m.series && !c.series.some((s) => s.name === m.series)) throw new HttpError(400, `${at}的标注“${m.text}”写了 series“${m.series}”，没有这一组`);
  if (c.color && parseThemeColor(c.color) === null) throw new HttpError(400, `${at}的主题色“${c.color}”不认识：写颜色名（蓝、青、紫……）或 #1c5d99`);
}
/** A chart's marks and phases in words, for where they are not drawn; `at` writes a label (a card shortens dates). */
export function chartMarksText(c: Pick<ChartComponent, "marks" | "phases" | "partial" | "labels">, at = (label: string) => label): string {
  const marks = (c.marks ?? []).map((m) => `${at(m.at)} ${m.series ?? ""}${m.text}`), phases = (c.phases ?? []).map((p) => `${at(p.from)}–${at(p.to)} ${p.text}`);
  return [marks.join("；"), phases.join("；"), c.partial ? `${at(c.labels.at(-1)!)} ${c.partial}` : ""].filter(Boolean).join("。");
}

/** Check a view's components (bar and line charts need one value per label). */
export function checkView(view: ViewComponent[]) {
  for (const c of view) {
    if (c.type === "chart" && c.kind !== "pie") for (const s of c.series) if (s.values.length !== c.labels.length) throw new HttpError(400, `图表“${c.title}”的“${s.name}”有 ${s.values.length} 个值，横轴有 ${c.labels.length} 个标签，要一样多`);
    if (c.type === "chart" && c.kind === "pie" && c.series[0].values.length !== c.labels.length) throw new HttpError(400, `饼图“${c.title}”的值和名字要一样多`);
    if (c.type === "chart" && c.kind === "pie" && c.labels.length > 8) throw new HttpError(400, `饼图“${c.title}”有 ${c.labels.length} 块，最多 8 块：小的并成“其他”，或改用 hbar`);
    if (c.type === "chart" && c.kind === "pie" && c.series[0].values.some((v) => (v ?? 0) < 0)) throw new HttpError(400, `饼图“${c.title}”有负数，构成不能是负的：改用 bar`);
    if (c.type === "chart" && c.highlight !== undefined && !c.labels.includes(c.highlight)) throw new HttpError(400, `图表“${c.title}”的 highlight “${c.highlight}”不在 labels 里：写成其中一项`);
    if (c.type === "chart") checkChartMarks(c);
    if (c.type === "image" && !c.url === !c.path) throw new HttpError(400, "图片的 url 和 path 给一个：网上的图给 url，本机生成的图给 path（文件路径）");
    if (c.type === "compare") {
      const ids = new Set(c.items.map((i) => i.id));
      if (ids.size !== c.items.length) throw new HttpError(400, "方案对比里有重复的 id");
    }
  }
}

// ------------------------------------------------------------------ answers

type Row = Record<string, string | number | null>;
type Value = string | number | boolean | string[] | Record<string, { choice: string; note?: string }> | Row[];
const empty = (v: unknown) => v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length) || (typeof v === "object" && !Array.isArray(v) && !Object.keys(v as object).length);

export function visible(f: UiField, values: Record<string, unknown>) {
  if (!f.show_if) return true;
  const v = values[f.show_if.field];
  const list = Array.isArray(v) ? v.map(String) : v === undefined || v === null ? [] : [String(v)];
  if (f.show_if.in) return f.show_if.in.some((x) => list.includes(x));
  if (f.show_if.equals !== undefined) return list.includes(String(f.show_if.equals));
  return !empty(v);
}

function normalize(f: UiField, v: unknown): { value?: Value; error?: string } {
  if (empty(v)) return {};
  switch (f.type) {
    case "text":
    case "textarea": {
      const s = String(v).trim();
      return s ? { value: s.slice(0, f.type === "text" ? 1000 : 8000) } : {};
    }
    case "number": {
      const n = typeof v === "number" ? v : Number(String(v).trim());
      if (!Number.isFinite(n)) return { error: "要填数字" };
      if (f.min !== undefined && n < f.min) return { error: `不能小于 ${f.min}` };
      if (f.max !== undefined && n > f.max) return { error: `不能大于 ${f.max}` };
      return { value: n };
    }
    case "choice":
      return typeof v === "string" && f.options.includes(v) ? { value: v } : { error: "不在选项里" };
    case "multi": {
      const list = Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
      const bad = list.filter((x) => !f.options.includes(x));
      return bad.length ? { error: `不在选项里：${bad.join("、")}` } : list.length ? { value: f.options.filter((o) => list.includes(o)) } : {};
    }
    case "scale": {
      const n = Number(v);
      return Number.isInteger(n) && n >= 1 && n <= 5 ? { value: n } : { error: "要选 1–5" };
    }
    case "date":
      return typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) ? { value: v } : { error: "日期格式是 2026-01-31" };
    case "datetime": {
      const t = typeof v === "string" ? Date.parse(v) : NaN;
      return Number.isNaN(t) ? { error: "不是有效的时间" } : { value: new Date(t).toISOString() };
    }
    case "toggle":
      return typeof v === "boolean" ? { value: v } : v === "true" || v === "false" ? { value: v === "true" } : { error: "要选是或否" };
    case "pick":
      return typeof v === "string" && f.items.some((i) => i.id === v) ? { value: v } : { error: "没有这个方案" };
    case "rank": {
      const ids = f.items.map((i) => i.id);
      const list = Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
      if (list.length !== ids.length || new Set(list).size !== ids.length || list.some((x) => !ids.includes(x))) return { error: "要把每一条都排进去，各一次" };
      return { value: list };
    }
    case "table": {
      if (!Array.isArray(v)) return { error: "格式不对" };
      const rows: Row[] = [];
      for (const [i, raw] of v.entries()) {
        if (!raw || typeof raw !== "object") return { error: `第 ${i + 1} 行格式不对` };
        const row: Row = {};
        for (const c of f.columns) {
          const cell = (raw as Record<string, unknown>)[c.id];
          if (cell === undefined || cell === null || cell === "") {
            row[c.id] = null;
            continue;
          }
          if (c.type === "number") {
            const n = typeof cell === "number" ? cell : Number(String(cell).trim());
            if (!Number.isFinite(n)) return { error: `第 ${i + 1} 行的“${c.label}”要填数字` };
            row[c.id] = n;
          } else if (c.type === "choice") {
            if (typeof cell !== "string" || !(c.options ?? []).includes(cell)) return { error: `第 ${i + 1} 行的“${c.label}”不在选项里` };
            row[c.id] = cell;
          } else row[c.id] = String(cell).trim().slice(0, 1000);
        }
        // A row left empty is dropped.
        if (Object.values(row).some((x) => x !== null)) rows.push(row);
      }
      if (rows.length > f.max_rows) return { error: `最多 ${f.max_rows} 行` };
      return rows.length ? { value: rows } : {};
    }
    case "checklist": {
      if (typeof v !== "object" || Array.isArray(v)) return { error: "格式不对" };
      const out: Record<string, { choice: string; note?: string }> = {};
      for (const it of f.items) {
        const e = (v as Record<string, unknown>)[it.id] as { choice?: unknown; note?: unknown } | undefined;
        if (!e || typeof e !== "object" || e.choice === undefined || e.choice === null || e.choice === "") continue;
        if (typeof e.choice !== "string" || !f.choices.includes(e.choice)) return { error: `“${it.title}”的处理不在选项里` };
        const note = f.note && typeof e.note === "string" && e.note.trim() ? e.note.trim().slice(0, 2000) : undefined;
        out[it.id] = note ? { choice: e.choice, note } : { choice: e.choice };
      }
      return Object.keys(out).length ? { value: out } : {};
    }
  }
}

/**
 * The person's answers, checked: hidden fields drop out, every value is in range, required ones
 * are there (a checklist needs every item). Throws a 400 that lists what is wrong.
 */
export function normalizeAnswers(fields: UiField[], raw: Record<string, unknown>): Record<string, Value> {
  const values: Record<string, Value> = {};
  const problems: string[] = [];
  const missing: string[] = [];
  // Conditions read values in order, so a field may only depend on what is above it (or anywhere, with the raw value).
  for (const f of fields) {
    if (!visible(f, { ...raw, ...values })) continue;
    const r = normalize(f, raw[f.id]);
    if (r.error) problems.push(`${f.label}：${r.error}`);
    else if (r.value !== undefined) values[f.id] = r.value;
    const v = values[f.id];
    if (f.required && (v === undefined || (f.type === "checklist" && Object.keys(v as object).length < f.items.length))) missing.push(f.label);
  }
  if (problems.length) throw new HttpError(400, problems.join("；"));
  if (missing.length) throw new HttpError(400, `还没填：${missing.join("、")}`);
  return values;
}

function shown(f: UiField, v: Value | undefined): string {
  if (v === undefined) return "（没填）";
  switch (f.type) {
    case "multi":
      return (v as string[]).join("、");
    case "toggle":
      return v ? "是" : "否";
    case "scale":
      return `${v} / 5`;
    case "datetime":
      return new Date(v as string).toLocaleString("zh-CN", { hour12: false });
    case "pick": {
      const it = f.items.find((i) => i.id === v);
      return it ? `${it.title}（${it.id}）` : String(v);
    }
    case "rank":
      return (v as string[]).map((id, i) => `\n  ${i + 1}. ${f.items.find((x) => x.id === id)?.title ?? id}`).join("");
    case "table":
      return (v as Row[]).map((r, i) => `\n  - 第 ${i + 1} 行：${f.columns.map((c) => `${c.label} ${r[c.id] ?? "（空）"}`).join("，")}`).join("");
    case "checklist": {
      const m = v as Record<string, { choice: string; note?: string }>;
      return f.items.map((it) => `\n  - ${it.title}：${m[it.id] ? `${m[it.id].choice}${m[it.id].note ? `（${m[it.id].note}）` : ""}` : "（没处理）"}`).join("");
    }
    default:
      return String(v);
  }
}

/** The answers as lines an agent (or a chat) reads. */
export function summarizeAnswers(fields: UiField[], values: Record<string, Value>) {
  return fields.filter((f) => visible(f, values)).map((f) => `- ${f.label}：${shown(f, values[f.id])}`).join("\n");
}

// ------------------------------------------------------------------ text fallback

const cell = (v: unknown) => (v === null || v === undefined ? "" : String(v).replace(/\|/g, "\\|").replace(/\n/g, " "));

type MetricItem = z.infer<typeof metricItem>;

/** Which way a metric moved: as given, else read off the start of its change (+12%, ↓3, -0.4pct). */
export function metricTrend(m: Pick<MetricItem, "trend" | "change">): "up" | "down" | "flat" | null {
  if (m.trend) return m.trend;
  const c = m.change?.trim();
  if (!c) return null;
  if (/^[+＋↑▲]/.test(c)) return /^[+＋]\s*0+(\.0+)?(?![\d.])/.test(c) ? "flat" : "up";
  if (/^[-−–↓▼]/.test(c)) return /^[-−–]\s*0+(\.0+)?(?![\d.])/.test(c) ? "flat" : "down";
  if (/^(持平|不变|0+(\.0+)?%?$)/.test(c)) return "flat";
  return null;
}

/** Whether that move is good news (green), bad news (red) or neither (grey). */
export function metricTone(m: Pick<MetricItem, "trend" | "change" | "good">): "good" | "bad" | "neutral" | null {
  const t = metricTrend(m);
  if (!t) return null;
  if (t === "flat" || m.good === "none") return "neutral";
  return t === (m.good ?? "up") ? "good" : "bad";
}

const ARROW = { up: "↑", down: "↓", flat: "→" } as const;
/** A change with its arrow (unless it already starts with one), so the direction never rests on colour alone. */
export function changeText(m: Pick<MetricItem, "trend" | "change">) {
  const t = metricTrend(m);
  if (!m.change) return "";
  return t && !/^[↑↓→▲▼]/.test(m.change.trim()) ? `${ARROW[t]} ${m.change.trim()}` : m.change.trim();
}

const CALLOUT_LABEL = { info: "", success: "✓ ", warning: "⚠ ", danger: "⚠ ", neutral: "" } as const;

/** A view as Markdown, for channels that cannot draw it (Feishu text, notifications). */
export function viewText(view: ViewComponent[]): string {
  const out: string[] = [];
  for (const c of view) {
    switch (c.type) {
      case "markdown":
        out.push(c.text);
        break;
      case "heading":
        out.push(`**${c.text}**`);
        break;
      case "callout":
        out.push([c.title ? `**${CALLOUT_LABEL[c.tone]}${c.title}**` : "", c.title ? c.text : `${CALLOUT_LABEL[c.tone]}${c.text}`].filter(Boolean).join("\n"));
        break;
      case "table":
        out.push([c.title ? `**${c.title}**` : "", `| ${c.columns.map(cell).join(" | ")} |`, `| ${c.columns.map(() => ":---").join(" | ")} |`, ...c.rows.slice(0, 30).map((r) => `| ${c.columns.map((_, i) => cell(r[i])).join(" | ")} |`), c.rows.length > 30 ? `（共 ${c.rows.length} 行，只列前 30 行）` : "", c.note ?? ""].filter(Boolean).join("\n"));
        break;
      case "chart": {
        const series = c.kind === "pie" || c.kind === "funnel" ? c.series.slice(0, 1) : c.series, marks = chartMarksText(c);
        out.push([`**${c.title}**${c.unit ? `（${c.unit}）` : ""}`, ...c.labels.map((l, i) => `- ${l === c.highlight ? `**${l}**` : l}：${series.map((s) => `${series.length > 1 ? `${s.name} ` : ""}${s.values[i]}`).join("，")}`), c.goal !== undefined && c.kind !== "pie" ? `- 目标：${c.goal}` : "", marks ? `- 标注：${marks}` : "", c.note ?? ""].filter(Boolean).join("\n"));
        break;
      }
      case "metric":
        out.push([c.title ? `**${c.title}**` : "", ...c.items.map((m) => `- ${m.label}：${m.value}${m.unit ?? ""}${m.change ? `（${[m.note, changeText(m)].filter(Boolean).join(" ")}）` : m.note ? `（${m.note}）` : ""}`), c.note ?? ""].filter(Boolean).join("\n"));
        break;
      case "compare":
        out.push([c.title ? `**${c.title}**` : "", ...c.items.map(cardText)].filter(Boolean).join("\n"));
        break;
      case "timeline":
        out.push(c.items.map((i) => `- ${i.time} ${i.title}${i.text ? `：${i.text}` : ""}`).join("\n"));
        break;
      case "list":
        out.push([c.title ? `**${c.title}**` : "", ...c.items.map((i) => `- ${i.tag ? `[${i.tag}] ` : ""}${i.url ? `[${i.title}](${i.url})` : i.title}${i.text ? `：${i.text.replace(/\n+/g, " ")}` : ""}`)].filter(Boolean).join("\n"));
        break;
      case "fields":
        out.push(c.items.map((f) => `${f.label}：${f.value}`).join("\n"));
        break;
      case "fold":
        out.push(`**${c.title}**\n${c.text}`);
        break;
      case "image": {
        const what = `图片${c.caption ? `：${c.caption}` : c.alt ? `：${c.alt}` : ""}`;
        // A stored file (/api/files/…) opens only on omem's own pages.
        out.push(c.url && /^https?:\/\//i.test(c.url) ? `[${what}](${c.url})` : `（${what}，在网页上看）`);
        break;
      }
      case "page":
        out.push(`交互页“${c.title || c.id}”：在网页上打开才能操作`);
        break;
    }
  }
  return truncate(out.join("\n\n"), 6000);
}

const cardText = (i: z.infer<typeof card>) => [`- **${i.title}**（${i.id}）${i.summary ? `：${i.summary}` : ""}`, ...i.pros.map((p) => `  - 优点：${p}`), ...i.cons.map((p) => `  - 代价：${p}`)].join("\n");

/** A question's form as text, for channels that cannot draw it. */
export function fieldsText(fields: UiField[]) {
  return fields
    .map((f) => {
      const req = f.required ? "（必填）" : "";
      if (f.type === "choice" || f.type === "multi") return `- ${f.label}${req}：${f.options.join(" / ")}`;
      if (f.type === "pick") return [`- ${f.label}${req}：`, ...f.items.map(cardText).map((l) => `  ${l}`)].join("\n");
      if (f.type === "checklist") return [`- ${f.label}${req}：逐条选 ${f.choices.join(" / ")}`, ...f.items.map((i) => `  - ${i.title}`)].join("\n");
      if (f.type === "rank") return [`- ${f.label}${req}：排个顺序`, ...f.items.map((i, n) => `  ${n + 1}. ${i.title}`)].join("\n");
      if (f.type === "table") return `- ${f.label}${req}：一行一条，列是 ${f.columns.map((c) => c.label).join("、")}`;
      return `- ${f.label}${req}`;
    })
    .join("\n");
}

/** What a card keeps of an option. The cut never ends in a space, so the text written back still matches. */
export const OPTION_LABEL_MAX = 40;
