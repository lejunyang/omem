import type { Finding, Probe, ProbeNode, RuleId, RuleSetting, Spec } from "../types.ts";
import { rawControlMatcher } from "./source-lint.ts";
import { colorDistance, colorOver, colorsIn, colorText, contrastRatio, kebab, lengthsIn, nearest, parsePaintColor, type Rgba } from "./values.ts";

/** The hard rules of a spec over computed styles, independent of how the probe was captured. */
export type PageCheckOptions = {
  /** Only these rules (default: every rule the spec has on). */
  rules?: string[];
  /** At most this many findings per rule (the rest are counted in `more`). */
  perRule?: number;
};

export type PageCheckResult = { findings: Finding[]; more: Record<string, number>; nodes: number };

type Issue = Required<Pick<Finding, "expected" | "actual" | "delta" | "fix">>;
type Add = (rule: RuleId, prop: string, issue: Issue) => void;
type Style = ProbeNode["style"];
const SIDES = ["top", "right", "bottom", "left"] as const;
const SIDE_WORDS = ["上", "右", "下", "左"] as const;
const COLOR_PROPS = ["color", "bg", "border", "shadow"] as const;
const COLOR_WORDS = { color: "文字颜色", bg: "背景色", border: "描边颜色", shadow: "阴影颜色" };
const WHITE: Rgba = [255, 255, 255, 1];
const DISPLAY_ORDER = { error: 0, warn: 1, design: 2 };
const LEVEL_WORD = { error: "错", warn: "提醒", design: "规范" };

function pagePath(url: string): string | null {
  try {
    return new URL(url, "https://example.invalid/").pathname;
  } catch {
    return null;
  }
}

function pageGlob(pattern: string): RegExp {
  const escaped = pattern.split(/(\*\*\/|\*\*|\*)/).map((part) =>
    part === "**/" ? "(?:.*/)?" : part === "**" ? ".*" : part === "*" ? "[^/]*" : part.replace(/[.+^${}()|[\]\\?]/g, "\\$&"));
  return new RegExp(`^${escaped.join("")}$`);
}

function sourceLocation(src?: string): Pick<Finding, "file" | "line"> {
  const match = src && /^(.+):(\d+)$/.exec(src);
  return match ? { file: match[1], line: Number(match[2]) } : {};
}

function sameColor(a: Rgba, b: Rgba): boolean {
  return a.every((channel, i) => channel === b[i]);
}

function norm(raw: string) {
  return raw.trim().toLowerCase().replace(/\s+/g, " ").replace(/\s*,\s*/g, ",");
}

function pixels(raw: string | number): number[] {
  if (typeof raw === "number") return [raw];
  const text = norm(raw);
  const parts = lengthsIn(text);
  return parts.every((p) => p.unit === "px" || !p.unit) && parts.map((p) => p.text).join(" ") === text ? parts.map((p) => p.n) : [];
}

function overrideProp(prop: string): string {
  const css = kebab(prop);
  switch (css) {
    case "background": case "background-color": return "bg";
    case "pad": return "padding";
    case "box-shadow": case "text-shadow": return "shadow";
    case "stroke": return "border-color";
    default: return css;
  }
}

type Allows = (prop: string, equals: (value: string | number) => boolean) => boolean;

function allowedLength(allows: Allows, prop: string, value: number, style: Style): boolean {
  return allows(prop, (raw) => {
    if (prop === "font-weight" && typeof raw === "string") {
      const v = norm(raw);
      if (v === "normal") return value === 400;
      if (v === "bold") return value === 700;
      if (v.endsWith("px")) return false;
    }
    const parts = pixels(raw);
    if (parts.length !== 1) return false;
    // A unitless CSS line-height is a ratio; a numeric override can specify the computed px value.
    const expected = prop === "line-height" && typeof raw === "string" && !norm(raw).endsWith("px") ? parts[0] * (style.fontSize ?? NaN) : parts[0];
    return Math.abs(value - expected) < 1e-9;
  });
}

