import { pieces } from "../sources/chunk.ts";
import { inlinePrefix } from "../sources/links/inline.ts";
import { termCounter, terms } from "./tokenize.ts";

/** One search cuts hundreds of these for the same query. */
let last = { query: "", count: termCounter(new Set()) };
const counting = (query: string) => (last.query === query ? last : (last = { query, count: termCounter(new Set(terms(query))) })).count;

/**
 * Pick the most query-dense window of a chunk as a readable snippet. `inLines`: with long lines too. One longer than the
 * snippet is looked into, and the first line picked for its words is in it, what comes before as far as there is room.
 */
export function snippet(text: string, query: string, size = 360, keepWholeRefs = false, inLines = false): string {
  if (text.length <= size) return text.trim();
  const lines: string[] = [], starts: number[] = [];
  let at = 0;
  for (const line of text.split("\n")) {
    for (const part of inLines && line.length > size ? pieces(line, size / 4) : [line]) { lines.push(part); starts.push(at); at += part.length; }
    at++;
  }
  let from = 0;
  // Spaces between lines separate terms. Count each line once, then slide a four-line sum.
  // If the first window contains every line, no later window can beat it.
  if (inLines || lines.length > 4) {
    const counts = lines.map(counting(query));
    let best = 0, score = 0, bestScore = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      score += counts[i] - (counts[i + 4] ?? 0);
      if (score >= bestScore) { // Traversing backwards, keep the earlier window on ties.
        best = i;
        bestScore = score;
      }
    }
    from = Math.max(0, best - 1);
    if (inLines && bestScore) {
      let last = Math.min(best + 3, lines.length - 1);
      while (!counts[last]) last--;
      while (!counts[from] && starts[last] + lines[last].length - starts[from] > size) from++;
    }
  }
  const out = text.slice(starts[from]);
  return (from ? "…" : "") + inlinePrefix(out, size, keepWholeRefs).trim() + (out.length > size ? "…" : "");
}
