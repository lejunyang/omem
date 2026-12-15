import { reactive } from "vue";
import { get } from "../../../api";
import type { Report, Section } from "../../../../../src/loops/insights/types";

/** One section of the report as the page holds it: not asked yet, being counted, counted, or failed. */
export type Block = { status: "idle" | "loading" | "done" | "error"; section?: Section; error?: string };

/**
 * The report's sections, each fetched when it comes near the view (or is jumped to), a few at a time:
 * the sections asked for within a moment go in one request (`GET /api/insights?sections=a,b`, with the
 * page's filters and those sections' own `<section>.<key>` filters). A failed request marks only its
 * sections, each with its own retry. Answers to an older question (other filters) are dropped.
 */
export function useSectionLoader(query: () => string, own: (id: string) => Record<string, string>) {
  const blocks = reactive(new Map<string, Block>());
  const ticket = new Map<string, number>();
  let next = 0, waiting = new Set<string>(), timer: ReturnType<typeof setTimeout> | undefined;

  const block = (id: string): Block => blocks.get(id) ?? { status: "idle" };
  async function fetchNow(ids: string[]) {
    if (!ids.length) return;
    const n = ++next;
    for (const id of ids) { ticket.set(id, n); blocks.set(id, { ...block(id), status: "loading", error: undefined }); }
    const p = new URLSearchParams(query());
    p.set("sections", ids.join(","));
    for (const id of ids) for (const [k, v] of Object.entries(own(id))) p.set(`${id}.${k}`, v);
    try {
      const r = await get<Report>(`/api/insights?${p}`);
      for (const id of ids) {
        if (ticket.get(id) !== n) continue;
        const section = r.sections.find(s => s.id === id);
        blocks.set(id, section ? { status: section.error ? "error" : "done", section, error: section.error } : { status: "error", error: "没有这一块" });
      }
    } catch (e) {
      for (const id of ids) if (ticket.get(id) === n) blocks.set(id, { status: "error", error: (e as Error).message });
    }
  }
  /** Ask for these sections (those not counted or being counted), together with whatever else is asked for in the next 60 ms. */
  function want(ids: Iterable<string>) {
    for (const id of ids) if (block(id).status === "idle") waiting.add(id);
    if (!waiting.size || timer) return;
    timer = setTimeout(() => { timer = undefined; const ids = [...waiting]; waiting = new Set(); void fetchNow(ids); }, 60);
  }
  /** Count a section again now (its retry, or its own filter changed). */
  function again(id: string) { blocks.set(id, { status: "idle" }); ticket.delete(id); waiting.delete(id); void fetchNow([id]); }
  /** Forget every section (the page's filters changed); the page asks again for those in view. */
  function reset() { blocks.clear(); ticket.clear(); waiting.clear(); }
  return { blocks, block, want, again, reset };
}