function allowedPadding(allows: Allows, pad: NonNullable<Style["pad"]>): boolean {
  return allows("padding", (raw) => {
    const values = pixels(raw);
    if (!values.length || values.length > 4) return false;
    const [top, right = top, bottom = top, left = right] = values;
    return pad[0] === top && pad[1] === right && pad[2] === bottom && pad[3] === left;
  });
}

function paintValue(raw: string): string {
  // A shorthand override has to match the whole property, not just one color in it.
  const value = norm(raw);
  let end = 0;
  let out = "";
  for (const { text, at } of colorsIn(value, true)) {
    const color = parsePaintColor(text);
    if (!color) continue;
    out += value.slice(end, at) + colorText(color);
    end = at + text.length;
  }
  return out + value.slice(end);
}

function colorOverride(allows: Allows, prop: string, raw: string, color?: Rgba): boolean {
  return allows(prop, (v) => {
    if (typeof v !== "string") return false;
    if (norm(v) === norm(raw)) return true;
    if (prop === "border" || prop === "shadow") return paintValue(v) === paintValue(raw);
    const c = color && parsePaintColor(v);
    return !!c && !!color && sameColor(c, color);
  });
}

function checkColors(style: Style, foreground: Rgba | null, inherited: boolean, palette: { name: string; color: Rgba }[], tolerance: number, allows: Allows, add: Add) {
  for (const prop of COLOR_PROPS) {
    const raw = style[prop];
    if (!raw || (prop === "color" && inherited)) continue;
    const single = prop === "bg" || prop === "color";
    if (!single && colorOverride(allows, prop, raw)) continue;
    const literals = single ? [{ text: raw, at: 0 }] : colorsIn(raw.toLowerCase(), true);
    for (const { text, at } of literals) {
      const color = prop === "color" ? foreground : parsePaintColor(text);
      if (!color || color[3] <= 0 || (single && colorOverride(allows, prop, text, color)) || (prop === "border" && colorOverride(allows, "border-color", text, color))) continue;
      let best = palette[0];
      let delta = colorDistance(color, best.color);
      for (let i = 1; delta && i < palette.length; i++) {
        const dist = colorDistance(color, palette[i].color);
        if (dist < delta) { best = palette[i]; delta = dist; }
      }
      if (!delta) continue;
      const expected = `${best.name}（${colorText(best.color)}）`;
      add("token-color", `${prop}:${at}`, {
        actual: `${COLOR_WORDS[prop]}：${raw.slice(at, at + text.length)}`, expected, delta,
        fix: delta <= tolerance ? `换成 token ${expected}` : `最近的 token 是 ${expected}，每通道最多差 ${delta}，请确认用哪个 token`,
      });
    }
  }
}

function checkSpacing(style: Style, scale: number[], onScale: Set<number>, allows: Allows, add: Add) {
  const check = (prop: string, word: string, value: number) => {
    const rounded = Math.round(value * 2) / 2;
    if (onScale.has(rounded) || allowedLength(allows, prop, value, style)) return;
    const expected = nearest(scale, rounded) ?? 0;
    add("spacing-scale", prop, { actual: `${word} ${value}px`, expected: `${expected}px`, delta: Math.abs(rounded - expected), fix: `${word}改成档位里的 ${expected}px` });
  };
  if (style.gap !== undefined) check("gap", "间距", style.gap);
  if (style.pad && !allowedPadding(allows, style.pad)) {
    style.pad.forEach((v, i) => check(`padding-${SIDES[i]}`, `${SIDE_WORDS[i]}内边距`, v));
  }
}

function checkFont(style: Style, font: Spec["tokens"]["font"], allows: Allows, add: Add) {
  const check = (prop: string, word: string, value: number | undefined, expected: number | null, unit: string) => {
    if (value === undefined || expected === null || Math.abs(value - expected) < 1e-9 || allowedLength(allows, prop, value, style)) return;
    add("font-scale", prop, { actual: `${word} ${value}${unit}`, expected: `${expected}${unit}`, delta: Math.abs(value - expected), fix: `${word}改成 ${expected}${unit}` });
  };
  const { fontSize, fontWeight, lineHeight } = style;
  if (fontSize !== undefined) {
    check("font-size", "字号", fontSize, nearest(font.size, fontSize), "px");
    // Named leading tokens do not tell us which computed font size they belong to.
    const leading = font.lineHeight?.[String(fontSize)] ?? font.lineHeight?.[`${fontSize}px`];
    if (leading !== undefined) check("line-height", "行高", lineHeight, leading <= 4 ? fontSize * leading : leading, "px");
  }
  if (fontWeight !== undefined) check("font-weight", "字重", fontWeight, nearest(font.weight, fontWeight), "");
}

