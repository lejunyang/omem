/**
 * Literal style values for the source check (docs/v2/loops/ui-design.md §8.2): colors to RGBA, lengths to
 * px, and which properties take which scale. Pure; nothing here reads files or the database.
 */

export type Rgba = [number, number, number, number];

/** The CSS named colors, so that `white` matches a token written `#ffffff`. */
const NAMED: Record<string, string> = {
  aliceblue: "f0f8ff", antiquewhite: "faebd7", aqua: "00ffff", aquamarine: "7fffd4", azure: "f0ffff", beige: "f5f5dc", bisque: "ffe4c4",
  black: "000000", blanchedalmond: "ffebcd", blue: "0000ff", blueviolet: "8a2be2", brown: "a52a2a", burlywood: "deb887", cadetblue: "5f9ea0",
  chartreuse: "7fff00", chocolate: "d2691e", coral: "ff7f50", cornflowerblue: "6495ed", cornsilk: "fff8dc", crimson: "dc143c", cyan: "00ffff",
  darkblue: "00008b", darkcyan: "008b8b", darkgoldenrod: "b8860b", darkgray: "a9a9a9", darkgreen: "006400", darkgrey: "a9a9a9", darkkhaki: "bdb76b",
  darkmagenta: "8b008b", darkolivegreen: "556b2f", darkorange: "ff8c00", darkorchid: "9932cc", darkred: "8b0000", darksalmon: "e9967a",
  darkseagreen: "8fbc8f", darkslateblue: "483d8b", darkslategray: "2f4f4f", darkslategrey: "2f4f4f", darkturquoise: "00ced1", darkviolet: "9400d3",
  deeppink: "ff1493", deepskyblue: "00bfff", dimgray: "696969", dimgrey: "696969", dodgerblue: "1e90ff", firebrick: "b22222", floralwhite: "fffaf0",
  forestgreen: "228b22", fuchsia: "ff00ff", gainsboro: "dcdcdc", ghostwhite: "f8f8ff", gold: "ffd700", goldenrod: "daa520", gray: "808080",
  green: "008000", greenyellow: "adff2f", grey: "808080", honeydew: "f0fff0", hotpink: "ff69b4", indianred: "cd5c5c", indigo: "4b0082",
  ivory: "fffff0", khaki: "f0e68c", lavender: "e6e6fa", lavenderblush: "fff0f5", lawngreen: "7cfc00", lemonchiffon: "fffacd", lightblue: "add8e6",
  lightcoral: "f08080", lightcyan: "e0ffff", lightgoldenrodyellow: "fafad2", lightgray: "d3d3d3", lightgreen: "90ee90", lightgrey: "d3d3d3",
  lightpink: "ffb6c1", lightsalmon: "ffa07a", lightseagreen: "20b2aa", lightskyblue: "87cefa", lightslategray: "778899", lightslategrey: "778899",
  lightsteelblue: "b0c4de", lightyellow: "ffffe0", lime: "00ff00", limegreen: "32cd32", linen: "faf0e6", magenta: "ff00ff", maroon: "800000",
  mediumaquamarine: "66cdaa", mediumblue: "0000cd", mediumorchid: "ba55d3", mediumpurple: "9370db", mediumseagreen: "3cb371",
  mediumslateblue: "7b68ee", mediumspringgreen: "00fa9a", mediumturquoise: "48d1cc", mediumvioletred: "c71585", midnightblue: "191970",
  mintcream: "f5fffa", mistyrose: "ffe4e1", moccasin: "ffe4b5", navajowhite: "ffdead", navy: "000080", oldlace: "fdf5e6", olive: "808000",
  olivedrab: "6b8e23", orange: "ffa500", orangered: "ff4500", orchid: "da70d6", palegoldenrod: "eee8aa", palegreen: "98fb98",
  paleturquoise: "afeeee", palevioletred: "db7093", papayawhip: "ffefd5", peachpuff: "ffdab9", peru: "cd853f", pink: "ffc0cb", plum: "dda0dd",
  powderblue: "b0e0e6", purple: "800080", rebeccapurple: "663399", red: "ff0000", rosybrown: "bc8f8f", royalblue: "4169e1", saddlebrown: "8b4513",
  salmon: "fa8072", sandybrown: "f4a460", seagreen: "2e8b57", seashell: "fff5ee", sienna: "a0522d", silver: "c0c0c0", skyblue: "87ceeb",
  slateblue: "6a5acd", slategray: "708090", slategrey: "708090", snow: "fffafa", springgreen: "00ff7f", steelblue: "4682b4", tan: "d2b48c",
  teal: "008080", thistle: "d8bfd8", tomato: "ff6347", turquoise: "40e0d0", violet: "ee82ee", wheat: "f5deb3", white: "ffffff",
  whitesmoke: "f5f5f5", yellow: "ffff00", yellowgreen: "9acd32",
};

