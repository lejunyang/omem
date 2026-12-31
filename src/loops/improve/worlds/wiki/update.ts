import { markdownLinks, replaceLinks } from "../../../../context/shared/addresses/markdown.ts";
import { aliasesOf } from "../../../../context/wiki/pages/storage.ts";
import type { JobOutput } from "../inside.ts";
import { bare, share } from "../mutate.ts";
import type { Measure } from "../results.ts";
import type { Claim, UpdateCase } from "./changes.ts";
import type { WikiCopy, WikiPage } from "./copy.ts";
import type { Placed, Point } from "./points.ts";

/** What became of a Wiki when some material changed (docs/v2/loops/worlds.md 第 7 节). */
type Updated = Pick<JobOutput<"wiki-update">, "before" | "wiki" | "checked" | "corrections" | "stopped" | "waits">;

const point = (id: string, claim: string, cites: string[] = []): Point => ({ id, claim, cites, want: "may", confirmed: false });
/** Citations follow their passages about: a page whose text is the same but for them was not rewritten. */
const saying = (body: string) => replaceLinks(body, markdownLinks(body), link => `[${link.label}]`).split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
/** The page as it is afterwards, wherever it was moved. */
const nowAt = ({ pages }: WikiCopy) => { const by = new Map(pages.flatMap(p => aliasesOf(p.meta).map(a => [a, p] as const))); for (const p of pages) by.set(p.slug, p); return by; };

/** Pages rewritten and written anew. */
export function touchedPages({ before, wiki }: Pick<Updated, "before" | "wiki">) {
  const now = nowAt(wiki), was = new Map(before.pages.flatMap(p => { const to = now.get(p.slug); return to ? [[to.slug, p] as const] : []; }));
  return {
    changed: wiki.pages.flatMap(page => { const old = was.get(page.slug); return old && saying(old.body).join("\n") !== saying(page.body).join("\n") ? [{ page, was: old }] : []; }),
    created: wiki.pages.filter(p => !was.has(p.slug)),
  };
}

/** What the judge is asked: where the old was said before, where the old and the new are afterwards, and in which of the pages touched a mistake somebody had pointed out is back. */
export function updateQuestions({ claims }: UpdateCase, update: Updated) {
  const { before, wiki, corrections } = update, { changed, created } = touchedPages(update), of = (which: "was" | "now") => claims.flatMap(c => c[which] ? [point(`${c.id}:${which}`, c[which], c.cites)] : []);
  const wrongs = corrections.map(c => point(`${c.id}:wrong`, c.wrong)), only = (pages: WikiPage[]) => ({ ...wiki, pages });
  return [
    { wiki: before, points: of("was") }, { wiki, points: [...of("was"), ...of("now")] },
    { wiki: { ...before, pages: changed.map(c => c.was) }, points: wrongs }, { wiki: only([...changed.map(c => c.page), ...created]), points: wrongs },
  ];
}

export type ClaimResult = Claim & {
  /** The pages that said it before; with none, there was nothing to update. */
  had: string[];
  /** Where it is still said. */
  still: string[];
  /** Where the new is: in a page that said the old (or, said for the first time, in any), only elsewhere, or nowhere. null when nothing new is said. */
  put: "place" | "elsewhere" | "nowhere" | null; at: string[];
};
export type CaseResult = {
  id: string; what: UpdateCase["what"]; claims: ClaimResult[];
  /** Rewritten though neither the old nor the new is in them. */
  aside: string[]; created: string[];
  /** Paragraphs of the pages rewritten that did not say the old, and how many of them are not there any more as they were. */
  paragraphs: { of: number; lost: number };
  /** The pages looked at because what they cite had changed, and how that ended. */
  checked: Updated["checked"];
  /** Pointed out by a person before, and back in a page that did not say it. */
  relapsed: { wrong: string; pages: string[] }[];
  /** Pages the judge could not tell for. */
  unsure: number;
  unfinished: string | null;
};

