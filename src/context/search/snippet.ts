import { inlinePrefix } from "../sources/links/inline.ts";
import { terms } from "./tokenize.ts";

/** Pick the most query-dense window of a chunk as a readable snippet. */
export function snippet(text: string, query: string, size = 360, keepWholeRefs = false): string {
  if (text.length <= size) return text.trim();
  const lines = text.split("\n");
  let best = 0;
  // Spaces between lines separate terms. Count each line once, then slide a four-line sum.
  // If the first window contains every line, no later window can beat it.
  if (lines.length > 4) {
    const qs = new Set(terms(query));
    const counts = lines.map((line) => terms(line).filter((t) => qs.has(t)).length);
    let score = 0, bestScore = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      score += counts[i] - (counts[i + 4] ?? 0);
      if (score >= bestScore) { // Traversing backwards, keep the earlier window on ties.
        best = i;
        bestScore = score;
      }
    }
  }
  const out = best > 1 ? lines.slice(best - 1).join("\n") : text;
  return (best > 1 ? "…" : "") + inlinePrefix(out, size, keepWholeRefs).trim() + (out.length > size ? "…" : "");
}
