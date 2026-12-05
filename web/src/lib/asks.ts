import { get, patch, put, type Memory } from "../api";

/**
 * 问法 on a Wiki page or a memory (docs/v2/asks.md): the ways someone would ask what it answers. The
 * server keeps 4–80 characters each, drops repeats and one equal to the title, and keeps at most 8 on a
 * page and 5 on a memory; the editor checks the same here so nothing is dropped without a word.
 */
export const ASK_LIMIT = { page: 8, memory: 5 } as const;
export type AskTarget = { kind: "page"; space: string; slug: string } | { kind: "memory"; id: string };

const key = (s: string) => s.trim().replace(/^[\p{P}\s]+|[\p{P}\s]+$/gu, "").toLowerCase();

/** What is wrong with the list as typed, one line per problem; empty when it saves as it is. */
export function askProblems(asks: string[], title: string, limit: number): string[] {
  const out: string[] = [];
  const seen = new Set([key(title)]);
  asks.forEach((raw, i) => {
    const a = raw.trim();
    const n = [...a].length;
    if (!a) return;
    if (n < 4) out.push(`第 ${i + 1} 条太短：至少 4 个字`);
    else if (n > 80) out.push(`第 ${i + 1} 条太长：最多 80 个字（现在 ${n} 个）`);
    else if (key(a) === key(title)) out.push(`第 ${i + 1} 条和标题一样，用不着再写`);
    else if (seen.has(key(a))) out.push(`第 ${i + 1} 条和前面的重复了`);
    seen.add(key(a));
  });
  if (asks.filter((a) => a.trim()).length > limit) out.push(`最多 ${limit} 条`);
  return out;
}

/** The target named by a search-log ref (`page:<space>/<slug>`, `mem:<id>`); other refs have no 问法. */
export function askTargetOf(ref: string): AskTarget | null {
  if (ref.startsWith("mem:")) return { kind: "memory", id: ref.slice(4) };
  if (!ref.startsWith("page:")) return null;
  const rest = ref.slice(5);
  const cut = rest.indexOf("/");
  return cut > 0 ? { kind: "page", space: rest.slice(0, cut), slug: rest.slice(cut + 1) } : null;
}

const pagePath = (t: { space: string; slug: string }) => `/api/wiki/${encodeURIComponent(t.space)}/page/${t.slug.split("/").map(encodeURIComponent).join("/")}`;
type PageData = { meta: { title: string; summary?: string; kind?: string; asks?: string[] }; body: string };
export type Loaded = { title: string; asks: string[]; limit: number; save: (asks: string[]) => Promise<string[]> };

/**
 * Reads a page or a memory and returns how to save its 问法. A page is saved through the page's own PUT
 * with its title, summary, kind and body as they are and `replaceAsks`; a memory through PATCH with
 * only `asks`.
 */
export async function loadAsks(t: AskTarget): Promise<Loaded> {
  if (t.kind === "memory") {
    const { memory } = await get<{ memory: Memory }>(`/api/memories/${encodeURIComponent(t.id)}`);
    return { title: memory.subject || memory.content.slice(0, 60), asks: memory.asks ?? [], limit: ASK_LIMIT.memory, save: async (asks) => (await saveMemoryAsks(memory.id, asks)).asks ?? asks };
  }
  const page = await get<PageData>(pagePath(t));
  return { title: page.meta.title, asks: page.meta.asks ?? [], limit: ASK_LIMIT.page, save: (asks) => savePageAsks(t, page, asks) };
}

export async function savePageAsks(t: { space: string; slug: string }, page: PageData, asks: string[]): Promise<string[]> {
  const saved = await put<{ meta?: { asks?: string[] } }>(pagePath(t), { title: page.meta.title, summary: page.meta.summary, kind: page.meta.kind, body: page.body, asks, replaceAsks: true });
  return saved?.meta?.asks ?? asks;
}
export const saveMemoryAsks = (id: string, asks: string[]) => patch<Memory>(`/api/memories/${encodeURIComponent(id)}`, { asks });
