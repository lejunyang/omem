import { extractCites } from "../wiki/pages/storage.ts";
import { marksIn, paragraphs } from "./pages.ts";

/**
 * Of a whole page handed in by whoever wrote its covered paragraphs again, only those, put into the page as it stands.
 * Every other paragraph stays letter for letter, whatever came back for it; the one exception is the sentence right
 * beside a covered paragraph that led into it or on from it (it cites nothing of its own), which may no longer read well.
 */
export type Written = { /** Which paragraph of the page as it stood it takes the place of, from 1. */ n: number; text: string };

const LIST = /^\s*([-*+]|\d+[.)])\s/;
const level = (p: string) => /^(#{1,6})\s/.exec(p)?.[1].length ?? 0;
const blank = (p: string) => !p.trim();

function likeness(a: string, b: string): number {
  if (a === b) return 1;
  const pairs = (s: string) => { const out = new Map<string, number>(), t = s.replace(/\s+/g, ""); for (let i = 1; i < t.length; i++) out.set(t.slice(i - 1, i + 1), (out.get(t.slice(i - 1, i + 1)) ?? 0) + 1); return out; };
  const x = pairs(a), y = pairs(b), size = (m: Map<string, number>) => [...m.values()].reduce((n, v) => n + v, 0);
  let both = 0;
  for (const [k, n] of x) both += Math.min(n, y.get(k) ?? 0);
  return size(x) + size(y) ? 2 * both / (size(x) + size(y)) : 0;
}

/** Which paragraph of `now` each standing one is, in order; those too different to be any are left out. */
function align(was: string[], now: string[]): Map<number, number> {
  const best = Array.from({ length: was.length + 1 }, () => new Float64Array(now.length + 1));
  const like = was.map((a) => now.map((b) => { const l = likeness(a, b); return l >= 0.5 ? l : 0; }));
  for (let i = was.length - 1; i >= 0; i--) for (let j = now.length - 1; j >= 0; j--)
    best[i][j] = Math.max(best[i + 1][j], best[i][j + 1], like[i][j] ? like[i][j] + best[i + 1][j + 1] : 0);
  const out = new Map<number, number>();
  for (let i = 0, j = 0; i < was.length && j < now.length;) {
    if (like[i][j] && best[i][j] === like[i][j] + best[i + 1][j + 1]) out.set(i++, j++);
    else if (best[i][j] === best[i + 1][j]) i++;
    else j++;
  }
  return out;
}

/** The sentences of a paragraph, each with the citations after it. */
const sentences = (p: string) => p.match(/[^。！？!?]+[。！？!?]*(?:\s*\[[^\]]*\]\([^)]*\))*|[。！？!?]+/g) ?? [p];
const cites = (s: string) => extractCites(s).length > 0 || /\bmem:/.test(s);

/** What came back for a paragraph beside a covered one, when only the sentence next to that one differs; else the paragraph as it was. */
function joining(was: string, now: string | undefined, side: "before" | "after"): string {
  if (LIST.test(was) || level(was) || now === was) return was;
  const all = sentences(was), next = side === "after" ? all[0] : all.at(-1)!;
  if (cites(next)) return was;
  const rest = side === "after" ? was.slice(next.length) : was.slice(0, was.length - next.length);
  if (now === undefined) return blank(rest) ? "" : was;
  return !rest || (side === "after" ? now.endsWith(rest) : now.startsWith(rest)) ? now : was;
}

export function splice(was: string, now: string, marks: ReadonlySet<string>): { body: string; written: Written[] } {
  const page = paragraphs(was), open = page.map((p) => marksIn(p).some((m) => marks.has(m.mark)));
  const standing = page.flatMap((p, i) => (blank(p) || open[i] ? [] : [i])), came = paragraphs(now).filter((p) => !blank(p));
  const at = new Map([...align(standing.map((i) => page[i]), came)].map(([i, j]) => [standing[i], j]));
  const used = new Set(at.values());
  /** Where what came back for the nearest standing paragraph before or after is. */
  const placed = (i: number, step: 1 | -1) => { for (let k = i + step; k >= 0 && k < page.length; k += step) if (at.has(k)) return at.get(k)!; return step === 1 ? came.length : -1; };
  const next = (i: number) => { for (let k = i + 1; k < page.length; k++) if (!blank(page[k])) return k; return -1; };
  const before = (i: number) => { for (let k = i - 1; k >= 0; k--) if (!blank(page[k])) return k; return -1; };

  const nth = (i: number) => page.slice(0, i + 1).filter((p) => !blank(p)).length;

  // What came back between the standing paragraphs around some covered in a row: an entry of a list goes where one was.
  const instead = new Map<number, string[]>();
  for (let i = 0; i < page.length; i++) if (open[i] && !(before(i) >= 0 && open[before(i)])) {
    const row = [i];
    for (let k = next(i); k >= 0 && open[k]; k = next(k)) row.push(k);
    let to = 0;
    for (let j = placed(i, -1) + 1; j < placed(row.at(-1)!, 1); j++) if (!used.has(j)) {
      const like = row.findIndex((k, x) => x >= to && LIST.test(page[k]) === LIST.test(came[j]));
      if (like >= 0) to = like;
      instead.set(row[to], [...instead.get(row[to]) ?? [], came[j]]);
    }
  }

  const out: { text: string; /** Written for this paragraph; none: as it was. */ n?: number; /** A heading over a covered paragraph: it goes with a section left empty. */ over?: boolean }[] = [];
  page.forEach((p, i) => {
    if (blank(p)) { out.push({ text: p }); return; }
    if (!open[i]) {
      let text = p;
      const [a, b] = [before(i), next(i)];
      if (a >= 0 && open[a]) text = joining(text, at.has(i) ? came[at.get(i)!] : undefined, "after");
      if (text === p && b >= 0 && open[b]) text = joining(p, at.has(i) ? came[at.get(i)!] : undefined, "before");
      if (text) out.push({ text, ...(text !== p ? { n: nth(i) } : {}), over: level(p) > 1 && b >= 0 && open[b] });
      return;
    }
    for (const c of instead.get(i) ?? []) out.push({ text: c, n: nth(i) });
  });
  const full = out.filter((p, i) => {
    if (!p.over) return true;
    const under = out.slice(i + 1).find((q) => !blank(q.text));
    return !!under && (!level(under.text) || level(under.text) > level(p.text));
  });
  // One blank line is enough where a paragraph went, and there is one around what was written, but between entries of a list.
  const kept = full.filter((p, i) => !(blank(p.text) && (i === 0 || blank(full[i - 1].text))))
    .flatMap((p, i, all) => { const q = all[i - 1]; return q && !blank(q.text) && !blank(p.text) && (p.n || q.n) && !(LIST.test(p.text) && LIST.test(q.text)) ? [{ text: "" }, p] : [p]; });
  return { body: kept.map((p) => p.text).join("\n"), written: kept.flatMap((p) => (p.n ? [{ n: p.n, text: p.text }] : [])) };
}
