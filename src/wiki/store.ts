import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import YAML from "yaml";
import type { App } from "../core/app.ts";
import { all, one, run, tx } from "../core/db.ts";
import { canonicalSourceId } from "../sources/duplicates.ts";
import { APPEND_ONLY } from "../sources/anchor.ts";
import { anchorHolder, dropHolder, holderAnchors, inheritAnchors, refreshAnchors } from "../sources/cite-anchors.ts";
import { commitLibrary, fileAt, fileDiff, fileHistory, git } from "../core/git.ts";
import { getSpace, spaceDir } from "../core/spaces.ts";
import { HttpError, now, sha256 } from "../core/util.ts";
import { cleanAsks } from "../search/asks.ts";
import { indexText } from "../search/tokenize.ts";

export type PageMeta = {
  title: string;
  summary?: string;
  /** guide | concept | howto | reference | topic | person | project | index */
  kind?: string;
  order?: number;
  tags?: string[];
  /** Questions a reader might ask; independent of former paths in aliases. */
  asks?: string[];
  updated?: string;
  /** Paths the page used to have (set when it is moved), so old links still open it. */
  aliases?: string[];
  [key: string]: unknown;
};
export type Page = { id: string; spaceId: string; slug: string; meta: PageMeta; body: string; updatedAt: string };
/**
 * Originals that only grow (chat lines are appended, never rewritten): new lines leave the cited ones as
 * they were, so such an original having grown is not "changed" for the page (not counted, not checked).
 */
export { APPEND_ONLY };
const APPEND_ONLY_SQL = [...APPEND_ONLY].map((k) => `'${k}'`).join(",");

/** The anchor (sources/cite-anchors.ts) of one citation row `c` of page_cites. */
const ANCHOR_OF = "select 1 from cite_anchors a where a.holder = 'page:' || c.page_id and a.source_id = c.source_id and a.line_start = c.line_start and a.line_end = c.line_end";
/**
 * Whether citation row `c` of a page, joined to its source `s`, is out of date: the source is gone;
 * the cited passage changed or its source went (its anchor says `changed` / `gone`; a passage that
 * only moved is not a change); or, for a citation without an anchor (a whole-source citation, a page
 * written before anchors), the source's hash differs from when the page was written. `grew`: whether
 * a chat that only grew counts (it has no anchors: its lines never move).
 */
const citeStale = (grew: boolean) => `(s.deleted_at is not null
  or exists(${ANCHOR_OF} and a.state in ('changed','gone'))
  or (s.hash != c.hash${grew ? "" : ` and s.kind not in (${APPEND_ONLY_SQL})`} and not exists(${ANCHOR_OF})))`;

/** `stale`: changed since the page was written (an original that only grew is `grew` instead). */
export type PageCite = { sourceId: string; uri: string; title: string; lineStart: number | null; lineEnd: number | null; stale: boolean; grew?: boolean; deleted: boolean };

const SLUG = /^[\p{L}\p{N}][\p{L}\p{N}._\-/]*$/u;

export function checkSlug(slug: string) {
  const clean = slug.replace(/\.md$/, "").replace(/^\/+|\/+$/g, "");
  if (!SLUG.test(clean) || clean.split("/").some((p) => p === ".." || p === "." || !p)) throw new HttpError(400, `页面路径不合法：${slug}`);
  return clean;
}

const wikiDir = (app: App, spaceId: string) => join(spaceDir(app, spaceId), "wiki");
const pageFile = (app: App, spaceId: string, slug: string) => join(wikiDir(app, spaceId), `${slug}.md`);

export function parsePage(raw: string): { meta: PageMeta; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  if (!m) {
    const title = /^#\s+(.+)$/m.exec(raw)?.[1] ?? "未命名";
    return { meta: { title }, body: raw };
  }
  let meta: PageMeta;
  try {
    meta = (YAML.parse(m[1]) ?? {}) as PageMeta;
  } catch {
    meta = { title: "未命名" };
  }
  if (!meta.title) meta.title = /^#\s+(.+)$/m.exec(raw.slice(m[0].length))?.[1] ?? "未命名";
  if (meta.asks !== undefined) meta.asks = cleanAsks(meta.asks, meta.title, 8);
  return { meta, body: raw.slice(m[0].length).replace(/^\n+/, "") };
}