function rawControls(spec: Spec) {
  const entries = spec.components.flatMap((comp) => (comp.insteadOf ?? []).map((phrase) => ({ comp, phrase, matcher: rawControlMatcher(phrase) })));
  const byTag = new Map<string, Issue>();
  for (const tag of ["button", "input", "select", "textarea"]) {
    // A probe exposes the tag but not the input subtype or its event handlers.
    const hits = entries.filter(({ matcher }) => matcher?.match({ tag, clickable: false, line: 0 }));
    if (!hits.length) continue;
    const names = [...new Set(hits.map(({ comp }) => comp.code?.component ?? comp.name))];
    byTag.set(tag, {
      actual: `原生控件 <${tag}>`, expected: names.join(" / "), delta: 1,
      fix: `改用 ${names.join(" 或 ")}，规范把“${hits[0].phrase}”列为应替换的写法`,
    });
  }
  return byTag;
}

function checkContrast(style: Style, foreground: Rgba, background: Rgba, min: number, add: Add) {
  const large = (style.fontSize ?? 0) >= 24 || ((style.fontSize ?? 0) >= 18.66 && (style.fontWeight ?? 0) >= 700);
  const target = large ? 3 : min;
  const ratio = contrastRatio(colorOver(foreground, background), background);
  if (ratio >= target) return;
  add("contrast", "contrast", {
    actual: `文字和背景的对比度 ${ratio.toFixed(2)}:1`, expected: `至少 ${target}:1`, delta: target - ratio,
    fix: `调整文字颜色或背景色，把对比度提高到 ${target}:1`,
  });
}

function checkPattern(node: ProbeNode, key: NonNullable<Spec["components"][number]["key"]>, tolerance: Spec["tolerance"], add: Add) {
  const size = (prop: string, word: string, actual: number | undefined, expected: number, tol: number) => {
    const delta = actual === undefined ? 1 : Math.abs(actual - expected);
    if (actual !== undefined && delta <= tol) return;
    add("pattern-consistency", prop, {
      actual: actual === undefined ? `未采集到${word}` : `${word} ${actual}px`, expected: `${expected}px`, delta,
      fix: `${word}应为样板的 ${expected}px`,
    });
  };
  const { style, box } = node;
  if (typeof key.radius === "number") size("radius", "圆角", style.radius, key.radius, tolerance.radius);
  if (typeof key.gap === "number") size("gap", "间距", style.gap, key.gap, tolerance.length);
  if (typeof key.height === "number") size("height", "高度", box[3], key.height, tolerance.length);
  if (typeof key.width === "number") size("width", "宽度", box[2], key.width, tolerance.length);
  if (Array.isArray(key.pad) && key.pad.length === 4) {
    key.pad.forEach((v, i) => size(`pad:${SIDES[i]}`, `${SIDE_WORDS[i]}内边距`, style.pad?.[i], v, tolerance.length));
  }
}

function findingLimit(n: number | undefined, fallback: number): number {
  return n === undefined || Number.isNaN(n) ? fallback : Math.max(0, Math.floor(n));
}

