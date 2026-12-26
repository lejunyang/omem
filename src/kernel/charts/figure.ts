import { Pen, textWidth, wrap, type Box, type Drawing } from "./pen.ts";
import type { Theme } from "./theme.ts";

/** One series (or reading of the picture) named beside a swatch shaped like its mark. */
export type Key = { name: string; color: string; shape?: "box" | "line" | "dot" | "ring" };
export type Panel = { heading?: string; sub?: string; keys?: Key[]; draw: Drawing };
export type Figure = { title: string; sub?: string; panels: Panel[]; foot?: string; width: number; beside?: boolean };
/** `notes`: how many marks became numbers explained under the picture. */
export type Drawn = { width: number; height: number; svg: string; notes: number };

/**
 * One picture: headline, what is measured, the drawings, the numbered notes, the source line. It is laid
 * out at the width it will be shown at, so text keeps a readable size; only the pixels are scaled up
 * (render.ts). The height follows the content.
 */
export function figure(th: Theme, spec: Figure): Drawn {
  const g = new Pen(th), narrow = spec.width < 600, pad = narrow ? th.padS : th.pad, x = pad, w = spec.width - pad * 2, size = narrow ? th.titleS : th.title;
  let y = th.top;
  if (th.kicker) { g.rect(x, y, 34, 4, th.kicker); y += 13; }
  for (const l of wrap(spec.title, w, size, th.serifTitle ? "serif" : 600)) { g.text(x, y + size, l, { size, weight: th.serifTitle ? "serif" : 600, serif: th.serifTitle }); y += size * 1.4; }
  if (spec.sub) for (const l of wrap(spec.sub, w, 12.5)) { g.text(x, y + 14, l, { size: 12.5, fill: th.sub }); y += 19; }
  y += 12;
  y += (spec.beside && spec.panels.length > 1 ? beside : stacked)(g, spec.panels, { x, y, w });
  if (g.notes.length) y = noteList(g, { x, y: y + 14, w });
  if (spec.foot) {
    y += 12;
    if (th.footRule) { g.line(x, y, x + w, y, th.grid); y += 6; }
    for (const l of wrap(spec.foot, w, 11)) { g.text(x, y + 12, l, { size: 11, fill: th.muted }); y += 16; }
  }
  const W = spec.width, H = Math.ceil(y + th.bottom);
  // White under the rounded corners: a picture with see-through corners looks broken in dark mode.
  const back = `<rect width="${W}" height="${H}" fill="${th.panel ? "#ffffff" : th.surface}"/>${th.panel ? `<rect width="${W}" height="${H}" rx="14" fill="${th.surface}"/>` : ""}`;
  return { width: W, height: H, notes: g.notes.length, svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><defs>${g.defs.join("")}</defs>${back}<g font-family="${th.sans}">${g.out.join("\n")}</g></svg>` };
}

function panel(g: Pen, p: Panel, { x, y, w }: Box) {
  let cy = y;
  if (p.heading) {
    g.text(x, cy + 12, p.heading, { size: 13, weight: 600 });
    const at = x + textWidth(p.heading, 13, 600) + 10;
    if (p.sub && at + textWidth(p.sub, 11.5) <= x + w) g.text(at, cy + 12, p.sub, { size: 11.5, fill: g.th.sub });
    else if (p.sub) for (const l of wrap(p.sub, w, 11.5)) { cy += 17; g.text(x, cy + 12, l, { size: 11.5, fill: g.th.sub }); }
    cy += 24;
  }
  if (p.keys?.length) cy += keys(g, p.keys, { x, y: cy - 2, w }) + 6;
  return cy + p.draw(g, { x, y: cy, w }) - y;
}
function stacked(g: Pen, panels: Panel[], { x, y, w }: Box) {
  let cy = y;
  panels.forEach((p, i) => { if (i) cy += 26; cy += panel(g, p, { x, y: cy, w }); });
  return cy - y;
}
function beside(g: Pen, panels: Panel[], { x, y, w }: Box) {
  const gap = 36, each = (w - gap * (panels.length - 1)) / panels.length;
  return Math.max(...panels.map((p, i) => panel(g, p, { x: x + i * (each + gap), y, w: each })));
}

function keys(g: Pen, items: Key[], { x, y, w }: Box) {
  let cx = x, cy = y;
  for (const k of items) {
    const lead = k.shape === "line" ? 21 : 18, full = lead + textWidth(k.name, 12) + 18;
    if (cx + full - 18 > x + w && cx > x) { cx = x; cy += 20; }
    if (k.shape === "line") g.line(cx, cy + 8, cx + 14, cy + 8, k.color, { w: 2.5, cap: "round" });
    else if (k.shape === "dot") g.dot(cx + 6, cy + 8, 4.5, k.color);
    else if (k.shape === "ring") g.dot(cx + 6, cy + 8, 4.5, g.th.surface, { stroke: k.color });
    else g.rect(cx + 1, cy + 3, 10, 10, k.color, { r: Math.min(3, g.th.barR) });
    g.text(cx + lead, cy + 12.4, k.name, { fill: g.th.sub });
    cx += full;
  }
  return cy - y + 18;
}

/** The numbers on the picture explained underneath, in as many columns as fit; returns where they end. */
function noteList(g: Pen, { x, y, w }: Box) {
  const cols = w > 700 ? 2 : 1, each = (w - (cols - 1) * 28) / cols, half = Math.ceil(g.notes.length / cols);
  const dateW = Math.max(0, ...g.notes.map((n) => (n.date ? textWidth(n.date, 12, 600) + 10 : 0)));
  let bottom = y;
  const notes = g.notes.map((n, i) => ({ ...n, i, lines: wrap(n.text, each - 24 - dateW, 12) }));
  for (let c = 0; c < cols; c++) {
    let cy = y;
    for (const n of notes.slice(c * half, (c + 1) * half)) {
      const cx = x + c * (each + 28);
      g.badge(cx + 8, cy + 9, n.i + 1);
      if (n.date) g.text(cx + 24, cy + 13, n.date, { weight: 600 });
      n.lines.forEach((l, k) => g.text(cx + 24 + dateW, cy + 13 + k * 18, l, { fill: g.th.sub }));
      cy += n.lines.length * 18 + 6;
    }
    bottom = Math.max(bottom, cy);
  }
  return bottom;
}
