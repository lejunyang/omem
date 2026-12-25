/**
 * Component blocks (docs/v2/kernel/interactive-ui.md), rendered without a framework so omem's web pages,
 * the shell's default plugin page and any plugin page draw them the same way:
 *
 * - `renderView`: display components (Markdown, heading, table, chart, metric, compare, timeline).
 * - `renderBlock`: a block of a plugin session — kind "view" (what an agent showed) or "ask" (its
 *   question, with a form when it has fields). omem's own pages draw a question's fields with their
 *   own controls (web/src/modules/asks/components/UiFields.vue); plugin pages use the plain ones here.
 *
 * Charts and figures are drawn by charts.ts, the one drawing omem's own pages use too.
 *
 * Text goes in through textContent only, unless the caller passes a Markdown renderer that
 * sanitizes. Colors come from omem's tokens (web/src/styles.css; plugin pages load it as omem.css).
 */
import { metricsElement, mountChart, type ChartSpec, type MetricItem } from "./charts";

export type BlockView = { id: string; kind: string; status: "open" | "submitted" | "shown"; data: any; answers: Record<string, unknown> | null; result: any };

/** Block kinds the host draws (the rest are a plugin's own, e.g. the English plugin's quiz). */
export const GENERIC_KINDS = ["ask", "view"];

export type Card = { id: string; title: string; summary?: string; pros?: string[]; cons?: string[] };
/** `good`: which way is good news (up by default); `trend` is read off the change's sign when not given; `spark` is its recent course. */
export type Metric = Omit<MetricItem, "link" | "hint">;
/** How a callout, a list entry's tag or a card's status reads: a conclusion, done, needs attention, failed, neutral. */
export type Tone = "info" | "success" | "warning" | "danger" | "neutral";
/** One entry of a `list`: what it is, a line under it, a short coloured tag (新增, 要你定, 通过) and where it opens. */
export type ListItem = { title: string; text?: string; tag?: string; tone?: Tone; url?: string };
export type ViewComponent =
  | { type: "markdown"; text: string }
  | { type: "heading"; text: string }
  | { type: "table"; title?: string; columns: string[]; rows: (string | number | boolean | null)[][]; note?: string }
  | { type: "chart"; title: string; kind: "bar" | "line" | "area" | "hbar" | "pie" | "funnel"; labels: string[]; series: { name: string; values: number[] }[]; stack?: boolean; goal?: number; unit?: string; note?: string; highlight?: string; marks?: { at: string; text: string; series?: string }[]; phases?: { from: string; to: string; text: string }[]; partial?: string }
  | { type: "metric"; title?: string; items: Metric[]; note?: string }
  | { type: "callout"; tone: "info" | "success" | "warning" | "danger" | "neutral"; title?: string; text: string }
  | { type: "compare"; title?: string; items: Card[] }
  | { type: "timeline"; items: { time: string; title: string; text?: string }[] }
  /** Entries one under another (decisions, findings, files, directions), each with an optional tag and link. */
  | { type: "list"; title?: string; items: ListItem[] }
  /** Name and value pairs, two to a row (state, owner, branch, round). */
  | { type: "fields"; items: { label: string; value: string }[] }
  /** Detail behind a title, closed unless `open`. */
  | { type: "fold"; title: string; text: string; open?: boolean }
  /** A picture by its https address, or a file omem stored for it (`/api/files/…`); `caption` under it. */
  | { type: "image"; url: string; alt?: string; caption?: string }
  /** An interactive page (`ui_page`): drawn by omem's own pages only; elsewhere a line that says where to open it. */
  | { type: "page"; id: string; version?: number; height?: number; title?: string };
type ShowIf = { field: string; equals?: string | number | boolean; in?: string[] };
/** `group`: a heading over this field and the following ones with the same group (host-made forms). */
export type UiField = { id: string; label: string; help?: string; required?: boolean; show_if?: ShowIf; group?: string } & (
  | { type: "text" | "textarea"; placeholder?: string; default?: string }
  | { type: "number"; min?: number; max?: number; default?: number }
  | { type: "choice"; options: string[]; default?: string }
  | { type: "multi"; options: string[]; default?: string[] }
  | { type: "scale" | "date" | "datetime" }
  | { type: "toggle"; default?: boolean }
  | { type: "pick"; items: Card[] }
  | { type: "checklist"; items: { id: string; title: string; detail?: string }[]; choices: string[]; note: boolean }
  | { type: "rank"; items: { id: string; title: string; detail?: string }[] }
  | { type: "table"; columns: { id: string; label: string; type: "text" | "number" | "choice"; options?: string[] }[]; rows: Record<string, string | number | null>[]; max_rows: number }
);

