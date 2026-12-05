import { ref, watch, type Ref } from "vue";
import { get } from "../api";

/** Per material, how many of its citations moved, changed or are gone (`GET /api/cite-anchors/summary`, docs/v2/cite-anchors.md §5). */
export type CiteCounts = { moved: number; changed: number; gone: number };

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

/** The mark's tooltip, or null when nothing a reader should look at (only moved citations are followed silently). */
export function citeMarkTitle(c: CiteCounts | null | undefined): string | null {
  if (!c || c.changed + c.gone === 0) return null;
  const parts = [c.changed ? `${c.changed} 处原件已改` : "", c.gone ? `${c.gone} 处原件已删` : "", c.moved ? `${c.moved} 处只是挪了位置` : ""].filter(Boolean);
  return `引用的原件变了：${parts.join("，")}`;
}
