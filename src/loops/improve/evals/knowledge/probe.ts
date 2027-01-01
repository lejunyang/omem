import type { App } from "../../../../core/app.ts";
import { seqMap } from "../../../../core/seq.ts";
import { listSources, SOURCE_KINDS } from "../../../../context/sources/store.ts";
import { findObjects, isPage, modes } from "../../../../context/search/objects/lookup.ts";
import { contextActive } from "../../../../kernel/modules/context-state.ts";
import { askAs, spacesOf } from "../../worlds/retrieval/run.ts";
import { inspectAll, sameEvidence, stamps, type Stamp } from "./evidence.ts";
import type { Criteria, Ranked, Reason } from "./score.ts";

export const arms = ["index", "text", ...modes] as const;
export type Arm = typeof arms[number];
export type Lookup = { user: string; spaces: string[]; query: string; mode: "work" | "search"; arm: Arm };
export type Probe = {
  hits: Ranked[]; ms: number; reason?: Reason; stages?: string[];
};
export type Exercise = { lookup: Lookup; verify: { criteria: Criteria; expected: Stamp[] } };

/** Only the question, audience and requested search method go into retrieval. No access to the expected answer. */
export async function lookup(app: App, input: Lookup): Promise<Probe> {
  const start = performance.now();
  const result = (hits: Ranked[], reason?: Reason, stages?: string[]) =>
    ({ hits, ms: Math.round(performance.now() - start), reason, stages });
  try {
    const spaces = await spacesOf(app, input.user, input.spaces) ?? input.spaces;
    if (!spaces.length || !contextActive("search")) return result([], "scope");
    if (input.mode === "work") {
      const found = await listSources(app, { userId: input.user, spaceIds: spaces, kind: "work",
        q: input.query, workBody: true, limit: 50 });
      return result(found.sources.map(s => ({ kind: "source", id: s.id })));
    }
    // Never send private questions to plugin retrievers. Exclude the original answer even if it was captured as a material.
    const plain = input.arm === "text";
    const output = await askAs(app, input.user, input.query, spaces, {
      limit: 50, types: ["chunk", "symbol", "page", "memory"], sourceKinds: SOURCE_KINDS.filter(k => k !== "conversation"),
      routes: { uses: false, findings: false, plugins: false, ...(plain ? { vector: false, asks: false, symbol: false } : {}) },
      rerank: plain ? false : undefined,
    });
    if (output.late.length) return result([], output.timeouts.length ? "timeout" : "partial", output.late);
    const hits: Ranked[] = output.hits.map(h => ({
      kind: h.type === "memory" || h.type === "page" ? h.type : "source", id: h.sourceId ?? h.id,
      from: h.lineStart, to: h.lineEnd, titleOnly: h.access === "check",
    }));
    if (input.arm === "index" || input.arm === "text") return result(hits);
    const extra = await findObjects({ app, readers: [input.user], spaces }, { query: input.query, mode: input.arm });
    const entries: Ranked[] = extra.entries.map(m => ({
      kind: isPage(m) ? "page" : "source", id: m.id, from: m.from, to: m.to, route: "entry",
    }));
    const links: Ranked[] = [...extra.entries.filter(m => m.matched === "reference" && m.from), ...extra.related]
      .map(m => ({ kind: "source", id: m.id, from: m.from, to: m.to, route: "verified" }));
    return result([...entries, ...links, ...hits]);
  } catch (e) {
    return result([], (e as Error)?.name === "SearchTimeout" ? "timeout" : "error");
  }
}

/** Runs inside the read-only experiment. The key is only checked after the independent lookup. */
export async function runProbes(app: App, exercises: Exercise[]) {
  const found = await seqMap(exercises, q => lookup(app, q.lookup));
  return seqMap(exercises, async ({ lookup: request, verify }, i): Promise<Probe> => {
    const result = found[i];
    if (result.reason) return result;
    try {
      const seen = await inspectAll(app, request.user, request.spaces, verify.criteria);
      if (!sameEvidence(verify.expected, stamps(seen))) return { hits: [], ms: result.ms, reason: "revision" };
      return result;
    } catch { return { hits: [], ms: result.ms, reason: "scope" }; }
  });
}
