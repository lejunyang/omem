/**
 * The source check (docs/v2/loops/ui-design.md §8.2): style values in changed files against a design spec,
 * without a browser. Files and the spec in, findings out; nothing here reads files, Git or the database.
 *
 * Rules (each at its level in `spec.rules`; a rule not listed there, or `off`, is not checked):
 * - `token-color`: a color literal that is not one of the token colors; a near one (every channel within
 *   `tolerance.color`) names the token to use, a far one the nearest.
 * - `spacing-scale`: a px or rem margin / padding / gap / inset not on `tokens.space` (or the rule's `allow`).
 * - `font-scale`: a font-size, font-weight or line-height not on `tokens.font`.
 * - `component-override`: a declaration under a selector with a library component's `classPrefix` that is
 *   not one of that component's `overrides`. A declaration an override lists is expected: no rule reports it.
 * - `raw-control`: a plain element a component's `insteadOf` names (only the phrases `rawControlMatcher` reads).
 *
 * A finding matched by one of `spec.exceptions` (its rule, and its `file` glob and / or `selector` when
 * given; an exception for a page only does not apply to source) is dropped.
 */

import type { ComponentEntry, Finding, RuleId, RuleSetting, Spec } from "../types.ts";
import { scanFile, type Decl, type TagUse } from "./scan.ts";
import { colorDistance, colorsIn, colorText, fontParts, kebab, lengthsIn, maskValue, nearest, onSpacingScale, parseColor, scaleLengthText, scalePx, takesColor, type Rgba } from "./values.ts";

/** A file to check: its path (relative to the workspace, as reported) and text; `lines` limits it to changed lines (1-based, inclusive). */
export type LintFile = { path: string; text: string; lines?: [number, number][] };

export type LintResult = {
  findings: Finding[];
  /** Files read (a kind the check understands). */
  files: number;
  /** `insteadOf` phrases no matcher reads: not checked. */
  unchecked: string[];
};

const SOURCE_RULES: RuleId[] = ["token-color", "spacing-scale", "font-scale", "component-override", "raw-control"];

export function lintSources(files: LintFile[], spec: Spec): LintResult {
  const ctx = prepare(spec);
  const findings: Finding[] = [];
  let read = 0;
  for (const f of files) {
    const scan = scanFile(f.path, f.text);
    if (!scan) continue;
    read++;
    const inRange = f.lines ? (line: number) => f.lines!.some(([a, b]) => line >= a && line <= b) : () => true;
    const add = (x: Omit<Finding, "id" | "layer" | "status" | "file" | "level"> & { rule: RuleId; selector?: string }) => {
      if (!x.line || !inRange(x.line)) return;
      const setting = ctx.rules.get(x.rule);
      if (!setting) return;
      if (excepted(spec, x.rule, f.path, x.selector)) return;
      const { selector: _s, ...rest } = x;
      findings.push({ ...rest, id: `src:${f.path}:${x.line}:${x.rule}:${findings.length}`, layer: "source", level: setting.level as "error" | "warn", file: f.path, status: "open" });
    };
    for (const d of scan.decls) {
      if (f.lines && !inRange(d.line)) continue;
      checkDecl(ctx, d, add);
    }
    if (ctx.rules.has("raw-control")) for (const t of scan.tags) if (!f.lines || inRange(t.line)) checkTag(ctx, t, add);
  }
  const order = { error: 0, warn: 1, design: 2 };
  findings.sort((a, b) => order[a.level] - order[b.level] || (a.file ?? "").localeCompare(b.file ?? "") || (a.line ?? 0) - (b.line ?? 0));
  return { findings, files: read, unchecked: ctx.unchecked };
}

type Ctx = {
  rules: Map<RuleId, RuleSetting>;
  colors: { name: string; c: Rgba }[];
  shadows: Set<string>;
  space: Set<number>;
  spaceScale: number[];
  sizes: number[];
  weights: number[];
  lhPx: number[];
  lhRatio: number[];
  tolerance: number;
  prefixed: { comp: ComponentEntry; prefix: string }[];
  raw: { comp: ComponentEntry; phrase: string; match: (t: TagUse) => boolean; specific: boolean }[];
  unchecked: string[];
};