export type RenderOptions = {
  /** Draw Markdown into an element (sanitized by the caller); plain text with line breaks otherwise. */
  markdown?: (el: HTMLElement, source: string) => void;
};

// Buttons, inputs and the card are omem's own classes (web/src/styles.css, /plugins/_sdk/omem.css for
// plain HTML pages); only the layout and the charts are here.
const CSS = `
.ob { display: grid; gap: 12px; min-width: 0; color: var(--ink); }
.ob h3 { margin: 0; font: 600 16px/1.35 var(--serif); }
.ob h4 { margin: 4px 0 0; font: 600 14.5px/1.4 var(--serif); }
.ob p { margin: 0; }
.ob .ob-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.ob .ob-muted { color: var(--muted); font-size: 12.5px; }
.ob .ob-field { display: grid; gap: 6px; min-width: 0; }
.ob .ob-label { font-weight: 550; overflow-wrap: anywhere; }
.ob .ob-req { color: var(--danger); margin-left: 2px; }
.ob .ob-options { display: flex; flex-wrap: wrap; gap: 6px; }
.ob .ob-opt { border-radius: 999px; font-weight: 400; }
.ob .ob-opt[aria-pressed="true"], .ob .ob-opt[aria-checked="true"], .ob .ob-opt[aria-pressed="true"]:hover, .ob .ob-opt[aria-checked="true"]:hover { border-color: var(--ink); background: var(--ink); color: var(--bg); }
.ob .ob-field > button, .ob .ob-field > input[type="number"], .ob .ob-field > input[type="date"], .ob .ob-field > input[type="datetime-local"] { justify-self: start; }
.ob .ob-field > input[type="number"] { width: 200px; max-width: 100%; }
.ob .ob-field > input[type="date"], .ob .ob-field > input[type="datetime-local"] { width: auto; max-width: 100%; }
.ob .ob-foot { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ob .ob-spacer { flex: 1; }
.ob .ob-err { color: var(--danger); font-size: 12.5px; }
.ob .ob-value { color: var(--ink-2); overflow-wrap: anywhere; white-space: pre-wrap; }
.ob .ob-chart + *, .ob * + .ob-chart { margin-top: 8px; }
.ob .ob-callout { --c: var(--accent); display: grid; grid-template-columns: 16px minmax(0, 1fr); gap: 10px; align-items: start; padding: 10px 14px; border-radius: 8px; background: var(--sunken); }
.ob .ob-callout[data-tone="success"] { --c: var(--ok); }
.ob .ob-callout[data-tone="warning"] { --c: var(--warn); }
.ob .ob-callout[data-tone="danger"] { --c: var(--danger); }
.ob .ob-callout[data-tone="neutral"] { --c: var(--muted); }
.ob .ob-callout-icon { width: 16px; height: 16px; margin-top: 4px; fill: none; stroke: var(--c); stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }
.ob .ob-callout-body { display: grid; gap: 2px; min-width: 0; }
.ob .ob-callout-body > b { color: var(--ink); font-weight: 650; }
.ob .ob-callout-body .prose > :first-child, .ob .ob-callout-body .prose > :last-child { margin-top: 0; margin-bottom: 0; }
.ob details summary { cursor: pointer; color: var(--muted); font-size: 12.5px; }
.ob .ob-scroll { overflow-x: auto; max-width: 100%; }
.ob table { border-collapse: collapse; font-size: 12.5px; margin-top: 6px; }
.ob th, .ob td { border-bottom: 1px solid var(--line); padding: 4px 12px 4px 0; text-align: left; font-weight: 400; vertical-align: top; }
.ob thead th { color: var(--muted); font-weight: 550; white-space: nowrap; }
.ob thead th button { all: unset; cursor: pointer; }
.ob thead th button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.ob td.num { text-align: right; font-variant-numeric: tabular-nums; }
.ob .ob-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 10px; }
.ob .ob-pcard { border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; display: grid; gap: 6px; align-content: start; min-width: 0; background: var(--panel); text-align: left; font: inherit; color: inherit; }
.ob button.ob-pcard { cursor: pointer; }
.ob button.ob-pcard:hover { border-color: var(--line-strong); }
.ob button.ob-pcard[aria-checked="true"] { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
.ob .ob-pcard ul { margin: 0; padding-left: 18px; font-size: 13px; }
.ob .ob-pcard .ob-pro { color: var(--ok, var(--ink-2)); }
.ob .ob-pcard .ob-con { color: var(--warn, var(--ink-2)); }
.ob .ob-timeline { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
.ob .ob-timeline li { display: grid; grid-template-columns: minmax(64px, max-content) minmax(0, 1fr); gap: 4px 12px; }
.ob .ob-timeline time { color: var(--muted); font-size: 12.5px; font-variant-numeric: tabular-nums; }
.ob .ob-check { display: grid; gap: 6px; border-bottom: 1px solid var(--line); padding: 6px 0; }
.ob .ob-check:last-child { border-bottom: 0; }
.ob .ob-rank { list-style: none; margin: 0; padding: 0; }
.ob .ob-rank .ob-check { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.ob .ob-list { list-style: none; margin: 0; padding: 0; display: grid; }
.ob .ob-list li { display: grid; gap: 2px; padding: 8px 0; border-bottom: 1px solid var(--line); min-width: 0; }
.ob .ob-list li:first-child { padding-top: 2px; }
.ob .ob-list li:last-child { border-bottom: 0; padding-bottom: 0; }
.ob .ob-li-head { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.ob .ob-li-head .badge { flex: none; height: 19px; font-size: 12px; transform: translateY(-1px); }
.ob .ob-li-title { font-size: 14px; font-weight: 600; line-height: 1.55; min-width: 0; overflow-wrap: anywhere; }
.ob .ob-li-title a { color: inherit; text-decoration: underline; text-decoration-color: var(--line-strong); text-underline-offset: 3px; }
.ob .ob-li-title a:hover { text-decoration-color: currentColor; }
.ob .ob-li-title a::after { content: " ↗"; color: var(--muted); font-weight: 400; }
.ob .ob-list li > .ob-md, .ob .ob-list li > .ob-md .prose { color: var(--ink-2); font-size: 13px; line-height: 1.65; }
.ob .ob-list li > .ob-md .prose > :first-child { margin-top: 0; }
.ob .ob-list li > .ob-md .prose > :last-child { margin-bottom: 0; }
.ob .ob-group { display: grid; gap: 4px; min-width: 0; }
.ob .ob-caption { font-size: 13px; font-weight: 650; color: var(--ink-2); }
.ob .ob-kv { display: grid; grid-template-columns: repeat(var(--kv, 2), minmax(0, 1fr)); gap: 10px 16px; margin: 0; padding: 10px 12px; border-radius: 8px; background: var(--sunken); }
.ob .ob-kv > div { display: grid; gap: 1px; min-width: 0; }
.ob .ob-kv dt { color: var(--muted); font-size: 12px; line-height: 1.5; }
.ob .ob-kv dd { margin: 0; font-size: 14px; font-weight: 600; line-height: 1.5; overflow-wrap: anywhere; }
.ob .ob-fold { border: 1px solid var(--line); border-radius: 8px; padding: 0 12px; }
.ob .ob-fold > summary { padding: 8px 0; color: var(--ink-2); font-size: 13px; font-weight: 600; list-style-position: inside; }
.ob .ob-fold[open] > summary { border-bottom: 1px solid var(--line); margin-bottom: 8px; }
.ob .ob-fold > .ob-md { padding-bottom: 10px; }

.ob .ob-figure { margin: 0; display: grid; gap: 6px; justify-items: start; }
.ob .ob-figure img { max-width: 100%; max-height: 480px; border-radius: 8px; border: 1px solid var(--line); }
@media (max-width: 520px) { .ob .ob-timeline li { grid-template-columns: minmax(0, 1fr); } .ob .ob-kv { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
`;

