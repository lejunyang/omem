import { seqFlatMap, seqMap } from "../../core/seq.ts";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import YAML from "yaml";
import type { App } from "../../core/app.ts";
import { all, one, run, withinTx } from "../../core/db.ts";
import { holderAnchors, inheritAnchors, refreshAnchors } from "../sources/links/cite-anchors.ts";
import { entryCite, entryCiteView, ORIGINAL_GONE, type EntryCiteView } from "../sources/shared/cites.ts";
import { commitLibrary, git } from "../../core/git.ts";
import { getSpace, spaceDir } from "../../core/spaces.ts";
import { HttpError, now } from "../../core/util.ts";
import { type PageMeta, citeStale, checkSlug, wikiDir, pageFile, parsePage, serializePage, indexPage, removeIndex, resolveSlug, aliasesOf, type PageSummary, listPages, savePageEdit } from "./pages/storage.ts";
import { hiddenPrivate } from "../../kernel/identity/visibility/private.ts";
import { audit } from "../../kernel/identity/permissions.ts";
import { sectionsToFollow } from "./outline/sections.ts";

export { type PageMeta, type Page, APPEND_ONLY, type PageCite, checkSlug, parsePage, serializePage, extractLinks, extractCites, resolveSourceRef, pageBase, writePage, addPageAsks, replacePageAsks, deletePage, resolveSlug, readPage, openPage, pageExists, pageContext, pageAsOf, pagesWrittenAfter, pageVersion, type PageSummary, listPages, syncWiki } from "./pages/storage.ts";

export type NavNode = {
  /** The page this entry opens: a page, or a folder's `index` page. */
  slug?: string;
  title: string;
  /** Set on folders: the path. */
  folder?: string;
  /** Pages in the folder and below (folder index pages not counted). */
  count?: number;
  /** Of those, pages whose cited originals changed. */
  stale?: number;
  children: NavNode[];
};

export const folderOf = (slug: string) => (slug.includes("/") ? slug.slice(0, slug.lastIndexOf("/")) : "");

/**
 * The folder tree of a space, from page paths: `a/b/c` is page `c` in folder `a/b`. A folder
 * takes its name from its own `index` page (`a/b/index`, which then opens when the folder is
 * clicked), from `FOLDER_NAMES` when it is one of the paths omem itself writes to, and from the
 * last path segment otherwise. The space's `index` page is the home and not in the tree. At each
 * level pages come first, then folders, both in path order.
 */
/** Top-level folders omem's own roles and code write to by a fixed path: what they are called for a reader. */
export const FOLDER_NAMES: Record<string, string> = { cases: "案例", people: "人物", state: "现状" };
export function buildNav(pages: Pick<PageSummary, "slug" | "title" | "staleSources">[]): NavNode[] {
  const root: NavNode = { title: "", children: [] };
  const folders = new Map<string, NavNode>([["", root]]);
  const folder = (path: string): NavNode => {
    const have = folders.get(path);
    if (have) return have;
    const node: NavNode = { title: FOLDER_NAMES[path] ?? path.slice(path.lastIndexOf("/") + 1), folder: path, count: 0, stale: 0, children: [] };
    folders.set(path, node);
    folder(folderOf(path)).children.push(node);
    return node;
  };
  for (const p of [...pages].sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))) {
    if (p.slug === "index") continue;
    const dir = folderOf(p.slug);
    if (p.slug.endsWith("/index")) {
      const f = folder(dir);
      f.title = p.title;
      f.slug = p.slug;
      continue;
    }
    folder(dir).children.push({ slug: p.slug, title: p.title, stale: p.staleSources, children: [] });
    for (let d = dir; d; d = folderOf(d)) {
      const f = folder(d);
      f.count = (f.count ?? 0) + 1;
      if (p.staleSources) f.stale = (f.stale ?? 0) + 1;
    }
  }
  const order = (n: NavNode) => {
    const pagesFirst = n.children.filter((c) => c.folder === undefined);
    const dirs = n.children.filter((c) => c.folder !== undefined).sort((a, b) => (a.folder! < b.folder! ? -1 : 1));
    n.children = [...pagesFirst, ...dirs];
    dirs.forEach(order);
  };
  order(root);
  return root.children;
}

export async function wikiNav(app: App, spaceId: string, viewer?: string): Promise<NavNode[]> {
  return buildNav(await listPages(app, spaceId, viewer));
}

