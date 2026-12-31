import { seqMap, seqSome } from "../../../core/seq.ts";
import { relative, sep } from "node:path";
import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { personalSpaceId } from "../../../core/users.ts";
import { addressOf } from "../../shared/addresses/address.ts";
import { extractCites, pageFile, parsePage, resolveSourceRef } from "../../wiki/pages/storage.ts";
import { repeats } from "../evidence.ts";
import { marksIn, paragraphs, split } from "../pages.ts";
import { bare, Passages } from "../passages.ts";
import { refsOf } from "../rewrite.ts";
import { detailOf, itemsOf, printsOf, type Row } from "../rows.ts";
import { readHistory, readObjects, versionsOf, type History } from "./log.ts";

/**
 * What the library's Git history still has of what was deleted on purpose and wiped, and how each commit reads without
 * it. Two ways to tell: every version of a page a deletion went over, up to the commit in which it was covered or taken
 * away; and, in any other file, the same words, by the deletion's fingerprint and by what that commit took out of the
 * page, or a paragraph that cites what was deleted. Only people's own spaces are cleaned. What a team's space has, and a
 * file that still says it today, stays and is listed. Reads only.
 */
type Page = { path: string; spaceId: string; /** Taken away whole, not covered in part. */ only: boolean; hiddenAt: number; /** Its versions up to here are not given out (wiki/pages/storage.ts). */ until: number };
export type Deletion = {
  id: string; userId: string; erasedAt: string;
  /** Where words of it can be: the person's own space, and those its materials and pages were in. The same words in someone else's space came to them by their own copy. */
  spaces: Set<string>;
  /** The materials; lines for one taken in part. */ targets: Map<string, [number, number][] | null>; pages: Page[]; prints: Passages;
};
/** One file with some of a deletion in its versions. `introduced`: the commits that wrote them. */
export type Found = { deletion: string; path: string; spaceId: string; versions: number; commits: number; introduced: string[] };
/** `team`: a team's history is its members' too. `now`: the file says it today, so its history gives away nothing more. */
export type Left = { deletion: string; path: string; spaceId: string; why: "team" | "now" };
export type Plan = {
  history: History; deletions: Deletion[]; found: Found[]; left: Left[];
  /** By commit, in the order of `history.commits`: the files it goes on without, and its message where that changes. */
  drop: Map<number, Set<string>>; messages: Map<number, Buffer>;
  /** What a commit already became on another device. */
  known: Map<string, string>;
  /** The commits that get another name: those with something of it, and everything after them. */
  touched: Set<number>;
  /** Deletions with something in those commits of another device. */
  elsewhere: Set<string>;
};

/** The clock of the device that hid a page may run behind the one that asked for it. */
const SKEW = 10 * 60_000;
/** A generated file that large is no writing. */
const MAX_FILE = 8 * 2 ** 20;

const pathOf = (app: App, id: string) => { const { spaceId, slug } = split(id); return relative(app.libraryDir, pageFile(app, spaceId, slug)).split(sep).join("/"); };
export const pageName = (path: string) => path.replace(/^([^/]+)\/wiki\/(.+)\.md$/, "$1/$2");
const spaceOf = (path: string) => path.slice(0, Math.max(0, path.indexOf("/")));

export async function wipedDeletions(app: App): Promise<Deletion[]> {
  return seqMap(await all<Row>(app.db, "select * from erasures where status = 'erased' order by erased_at, id"), async (e) => {
    const items = await itemsOf(app, e.id), targets: Deletion["targets"] = new Map();
    for (const i of items) if (i.kind === "source" && i.class === "target") {
      targets.set(i.ref, detailOf(i).lines ?? null);
      for (const a of await all<{ alias_id: string }>(app.db, "select alias_id from source_aliases where source_id = ?", i.ref)) targets.set(a.alias_id, null);
    }
    const pages = items.filter((i) => i.kind === "page" && !["left", "restored"].includes(i.state))
      .map((i) => ({ path: pathOf(app, i.ref), spaceId: i.space_id!, only: i.class === "only", hiddenAt: Date.parse(e.hidden_at), until: Date.parse(i.updated_at) }));
    const spaces = new Set([personalSpaceId(e.user_id), ...items.flatMap((i) => (i.space_id && (i.kind === "page" || i.kind === "source" && i.class === "target") ? [i.space_id] : []))]);
    return { id: e.id, userId: e.user_id, erasedAt: e.erased_at!, spaces, targets, pages, prints: (await printsOf(app, e.id)).all };
  });
}

/** What a page says besides its text: what is searched and shown of it. */
const parts = (raw: string) => { const { meta, body } = parsePage(raw); return [meta.title, meta.summary ?? "", ...(meta.asks ?? []), ...paragraphs(body)].map(String).filter((p) => p.trim()); };

