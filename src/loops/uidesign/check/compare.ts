import type { Finding, Probe, ProbeNode, Spec, Tolerance } from "../types.ts";
import {
  allowedLength, allowedPadding, borderParts, colorDistance, colorOverride, enterSelectors, indexOverrides,
  overrideAllows, parsePaintColor, shadowParts, type Allows, type Rgba,
} from "./values.ts";

export type NodePair = { expected: string; actual: string };
type Layer = "component" | "style" | "relation" | "size";
export type CompareOptions = {
  /** Human anchors; when omitted, the two roots are paired. */
  pairs?: NodePair[];
  layers?: Layer[];
  perRule?: number;
};
export type CompareResult = {
  findings: Finding[];
  pairs: (NodePair & { score: number; given: boolean })[];
  unmatched: { expected: string[]; actual: string[] };
  more: Record<string, number>;
  nodes: { expected: number; actual: number };
};

type Entry = {
  node: ProbeNode;
  text: string;
  prefix: string;
  x: number;
  y: number;
  order: number;
  parent?: Entry;
  children: Entry[];
  where: ReadonlySet<string>;
  signals?: ReadonlySet<string>;
  covered?: boolean;
  data?: boolean;
};
type Match = { e: Entry; a: Entry; score: number; given: boolean; edits?: number };
type Add = (layer: Layer, prop: string, expected: string, actual: string, delta?: number, level?: Finding["level"]) => void;
const LAYERS: Layer[] = ["component", "style", "relation", "size"];
const SEVERITY = { error: 0, warn: 1, design: 2 };
const LEVEL_WORD = { error: "错", warn: "提醒", design: "规范" };
const SIDE = ["top", "right", "bottom", "left"] as const;
const SIDE_WORD = ["上", "右", "下", "左"] as const;
const ABSENT = "未采集到";
const MIN_SCORE = 0.34;
const POSITION_RANGE = 80;
const TEXT_POSITION = 16;
const SCORE = {
  component: 50, // A known component can match even after moving.
  exactText: 30, // Equal copy is strong evidence, but still needs some proximity.
  textPrefix: 18, // A shared prefix needs closer geometry than exact copy.
  position: 20, // The position contribution falls to zero at POSITION_RANGE.
  tag: 10, // A shared DOM tag is weak evidence and has no Figma equivalent.
  size: 16, // Similar size and position can match even without a comparable tag.
  structure: 14, // Shared descendant signals can outweigh a small position shift.
};
const SIZE_RATIO = 0.1;
const CHILD_COUNT_SLOP = 1;
const SIGNAL_LIMIT = 64; // Bound per-node work even in deep trees with unique labels.
const outside = (delta: number, tolerance: number) => delta - tolerance > 1e-9;

function wrapper(node: ProbeNode, text: string): boolean {
  const s = node.style;
  if (text || node.comp || node.children.length !== 1 || node.more || s.radius || s.gap || s.pad?.some(Boolean) || (s.opacity !== undefined && s.opacity !== 1)) return false;
  if (s.bg && s.bg.trim().toLowerCase() !== "none" && parsePaintColor(s.bg)?.[3] !== 0) return false;
  if (s.border) {
    const b = borderParts(s.border);
    if (b.width !== 0 && b.color?.[3] !== 0) return false;
  }
  return !s.shadow || shadowParts(s.shadow)?.length === 0;
}

