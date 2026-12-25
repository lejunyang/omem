import type { App } from "../../../../core/app.ts";
import { truncate } from "../../../../core/util.ts";
import { readFileSync } from "node:fs";
import { changeText, LOCAL_HOST, metricTone, viewText, type Tone, type ViewComponent } from "../../../../kernel/asks/ui-blocks.ts";
import type { CiteOptions } from "../../../../kernel/channels/citations.ts";
import { linkedText, linkTable, plainLabel, resolveView } from "./card-links.ts";
import { botOfChannel } from "../bot-context.ts";
import { cardText, larkClientFor, type CardBlock, type Target } from "../messages/lark-send.ts";
import { one } from "../../../../core/db.ts";

/**
 * Display components in a Feishu card (docs/v2/kernel/interactive-ui.md, “卡片里直接画”), drawn with the
 * card's own elements in one quiet style (docs/v2/adapters/lark-cards.md): metrics as tiles on a light grey
 * surface, a conclusion or risk on the same grey with a coloured icon, options side by side, tables
 * with a grey header, charts (VChart) in the same series colours as the web. Colour only marks values and
 * states, always with an arrow, icon or word beside it. A card takes at most five tables and five
 * charts; any beyond that are written out as text.
 */
const MAX_PER_CARD = 5;

/**
 * Series colours, in this order, so a series has the same colour here as on the web: the light values
 * of `--chart-1`…`--chart-8` in web/src/styles.css (a card has no CSS variables; test/kernel/asks/ui-blocks.test.ts
 * checks the two stay the same). Mid-tones, so they also read on a dark card.
 */
export const SERIES = ["#2e6a48", "#c4922c", "#3f66a3", "#c27650", "#1f7480", "#9a7cb5", "#7a8b3a", "#a3506f"];
/** One series is the blue of `--chart-seq-3`; the highlighted label takes `--chart-accent` (light values). */
export const SEQ = "#4a6aab";
export const ACCENT = "#d9481f";
/** Hairline grid, baseline and small labels, as `--chart-grid`, `--chart-axis` and `--muted` (light). */
const GRID = "#e8e5dd";
const AXIS = "#c6c1b6";
const MUTED = "#7a7f88";
/** The reference line of a goal: dashed, in the secondary ink. */
const GOAL = "#4b5059";

/**
 * Callout tones: every callout sits on the same light grey, only its icon is coloured; the card header
 * takes colour from the first callout only when it asks for attention (warning, danger) and is plain
 * otherwise: in Feishu's card guidelines a grey header means expired, and a private chat should not
 * have every card highlighted.
 */
const TONE = {
  info: { icon: "info_filled", color: "blue", header: "default" },
  success: { icon: "succeed_filled", color: "green", header: "default" },
  warning: { icon: "warning_filled", color: "orange", header: "orange" },
  danger: { icon: "error_filled", color: "red", header: "red" },
  neutral: { icon: "info_filled", color: "grey", header: "default" },
} as const;

const isNum = (v: unknown) => typeof v === "number" || (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)));
const grey = (s: string) => `<font color='grey'>${s}</font>`;
const md = (content: string, more: Record<string, unknown> = {}) => ({ tag: "markdown", content, text_align: "left", ...more });

/** A short section title above a block (a table's, a chart's, a group of metrics'). */
function caption(title: string, unit?: string): CardBlock {
  return { element: md(`**${linkedText(title)}**${unit ? ` ${grey(`（${linkedText(unit)}）`)}` : ""}`, { margin: "8px 0px 0px 0px" }) };
}

function table(c: Extract<ViewComponent, { type: "table" }>): Record<string, unknown> {
  const numeric = c.columns.map((_, i) => c.rows.length > 0 && c.rows.every((r) => r[i] === null || r[i] === undefined || r[i] === "" || isNum(r[i])));
  // As many decimals as the column's values carry (up to 4), thousands separated.
  const decimals = c.columns.map((_, i) => (numeric[i] ? Math.min(4, Math.max(0, ...c.rows.map((r) => (r[i] === null || r[i] === undefined || r[i] === "" ? 0 : (String(Number(r[i])).split(".")[1] ?? "").length)))) : 0));
  return {
    tag: "table",
    page_size: Math.max(1, Math.min(10, c.rows.length)),
    row_height: "auto",
    ...(c.columns.length > 4 ? { freeze_first_column: true } : {}),
    header_style: { text_align: "left", background_style: "grey", bold: true },
    columns: c.columns.map((name, i) => ({
      name: `c${i}`,
      display_name: name,
      data_type: numeric[i] ? "number" : "text",
      ...(numeric[i] ? { horizontal_align: "right", format: { precision: decimals[i], separator: true } } : {}),
    })),
    rows: c.rows.map((r) => Object.fromEntries(c.columns.map((_, i) => [`c${i}`, r[i] === null || r[i] === undefined || r[i] === "" ? (numeric[i] ? null : "") : numeric[i] ? Number(r[i]) : String(r[i])]))),
    margin: "4px 0px 0px 0px",
  };
}

