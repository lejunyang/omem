// Colour arithmetic for the chart themes (theme.ts): OKLCH to keep a tint's lightness when the theme colour
// changes, WCAG contrast, and the distance between two colours as people with colour-vision deficiency see them.

export type Lch = { l: number; c: number; h: number };
type Rgb = [number, number, number];

export const isHex = (s: string) => /^#[0-9a-f]{6}$/i.test(s);

const toLinear = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const toGamma = (v: number) => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);
const linear = (hex: string): Rgb => [1, 3, 5].map((i) => toLinear(parseInt(hex.slice(i, i + 2), 16) / 255)) as Rgb;

function labOf([r, g, b]: Rgb): Rgb {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}

function rgbOf({ l, c, h }: Lch): Rgb {
  const a = c * Math.cos((h * Math.PI) / 180), b = c * Math.sin((h * Math.PI) / 180);
  const x = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3, y = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3, z = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [4.0767416621 * x - 3.3077115913 * y + 0.2309699292 * z, -1.2684380046 * x + 2.6097574011 * y - 0.3413193965 * z, -0.0041960863 * x - 0.7034186147 * y + 1.707614701 * z];
}

export function toLch(hex: string): Lch {
  const [l, a, b] = labOf(linear(hex));
  return { l, c: Math.hypot(a, b), h: ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360 };
}

/** The colour as hex; chroma is lowered until a screen can show it, lightness and hue stay. */
export function fromLch(v: Lch): string {
  const l = Math.min(1, Math.max(0, v.l));
  let lo = 0, hi = v.c;
  const fits = (c: number) => rgbOf({ l, c, h: v.h }).every((x) => x >= -0.0005 && x <= 1.0005);
  if (!fits(hi)) { for (let i = 0; i < 20; i++) { const mid = (lo + hi) / 2; if (fits(mid)) lo = mid; else hi = mid; } hi = lo; }
  return `#${rgbOf({ l, c: hi, h: v.h }).map((x) => Math.round(Math.min(1, Math.max(0, toGamma(Math.min(1, Math.max(0, x))))) * 255).toString(16).padStart(2, "0")).join("")}`;
}

const luminance = (hex: string) => { const [r, g, b] = linear(hex); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
export function contrast(a: string, b: string) {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

/** The colour, darkened just enough to reach `ratio` against a light surface. */
export function readable(hex: string, surface: string, ratio: number): string {
  let out = hex;
  for (let v = toLch(hex); contrast(out, surface) < ratio && v.l > 0.1; ) { v = { ...v, l: v.l - 0.01 }; out = fromLch(v); }
  return out;
}

// Machado, Oliveira and Fernandes (2009), severity 1, on linear RGB.
const DEFICIENCIES = [
  [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
  [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.01182, 0.04294, 0.968881]],
] as const;
const seen = (rgb: Rgb, m: (typeof DEFICIENCIES)[number]) => m.map((row) => Math.min(1, Math.max(0, row[0] * rgb[0] + row[1] * rgb[1] + row[2] * rgb[2]))) as Rgb;
const apart = (a: Rgb, b: Rgb) => { const x = labOf(a), y = labOf(b); return 100 * Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]); };

/** How far apart two colours look (OKLab × 100): to everyone, and at worst with protanopia or deuteranopia. */
export function difference(a: string, b: string) {
  const x = linear(a), y = linear(b);
  return { normal: apart(x, y), cvd: Math.min(...DEFICIENCIES.map((m) => apart(seen(x, m), seen(y, m)))) };
}