/** How the folders are laid out (pages per folder), for agents that place or move pages. */
export function folderOverview(pages: Pick<PageSummary, "slug">[], maxLines = 60): string {
  const direct = new Map<string, number>();
  const total = new Map<string, number>();
  for (const p of pages) {
    if (p.slug === "index") continue;
    const dir = folderOf(p.slug);
    const n = p.slug.endsWith("/index") ? 0 : 1;
    direct.set(dir, (direct.get(dir) ?? 0) + n);
    for (let d = dir; d; d = folderOf(d)) total.set(d, (total.get(d) ?? 0) + n);
  }
  const dirs = [...new Set([...direct.keys(), ...total.keys()])].filter(Boolean).sort();
  const lines = [`顶层 ${direct.get("") ?? 0} 页（不含 index）`];
  for (const d of dirs) lines.push(`${"  ".repeat(d.split("/").length - 1)}${d}/ 共 ${total.get(d) ?? 0} 页${(direct.get(d) ?? 0) !== (total.get(d) ?? 0) ? `（直接 ${direct.get(d) ?? 0}）` : ""}`);
  return lines.slice(0, maxLines).join("\n") + (lines.length > maxLines ? `\n…另有 ${lines.length - maxLines} 个目录` : "");
}

/**
 * What needs sorting into folders: pages left at the top level, folders holding too many pages
 * directly, and folders a reader cannot tell by name — the name is in Latin letters while the pages
 * under it are titled in Chinese, and no `index` page gives it a title (`title` of the pages is
 * needed for this one; without titles nothing is reported). The last kind alone does not start a
 * run on its own (wiki/upkeep.ts): it is dealt with when a pass runs for another reason or is asked for.
 */
export const LOOSE_PAGES = 6;
export const CROWDED_PAGES = 40;
const CJK = /[\u3400-\u9fff]/;
export function organizeNeeds(pages: (Pick<PageSummary, "slug"> & { title?: string })[]) {
  const direct = new Map<string, string[]>();
  const titled = new Set<string>();
  /** Per folder (pages below it at any depth): how many there are, and how many are titled in Chinese. */
  const under = new Map<string, { n: number; cjk: number }>();
  for (const p of pages) {
    if (p.slug === "index") continue;
    if (p.slug.endsWith("/index")) {
      titled.add(folderOf(p.slug));
      continue;
    }
    const d = folderOf(p.slug);
    direct.set(d, [...(direct.get(d) ?? []), p.slug]);
    for (let f = d; f; f = folderOf(f)) {
      const u = under.get(f) ?? { n: 0, cjk: 0 };
      u.n++;
      if (p.title && CJK.test(p.title)) u.cjk++;
      under.set(f, u);
    }
  }
  const loose = direct.get("") ?? [];
  const crowded = [...direct]
    .filter(([d, l]) => d && l.length > CROWDED_PAGES)
    .map(([folder, l]) => ({ folder, count: l.length }))
    .sort((a, b) => b.count - a.count);
  const unnamed = [...under]
    .filter(([f, u]) => !titled.has(f) && !FOLDER_NAMES[f] && !CJK.test(f.slice(f.lastIndexOf("/") + 1)) && u.cjk * 2 > u.n)
    .map(([folder, u]) => ({ folder, count: u.n }))
    .sort((a, b) => (a.folder < b.folder ? -1 : 1));
  return { loose: loose.length >= LOOSE_PAGES ? loose : [], crowded, unnamed };
}

// ------------------------------------------------------------------ moving pages

export type PageMove = { from: string; to: string };

