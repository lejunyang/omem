import { dbTurn } from "../../../../core/db.ts";
import { seqFlatMap, seqMap } from "../../../../core/seq.ts";
import { z } from "zod";
import { terms } from "../../../../context/search/tokenize.ts";
import { isIndex } from "../../../../context/wiki/pages/kind.ts";
import { parseCite, type Cite, type WikiCopy, type WikiPage } from "./copy.ts";

/** One thing the materials say: whether a Wiki written from them must, may or must not have it. A person confirms the first and the last. */
export const pointSchema = z.object({
  id: z.string().regex(/^p\d+$/), claim: z.string().min(1), cites: z.array(z.string()), want: z.enum(["must", "may", "no"]),
  /** Which of them belong together, as a person sees it: what the directory's grouping is held against. */
  group: z.string().regex(/^[^（）\n]+$/).optional(), confirmed: z.boolean(),
});
export type Point = z.infer<typeof pointSchema>;

// ---- The list as a person ticks it off -------------------------------------------------------------

const HEADS: Record<Point["want"], string> = { must: "必写", may: "可写", no: "不该写" };
const line = (p: Point) => `- [${p.confirmed ? "x" : " "}] \`${p.id}\` ${p.claim.replace(/\s+/g, " ").trim()}${p.group ? `（分类：${p.group}）` : ""}`;

/** `quote`: the lines a point cites, shown under it so that it can be decided without opening anything. */
export async function pointsMarkdown(points: readonly Point[], quote: (cite: Cite) => string | null | Promise<string | null>) {
  const under = (p: Point) => seqMap(p.cites, async c => {
    const at = parseCite(c), text = at && await quote(at);
    return `  - ${c}${text ? `：${text.replace(/\s+/g, " ").trim().slice(0, 300)}` : ""}`;
  });
  return [
    "# 知识点清单\n\n勾上的算确认过。分错了的，把那一行挪到对的标题下；说得不对就直接改；不要的整条删掉。只需要看“必写”和“不该写”。",
    ...await seqMap(Object.keys(HEADS) as Point["want"][], async want => [`## ${HEADS[want]}`, (await seqFlatMap(points.filter(p => p.want === want), async p => [line(p), ...await under(p)])).join("\n")].filter(Boolean).join("\n\n")),
  ].join("\n\n") + "\n";
}

/** The ticked list read back: what stands there is what counts, and a point that is not there any more is gone. */
export function readPointsMarkdown(text: string, before: readonly Point[]): Point[] {
  const out: Point[] = [];
  let want: Point["want"] | undefined;
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const head = /^##\s+(.+?)\s*$/.exec(raw)?.[1];
    if (head) { want = (Object.keys(HEADS) as Point["want"][]).find(w => HEADS[w] === head); continue; }
    if (!/^- \[/.test(raw)) continue;
    const m = /^- \[([ xX])\] `(p\d+)` (.+?)(?:（分类：([^（）]+)）)?\s*$/.exec(raw), old = before.find(p => p.id === m?.[2]);
    if (!m || !old || !want) throw new Error(`第 ${i + 1} 行读不出是哪一条：${raw.slice(0, 80)}`);
    if (out.some(p => p.id === old.id)) throw new Error(`${old.id} 写了两次（第 ${i + 1} 行）`);
    out.push({ id: old.id, claim: m[3], cites: old.cites, want, ...(m[4] && { group: m[4] }), confirmed: m[1] !== " " });
  }
  return out;
}

// ---- Which pages a point is in -----------------------------------------------------------------

/** Whether each point is written in the page; null where that could not be told. */
export type InPage = (page: WikiPage, points: Point[]) => Promise<(boolean | null)[]>;
/** `unsure`: the pages nobody could tell for. */
export type Placed = Point & { pages: string[]; unsure: string[] };

/** Pages looked at for a point besides those that cite its material, and points asked about in one go. */
const CLOSE_PAGES = 5, AT_ONCE = 20;

/**
 * The pages a point could be in: those that cite one of its materials, and the few that share most of its words. Every
 * page against every point would be thousands of questions, nearly all of them answered no.
 */
export function likelyPages(wiki: WikiCopy, points: readonly Point[]): Map<string, WikiPage[]> {
  const pages = wiki.pages.filter(p => !isIndex(p.slug, p.meta.kind)), words = new Map(pages.map(p => [p, new Set(terms(`${p.meta.title}\n${p.body}`))]));
  return new Map(points.map(point => {
    const of = [...new Set(terms(point.claim))], sources = new Set(point.cites.map(c => parseCite(c)?.source));
    const share = new Map(pages.map(p => [p, of.filter(t => words.get(p)!.has(t)).length]));
    const close = pages.filter(p => share.get(p)).sort((a, b) => share.get(b)! - share.get(a)!).slice(0, CLOSE_PAGES);
    return [point.id, pages.filter(p => close.includes(p) || p.cites.some(c => sources.has(c.source)))];
  }));
}

export async function placePoints(wiki: WikiCopy, points: readonly Point[], inPage: InPage): Promise<Placed[]> {
  const likely = likelyPages(wiki, points), placed = new Map(points.map(p => [p.id, { ...p, pages: [], unsure: [] } as Placed]));
  await Promise.all(wiki.pages.flatMap(page => {
    const mine = points.filter(p => likely.get(p.id)!.includes(page));
    return Array.from({ length: Math.ceil(mine.length / AT_ONCE) }, async (_, i) => dbTurn(async () => {
      const some = mine.slice(i * AT_ONCE, (i + 1) * AT_ONCE), told = await inPage(page, some);
      some.forEach((p, k) => { if (told[k] !== false) placed.get(p.id)![told[k] ? "pages" : "unsure"].push(page.slug); });
    }));
  }));
  return [...placed.values()].map(p => ({ ...p, pages: p.pages.sort(), unsure: p.unsure.sort() }));
}

export type PointScore = {
  /** Only what a person confirmed: how many must be written and are, and which are not. */
  must: { total: number; written: number; missing: string[] };
  no: { total: number; written: string[] };
  /** The same thing in more than one page, of all points. */
  repeated: { id: string; pages: string[] }[];
  /** Not confirmed yet, and left out of `must` and `no`. */
  unconfirmed: number;
  /** Not found in any page, with pages that could not be told: counted as not written. */
  unsure: string[];
};
export function scorePoints(points: readonly Placed[]): PointScore {
  const of = (want: Point["want"]) => points.filter(p => p.confirmed && p.want === want), ids = (some: Placed[]) => some.map(p => p.id);
  const must = of("must"), no = of("no");
  return {
    must: { total: must.length, written: must.filter(p => p.pages.length).length, missing: ids(must.filter(p => !p.pages.length)) },
    no: { total: no.length, written: ids(no.filter(p => p.pages.length)) },
    repeated: points.filter(p => p.pages.length > 1).map(({ id, pages }) => ({ id, pages })),
    unconfirmed: points.filter(p => !p.confirmed && p.want !== "may").length,
    unsure: ids(points.filter(p => !p.pages.length && p.unsure.length)),
  };
}