function hexRgba(hex: string): Rgba | null {
  const h = hex.replace(/^#/, "").toLowerCase();
  if (!/^[0-9a-f]+$/.test(h)) return null;
  const full = h.length === 3 || h.length === 4 ? [...h].map((c) => c + c).join("") : h;
  if (full.length !== 6 && full.length !== 8) return null;
  const n = (i: number) => parseInt(full.slice(i, i + 2), 16);
  return [n(0), n(2), n(4), full.length === 8 ? Math.round((n(6) / 255) * 100) / 100 : 1];
}

function channel(s: string, max: number): number | null {
  const t = s.trim();
  if (t.endsWith("%")) {
    const v = Number(t.slice(0, -1));
    return Number.isFinite(v) ? (v / 100) * max : null;
  }
  const v = Number(t);
  return Number.isFinite(v) ? v : null;
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hue = ((h % 360) + 360) % 360 / 360;
  if (s === 0) return [l * 255, l * 255, l * 255];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const f = (t: number) => {
    const x = t < 0 ? t + 1 : t > 1 ? t - 1 : t;
    if (x < 1 / 6) return p + (q - p) * 6 * x;
    if (x < 1 / 2) return q;
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
    return p;
  };
  return [f(hue + 1 / 3) * 255, f(hue) * 255, f(hue - 1 / 3) * 255];
}

/** A color literal (hex, rgb(a), hsl(a), a named color) as RGBA; null when it is not one or cannot be read. */
export function parseColor(raw: string): Rgba | null {
  const s = raw.trim().toLowerCase();
  if (s.startsWith("#")) return hexRgba(s);
  if (NAMED[s]) return hexRgba(NAMED[s]);
  const m = /^(rgba?|hsla?)\(([^()]*)\)$/.exec(s);
  if (!m) return null;
  // rgb(1, 2, 3 / .5), rgb(1 2 3), rgba(1,2,3,.5)
  const parts = m[2].replace(/\//g, " ").split(/[\s,]+/).filter(Boolean);
  if (parts.length < 3 || parts.length > 4) return null;
  const alpha = parts[3] === undefined ? 1 : channel(parts[3], 1);
  if (alpha === null) return null;
  const a = Math.round(alpha * 100) / 100;
  if (m[1].startsWith("rgb")) {
    const c = parts.slice(0, 3).map((p) => channel(p, 255));
    if (c.some((x) => x === null)) return null;
    return [Math.round(c[0]!), Math.round(c[1]!), Math.round(c[2]!), a];
  }
  const h = Number(parts[0].replace(/deg$/, ""));
  const sat = channel(parts[1], 1);
  const l = channel(parts[2], 1);
  if (!Number.isFinite(h) || sat === null || l === null) return null;
  const [r, g, b] = hslToRgb(h, sat, l);
  return [Math.round(r), Math.round(g), Math.round(b), a];
}

export function isNamedColor(word: string) {
  return Object.hasOwn(NAMED, word.toLowerCase());
}

export function colorText(c: Rgba): string {
  const hex = (n: number) => n.toString(16).padStart(2, "0");
  return c[3] === 1 ? `#${hex(c[0])}${hex(c[1])}${hex(c[2])}` : `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${c[3]})`;
}

/** The largest per-channel difference (alpha counted on the same 0–255 scale). */
export function colorDistance(a: Rgba, b: Rgba): number {
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]), Math.round(Math.abs(a[3] - b[3]) * 255));
}

/**
 * The color literals in a value, with where they start in it. What `var(…)`, `$x`, `@x`, interpolation,
 * `url(…)` and strings hold is not a literal of this value and is skipped. Named colors are only read
 * when `named` (a property that takes a color), so a font called “Red” is not one.
 */