/** Fix links to moved pages in `body` (`[[slug]]`, `[[space:slug]]`, `](wiki:slug)`); `here` is the page's own space. */
export function rewriteLinks(body: string, here: string, moved: { space: string; into?: string; map: Map<string, string> }): string {
  const fix = (raw: string) => {
    const colon = raw.indexOf(":");
    const space = colon > 0 ? raw.slice(0, colon) : here;
    const slug = (colon > 0 ? raw.slice(colon + 1) : raw).trim();
    if (space !== moved.space) return raw;
    const to = moved.map.get(slug);
    return to ? (colon > 0 ? `${moved.into ?? space}:${to}` : to) : raw;
  };
  return body
    .replace(/\[\[([^\]|#]+)((?:#[^\]|]*)?(?:\|[^\]]*)?)\]\]/g, (m, t: string, rest: string) => {
      const r = fix(t);
      return r === t ? m : `[[${r}${rest}]]`;
    })
    .replace(/\]\(wiki:([^)#\s]+)/g, (m, t: string) => {
      let raw = t;
      try {
        raw = decodeURIComponent(t);
      } catch {}
      const r = fix(raw);
      return r === raw ? m : `](wiki:${r}`;
    });
}

/** Folder moves (`from` and `to` ending in `/`) become one move per page. */
export async function expandMoves(app: App, spaceId: string, moves: PageMove[]): Promise<PageMove[]> {
  const slugs = (await all<{ slug: string }>(app.db, "select slug from pages where space_id = ?", spaceId)).map((r) => r.slug);
  const out: PageMove[] = [];
  for (const m of moves) {
    if (m.from.endsWith("/") || m.to.endsWith("/")) {
      if (!(m.from.endsWith("/") && m.to.endsWith("/"))) throw new HttpError(400, `移动整个目录时 from 和 to 都以 / 结尾：${m.from} → ${m.to}`);
      const from = checkSlug(m.from) + "/";
      const to = checkSlug(m.to) + "/";
      const inside = slugs.filter((s) => s.startsWith(from));
      if (!inside.length) throw new HttpError(404, `目录 ${from} 下没有页面`);
      for (const s of inside) out.push({ from: s, to: to + s.slice(from.length) });
    } else out.push({ from: checkSlug(m.from), to: checkSlug(m.to) });
  }
  return out;
}

function pruneEmptyDirs(dir: string, root: string) {
  for (let d = dir; d.length > root.length && d.startsWith(root); d = dirname(d)) {
    try {
      if (readdirSync(d).length) return;
      rmSync(d, { recursive: true });
    } catch {
      return;
    }
  }
}

/** Files changed as one: `before` is called with a file about to be written or removed, `undo` puts every one of them back. */
export function fileChanges(root: string) {
  const was = new Map<string, Buffer | null>();
  return {
    before(file: string) {
      if (!was.has(file)) was.set(file, existsSync(file) ? readFileSync(file) : null);
    },
    undo() {
      for (const [file, content] of was) {
        // One that cannot be put back (held by another program) must not keep the others from it.
        try {
          if (!content) {
            rmSync(file, { force: true });
            pruneEmptyDirs(dirname(file), root);
          } else if (!existsSync(file) || !readFileSync(file).equals(content)) {
            mkdirSync(dirname(file), { recursive: true });
            writeFileSync(file, content);
          }
        } catch (e) {
          console.warn(`[omem] 移动页面没有成功，${file} 放不回原样：${(e as Error).message}`);
        }
      }
    },
  };
}

/**
 * Move or rename pages (and whole folders). Each page keeps its content and its recorded state
 * of what it cited; its old path is kept as an alias so links, memories and bookmarks that use it
 * still open the page, and `[[links]]` in other pages are rewritten to the new path. An outline
 * section whose folder was emptied into one other folder follows it (outline/sections.ts), so new
 * pages are planned where the old ones went. All of it or nothing, in one commit.
 */
export async function movePages(app: App, spaceId: string, input: PageMove[], opts: { actor?: string; userId?: string; message?: string } = {}) {
  const moves = await expandMoves(app, spaceId, input);
  if (!moves.length) throw new HttpError(400, "没有要移动的页面");
  if (moves.length > 300) throw new HttpError(400, `一次最多移动 300 页（这次 ${moves.length} 页），分几次做`);
  const froms = new Set<string>();
  const tos = new Set<string>();
  for (const m of moves) {
    if (m.from === m.to) throw new HttpError(400, `${m.from} 已经在这个位置`);
    if (m.from === "index" || m.to === "index") throw new HttpError(400, "index 是空间的首页，不能移动，也不能把别的页面改成 index");
    if (froms.has(m.from)) throw new HttpError(400, `${m.from} 出现了两次`);
    if (tos.has(m.to)) throw new HttpError(400, `两个页面要移到同一个位置：${m.to}`);
    froms.add(m.from);
    tos.add(m.to);
    if (!existsSync(pageFile(app, spaceId, m.from))) throw new HttpError(404, `页面不存在：${spaceId}/${m.from}`);
  }
  const live = new Set((await all<{ slug: string }>(app.db, "select slug from pages where space_id = ?", spaceId)).map((r) => r.slug));
  for (const s of froms) live.delete(s);
  for (const m of moves) {
    if (live.has(m.to) || (existsSync(pageFile(app, spaceId, m.to)) && !froms.has(m.to))) throw new HttpError(409, `目标已有页面：${m.to}`);
    const parts = m.to.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      if (live.has(dir) || tos.has(dir)) throw new HttpError(409, `${dir} 是一个页面，不能再作为目录放 ${m.to}`);
    }
    if ([...live, ...tos].some((s) => s.startsWith(m.to + "/"))) throw new HttpError(409, `${m.to} 是一个目录，不能作为页面路径`);
  }
  const sections = await sectionsToFollow(app, spaceId, moves, live, input.filter((m) => m.from.endsWith("/")).map((m) => checkSlug(m.from)));
  const oldIds = moves.map((m) => `${spaceId}/${m.from}`);
  const linkers = new Set((await all<{ from_id: string }>(app.db, `select distinct from_id from page_links where to_id in (${oldIds.map(() => "?").join(",")})`, ...oldIds)).map((r) => r.from_id));
  // 1. Read everything first (a target may be another move's source).
  const read = await seqMap(moves, async (m) => {
    const { meta, body } = parsePage(readFileSync(pageFile(app, spaceId, m.from), "utf8"));
    const was = await all<{ source_id: string; entry_id: string | null; hash: string }>(app.db, "select source_id, entry_id, hash from page_cites where page_id = ?", `${spaceId}/${m.from}`);
    const stored = await one<{ created_at: string; first_at: string | null }>(app.db,
      "select p.created_at, s.first_at from pages p left join search_seen s on s.ref = 'page:' || p.id where p.id = ?", `${spaceId}/${m.from}`);
    return { ...m, meta, body, was, anchors: await holderAnchors(app, `page:${spaceId}/${m.from}`), createdAt: stored?.created_at, firstAt: stored?.first_at };
  });
  const root = wikiDir(app, spaceId);
  const map = new Map(moves.map((m) => [m.from, m.to]));
  const followed = sections.map((f) => `栏目「${f.name}」的目录跟着改成 ${f.to}/`).join("，");
  const files = fileChanges(root);
  let linksFixed = 0;
  try {
    await withinTx(app.db, async () => {
      // 2. Old files and index rows out, new files in.
      for (const r of read) {
        files.before(pageFile(app, spaceId, r.from));
        rmSync(pageFile(app, spaceId, r.from));
        await removeIndex(app, `${spaceId}/${r.from}`);
        // A reused path must get the incoming page's observation, including never having been found.
        await run(app.db, "delete from search_seen where ref = ?", `page:${spaceId}/${r.to}`);
      }
      for (const r of read) {
        const aliases = [...new Set([...(r.meta.aliases ?? []), r.from])].filter((a) => a !== r.to && !tos.has(a));
        const meta: PageMeta = { ...r.meta, aliases };
        // A moved page's own links to other moved pages are fixed too.
        const body = rewriteLinks(r.body, spaceId, { space: spaceId, map });
        const file = pageFile(app, spaceId, r.to);
        files.before(file);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, serializePage(meta, body));
        await indexPage(app, spaceId, r.to, meta, body.trim() + "\n", statSync(file).mtime.toISOString(), undefined, r.createdAt);
        if (r.firstAt) await run(app.db, "insert into search_seen(ref,space_id,first_at) values(?,?,?)", `page:${spaceId}/${r.to}`, spaceId, r.firstAt);
        // The page did not change, so what it cited was checked as long ago as before the move.
        for (const c of r.was) await run(app.db, "update page_cites set hash = ? where page_id = ? and source_id = ? and coalesce(entry_id, '') = ?", c.hash, `${spaceId}/${r.to}`, c.source_id, c.entry_id ?? "");
        await inheritAnchors(app, `page:${spaceId}/${r.to}`, r.anchors);
      }
      for (const r of read) pruneEmptyDirs(dirname(pageFile(app, spaceId, r.from)), root);
      // A page's open questions (wiki/questions.ts) go with it.
      for (const m of moves) await run(app.db, "update wiki_questions set page = ? where space_id = ? and page = ?", m.to, spaceId, m.from);
      // 3. Other pages that link to a moved page.
      for (const id of linkers) {
        const sp = id.slice(0, id.indexOf("/"));
        const slug0 = id.slice(sp.length + 1);
        const slug = sp === spaceId ? (map.get(slug0) ?? slug0) : slug0;
        const file = pageFile(app, sp, slug);
        if (!existsSync(file)) continue;
        const { meta, body } = parsePage(readFileSync(file, "utf8"));
        const next = rewriteLinks(body, sp, { space: spaceId, map });
        if (next === body) continue;
        files.before(file);
        await savePageEdit(app, sp, slug, meta, next);
        linksFixed++;
      }
      // 4. Outline sections whose folder moved.
      for (const f of sections) {
        files.before(f.file);
        writeFileSync(f.file, f.text);
      }
      if (sections.length) await audit(app, opts.userId ?? opts.actor ?? "agent", "wiki.outline", spaceId, { sections: sections.map((f) => f.id), why: followed });
    });
  } catch (e) {
    files.undo();
    throw e;
  }
  commitLibrary(app.libraryDir, [opts.message ?? `${opts.actor ?? "agent"}: move ${moves.length} pages in ${spaceId}`, followed].filter(Boolean).join("；"));
  if (sections.length) await app.emit({ type: "changed", entity: "space", id: spaceId });
  return { moved: moves, linksFixed, sections: sections.map(({ id, name, from, to }) => ({ id, name, from, to })) };
}

