import type { App } from "../../../../core/app.ts";
import { sha256 } from "../../../../core/util.ts";
import type { ChartComponent } from "../../../../kernel/asks/ui-blocks.ts";
import { isDate, num, seriesColor, shortDay, textWidth } from "../../../../kernel/charts/pen.ts";
import type { PictureSpec } from "../../../../kernel/charts/spec.ts";
import { chartTheme, type Theme } from "../../../../kernel/charts/theme.ts";
import { plainLabel } from "./card-links.ts";

/**
 * Charts in a Feishu card (docs/v2/kernel/report-charts.md): the card's own chart component (VChart) in the
 * theme of report charts, so a card and a picture of the same numbers look alike. VChart places labels
 * where they are told and nowhere else, so a chart with more to point out than fits a phone is drawn as
 * a picture by the host instead (`asPicture`), which moves labels apart or numbers them.
 */
export const cardTheme = (app: App, c: Pick<ChartComponent, "style" | "color">): Theme => chartTheme(c.style ?? app.config.answers.charts.message, c.color ?? app.config.answers.charts.color);

const onAxis = (c: ChartComponent) => c.kind === "bar" || c.kind === "line" || c.kind === "area";
/** The width of a card's plot on a phone, about; what is written over it has to fit there. */
const PHONE = 250;
/** Text on a white and on a dark card alike (at least 4:1 on both). */
const GREY = "#7a7f88";
/** More marks than this do not read on a card, wherever they are. */
const MOST_MARKS = 3;

/** Whether what the chart points out would run together in the card's own component. */
export function asPicture(c: ChartComponent): boolean {
  if (!onAxis(c) || !(c.marks?.length || c.phases?.length)) return false;
  const marks = c.marks ?? [], bars = c.kind === "bar", w = (s: string) => textWidth(s, 11, 500) + 10;
  // The label that is not over is left off a line, so nothing can be pinned to it.
  if (marks.length > MOST_MARKS || (c.partial && !bars && marks.some((m) => m.at === c.labels.at(-1)))) return true;
  // A line runs from edge to edge, columns stand in the middle of their share.
  const n = c.labels.length - (c.partial && !bars ? 1 : 0), x = (label: string) => { const i = Math.min(n - 1, c.labels.indexOf(label)); return (bars ? (i + 0.5) / n : i / Math.max(1, n - 1)) * PHONE; };
  const span = (from: number, to: number, text: string) => ({ from: (from + to - w(text)) / 2, to: (from + to + w(text)) / 2 }), meet = (p: { from: number; to: number }, q: { from: number; to: number }) => p.from < q.to && q.from < p.to;
  const phases = (c.phases ?? []).map((p) => ({ room: x(p.to) - x(p.from) + PHONE / n, need: w(p.text), ...span(x(p.from), x(p.to), p.text) }));
  if (phases.some((p) => p.need > p.room)) return true;
  // Events are written in one row over the plot, notes at their points; a note at a high point reaches that row and the phase names.
  const notes = marks.map((m) => ({ over: !m.series && !bars, high: height(c, m) > 0.7, ...span(x(m.at), x(m.at), said(m)) })), top = (p: (typeof notes)[number]) => p.over || p.high;
  return notes.some((p, i) => p.from < -24 || p.to > PHONE + 24 || notes.some((q, j) => j > i && (p.over === q.over || (top(p) && top(q))) && meet(p, q)) || (!p.over && p.high && phases.some((q) => meet(q, p))));
}
/** How high the point a mark names stands, as a share of the highest. */
function height(c: ChartComponent, m: { at: string; series?: string }): number {
  const i = c.labels.indexOf(m.at), named = c.series.filter((s) => !m.series || s.name === m.series), top = Math.max(...c.series.flatMap((s) => s.values.map((v) => v ?? 0)));
  return top > 0 ? Math.max(...named.map((s) => s.values[i] ?? 0)) / top : 0;
}
const said = (m: { at: string; text: string; series?: string }) => (m.series || !isDate(m.at) ? m.text : `${shortDay(m.at)} ${m.text}`);

/** The key a chart's uploaded picture is kept under, beside the pictures a view names by address. */
export const chartKey = (c: ChartComponent) => `chart:${sha256(JSON.stringify(c)).slice(0, 24)}`;