export function colorsIn(value: string, named: boolean): { text: string; at: number }[] {
  const masked = maskValue(value);
  const out: { text: string; at: number }[] = [];
  const re = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\([^()]*\)|\b[a-zA-Z]+\b/g;
  for (let m = re.exec(masked); m; m = re.exec(masked)) {
    const t = m[0];
    if (t.startsWith("#")) {
      if ([3, 4, 6, 8].includes(t.length - 1)) out.push({ text: value.slice(m.index, m.index + t.length), at: m.index });
    } else if (t.includes("(")) out.push({ text: value.slice(m.index, m.index + t.length), at: m.index });
    else if (named && isNamedColor(t) && masked[m.index - 1] !== "-" && masked[m.index + t.length] !== "-") out.push({ text: t, at: m.index });
  }
  return out;
}

/**
 * The value with what is not this value's own literal blanked out (same length, so offsets hold):
 * `var(…)`, `env(…)`, `url(…)`, strings, `#{…}` / `@{…}` interpolation, `$x` / `@x` variables.
 */
export function maskValue(value: string): string {
  const chars = [...value];
  const blank = (from: number, to: number) => {
    for (let i = from; i < to && i < chars.length; i++) chars[i] = " ";
  };
  const close = (from: number) => {
    let depth = 0;
    for (let i = from; i < value.length; i++) {
      if (value[i] === "(") depth++;
      else if (value[i] === ")" && --depth === 0) return i + 1;
    }
    return value.length;
  };
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (c === '"' || c === "'") {
      const end = value.indexOf(c, i + 1);
      const to = end < 0 ? value.length : end + 1;
      blank(i, to);
      i = to - 1;
    } else if ((c === "#" || c === "@" || c === "$") && value[i + 1] === "{") {
      const end = value.indexOf("}", i);
      const to = end < 0 ? value.length : end + 1;
      blank(i, to);
      i = to - 1;
    } else if ((c === "$" || c === "@") && /[\w-]/.test(value[i + 1] ?? "")) {
      let j = i + 1;
      while (j < value.length && /[\w-]/.test(value[j])) j++;
      blank(i, j);
      i = j - 1;
    } else if (/[a-z]/i.test(c) && (i === 0 || !/[\w-]/.test(value[i - 1]))) {
      const m = /^(var|env|url|theme|calc|constant)\(/i.exec(value.slice(i));
      if (m && m[1].toLowerCase() !== "calc") {
        const to = close(i + m[1].length);
        blank(i, to);
        i = to - 1;
      }
    }
  }
  return chars.join("");
}

/** A length in a value: its number, unit (`px`, `` for a bare number) and where it starts. */
export type Length = { n: number; unit: string; at: number; text: string };

/** The lengths in a value, outside `var(…)`, variables and `calc(…)` (a computed length is not a scale step). */
export function lengthsIn(value: string): Length[] {
  let masked = maskValue(value);
  masked = masked.replace(/\bcalc\((?:[^()]|\([^()]*\))*\)/gi, (m) => " ".repeat(m.length));
  const out: Length[] = [];
  const re = /(^|[\s,(/])(-?\d*\.?\d+)([a-z%]*)(?=$|[\s,)/!])/gi;
  for (let m = re.exec(masked); m; m = re.exec(masked)) {
    const at = m.index + m[1].length;
    out.push({ n: Number(m[2]), unit: m[3].toLowerCase(), at, text: m[2] + m[3] });
  }
  return out;
}

// The source check has no computed root style, so rem always uses the same baseline.
const ROOT_PX = 16;

export function scalePx(n: number, unit: string): number | null {
  return unit === "px" ? n : unit === "rem" ? n * ROOT_PX : null;
}

export function scaleLengthText(px: number, unit: string): string {
  return unit === "rem" ? `${px / ROOT_PX}rem（${px}px）` : `${px}px`;
}

const FONT_NUMBER = "(?:\\d*\\.\\d+|\\d+)";
const FONT_PREFIX = /^(?:normal|italic|oblique|small-caps|(?:ultra-|extra-|semi-)?(?:condensed|expanded)|bold|bolder|lighter|\d+(?:\.\d+)?)\s+/i;
const FONT_TAIL = new RegExp(`^(${FONT_NUMBER}(?:[a-z%]+)?|[a-z-]+)(?:\\s*/\\s*(${FONT_NUMBER}(?:[a-z%]+)?|normal))?\\s+([^\\s/,].*)$`, "is");