function ensureStyle(doc: Document) {
  if (doc.getElementById("omem-block-style")) return;
  const s = doc.createElement("style");
  s.id = "omem-block-style";
  s.textContent = CSS;
  doc.head.appendChild(s);
}

type Attrs = Record<string, string | number | boolean | undefined | ((e: Event) => void)>;
function h(doc: Document, tag: string, attrs: Attrs = {}, ...children: (Node | string | null | undefined | false)[]) {
  const el = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    if (typeof v === "function") el.addEventListener(k.replace(/^on/, ""), v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(typeof c === "string" ? doc.createTextNode(c) : c);
  return el;
}
const NS = "http://www.w3.org/2000/svg";
function s(doc: Document, tag: string, attrs: Record<string, string | number> = {}, text?: string) {
  const el = doc.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  if (text !== undefined) el.textContent = text;
  return el;
}

/** Charts drawn under an element, to stop following their width when it is drawn again. */
const resizers = new WeakMap<HTMLElement, (() => void)[]>();
function forget(el: HTMLElement) {
  for (const stop of resizers.get(el) ?? []) stop();
  resizers.delete(el);
}

/** Draw `block` into `el` (replacing what is there). False when the kind is not a host block. */
export function renderBlock(el: HTMLElement, block: BlockView, opts: { submit: (answers: Record<string, unknown>) => Promise<void> } & RenderOptions) {
  if (!GENERIC_KINDS.includes(block.kind)) return false;
  ensureStyle(el.ownerDocument);
  forget(el);
  if (block.kind === "view") {
    const d = block.data as { title?: string; components: ViewComponent[] };
    const box = h(el.ownerDocument, "section", { class: "ob card pad", "aria-label": d.title || "展示" });
    el.replaceChildren(box);
    if (d.title) box.append(h(el.ownerDocument, "h3", {}, d.title));
    const inner = h(el.ownerDocument, "div", { class: "ob" });
    box.append(inner);
    renderView(inner, d.components, opts, el);
    return true;
  }
  el.replaceChildren(ask(el, block, opts));
  return true;
}

/** Draw display components into `el` (replacing what is there). */
export function renderView(el: HTMLElement, components: ViewComponent[], opts: RenderOptions = {}, owner: HTMLElement = el) {
  const doc = el.ownerDocument;
  ensureStyle(doc);
  if (owner === el) forget(el);
  el.classList.add("ob");
  el.replaceChildren(...components.map((c) => component(doc, c, opts, owner)));
}

function component(doc: Document, c: ViewComponent, opts: RenderOptions, owner: HTMLElement): HTMLElement {
  switch (c.type) {
    case "markdown":
      return text(doc, c.text, opts);
    case "heading":
      return h(doc, "h4", {}, c.text);
    case "table":
      return table(doc, c);
    case "chart":
      return chartBox(doc, c, owner);
    case "metric":
      // Only the fields of the schema: a figure from an agent is not a link.
      return metricsElement(doc, { title: c.title, note: c.note, items: c.items.map(({ label, value, unit, change, trend, good, note, spark }) => ({ label, value, unit, change, trend, good, note, spark })) });
    case "callout":
      return callout(doc, c, opts);
    case "compare":
      return h(doc, "div", { class: "ob-field" }, c.title ? h(doc, "span", { class: "ob-label" }, c.title) : null, h(doc, "div", { class: "ob-cards" }, ...c.items.map((i) => cardBody(doc, h(doc, "div", { class: "ob-pcard" }), i))));
    case "page":
      return h(doc, "p", { class: "ob-muted" }, `交互页“${c.title || c.id}”：在 omem 的问答页里打开`);
    case "timeline":
      return h(doc, "ol", { class: "ob-timeline" }, ...c.items.map((i) => h(doc, "li", {}, h(doc, "time", {}, i.time), h(doc, "div", {}, h(doc, "div", { class: "ob-label" }, i.title), i.text ? h(doc, "p", { class: "ob-muted ob-text" }, i.text) : null))));
    case "list":
      return list(doc, c, opts);
    case "fields":
      return h(doc, "dl", { class: "ob-kv", style: `--kv: ${c.items.length <= 4 ? c.items.length : c.items.length % 3 === 0 ? 3 : 4}` }, ...c.items.map((f) => h(doc, "div", {}, h(doc, "dt", {}, f.label), h(doc, "dd", {}, f.value))));
    case "fold": {
      const body = text(doc, c.text, opts);
      return h(doc, "details", { class: "ob-fold", open: !!c.open }, h(doc, "summary", {}, c.title), body);
    }
    case "image":
      return h(doc, "figure", { class: "ob-figure" },
        localOnly(c.url) ? h(doc, "p", { class: "ob-muted" }, "（图片地址只有生成它的那台机器能打开）")
          : safeUrl(c.url) || storedFile(c.url) ? h(doc, "img", { src: c.url, alt: c.alt ?? c.caption ?? "", loading: "lazy", referrerpolicy: "no-referrer" })
          : h(doc, "p", { class: "ob-muted" }, "（图片地址不可用）"),
        c.caption ? h(doc, "figcaption", { class: "ob-muted" }, c.caption) : null);
  }
}

/** Only web addresses open from a block: an agent's text never becomes a `javascript:` link. */
const safeUrl = (url: string | undefined) => !!url && /^https?:\/\//i.test(url);
/** A picture the host stored for a view (an agent's file handed in by `path`), served by omem itself. */
const storedFile = (url: string | undefined) => !!url && /^\/api\/files\/[a-f0-9]{16}\.[a-z0-9]+$/.test(url);
/** This machine's own addresses (a server an agent started in its sandbox): nobody else can open them. */
const localOnly = (url: string | undefined) => {
  if (!url || !safeUrl(url)) return false;
  try {
    return /^(localhost|.*\.localhost|0\.0\.0\.0|127\.\d+\.\d+\.\d+|\[::1?\])$/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
};
/** Badge colours of omem's tokens by tone (web/src/styles.css `.badge`). */
const BADGE: Record<Tone, string> = { info: "accent", success: "ok", warning: "warn", danger: "danger", neutral: "" };

/** Entries on hairlines: the title (a link when it opens somewhere) with its tag, a line under it. */
function list(doc: Document, c: Extract<ViewComponent, { type: "list" }>, opts: RenderOptions) {
  const rows = c.items.map((i) => {
    const title = safeUrl(i.url) ? h(doc, "a", { href: i.url!, target: "_blank", rel: "noopener" }, i.title) : h(doc, "span", {}, i.title);
    const tag = i.tag ? h(doc, "span", { class: `badge ${BADGE[i.tone ?? "neutral"]}` }, i.tag) : null;
    return h(doc, "li", {}, h(doc, "div", { class: "ob-li-head" }, tag, h(doc, "span", { class: "ob-li-title" }, title)), i.text ? text(doc, i.text, opts) : null);
  });
  return h(doc, "div", { class: "ob-group" }, c.title ? h(doc, "div", { class: "ob-caption" }, c.title) : null, h(doc, "ul", { class: "ob-list" }, ...rows));
}

function text(doc: Document, source: string, opts: RenderOptions) {
  const el = h(doc, "div", { class: "ob-md" });
  if (opts.markdown) opts.markdown(el, source);
  else {
    el.classList.add("ob-text");
    el.textContent = source;
  }
  return el;
}

function cardBody(doc: Document, el: HTMLElement, c: Card) {
  const parts = [
    h(doc, "span", { class: "ob-label" }, c.title),
    c.summary ? h(doc, "p", { class: "ob-text" }, c.summary) : null,
    c.pros?.length ? h(doc, "ul", { "aria-label": "优点" }, ...c.pros.map((p) => h(doc, "li", { class: "ob-pro" }, p))) : null,
    c.cons?.length ? h(doc, "ul", { "aria-label": "代价" }, ...c.cons.map((p) => h(doc, "li", { class: "ob-con" }, p))) : null,
  ];
  el.append(...parts.filter((x): x is HTMLElement => !!x));
  return el;
}

const ICONS: Record<string, string> = {
  info: "M8 1.5a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13ZM8 7.2v3.8M8 5v.2",
  success: "M8 1.5a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13ZM5.3 8.2l1.8 1.8 3.6-3.8",
  warning: "M8 2 14.5 13.5h-13ZM8 6.5v3.2M8 11.4v.2",
  danger: "M8 1.5a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13ZM5.9 5.9l4.2 4.2M10.1 5.9l-4.2 4.2",
};
/** A conclusion, a risk or a note set off on a tinted surface, its kind also said by an icon. */
function callout(doc: Document, c: Extract<ViewComponent, { type: "callout" }>, opts: RenderOptions) {
  const tone = c.tone ?? "info";
  const icon = s(doc, "svg", { viewBox: "0 0 16 16", class: "ob-callout-icon", "aria-hidden": "true" });
  icon.append(s(doc, "path", { d: ICONS[tone] ?? ICONS.info }));
  const label = { info: "说明", success: "达成", warning: "注意", danger: "风险", neutral: "说明" }[tone];
  return h(doc, "div", { class: "ob-callout", "data-tone": tone, role: "note", "aria-label": label }, icon, h(doc, "div", { class: "ob-callout-body" }, c.title ? h(doc, "b", {}, c.title) : null, text(doc, c.text, opts)));
}

const isNum = (v: unknown) => typeof v === "number" || (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)));