/**
 * Old paths that pages lost: before writePage kept `aliases`, rewriting a moved page dropped them,
 * and links and memories pointing at the old path stopped opening it. The library's Git history
 * still has every `aliases:` entry a page file was written with; each page gets back the ones of its
 * own file and, transitively, of the files it used to be, except paths where a page lives now.
 * dryRun only reports.
 */
export async function restoreAliases(app: App, spaceId: string, opts: { dryRun?: boolean } = {}) {
  const root = wikiDir(app, spaceId);
  const rel = relative(app.libraryDir, root).split(sep).join("/");
  const log = existsSync(join(app.libraryDir, ".git")) ? git(app.libraryDir, ["-c", "core.quotepath=false", "log", "-p", "--no-color", "--no-renames", "--format=", "--", rel]).stdout : "";
  // Slug → every alias its file was ever written with.
  const seen = new Map<string, Set<string>>();
  let slug = "";
  let inList = false;
  for (const line of log.split("\n")) {
    if (line.startsWith("+++ ")) {
      const path = line.slice(4).replace(/^"|"$/g, "").replace(/^b\//, "");
      slug = path.startsWith(`${rel}/`) && path.endsWith(".md") ? path.slice(rel.length + 1, -3) : "";
      inList = false;
      continue;
    }
    if (line === "+aliases:") {
      inList = true;
      continue;
    }
    const item = inList && slug ? /^\+\s+-\s+(.+)$/.exec(line) : null;
    if (!item) {
      inList = false;
      continue;
    }
    let alias: unknown = item[1];
    try {
      alias = YAML.parse(item[1]);
    } catch {}
    if (typeof alias === "string" && aliasesOf({ title: "", aliases: [alias] }).length) (seen.get(slug) ?? seen.set(slug, new Set()).get(slug)!).add(alias);
  }
  const live = new Set((await all<{ slug: string }>(app.db, "select slug from pages where space_id = ?", spaceId)).map((r) => r.slug));
  const restored: { page: string; aliases: string[] }[] = [];
  for (const page of live) {
    const file = pageFile(app, spaceId, page);
    if (!existsSync(file)) continue;
    const found = new Set<string>();
    const queue = [page];
    while (queue.length) {
      for (const a of seen.get(queue.shift()!) ?? []) {
        if (found.has(a) || a === page) continue;
        found.add(a);
        // A path another page lives at now is that page's history, not this one's.
        if (!live.has(a)) queue.push(a);
      }
    }
    const { meta, body } = parsePage(readFileSync(file, "utf8"));
    const have = new Set(aliasesOf(meta));
    const missing = [...found].filter((a) => !have.has(a) && !live.has(a));
    if (!missing.length) continue;
    restored.push({ page, aliases: missing });
    if (opts.dryRun) continue;
    const next = { ...meta, aliases: [...have, ...missing] };
    await savePageEdit(app, spaceId, page, next, body);
  }
  if (restored.length && !opts.dryRun) commitLibrary(app.libraryDir, `omem: restore old paths of ${restored.length} pages in ${spaceId}`);
  return { dryRun: !!opts.dryRun, pages: restored.length, aliases: restored.reduce((n, r) => n + r.aliases.length, 0), sample: restored.slice(0, 20) };
}

/** The page was checked and still holds: its recorded state of what it cited is brought up to date. Content is untouched. */
export async function confirmPage(app: App, spaceId: string, slugInput: string) {
  const slug = await resolveSlug(app, spaceId, slugInput);
  if (!slug) throw new HttpError(404, `页面不存在：${spaceId}/${slugInput}`);
  const id = `${spaceId}/${slug}`;
  await run(app.db, "update page_cites set hash = (select s.hash from sources s where s.id = page_cites.source_id) where page_id = ? and source_id in (select id from sources)", id);
  // Its anchors too: a passage that had changed is now the one the page vouches for.
  await refreshAnchors(app, `page:${id}`);
  // A share entry's original is named by the entry (sources/shared/cites.ts), not by its path.
  const gone = [...new Set((await all<{ uri: string; entry_id: string | null }>(app.db, "select distinct s.uri, c.entry_id from page_cites c join sources s on s.id = c.source_id where c.page_id = ? and s.deleted_at is not null", id))
    .map((r) => (r.entry_id ? `src:${r.entry_id}（${ORIGINAL_GONE}）` : r.uri)))];
  await app.emit({ type: "changed", entity: "page", id, spaceId });
  return { id, deleted: gone };
}

/**
 * Pages whose cited originals changed since they were written, with what changed: a cited passage
 * changed or its source went (citation anchors), or, for citations without an anchor, the source's
 * hash differs. A passage that only moved does not count. The maintenance selection leaves out
 * chats that only grew. A share entry's citation is listed by the entry's id, the change judged on its
 * original, with neither title nor path (`entry: "hidden"`): who may see them is `staleDetailFor`'s.
 */
export async function changedPages(app: App, spaceId?: string, unread?: { since: string; slug?: string }) {
  const where = [citeStale(!unread)];
  const params: string[] = [];
  if (spaceId) { where.push("p.space_id = ?"); params.push(spaceId); }
  if (unread?.slug) { where.push("p.slug = ?"); params.push(unread.slug); }
  if (unread) {
    where.push("not exists (select 1 from page_reads r where r.space_id = p.space_id and r.slug = p.slug and r.day >= ? and r.n > 0)");
    params.push(unread.since);
  }
  const rows = await all<{ page_id: string; space_id: string; slug: string; page_kind: string; page_title: string; source_id: string; entry_id: string | null; uri: string; title: string; kind: string; updated_at: string; deleted_at: string | null }>(
    app.db,
    `with stale as materialized (
       select distinct c.page_id, c.source_id, c.entry_id
       from pages p cross join page_cites c
       cross join sources s indexed by sources_cite_state
       where c.page_id = p.id and s.id = c.source_id and ${where.join(" and ")}
     )
     select c.page_id, p.space_id, p.slug, p.kind page_kind, p.title page_title, c.source_id, c.entry_id, s.uri, s.title, s.kind, s.updated_at, s.deleted_at
     from stale c join sources s on s.id = c.source_id join pages p on p.id = c.page_id`,
    ...params,
  );
  type Changed = { id: string; uri: string; title: string; kind: string; updatedAt: string; deleted: boolean; entry?: EntryCiteView["state"]; note?: string };
  const by = new Map<string, { id: string; spaceId: string; slug: string; kind: string; title: string; sources: Changed[] }>();
  for (const r of rows) {
    const s: Changed = r.entry_id
      ? { id: r.entry_id, uri: "", title: "", kind: r.kind, updatedAt: r.updated_at, deleted: !!r.deleted_at, entry: "hidden" }
      : { id: r.source_id, uri: r.uri, title: r.title, kind: r.kind, updatedAt: r.updated_at, deleted: !!r.deleted_at };
    const e = by.get(r.page_id) ?? { id: r.page_id, spaceId: r.space_id, slug: r.slug, kind: r.page_kind, title: r.page_title, sources: [] };
    e.sources.push(s);
    by.set(r.page_id, e);
  }
  return [...by.values()];
}

export async function staleDetail(app: App, spaceId: string) {
  return (await changedPages(app, spaceId)).map(({ slug, sources }) => ({ slug, sources })).sort((a, b) => (a.slug < b.slug ? -1 : 1));
}

/**
 * `staleDetail` as this person is shown it: a share entry's citation with its title and path, or its state
 * and why, when they may read it through the entry (sources/shared/cites.ts); left out when they may not.
 */
export async function staleDetailFor(app: App, spaceId: string, viewer: string) {
  const views = new Map<string, EntryCiteView>();
  const view = async (id: string) => {
    let v = views.get(id);
    if (!v) {
      const c = await entryCite(app, id);
      v = c ? await entryCiteView(app, viewer, c) : { state: "hidden", title: "", uri: "" };
      views.set(id, v);
    }
    return v;
  };
  const hidden = await hiddenPrivate(app, viewer, "page");
  return (await seqMap((await staleDetail(app, spaceId))
    .filter((p) => !hidden.has(`${spaceId}/${p.slug}`)), async (p) => ({ ...p, sources: await seqFlatMap(p.sources, async (s) => {
      if (!s.entry) return [s];
      const v = await view(s.id);
      return v.state === "hidden" ? [] : [{ ...s, uri: v.uri, title: v.title, entry: v.state, ...(v.note ? { note: v.note } : {}) }];
    }) })))
    .filter((p) => p.sources.length);
}

export function spaceGuide(app: App, spaceId: string) {
  const file = join(spaceDir(app, spaceId), "SPACE.md");
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

export function writeSpaceGuide(app: App, spaceId: string, text: string) {
  const file = join(spaceDir(app, spaceId), "SPACE.md");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  commitLibrary(app.libraryDir, `user: update ${spaceId}/SPACE.md`);
}

export function appendLog(app: App, spaceId: string, line: string) {
  const file = join(spaceDir(app, spaceId), "log.md");
  mkdirSync(dirname(file), { recursive: true });
  const prev = existsSync(file) ? readFileSync(file, "utf8") : "# 整理日志\n\n";
  writeFileSync(file, prev + `- ${now().slice(0, 16).replace("T", " ")} ${line}\n`);
}

/**
 * Copy a space's wiki into a plain Markdown folder that reads well on GitHub or
 * in an editor: `[[slug]]` become relative links, citations to files of the
 * space's repository become relative links with line anchors (`#L10-L20`),
 * other internal links (memories, messages, non-file sources) keep their text.
 */
export async function exportWiki(app: App, spaceId: string, outDir: string, opts: { repoRoot?: string } = {}) {
  const space = await getSpace(app, spaceId);
  const root = wikiDir(app, spaceId);
  const repoRoot = opts.repoRoot ?? space.rootPath ?? null;
  const out = resolve(outDir);
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith(".md")) files.push(full);
    }
  };
  if (!existsSync(root)) throw new HttpError(404, `空间 ${spaceId} 还没有 Wiki`);
  walk(root);
  const uriOf = new Map((await all<{ id: string; uri: string }>(app.db, "select id, uri from sources where space_id = ?", spaceId)).map((r) => [r.id, r.uri]));
  let links = 0;
  for (const file of files) {
    const rel = relative(root, file);
    const target = join(out, rel);
    const here = dirname(target);
    const toPage = (slug: string) => {
      const [s, anchor] = slug.split("#");
      const p = relative(here, join(out, `${s.replace(/^[^:]+:/, "")}.md`)).split(sep).join("/");
      return (p.startsWith(".") ? p : `./${p}`) + (anchor ? `#${anchor}` : "");
    };
    let text = readFileSync(file, "utf8");
    text = text.replace(/\[([^\]]*)\]\(src:([^)#\s]+)(?:#L(\d+)(?:-L(\d+))?)?\)/g, (m, label, id, a, b) => {
      const uri = uriOf.get(id);
      if (!uri || !repoRoot || !existsSync(join(repoRoot, uri))) return label;
      links++;
      const p = relative(here, join(repoRoot, uri)).split(sep).join("/");
      return `[${label}](${p}${a ? `#L${a}${b && b !== a ? `-L${b}` : ""}` : ""})`;
    });
    text = text.replace(/\[([^\]]*)\]\((?:mem|msg|conv|wiki):[^)]+\)/g, "$1");
    text = text.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, (_, slug, label) => `[${label}](${toPage(slug)})`);
    text = text.replace(/\[\[([^\]]+)\]\]/g, (_, slug) => `[${slug}](${toPage(slug)})`);
    mkdirSync(here, { recursive: true });
    writeFileSync(target, text);
  }
  return { pages: files.length, links, outDir: out };
}