type Covered = { /** The commits that covered it or took it away: more than one when something came back in between. */ by: boolean[]; /** Whether a commit has the page as it was left by the last of them. */ past: boolean[] };
/** Where in the history a deletion went over a page; null when it was never there. */
function covered(h: History, page: Page, deletion: string, versions: (string | null)[], texts: Map<string, string>): Covered | null {
  const parents = h.commits.map((c) => c.parents.map((p) => h.at.get(p)!)), counted = new Map<string, number>();
  const marks = (v: string | null) => { if (v === null) return 0; if (!counted.has(v)) counted.set(v, marksIn(texts.get(v)!).filter((m) => m.erasure === deletion).length); return counted.get(v)!; };
  let by = h.commits.map((c, i) => (page.only
    ? versions[i] === null && c.at >= page.hiddenAt - SKEW && c.at <= page.until + SKEW && parents[i].some((p) => versions[p] !== null)
    : marks(versions[i]) > Math.max(0, ...parents[i].map((p) => marks(versions[p])))));
  if (!by.some(Boolean)) {
    // Nothing in it says so: by the time its versions are given out from (a second more, which is as exact as Git is).
    let last = -1;
    h.commits.forEach((c, i) => { if (c.changes.has(page.path) && c.at <= page.until + 1000 && (last < 0 || c.at >= h.commits[last].at)) last = i; });
    if (last < 0) return null;
    by = by.map((_, i) => i === last);
  }
  const after: boolean[] = [], before = by.map(() => false);
  by.forEach((b, i) => after.push(b || parents[i].some((p) => after[p])));
  for (let i = by.length - 1; i >= 0; i--) if (by[i] || before[i]) for (const p of parents[i]) before[p] = true;
  return { by, past: after.map((a, i) => a && !before[i]) };
}

/** What the commits that covered a page took out of it. */
function takenOut(h: History, versions: (string | null)[], { by, past }: Covered, texts: Map<string, string>): string[] {
  const out: string[] = [];
  h.commits.forEach((c, i) => {
    if (!by[i] && !past[i]) return;
    const after = versions[i] === null ? "" : bare(texts.get(versions[i]!)!);
    for (const p of c.parents.map((x) => h.at.get(x)!)) if (!past[p] && versions[p] !== null) out.push(...parts(texts.get(versions[p]!)!).filter((t) => !after.includes(bare(t))));
  });
  return out;
}

const overlaps = (lines: [number, number][] | null, from: number | null, to: number | null) => !lines || from === null || lines.some(([a, b]) => a <= (to ?? from) && b >= from);
/** Whether a text, in a file no deletion went over, says something that was deleted and that nothing it cites says. */
async function says(app: App, d: Deletion, spaceId: string, raw: string, cited: ReturnType<typeof extractCites>, known: boolean): Promise<boolean> {
  if (cited.some((c) => d.targets.has(c.ref) && overlaps(d.targets.get(c.ref)!, c.lineStart, c.lineEnd))) return true;
  return known && d.prints.find(raw, false).length > 0 && await seqSome(parts(raw), async (p) =>
    d.prints.find(p, false).length > 0 && await repeats(app, d.prints, spaceId, p, refsOf(p)));
}