/**
 * A VChart spec for one chart, in the web's colours (packages/plugin-sdk/charts.ts) as far as a card
 * goes: the categorical slots for several series and the blue for one, thin marks, straight lines, a
 * hairline grid on the value axis only and no axis line or ticks there, small grey labels, a dotted
 * goal line, values on the marks when there are few, a thin ring for shares. VChart cannot draw the
 * web's shapes (columns as rungs, rows as ticks, the dial of a hundred ticks, hairline areas) or the
 * entrance; nor names at the line ends, a written peak or the accent on one label: those fall back
 * to the legend and the labels.
 */
export function chartSpec(c: Extract<ViewComponent, { type: "chart" }>): Record<string, unknown> {
  const small = { fontSize: 10, fill: MUTED };
  if (c.kind === "pie") {
    const s = c.series[0];
    const parts = s.values.map((v) => Math.max(0, v ?? 0)), total = parts.reduce((a, b) => a + b, 0) || 1;
    // The share rides in the name, so the legend and the labels both carry it.
    const values = c.labels.map((l, i) => ({ type: `${l} ${Math.round((parts[i] / total) * 100)}%`, value: s.values[i] ?? 0 }));
    return {
      type: "pie", data: { values }, valueField: "value", categoryField: "type", color: SERIES,
      outerRadius: 0.8, innerRadius: 0.64, padAngle: 0.6, pie: { style: { stroke: "#ffffff", lineWidth: 1 } },
      label: { visible: true, style: { fontSize: 11 } }, legends: { visible: true, orient: "right" },
    };
  }
  const several = c.series.length > 1;
  const stack = several && !!c.stack && c.kind !== "line";
  const horizontal = c.kind === "hbar";
  // A null value stays null: VChart breaks the line there and draws no column.
  const values = c.series.flatMap((s) => c.labels.map((l, i) => ({ x: l, s: s.name, v: s.values[i] })));
  const points = c.labels.length * (stack ? 1 : c.series.length);
  const labelled = points <= 12;
  const valueAxis = { orient: horizontal ? "bottom" : "left", grid: { visible: true, style: { stroke: GRID, lineWidth: 1, lineDash: [] } }, domainLine: { visible: false }, tick: { visible: false }, label: { style: small } };
  const labelAxis = { orient: horizontal ? "left" : "bottom", grid: { visible: false }, domainLine: { visible: true, style: { stroke: AXIS, lineWidth: 1 } }, tick: { visible: false }, label: { style: { ...small, fontSize: horizontal ? 12 : 10 } } };
  const base: Record<string, unknown> = {
    data: { values }, color: several ? SERIES : [SEQ], axes: [valueAxis, labelAxis],
    legends: { visible: several, orient: c.kind === "line" ? "top" : "bottom", item: { label: { style: { fontSize: 11 } } } },
  };
  if (several) base.seriesField = "s";
  if (c.goal !== undefined) {
    base.markLine = [{ [horizontal ? "x" : "y"]: c.goal, line: { style: { stroke: GOAL, lineWidth: 1, lineDash: [2, 3] } }, label: { visible: true, text: `目标 ${c.goal}`, position: "insideEndTop", labelBackground: { visible: false }, style: small } }];
  }
  if (c.kind === "line" || c.kind === "area") {
    // Straight from point to point, as on the web; a single line keeps a small dot per point.
    const line = { style: { lineWidth: several ? 1.75 : 1.5, curveType: "monotone" } };
    return {
      ...base,
      type: c.kind,
      xField: "x",
      yField: "v",
      ...(c.kind === "area" ? { stack, area: { style: { fillOpacity: stack ? 0.5 : several ? 0.07 : 0.12 } } } : {}),
      line,
      point: c.kind === "line" && !several && c.labels.length <= 45 ? { style: { size: c.labels.length <= 14 ? 5 : 4 } } : { visible: false },
      ...(labelled && !several ? { label: { visible: true, style: { fontSize: 11 } } } : {}),
    };
  }
  const nonNegative = c.series.every((s) => s.values.every((v) => (v ?? 0) >= 0));
  // Slightly rounded at the data end, square at the baseline; stacked segments stay square.
  const radius = stack || !nonNegative ? 0 : horizontal ? [0, 2, 2, 0] : [2, 2, 0, 0];
  const grouped = several && !stack ? ["x", "s"] : "x";
  return {
    ...base,
    type: "bar",
    ...(horizontal ? { direction: "horizontal", xField: "v", yField: grouped } : { xField: grouped, yField: "v" }),
    ...(stack ? { stack: true } : {}),
    barMaxWidth: horizontal ? 10 : several && !stack ? 12 : 20,
    ...(several && !stack ? { barGapInGroup: 2 } : {}),
    bar: { style: { cornerRadius: radius } },
    ...(labelled ? { label: { visible: true, position: stack ? "inside" : horizontal ? "right" : "top", style: { fontSize: 11 } } } : {}),
  };
}