/** The same chart as a report picture at a message's width; a stacked area is stacked columns there. */
export function chartPicture(c: ChartComponent): PictureSpec {
  const shared = { labels: c.labels, unit: c.unit, marks: c.marks, phases: c.phases, partial: c.partial, lines: c.goal === undefined ? undefined : [{ value: c.goal, text: `目标 ${num(c.goal, c.unit)}` }] };
  const stack = !!c.stack && c.series.length > 1;
  return {
    title: plainLabel(c.title), note: c.note && plainLabel(c.note), place: "message",
    charts: [c.kind === "bar" || (c.kind === "area" && stack) ? { kind: "columns", ...shared, series: c.series, highlight: c.highlight, beside: !stack || undefined } : { kind: "trend", ...shared, series: c.series, area: c.kind === "area" || undefined }],
  };
}
export async function drawChart(app: App, c: ChartComponent): Promise<Buffer> {
  const [{ layoutPicture }, { toPng }] = await Promise.all([import("../../../../kernel/charts/spec.ts"), import("../../../../kernel/charts/render.ts")]);
  return toPng(layoutPicture(cardTheme(app, c), chartPicture(c)));
}

/**
 * A VChart spec for one chart: thin marks, a hairline grid on the value axis only, small grey labels, the
 * highlighted column in full colour with the rest faded, values on the marks when there are few. The day
 * that is not over is left off a line (VChart cannot dash one stretch of it, and it would read as a
 * crash); `cardNote` says its figures instead. A card is read on a dark screen too: text is a grey
 * that reads on both, tints are see-through, and words over the plot bring their own light ground.
 */