/** A table whose columns sort on click (numbers as numbers), scrolling sideways when wide. */
function table(doc: Document, c: Extract<ViewComponent, { type: "table" }>) {
  let sort: { col: number; dir: 1 | -1 } | null = null;
  const tbody = h(doc, "tbody");
  const numeric = c.columns.map((_, i) => c.rows.length > 0 && c.rows.every((r) => r[i] === null || r[i] === undefined || r[i] === "" || isNum(r[i])));
  const fill = () => {
    const rows = [...c.rows];
    if (sort) {
      const { col, dir } = sort;
      rows.sort((a, b) => {
        const x = a[col], y = b[col];
        const r = numeric[col] ? Number(x ?? -Infinity) - Number(y ?? -Infinity) : String(x ?? "").localeCompare(String(y ?? ""), "zh-CN");
        return r * dir;
      });
    }
    tbody.replaceChildren(...rows.map((r) => h(doc, "tr", {}, ...c.columns.map((_, i) => h(doc, "td", numeric[i] ? { class: "num" } : {}, r[i] === null || r[i] === undefined ? "" : String(r[i]))))));
  };
  const heads = c.columns.map((name, i) => {
    const th = h(doc, "th", { scope: "col", "aria-sort": "none" });
    const b = h(doc, "button", { type: "button", title: "排序" }, name);
    b.addEventListener("click", () => {
      sort = sort?.col === i ? (sort.dir === 1 ? { col: i, dir: -1 } : null) : { col: i, dir: 1 };
      thead.querySelectorAll("th").forEach((x, j) => x.setAttribute("aria-sort", sort?.col === j ? (sort.dir === 1 ? "ascending" : "descending") : "none"));
      fill();
    });
    th.append(b);
    return th;
  });
  const thead = h(doc, "thead", {}, h(doc, "tr", {}, ...heads));
  fill();
  return h(doc, "div", { class: "ob-field" }, c.title ? h(doc, "span", { class: "ob-label" }, c.title) : null, h(doc, "div", { class: "ob-scroll" }, h(doc, "table", {}, thead, tbody)), c.note ? h(doc, "p", { class: "ob-muted" }, c.note) : null);
}

