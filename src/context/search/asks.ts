import { terms } from "./tokenize.ts";
import { json } from "../../core/util.ts";

/** Retrieval questions are metadata, not page aliases or additional knowledge. */
export function cleanAsks(input: unknown, title: string, limit: number): string[] {
  if (!Array.isArray(input)) return [];
  const key = (s: string) => s.trim().replace(/^[\p{P}\s]+|[\p{P}\s]+$/gu, "").toLowerCase();
  const seen = new Set([key(title)]);
  const out: string[] = [];
  for (const value of input) {
    if (typeof value !== "string") continue;
    const ask = value.trim();
    const size = [...ask].length;
    const normalized = key(ask);
    if (size < 4 || size > 80 || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(ask);
    if (out.length === limit) break;
  }
  return out;
}

/** The best lexical question among the terms that participate in the FTS OR query. */
export function matchedAsk(asks: string | undefined, query: string): { matchedAsk?: string } {
  const wanted = new Set(terms(query));
  let best = "", score = 0;
  for (const ask of json<string[]>(asks, [])) {
    const overlap = [...new Set(terms(ask))].filter(t => wanted.has(t)).length;
    if (overlap > score) { best = ask; score = overlap; }
  }
  return best ? { matchedAsk: best } : {};
}