export function checkProbe(probe: Probe, spec: Spec, opts: PageCheckOptions = {}): PageCheckResult {
  const rules = new Map<RuleId, RuleSetting & { level: "error" | "warn" }>(spec.rules.flatMap((r) =>
    (r.level === "error" || r.level === "warn") && (!opts.rules || opts.rules.includes(r.id)) && r.id !== "component-override" && !(r.id === "raw-control" && probe.source === "figma")
      ? [[r.id, { ...r, level: r.level }] as const] : []));
  const path = pagePath(probe.url);
  const exceptions = spec.exceptions.filter((e) => rules.has(e.rule) && !(e.file && !e.page && !e.selector) &&
    (!e.page || (path !== null && pageGlob(e.page).test(path))));
  const overrides = new Map<string, { where: string; value: string | number }[]>();
  if (rules.has("token-color") || rules.has("spacing-scale") || rules.has("font-scale")) {
    for (const c of spec.components) for (const { where, props } of c.overrides ?? []) {
      for (const [prop, value] of Object.entries(props)) {
        const key = overrideProp(prop);
        const list = overrides.get(key);
        if (list) list.push({ where, value });
        else overrides.set(key, [{ where, value }]);
      }
    }
  }
  const selectors = new Set<string>();
  for (const e of exceptions) if (e.selector) selectors.add(e.selector);
  for (const list of overrides.values()) for (const { where } of list) if (where) selectors.add(where);
  const matched = new Set<string>();
  const allows: Allows = (prop, equals) => overrides.get(prop)?.some(({ where, value }) => (!where || matched.has(where)) && equals(value)) ?? false;

  const palette = rules.has("token-color") ? Object.entries(spec.tokens.color).flatMap(([name, v]) =>
    (typeof v === "string" ? [[name, v]] : Object.entries(v).map(([mode, x]) => [`${name}（${mode}）`, x])).flatMap(([label, raw]) => {
      const color = parsePaintColor(raw);
      return color && color[3] > 0 ? [{ name: label, color }] : [];
    })) : [];
  const spacing = rules.has("spacing-scale");
  const scale = [0, ...spec.tokens.space, ...(rules.get("spacing-scale")?.allow ?? [])];
  const onScale = new Set(scale);
  const font = rules.has("font-scale");
  const contrast = rules.get("contrast");
  const controls = rules.has("raw-control") ? rawControls(spec) : undefined;
  const patterns = new Map(rules.has("pattern-consistency") ? spec.components.filter((c) => c.kind === "custom" && c.key).map((c) => {
    const key = c.key!;
    const sizes = Object.entries(key).flatMap(([prop, value]) => prop.endsWith("Size") && typeof value === "number" ? [{ prop, value }] : []);
    return [c.name, { key, sizes }] as const;
  }) : []);
  const lastTextAt = new Map<number, number>();
  for (const { sizes } of patterns.values()) for (const { value } of sizes) lastTextAt.set(value, 0);

  const findings: Finding[] = [];
  const more: Record<string, number> = {};
  const shown = new Map<RuleId, number>();
  const limit = findingLimit(opts.perRule, 50);
  const addFor = (node: ProbeNode): Add => (rule, prop, issue) => {
    const setting = rules.get(rule);
    if (!setting || exceptions.some((e) => e.rule === rule && (!e.selector || matched.has(e.selector)))) return;
    const count = shown.get(rule) ?? 0;
    if (count >= limit) { more[rule] = (more[rule] ?? 0) + 1; return; }
    shown.set(rule, count + 1);
    findings.push({ ...issue, id: `page:${rule}:${node.id}:${prop}`, rule, layer: "rule", level: setting.level, node: node.sel, ...sourceLocation(node.src), status: "open" });
  };

  type Enter = { node: ProbeNode; bg: Rgba; fg: Rgba | null };
  type Leave = { added?: string[]; checkSizes?: () => void };
  const stack: (Enter | Leave)[] = [{ node: probe.root, bg: WHITE, fg: null }];
  let nodes = 0;
  while (stack.length) {
    const frame = stack.pop()!;
    if (!("node" in frame)) {
      frame.checkSizes?.();
      for (const s of frame.added ?? []) matched.delete(s);
      continue;
    }
    const { node } = frame;
    const start = ++nodes;
    let added: string[] | undefined;
    for (const s of selectors) if (!matched.has(s) && node.sel.includes(s)) {
      matched.add(s);
      (added ??= []).push(s);
    }

    const { style } = node;
    const text = !!node.text?.trim();
    const add = addFor(node);
    const color = palette.length || contrast ? parsePaintColor(style.color) : null;
    const inherited = !style.color || /^(inherit|unset|currentcolor)$/i.test(style.color.trim());
    const fg = inherited ? frame.fg : color;
    const fill = contrast ? parsePaintColor(style.bg) : null;
    const bg = fill ? colorOver(fill, frame.bg) : frame.bg;

    // Only CSS foreground colors can be inherited; a Figma text fill belongs to its own node.
    const sameAsParent = probe.source !== "figma" && !!color && !!frame.fg && sameColor(color, frame.fg);
    if (palette.length) checkColors(style, color, inherited || sameAsParent, palette, spec.tolerance.color, allows, add);
    if (spacing) checkSpacing(style, scale, onScale, allows, add);
    if (font && text) checkFont(style, spec.tokens.font, allows, add);
    const raw = !node.comp && controls?.get(node.tag.toLowerCase());
    if (raw) add("raw-control", "tag", raw);
    if (rules.has("text-overflow") && node.clipped === true) add("text-overflow", "clipped", {
      actual: "文字被裁掉", expected: "文字可读，截断时有省略号", delta: 1, fix: "给文字留出空间或允许换行；需要截断时加省略号",
    });
    if (contrast && text && fg) checkContrast(style, fg, bg, contrast.min ?? 4.5, add);

    if (text && style.fontSize !== undefined) for (const target of lastTextAt.keys()) {
      if (Math.abs(style.fontSize - target) <= spec.tolerance.fontSize) lastTextAt.set(target, start);
    }
    const pattern = node.comp?.custom === true ? patterns.get(node.comp.name) : undefined;
    if (pattern) checkPattern(node, pattern.key, spec.tolerance, add);
    // At exit, a hit after this node's entry can only be in its descendants. No subtree rescans.
    const checkSizes = pattern?.sizes.length ? () => {
      for (const { prop, value } of pattern.sizes) if (lastTextAt.get(value)! <= start) add("pattern-consistency", prop, {
        actual: `子孙文字中未找到 ${prop} 对应的字号`, expected: `${value}px`, delta: 1, fix: `确认块里的 ${prop} 文字，并把字号改成样板的 ${value}px`,
      });
    } : undefined;
    if (added || checkSizes) stack.push({ added, checkSizes });
    for (let i = node.children.length - 1; i >= 0; i--) stack.push({ node: node.children[i], bg, fg });
  }
  findings.sort((a, b) => DISPLAY_ORDER[a.level] - DISPLAY_ORDER[b.level]);
  return { findings, more, nodes };
}