/**
 * A chart block as what charts.ts draws: events, notes on points and the start of each phase are marks over
 * the plot, a last label that is not over is said underneath, a funnel is rows with the share each step keeps.
 */
function chartSpec(c: Extract<ViewComponent, { type: "chart" }>): ChartSpec {
  const { marks, phases, partial, kind, ...rest } = c;
  if (kind === "funnel") {
    const v = c.series[0].values, share = (a: number, b: number) => (b ? `${Math.round((a / b) * 1000) / 10}%` : "—");
    return { ...rest, kind: "hbar", series: c.series.slice(0, 1), extras: [{ name: "比上一步", values: v.map((x, i) => (i ? share(x, v[i - 1]) : "")) }, { name: "占首步", values: v.map((x, i) => (i ? share(x, v[0]) : "")) }] };
  }
  const said = [...(phases ?? []).map((p) => ({ label: p.from, text: p.text, on: p.from === c.labels[0], joined: true })), ...(marks ?? []).map((m) => ({ label: m.at, text: m.series ? `${m.series}：${m.text}` : m.text, on: true, joined: true }))];
  return { ...rest, kind, ...(said.length ? { marks: said } : {}), ...(partial ? { note: [`最后一项${partial}`, c.note].filter(Boolean).join(" · ") } : {}) };
}

