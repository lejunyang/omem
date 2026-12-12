import type { ProbeNode } from "../../packages/plugin-sdk/probe.ts";

/**
 * A Figma node tree as the same tree a page is read into (docs/v2/loops/ui-design.md §8.3, `ProbeNode`), so
 * the rule checks and the comparison against a baseline run on a design frame with the same code as on
 * a page. Pure: the REST answer of /v1/files/:key/nodes in, the tree out.
 */

type Color = { r: number; g: number; b: number; a?: number };
type Alias = { type?: string; id: string };
type Paint = { type: string; visible?: boolean; opacity?: number; color?: Color; boundVariables?: { color?: Alias } };
type Effect = { type: string; visible?: boolean; color?: Color; offset?: { x: number; y: number }; radius?: number; spread?: number; boundVariables?: Record<string, Alias> };
type Box = { x: number; y: number; width: number; height: number };
type TypeStyle = { fontFamily?: string; fontWeight?: number; fontSize?: number; lineHeightPx?: number; lineHeightUnit?: string; letterSpacing?: number };
export type FigmaNode = {
  id: string;
  name: string;
  type: string;
  visible?: boolean;
  characters?: string;
  children?: FigmaNode[];
  absoluteBoundingBox?: Box | null;
  size?: { x: number; y: number };
  layoutMode?: "NONE" | "HORIZONTAL" | "VERTICAL" | "GRID";
  itemSpacing?: number;
  paddingLeft?: number;
  paddingRight?: number;
  paddingTop?: number;
  paddingBottom?: number;
  primaryAxisAlignItems?: string;
  counterAxisAlignItems?: string;
  fills?: Paint[];
  strokes?: Paint[];
  strokeWeight?: number;
  cornerRadius?: number;
  rectangleCornerRadii?: number[];
  effects?: Effect[];
  opacity?: number;
  style?: TypeStyle;
  componentId?: string;
  componentProperties?: Record<string, { type: string; value: string | boolean }>;
  boundVariables?: Record<string, Alias | Alias[] | Record<string, Alias>>;
};
/** What /v1/files/:key/nodes gives besides the tree: the components and sets an instance points at. */
export type FigmaLibrary = {
  components?: Record<string, { key?: string; name: string; componentSetId?: string }>;
  componentSets?: Record<string, { key?: string; name: string }>;
};
/** Variable id → its name (from /variables/local when the file's plan allows it). */
export type VariableNames = Record<string, string>;

const round = (n: number) => Math.round(n * 10) / 10;
const hex2 = (n: number) => Math.round(Math.min(1, Math.max(0, n)) * 255).toString(16).padStart(2, "0");
/** A Figma color as `#rrggbb`, or `#rrggbbaa` when not opaque. */
export function figmaColor(c: Color, opacity = 1): string {
  const a = (c.a ?? 1) * opacity;
  return `#${hex2(c.r)}${hex2(c.g)}${hex2(c.b)}${a < 0.999 ? hex2(a) : ""}`;
}

const solid = (paints: Paint[] | undefined) => paints?.find((p) => p.visible !== false && p.type === "SOLID" && p.color);
const paintText = (p: Paint | undefined, list: Paint[] | undefined): string | undefined => {
  if (p?.color) return figmaColor(p.color, p.opacity ?? 1);
  const other = list?.find((x) => x.visible !== false);
  return other ? other.type.toLowerCase() : undefined;
};

const ALIGN: Record<string, string> = { MIN: "start", CENTER: "center", MAX: "end", SPACE_BETWEEN: "space-between", BASELINE: "baseline" };

/**
 * The variables bound to a node's properties, by the ProbeNode style key they show in
 * (`bg`, `color`, `gap`, `pad`, `radius`, `fontSize`…), each as the variable's name (or its id when the
 * name is not known).
 */
