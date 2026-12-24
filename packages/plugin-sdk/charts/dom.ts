const EASE = "cubic-bezier(.22,.7,.25,1)";
const CSS = `
.oc { display: grid; gap: 10px; min-width: 0; color: var(--ink); }
.oc-head { display: grid; gap: 2px; min-width: 0; }
.oc-title { font-size: 14px; font-weight: 650; letter-spacing: -0.005em; color: var(--ink); overflow-wrap: anywhere; }
.oc-sub { font-size: 12px; color: var(--muted); overflow-wrap: anywhere; }
.oc-note { margin: 0; font-size: 12px; color: var(--muted); overflow-wrap: anywhere; }
.oc-foot { margin: 0; font-size: 10.5px; letter-spacing: .14em; color: var(--muted); opacity: .85; text-align: center; overflow-wrap: anywhere; }
.oc-plot { position: relative; outline: none; border-radius: 6px; min-width: 0; }
.oc-plot:focus-visible { box-shadow: 0 0 0 2px var(--accent); }
.oc-plot > svg { width: 100%; height: auto; display: block; overflow: visible; touch-action: pan-y; }
.oc-plot.clickable > svg { cursor: pointer; }
.oc-base { stroke: var(--chart-axis); stroke-width: 1; shape-rendering: crispEdges; }
.oc-tick { stroke: var(--chart-axis); stroke-width: 1; shape-rendering: crispEdges; }
.oc-tick.major { stroke: var(--muted); }
.oc-goal { stroke: var(--ink-2); stroke-width: 1; stroke-dasharray: 2 3; opacity: .75; }
.oc-cross { stroke: var(--ink-2); stroke-width: 1; opacity: .55; shape-rendering: crispEdges; }
.oc-axis { fill: var(--muted); font: 500 10px var(--sans); letter-spacing: .1em; }
.oc-val { fill: var(--ink-2); font: 500 10.5px var(--sans); font-variant-numeric: tabular-nums; }
.oc-val.key { fill: var(--ink); font-weight: 700; font-size: 12px; }
.oc-val.accent { fill: var(--chart-accent); }
.oc-name { fill: var(--muted); font: 500 10.5px var(--sans); letter-spacing: .08em; }
.oc-dot { stroke: var(--chart-surface, var(--panel)); stroke-width: 1.5; }
.oc-hollow { fill: var(--chart-surface, var(--panel)); stroke-width: 1.25; }
.oc-rung { shape-rendering: crispEdges; }
.oc-col, .oc-series, .oc-part { transition: opacity .18s; }
.oc-hovering .oc-col:not(.on), .oc-hovering .oc-series:not(.on), .oc-hovering .oc-part:not(.on) { opacity: .26; }
.oc-legend { display: flex; flex-wrap: wrap; gap: 4px 16px; font-size: 11.5px; letter-spacing: .06em; color: var(--ink-2); }
.oc-key { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
.oc-key i { width: 9px; height: 7px; flex: none; background: repeating-linear-gradient(to bottom, var(--k) 0 1.5px, transparent 1.5px 3px); }
.oc-key i.line { height: 2px; width: 12px; background: var(--k); }
.oc-key b { font-weight: 650; color: var(--ink); font-variant-numeric: tabular-nums; letter-spacing: 0; }
.oc-tip { position: absolute; z-index: 3; pointer-events: none; background: var(--panel); border: 1px solid var(--line); border-radius: 8px; box-shadow: var(--shadow); padding: 7px 10px; font-size: 12px; line-height: 1.5; min-width: 110px; white-space: nowrap; }
.oc-tip-title { color: var(--muted); margin-bottom: 2px; letter-spacing: .06em; font-size: 11px; }
.oc-tip-row { display: flex; align-items: center; gap: 8px; }
.oc-tip-row i { width: 8px; height: 2px; flex: none; }
.oc-tip-row b { color: var(--ink); font-weight: 650; font-variant-numeric: tabular-nums; }
.oc-tip-row span { color: var(--ink-2); }
.oc details summary { cursor: pointer; color: var(--muted); font-size: 12px; width: fit-content; }
.oc-scroll { overflow-x: auto; max-width: 100%; }
.oc table { border-collapse: collapse; font-size: 12.5px; margin-top: 6px; }
.oc th, .oc td { border-bottom: 1px solid var(--line); padding: 4px 12px 4px 0; text-align: left; font-weight: 400; vertical-align: top; }
.oc thead th { color: var(--muted); font-weight: 550; white-space: nowrap; }
.oc td.num { text-align: right; font-variant-numeric: tabular-nums; }
.oc td a { color: inherit; }
.oc table.oc-wide { width: 100%; }
.oc table.oc-wide thead th { min-width: 4.5em; white-space: normal; text-align: right; vertical-align: bottom; }
.oc table.oc-wide tbody th, .oc table.oc-wide td { white-space: nowrap; }
/* rows: a ranking, long names, several measures side by side */
.oc-rows { display: grid; gap: 1px; min-width: 0; --label-w: 9.5em; }
.oc-row { display: grid; grid-template-columns: minmax(0, var(--label-w)) minmax(48px, 1fr) var(--extras, 0); align-items: center; column-gap: 14px; padding: 4px 0; font-size: 13px; color: inherit; text-decoration: none; min-width: 0; transition: opacity .18s; }
.oc-row.head { padding-top: 0; padding-bottom: 0; font-size: 10.5px; letter-spacing: .1em; color: var(--muted); }
.oc-rows:hover > .oc-row:not(.head):not(:hover) { opacity: .4; }
a.oc-row:focus-visible, .oc-row a:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; border-radius: 2px; }
a.oc-row:hover .oc-row-label { text-decoration: underline; text-underline-offset: 2px; }
.oc-row-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ink-2); }
.oc-row-label.key { color: var(--ink); font-weight: 650; }
.oc-bars { position: relative; display: grid; gap: 3px; min-width: 0; padding: 1px 0; }
.oc-track { position: relative; height: 14px; margin-right: var(--room, 3em); margin-left: var(--room-left, 0); display: block; color: inherit; text-decoration: none; }
.oc-bars.multi { gap: 4px; padding: 3px 0; }
.oc-row.multi { padding: 7px 0; }
.oc-row.multi + .oc-row.multi { border-top: 1px solid var(--chart-grid); }
.oc-bars.multi .oc-track { height: 11px; }
.oc-bars.multi .oc-bar-v { font-size: 11px; }
.oc-ticks { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; }
.oc-ticks line { vector-effect: non-scaling-stroke; shape-rendering: crispEdges; }
.oc-thin { position: absolute; top: 50%; height: 2px; transform: translateY(-50%); }
.oc-bar-v { position: absolute; top: 50%; transform: translateY(-50%); padding: 0 7px; font-size: 11.5px; line-height: 1; color: var(--ink-2); white-space: nowrap; font-variant-numeric: tabular-nums; }
.oc-bar-v.key { color: var(--ink); font-weight: 700; }
.oc-bar-v small { margin-left: 5px; font-size: 10.5px; letter-spacing: .08em; color: var(--muted); font-weight: 500; }
.oc-goal-v { position: absolute; top: -5px; bottom: -5px; border-left: 1px dashed var(--ink-2); opacity: .5; pointer-events: none; }
.oc-goal-label { position: relative; height: 14px; font-size: 10.5px; letter-spacing: .1em; color: var(--muted); }
.oc-goal-label span { position: absolute; bottom: 0; transform: translateX(-50%); white-space: nowrap; }
.oc-extras { display: grid; grid-template-columns: repeat(var(--n, 1), minmax(3.6em, auto)); column-gap: 12px; justify-content: end; text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.oc-extras a { color: inherit; text-decoration: none; }
.oc-extras a:hover { text-decoration: underline; }
.oc-extras small { margin-left: 2px; font-size: 11px; color: var(--muted); }
/* shares */
.oc-total { fill: var(--ink); font: 650 26px var(--sans); letter-spacing: -0.01em; font-variant-numeric: tabular-nums; }
/* figures */
.oc-mgroup { display: grid; gap: 10px; min-width: 0; container-type: inline-size; }
.oc-mtitle { font-size: 14px; font-weight: 650; }
.oc-metrics { display: grid; grid-template-columns: repeat(var(--cols, 3), minmax(0, 1fr)); row-gap: 18px; overflow: hidden; }
@container (max-width: 520px) { .oc-metrics { grid-template-columns: repeat(var(--cols-narrow, 2), minmax(0, 1fr)); } }
.oc-metric { display: grid; gap: 3px; align-content: start; min-width: 0; padding: 2px 18px; margin-left: -1px; border-left: 1px solid var(--line); color: inherit; text-decoration: none; }
a.oc-metric, button.oc-metric { border-radius: 0 6px 6px 0; }
button.oc-metric { font: inherit; text-align: left; background: none; border: 0; border-left: 1px solid var(--line); padding-top: 6px; padding-bottom: 8px; cursor: pointer; transition: background-color .15s, box-shadow .15s; }
a.oc-metric:hover, button.oc-metric:hover { background: var(--hover); }
a.oc-metric:focus-visible, button.oc-metric:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
button.oc-metric[aria-expanded="true"] { background: var(--accent-soft, var(--hover)); box-shadow: inset 0 -2px 0 var(--accent); }
.oc-mlabel { color: var(--muted); font-size: 11.5px; letter-spacing: .1em; overflow-wrap: anywhere; }
.oc-mtag { display: inline-block; margin-left: 6px; padding: 0 6px; border-radius: 999px; background: var(--warn-soft, var(--hover)); color: var(--warn, var(--ink-2)); font-size: 10.5px; letter-spacing: .04em; line-height: 17px; vertical-align: 1px; white-space: nowrap; }
.oc-mvalue { display: flex; align-items: baseline; gap: 4px; min-width: 0; }
.oc-mvalue b { font: 650 30px/1.15 var(--sans); letter-spacing: -0.02em; color: var(--ink); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.oc-mvalue span { color: var(--muted); font-size: 12px; letter-spacing: .06em; }
.oc-mfoot { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 8px; font-size: 12px; color: var(--muted); }
.oc-delta { font-weight: 600; font-variant-numeric: tabular-nums; color: var(--ink-2); }
.oc-delta[data-tone="good"] { color: var(--ok); }
.oc-delta[data-tone="bad"] { color: var(--danger); }
.oc-even .oc-metrics { grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); }
@container (max-width: 520px) { .oc-even .oc-metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.oc-mpending { display: flex; align-items: center; min-height: 34.5px; font-size: 12.5px; color: var(--ink-2); }
.oc-even .oc-mlabel { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; overflow-wrap: anywhere; line-height: 1.5; }
.oc-even .oc-mfoot { flex-wrap: nowrap; overflow: hidden; white-space: nowrap; }
.oc-even .oc-mfoot > span:last-child { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.oc-even .oc-mfoot > .oc-delta { flex: none; }
.oc-spark { width: 100%; max-width: 150px; height: auto; display: block; margin-top: 6px; overflow: visible; }
.oc-spark-hair { stroke: var(--chart-seq-2); stroke-width: 1; }
.oc-spark-line { fill: none; stroke: var(--chart-seq-3); stroke-width: 1.25; stroke-linejoin: round; stroke-linecap: round; }
.oc-spark-dot { fill: var(--chart-seq-4); }
@media (max-width: 520px) { .oc-mvalue b { font-size: 26px; } .oc-rows { --label-w: 7em; } }
/* entrance: drawn in once, paused until the chart is in view */
.oc-anim .oc-m { animation-duration: var(--t, 220ms); animation-timing-function: ${EASE}; animation-fill-mode: both; animation-delay: var(--d, 0ms); animation-play-state: paused; }
.oc-anim.oc-run .oc-m { animation-play-state: running; }
.oc-anim .oc-m.in { animation-name: oc-in; }
.oc-anim .oc-m.up { animation-name: oc-up; }
.oc-anim .oc-m.grow { animation-name: oc-grow; transform-box: fill-box; transform-origin: 50% 100%; }
.oc-anim .oc-m.draw { animation-name: oc-draw; animation-timing-function: cubic-bezier(.45,.05,.35,1); }
.oc-anim .oc-m.wipe { animation-name: oc-wipe; animation-timing-function: cubic-bezier(.3,.6,.3,1); }
.oc-anim .oc-m.pop { animation-name: oc-pop; transform-box: fill-box; transform-origin: center; }
@keyframes oc-in { from { opacity: 0; } }
@keyframes oc-up { from { opacity: 0; transform: translateY(4px); } }
@keyframes oc-grow { from { transform: scaleY(0); } }
@keyframes oc-draw { from { stroke-dashoffset: 1; } }
@keyframes oc-wipe { from { clip-path: inset(0 100% 0 0); } }
@keyframes oc-pop { from { opacity: 0; transform: scale(.3); } }
@media (prefers-reduced-motion: reduce) { .oc-anim .oc-m { animation: none !important; } }
`;

