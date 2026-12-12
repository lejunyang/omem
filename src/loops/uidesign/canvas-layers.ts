/**
 * The declarative layer description omem's Figma plugin draws (docs/v2/loops/ui-design.md §9.3): a tree of
 * frames, texts, rectangles, ellipses, component instances (by key) and inline SVG, with colors and
 * numbers either written out or bound to a design variable by its key. The host never sends a script:
 * the plugin's executor (packages/figma-plugin/src/executor.ts) turns this tree into nodes.
 *
 * Pure (zod and types only): the plugin package imports the types from here.
 */
import { z } from "zod";

/** A color written out (`#rrggbb` / `#rrggbbaa`), or bound to a Figma variable by key (with the value to use when it cannot be imported). */
export type CanvasPaint = string | { var: string; value?: string };
/** A number written out, or bound to a Figma variable by key. */
export type CanvasNumber = number | { var: string; value?: number };
export type CanvasLayout = {
  dir: "row" | "column";
  gap?: CanvasNumber;
  /** top, right, bottom, left */
  pad?: [CanvasNumber, CanvasNumber, CanvasNumber, CanvasNumber];
  /** Cross axis. */
  align?: "start" | "center" | "end" | "baseline";
  /** Main axis. */
  justify?: "start" | "center" | "end" | "space-between";
  wrap?: boolean;
};
export type CanvasSizing = "fixed" | "hug" | "fill";
export type CanvasFont = { family?: string; style?: string; size?: CanvasNumber; weight?: number; lineHeight?: number };
export type CanvasShadow = { x: number; y: number; blur: number; spread?: number; color: string; inset?: boolean };
export type CanvasLayer = {
  type: "frame" | "text" | "rect" | "ellipse" | "instance" | "svg";
  name?: string;
  x?: number;
  y?: number;
  width?: CanvasNumber;
  height?: CanvasNumber;
  /** In an auto-layout parent: how this layer is sized along each axis. */
  sizing?: { h?: CanvasSizing; v?: CanvasSizing };
  fill?: CanvasPaint;
  stroke?: { color: CanvasPaint; weight?: number };
  radius?: CanvasNumber;
  opacity?: number;
  shadow?: CanvasShadow[];
  clip?: boolean;
  /** frame: auto layout. */
  layout?: CanvasLayout;
  /** text */
  text?: string;
  font?: CanvasFont;
  color?: CanvasPaint;
  textAlign?: "left" | "center" | "right";
  /** instance: a library component by key; `set: true` when the key is a component set's (pick a variant with `variant`). */
  component?: { key: string; set?: boolean; variant?: Record<string, string>; props?: Record<string, string | boolean>; name?: string };
  /** svg: the markup. */
  svg?: string;
  children?: CanvasLayer[];
};

/** A change to an existing layer: only what is listed changes. The plugin shows these before it does anything. */
export type CanvasChange = {
  node: string;
  set: {
    name?: string;
    text?: string;
    fill?: CanvasPaint;
    color?: CanvasPaint;
    radius?: CanvasNumber;
    opacity?: number;
    visible?: boolean;
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    gap?: CanvasNumber;
    pad?: [CanvasNumber, CanvasNumber, CanvasNumber, CanvasNumber];
  };
  /** Why, in a few words, shown in the plugin. */
  why?: string;
};

/** What a draw task asks the plugin to do. */
export type CanvasDraw = {
  /** The page to draw on, made when missing. Default “AI 草稿”. */
  page?: string;
  /** Put the new layers inside this existing frame instead of on the page. */
  parent?: string;
  /** Where on the page the first top layer goes (else to the right of what is there). */
  at?: [number, number];
  layers: CanvasLayer[];
  changes?: CanvasChange[];
};
export const DRAFT_PAGE = "AI 草稿";
export const LABEL_GROUP = "omem 标注";

const hex = z.string().regex(/^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8}|[0-9a-fA-F]{3})$/, "颜色写成 #rrggbb 或 #rrggbbaa");
const varKey = z.string().min(1).max(200);
export const paintSchema: z.ZodType<CanvasPaint> = z.union([hex, z.strictObject({ var: varKey, value: hex.optional() })]);
export const numberSchema: z.ZodType<CanvasNumber> = z.union([z.number().finite(), z.strictObject({ var: varKey, value: z.number().finite().optional() })]);
const sizing = z.enum(["fixed", "hug", "fill"]);
const padSchema = z.tuple([numberSchema, numberSchema, numberSchema, numberSchema]);