function chart(c: Extract<ViewComponent, { type: "chart" }>): Record<string, unknown> {
  // An hbar grows with its rows; the others keep the card's usual proportions.
  const tall = c.kind === "hbar" ? (c.labels.length * Math.max(1, c.stack ? 1 : c.series.length) > 8 ? "1:1" : "4:3") : c.kind === "pie" ? "4:3" : undefined;
  return { tag: "chart", chart_spec: chartSpec(c), ...(tall ? { aspect_ratio: tall } : {}), preview: true, margin: "0px 0px 0px 0px" };
}

/** Value size by length, so a long figure still fits a third of a phone. */
const valueSize = (s: string) => (s.length <= 6 ? "heading-1" : s.length <= 10 ? "heading-2" : "heading-3");

/** Metric tiles: label, the figure, its change (arrow and colour by whether that way is good) and basis. */
function metrics(c: Extract<ViewComponent, { type: "metric" }>): CardBlock[] {
  const out: CardBlock[] = [];
  if (c.title) out.push(caption(c.title));
  const n = c.items.length;
  const perRow = n <= 3 ? n : n === 4 ? 2 : 3;
  for (let i = 0; i < n; i += perRow) {
    const row = c.items.slice(i, i + perRow);
    out.push({
      element: {
        tag: "column_set",
        flex_mode: row.length === 2 ? "bisect" : "stretch",
        horizontal_spacing: "8px",
        margin: i ? "0px 0px 0px 0px" : "4px 0px 0px 0px",
        columns: row.map((m) => {
          const value = `${m.value}`;
          const tone = metricTone(m);
          const change = m.change ? `<font color='${tone === "good" ? "green" : tone === "bad" ? "red" : "grey"}'>${linkedText(changeText(m))}</font>` : "";
          const foot = [change, m.note ? grey(linkedText(m.note)) : ""].filter(Boolean).join(" ");
          return {
            tag: "column",
            width: "weighted",
            weight: 1,
            background_style: "grey-50",
            padding: "12px 12px 12px 12px",
            vertical_spacing: "2px",
            vertical_align: "top",
            elements: [
              md(grey(linkedText(m.label)), { text_size: "notation" }),
              md(`**${linkedText(value)}**${m.unit ? ` ${grey(linkedText(m.unit.trim()))}` : ""}`, { text_size: valueSize(value + (m.unit ?? "")) }),
              ...(foot ? [md(foot, { text_size: "notation" })] : []),
            ],
          };
        }),
      },
    });
  }
  if (c.note) out.push({ note: linkedText(c.note) });
  return out;
}

function callout(c: Extract<ViewComponent, { type: "callout" }>): CardBlock {
  const t = TONE[c.tone];
  const text = c.text;
  return {
    element: {
      tag: "interactive_container",
      behaviors: [],
      width: "fill",
      height: "auto",
      corner_radius: "8px",
      has_border: false,
      background_style: "grey-50",
      padding: "10px 12px 10px 12px",
      vertical_spacing: "4px",
      margin: "4px 0px 0px 0px",
      elements: c.title
        ? [md(`**${linkedText(c.title)}**`, { icon: { tag: "standard_icon", token: t.icon, color: t.color } }), md(text)]
        : [md(text, { icon: { tag: "standard_icon", token: t.icon, color: t.color } })],
    },
  };
}