/** A chart at the width it gets (charts.ts redraws it when that changes); it stops following the width when its owner is redrawn. */
function chartBox(doc: Document, c: Extract<ViewComponent, { type: "chart" }>, owner: HTMLElement) {
  const box = h(doc, "div", { class: "ob-chart" });
  const stop = mountChart(box, chartSpec(c));
  resizers.set(owner, [...(resizers.get(owner) ?? []), stop]);
  return box;
}

// ------------------------------------------------------------------ questions (plugin pages)

/** Whether a field shows, given the values so far (docs/v2/kernel/interactive-ui.md, show_if). */
export function fieldVisible(f: UiField, values: Record<string, unknown>) {
  if (!f.show_if) return true;
  const v = values[f.show_if.field];
  const list = Array.isArray(v) ? v.map(String) : v === undefined || v === null || v === "" ? [] : [String(v)];
  if (f.show_if.in) return f.show_if.in.some((x) => list.includes(x));
  if (f.show_if.equals !== undefined) return list.includes(String(f.show_if.equals));
  return list.length > 0;
}

/** A field's starting value: its default, if it has one. */
export function initialValues(fields: UiField[]) {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    if ("default" in f && f.default !== undefined) out[f.id] = f.default;
    // An order starts as the one suggested; a table with the rows handed in, or one empty row.
    if (f.type === "rank") out[f.id] = f.items.map((i) => i.id);
    if (f.type === "table") out[f.id] = f.rows.length ? f.rows.map((r) => ({ ...r })) : [{}];
  }
  return out;
}

type AskData = { question: string; options: { label: string }[]; allowText: boolean; fields?: UiField[]; view?: ViewComponent[]; submitLabel?: string };