export function serializePage(meta: PageMeta, body: string) {
  const clean = Object.fromEntries(Object.entries(meta).filter(([, v]) => v !== undefined && v !== null && v !== ""));
  return `---\n${YAML.stringify(clean).trim()}\n---\n\n${body.trim()}\n`;
}

/** [[slug]] / [[slug|label]] wiki links and ](wiki:slug) markdown links. */
export function extractLinks(body: string): string[] {
  const out = new Set<string>();
  for (const m of body.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g)) out.add(m[1].trim());
  for (const m of body.matchAll(/\]\(wiki:([^)#\s]+)/g)) out.add(decodeURIComponent(m[1]));
  return [...out];
}

/** ](src:<id or path>#L10-L20) citations. */
export function extractCites(body: string): { ref: string; lineStart: number | null; lineEnd: number | null }[] {
  const out: { ref: string; lineStart: number | null; lineEnd: number | null }[] = [];
  for (const m of body.matchAll(/\]\(src:([^)#\s]+)(?:#L(\d+)(?:-L?(\d+))?)?\)/g))
    out.push({ ref: decodeURIComponent(m[1]), lineStart: m[2] ? Number(m[2]) : null, lineEnd: m[3] ? Number(m[3]) : m[2] ? Number(m[2]) : null });
  return out;
}

export function resolveSourceRef(app: App, spaceId: string, ref: string): { id: string; hash: string } | null {
  const byId = one<{ id: string; hash: string }>(app.db, "select id, hash from sources where id = ?", canonicalSourceId(app, ref));
  if (byId) return byId;
  return (
    one<{ id: string; hash: string }>(app.db, "select id, hash from sources where space_id = ? and uri = ?", spaceId, ref) ??
    one<{ id: string; hash: string }>(app.db, "select id, hash from sources where uri = ? order by updated_at desc", ref) ??
    null
  );
}

/** A link's target as a page id: a page that moved is linked through its new path. */
function linkTarget(app: App, spaceId: string, to: string) {
  const id = to.includes(":") ? to.replace(":", "/") : `${spaceId}/${to}`;
  if (one(app.db, "select 1 from pages where id = ?", id)) return id;
  const sp = id.slice(0, id.indexOf("/"));
  const a = one<{ slug: string }>(app.db, "select slug from page_aliases where space_id = ? and alias = ?", sp, id.slice(sp.length + 1));
  return a ? `${sp}/${a.slug}` : id;
}

function indexPageText(app: App, id: string, slug: string, meta: PageMeta, body: string) {
  const r = one<{ rowid: number }>(app.db, "select rowid from page_rowids where page_id = ?", id);
  if (r) run(app.db, "delete from pages_fts where rowid = ?", r.rowid);
  const rowid = r?.rowid ?? Number(run(app.db, "insert into page_rowids(page_id) values(?)", id).lastInsertRowid);
  run(app.db, "insert into pages_fts(rowid,title,body) values(?,?,?)", rowid, indexText(`${meta.title} ${meta.summary ?? ""} ${slug} ${(meta.asks ?? []).join(" ")}`), indexText(body));
}

/** `keep`: a re-save that is not a re-check (a move, a rewritten link) keeps the original's recorded state of what each citation was when written. */
function indexPage(app: App, spaceId: string, slug: string, meta: PageMeta, body: string, mtime: string, keep?: { fromId: string }, createdAt?: string) {
  const id = `${spaceId}/${slug}`;
  const hash = sha256(serializePage(meta, body));
  const existing = one<{ hash: string }>(app.db, "select hash from pages where id = ?", id);
  if (existing?.hash === hash) return false;
  tx(app.db, () => {
    const was = new Map(keep ? all<{ source_id: string; hash: string }>(app.db, "select source_id, hash from page_cites where page_id = ?", keep.fromId).map((r) => [r.source_id, r.hash]) : []);
    run(
      app.db,
      `insert into pages(id,space_id,slug,title,summary,kind,body,hash,updated_at,asks,created_at) values(?,?,?,?,?,?,?,?,?,?,?)
       on conflict(id) do update set title=excluded.title, summary=excluded.summary, kind=excluded.kind, body=excluded.body, hash=excluded.hash, updated_at=excluded.updated_at, asks=excluded.asks`,
      id,
      spaceId,
      slug,
      meta.title,
      meta.summary ?? "",
      meta.kind ?? "page",
      body,
      hash,
      mtime,
      JSON.stringify(meta.asks ?? []),
      createdAt ?? null,
    );
    indexPageText(app, id, slug, meta, body);
    run(app.db, "delete from page_links where from_id = ?", id);
    for (const to of extractLinks(body)) run(app.db, "insert or ignore into page_links(from_id,to_id) values(?,?)", id, linkTarget(app, spaceId, to));
    run(app.db, "delete from page_aliases where space_id = ? and slug = ?", spaceId, slug);
    for (const a of aliasesOf(meta)) if (a !== slug) run(app.db, "insert or replace into page_aliases(space_id,alias,slug) values(?,?,?)", spaceId, a, slug);
    run(app.db, "delete from page_cites where page_id = ?", id);
    for (const c of extractCites(body)) {
      const s = resolveSourceRef(app, spaceId, c.ref);
      if (s) run(app.db, "insert into page_cites(page_id,source_id,line_start,line_end,hash) values(?,?,?,?,?)", id, s.id, c.lineStart, c.lineEnd, was.get(s.id) ?? s.hash);
    }
    // A save that is a re-check (written, edited) counts what it cites as it is now, as page_cites does above.
    if (keep) anchorHolder(app, `page:${id}`);
    else refreshAnchors(app, `page:${id}`);
  });
  app.emit({ type: "changed", entity: "page", id, spaceId });
  return true;
}

function removeIndex(app: App, id: string) {
  const r = one<{ rowid: number }>(app.db, "select rowid from page_rowids where page_id = ?", id);
  if (r) {
    run(app.db, "delete from pages_fts where rowid = ?", r.rowid);
    run(app.db, "delete from page_rowids where rowid = ?", r.rowid);
  }
  run(app.db, "delete from pages where id = ?", id);
  run(app.db, "delete from page_links where from_id = ?", id);
  run(app.db, "delete from page_cites where page_id = ?", id);
  dropHolder(app, `page:${id}`);
  const sp = id.slice(0, id.indexOf("/"));
  run(app.db, "delete from page_aliases where space_id = ? and slug = ?", sp, id.slice(sp.length + 1));
}

export function writePage(
  app: App,
  spaceId: string,
  slugInput: string,
  input: { meta: PageMeta; body: string },
  opts: { actor?: string; message?: string; commit?: boolean; replaceAsks?: boolean; /** The run that wrote it, for the nightly audit (quality/audit.ts). */ runId?: string | null } = {},
): Page {
  const slug = checkSlug(slugInput);
  // Who wrote this version: an agent's run or the owner (a page mirrored from another node is neither).
  if (opts.actor !== "peer") run(app.db, "insert into page_writes(space_id, slug, at, actor, run_id) values(?,?,?,?,?)", spaceId, slug, now(), opts.actor === "user" ? "user" : "agent", opts.runId ?? null);
  const file = pageFile(app, spaceId, slug);
  mkdirSync(dirname(file), { recursive: true });
  // A rewrite keeps the paths the page used to have (move_page records them): links and memories
  // that point at an old path keep opening it. Writers only send title, summary and kind.
  const before = existsSync(file) ? parsePage(readFileSync(file, "utf8")).meta : { title: input.meta.title };
  const asks = cleanAsks([...(opts.replaceAsks ? [] : before.asks ?? []), ...(input.meta.asks ?? [])], input.meta.title, 8);
  const aliases = [...new Set([...aliasesOf(before), ...aliasesOf(input.meta)])].filter((a) => a !== slug);
  const meta = { ...input.meta, ...(asks.length || input.meta.asks !== undefined || before.asks !== undefined ? { asks } : {}), ...(aliases.length ? { aliases } : {}), updated: now().slice(0, 10) };
  writeFileSync(file, serializePage(meta, input.body));
  indexPage(app, spaceId, slug, meta, input.body.trim() + "\n", now());
  if (opts.commit !== false) commitLibrary(app.libraryDir, opts.message ?? `${opts.actor ?? "agent"}: update ${spaceId}/${slug}`);
  return readPage(app, spaceId, slug);
}

/** Append retrieval metadata without certifying the page's existing citations again. */
export function addPageAsks(app: App, spaceId: string, slug: string, asks: string[], reason?: string) {
  const page = readPage(app, spaceId, slug);
  const next = replacePageAsks(app, spaceId, page.slug, [...(page.meta.asks ?? []), ...asks], `agent: add asks ${page.id}${reason ? ` — ${reason}` : ""}`);
  return { page: next, changed: JSON.stringify(next.meta.asks ?? []) !== JSON.stringify(page.meta.asks ?? []) };
}

/** Replace retrieval metadata while keeping the page's writing and citation state. */
export function replacePageAsks(app: App, spaceId: string, slug: string, asks: string[], message?: string) {
  const page = readPage(app, spaceId, slug);
  const meta = { ...page.meta, asks: cleanAsks(asks, page.meta.title, 8) };
  if (JSON.stringify(meta.asks) === JSON.stringify(page.meta.asks ?? [])) return page;
  writeFileSync(pageFile(app, spaceId, page.slug), serializePage(meta, page.body));
  tx(app.db, () => {
    run(app.db, "update pages set asks=?, hash=case when hash=? then ? else hash end where id=?",
      JSON.stringify(meta.asks), sha256(serializePage(page.meta, page.body)), sha256(serializePage(meta, page.body)), page.id);
    indexPageText(app, page.id, page.slug, meta, page.body);
  });
  commitLibrary(app.libraryDir, message ?? `user: 改问法 ${page.id}`);
  app.emit({ type: "changed", entity: "page", id: page.id, spaceId });
  return readPage(app, spaceId, page.slug);
}

export function deletePage(app: App, spaceId: string, slugInput: string, actor = "user") {
  const slug = checkSlug(slugInput);
  const file = pageFile(app, spaceId, slug);
  if (existsSync(file)) rmSync(file);
  removeIndex(app, `${spaceId}/${slug}`);
  commitLibrary(app.libraryDir, `${actor}: delete ${spaceId}/${slug}`);
  app.emit({ type: "changed", entity: "page", id: `${spaceId}/${slug}`, spaceId });
}

/** The page's current path: itself, or where it moved to (following old paths); null when no such page. */
export function resolveSlug(app: App, spaceId: string, slugInput: string): string | null {
  let slug = checkSlug(slugInput);
  for (let i = 0; i < 6; i++) {
    if (existsSync(pageFile(app, spaceId, slug))) return slug;
    const a = one<{ slug: string }>(app.db, "select slug from page_aliases where space_id = ? and alias = ?", spaceId, slug);
    if (!a || a.slug === slug) return null;
    slug = a.slug;
  }
  return null;
}

/** Reads a page; a path the page used to have opens it at its new path (`slug` in the result is the current one). */
export function readPage(app: App, spaceId: string, slugInput: string): Page {
  const asked = checkSlug(slugInput);
  const slug = resolveSlug(app, spaceId, asked) ?? asked;
  const file = pageFile(app, spaceId, slug);
  if (!existsSync(file)) throw new HttpError(404, `页面不存在：${spaceId}/${asked}`);
  const { meta, body } = parsePage(readFileSync(file, "utf8"));
  return { id: `${spaceId}/${slug}`, spaceId, slug, meta, body, updatedAt: statSync(file).mtime.toISOString() };
}

export function pageExists(app: App, spaceId: string, slug: string) {
  return existsSync(pageFile(app, spaceId, slug));
}

/**
 * What a page links to and stands on. `history` (the page's versions) is a synchronous `git log` on the
 * library, a second or so on a large one: only the page view asks for it, not the tools that read and
 * write pages all day.
 */
export function pageContext(app: App, spaceId: string, slugInput: string, opts: { history?: boolean } = {}) {
  const slug = resolveSlug(app, spaceId, slugInput) ?? slugInput;
  const id = `${spaceId}/${slug}`;
  const backlinks = all<{ id: string; title: string; space_id: string; slug: string }>(
    app.db,
    "select p.id, p.title, p.space_id, p.slug from page_links l join pages p on p.id = l.from_id where l.to_id = ? order by p.title",
    id,
  );
  const cites = all<{ source_id: string; uri: string; title: string; kind: string; line_start: number | null; line_end: number | null; hash: string; cur: string; deleted_at: string | null; stale: number }>(
    app.db,
    `select c.source_id, s.uri, s.title, s.kind, c.line_start, c.line_end, c.hash, s.hash cur, s.deleted_at, case when ${citeStale(true)} then 1 else 0 end stale
     from page_cites c join sources s on s.id = c.source_id where c.page_id = ?`,
    id,
  );
  const sources = new Map<string, PageCite>();
  for (const c of cites) {
    const had = sources.get(c.source_id);
    // A source is stale for the page when any of its citations is (see citeStale); a chat that only grew is `grew`.
    const grew = !!c.stale && !c.deleted_at && APPEND_ONLY.has(c.kind), stale = !!c.stale && !grew;
    if (had) {
      had.stale ||= stale;
      continue;
    }
    sources.set(c.source_id, { sourceId: c.source_id, uri: c.uri, title: c.title, lineStart: c.line_start, lineEnd: c.line_end, stale, ...(grew ? { grew } : {}), deleted: !!c.deleted_at });
  }
  const missing = all<{ to_id: string }>(app.db, "select l.to_id from page_links l left join pages p on p.id=l.to_id where l.from_id=? and p.id is null", id).map((r) => r.to_id);
  return {
    backlinks: backlinks.map((b) => ({ spaceId: b.space_id, slug: b.slug, title: b.title })),
    sources: [...sources.values()],
    missingLinks: missing,
    history: opts.history ? fileHistory(app.libraryDir, relative(app.libraryDir, pageFile(app, spaceId, slug)).split(sep).join("/"), 30) : [],
  };
}

/**
 * The page as it stood at `asOf`, from the library's Git history: the last commit on its file at or
 * before that time. Null when the page had no committed version then (written later, or no history).
 * Replays and evaluation cases use it so a page rewritten after a question does not hand back the answer.
 */
export function pageAsOf(app: App, spaceId: string, slug: string, asOf: string): { meta: PageMeta; body: string; at: string; hash: string } | null {
  const rel = relative(app.libraryDir, pageFile(app, spaceId, checkSlug(slug))).split(sep).join("/");
  const at = Date.parse(asOf);
  const commit = fileHistory(app.libraryDir, rel, 200).find((c) => Date.parse(c.at) <= at);
  const raw = commit && fileAt(app.libraryDir, commit.hash, rel);
  if (!commit || raw == null) return null;
  return { ...parsePage(raw), at: new Date(commit.at).toISOString(), hash: commit.hash };
}

export function pageVersion(app: App, spaceId: string, slug: string, hash: string) {
  const rel = relative(app.libraryDir, pageFile(app, spaceId, checkSlug(slug))).split(sep).join("/");
  const raw = fileAt(app.libraryDir, hash, rel);
  if (raw === null) throw new HttpError(404, "没有这个版本");
  return { ...parsePage(raw), diff: fileDiff(app.libraryDir, hash, rel) };
}

const aliasesOf = (meta: PageMeta) => (Array.isArray(meta.aliases) ? meta.aliases.filter((a): a is string => typeof a === "string" && /^[\p{L}\p{N}][\p{L}\p{N}._\-/]*$/u.test(a)) : []);

export type PageSummary = { slug: string; title: string; summary: string; kind: string; order: number | null; updatedAt: string; staleSources: number };
export function listPages(app: App, spaceId: string): PageSummary[] {
  const rows = all<{ slug: string; title: string; summary: string; kind: string; updated_at: string; stale: number }>(
    app.db,
    `select p.slug, p.title, p.summary, p.kind, p.updated_at,
      (select count(distinct c.source_id) from page_cites c join sources s on s.id = c.source_id where c.page_id = p.id and ${citeStale(false)}) stale
     from pages p where p.space_id = ? order by p.slug`,
    spaceId,
  );
  return rows.map((r) => ({ slug: r.slug, title: r.title, summary: r.summary, kind: r.kind, order: null, updatedAt: r.updated_at, staleSources: r.stale }));
}

/** Re-read wiki files from disk (hand edits, git pulls) into the index. */
export function syncWiki(app: App, spaceId: string) {
  const dir = wikiDir(app, spaceId);
  if (!existsSync(dir)) return { indexed: 0, removed: 0 };
  const seen = new Set<string>();
  let indexed = 0;
  const visit = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, e.name);
      if (e.isDirectory()) visit(full);
      else if (e.name.endsWith(".md")) {
        const slug = relative(dir, full).split(sep).join("/").replace(/\.md$/, "");
        seen.add(`${spaceId}/${slug}`);
        const { meta, body } = parsePage(readFileSync(full, "utf8"));
        if (indexPage(app, spaceId, slug, meta, body, statSync(full).mtime.toISOString())) indexed++;
      }
    }
  };
  visit(dir);
  let removed = 0;
  for (const r of all<{ id: string }>(app.db, "select id from pages where space_id = ?", spaceId))
    if (!seen.has(r.id)) {
      removeIndex(app, r.id);
      removed++;
    }
  return { indexed, removed };
}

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

export function wikiNav(app: App, spaceId: string): NavNode[] {
  return buildNav(listPages(app, spaceId));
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
export function rewriteLinks(body: string, here: string, moved: { space: string; map: Map<string, string> }): string {
  const fix = (raw: string) => {
    const colon = raw.indexOf(":");
    const space = colon > 0 ? raw.slice(0, colon) : here;
    const slug = (colon > 0 ? raw.slice(colon + 1) : raw).trim();
    if (space !== moved.space) return raw;
    const to = moved.map.get(slug);
    return to ? (colon > 0 ? `${space}:${to}` : to) : raw;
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
export function expandMoves(app: App, spaceId: string, moves: PageMove[]): PageMove[] {
  const slugs = all<{ slug: string }>(app.db, "select slug from pages where space_id = ?", spaceId).map((r) => r.slug);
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

/**
 * Move or rename pages (and whole folders). Each page keeps its content and its recorded state
 * of what it cited; its old path is kept as an alias so links, memories and bookmarks that use it
 * still open the page, and `[[links]]` in other pages are rewritten to the new path. One commit.
 */
export function movePages(app: App, spaceId: string, input: PageMove[], opts: { actor?: string; message?: string } = {}) {
  const moves = expandMoves(app, spaceId, input);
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
  const live = new Set(all<{ slug: string }>(app.db, "select slug from pages where space_id = ?", spaceId).map((r) => r.slug));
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
  const oldIds = moves.map((m) => `${spaceId}/${m.from}`);
  const linkers = new Set(all<{ from_id: string }>(app.db, `select distinct from_id from page_links where to_id in (${oldIds.map(() => "?").join(",")})`, ...oldIds).map((r) => r.from_id));
  // 1. Read everything first (a target may be another move's source).
  const read = moves.map((m) => {
    const { meta, body } = parsePage(readFileSync(pageFile(app, spaceId, m.from), "utf8"));
    const was = all<{ source_id: string; hash: string }>(app.db, "select source_id, hash from page_cites where page_id = ?", `${spaceId}/${m.from}`);
    const stored = one<{ created_at: string; first_at: string | null }>(app.db,
      "select p.created_at, s.first_at from pages p left join search_seen s on s.ref = 'page:' || p.id where p.id = ?", `${spaceId}/${m.from}`);
    return { ...m, meta, body, was, anchors: holderAnchors(app, `page:${spaceId}/${m.from}`), createdAt: stored?.created_at, firstAt: stored?.first_at };
  });
  const root = wikiDir(app, spaceId);
  // 2. Old files and index rows out, new files in.
  for (const r of read) {
    rmSync(pageFile(app, spaceId, r.from));
    removeIndex(app, `${spaceId}/${r.from}`);
    // A reused path must get the incoming page's observation, including never having been found.
    run(app.db, "delete from search_seen where ref = ?", `page:${spaceId}/${r.to}`);
  }
  const map = new Map(moves.map((m) => [m.from, m.to]));
  for (const r of read) {
    const aliases = [...new Set([...(r.meta.aliases ?? []), r.from])].filter((a) => a !== r.to && !tos.has(a));
    const meta: PageMeta = { ...r.meta, aliases };
    // A moved page's own links to other moved pages are fixed too.
    const body = rewriteLinks(r.body, spaceId, { space: spaceId, map });
    const file = pageFile(app, spaceId, r.to);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, serializePage(meta, body));
    indexPage(app, spaceId, r.to, meta, body.trim() + "\n", statSync(file).mtime.toISOString(), undefined, r.createdAt);
    if (r.firstAt) run(app.db, "insert into search_seen(ref,space_id,first_at) values(?,?,?)", `page:${spaceId}/${r.to}`, spaceId, r.firstAt);
    // The page did not change, so what it cited was checked as long ago as before the move.
    for (const c of r.was) run(app.db, "update page_cites set hash = ? where page_id = ? and source_id = ?", c.hash, `${spaceId}/${r.to}`, c.source_id);
    inheritAnchors(app, `page:${spaceId}/${r.to}`, r.anchors);
  }
  for (const r of read) pruneEmptyDirs(dirname(pageFile(app, spaceId, r.from)), root);
  // A page's open questions (wiki/questions.ts) go with it.
  for (const m of moves) run(app.db, "update wiki_questions set page = ? where space_id = ? and page = ?", m.to, spaceId, m.from);
  // 3. Other pages that link to a moved page.
  let linksFixed = 0;
  for (const id of linkers) {
    const sp = id.slice(0, id.indexOf("/"));
    const slug0 = id.slice(sp.length + 1);
    const slug = sp === spaceId ? (map.get(slug0) ?? slug0) : slug0;
    const file = pageFile(app, sp, slug);
    if (!existsSync(file)) continue;
    const { meta, body } = parsePage(readFileSync(file, "utf8"));
    const next = rewriteLinks(body, sp, { space: spaceId, map });
    if (next === body) continue;
    writeFileSync(file, serializePage(meta, next));
    indexPage(app, sp, slug, meta, next.trim() + "\n", statSync(file).mtime.toISOString(), { fromId: `${sp}/${slug}` });
    linksFixed++;
  }
  commitLibrary(app.libraryDir, opts.message ?? `${opts.actor ?? "agent"}: move ${moves.length} pages in ${spaceId}`);
  return { moved: moves, linksFixed };
}

/**
 * Old paths that pages lost: before writePage kept `aliases`, rewriting a moved page dropped them,
 * and links and memories pointing at the old path stopped opening it. The library's Git history
 * still has every `aliases:` entry a page file was written with; each page gets back the ones of its
 * own file and, transitively, of the files it used to be, except paths where a page lives now.
 * dryRun only reports.
 */
export function restoreAliases(app: App, spaceId: string, opts: { dryRun?: boolean } = {}) {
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
  const live = new Set(all<{ slug: string }>(app.db, "select slug from pages where space_id = ?", spaceId).map((r) => r.slug));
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
    writeFileSync(file, serializePage(next, body));
    indexPage(app, spaceId, page, next, body.trim() + "\n", statSync(file).mtime.toISOString(), { fromId: `${spaceId}/${page}` });
  }
  if (restored.length && !opts.dryRun) commitLibrary(app.libraryDir, `omem: restore old paths of ${restored.length} pages in ${spaceId}`);
  return { dryRun: !!opts.dryRun, pages: restored.length, aliases: restored.reduce((n, r) => n + r.aliases.length, 0), sample: restored.slice(0, 20) };
}

/**
 * Replace a page's body without re-checking it (a mechanical edit: a section moved out): meta, old
 * paths and the recorded state of what each remaining citation was when written are kept, so a page
 * whose originals changed still says so. `commit: false` leaves the commit to the caller (batches).
 */
export function rewritePageBody(app: App, spaceId: string, slug: string, body: string, opts: { message: string; commit?: boolean }) {
  const file = pageFile(app, spaceId, slug);
  const { meta } = parsePage(readFileSync(file, "utf8"));
  writeFileSync(file, serializePage(meta, body));
  indexPage(app, spaceId, slug, meta, body.trim() + "\n", statSync(file).mtime.toISOString(), { fromId: `${spaceId}/${slug}` });
  if (opts.commit !== false) commitLibrary(app.libraryDir, opts.message);
}

/** The page was checked and still holds: its recorded state of what it cited is brought up to date. Content is untouched. */
export function confirmPage(app: App, spaceId: string, slugInput: string) {
  const slug = resolveSlug(app, spaceId, slugInput);
  if (!slug) throw new HttpError(404, `页面不存在：${spaceId}/${slugInput}`);
  const id = `${spaceId}/${slug}`;
  run(app.db, "update page_cites set hash = (select s.hash from sources s where s.id = page_cites.source_id) where page_id = ? and source_id in (select id from sources)", id);
  // Its anchors too: a passage that had changed is now the one the page vouches for.
  refreshAnchors(app, `page:${id}`);
  const gone = all<{ uri: string }>(app.db, "select distinct s.uri from page_cites c join sources s on s.id = c.source_id where c.page_id = ? and s.deleted_at is not null", id).map((r) => r.uri);
  app.emit({ type: "changed", entity: "page", id, spaceId });
  return { id, deleted: gone };
}

/**
 * Pages whose cited originals changed since they were written, with what changed: a cited passage
 * changed or its source went (citation anchors), or, for citations without an anchor, the source's
 * hash differs. A passage that only moved does not count. Chats that only grew are included (callers
 * leave them out by `kind`).
 */
export function staleDetail(app: App, spaceId: string) {
  const rows = all<{ page_id: string; source_id: string; uri: string; title: string; kind: string; updated_at: string; deleted_at: string | null }>(
    app.db,
    `select distinct c.page_id, c.source_id, s.uri, s.title, s.kind, s.updated_at, s.deleted_at from page_cites c join sources s on s.id = c.source_id
     join pages p on p.id = c.page_id where p.space_id = ? and ${citeStale(true)}`,
    spaceId,
  );
  const by = new Map<string, { slug: string; sources: { id: string; uri: string; title: string; kind: string; updatedAt: string; deleted: boolean }[] }>();
  for (const r of rows) {
    const e = by.get(r.page_id) ?? { slug: r.page_id.slice(spaceId.length + 1), sources: [] };
    e.sources.push({ id: r.source_id, uri: r.uri, title: r.title, kind: r.kind, updatedAt: r.updated_at, deleted: !!r.deleted_at });
    by.set(r.page_id, e);
  }
  return [...by.values()].sort((a, b) => (a.slug < b.slug ? -1 : 1));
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
export function exportWiki(app: App, spaceId: string, outDir: string, opts: { repoRoot?: string } = {}) {
  const space = getSpace(app, spaceId);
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
  const uriOf = new Map(all<{ id: string; uri: string }>(app.db, "select id, uri from sources where space_id = ?", spaceId).map((r) => [r.id, r.uri]));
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