function prepare(spec: Spec): Ctx {
  const rules = new Map<RuleId, RuleSetting>();
  for (const r of spec.rules) if (SOURCE_RULES.includes(r.id) && r.level !== "off") rules.set(r.id, r);
  const colors: Ctx["colors"] = [];
  for (const [name, v] of Object.entries(spec.tokens.color ?? {})) {
    const values = typeof v === "string" ? [[name, v]] : Object.entries(v).map(([mode, x]) => [`${name}（${mode}）`, x]);
    for (const [label, x] of values) {
      const c = parseColor(String(x));
      if (c) colors.push({ name: label, c });
    }
  }
  const allow = rules.get("spacing-scale")?.allow ?? [];
  const spaceScale = [...new Set([...(spec.tokens.space ?? []), ...allow])].sort((a, b) => a - b);
  const lh = Object.values(spec.tokens.font?.lineHeight ?? {}).filter((n) => typeof n === "number");
  const prefixed = spec.components.flatMap((comp) => comp.kind !== "custom" && comp.code?.classPrefix ? [{ comp, prefix: comp.code.classPrefix }] : []).sort((a, b) => b.prefix.length - a.prefix.length);
  const raw: Ctx["raw"] = [];
  const unchecked: string[] = [];
  for (const comp of spec.components) for (const phrase of comp.insteadOf ?? []) {
    const m = rawControlMatcher(phrase);
    if (m) raw.push({ comp, phrase, ...m });
    else if (!unchecked.includes(phrase)) unchecked.push(phrase);
  }
  return {
    rules, colors,
    shadows: new Set(Object.values(spec.tokens.shadow ?? {}).map(normValue)),
    space: new Set([0, ...spaceScale]), spaceScale,
    sizes: spec.tokens.font?.size ?? [], weights: spec.tokens.font?.weight ?? [],
    lhPx: lh.filter((n) => n > 4), lhRatio: lh.filter((n) => n <= 4),
    tolerance: spec.tolerance?.color ?? 4,
    prefixed, raw, unchecked,
  };
}

/**
 * What a plain-language `insteadOf` phrase means as a tag test, for the forms that can be told reliably:
 * a native button / input / select / textarea (an input of a type when the phrase names checkbox, radio
 * or switch), and a div or span with a click handler. Anything else returns null and is not checked.
 */
export function rawControlMatcher(phrase: string): { match: (t: TagUse) => boolean; specific: boolean } | null {
  const s = phrase.toLowerCase();
  const click = /点击|点按|click|可点/.test(s);
  for (const tag of ["div", "span"]) if (new RegExp(`\\b${tag}\\b`).test(s) && click) return { match: (t) => t.tag === tag && t.clickable, specific: true };
  const type = /\b(checkbox|radio)\b/.exec(s)?.[1] ?? (/复选|勾选/.test(s) ? "checkbox" : /单选/.test(s) ? "radio" : null);
  if (type) return { match: (t) => t.tag === "input" && t.type === type, specific: true };
  for (const tag of ["button", "select", "textarea"]) if (new RegExp(`\\b${tag}\\b`).test(s)) return { match: (t) => t.tag === tag, specific: false };
  if (/\binput\b/.test(s)) return { match: (t) => t.tag === "input" && t.type !== "hidden" && t.type !== "checkbox" && t.type !== "radio", specific: false };
  return null;
}

type Add = (x: Omit<Finding, "id" | "layer" | "status" | "file" | "level"> & { rule: RuleId; selector?: string }) => void;

