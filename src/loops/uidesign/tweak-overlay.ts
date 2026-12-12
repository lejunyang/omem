/**
 * The pure parts of the overlay's style panel (“调样式”, docs/v2/loops/ui-design.md §7): which values a
 * property offers from the spec's tokens, and which token a value typed in is (or that it is off the
 * scale). Like comment-overlay.ts these are sent as their own source (`Function.toString`), so each
 * stands alone: no imports, no names from outside. Tested in test/loops/uidesign/uidesign-tweak.test.ts.
 */

/** The spec's values as the panel gets them (patches.ts overlayTokens); null without a spec. */
export type PanelTokens = {
  space: number[];
  radius: number[];
  fontSize: number[];
  fontWeight: number[];
  lineHeight: { name: string; value: number }[];
  colors: { name: string; value: string }[];
} | null;

/** A value the panel offers: what goes into the style, the token it is, what the chip says, a swatch for a color. */
export type TweakChoice = { value: string; token: string; label: string; swatch?: string };

/** The properties the panel tweaks, in the order it lists them (same as patches.ts PATCH_PROPS). */
export const TWEAK_PROPS: [string, string][] = [
  ["padding-top", "上内边距"], ["padding-right", "右内边距"], ["padding-bottom", "下内边距"], ["padding-left", "左内边距"],
  ["margin-top", "上外边距"], ["margin-right", "右外边距"], ["margin-bottom", "下外边距"], ["margin-left", "左外边距"],
  ["gap", "间距"], ["font-size", "字号"], ["font-weight", "字重"], ["line-height", "行高"],
  ["color", "文字颜色"], ["background-color", "背景色"], ["border-radius", "圆角"], ["width", "宽"], ["height", "高"],
];

/**
 * The token values a property offers: the spacing scale for padding, margin and gap, the radius scale,
 * the type scales, the named line heights, the colors. Numeric scales: the 8 nearest the current value,
 * in order. None for width and height (no scale), or without a spec.
 */
export function tweakChoices(prop: string, tokens: PanelTokens, current: string): TweakChoice[] {
  if (!tokens) return [];
  const px = (v: string) => {
    const m = /^(-?\d*\.?\d+)(px|rem)?$/.exec(v.trim());
    return m ? Number(m[1]) * (m[2] === "rem" ? 16 : 1) : NaN;
  };
  const near = (scale: number[]) => {
    const at = px(current);
    const list = [...new Set(scale)].filter((n) => Number.isFinite(n));
    const picked = Number.isFinite(at) ? [...list].sort((a, b) => Math.abs(a - at) - Math.abs(b - at) || a - b).slice(0, 8) : list.slice(0, 8);
    return picked.sort((a, b) => a - b);
  };
  if (/^(padding|margin)-/.test(prop) || prop === "gap") return near(tokens.space).map((n) => ({ value: `${n}px`, token: `space.${n}`, label: String(n) }));
  if (prop === "border-radius") return near(tokens.radius).map((n) => ({ value: `${n}px`, token: `radius.${n}`, label: String(n) }));
  if (prop === "font-size") return near(tokens.fontSize).map((n) => ({ value: `${n}px`, token: `font.size.${n}`, label: String(n) }));
  if (prop === "font-weight") return [...new Set(tokens.fontWeight)].sort((a, b) => a - b).map((n) => ({ value: String(n), token: `font.weight.${n}`, label: String(n) }));
  if (prop === "line-height") return tokens.lineHeight.map((l) => ({ value: l.value >= 4 ? `${l.value}px` : String(l.value), token: `font.lineHeight.${l.name}`, label: `${l.name} ${l.value}` }));
  if (prop === "color" || prop === "background-color") return tokens.colors.map((c) => ({ value: c.value, token: `color.${c.name}`, label: c.name, swatch: c.value }));
  return [];
}

/**
 * Which token a value is, and whether it is off the scale. `norm`: the color as the page computes it
 * (so `#59636E` and `rgb(89, 99, 110)` are the same); for lengths `px`, `rem` (16px) and a bare
 * number. A value with no scale (width, height, `auto`) is never off the scale.
 */
export function tweakMatch(prop: string, value: string, tokens: PanelTokens, norm: (color: string) => string): { token?: string; offScale: boolean } {
  if (!tokens) return { offScale: false };
  const v = value.trim();
  if (prop === "color" || prop === "background-color") {
    if (!tokens.colors.length) return { offScale: false };
    const want = norm(v);
    const hit = tokens.colors.find((c) => norm(c.value) === want);
    return hit ? { token: `color.${hit.name}`, offScale: false } : { offScale: true };
  }
  const m = /^(-?\d*\.?\d+)(px|rem)?$/i.exec(v);
  if (prop === "font-weight") {
    const n = /^normal$/i.test(v) ? 400 : /^bold$/i.test(v) ? 700 : m && !m[2] ? Number(m[1]) : NaN;
    if (!Number.isFinite(n) || !tokens.fontWeight.length) return { offScale: false };
    return tokens.fontWeight.includes(n) ? { token: `font.weight.${n}`, offScale: false } : { offScale: true };
  }
  if (!m) return { offScale: false };
  const unit = (m[2] ?? "").toLowerCase();
  const n = Number(m[1]) * (unit === "rem" ? 16 : 1);
  if (prop === "line-height") {
    if (!tokens.lineHeight.length) return { offScale: false };
    // A bare number is a ratio; a length is compared with the named heights given in px.
    const hit = tokens.lineHeight.find((l) => (unit ? l.value >= 4 : l.value < 4) && l.value === n);
    return hit ? { token: `font.lineHeight.${hit.name}`, offScale: false } : { offScale: true };
  }
  const scale = /^(padding|margin)-/.test(prop) || prop === "gap" ? { list: tokens.space, name: "space" }
    : prop === "border-radius" ? { list: tokens.radius, name: "radius" }
    : prop === "font-size" ? { list: tokens.fontSize, name: "font.size" } : null;
  if (!scale || !scale.list.length) return { offScale: false };
  // A bare number on a length is not a CSS value; only 0 is.
  if (!unit && n !== 0) return { offScale: false };
  const abs = Math.abs(n);
  return scale.list.includes(abs) ? { token: `${scale.name}.${abs}`, offScale: false } : { offScale: true };
}