export function ensureChartStyle(doc: Document) {
  if (doc.getElementById("omem-chart-style")) return;
  const st = doc.createElement("style");
  st.id = "omem-chart-style";
  st.textContent = CSS;
  doc.head.appendChild(st);
}

// ------------------------------------------------------------------ DOM helpers
type Attrs = Record<string, string | number | boolean | undefined>;
export function h(doc: Document, tag: string, attrs: Attrs = {}, ...children: (Node | string | null | undefined | false)[]) {
  const el = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== false) el.setAttribute(k, v === true ? "" : String(v));
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(typeof c === "string" ? doc.createTextNode(c) : c);
  return el;
}
const NS = "http://www.w3.org/2000/svg";
export function s(doc: Document, tag: string, attrs: Record<string, string | number | undefined> = {}, text?: string) {
  const el = doc.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined) el.setAttribute(k, String(v));
  if (text !== undefined) el.textContent = text;
  return el;
}
/** A link when there is somewhere to go, a plain element otherwise. */
export const linkOr = (doc: Document, href: string | undefined, cls: string, attrs: Attrs = {}) => h(doc, href ? "a" : "div", { class: cls, ...(href ? { href } : {}), ...attrs });
/** Mark an element for the entrance: its animation (in, up, grow, draw, wipe, pop), when it starts and how long it takes. */
export function anim(el: Element, kind: string, delay: number, dur?: number) {
  el.classList.add("oc-m", kind);
  const style = `--d:${Math.round(delay)}ms${dur ? `;--t:${Math.round(dur)}ms` : ""}`;
  const prev = el.getAttribute("style");
  el.setAttribute("style", prev ? `${prev};${style}` : style);
  return el;
}