export const layerSchema: z.ZodType<CanvasLayer> = z.lazy(() => z.strictObject({
  type: z.enum(["frame", "text", "rect", "ellipse", "instance", "svg"]),
  name: z.string().max(200).optional(),
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  width: numberSchema.optional(),
  height: numberSchema.optional(),
  sizing: z.strictObject({ h: sizing.optional(), v: sizing.optional() }).optional(),
  fill: paintSchema.optional(),
  stroke: z.strictObject({ color: paintSchema, weight: z.number().min(0).max(100).optional() }).optional(),
  radius: numberSchema.optional(),
  opacity: z.number().min(0).max(1).optional(),
  shadow: z.array(z.strictObject({ x: z.number(), y: z.number(), blur: z.number().min(0), spread: z.number().optional(), color: hex, inset: z.boolean().optional() })).max(4).optional(),
  clip: z.boolean().optional(),
  layout: z.strictObject({
    dir: z.enum(["row", "column"]),
    gap: numberSchema.optional(),
    pad: padSchema.optional(),
    align: z.enum(["start", "center", "end", "baseline"]).optional(),
    justify: z.enum(["start", "center", "end", "space-between"]).optional(),
    wrap: z.boolean().optional(),
  }).optional(),
  text: z.string().max(10_000).optional(),
  font: z.strictObject({
    family: z.string().max(100).optional(), style: z.string().max(100).optional(), size: numberSchema.optional(),
    weight: z.number().int().min(100).max(1000).optional(), lineHeight: z.number().positive().optional(),
  }).optional(),
  color: paintSchema.optional(),
  textAlign: z.enum(["left", "center", "right"]).optional(),
  component: z.strictObject({
    key: z.string().min(1).max(200), set: z.boolean().optional(), name: z.string().max(200).optional(),
    variant: z.record(z.string().max(100), z.string().max(200)).optional(),
    props: z.record(z.string().max(200), z.union([z.string().max(2000), z.boolean()])).optional(),
  }).optional(),
  svg: z.string().max(200_000).optional(),
  children: z.array(layerSchema).max(500).optional(),
}).superRefine((l, c) => {
  if (l.type === "instance" && !l.component) c.addIssue({ code: "custom", message: "instance 要给 component.key" });
  if (l.type === "svg" && !l.svg) c.addIssue({ code: "custom", message: "svg 要给 svg 文本" });
  if (l.type === "text" && l.text === undefined) c.addIssue({ code: "custom", message: "text 要给 text" });
  if (l.children?.length && l.type !== "frame") c.addIssue({ code: "custom", message: `${l.type} 不能有 children，只有 frame 能` });
}));

export const changeSchema: z.ZodType<CanvasChange> = z.strictObject({
  node: z.string().regex(/^I?\d+:\d+(;I?\d+:\d+)*$/, "节点 id 写成 1:2"),
  set: z.strictObject({
    name: z.string().max(200).optional(),
    text: z.string().max(10_000).optional(),
    fill: paintSchema.optional(),
    color: paintSchema.optional(),
    radius: numberSchema.optional(),
    opacity: z.number().min(0).max(1).optional(),
    visible: z.boolean().optional(),
    x: z.number().finite().optional(),
    y: z.number().finite().optional(),
    width: z.number().positive().optional(),
    height: z.number().positive().optional(),
    gap: numberSchema.optional(),
    pad: padSchema.optional(),
  }).refine((s) => Object.keys(s).length > 0, "set 至少写一项要改的"),
  why: z.string().max(300).optional(),
});

/** How many layers a tree has, to cap one draw. */
export function countLayers(layers: CanvasLayer[]): number {
  let n = 0;
  const walk = (l: CanvasLayer) => { n++; l.children?.forEach(walk); };
  layers.forEach(walk);
  return n;
}
export const MAX_LAYERS = 2000;