function checkDecl(ctx: Ctx, d: Decl, add: Add) {
  const where = d.selector || undefined;
  // A declaration under a library component's class: allowed when an override lists it, else reported.
  if (d.selector) {
    const hit = ctx.prefixed.find((p) => hasClass(d.selector, p.prefix));
    if (hit) {
      const verdict = overrideVerdict(hit.comp, d);
      if (verdict.covered) return;
      if (ctx.rules.has("component-override"))
        add({
          rule: "component-override", line: d.line, selector: where,
          actual: `${d.selector} { ${d.prop}: ${d.value} }`,
          expected: verdict.expected ?? `${hit.comp.name} 的允许覆盖`,
          fix: verdict.expected
            ? `${hit.comp.name} 在这里允许的是 ${verdict.expected}；改成它，或把这次的写法记进 ${hit.comp.name} 的 overrides`
            : `${d.prop} 不在 ${hit.comp.name} 的 overrides 里：改用组件的属性或变体，确实要覆盖就记进 overrides（带范围和理由）`,
        });
    }
  }
  if (ctx.rules.has("token-color")) checkColor(ctx, d, add, where);
  if (ctx.rules.has("spacing-scale") && onSpacingScale(d.prop)) {
    for (const len of scaleLengths(d)) {
      if (ctx.space.has(Math.abs(len.px))) continue;
      const near = nearest(ctx.spaceScale, Math.abs(len.px));
      if (near === null) continue;
      const to = len.px < 0 ? -near : near;
      const expected = scaleLengthText(to, len.unit);
      add({ rule: "spacing-scale", line: d.line, selector: where, actual: `${d.prop}: ${len.text}`, expected, delta: Math.abs(Math.abs(len.px) - near), fix: `改成档位里的 ${expected}（间距档位 ${ctx.spaceScale.join("/")}）` });
    }
  }
  if (ctx.rules.has("font-scale")) checkFont(ctx, d, add, where);
}

function checkColor(ctx: Ctx, d: Decl, add: Add, where: string | undefined) {
  if (!ctx.colors.length) return;
  if ((d.prop === "box-shadow" || d.prop === "text-shadow") && ctx.shadows.has(normValue(d.value))) return;
  for (const lit of colorsIn(d.value, takesColor(d.prop))) {
    const c = parseColor(lit.text);
    if (!c) continue;
    let best: { name: string; c: Rgba; dist: number } | null = null;
    for (const t of ctx.colors) {
      const dist = colorDistance(c, t.c);
      if (!best || dist < best.dist) best = { ...t, dist };
    }
    if (!best || best.dist === 0) continue;
    const close = best.dist <= ctx.tolerance;
    add({
      rule: "token-color", line: d.line, selector: where, actual: `${d.prop}: ${lit.text}`, expected: `${best.name}（${colorText(best.c)}）`, delta: best.dist,
      fix: close ? `换成 token ${best.name}（${colorText(best.c)}，只差 ${best.dist}）` : `不是 token 颜色；最近的是 ${best.name}（${colorText(best.c)}，每通道最多差 ${best.dist}），确认用哪个 token`,
    });
  }
}

