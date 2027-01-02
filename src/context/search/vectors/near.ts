import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import type { ClassRule } from "../../../kernel/modules/context-classes.ts";
import { askVectorMatches } from "../asks/ask-vectors.ts";
import { type PageSection, pageVectorMatches } from "./page-vectors.ts";

/**
 * Pages and memories nearest a question, as one ranking: each by the best of its questions and its own
 * text, a page's in stretches (page-vectors.ts). `via` says which of them found it.
 */
export type Near = { type: "page" | "memory"; id: string; score: number; via: "问法语义" | "页面语义" | "记忆语义"; matchedAsk?: string; section?: PageSection };
export type NearOptions = {
  /** The question's vector, made only when there is something to compare it with. */
  vector: () => Promise<Float32Array | null>;
  types: ReadonlySet<string>; spaces?: readonly string[]; limit: number; includeHistory?: boolean;
  /** Pages of a closed subclass are not scored (search/context-off.ts). */
  closed: readonly ClassRule[];
};

export async function nearOwners(app: App, o: NearOptions): Promise<Near[]> {
  const pages = o.types.has("page"), types = ["page", "memory"].filter((t) => o.types.has(t));
  const asked = types.length > 0 && !!await one(app.db, "select 1 from ask_vectors indexed by ask_vectors_embedded where embedding is not null limit 1");
  const noted = o.types.has("memory") && !!await one(app.db, "select 1 from memories where embedding is not null limit 1");
  const written = pages && !!await one(app.db, "select 1 from page_vectors limit 1");
  const q = asked || noted || written ? await o.vector() : null;
  if (!q) return [];
  const opts = { spaces: o.spaces, limit: o.limit, ...(o.closed.length ? { excludePageClasses: o.closed } : {}) };
  const [asks, bodies] = await Promise.all([
    asked || noted ? askVectorMatches(app, q, { ...opts, types, memoryText: noted, includeHistory: o.includeHistory }).catch(() => []) : [],
    written ? pageVectorMatches(app, q, opts).catch(() => []) : [],
  ]);
  const best = new Map<string, Near>(asks.map((h) => [`${h.type}:${h.id}`, { ...h, via: h.matchedAsk === undefined ? "记忆语义" as const : "问法语义" as const }]));
  for (const h of bodies) {
    const had = best.get(`page:${h.id}`);
    // The nearest stretch is worth showing whichever of the two found the page.
    if (had && had.score >= h.score) had.section = h.section;
    else best.set(`page:${h.id}`, { type: "page", ...h, via: "页面语义" });
  }
  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, o.limit);
}