function ask(el: HTMLElement, block: BlockView, opts: { submit: (answers: Record<string, unknown>) => Promise<void> } & RenderOptions) {
  const doc = el.ownerDocument;
  const d = block.data as AskData;
  const open = block.status === "open";
  const box = h(doc, "section", { class: "ob card pad", "aria-label": "需要你回答" });
  box.append(text(doc, d.question, opts));
  if (d.view?.length) {
    const v = h(doc, "div", { class: "ob" });
    box.append(v);
    renderView(v, d.view, opts, el);
  }
  const err = h(doc, "span", { class: "ob-err", role: "alert" });
  const send = async (answers: Record<string, unknown>, button?: HTMLButtonElement) => {
    if (button) button.disabled = true;
    err.textContent = "";
    try {
      await opts.submit(answers);
    } catch (e) {
      err.textContent = (e as Error).message;
      if (button) button.disabled = false;
    }
  };
  if (!open) {
    const r = block.result as { answer?: string | null; cancelled?: boolean } | null;
    box.append(h(doc, "p", { class: "ob-muted" }, r?.cancelled ? "已失效" : "已回答"));
    if (r?.answer) box.append(h(doc, "p", { class: "ob-value" }, r.answer));
    return box;
  }
  const values: Record<string, unknown> = { ...initialValues(d.fields ?? []) };
  const note = d.allowText ? (h(doc, d.fields?.length ? "textarea" : "input", { class: d.fields?.length ? "textarea" : "input", rows: 2, placeholder: d.fields?.length ? "补充说明（可不填）" : d.options.length ? "也可以写别的回答" : "你的回答", "aria-label": "文字回答" }) as HTMLInputElement) : null;
  if (d.fields?.length) {
    const list = h(doc, "div", { class: "ob" });
    const redraw = () => list.replaceChildren(...d.fields!.filter((f) => fieldVisible(f, values)).map((f) => fieldEl(doc, block.id, f, values, redraw)));
    redraw();
    box.append(list);
    if (note) box.append(note);
    const button = h(doc, "button", { type: "button", class: "btn primary" }, d.submitLabel || "提交") as HTMLButtonElement;
    button.addEventListener("click", () => send({ value: values, ...(note?.value.trim() ? { text: note.value.trim() } : {}) }, button));
    box.append(h(doc, "div", { class: "ob-foot" }, err, h(doc, "span", { class: "ob-spacer" }), button));
    return box;
  }
  if (d.options.length) box.append(h(doc, "div", { class: "ob-options" }, ...d.options.map((o, i) => {
    const b = h(doc, "button", { type: "button", class: `btn sm${i === 0 ? " primary" : ""}` }, o.label) as HTMLButtonElement;
    b.addEventListener("click", () => send({ choice: i, ...(note?.value.trim() ? { text: note.value.trim() } : {}) }, b));
    return b;
  })));
  if (note) {
    const b = h(doc, "button", { type: "button", class: "btn sm" }, "回答") as HTMLButtonElement;
    b.addEventListener("click", () => note.value.trim() && send({ text: note.value.trim() }, b));
    box.append(h(doc, "div", { class: "ob-foot" }, note, b));
  }
  box.append(err);
  return box;
}