function checkFont(ctx: Ctx, d: Decl, add: Add, where: string | undefined, fontSizePx?: number) {
  if (d.prop === "font") {
    const parts = d.interpolated ? null : fontParts(d.value);
    if (!parts) return;
    const size = scaleLengths({ ...d, value: parts.size })[0];
    checkFont(ctx, { ...d, prop: "font-size", value: parts.size }, add, where);
    if (parts.weight) checkFont(ctx, { ...d, prop: "font-weight", value: parts.weight }, add, where);
    // A unitless height cannot be resolved for a size such as `small` or `1em`.
    if (parts.height && (size || !/^[\d.]+$/.test(parts.height)))
      checkFont(ctx, { ...d, prop: "line-height", value: parts.height }, add, where, size?.px);
  } else if (d.prop === "font-size" && ctx.sizes.length) {
    for (const len of scaleLengths(d)) {
      if (ctx.sizes.includes(len.px)) continue;
      const near = nearest(ctx.sizes, len.px)!;
      const expected = scaleLengthText(near, len.unit);
      add({ rule: "font-scale", line: d.line, selector: where, actual: `font-size: ${len.text}`, expected, delta: Math.abs(len.px - near), fix: `字号改成档位里的 ${expected}（${ctx.sizes.join("/")}）` });
    }
  } else if (d.prop === "font-weight" && ctx.weights.length) {
    const v = d.value.trim().toLowerCase();
    const n = v === "normal" ? 400 : v === "bold" ? 700 : /^\d+$/.test(v) ? Number(v) : null;
    if (n !== null && !ctx.weights.includes(n)) {
      const near = nearest(ctx.weights, n)!;
      add({ rule: "font-scale", line: d.line, selector: where, actual: `font-weight: ${d.value}`, expected: String(near), delta: Math.abs(n - near), fix: `字重改成档位里的 ${near}（${ctx.weights.join("/")}）` });
    }
  } else if (d.prop === "line-height") {
    const v = maskValue(d.value).trim();
    // In React a bare lineHeight number is a ratio, like unitless CSS.
    const length = /^(\d*\.?\d+)(px|rem)$/i.exec(v);
    const ratio = /^(\d*\.?\d+)$/.exec(v);
    if (!length && !ratio) return;
    const unit = length?.[2].toLowerCase() ?? (fontSizePx === undefined ? "" : "px");
    // A shorthand supplies the size needed to compare a ratio with the px scale.
    const n = length ? scalePx(Number(length[1]), unit)! : fontSizePx === undefined ? Number(v) : Number((Number(v) * fontSizePx).toPrecision(15));
    const scale = unit ? ctx.lhPx : ctx.lhRatio;
    if (!Number.isFinite(n) || !scale.length || scale.includes(n)) return;
    const near = nearest(scale, n)!;
    const expected = unit ? scaleLengthText(near, unit) : String(near);
    const steps = `${scale.join("/")}${unit ? "px" : ""}`;
    add({ rule: "font-scale", line: d.line, selector: where, actual: `line-height: ${d.value}`, expected, delta: Math.abs(n - near), fix: `行高改成档位里的 ${expected}（${steps}）` });
  }
}

function scaleLengths(d: Decl) {
  if (d.bare) return d.numbersArePx && Number(d.value) !== 0 ? [{ px: Number(d.value), text: d.value, unit: "px" }] : [];
  return lengthsIn(d.value).flatMap((l) => {
    const px = scalePx(l.n, l.unit);
    return px === null || px === 0 ? [] : [{ ...l, px }];
  });
}

function checkTag(ctx: Ctx, t: TagUse, add: Add) {
  const hits = ctx.raw.filter((r) => r.match(t));
  if (!hits.length) return;
  const specific = hits.filter((h) => h.specific);
  const pick = specific.length ? specific : hits;
  const names = [...new Set(pick.map((h) => h.comp.code?.component ?? h.comp.name))];
  const lib = pick[0].comp.code?.import;
  const what = t.clickable && (t.tag === "div" || t.tag === "span") ? `<${t.tag} 带点击>` : t.type ? `<${t.tag} type="${t.type}">` : `<${t.tag}>`;
  add({ rule: "raw-control", line: t.line, selector: `<${t.tag}>`, actual: what, expected: names.join(" / "), fix: `改用 ${names.join(" 或 ")}${lib ? `（${lib}）` : ""}，规范写明“${pick[0].phrase}”要换成它` });
}

function hasClass(selector: string, prefix: string): boolean {
  let i = selector.indexOf("." + prefix);
  while (i >= 0) {
    // `.acme-btn`, `.acme-btn-primary`: the prefix starts a class name.
    if (i === 0 || !/[\w-]/.test(selector[i - 1])) return true;
    i = selector.indexOf("." + prefix, i + 1);
  }
  return false;
}

function normSelector(s: string) {
  return s.replace(/\s+/g, " ").replace(/\s*([>+~,])\s*/g, "$1").trim();
}

function normValue(s: string) {
  return s.toLowerCase().replace(/\s+/g, " ").replace(/\s*,\s*/g, ",").trim();
}