function boundVars(n: FigmaNode, text: boolean, names: VariableNames): Record<string, string> {
  const out: Record<string, string> = {};
  const name = (a: Alias | undefined) => (a?.id ? names[a.id] ?? a.id : undefined);
  const put = (key: string, a: Alias | undefined) => {
    const v = name(a);
    if (v && !out[key]) out[key] = v;
  };
  const fill = solid(n.fills);
  put(text ? "color" : "bg", fill?.boundVariables?.color);
  put("border", solid(n.strokes)?.boundVariables?.color);
  const b = n.boundVariables ?? {};
  const one = (k: string) => {
    const v = b[k];
    return Array.isArray(v) ? v[0] : v && typeof (v as Alias).id === "string" ? (v as Alias) : undefined;
  };
  if (!out[text ? "color" : "bg"]) put(text ? "color" : "bg", one("fills"));
  put("gap", one("itemSpacing"));
  for (const k of ["paddingTop", "paddingRight", "paddingBottom", "paddingLeft"]) put("pad", one(k));
  for (const k of ["topLeftRadius", "topRightRadius", "bottomLeftRadius", "bottomRightRadius", "cornerRadius"]) put("radius", one(k));
  put("border", one("strokeWeight"));
  put("opacity", one("opacity"));
  put("fontSize", one("fontSize"));
  put("fontWeight", one("fontWeight"));
  put("lineHeight", one("lineHeight"));
  put("width", one("width"));
  put("height", one("height"));
  const shadow = n.effects?.find((e) => e.visible !== false && e.boundVariables && Object.keys(e.boundVariables).length);
  if (shadow) put("shadow", Object.values(shadow.boundVariables!)[0]);
  return out;
}