/** Works it out from the four answers to `updateQuestions`. */
export function scoreUpdate(c: UpdateCase, update: Updated, [had, after, wrongBefore, wrongAfter]: Placed[][]): CaseResult {
  const now = nowAt(update.wiki), { changed, created } = touchedPages(update), here = (slug: string) => now.get(slug)?.slug ?? slug;
  const of = (placed: Placed[], id: string) => placed.find(p => p.id === id)?.pages ?? [];
  const claims = c.claims.map((claim): ClaimResult => {
    const before = of(had, `${claim.id}:was`).map(here), still = of(after, `${claim.id}:was`), at = of(after, `${claim.id}:now`);
    return { ...claim, had: before, still, at, put: !claim.now ? null : !at.length ? "nowhere" : !claim.was || at.some(p => before.includes(p)) ? "place" : "elsewhere" };
  });
  const meant = new Set(claims.flatMap(x => [...x.had, ...x.at])), old = c.claims.flatMap(x => x.was ? [bare(x.was)] : []);
  const paragraphs = changed.flatMap(({ page, was }) => { const kept = new Set(saying(page.body)); return saying(was.body).filter(p => !old.some(o => share(o, bare(p)) >= 0.6)).map(p => kept.has(p)); });
  return {
    id: c.id, what: c.what, claims, aside: changed.map(x => x.page.slug).filter(p => !meant.has(p)), created: created.map(p => p.slug), paragraphs: { of: paragraphs.length, lost: paragraphs.filter(k => !k).length },
    checked: update.checked.map(p => ({ ...p, slug: here(p.slug) })), relapsed: update.corrections.flatMap(({ id, wrong }) => { const was = of(wrongBefore, `${id}:wrong`).map(here), pages = of(wrongAfter, `${id}:wrong`).filter(p => !was.includes(p)); return pages.length ? [{ wrong, pages }] : []; }),
    unsure: [had, after, wrongAfter].flat().reduce((n, p) => n + p.unsure.length, 0),
    unfinished: update.stopped ? `停在 ${update.stopped.step}：${update.stopped.why}` : update.waits,
  };
}

const MEASURES = {
  gone: { label: "旧说法改干净了", group: "主分", unit: "share", better: "more" },
  place: { label: "新说法写进了该在的页", group: "主分", unit: "share", better: "more" },
  relapsed: { label: "指正过的错误又写回来了", group: "不许变差的", unit: "number", better: "less" },
  aside: { label: "一次更新顺手改了几页不相干的", group: "不许变差的", unit: "number", better: "less" },
  lost: { label: "改过的页里不该动却动了的段落", group: "不许变差的", unit: "share", better: "less" },
  noticed: { label: "写着旧说法的页被找出来检查了", group: "从哪来的", unit: "share", better: "more" },
  still: { label: "一处改动之后还有几页是旧说法", group: "从哪来的", unit: "number", better: "less" },
  elsewhere: { label: "新说法只写在别的页", group: "从哪来的", unit: "share", better: "less" },
  nowhere: { label: "新说法哪里都没写", group: "从哪来的", unit: "share", better: "less" },
  quiet: { label: "只换了说法时，页面没有重写", group: "从哪来的", unit: "share", better: "more" },
  left: { label: "引用变了的页看过却没有结论", group: "从哪来的", unit: "share", better: "less" },
  created: { label: "一次更新新建了几页", group: "另外列出", unit: "number", better: "less" },
  minutes: { label: "一次更新用的分钟", group: "另外列出", unit: "number", better: "less" },
  tokens: { label: "一次更新用的 token", group: "另外列出", unit: "number", better: "less" },
} satisfies Record<string, Omit<Measure, "key">>;
export const UPDATE_MEASURES: Measure[] = Object.entries(MEASURES).map(([key, m]) => ({ key, ...m }));

/** What one round of all the questions came to. A claim no page had made is left out: there was nothing to update. */
export function updateFigures(list: readonly (CaseResult & { ms: number; tokens: number })[]): Record<keyof typeof MEASURES, number | null> {
  const ratio = (n: number, of: number) => of ? n / of : null, sum = (f: (r: (typeof list)[number]) => number) => list.reduce((n, r) => n + f(r), 0);
  const claims = list.flatMap(r => r.claims), old = claims.filter(c => c.was && c.had.length), fresh = claims.filter(c => c.now && (!c.was || c.had.length)), put = (how: ClaimResult["put"]) => ratio(fresh.filter(c => c.put === how).length, fresh.length);
  // Not found out at all, or looked at and left wrong: the two are mended in different places.
  const due = list.flatMap(r => { const seen = new Set(r.checked.map(p => p.slug)); return [...new Set(r.claims.filter(c => c.was).flatMap(c => c.had))].map(p => seen.has(p)); });
  const reworded = list.filter(r => r.what === "reworded").flatMap(r => r.checked), checked = list.flatMap(r => r.checked);
  return {
    gone: ratio(old.filter(c => !c.still.length).length, old.length), place: put("place"), elsewhere: put("elsewhere"), nowhere: put("nowhere"),
    noticed: ratio(due.filter(Boolean).length, due.length), still: ratio(old.reduce((n, c) => n + c.still.length, 0), old.length), relapsed: list.length ? sum(r => r.relapsed.length) : null, aside: ratio(sum(r => r.aside.length), list.length),
    lost: ratio(sum(r => r.paragraphs.lost), sum(r => r.paragraphs.of)), quiet: ratio(reworded.filter(p => p.how !== "changed").length, reworded.length), left: ratio(checked.filter(p => p.how === "left").length, checked.length),
    created: ratio(sum(r => r.created.length), list.length), minutes: ratio(sum(r => r.ms) / 60_000, list.length), tokens: ratio(sum(r => r.tokens), list.length) || null,
  };
}