/** Whether an override of the component lists this declaration (its place, property and value). */
function overrideVerdict(comp: ComponentEntry, d: Decl): { covered: boolean; expected?: string } {
  let expected: string | undefined;
  for (const o of comp.overrides ?? []) {
    if (o.where && !normSelector(d.selector).includes(normSelector(o.where))) continue;
    for (const [k, v] of Object.entries(o.props ?? {})) {
      if (kebab(k) !== d.prop) continue;
      if (sameValue(v, d)) return { covered: true };
      expected = `${d.prop}: ${typeof v === "number" ? `${v}px` : v}`;
    }
  }
  return { covered: false, expected };
}

function sameValue(v: string | number, d: Decl): boolean {
  if (typeof v === "number") {
    if (d.bare) return Number(d.value) === v;
    const ls = lengthsIn(d.value);
    return ls.length === 1 && (ls[0].unit === "px" || ls[0].unit === "") && ls[0].n === v && maskValue(d.value).trim() === ls[0].text;
  }
  return normValue(String(v)) === normValue(d.value);
}

/** `*` within a segment, `**` across them; a pattern without `/` matches the file name anywhere. */
function globMatch(pattern: string, path: string): boolean {
  const p = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  const target = path.replace(/\\/g, "/");
  const re = new RegExp("^" + p.split(/(\*\*\/?|\*|\?)/).map((part) =>
    part === "**/" || part === "**" ? ".*" : part === "*" ? "[^/]*" : part === "?" ? "[^/]" : part.replace(/[.+^${}()|[\]\\]/g, "\\$&")).join("") + "$");
  return re.test(target) || (!p.includes("/") && re.test(target.split("/").pop() ?? ""));
}

function excepted(spec: Spec, rule: RuleId, file: string, selector: string | undefined): boolean {
  return spec.exceptions.some((e) => {
    if (e.rule !== rule) return false;
    if (!e.file && !e.selector) return !e.page; // only a page: about the page check, not source
    if (e.file && !globMatch(e.file, file)) return false;
    if (e.selector && !(selector && normSelector(selector).includes(normSelector(e.selector)))) return false;
    return true;
  });
}

const RULE_WORD: Record<string, string> = { error: "错", warn: "提醒", design: "规范" };

/**
 * The compact text for an Agent: grouped by file, one line per finding (line, level, rule, what was
 * written → what to do), at most `perRule` lines of one rule in a file and “另有 N 处” for the rest.
 */
export function lintText(r: LintResult, opts: { perRule?: number; header?: string } = {}): string {
  const perRule = opts.perRule ?? 5;
  const errors = r.findings.filter((f) => f.level === "error").length;
  const lines: string[] = [];
  const head = opts.header ? `${opts.header}：` : "";
  if (!r.findings.length) lines.push(`${head}查了 ${r.files} 个文件，没有发现问题。`);
  else lines.push(`${head}查了 ${r.files} 个文件，${r.findings.length} 处问题（错误 ${errors}，提醒 ${r.findings.length - errors}）。`);
  const byFile = new Map<string, Finding[]>();
  for (const f of r.findings) byFile.set(f.file ?? "", [...byFile.get(f.file ?? "") ?? [], f]);
  for (const [file, list] of [...byFile].sort((a, b) => a[0].localeCompare(b[0]))) {
    lines.push("", file);
    const shown = new Map<string, number>();
    const hidden = new Map<string, number>();
    for (const f of [...list].sort((a, b) => (a.line ?? 0) - (b.line ?? 0))) {
      const n = shown.get(f.rule) ?? 0;
      if (n >= perRule) {
        hidden.set(f.rule, (hidden.get(f.rule) ?? 0) + 1);
        continue;
      }
      shown.set(f.rule, n + 1);
      lines.push(`  ${f.line} ${RULE_WORD[f.level]} ${f.rule} ${f.actual ?? ""} → ${f.fix ?? f.expected ?? ""}`);
    }
    for (const [rule, n] of hidden) lines.push(`  另有 ${n} 处 ${rule}`);
  }
  if (r.unchecked.length) lines.push("", `没有检查的 insteadOf 写法（判断不了）：${r.unchecked.join("、")}`);
  return lines.join("\n");
}