function indexTree(root: ProbeNode, anchors: ReadonlySet<string>, selectors: ReadonlySet<string>) {
  const byId = new Map<string, Entry>();
  const entries: Entry[] = [];
  // Keep raw ancestors for selector matching, but rebase geometry through folded wrappers.
  const stack: { node: ProbeNode; x: number; y: number; parent?: Entry; where: ReadonlySet<string> }[] = [
    { node: root, x: 0, y: 0, where: new Set() },
  ];
  let nodes = 0;
  while (stack.length) {
    const { node, x, y, parent, where } = stack.pop()!;
    nodes++;
    let matched = where;
    if (selectors.size !== where.size) {
      const next = new Set(where);
      if (enterSelectors(node.sel, selectors, next)) matched = next;
    }
    const text = node.text?.trim() ?? "";
    const left = x + node.box[0], top = y + node.box[1];
    if (!anchors.has(node.id) && wrapper(node, text)) {
      stack.push({ node: node.children[0], x: left, y: top, parent, where: matched });
      continue;
    }
    let prefix = "", length = 0;
    for (const ch of text) { prefix += ch; if (++length === 6) break; }
    const entry: Entry = { node, text, prefix: length === 6 ? prefix : "", x: left, y: top,
      order: entries.length, parent, children: [], where: matched };
    entries.push(entry);
    byId.set(node.id, entry);
    parent?.children.push(entry);
    for (let i = node.children.length - 1; i >= 0; i--) {
      stack.push({ node: node.children[i], x: 0, y: 0, parent: entry, where: matched });
    }
  }
  // Summarize once on the folded tree so scoring never has to walk a subtree.
  for (let i = entries.length - 1; i >= 0; i--) entries[i].signals = subtreeSignals(entries[i]);
  return { byId, entries, nodes };
}

function subtreeSignals(entry: Entry): ReadonlySet<string> | undefined {
  const { node, text, children } = entry;
  if (!node.comp && !text && children.length < 2) return children[0]?.signals;
  const signals = new Set<string>();
  if (node.comp) signals.add(`c:${node.comp.name}`);
  if (text) signals.add(`t:${text}`);
  for (const child of children) {
    if (child.signals) for (const key of child.signals) {
      signals.add(key);
      if (signals.size === SIGNAL_LIMIT) return signals;
    }
  }
  return signals.size ? signals : undefined;
}

const position = (e: Entry, a: Entry) => Math.abs(e.x - a.x) + Math.abs(e.y - a.y);
const prefixMatches = (e: Entry, a: Entry) => !!e.prefix && e.prefix === a.prefix;
const anonymous = (entry: Entry) => !entry.node.comp && !entry.text;

type Scoring = { lengthTolerance: number; compareTags: boolean };

function structureScore(e: Entry, a: Entry) {
  const count = (entry: Entry) => entry.children.length + (entry.node.more ?? 0);
  if (Math.abs(count(e) - count(a)) > CHILD_COUNT_SLOP || !e.signals || !a.signals) return 0;
  const [small, large] = e.signals.size <= a.signals.size ? [e.signals, a.signals] : [a.signals, e.signals];
  let shared = 0;
  for (const key of small) if (large.has(key)) shared++;
  return SCORE.structure * shared / (small.size + large.size - shared);
}

function score(e: Entry, a: Entry, { lengthTolerance, compareTags }: Scoring): number {
  if (!!e.text !== !!a.text) return 0;
  const distance = position(e, a);
  const geometry = SCORE.position * Math.max(0, POSITION_RANGE - distance) / POSITION_RANGE;
  if (anonymous(e) && anonymous(a)) {
    // Repeated layouts should not match across unrelated regions solely on structure and size.
    if (distance >= POSITION_RANGE) return 0;
    const tag = compareTags && e.node.tag === a.node.tag ? SCORE.tag : 0;
    const [, , ew, eh] = e.node.box, [, , aw, ah] = a.node.box;
    const close = (from: number, to: number) => !outside(Math.abs(from - to), Math.max(lengthTolerance, from * SIZE_RATIO));
    const size = close(ew, aw) && close(eh, ah) ? SCORE.size : 0;
    return (geometry + tag + size + structureScore(e, a)) / 100;
  }
  const ec = e.node.comp, ac = a.node.comp;
  const identity = ec && ec.name === ac?.name ? SCORE.component : 0;
  const copy = !e.text ? 0 : e.text === a.text ? SCORE.exactText : prefixMatches(e, a) ? SCORE.textPrefix : 0;
  return (identity + copy + geometry) / 100;
}