/** Options side by side (two or three to a row), each on a light surface: what it is, what speaks for it, what it costs. */
function compare(c: Extract<ViewComponent, { type: "compare" }>): CardBlock[] {
  const out: CardBlock[] = [];
  if (c.title) out.push(caption(c.title));
  const perRow = c.items.length === 4 ? 2 : Math.min(3, c.items.length);
  for (let i = 0; i < c.items.length; i += perRow) {
    out.push({
      element: {
        tag: "column_set",
        flex_mode: "stretch",
        horizontal_spacing: "8px",
        margin: "4px 0px 0px 0px",
        columns: c.items.slice(i, i + perRow).map((it) => ({
          tag: "column",
          width: "weighted",
          weight: 1,
          background_style: "grey-50",
          padding: "12px 12px 12px 12px",
          vertical_spacing: "4px",
          vertical_align: "top",
          elements: [
            md(`**${linkedText(it.title)}**`),
            ...(it.summary ? [md(linkedText(it.summary), { text_size: "notation" })] : []),
            ...(it.pros.length ? [md(it.pros.map((p) => `<font color='green'>＋</font> ${linkedText(p)}`).join("\n"), { text_size: "notation" })] : []),
            ...(it.cons.length ? [md(it.cons.map((p) => `<font color='red'>－</font> ${linkedText(p)}`).join("\n"), { text_size: "notation" })] : []),
          ],
        })),
      },
    });
  }
  return out;
}

/** Feishu's `text_tag` colours inside card Markdown, by tone. */
const TAG: Record<Tone, string> = { info: "blue", success: "green", warning: "orange", danger: "red", neutral: "neutral" };
const tagMd = (text: string, tone: Tone = "neutral") => `<text_tag color='${TAG[tone]}'>${linkedText(text.slice(0, 12))}</text_tag>`;

/**
 * Entries one under another: the tag, then the title in bold (a link when it opens somewhere), the
 * line under it in grey. Short entries share one Markdown element; entries with a line each take one,
 * on hairlines, so they read as separate items on a phone.
 */
function list(c: Extract<ViewComponent, { type: "list" }>): CardBlock[] {
  const line = (i: (typeof c.items)[number]) => {
    const title = `**${i.url ? `[${cardText(plainLabel(i.title))}](${i.url})` : linkedText(i.title)}**`;
    return `${i.tag ? `${tagMd(i.tag, i.tone)} ` : ""}${title}`;
  };
  const out: CardBlock[] = c.title ? [caption(c.title)] : [];
  if (!c.items.some((i) => i.text)) return [...out, { element: md(c.items.map(line).join("\n")) }];
  c.items.forEach((i, n) => {
    const text = i.text ? `\n${grey(i.text)}` : "";
    out.push({ element: md(`${line(i)}${text}`, n ? { margin: "4px 0px 0px 0px" } : {}) });
  });
  return out;
}

const IMAGE_MAX = 10 * 1024 * 1024;
/** A view's image in a card: its `img_key`, or why it could not be uploaded. */
export type CardImage = { key: string } | { error: string };
/** A file the host stored for a view (agents/tools.ts `show` with `path`), served on omem's own pages. */
export const STORED_IMAGE = /^\/api\/files\/([a-f0-9]{16}\.[a-z0-9]+)$/;

/**
 * Each image a view shows, uploaded with the bot that will post the card: a web address is fetched
 * (never this machine's own addresses, whose API trusts local requests), a file the host stored is read
 * from disk (`app`). A failure keeps its reason, which the card says in place of the picture.
 */
export async function cardImages(view: ViewComponent[], bot?: string | null, app?: App): Promise<Map<string, CardImage>> {
  const out = new Map<string, CardImage>();
  for (const c of view) {
    if (c.type !== "image" || !c.url || out.has(c.url)) continue;
    try {
      out.set(c.url, { key: await uploadImage(c.url, bot, app) });
    } catch (e) {
      out.set(c.url, { error: truncate((e as Error).message || "上传失败", 80) });
    }
  }
  return out;
}