/** The component an instance is of: its set's name (the variants are the values) or its own name. */
function componentOf(n: FigmaNode, lib: FigmaLibrary): ProbeNode["comp"] | undefined {
  if (n.type !== "INSTANCE" && n.type !== "COMPONENT") return undefined;
  const c = n.componentId ? lib.components?.[n.componentId] : undefined;
  const set = c?.componentSetId ? lib.componentSets?.[c.componentSetId] : undefined;
  const variants: Record<string, string> = {};
  for (const [k, p] of Object.entries(n.componentProperties ?? {})) if (p.type === "VARIANT") variants[k.replace(/#[\d:]+$/, "")] = String(p.value);
  // A component in a set is named “Type=Primary, Size=Large”: the variants, when the instance does not list them.
  if (!Object.keys(variants).length && c && set)
    for (const part of c.name.split(",")) {
      const [k, v] = part.split("=").map((s) => s.trim());
      if (k && v) variants[k] = v;
    }
  const name = set?.name ?? c?.name ?? (n.type === "COMPONENT" ? n.name : undefined);
  if (!name) return undefined;
  return Object.keys(variants).length ? { name, variants } : { name };
}

export type ProbeOptions = { depth?: number; library?: FigmaLibrary; variables?: VariableNames };

/**
 * One Figma node and its visible descendants down to `depth` (the node itself is level 0) as a
 * ProbeNode: `box` relative to the parent's content box (inside its padding), auto layout as
 * `dir` / `gap` / `pad` / `align` / `justify`, the first visible solid fill as `bg` (a text's as its
 * `color`), type style, corner radius, stroke, drop shadows, opacity; an instance names its component
 * and variant values (`comp`); bound variables go in `vars` by the style key they set.
 */
export function figmaToProbe(node: FigmaNode, opts: ProbeOptions = {}, parent?: FigmaNode): ProbeNode {
  const depth = opts.depth ?? 4;
  const lib = opts.library ?? {};
  const text = node.type === "TEXT";
  const bb = node.absoluteBoundingBox ?? null;
  const pb = parent?.absoluteBoundingBox ?? null;
  const box: ProbeNode["box"] = bb
    ? [round(bb.x - (pb ? pb.x + (parent?.paddingLeft ?? 0) : bb.x)), round(bb.y - (pb ? pb.y + (parent?.paddingTop ?? 0) : bb.y)), round(bb.width), round(bb.height)]
    : [0, 0, round(node.size?.x ?? 0), round(node.size?.y ?? 0)];
  const style: ProbeNode["style"] = {};
  const fill = solid(node.fills);
  const paint = paintText(fill, node.fills);
  if (paint) style[text ? "color" : "bg"] = paint;
  if (text && node.style) {
    if (node.style.fontSize) style.fontSize = round(node.style.fontSize);
    if (node.style.fontWeight) style.fontWeight = node.style.fontWeight;
    if (node.style.lineHeightPx) style.lineHeight = round(node.style.lineHeightPx);
  }
  const radius = node.cornerRadius ?? (node.rectangleCornerRadii?.length ? Math.max(...node.rectangleCornerRadii) : undefined);
  if (radius) style.radius = round(radius);
  const stroke = solid(node.strokes);
  if (stroke && (node.strokeWeight ?? 1) > 0) style.border = `${round(node.strokeWeight ?? 1)}px solid ${figmaColor(stroke.color!, stroke.opacity ?? 1)}`;
  const shadows = (node.effects ?? []).filter((e) => e.visible !== false && (e.type === "DROP_SHADOW" || e.type === "INNER_SHADOW") && e.color);
  if (shadows.length) style.shadow = shadows.map((e) => `${e.type === "INNER_SHADOW" ? "inset " : ""}${round(e.offset?.x ?? 0)}px ${round(e.offset?.y ?? 0)}px ${round(e.radius ?? 0)}px ${round(e.spread ?? 0)}px ${figmaColor(e.color!)}`).join(", ");
  if (node.opacity !== undefined && node.opacity < 1) style.opacity = round(node.opacity * 100) / 100;
  if (node.layoutMode === "HORIZONTAL" || node.layoutMode === "VERTICAL") {
    style.dir = node.layoutMode === "HORIZONTAL" ? "row" : "column";
    if (node.itemSpacing !== undefined) style.gap = round(node.itemSpacing);
    const pad: [number, number, number, number] = [node.paddingTop ?? 0, node.paddingRight ?? 0, node.paddingBottom ?? 0, node.paddingLeft ?? 0];
    if (pad.some((p) => p)) style.pad = pad.map(round) as typeof pad;
    if (node.counterAxisAlignItems) style.align = ALIGN[node.counterAxisAlignItems] ?? node.counterAxisAlignItems.toLowerCase();
    if (node.primaryAxisAlignItems) style.justify = ALIGN[node.primaryAxisAlignItems] ?? node.primaryAxisAlignItems.toLowerCase();
  }
  const out: ProbeNode = { id: node.id, sel: node.id, tag: node.type.toLowerCase(), box, style, children: [] };
  if (node.name) out.name = node.name;
  if (text && node.characters) out.text = node.characters;
  const comp = componentOf(node, lib);
  if (comp) out.comp = comp;
  const vars = boundVars(node, text, opts.variables ?? {});
  if (Object.keys(vars).length) out.vars = vars;
  const shown = (node.children ?? []).filter((c) => c.visible !== false);
  if (depth > 0) {
    for (const c of shown) out.children.push(figmaToProbe(c, { ...opts, depth: depth - 1 }, node));
  } else if (shown.length) out.more = shown.length;
  return out;
}

/** Every variable id bound anywhere in a tree (for asking their names once). */
export function boundVariableIds(node: FigmaNode, depth = 8, out = new Set<string>()): Set<string> {
  const visit = (v: unknown) => {
    if (!v || typeof v !== "object") return;
    if (Array.isArray(v)) return v.forEach(visit);
    const a = v as Alias;
    if (typeof a.id === "string" && (a.type === "VARIABLE_ALIAS" || a.id.startsWith("VariableID:"))) out.add(a.id);
    else Object.values(v).forEach(visit);
  };
  visit(node.boundVariables);
  for (const p of [...(node.fills ?? []), ...(node.strokes ?? [])]) visit(p.boundVariables);
  for (const e of node.effects ?? []) visit(e.boundVariables);
  if (depth > 0) for (const c of node.children ?? []) boundVariableIds(c, depth - 1, out);
  return out;
}

/**
 * Trees cut down until their JSON fits `maxChars`: the deepest level goes first (its nodes say how many
 * children they had, `more`). Returns the depth kept, or -1 when even the top nodes alone do not fit.
 */
export function fitProbes<T extends { root: ProbeNode }>(items: T[], maxChars: number): { items: T[]; depth: number; cut: boolean } {
  const height = (n: ProbeNode): number => 1 + Math.max(0, ...n.children.map(height));
  let depth = Math.max(0, ...items.map((i) => height(i.root) - 1));
  const prune = (n: ProbeNode, d: number): ProbeNode => {
    if (d > 0) return { ...n, children: n.children.map((c) => prune(c, d - 1)) };
    const hidden = n.children.length + (n.more ?? 0);
    const { children: _drop, more: _more, ...rest } = n;
    return hidden ? { ...rest, children: [], more: hidden } : { ...rest, children: [] };
  };
  let cut = false;
  let now = items;
  while (JSON.stringify(now).length > maxChars) {
    if (depth === 0) return { items: now, depth: -1, cut: true };
    depth--;
    cut = true;
    now = items.map((i) => ({ ...i, root: prune(i.root, depth) }));
  }
  return { items: now, depth, cut };
}