export function chartSpec(c: ChartComponent, th: Theme = chartTheme("lark")): Record<string, unknown> {
  const small = { fontSize: 10, fill: GREY }, words = { fontSize: 11, fill: GREY };
  if (c.kind === "pie") {
    const s = c.series[0], parts = s.values.map((v) => Math.max(0, v ?? 0)), total = parts.reduce((a, b) => a + b, 0) || 1;
    // The share rides in the name, so the legend and the labels both carry it.
    const values = c.labels.map((l, i) => ({ type: `${l} ${Math.round((parts[i] / total) * 100)}%`, value: s.values[i] ?? 0 }));
    return {
      type: "pie", data: { values }, valueField: "value", categoryField: "type", color: [...th.series, th.context, th.muted],
      outerRadius: 0.8, innerRadius: 0.64, padAngle: 0.6, pie: { style: { stroke: "#ffffff", lineWidth: 1 } },
      label: { visible: true, style: { fontSize: 11 } }, legends: { visible: true, orient: "right" },
    };
  }
  if (c.kind === "funnel") {
    const values = c.labels.map((l, i) => ({ n: l, v: c.series[0].values[i] ?? 0 }));
    return {
      type: "funnel", data: { values }, categoryField: "n", valueField: "v", isTransform: true, isCone: false, gap: 2, color: values.map((_, i) => th.ordinal[Math.min(i, 2)]), funnel: { style: { cornerRadius: Math.min(3, th.barR) } },
      label: { visible: true, style: { fontSize: 12, fill: "#ffffff" } }, transformLabel: { visible: true, style: { fontSize: 11, fill: GREY } }, legends: { visible: false }, padding: 4,
    };
  }
  const lineLike = c.kind === "line" || c.kind === "area", several = c.series.length > 1, stack = several && !!c.stack && c.kind !== "line", horizontal = c.kind === "hbar";
  const labels = c.partial && lineLike && c.labels.length > 2 ? c.labels.slice(0, -1) : c.labels, x = (l: string) => shortDay(l);
  const picked = !lineLike && !several && c.highlight !== undefined;
  // A null value stays null: VChart breaks the line there and draws no column.
  const values = c.series.flatMap((s) => labels.map((l, i) => ({ x: x(l), s: picked ? (l === c.highlight ? "要看的" : "其他") : s.name, v: s.values[i] })));
  const labelled = labels.length * (stack ? 1 : c.series.length) <= 12, placed = !asPicture(c), events = placed && lineLike && (c.marks ?? []).some((m) => !m.series);
  // Room over the marks for the words: phase names and notes on points stand inside the plot.
  const sums = labels.map((_, i) => (stack ? c.series.reduce((a, s) => a + (s.values[i] ?? 0), 0) : Math.max(...c.series.map((s) => s.values[i] ?? 0)))), high = Math.max(...sums, c.goal ?? 0);
  const roomy = placed && high > 0 && !!(c.phases?.length || c.marks?.some((m) => m.series || !lineLike));
  const valueAxis = {
    orient: horizontal ? "bottom" : "left", visible: !(horizontal && labelled), ...(roomy ? { max: high * (c.phases?.length ? 1.4 : 1.22), nice: false } : {}),
    grid: { visible: true, style: { stroke: th.muted, strokeOpacity: 0.2, lineWidth: 1, lineDash: [] } }, domainLine: { visible: false }, tick: { visible: false }, label: { style: small },
  };
  const labelAxis = { orient: horizontal ? "left" : "bottom", grid: { visible: false }, domainLine: { visible: true, style: { stroke: th.leader, lineWidth: 1 } }, tick: { visible: false }, label: { autoHide: true, style: { ...small, fontSize: horizontal ? 12 : 10 } } };
  const base: Record<string, unknown> = {
    data: { values }, color: picked ? { type: "ordinal", domain: ["其他", "要看的"], range: [th.dimBar, th.series[0]] } : several ? c.series.map((_, k) => seriesColor(th, k)) : [th.series[0]], axes: [valueAxis, labelAxis],
    legends: { visible: several, orient: "bottom", item: { label: { style: { fontSize: 11, fill: GREY } } } },
    ...(events ? { padding: { top: 24, left: 4, right: 12, bottom: 4 } } : {}),
  };
  if (several || picked) base.seriesField = "s";
  const marks = placed ? { ...lineMarks(c, th, x, horizontal), ...pointMarks(c, th, x), ...phaseMarks(c, th, x) } : lineMarks({ ...c, marks: [] }, th, x, horizontal);
  if (lineLike) {
    const line = { style: { lineWidth: several ? Math.min(2.2, th.lineW) : 2, curveType: th.smooth ? "monotone" : "linear" } };
    return {
      ...base, ...marks, type: c.kind, xField: "x", yField: "v", line,
      ...(c.kind === "area" ? { stack, area: { style: { fillOpacity: stack ? 0.5 : several ? 0.07 : 0.12 } } } : {}),
      point: c.kind === "line" && !several && labels.length <= 45 ? { style: { size: labels.length <= 14 ? 5 : 4 } } : { visible: false },
      ...(labelled && !several ? { label: { visible: true, style: words } } : {}),
    };
  }
  const nonNegative = c.series.every((s) => s.values.every((v) => (v ?? 0) >= 0)), r = Math.min(3, th.barR);
  // Rounded at the data end, square at the baseline; stacked segments stay square.
  const radius = stack || !nonNegative || !r ? 0 : horizontal ? [0, r, r, 0] : [r, r, 0, 0], grouped = several && !stack ? ["x", "s"] : "x";
  return {
    ...base, ...marks, type: "bar",
    ...(horizontal ? { direction: "horizontal", xField: "v", yField: grouped } : { xField: grouped, yField: "v" }),
    ...(stack || picked ? { stack: true } : {}),
    barMaxWidth: horizontal ? 12 : several && !stack ? 12 : 24,
    ...(several && !stack ? { barGapInGroup: 2 } : {}),
    bar: { style: { cornerRadius: radius } },
    ...(labelled ? { label: { visible: true, position: stack ? "inside" : horizontal ? "right" : "top", style: stack ? { fontSize: 11 } : words } } : {}),
  };
}

const noFill = { visible: false };