/** Read literal parts only: a substitution anywhere can change how the shorthand is parsed. */
export function fontParts(value: string): { size: string; weight?: string; height?: string } | null {
  if (/\b(?:var|env|theme|constant)\(|[#@$]\{|[@$][\w-]/i.test(value)) return null;
  let rest = value.trim();
  let weight: string | undefined;
  for (let m = FONT_PREFIX.exec(rest); m; m = FONT_PREFIX.exec(rest)) {
    const word = m[0].trim();
    // `normal` can stand for several properties, so do not infer a weight from it.
    if (/^(?:bold|bolder|lighter|\d+(?:\.\d+)?)$/i.test(word)) weight = word;
    rest = rest.slice(m[0].length);
  }
  const m = FONT_TAIL.exec(rest);
  if (!m) return null;
  const [, size, height] = m;
  // A keyword with no size (including a system font) does not describe literal parts.
  if (!/^(?:\d|\.|(?:xx?-small|small|medium|large|x{1,3}-large|smaller|larger|math)$)/i.test(size)) return null;
  return { size, weight, height };
}

/** Properties whose value takes a color (named colors read only there). */
export function takesColor(prop: string): boolean {
  return /^(color|background|background-color|border|border-(top|right|bottom|left|block|inline)(-(start|end))?(-color)?|border-color|outline|outline-color|fill|stroke|box-shadow|text-shadow|caret-color|text-decoration|text-decoration-color|column-rule|column-rule-color|accent-color|stop-color|flood-color|lighting-color)$/.test(prop);
}

/** Properties on the spacing scale. */
export function onSpacingScale(prop: string): boolean {
  return /^(margin|padding)(-(top|right|bottom|left|block|inline)(-(start|end))?)?$/.test(prop) || /^(gap|row-gap|column-gap|grid-gap|grid-row-gap|grid-column-gap|top|right|bottom|left|inset(-(block|inline)(-(start|end))?)?)$/.test(prop);
}

/** `marginTop` → `margin-top`; `WebkitX` → `-webkit-x`; kebab already stays. */
export function kebab(prop: string): string {
  if (prop.includes("-")) return prop.toLowerCase();
  const k = prop.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
  return /^(webkit|moz|ms)-/.test(k) ? "-" + k : k;
}

/** The nearest of `scale` to `n`, ties to the smaller. */
export function nearest(scale: number[], n: number): number | null {
  let best: number | null = null;
  for (const s of scale) if (best === null || Math.abs(s - n) < Math.abs(best - n) || (Math.abs(s - n) === Math.abs(best - n) && s < best)) best = s;
  return best;
}

/** A flat paint from a probe; missing, inherited, and non-solid paints have no literal color. */
export function parsePaintColor(raw?: string): Rgba | null {
  const text = raw?.trim().toLowerCase();
  if (text === "transparent") return [0, 0, 0, 0];
  // Only pass literal candidates to the shared parser, not keywords such as `inherit`.
  return text && (text.startsWith("#") || /^(?:rgba?|hsla?)\(/.test(text) || isNamedColor(text)) ? parseColor(text) : null;
}

/** A literal drawn over an opaque backdrop. Keep fractional channels until computing luminance. */
export function colorOver(fg: Rgba, bg: Rgba): Rgba {
  const a = Math.min(1, Math.max(0, fg[3]));
  if (a === 0) return bg;
  if (a === 1) return fg;
  return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1];
}

/** WCAG contrast of two opaque colors, after any alpha has been composited. */
export function contrastRatio(a: Rgba, b: Rgba): number {
  const linear = (n: number) => {
    const s = Math.min(255, Math.max(0, n)) / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const luminance = ([r, g, b]: Rgba) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

type ProbeStyle = import("../types.ts").ProbeNode["style"];
type OverrideIndex = Map<string, { where: string; value: string | number }[]>;
export type Allows = (prop: string, equals: (value: string | number) => boolean) => boolean;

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

export function indexOverrides(components: import("../types.ts").ComponentEntry[]) {
  const overrides: OverrideIndex = new Map();
  const selectors = new Set<string>();
  for (const c of components) for (const { where, props } of c.overrides ?? []) {
    for (const [prop, value] of Object.entries(props)) {
      const key = overrideProp(prop);
      const list = overrides.get(key);
      if (list) list.push({ where, value });
      else overrides.set(key, [{ where, value }]);
      if (where) selectors.add(where);
    }
  }
  return { overrides, selectors };
}

export function overrideAllows(overrides: OverrideIndex, matched: ReadonlySet<string>): Allows {
  return (prop, equals) => overrides.get(prop)?.some(({ where, value }) => (!where || matched.has(where)) && equals(value)) ?? false;
}

/** The probe has selector strings, not a DOM; the caller drops new matches when leaving a subtree. */
export function enterSelectors(sel: string, selectors: ReadonlySet<string>, matched: Set<string>): string[] | undefined {
  let added: string[] | undefined;
  for (const s of selectors) if (!matched.has(s) && sel.includes(s)) {
    matched.add(s);
    (added ??= []).push(s);
  }
  return added;
}

/**
 * Whether a page element is the component library's own, by the classes in the last step of its
 * selector: the spec's `libraryClasses` and every library component's `classPrefix`. A prefix that
 * ends in `-` or `_` owns every class starting with it; any other owns the class itself and the ones
 * that continue it after `-` or `_` (`acme-button` owns `acme-button__text`, not `acme-buttons`).
 * Null when the spec names no prefix.
 */
export function libraryOwner(spec: Pick<import("../types.ts").Spec, "components" | "libraryClasses">): ((sel: string) => boolean) | null {
  const prefixes = new Set(spec.libraryClasses ?? []);
  for (const c of spec.components) if (c.kind !== "custom" && c.code?.classPrefix) prefixes.add(c.code.classPrefix);
  if (!prefixes.size) return null;
  const open: string[] = [];
  const whole: string[] = [];
  for (const p of prefixes) (/[-_]$/.test(p) ? open : whole).push(p);
  const owns = (cls: string) => open.some((p) => cls.startsWith(p)) ||
    whole.some((p) => cls.startsWith(p) && (cls.length === p.length || cls[p.length] === "-" || cls[p.length] === "_"));
  return (sel) => {
    const step = sel.slice(sel.lastIndexOf(" ") + 1);
    if (!step.includes(".")) return false;
    for (const m of step.matchAll(/\.(-?[A-Za-z_][\w-]*)/g)) if (owns(m[1])) return true;
    return false;
  };
}

export function allowedLength(allows: Allows, prop: string, value: number, style: ProbeStyle): boolean {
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

export function allowedPadding(allows: Allows, pad: NonNullable<ProbeStyle["pad"]>): boolean {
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

export function colorOverride(allows: Allows, prop: string, raw: string, color?: Rgba): boolean {
  return allows(prop, (v) => {
    if (typeof v !== "string") return false;
    if (norm(v) === norm(raw)) return true;
    if (prop === "border" || prop === "shadow") return paintValue(v) === paintValue(raw);
    const c = color && parsePaintColor(v);
    return !!c && !!color && c.every((channel, i) => channel === color[i]);
  });
}

/** Take the paint out before reading lengths; rgb() channels can look like bare numbers. */
function shorthandPaint(raw: string) {
  const value = norm(raw);
  const literal = colorsIn(value, true)[0];
  const transparent = /\btransparent\b/.exec(value);
  const paint = literal ?? (transparent && { text: transparent[0], at: transparent.index });
  return paint ? { rest: norm(`${value.slice(0, paint.at)} ${value.slice(paint.at + paint.text.length)}`), color: parsePaintColor(paint.text) ?? undefined }
    : { rest: value, color: undefined };
}

export function borderParts(raw: string): { width?: number; color?: Rgba } {
  const { rest, color } = shorthandPaint(raw);
  const part = lengthsIn(rest)[0];
  const width = /\b(?:none|hidden)\b/.test(rest) ? 0 : part && (part.unit === "px" || !part.unit) ? part.n : undefined;
  return { width, color };
}

type ShadowParts = { lengths: [number, number, number]; inset: boolean; color?: Rgba };

/** Figma and CSS both use a comma-separated list, with commas inside color functions. */
export function shadowParts(raw: string): ShadowParts[] | null {
  if (norm(raw) === "none") return [];
  const shadows: ShadowParts[] = [];
  for (const item of raw.split(/,(?![^()]*\))/)) {
    const { rest, color } = shorthandPaint(item);
    const inset = /\binset\b/.test(rest);
    const parts = pixels(norm(rest.replace(/\binset\b/, " ")));
    if (parts.length < 2 || parts.length > 4) return null;
    const [x, y, blur = 0, spread = 0] = parts;
    if (color?.[3] === 0 || (!x && !y && !blur && !spread)) continue;
    shadows.push({ lengths: [x, y, blur], inset, color });
  }
  return shadows;
}
