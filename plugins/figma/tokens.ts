import type { Tokens } from "../../packages/plugin-sdk/probe.ts";
import { figmaColor, type FigmaNode } from "./probe.ts";

/**
 * Figma variables and styles as the `tokens.json` of a design spec (docs/v2/loops/ui-design.md §4): colors
 * per mode, spacing, radius and type sizes as sorted steps without repeats. Pure functions over the
 * REST answers (/variables/local; /styles plus the style nodes), used by `figma_tokens`.
 */

type Color = { r: number; g: number; b: number; a?: number };
type Alias = { type: "VARIABLE_ALIAS"; id: string };
type Value = Color | number | string | boolean | Alias;
export type FigmaVariable = { id: string; key?: string; name: string; variableCollectionId: string; resolvedType: "COLOR" | "FLOAT" | "STRING" | "BOOLEAN"; valuesByMode: Record<string, Value>; scopes?: string[]; remote?: boolean };
export type FigmaCollection = { id: string; name: string; modes: { modeId: string; name: string }[]; defaultModeId: string; remote?: boolean };
export type FigmaVariablesMeta = { variables: Record<string, FigmaVariable>; variableCollections: Record<string, FigmaCollection> };
export type FigmaStyle = { key?: string; node_id: string; style_type: "FILL" | "TEXT" | "EFFECT" | "GRID"; name: string };

const isAlias = (v: unknown): v is Alias => !!v && typeof v === "object" && (v as Alias).type === "VARIABLE_ALIAS";
const isColor = (v: unknown): v is Color => !!v && typeof v === "object" && typeof (v as Color).r === "number";
const steps = (list: number[]) => [...new Set(list.map((n) => Math.round(n * 100) / 100))].sort((a, b) => a - b);
const empty = (): Tokens => ({ version: 1, color: {}, space: [], radius: [], font: { size: [], weight: [] } });

type Kind = "space" | "radius" | "fontSize" | "fontWeight" | "lineHeight" | null;
/** What a number variable is: by the scopes the designer gave it, else by its name. */
export function numberKind(v: Pick<FigmaVariable, "name" | "scopes">): Kind {
  const s = new Set(v.scopes ?? []);
  if (s.has("CORNER_RADIUS") && s.size === 1) return "radius";
  if (s.has("GAP") && ![...s].some((x) => x !== "GAP" && x !== "WIDTH_HEIGHT")) return "space";
  if (s.has("FONT_SIZE") && s.size === 1) return "fontSize";
  if (s.has("FONT_WEIGHT") && s.size === 1) return "fontWeight";
  if (s.has("LINE_HEIGHT") && s.size === 1) return "lineHeight";
  const n = v.name.toLowerCase();
  if (/radius|corner|rounded|圆角/.test(n)) return "radius";
  if (/line.?height|leading|行高/.test(n)) return "lineHeight";
  if (/font.?size|text.?size|type.?size|字号/.test(n)) return "fontSize";
  if (/weight|字重/.test(n)) return "fontWeight";
  if (/spac|gap|padding|margin|gutter|间距|边距/.test(n)) return "space";
  return null;
}

/**
 * Local variables as tokens. An alias is followed to its final value in the same mode (by the mode's
 * name in the other collection, else its default mode). `collections`: only those named (case ignored).
 */