function bucketKeys(entry: Entry): string[] {
  const { node, text, prefix } = entry;
  if (anonymous(entry)) return ["anonymous"];
  const keys = node.comp ? [`c${text ? 1 : 0}:${node.comp.name}`] : [];
  if (text) keys.push(`t:${text}`);
  if (prefix) keys.push(`p:${prefix}`);
  // In a crowded component bucket, keep candidates that earn both identity and text points.
  if (node.comp && text) keys.push(`ct:${JSON.stringify([node.comp.name, text])}`);
  if (node.comp && prefix) keys.push(`cp:${JSON.stringify([node.comp.name, prefix])}`);
  return keys;
}

function buckets(entries: Entry[]) {
  const map = new Map<string, Entry[]>();
  for (const entry of entries) for (const key of bucketKeys(entry)) {
    const list = map.get(key);
    if (list) list.push(entry);
    else map.set(key, [entry]);
  }
  return map;
}

function nearby(list: Entry[], axis: "x" | "y", target: Entry): number {
  const other = axis === "x" ? "y" : "x";
  let lo = 0, hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const p = list[mid];
    if (p[axis] < target[axis] || (p[axis] === target[axis] && p[other] < target[other])) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function candidates(es: Entry[], as: Entry[], scoring: Scoring): Match[] {
  const out: Match[] = [];
  const add = (e: Entry, a: Entry) => {
    const value = score(e, a, scoring);
    if (value >= MIN_SCORE - 1e-9) out.push({ e, a, score: value, given: false });
  };
  if (es.length <= 200 || as.length <= 200) {
    for (const e of es) for (const a of as) add(e, a);
  } else {
    // Dense buckets keep bounded geometry windows plus an order window for indistinguishable repeats.
    const right = buckets(as);
    for (const [key, left] of buckets(es)) {
      const list = right.get(key);
      if (!list) continue;
      if (list.length <= 32) {
        for (const e of left) for (const a of list) add(e, a);
        continue;
      }
      const byX = [...list].sort((a, b) => a.x - b.x || a.y - b.y || a.order - b.order);
      const byY = [...list].sort((a, b) => a.y - b.y || a.x - b.x || a.order - b.order);
      for (let i = 0; i < left.length; i++) {
        const e = left[i];
        const choices = new Set<Entry>();
        const window = (from: Entry[], mid: number) => {
          for (let j = Math.max(0, mid - 4); j < Math.min(from.length, mid + 5); j++) choices.add(from[j]);
        };
        window(byX, nearby(byX, "x", e));
        window(byY, nearby(byY, "y", e));
        window(list, Math.min(i, list.length - 1));
        for (const a of choices) add(e, a);
      }
    }
  }
  return out.sort((a, b) => b.score - a.score || a.e.order - b.e.order || a.a.order - b.a.order);
}

/** Banded Levenshtein: differences outside two edits cannot affect the classification. */
function smallEditDistance(left: string, right: string): number {
  const e = Array.from(left), a = Array.from(right);
  if (Math.min(e.length, a.length) < 4 || Math.abs(e.length - a.length) > 2) return 3;
  let prev = [3, 3, 0, 1, 2];
  let row = new Array<number>(5);
  for (let i = 1; i <= e.length; i++) {
    row.fill(3);
    for (let d = Math.max(-2, -i); d <= Math.min(2, a.length - i); d++) {
      const j = i + d, k = d + 2;
      row[k] = j === 0 ? i : Math.min((prev[k + 1] ?? 3) + 1, (row[k - 1] ?? 3) + 1, prev[k] + Number(e[i - 1] !== a[j - 1]));
    }
    if (row.every((n) => n > 2)) return 3;
    [prev, row] = [row, prev];
  }
  return prev[a.length - e.length + 2];
}

function compareComponent(e: ProbeNode, a: ProbeNode, add: Add) {
  if (e.comp?.name !== a.comp?.name) {
    add("component", "name", e.comp?.name ?? "无组件", a.comp?.name ?? "无组件");
    return;
  }
  const actual = a.comp?.variants;
  if (!e.comp?.variants || !actual) return;
  const changes = Object.entries(e.comp.variants).filter(([key, value]) => Object.hasOwn(actual, key) && actual[key] !== value);
  if (changes.length) add("component", "variant", changes.map(([k, v]) => `${k}=${v}`).join("，"), changes.map(([k]) => `${k}=${actual[k]}`).join("，"));
}

function comparePair(match: Match, layers: ReadonlySet<Layer>, tol: Tolerance, allows: Allows, paired: ReadonlyMap<Entry, Entry>, add: Add) {
  const { e, a } = match;
  const es = e.node.style, as = a.node.style;
  const text = !!e.text && !!a.text;
  const number = (layer: Layer, prop: string, css: string, from: number | undefined, to: number | undefined, tolerance: number, unit = "px") => {
    if (from === undefined) return;
    const delta = to === undefined ? undefined : Math.abs(to - from);
    if (to !== undefined && (!outside(delta!, tolerance) || allowedLength(allows, css, to, as) ||
      (prop === "radius" && allowedLength(allows, "radius", to, as)))) return;
    add(layer, prop, `${from}${unit}`, to === undefined ? ABSENT : `${to}${unit}`, delta);
  };
  const paint = (prop: "color" | "bg") => {
    const from = es[prop], to = as[prop];
    if (!from || from === to) return;
    const ec = parsePaintColor(from), ac = parsePaintColor(to);
    const delta = ec && ac ? colorDistance(ec, ac) : undefined;
    if ((delta !== undefined && !outside(delta, tol.color)) || (to && colorOverride(allows, prop, to, ac ?? undefined))) return;
    add("style", prop, from, to ?? ABSENT, delta);
  };
  if (layers.has("component")) compareComponent(e.node, a.node, add);
  if (layers.has("style")) {
    if (text) {
      number("style", "fontSize", "font-size", es.fontSize, as.fontSize, tol.fontSize);
      number("style", "fontWeight", "font-weight", es.fontWeight, as.fontWeight, 100, "");
      number("style", "lineHeight", "line-height", es.lineHeight, as.lineHeight, tol.lineHeight);
      paint("color");
      if (match.edits !== undefined) add("style", "text", e.text, a.text, match.edits, "warn");
    }
    paint("bg");
    number("style", "radius", "border-radius", es.radius, as.radius, tol.radius);
    number("style", "opacity", "opacity", es.opacity, as.opacity, 0.03, "");
    compareBorder(es.border, as.border, as, tol, allows, add);
    compareShadow(es.shadow, as.shadow, tol, allows, add);
  }
  if (layers.has("relation") && (e.children.length || a.children.length || e.node.more || a.node.more)) {
    if (es.dir && es.dir !== as.dir && !allows("dir", (v) => v === as.dir) && !allows("flex-direction", (v) => v === as.dir)) {
      add("relation", "dir", es.dir, as.dir ?? ABSENT);
    }
    if (es.gap !== undefined) number("relation", "gap", "gap", es.gap, as.gap ?? inferredGap(e, a, paired, es.gap), tol.length);
    if (es.pad && !(as.pad && allowedPadding(allows, as.pad))) {
      const changed: number[] = [];
      let delta: number | undefined;
      for (let i = 0; i < SIDE.length; i++) {
        const from = es.pad[i], to = as.pad?.[i];
        if (to === undefined) { if (from !== 0) changed.push(i); continue; }
        const diff = Math.abs(from - to);
        if (!outside(diff, tol.length) || allowedLength(allows, `padding-${SIDE[i]}`, to, as)) continue;
        changed.push(i);
        delta = Math.max(delta ?? 0, diff);
      }
      if (changed.length) {
        const label = (pad: ProbeNode["style"]["pad"]) => changed.map((i) => `${SIDE_WORD[i]}=${pad ? `${pad[i]}px` : ABSENT}`).join("，");
        add("relation", "pad", label(es.pad), label(as.pad), delta);
      }
    }
    for (const [prop, css] of [["align", "align-items"], ["justify", "justify-content"]] as const) {
      const from = alignment(es[prop]), to = alignment(as[prop]);
      const equals = (v: string | number) => typeof v === "string" && alignment(v) === to;
      if (from && to && from !== to && !allows(prop, equals) && !allows(css, equals)) add("relation", prop, es[prop]!, as[prop]!);
    }
  }
  // ProbeNode has no writing-mode; text in both captures is treated as horizontal.
  if (layers.has("size") && !e.data && !a.data) {
    if (!fillsWidth(e, tol.length) || !fillsWidth(a, tol.length)) number("size", "width", "width", e.node.box[2], a.node.box[2], tol.length);
    number("size", "height", "height", e.node.box[3], a.node.box[3], tol.length);
  }
}

function compareBorder(from: string | undefined, to: string | undefined, style: ProbeNode["style"], tol: Tolerance, allows: Allows, add: Add) {
  if (!from || from === to || (to && colorOverride(allows, "border", to))) return;
  if (!to) { add("style", "border", from, ABSENT); return; }
  const e = borderParts(from), a = borderParts(to);
  const width = e.width !== undefined && a.width !== undefined ? Math.abs(e.width - a.width) : undefined;
  const color = e.color && a.color ? colorDistance(e.color, a.color) : undefined;
  const widthDiff = (width === undefined ? e.width !== a.width : outside(width, tol.length)) &&
    !(a.width !== undefined && allowedLength(allows, "border-width", a.width, style));
  const colorDiff = (color === undefined ? !!e.color !== !!a.color : outside(color, tol.color)) &&
    !(a.color && colorOverride(allows, "border-color", rgbaText(a.color), a.color));
  if (widthDiff || colorDiff || (e.width === undefined && a.width === undefined && !e.color && !a.color)) {
    add("style", "border", from, to, largest(widthDiff ? width : undefined, colorDiff ? color : undefined));
  }
}

function rgbaText([r, g, b, a]: Rgba) { return `rgba(${r},${g},${b},${a})`; }
function largest(a: number | undefined, b: number | undefined): number | undefined {
  return a === undefined ? b : b === undefined ? a : Math.max(a, b);
}

function compareShadow(from: string | undefined, to: string | undefined, tol: Tolerance, allows: Allows, add: Add) {
  if (!from || from === to || (to && colorOverride(allows, "shadow", to))) return;
  if (!to) { add("style", "shadow", from, ABSENT); return; }
  const e = shadowParts(from), a = shadowParts(to);
  if (!e || !a || e.length !== a.length) { add("style", "shadow", from, to); return; }
  let differs = false;
  let delta: number | undefined;
  for (let i = 0; i < e.length; i++) {
    const x = e[i], y = a[i];
    const geometry = Math.max(...x.lengths.map((v, j) => Math.abs(v - y.lengths[j])));
    const color = x.color && y.color ? colorDistance(x.color, y.color) : undefined;
    if (outside(geometry, tol.length)) { differs = true; delta = largest(delta, geometry); }
    if (color !== undefined && outside(color, tol.color)) { differs = true; delta = largest(delta, color); }
    if (x.inset !== y.inset || !!x.color !== !!y.color) differs = true;
  }
  if (differs) add("style", "shadow", from, to, delta);
}

function alignment(raw?: string): string | undefined {
  switch (raw?.trim().toLowerCase()) {
    case "min": case "flex-start": case "start": return "start";
    case "max": case "flex-end": case "end": return "end";
    case "space_between": case "space-between": return "space-between";
    case "center": case "stretch": case "baseline": return raw!.trim().toLowerCase();
    default: return undefined;
  }
}

function inferredGap(e: Entry, a: Entry, paired: ReadonlyMap<Entry, Entry>, target: number): number | undefined {
  const dir = a.node.style.dir ?? e.node.style.dir;
  if (!dir || a.children.length < 2) return undefined;
  const axis = dir === "row" ? "x" : "y", size = dir === "row" ? 2 : 3;
  const children = [...a.children].sort((u, v) => u[axis] - v[axis] || u.order - v.order);
  let worst: number | undefined;
  for (let i = 1; i < children.length; i++) {
    const before = children[i - 1], after = children[i];
    // An unpaired child still occupies space; do not measure across it.
    if (paired.get(before)?.parent !== e || paired.get(after)?.parent !== e) continue;
    const gap = after[axis] - before[axis] - before.node.box[size];
    if (worst === undefined || Math.abs(gap - target) > Math.abs(worst - target)) worst = gap;
  }
  return worst;
}

function fillsWidth(entry: Entry, tolerance: number): boolean {
  const parent = entry.parent?.node;
  if (!parent) return false;
  const pad = parent.style.pad;
  const border = parent.style.border ? borderParts(parent.style.border).width ?? 0 : 0;
  const content = parent.box[2] - (pad?.[1] ?? 0) - (pad?.[3] ?? 0) - 2 * border;
  return content > 0 && !outside(Math.abs(entry.node.box[2] - content), tolerance);
}

function cap(value: number | undefined, fallback: number) {
  return value === undefined || Number.isNaN(value) ? fallback : Math.max(0, Math.floor(value));
}

function label({ node, text }: Entry): string { return node.comp?.name ?? node.name ?? (text || `<${node.tag}>`); }

export function compareProbes(expected: Probe, actual: Probe, spec: Spec, opts: CompareOptions = {}): CompareResult {
  const anchors = opts.pairs ?? [{ expected: expected.root.id, actual: actual.root.id }];
  const layers = new Set(opts.layers ?? LAYERS);
  const scoring = { lengthTolerance: spec.tolerance.length, compareTags: expected.source !== "figma" };
  const { overrides, selectors } = indexOverrides(spec.components);
  const eTree = indexTree(expected.root, new Set(anchors.map((p) => p.expected)), new Set());
  const aTree = indexTree(actual.root, new Set(anchors.map((p) => p.actual)), selectors);
  const matches: Match[] = [];
  const ea = new Map<Entry, Entry>(), ae = new Map<Entry, Entry>();
  const pair = (match: Match) => {
    matches.push(match);
    ea.set(match.e, match.a);
    ae.set(match.a, match.e);
  };
  for (const anchor of anchors) {
    const e = eTree.byId.get(anchor.expected), a = aTree.byId.get(anchor.actual);
    if (!e) throw new Error(`基准树里找不到节点 id：${anchor.expected}`);
    if (!a) throw new Error(`页面树里找不到节点 id：${anchor.actual}`);
    if (ea.get(e) === a) continue;
    if (ea.has(e) || ae.has(a)) throw new Error(`给定的对应关系不是一对一：基准 ${anchor.expected}，页面 ${anchor.actual}`);
    pair({ e, a, score: 1, given: opts.pairs !== undefined });
  }
  for (let i = 0; i < matches.length; i++) {
    const { e, a } = matches[i];
    if (!e.children.length || !a.children.length) continue;
    const freeE = () => e.children.filter((child) => !ea.has(child));
    const freeA = () => a.children.filter((child) => !ae.has(child));
    const greedilyPair = (es: Entry[], as: Entry[]) => {
      for (const candidate of candidates(es, as, scoring)) if (!ea.has(candidate.e) && !ae.has(candidate.a)) pair(candidate);
    };
    const es = freeE(), as = freeA();
    greedilyPair(es, as);
    // Reindex leftovers once so a dense bucket can recover when its first choices were taken.
    if (es.length > 200 && as.length > 200) greedilyPair(freeE(), freeA());
  }

  for (const m of matches) {
    const { e, a } = m;
    if (!e.text || !a.text || e.text === a.text) continue;
    if (e.parent && ea.get(e.parent) === a.parent && a.parent && position(e, a) <= TEXT_POSITION) {
      const edits = smallEditDistance(e.text, a.text);
      if (edits <= 2) { m.edits = edits; continue; }
    }
    // Do not infer data when a shared prefix was necessary to reach the pairing threshold.
    if (!m.given && e.parent && prefixMatches(e, a) && (!e.node.comp || e.node.comp.name !== a.node.comp?.name)) continue;
    e.data = a.data = true;
  }

  const findings: Finding[] = [], more: Record<string, number> = {};
  const unmatched: CompareResult["unmatched"] = { expected: [], actual: [] };
  const shown = new Map<string, number>(), limit = cap(opts.perRule, 50);
  const addFor = (e?: Entry, a?: Entry): Add => (layer, prop, from, to, delta, level = "error") => {
    const rule = `compare.${layer}.${prop}`;
    const count = shown.get(rule) ?? 0;
    if (count >= limit) { more[rule] = (more[rule] ?? 0) + 1; return; }
    shown.set(rule, count + 1);
    const src = a?.node.src;
    const loc = src && /^(.+):(\d+)$/.exec(src);
    findings.push({ id: `cmp:${rule}:${e?.node.id ?? ""}:${a?.node.id ?? ""}`, rule, layer, level,
      ...(a && { node: a.node.sel }), ...(loc && { file: loc[1], line: Number(loc[2]) }),
      expected: from, actual: to, ...(delta !== undefined && { delta }), status: "open" });
  };
  for (const [side, tree, paired] of [["expected", eTree, ea], ["actual", aTree, ae]] as const) {
    // Preorder marks the selected regions; reverse preorder pushes data flags up each edge once.
    for (const entry of tree.entries) {
      const hasPair = paired.has(entry);
      entry.covered = hasPair || entry.parent?.covered;
      if (!entry.covered || hasPair) continue;
      unmatched[side].push(entry.node.id);
      if (!layers.has("component")) continue;
      if (side === "expected") addFor(entry)("component", "missing", label(entry), "基准里有、页面里没找到");
      else addFor(undefined, entry)("component", "extra", "基准里没有", label(entry), undefined, "design");
    }
    for (let i = tree.entries.length - 1; i >= 0; i--) {
      const entry = tree.entries[i];
      if (entry.data && entry.parent) entry.parent.data = true;
    }
  }
  for (const m of matches) comparePair(m, layers, spec.tolerance, overrideAllows(overrides, m.a.where), ae, addFor(m.e, m.a));
  findings.sort((a, b) => SEVERITY[a.level] - SEVERITY[b.level]);
  return { findings, pairs: matches.map(({ e, a, score, given }) => ({ expected: e.node.id, actual: a.node.id, score, given })),
    unmatched, more, nodes: { expected: eTree.nodes, actual: aTree.nodes } };
}

export function compareText(result: CompareResult, opts: { perRule?: number } = {}): string {
  const limit = cap(opts.perRule, 5);
  const total = result.findings.length + Object.values(result.more).reduce((sum, n) => sum + n, 0);
  const lines = [`基准 ${result.nodes.expected} 个节点，页面 ${result.nodes.actual} 个节点，配对 ${result.pairs.length} 对；${total ? `${total} 处问题` : "没有发现问题"}。`];
  const groups = new Map<string, Finding[]>();
  for (const f of result.findings) {
    const group = groups.get(f.rule);
    if (group) group.push(f);
    else groups.set(f.rule, [f]);
  }
  for (const rule of new Set([...groups.keys(), ...Object.keys(result.more)])) {
    const group = groups.get(rule) ?? [];
    lines.push("", rule);
    for (const f of group.slice(0, limit)) {
      const loc = f.file ? `（${f.file}${f.line === undefined ? "" : `:${f.line}`}）` : "";
      lines.push(`  ${f.node ?? ""}${loc} ${LEVEL_WORD[f.level]} ${f.actual ?? ""} → ${f.fix ?? f.expected ?? ""}`.replace(/\s*[\r\n]+\s*/g, " "));
    }
    const hidden = Math.max(0, group.length - limit) + (result.more[rule] ?? 0);
    if (hidden) lines.push(`  另有 ${hidden} 处`);
  }
  return lines.join("\n");
}