async function uploadImage(url: string, bot?: string | null, app?: App): Promise<string> {
  let image: Buffer;
  const stored = STORED_IMAGE.exec(url);
  if (stored) {
    const { storedPath } = await import("../../../../kernel/db/stored-files.ts");
    const file = app ? await storedPath(app, stored[1]) : null;
    if (!file) throw new Error("图片文件不见了");
    image = readFileSync(file);
  } else {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw new Error("地址不对");
    }
    if (!/^https?:$/.test(u.protocol)) throw new Error("地址不是 http(s)");
    if (LOCAL_HOST.test(u.hostname)) throw new Error("地址只有生成它的那台机器能打开");
    const res = await fetch(u, { redirect: "error", signal: AbortSignal.timeout(15_000) }).catch((e: Error) => {
      throw new Error(e.name === "TimeoutError" ? "下载超时" : `下载失败：${e.message}`);
    });
    if (!res.ok) throw new Error(`下载失败（HTTP ${res.status}）`);
    if (!/^image\//.test(res.headers.get("content-type") ?? "")) throw new Error("地址打开的不是图片");
    if (Number(res.headers.get("content-length") ?? 0) > IMAGE_MAX) throw new Error("图片超过 10MB");
    image = Buffer.from(await res.arrayBuffer());
  }
  if (image.length > IMAGE_MAX) throw new Error("图片超过 10MB");
  let d: any;
  try {
    d = await larkClientFor(bot).im.image.create({ data: { image_type: "message", image } });
  } catch (e) {
    throw new Error(`上传到飞书失败：${(e as Error).message}`);
  }
  const key = (d?.image_key ?? d?.data?.image_key ?? null) as string | null;
  if (!key) throw new Error(`上传到飞书失败${d?.msg ? `：${d.msg}` : ""}`);
  return key;
}

/**
 * Images are uploaded before the card is built (`cardImages`), since a card shows only `img_key`s;
 * one that could not be uploaded says so and why, without an address nobody can open.
 */
function image(c: Extract<ViewComponent, { type: "image" }>, keys?: Map<string, CardImage>): CardBlock[] {
  const got = c.url ? keys?.get(c.url) : undefined;
  if (got && "key" in got) return [{ image: got.key, alt: c.alt ?? (c.caption && plainLabel(c.caption)) }, ...(c.caption ? [{ note: linkedText(c.caption) }] : [])];
  const error = got && "error" in got ? got.error : null;
  const what = c.caption ?? c.alt;
  // A web address others can open stays a link, unless it could not even be downloaded.
  let open = false;
  try {
    open = !!c.url && /^https?:$/.test(new URL(c.url).protocol) && !LOCAL_HOST.test(new URL(c.url).hostname) && !error?.startsWith("下载");
  } catch { /* not an address */ }
  const label = open ? `[${cardText(plainLabel(what ?? "看图片"))}](${c.url})` : what ? linkedText(what) : "";
  return [{ markdown: `${grey(`图片没传上来${error ? `（${cardText(error)}）` : ""}`)}${label ? `\n${label}` : ""}` }];
}

/** Decide what the card can show before resolving references. Hidden cells must not join a share. */
function visibleComponents(view: ViewComponent[], linked?: boolean) {
  let tables = 0, charts = 0;
  const shown: ViewComponent[] = [];
  for (const c of view) {
    if (c.type === "page" && linked) continue;
    if (c.type === "markdown" || c.type === "page" || (c.type === "table" && ++tables > MAX_PER_CARD) || (c.type === "chart" && ++charts > MAX_PER_CARD)) {
      shown.push({ type: "markdown", text: truncate(viewText([c]), 3000) });
    } else if (c.type === "table") {
      shown.push({ ...c, rows: c.rows.map(row => row.slice(0, c.columns.length)) });
    } else if (c.type === "list") {
      shown.push({ ...c, items: c.items.map(i => i.url ? { ...i, title: plainLabel(i.title) } : i) });
    } else shown.push(c);
  }
  return shown;
}

/**
 * A view's components as card blocks. A card cannot run an interactive page: with a link to open
 * (`linked`, the caller adds the button) the page is left out, otherwise it is named in a line.
 * `images`: the `img_key` of each image's address (`cardImages`).
 */