// ------------------------------------------------------------------ motion
let motionOn = true;
/** Turn the entrance motion off (or back on) for charts drawn from now on, e.g. for screenshots. */
export function setChartMotion(on: boolean) {
  motionOn = on;
}
function motionWanted(doc: Document) {
  const win = doc.defaultView;
  if (!motionOn || !win || typeof win.IntersectionObserver === "undefined") return false;
  if (doc.documentElement.dataset.chartMotion === "off") return false;
  return !(typeof win.matchMedia === "function" && win.matchMedia("(prefers-reduced-motion: reduce)").matches);
}
/**
 * Hold `el`'s marked marks at their start until it first comes into view, then play them once and
 * run `start` (numbers counting up). Returns a stop for the observer.
 */
export function playWhenSeen(el: HTMLElement, start?: () => void): () => void {
  const doc = el.ownerDocument;
  if (!motionWanted(doc)) return () => {};
  el.classList.add("oc-anim");
  const io = new (doc.defaultView as Window & typeof globalThis).IntersectionObserver((entries) => {
    if (!entries.some((e) => e.isIntersecting)) return;
    io.disconnect();
    if (el.closest("[data-chart-still]")) return el.classList.remove("oc-anim");
    el.classList.add("oc-run");
    start?.();
    // Once played, the marks are plain again (a redraw or a theme change does not replay them).
    const longest = Math.max(0, ...Array.from(el.querySelectorAll<HTMLElement | SVGElement>(".oc-m")).map((m) => (parseFloat(m.style.getPropertyValue("--d")) || 0) + (parseFloat(m.style.getPropertyValue("--t")) || 220)));
    setTimeout(() => el.classList.remove("oc-anim", "oc-run"), longest + 60);
  }, { threshold: 0.2 });
  io.observe(el);
  return () => io.disconnect();
}
/** A number in `el` counted up from zero to what it says, in the same format (digits after the point, separators, a suffix like 万). */
export function countUp(el: Element, dur = 800) {
  const text = el.textContent ?? "";
  const m = text.match(/^([^\d-]*)(-?[\d,]+(?:\.\d+)?)(.*)$/);
  const win = el.ownerDocument.defaultView;
  if (!m || !win) return;
  const target = Number(m[2].replace(/,/g, ""));
  if (!Number.isFinite(target) || target === 0) return;
  const decimals = (m[2].split(".")[1] ?? "").length;
  const grouped = m[2].includes(",");
  const fmt = (v: number) => `${m[1]}${grouped ? v.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals }) : v.toFixed(decimals)}${m[3]}`;
  const t0 = win.performance.now();
  const step = (now: number) => {
    const p = Math.min(1, (now - t0) / dur);
    el.textContent = p >= 1 ? text : fmt(target * (1 - (1 - p) ** 3));
    if (p < 1) win.requestAnimationFrame(step);
  };
  win.requestAnimationFrame(step);
}