/** The Agent view can fold findings again without losing the counts omitted by the checker. */
export function pageCheckText(result: PageCheckResult, opts: { perRule?: number; header?: string } = {}): string {
  const perRule = findingLimit(opts.perRule, 5);
  const total = result.findings.length + Object.values(result.more).reduce((n, more) => n + more, 0);
  const head = opts.header ? `${opts.header}：` : "";
  const lines = [`${head}查了 ${result.nodes} 个节点，${total ? `${total} 处问题` : "没有发现问题"}。`];
  const groups = new Map<string, Finding[]>();
  for (const f of result.findings) {
    const list = groups.get(f.rule);
    if (list) list.push(f);
    else groups.set(f.rule, [f]);
  }
  for (const rule of new Set([...groups.keys(), ...Object.keys(result.more)])) {
    const group = groups.get(rule) ?? [];
    lines.push("", rule);
    for (const f of group.slice(0, perRule)) {
      const loc = f.file ? `（${f.file}${f.line === undefined ? "" : `:${f.line}`}）` : "";
      const oneLine = (text: string) => text.replace(/\s*[\r\n]+\s*/g, " ");
      lines.push(oneLine(`  ${f.node ?? ""}${loc} ${LEVEL_WORD[f.level]} ${f.actual ?? ""} → ${f.fix ?? f.expected ?? ""}`));
    }
    const hidden = Math.max(0, group.length - perRule) + (result.more[rule] ?? 0);
    if (hidden) lines.push(`  另有 ${hidden} 处`);
  }
  return lines.join("\n");
}