/** One field with plain controls (choices are buttons; dates use the page's native inputs). */
function fieldEl(doc: Document, blockId: string, f: UiField, values: Record<string, unknown>, redraw: () => void) {
  const labelId = `ob-${blockId}-${f.id}`;
  const label = h(doc, "span", { class: "ob-label", id: labelId }, f.label, f.required ? h(doc, "span", { class: "ob-req", "aria-hidden": "true" }, "*") : null);
  const help = f.help ? h(doc, "span", { class: "ob-muted" }, f.help) : null;
  const set = (v: unknown, again = false) => {
    values[f.id] = v;
    if (again) redraw();
  };
  const dependents = true; // a later field may depend on this one: redraw on choices (cheap).
  let control: HTMLElement;
  switch (f.type) {
    case "textarea":
      control = h(doc, "textarea", { class: "textarea", rows: 3, placeholder: f.placeholder, "aria-labelledby": labelId, oninput: (e) => set((e.target as HTMLTextAreaElement).value) });
      (control as HTMLTextAreaElement).value = String(values[f.id] ?? "");
      break;
    case "text":
    case "number":
    case "date":
    case "datetime": {
      const type = f.type === "datetime" ? "datetime-local" : f.type;
      control = h(doc, "input", { class: "input", type, placeholder: "placeholder" in f ? f.placeholder : undefined, min: "min" in f ? f.min : undefined, max: "max" in f ? f.max : undefined, "aria-labelledby": labelId, oninput: (e) => set((e.target as HTMLInputElement).value), onchange: () => redraw() });
      (control as HTMLInputElement).value = String(values[f.id] ?? "");
      break;
    }
    case "toggle": {
      const b = h(doc, "button", { type: "button", class: "btn sm ob-opt", "aria-pressed": String(!!values[f.id]), "aria-labelledby": labelId }, values[f.id] ? "是" : "否");
      b.addEventListener("click", () => set(!values[f.id], dependents));
      control = b;
      break;
    }
    case "pick":
      control = h(doc, "div", { class: "ob-cards", role: "radiogroup", "aria-labelledby": labelId }, ...f.items.map((i) => {
        const b = cardBody(doc, h(doc, "button", { type: "button", role: "radio", class: "ob-pcard", "aria-checked": String(values[f.id] === i.id) }), i);
        b.addEventListener("click", () => set(i.id, dependents));
        return b;
      }));
      break;
    case "rank": {
      const order = values[f.id] as string[];
      control = h(doc, "ol", { class: "ob-rank", "aria-labelledby": labelId }, ...order.map((id, i) => {
        const it = f.items.find((x) => x.id === id)!;
        const move = (d: number) => {
          const next = [...order];
          [next[i], next[i + d]] = [next[i + d], next[i]];
          set(next, true);
        };
        return h(doc, "li", { class: "ob-check" }, h(doc, "span", {}, `${i + 1}. ${it.title}`), h(doc, "span", { class: "ob-options" },
          h(doc, "button", { type: "button", class: "btn sm", disabled: i === 0, "aria-label": `${it.title} 上移`, onclick: () => move(-1) }, "上移"),
          h(doc, "button", { type: "button", class: "btn sm", disabled: i === order.length - 1, "aria-label": `${it.title} 下移`, onclick: () => move(1) }, "下移")));
      }));
      break;
    }
    case "table": {
      const rows = values[f.id] as Record<string, unknown>[];
      const head = h(doc, "tr", {}, ...f.columns.map((c) => h(doc, "th", {}, c.label)), h(doc, "th", {}, ""));
      const body = rows.map((r, i) => h(doc, "tr", {}, ...f.columns.map((c) => {
        const input = (c.type === "choice"
          ? h(doc, "select", { class: "input", "aria-label": `第 ${i + 1} 行 ${c.label}` }, h(doc, "option", { value: "" }, ""), ...(c.options ?? []).map((o) => h(doc, "option", { value: o }, o)))
          : h(doc, "input", { class: "input", type: c.type === "number" ? "number" : "text", "aria-label": `第 ${i + 1} 行 ${c.label}` })) as HTMLInputElement;
        input.value = r[c.id] == null ? "" : String(r[c.id]);
        input.addEventListener("input", () => (r[c.id] = input.value));
        return h(doc, "td", {}, input);
      }), h(doc, "td", {}, h(doc, "button", { type: "button", class: "btn sm", "aria-label": `删除第 ${i + 1} 行`, onclick: () => set(rows.filter((_, j) => j !== i), true) }, "删除"))));
      const add = h(doc, "button", { type: "button", class: "btn sm", disabled: rows.length >= f.max_rows, onclick: () => set([...rows, {}], true) }, "加一行");
      control = h(doc, "div", { class: "ob-field" }, h(doc, "div", { class: "ob-scroll" }, h(doc, "table", { "aria-labelledby": labelId }, h(doc, "thead", {}, head), h(doc, "tbody", {}, ...body))), add);
      break;
    }
    case "checklist": {
      const map = ((values[f.id] as Record<string, { choice: string; note?: string }> | undefined) ?? {});
      values[f.id] = map;
      control = h(doc, "div", { role: "group", "aria-labelledby": labelId }, ...f.items.map((it) => {
        const row = h(doc, "div", { class: "ob-check" }, h(doc, "span", {}, it.title), it.detail ? h(doc, "span", { class: "ob-muted ob-text" }, it.detail) : null);
        const group = h(doc, "div", { class: "ob-options", role: "radiogroup", "aria-label": it.title }, ...f.choices.map((c) => {
          const b = h(doc, "button", { type: "button", role: "radio", class: "btn sm ob-opt", "aria-checked": String(map[it.id]?.choice === c) }, c);
          b.addEventListener("click", () => {
            map[it.id] = { ...map[it.id], choice: c };
            group.querySelectorAll("button").forEach((x) => x.setAttribute("aria-checked", String(x.textContent === c)));
          });
          return b;
        }));
        row.append(group);
        if (f.note) {
          const n = h(doc, "input", { class: "input", placeholder: "备注（可不填）", "aria-label": `${it.title} 的备注` }) as HTMLInputElement;
          n.value = map[it.id]?.note ?? "";
          n.addEventListener("input", () => (map[it.id] = { choice: map[it.id]?.choice ?? "", note: n.value }));
          row.append(n);
        }
        return row;
      }));
      break;
    }
    default: {
      // choice, multi, scale: buttons (single: radio group; several: toggles; scale: 1–5).
      const options = f.type === "scale" ? ["1", "2", "3", "4", "5"] : (f as { options: string[] }).options;
      const multi = f.type === "multi";
      control = h(doc, "div", { class: "ob-options", role: multi ? "group" : "radiogroup", "aria-labelledby": labelId }, ...options.map((o) => {
        const cur = values[f.id];
        const on = multi ? ((cur as string[] | undefined) ?? []).includes(o) : String(cur ?? "") === o;
        const b = h(doc, "button", { type: "button", class: "btn sm ob-opt", ...(multi ? { "aria-pressed": String(on) } : { role: "radio", "aria-checked": String(on) }) }, o);
        b.addEventListener("click", () => {
          if (multi) {
            const next = new Set((values[f.id] as string[] | undefined) ?? []);
            next.has(o) ? next.delete(o) : next.add(o);
            set([...next], dependents);
          } else set(f.type === "scale" ? Number(o) : o, dependents);
        });
        return b;
      }));
    }
  }
  return h(doc, "div", { class: "ob-field" }, label, help, control);
}
