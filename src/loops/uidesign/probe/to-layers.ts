/**
 * A page snapshot as layers for omem's Figma plugin to draw (docs/v2/loops/ui-design.md §9.3, “按原型生成
 * 图层”). Pure: a `Probe` and the spec in, a `CanvasLayer` tree out.
 *
 * - a node recognized as a library component whose spec entry has a Figma key becomes an instance of
 *   it (component set, variant values as the snapshot read them);
 * - a custom block, and everything else, is drawn from its styles: a frame with its fill, border,
 *   radius, shadow and auto layout, a text with its type;
 * - a color, spacing, radius or type size equal to a spec token that has a variable key
 *   (`tokens.figmaVars`) is bound to that variable; other values are written out.
 */
import type { CanvasLayer, CanvasNumber, CanvasPaint } from "../canvas-layers.ts";
import { borderParts, colorDistance, parseColor, shadowParts, type Rgba } from "../check/values.ts";
import type { ComponentEntry, Probe, ProbeNode, Spec } from "../types.ts";

export type ProbeLayersStats = { nodes: number; instances: number; custom: number; bound: number; written: number; skipped: number; unknownComps: string[] };
export type ProbeLayers = { root: CanvasLayer; stats: ProbeLayersStats; notes: string[] };

const MAX_NODES = 1500;
const hex2 = (n: number) => Math.round(Math.min(255, Math.max(0, n))).toString(16).padStart(2, "0");
/** RGBA as `#rrggbb` / `#rrggbbaa` (what the plugin takes). */
export const rgbaHex = (c: Rgba) => `#${hex2(c[0])}${hex2(c[1])}${hex2(c[2])}${c[3] < 0.999 ? hex2(c[3] * 255) : ""}`;

/** What binds a value to a spec token's variable: token name → variable key, by kind. */
type Binder = { color: (c: Rgba) => CanvasPaint; num: (kind: "space" | "radius" | "fontSize", n: number) => CanvasNumber; counts: { bound: number; written: number } };

function binder(spec: Spec | null): Binder {
  const vars = spec?.tokens.figmaVars ?? {};
  const counts = { bound: 0, written: 0 };
  const colors: { rgba: Rgba; key: string }[] = [];
  for (const [name, value] of Object.entries(spec?.tokens.color ?? {})) {
    const key = vars[`color.${name}`];
    if (!key) continue;
    for (const v of typeof value === "string" ? [value] : Object.values(value)) {
      const rgba = parseColor(v);
      if (rgba) colors.push({ rgba, key });
    }
  }
  return {
    counts,
    color(c) {
      const hex = rgbaHex(c);
      const hit = colors.find((t) => colorDistance(t.rgba, c) <= 1);
      if (hit) { counts.bound++; return { var: hit.key, value: hex }; }
      counts.written++;
      return hex;
    },
    num(kind, n) {
      const v = Math.round(n * 100) / 100;
      const key = vars[`${kind}.${v}`];
      if (key) { counts.bound++; return { var: key, value: v }; }
      counts.written++;
      return v;
    },
  };
}

/** The spec entry a recognized component maps to, by name or one of its Figma names (case ignored). */
function entryFor(spec: Spec | null, name: string): ComponentEntry | undefined {
  const n = name.toLowerCase();
  return spec?.components.find((c) => c.name.toLowerCase() === n || c.figma?.names?.some((x) => x.toLowerCase() === n));
}

const ALIGN: Record<string, "start" | "center" | "end" | "baseline"> = {
  start: "start", "flex-start": "start", left: "start", top: "start", center: "center", end: "end", "flex-end": "end", right: "end", bottom: "end", baseline: "baseline",
};
const JUSTIFY: Record<string, "start" | "center" | "end" | "space-between"> = {
  start: "start", "flex-start": "start", left: "start", center: "center", end: "end", "flex-end": "end", right: "end", "space-between": "space-between",
};

