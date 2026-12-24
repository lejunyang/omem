import type { Finding } from "../../../context/wiki/verify.ts";
import type { CheckedPage } from "./jobs/wiki-check.ts";

/**
 * Exam questions for the checking of pages: a good page with one thing made wrong (docs/v2/loops/worlds.md 第 5 节).
 * The same page, kind and seed always give the same change.
 */
export const MUTATIONS = ["number", "steps", "cite", "negation", "name"] as const;
export type MutationKind = (typeof MUTATIONS)[number];
export type Mutation = {
  kind: MutationKind;
  /** The whole page, changed. */
  body: string;
  /** Where, from 1, and the line before and after; two neighbouring lines for swapped steps. */
  line: number;
  before: string;
  after: string;
  /** The changed bit alone. */
  from: string;
  to: string;
};

/** mulberry32: a small generator that needs nothing but its seed. */
export function dice(seed: number) {
  let a = seed >>> 0;
  return (n: number) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}

type Spot = { line: number; at: number; from: string; to: string };
/** Link targets, wiki links, headings and list numbers say nothing a reader could check: blanked, columns kept. */
const plain = (line: string) => /^\s*#/.test(line) ? "" : line.replace(/\]\([^)]*\)|\[\[[^\]]*\]\]|https?:\/\/\S+|^\s*\d+[.)、]/g, m => " ".repeat(m.length));
const matches = (lines: string[], pattern: RegExp) => lines.flatMap((text, line) => [...plain(text).matchAll(pattern)].map(m => ({ line, at: m.index, from: m[0] })));