/** Words over the plot on a light ground of their own. */
const ground = (th: Theme) => ({ visible: true, padding: [2, 5, 2, 5], style: { fill: th.flag ?? "#ffffff", cornerRadius: Math.min(4, th.pill) } });
/** The goal across the plot (`cardUnit` says what it is) and each event through a line chart, named at its top. */
function lineMarks(c: ChartComponent, th: Theme, x: (l: string) => string, horizontal: boolean) {
  const goal = c.goal === undefined ? [] : [{ [horizontal ? "x" : "y"]: c.goal, zIndex: 290, line: { style: { stroke: th.muted, lineWidth: 1.4, lineDash: [6, 4] } }, endSymbol: noFill, label: noFill }];
  const events = (c.kind === "bar" ? [] : c.marks ?? []).filter((m) => !m.series).map((m) => ({
    x: x(m.at), line: { style: { stroke: th.muted, lineWidth: 1, lineDash: th.eventDash?.split(" ").map(Number) ?? [] } }, endSymbol: noFill,
    label: { visible: true, text: said(m), position: "end", labelBackground: ground(th), style: { fontSize: 11, fill: th.ink, fontWeight: 500 } },
  }));
  return goal.length || events.length ? { markLine: [...goal, ...events] } : {};
}
/** A note over its point; on columns every mark is one, over the column's figure. */
function pointMarks(c: ChartComponent, th: Theme, x: (l: string) => string) {
  const bars = c.kind === "bar";
  const points = (c.marks ?? []).flatMap((m) => {
    if (!bars && !m.series) return [];
    const at = c.labels.indexOf(m.at), k = m.series ? c.series.findIndex((s) => s.name === m.series) : 0, own = c.series[k].values[at];
    const v = bars && c.series.length > 1 ? (c.stack ? c.series.reduce((a, s) => a + (s.values[at] ?? 0), 0) : Math.max(...c.series.map((s) => s.values[at] ?? 0))) : own;
    if (v === null) return [];
    return [{
      coordinate: { x: x(m.at), v, ...(c.series.length > 1 && !bars ? { s: c.series[k].name } : {}) },
      itemLine: { type: "type-s", autoRotate: false, line: { style: { stroke: th.muted, lineWidth: 1, strokeOpacity: bars ? 0 : 1 } }, decorativeLine: noFill, startSymbol: { visible: !bars, size: 7, style: { fill: "#ffffff", stroke: seriesColor(th, k), lineWidth: 2 } } },
      itemContent: { type: "text", autoRotate: false, position: "middle", offsetX: 0, offsetY: bars ? -30 : -24, text: { text: m.text, labelBackground: ground(th), style: { fontSize: 11, fill: th.ink, fontWeight: 500 } } },
    }];
  });
  return points.length ? { markPoint: points } : {};
}
function phaseMarks(c: ChartComponent, th: Theme, x: (l: string) => string) {
  // A phase reaches the start of the next one when they follow on.
  const last = c.partial && c.kind !== "bar" ? c.labels.length - 2 : c.labels.length - 1;
  const until = (p: { to: string }) => { const after = c.labels[c.labels.indexOf(p.to) + 1]; return x(c.phases!.some((q) => q.from === after) ? after : c.labels[Math.min(last, c.labels.indexOf(p.to))]); };
  return c.phases?.length ? { markArea: c.phases.map((p, i, all) => ({
    x: x(p.from), x1: until(p), area: { style: { fill: i === all.length - 1 ? th.series[0] : th.muted, fillOpacity: i === all.length - 1 ? 0.09 : 0.07 } },
    label: { visible: true, text: p.text, position: "insideTop", dy: 4, labelBackground: noFill, style: { fontSize: 11, fill: i === all.length - 1 ? th.series[0] : GREY, fontWeight: 500 } },
  })) } : {};
}

/** What stands in brackets behind a chart's title: the unit and what the dashed line is. */
export const cardUnit = (c: ChartComponent) => [c.unit?.trim(), c.goal !== undefined && c.kind !== "pie" && c.kind !== "funnel" ? `虚线是目标 ${num(c.goal, c.unit)}` : ""].filter(Boolean).join("，") || undefined;

/** The line under a card's chart: the figures of a last label that is not over (left off a line), then the chart's own note. */
export function cardNote(c: ChartComponent): string {
  const last = c.labels.length - 1, unit = c.unit && c.unit !== "%" ? ` ${c.unit}` : "";
  const partial = !c.partial ? "" : `${shortDay(c.labels[last])} ${c.partial}${c.kind === "bar" ? "" : `：${c.series.map((s) => `${c.series.length > 1 ? `${s.name} ` : ""}${num(s.values[last], c.unit)}${unit}`).join("，")}`}`;
  return [partial, c.note ?? ""].filter(Boolean).join("。");
}

export function chartElement(c: ChartComponent, th: Theme): Record<string, unknown> {
  // Rows grow with their number; the others keep the card's usual proportions.
  const rows = c.labels.length * (c.stack ? 1 : c.series.length), tall = c.kind === "hbar" ? (rows > 8 ? "1:1" : rows > 5 ? "4:3" : "16:9") : c.kind === "pie" || c.kind === "funnel" ? (c.labels.length > 4 || c.kind === "pie" ? "4:3" : "16:9") : undefined;
  return { tag: "chart", chart_spec: chartSpec(c, th), ...(tall ? { aspect_ratio: tall } : {}), preview: true, margin: "0px 0px 0px 0px" };
}