export function variablesToTokens(meta: FigmaVariablesMeta, opts: { collections?: string[] } = {}): { tokens: Tokens; notes: string[] } {
  const tokens = empty();
  const notes: string[] = [];
  const wanted = opts.collections?.length ? new Set(opts.collections.map((c) => c.trim().toLowerCase())) : null;
  const cols = Object.values(meta.variableCollections ?? {}).filter((c) => !wanted || wanted.has(c.name.toLowerCase()));
  if (wanted) {
    const missing = [...wanted].filter((w) => !cols.some((c) => c.name.toLowerCase() === w));
    if (missing.length) notes.push(`没有这些集合：${missing.join("、")}（有的是：${Object.values(meta.variableCollections ?? {}).map((c) => c.name).join("、") || "无"}）`);
  }
  const unresolved = new Set<string>();
  const resolve = (v: Value, mode: string, hops = 0): Value | undefined => {
    if (!isAlias(v)) return v;
    const target = meta.variables[v.id];
    if (!target || hops > 10) {
      unresolved.add(v.id);
      return undefined;
    }
    const col = meta.variableCollections[target.variableCollectionId];
    const same = col?.modes.find((m) => m.name === mode)?.modeId;
    const value = target.valuesByMode[same ?? col?.defaultModeId ?? Object.keys(target.valuesByMode)[0]];
    return value === undefined ? undefined : resolve(value, mode, hops + 1);
  };
  const modes = new Set<string>();
  const nums: Record<Exclude<Kind, null>, number[]> = { space: [], radius: [], fontSize: [], fontWeight: [], lineHeight: [] };
  let skipped = 0;
  for (const col of cols) {
    const vars = Object.values(meta.variables ?? {}).filter((v) => v.variableCollectionId === col.id);
    for (const v of vars) {
      const byMode: [string, Value | undefined][] = col.modes.map((m) => [m.name, v.valuesByMode[m.modeId] === undefined ? undefined : resolve(v.valuesByMode[m.modeId], m.name)]);
      if (v.resolvedType === "COLOR") {
        const values = byMode.filter((e): e is [string, Color] => isColor(e[1])).map(([m, c]) => [m, figmaColor(c)] as const);
        if (!values.length) continue;
        if (col.modes.length > 1 && new Set(values.map((x) => x[1])).size > 1) {
          tokens.color[v.name] = Object.fromEntries(values);
          for (const [m] of values) modes.add(m);
        } else tokens.color[v.name] = values[0][1];
        if (v.key) (tokens.figmaVars ??= {})[`color.${v.name}`] = v.key;
      } else if (v.resolvedType === "FLOAT") {
        const kind = numberKind(v);
        const values = byMode.map((e) => e[1]).filter((x): x is number => typeof x === "number");
        if (!kind) {
          if (values.length) skipped++;
          continue;
        }
        if (kind === "lineHeight") {
          tokens.font.lineHeight ??= {};
          tokens.font.lineHeight[v.name] = values[0];
        }
        nums[kind].push(...values);
        // The Figma plugin binds a drawn value to the variable that holds it (the first one of that value).
        if (v.key && kind !== "fontWeight" && kind !== "lineHeight")
          for (const n of values) (tokens.figmaVars ??= {})[`${kind}.${Math.round(n * 100) / 100}`] ??= v.key;
      }
    }
  }
  tokens.space = steps(nums.space);
  tokens.radius = steps(nums.radius);
  tokens.font.size = steps(nums.fontSize);
  tokens.font.weight = steps(nums.fontWeight);
  if (modes.size) tokens.modes = [...modes];
  if (unresolved.size) notes.push(`${unresolved.size} 个别名指向这个文件以外的变量（团队库），没有解到值`);
  if (skipped) notes.push(`${skipped} 个数值变量看不出是间距、圆角还是字号（没设用途，名字里也没写），没有收进来`);
  return { tokens, notes };
}

/** Published styles as tokens: fill styles as colors, text styles as type steps, effect styles as shadows. */
export function stylesToTokens(styles: FigmaStyle[], nodes: Record<string, FigmaNode | undefined>): { tokens: Tokens; notes: string[] } {
  const tokens = empty();
  const sizes: number[] = [];
  const weights: number[] = [];
  let missing = 0;
  for (const s of styles) {
    const n = nodes[s.node_id];
    if (!n) {
      missing++;
      continue;
    }
    if (s.style_type === "FILL") {
      const p = n.fills?.find((f) => f.visible !== false && f.type === "SOLID" && f.color);
      if (p?.color) tokens.color[s.name] = figmaColor(p.color, p.opacity ?? 1);
    } else if (s.style_type === "TEXT" && n.style) {
      if (n.style.fontSize) sizes.push(n.style.fontSize);
      if (n.style.fontWeight) weights.push(n.style.fontWeight);
      if (n.style.lineHeightPx) {
        tokens.font.lineHeight ??= {};
        tokens.font.lineHeight[s.name] = Math.round(n.style.lineHeightPx * 100) / 100;
      }
    } else if (s.style_type === "EFFECT") {
      const e = n.effects?.filter((x) => x.visible !== false && (x.type === "DROP_SHADOW" || x.type === "INNER_SHADOW") && x.color);
      if (e?.length) {
        tokens.shadow ??= {};
        tokens.shadow[s.name] = e.map((x) => `${x.type === "INNER_SHADOW" ? "inset " : ""}${x.offset?.x ?? 0}px ${x.offset?.y ?? 0}px ${x.radius ?? 0}px ${x.spread ?? 0}px ${figmaColor(x.color!)}`).join(", ");
      }
    }
  }
  tokens.font.size = steps(sizes);
  tokens.font.weight = steps(weights);
  const notes = ["样式里没有间距和圆角，space、radius 是空的：从变量或设计稿的自动布局里补"];
  if (missing) notes.push(`${missing} 个样式读不到所在的节点，没有收进来`);
  return { tokens, notes };
}
