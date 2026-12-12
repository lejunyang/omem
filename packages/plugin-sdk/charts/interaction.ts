import { type ChartSpec, withUnit, colorOf } from "./values.ts";
import { h } from "./dom.ts";

export type TipRow = { key: string; name: string; value: string };
/** The one tooltip of a chart: values lead, series names follow, each keyed by its colour. */
export function tooltip(doc: Document, plot: HTMLElement) {
  const tip = h(doc, "div", { class: "oc-tip", role: "status", hidden: true });
  plot.append(tip);
  return {
    show(x: number, y: number, title: string, rowsOut: TipRow[]) {
      tip.replaceChildren(
        h(doc, "div", { class: "oc-tip-title" }, title),
        ...rowsOut.map((r) => h(doc, "div", { class: "oc-tip-row" }, h(doc, "i", { style: `background:${r.key}` }), h(doc, "b", {}, r.value), h(doc, "span", {}, r.name))),
      );
      tip.hidden = false;
      const pw = plot.clientWidth, tw = tip.offsetWidth, th = tip.offsetHeight;
      const left = x + 14 + tw > pw ? Math.max(0, x - 14 - tw) : x + 14;
      tip.style.left = `${left}px`;
      tip.style.top = `${Math.max(0, Math.min(y - th / 2, plot.clientHeight - th))}px`;
    },
    hide() {
      tip.hidden = true;
    },
  };
}

/** Pointer and keyboard over a chart: `at` turns a position into a slot (or -1); arrows step through the slots; Enter opens the slot's records. */
export function hover(plot: HTMLElement, target: SVGElement, slots: number, at: (x: number, y: number) => number, show: (i: number, y: number) => void, hide: () => void, open?: (i: number, x: number, y: number) => void) {
  let current = -1;
  const go = (i: number, y = -1) => {
    if (i === current && y < 0) return;
    current = i;
    if (i < 0) hide();
    else show(i, y);
  };
  const local = (e: Event) => {
    const r = plot.getBoundingClientRect();
    return [(e as PointerEvent).clientX - r.left, (e as PointerEvent).clientY - r.top] as const;
  };
  target.addEventListener("pointermove", (e) => {
    const [x, y] = local(e);
    go(at(x, y), y);
  });
  target.addEventListener("pointerleave", () => go(-1));
  if (open) target.addEventListener("click", (e) => {
    const [x, y] = local(e);
    const i = at(x, y);
    if (i >= 0) open(i, x, y);
  });
  plot.addEventListener("focus", () => go(Math.max(0, current)));
  plot.addEventListener("blur", () => go(-1));
  plot.addEventListener("keydown", (e) => {
    const k = (e as KeyboardEvent).key;
    if (k === "ArrowRight" || k === "ArrowDown") go(Math.min(slots - 1, current + 1));
    else if (k === "ArrowLeft" || k === "ArrowUp") go(Math.max(0, current - 1));
    else if (k === "Home") go(0);
    else if (k === "End") go(slots - 1);
    else if (k === "Escape") go(-1);
    else if (k === "Enter" && open && current >= 0) open(current, -1, -1);
    else return;
    e.preventDefault();
  });
}

export function follow(doc: Document, href: string | undefined) {
  if (!href) return;
  const win = doc.defaultView;
  if (win) win.location.href = href;
}

/** A short legend: a key per series (a little ladder for columns, a stroke for lines), with its total when the series add up. */
export function legend(doc: Document, d: ChartSpec, totals: boolean) {
  return h(doc, "div", { class: "oc-legend" }, ...d.series.map((ser, si) => h(doc, "span", { class: "oc-key" },
    h(doc, "i", { class: d.kind === "line" ? "line" : "", style: `--k:${colorOf(d, si)}` }),
    ser.name,
    totals ? h(doc, "b", {}, withUnit(ser.values.reduce((a, b) => a + b, 0), d.unit)) : null)));
}

/** Labels at the right of the plot (line ends, a stack's parts), pushed apart so they never overlap and kept inside [top, bottom]. */
export function spread<T extends { ty: number }>(items: T[], top: number, bottom: number, gap = 14): T[] {
  const placed = [...items].sort((a, b) => a.ty - b.ty);
  for (let i = 1; i < placed.length; i++) placed[i].ty = Math.max(placed[i].ty, placed[i - 1].ty + gap);
  const over = placed.length ? placed[placed.length - 1].ty - bottom : 0;
  if (over > 0) for (const p of placed) p.ty -= over;
  for (let i = placed.length - 2; i >= 0; i--) placed[i].ty = Math.min(placed[i].ty, placed[i + 1].ty - gap);
  if (placed.length && placed[0].ty < top) {
    const by = top - placed[0].ty;
    for (const p of placed) p.ty += by;
  }
  return placed;
}