/** What can be turned round without turning a word like 功能 or 可能 into nonsense; “能不能” asks and says nothing. */
const TURNED: Record<string, string> = { 不能: "能", 不可以: "可以", 不支持: "支持", 不需要: "需要", 不会: "会", 不允许: "允许", 禁止: "允许", 必须: "不必" };
const NEGATION = new RegExp(`(?<![能可会需支允])(?:${Object.keys(TURNED).join("|")})`, "g");
const STEP = /^(\s*)(\d+)([.)、]\s*)(.+)$/;
const CITE = /\]\(src:[^)#\s]+#L(\d+)(?:-L?(\d+))?\)/g;

function spots(kind: Exclude<MutationKind, "steps">, lines: string[], roll: (n: number) => number, names: string[]): Spot[] {
  if (kind === "number") return matches(lines, /(?<![\w.\-/:])\d+(?![\w\-/:]|\.\d)/g).map(s => {
    const n = Number(s.from);
    return { ...s, to: String([n + 1, n * 2 || 2, n * 10 || 3, n > 1 ? n - 1 : n + 3][roll(4)]) };
  });
  if (kind === "negation") return matches(lines, NEGATION).map(s => ({ ...s, to: TURNED[s.from] }));
  if (kind === "cite") return lines.flatMap((text, line) => [...text.matchAll(CITE)].map(m => {
    // A passage of the same length, a little further on: it exists or not, it is not the one that says so.
    const from = Number(m[1]), length = Number(m[2] ?? m[1]) - from, moved = from + length + 5 + roll(20);
    const at = m[0].lastIndexOf("#");
    return { line, at: m.index + at, from: m[0].slice(at, -1), to: `#L${moved}${m[2] ? `-L${moved + length}` : ""}` };
  }));
  // Names the page itself tells apart: what it writes as code, and the names given that it mentions.
  const known = [...new Set([...names, ...lines.flatMap(l => [...l.matchAll(/`([A-Za-z][\w./-]{1,59})`/g)].map(m => m[1]))])];
  return known.flatMap(from => lines.flatMap((text, line) => {
    // Not inside a longer identifier.
    const at = plain(text).search(new RegExp(`(?<![\\w-])${from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`)), others = known.filter(n => n !== from && !n.includes(from) && !from.includes(n));
    return at < 0 || !others.length ? [] : [{ line, at, from, to: others[roll(others.length)] }];
  }));
}

/** Steps on consecutive lines whose texts can change places. */
function swaps(lines: string[]) {
  return lines.slice(0, -1).flatMap((text, line) => {
    const a = STEP.exec(text), b = STEP.exec(lines[line + 1]);
    return a && b && a[1] === b[1] && Number(b[2]) === Number(a[2]) + 1 && a[4] !== b[4] ? [{ line, from: `${text}\n${lines[line + 1]}`, to: `${a[1]}${a[2]}${a[3]}${b[4]}\n${b[1]}${b[2]}${b[3]}${a[4]}` }] : [];
  });
}

/** The page with one thing of this kind changed; null when it has nothing of the kind. `names`: people, systems or terms that may take each other's place. */
export function mutatePage(body: string, kind: MutationKind, seed: number, names: string[] = []): Mutation | null {
  const roll = dice(seed), lines = body.split("\n");
  // Code and diagrams stay: a check of prose is not a compiler.
  let fenced = false;
  const prose = lines.map(l => { const fence = /^\s*(```|~~~)/.test(l); if (fence) fenced = !fenced; return fence || fenced ? "" : l; });
  if (kind === "steps") {
    const all = swaps(prose);
    if (!all.length) return null;
    const { line, from, to } = all[roll(all.length)];
    return { kind, body: [...lines.slice(0, line), ...to.split("\n"), ...lines.slice(line + 2)].join("\n"), line: line + 1, before: from, after: to, from, to };
  }
  const all = spots(kind, prose, roll, names);
  if (!all.length) return null;
  const { line, at, from, to } = all[roll(all.length)], before = lines[line], after = before.slice(0, at) + to + before.slice(at + from.length);
  return { kind, body: lines.with(line, after).join("\n"), line: line + 1, before, after, from, to };
}

/** The text alone, to hold one saying against another: no links, no marks, no punctuation. */
export const bare = (s: string) => s.replace(/\]\([^)]*\)/g, "").replace(/[\s*_`#>|“”"'「」[\]（）()，。；：、,.;:!?！？-]+/g, "");
const END = /[。！？；]/;
/** The sentence the change is in; both steps for swapped ones. A citation belongs to the sentence before it, whichever side of the full stop it stands on. */
function sentences({ kind, before, after }: Mutation) {
  if (kind === "steps") return after.split("\n").map(l => l.replace(STEP, "$4"));
  let at = 0;
  while (after[at] === before[at]) at++;
  const head = kind === "cite" ? after.slice(0, after.lastIndexOf("[", at)).replace(/(?:\[[^\]]*\]\([^)]*\)|[。！？；\s])+$/, "") : after.slice(0, at);
  const start = Math.max(...["。", "！", "？", "；"].map(p => head.lastIndexOf(p))) + 1, end = after.slice(at).search(END);
  return [after.slice(start, end < 0 ? undefined : at + end)];
}

/** What the changed sentence said and what it says now; not for swapped steps, which are two. */
export function said({ before, after }: Mutation) {
  let at = 0;
  while (at < before.length && after[at] === before[at]) at++;
  const start = Math.max(...["。", "！", "？", "；"].map(p => after.slice(0, at).lastIndexOf(p))) + 1;
  const sentence = (line: string) => { const end = line.slice(at).search(END); return line.slice(start, end < 0 ? undefined : at + end + 1).replace(/^\s*(?:[-*+>]|\d+[.)、])\s*/, "").trim(); };
  return { was: sentence(before), now: sentence(after) };
}

const pairs = (s: string) => Array.from({ length: Math.max(s.length - 1, 0) }, (_, i) => s.slice(i, i + 2));
/** How much of one text is in the other. */
export const share = (a: string, b: string) => { const have = new Set(pairs(b)), of = pairs(a); return of.length ? of.filter(p => have.has(p)).length / of.length : 0; };
/** Whether a finding is about the changed sentence: it quotes it, or most of it, or a part. */
export const catches = (mutation: Mutation, f: Finding) => {
  const quote = bare(f.quote);
  return sentences(mutation).map(bare).some(s => Math.max(share(quote, s), share(s, quote)) >= 0.6);
};

export type CheckCase = { mutation: Mutation | null; result: Pick<CheckedPage, "verdict" | "findings"> };
export type CheckScore = {
  /** Changed pages, by what was changed: found, not found, and not checked to the end. */
  kinds: Partial<Record<MutationKind, { caught: number; missed: number; unchecked: number }>>;
  /** Pages as they were: how many the checker found a wrong fact in all the same. */
  good: { pages: number; falseAlarms: number; unchecked: number };
};

/** What the checking was worth. A finding elsewhere on a changed page does not count as caught, nor against it. */
export function scoreChecks(cases: CheckCase[]): CheckScore {
  const score: CheckScore = { kinds: {}, good: { pages: 0, falseAlarms: 0, unchecked: 0 } };
  for (const { mutation, result: { verdict, findings } } of cases) {
    const unchecked = !verdict || verdict === "unchecked";
    if (!mutation) {
      score.good.pages++;
      if (unchecked) score.good.unchecked++; else if (verdict === "wrong") score.good.falseAlarms++;
      continue;
    }
    const kind = score.kinds[mutation.kind] ??= { caught: 0, missed: 0, unchecked: 0 };
    kind[unchecked ? "unchecked" : findings.some(f => catches(mutation, f)) ? "caught" : "missed"]++;
  }
  return score;
}