export async function viewCardBlocks(app: App, view: ViewComponent[], opts: { linked?: boolean; images?: Map<string, CardImage>; cite?: CiteOptions } = {}): Promise<CardBlock[]> {
  const out: CardBlock[] = [];
  for (const c of await resolveView(app, visibleComponents(view, opts.linked), opts.cite ?? {})) {
    if (c.type === "table") {
      if (c.title) out.push(caption(c.title));
      out.push({ element: linkTable(table(c)) });
      if (c.note) out.push({ note: linkedText(c.note) });
    } else if (c.type === "chart") {
      out.push(caption(c.title, c.unit));
      out.push({ element: chart(c) });
      if (c.note) out.push({ note: linkedText(c.note) });
    } else if (c.type === "metric") out.push(...metrics(c));
    else if (c.type === "callout") out.push(callout(c));
    else if (c.type === "compare") out.push(...compare(c));
    else if (c.type === "heading") out.push({ element: md(`**${linkedText(c.text)}**`, { text_size: "heading", margin: "8px 0px 0px 0px" }) });
    else if (c.type === "timeline")
      out.push({ markdown: c.items.map((i) => `${grey(linkedText(i.time))}　**${linkedText(i.title)}**${i.text ? `\n${linkedText(i.text)}` : ""}`).join("\n") });
    else if (c.type === "list") out.push(...list(c));
    else if (c.type === "fields") out.push({ fields: c.items.map((f) => ({ label: linkedText(f.label), value: linkedText(f.value) })) });
    else if (c.type === "fold") out.push({ fold: { title: linkedText(c.title), markdown: c.text, open: c.open } });
    else if (c.type === "image") out.push(...image(c, opts.images));
    else if (c.type === "markdown") out.push({ markdown: c.text });
  }
  return out;
}

/**
 * Whether a card shows all of a view as the web would (`images`: from `cardImages`): no interactive page,
 * no tables or charts beyond what a card takes, no long Markdown cut short, every image uploaded. Then a
 * link to the web page has nothing more to show.
 */
export function viewFullyDrawn(view: ViewComponent[], images?: Map<string, CardImage>): boolean {
  let tables = 0, charts = 0;
  for (const c of view) {
    if (c.type === "page") return false;
    if (c.type === "table" && ++tables > MAX_PER_CARD) return false;
    if (c.type === "chart" && ++charts > MAX_PER_CARD) return false;
    if (c.type === "markdown" && c.text.length > 3000) return false;
    if (c.type === "image" && !(c.url && images?.get(c.url) && "key" in images.get(c.url)!)) return false;
  }
  return true;
}

/** The header colour of a view's card: orange or red when its first callout asks for attention, plain otherwise. */
export function viewColor(view: ViewComponent[]): string {
  const first = view.find((c) => c.type === "callout");
  return first?.type === "callout" ? TONE[first.tone].header : "default";
}

/** What the chat list shows for a view's card: its title and the first conclusion or figure. */
export function viewSummary(title: string, view: ViewComponent[]): string | undefined {
  const first = view.find((c) => c.type === "callout" || c.type === "metric");
  const lead = first?.type === "callout" ? (first.title ?? first.text) : first?.type === "metric" ? `${first.items[0].label} ${first.items[0].value}${first.items[0].unit?.trim() ?? ""}` : "";
  const s = [title, plainLabel(lead).replace(/\s+/g, " ").trim()].filter(Boolean).join("：");
  return s ? truncate(s, 60) : undefined;
}

/** Where a view shown in a Feishu conversation goes: its chat, or the topic it was asked in. */
export async function viewTarget(app: App, conversationId: string): Promise<Target | null> {
  const t = await one<{ channel: string; external_id: string | null; last: string | null; topic: string | null }>(app.db, "select channel, external_id, json_extract(settings, '$.lastTopicId') topic, json_extract(settings, '$.lastMessageId') last from conversations where id = ?", conversationId);
  if (!t?.external_id || !(t.channel === "lark" || t.channel.startsWith("lark:"))) return null;
  const bot = botOfChannel(t.channel);
  const [chatId, topic] = t.external_id.split("#");
  // chatId and the conversation: where it still goes if the message replied to was recalled (lark-send.ts).
  return (t.topic ?? topic) && t.last ? { replyTo: t.last, inThread: true, bot, chatId, conversationId } : { chatId, bot };
}
