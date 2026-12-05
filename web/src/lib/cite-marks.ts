import { ref, watch, type Ref } from "vue";
import { get } from "../api";
import type { CiteCounts } from "./cite-state";

export { citeMarkTitle, type CiteCounts } from "./cite-state";

const CHUNK = 300;

/**
 * The marks of a list's materials (`mem:<id>`, `design:<id>@<版本>`, `finding:<sync_key>`), read again when
 * the list changes. Materials whose citations all still hold are absent. A failure leaves no marks.
 */
export function useCiteMarks(holders: () => (string | null | undefined)[]): Ref<Record<string, CiteCounts>> {
  const marks = ref<Record<string, CiteCounts>>({});
  let seq = 0;
  watch(
    () => [...new Set(holders().filter((h): h is string => !!h))].join(","),
    async (key) => {
      const mine = ++seq;
      if (!key) return void (marks.value = {});
      const all = key.split(",");
      const parts: string[][] = [];
      for (let i = 0; i < all.length; i += CHUNK) parts.push(all.slice(i, i + CHUNK));
      try {
        const got = await Promise.all(parts.map((p) => get<{ holders: Record<string, CiteCounts> }>(`/api/cite-anchors/summary?holders=${encodeURIComponent(p.join(","))}`)));
        if (mine === seq) marks.value = Object.assign({}, ...got.map((g) => g.holders));
      } catch {
        if (mine === seq) marks.value = {};
      }
    },
    { immediate: true },
  );
  return marks;
}