/** `known`: what another device made of commits both have (others.ts). `prints`: found out before, on the history as it was (anew.ts). */
export async function findErased(app: App, dir: string, opts: { known?: Map<string, string>; prints?: Map<string, Passages> } = {}): Promise<Plan> {
  const h = await readHistory(dir), deletions = await wipedDeletions(app), tip = h.at.get(h.head)!;
  const personal = new Set((await all<{ id: string }>(app.db, "select id from spaces where kind = 'personal'")).map((s) => s.id));
  const texts = new Map<string, string>(), blobs = (paths: Iterable<string>) => { const on = new Set(paths), out = new Set<string>(); for (const c of h.commits) for (const [p, b] of c.changes) if (b && on.has(p)) out.add(b); return [...out]; };
  await readObjects(dir, blobs(deletions.flatMap((d) => d.pages.map((p) => p.path))), (id, _, body) => texts.set(id, body.toString("utf8")));

  const plan: Plan = { history: h, deletions, found: [], left: [], drop: new Map(), messages: new Map(), known: opts.known ?? new Map(), touched: new Set(), elsewhere: new Set() };
  const rows = new Map<string, { d: Deletion; path: string; versions: (string | null)[]; at: Set<number> }>();
  /** Everything one deletion has in one file. */
  const take = (d: Deletion, path: string, versions: (string | null)[], hit: (i: number) => boolean) => {
    const at = h.commits.flatMap((_, i) => (versions[i] !== null && hit(i) ? [i] : [])), spaceId = spaceOf(path);
    if (!at.length) return;
    const why = !personal.has(spaceId) ? "team" as const : versions[tip] !== null && hit(tip) ? "now" as const : null;
    if (why) { if (!plan.left.some((l) => l.deletion === d.id && l.path === path)) plan.left.push({ deletion: d.id, path, spaceId, why }); return; }
    const key = `${d.id}\n${path}`, row = rows.get(key) ?? rows.set(key, { d, path, versions, at: new Set() }).get(key)!;
    for (const i of at) { row.at.add(i); (plan.drop.get(i) ?? plan.drop.set(i, new Set()).get(i)!).add(path); }
  };

  for (const d of deletions) {
    const words: string[] = [];
    for (const page of d.pages) {
      const versions = versionsOf(h, page.path), went = covered(h, page, d.id, versions, texts);
      if (!went) continue;
      words.push(...takenOut(h, versions, went, texts));
      const old = new Set(versions.filter((v, i) => v !== null && !went.past[i]));
      take(d, page.path, versions, (i) => old.has(versions[i]));
    }
    d.prints = opts.prints?.get(d.id) ?? Passages.join([d.prints, Passages.of(words)]);
  }
  texts.clear();

  // The same words anywhere else in the spaces: a page's former path, a copy a merge put aside, a page that cited it once.
  const spaces = new Set(deletions.flatMap((d) => [...d.spaces])), any = Passages.join(deletions.map((d) => d.prints)), where = new Map<string, Set<string>>(), hits = new Map<string, Map<Deletion, Set<string>>>();
  for (const c of h.commits) for (const [p, b] of c.changes) if (b && spaces.has(spaceOf(p))) (where.get(b) ?? where.set(b, new Set()).get(b)!).add(p);
  // 历史版本没有 page_cites。同一绝对地址跨版本只查一次，按落盘时绑定的原件比对。
  const originals = new Map<string, string | null>();
  if (deletions.length) await readObjects(dir, [...where.keys()], async (id, type, body) => {
    if (type !== "blob" || body.length > MAX_FILE || body.includes(0)) return;
    const raw = body.toString("utf8"), known = !any.empty && any.find(raw, false).length > 0;
    const cited = raw.includes("src:") || raw.includes("omem:") ? extractCites(raw) : [];
    if (!cited.length && !known) return;
    for (const c of cited) if (c.ref.startsWith("omem:")) {
      const address = addressOf(c.ref);
      if (!address) continue;
      if (!originals.has(c.ref)) originals.set(c.ref, (await resolveSourceRef(app, address.space, c.ref))?.id ?? null);
      c.ref = originals.get(c.ref) ?? c.ref;
    }
    for (const d of deletions) for (const p of where.get(id)!) if (d.spaces.has(spaceOf(p)) && await says(app, d, spaceOf(p), raw, cited, known)) {
      const of = hits.get(p) ?? hits.set(p, new Map()).get(p)!;
      (of.get(d) ?? of.set(d, new Set()).get(d)!).add(id);
    }
  });
  for (const [path, of] of hits) { const versions = versionsOf(h, path); for (const [d, ids] of of) take(d, path, versions, (i) => ids.has(versions[i]!)); }
  for (const { d, path, versions, at } of [...rows.values()].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const own = [...at].filter((i) => !plan.known.has(h.commits[i].id)).sort((a, b) => a - b);
    if (own.length < at.size) plan.elsewhere.add(d.id);
    if (own.length) plan.found.push({ deletion: d.id, path, spaceId: spaceOf(path), versions: new Set(own.map((i) => versions[i])).size, commits: own.length, introduced: own.filter((i) => h.commits[i].changes.get(path)).map((i) => h.commits[i].id) });
  }

  messages(plan);
  h.commits.forEach((c, i) => { if (plan.known.has(c.id) || plan.drop.has(i) || plan.messages.has(i) || c.parents.some((p) => plan.touched.has(h.at.get(p)!))) plan.touched.add(i); });
  return plan;
}

const GONE_NAME = "（已删除的页面）";
const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** What a commit says of itself: the reason given for a version that goes, the names of files no longer there, and the deleted words. */
function messages(plan: Plan) {
  const h = plan.history, stays = new Set<string>();
  h.commits.forEach((c, i) => { for (const [p, b] of c.changes) if (b && !plan.drop.get(i)?.has(p)) stays.add(p); });
  const names = [...new Set([...plan.drop.values()].flatMap((paths) => [...paths]))].filter((p) => !stays.has(p)).map(pageName).sort((a, b) => b.length - a.length);
  const gone = names.length ? new RegExp(`(?:${names.map(escaped).join("|")})(?![\\p{L}\\p{N}_\\-/])`, "gu") : null;
  h.commits.forEach((c, i) => {
    if (plan.known.has(c.id)) return;
    const was = c.message.toString("utf8");
    let is = was;
    if ([...c.changes].some(([p, b]) => b && plan.drop.get(i)?.has(p))) {
      const [, head, by] = /^(.*?)(?: — .*?)?( \(run [\w-]+[^()]*\))?$/.exec(is.split("\n")[0])!;
      is = `${head}${by ?? ""}\n`;
    }
    if (gone) is = is.replace(gone, (n) => `${spaceOf(n)}/${GONE_NAME}`);
    const on = new Set([...c.changes.keys()].map(spaceOf));
    for (const d of plan.deletions) if ([...on].some((s) => d.spaces.has(s))) is = d.prints.scrub(is, false) ?? is;
    if (is !== was) plan.messages.set(i, Buffer.from(is));
  });
}

/** Deletions that can still be taken back: nothing of them is cleaned yet. */
export const stillOpen = async (app: App) => (await one<{ n: number }>(app.db, "select count(*) n from erasures where status = 'hidden'"))!.n;