/** A snapshot (or one node of it) as layers. `spec` may be null: then nothing becomes an instance and nothing is bound. */
export function probeToLayers(probe: Probe, spec: Spec | null, opts: { name?: string } = {}): ProbeLayers {
  const b = binder(spec);
  const stats: ProbeLayersStats = { nodes: 0, instances: 0, custom: 0, bound: 0, written: 0, skipped: 0, unknownComps: [] };
  const unknown = new Set<string>();
  const notes: string[] = [];

  const paintOf = (raw?: string): CanvasPaint | undefined => {
    const c = raw ? parseColor(raw) : null;
    return c && c[3] > 0 ? b.color(c) : undefined;
  };

  const style = (n: ProbeNode, layer: CanvasLayer, parentAuto: boolean) => {
    const s = n.style;
    const bg = paintOf(s.bg);
    if (bg) layer.fill = bg;
    if (s.radius) layer.radius = b.num("radius", s.radius);
    if (s.border) {
      const p = borderParts(s.border);
      if (p.width && p.color) layer.stroke = { color: b.color(p.color), weight: p.width };
    }
    if (s.shadow) {
      const list = shadowParts(s.shadow);
      if (list?.length) layer.shadow = list.slice(0, 4).map((x) => ({ x: x.lengths[0], y: x.lengths[1], blur: x.lengths[2], color: rgbaHex(x.color ?? [0, 0, 0, 0.25]), ...(x.inset ? { inset: true } : {}) }));
    }
    if (s.opacity !== undefined && s.opacity < 1) layer.opacity = s.opacity;
    if (s.dir) {
      layer.layout = { dir: s.dir };
      if (s.gap) layer.layout.gap = b.num("space", s.gap);
      if (s.pad?.some((x) => x)) layer.layout.pad = s.pad.map((x) => b.num("space", x)) as [CanvasNumber, CanvasNumber, CanvasNumber, CanvasNumber];
      const align = s.align && ALIGN[s.align];
      if (align) layer.layout.align = align;
      const justify = s.justify && JUSTIFY[s.justify];
      if (justify) layer.layout.justify = justify;
    }
    // Inside an auto layout the position comes from the parent; the size stays as the page had it.
    if (!parentAuto) { layer.x = n.box[0]; layer.y = n.box[1]; }
  };

  const textLayer = (n: ProbeNode, text: string, parentAuto: boolean): CanvasLayer => {
    const s = n.style;
    const layer: CanvasLayer = { type: "text", name: n.name ?? text.slice(0, 40), text };
    const font: NonNullable<CanvasLayer["font"]> = {};
    if (s.fontSize) font.size = b.num("fontSize", s.fontSize);
    if (s.fontWeight) font.weight = s.fontWeight;
    if (s.lineHeight) font.lineHeight = s.lineHeight;
    if (Object.keys(font).length) layer.font = font;
    const color = paintOf(s.color);
    if (color) layer.color = color;
    if (!parentAuto) { layer.x = n.box[0]; layer.y = n.box[1]; }
    layer.width = n.box[2];
    return layer;
  };

  const walk = (n: ProbeNode, parentAuto: boolean): CanvasLayer | null => {
    if (stats.nodes >= MAX_NODES) { stats.skipped++; return null; }
    const [, , w, h] = n.box;
    if ((w <= 0 || h <= 0) && !n.children.length) { stats.skipped++; return null; }
    stats.nodes++;
    const entry = n.comp && !n.comp.custom ? entryFor(spec, n.comp.name) : undefined;
    if (n.comp && !n.comp.custom) {
      if (entry?.figma?.key) {
        stats.instances++;
        const layer: CanvasLayer = {
          type: "instance", name: n.name ?? n.comp.name,
          component: { key: entry.figma.key, name: entry.name, ...(n.comp.variants && Object.keys(n.comp.variants).length ? { set: true, variant: n.comp.variants } : entry.variants ? { set: true } : {}) },
        };
        if (!parentAuto) { layer.x = n.box[0]; layer.y = n.box[1]; }
        const text = firstText(n);
        if (text) layer.component!.props = { text };
        return layer;
      }
      unknown.add(n.comp.name);
    }
    if (n.comp?.custom) stats.custom++;
    if (n.text && !n.children.length) return textLayer(n, n.text, parentAuto);
    const layer: CanvasLayer = { type: "frame", name: n.comp?.name ?? n.name ?? n.tag, width: w, height: h };
    style(n, layer, parentAuto);
    if (layer.layout) layer.sizing = { h: "fixed", v: "fixed" };
    const kids: CanvasLayer[] = [];
    if (n.text) kids.push(textLayer({ ...n, box: [0, 0, w, h], style: n.style }, n.text, !!layer.layout));
    for (const c of n.children) {
      const k = walk(c, !!layer.layout);
      if (k) kids.push(k);
    }
    if (kids.length) layer.children = kids;
    return layer;
  };

  const root = walk(probe.root, false) ?? { type: "frame", width: probe.viewport[0], height: probe.viewport[1] };
  root.name = opts.name ?? root.name;
  root.x = 0;
  root.y = 0;
  root.clip = true;
  stats.bound = b.counts.bound;
  stats.written = b.counts.written;
  stats.unknownComps = [...unknown].sort();
  if (stats.skipped && stats.nodes >= MAX_NODES) notes.push(`节点超过 ${MAX_NODES} 个，后面的 ${stats.skipped} 个没有画`);
  if (stats.unknownComps.length) notes.push(`这些组件在规范里没有 Figma key，按样式画成了图层：${stats.unknownComps.slice(0, 12).join("、")}`);
  if (!spec) notes.push("没有设计规范：组件都按样式画，颜色和间距都写死");
  else if (!Object.keys(spec.tokens.figmaVars ?? {}).length) notes.push(`规范 ${spec.name} 的 tokens.json 没有 figmaVars（令牌对应的 Figma 变量 key），颜色和间距都写死`);
  return { root, stats, notes };
}

/** The first text inside a node (a button's label), for an instance's text property. */
function firstText(n: ProbeNode): string | undefined {
  if (n.text?.trim()) return n.text.trim().slice(0, 200);
  for (const c of n.children) {
    const t = firstText(c);
    if (t) return t;
  }
  return undefined;
}

