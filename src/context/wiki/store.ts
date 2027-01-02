import { checkedPage, installMoves, moveText, type Change } from "./pages/move-files.ts";
import { moveIndex, type EditedPage } from "./pages/move-index.ts";
import { pageConflict } from "./pages/revision.ts";
import { needsCaseKind } from "./pages/kind.ts";
import { rewriteLinks } from "./pages/links.ts";
import { seqFlatMap, seqMap } from "../../core/seq.ts";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import YAML from "yaml";
import type { App } from "../../core/app.ts";
import { all, one, run, tx } from "../../core/db.ts";
import { refreshAnchors } from "../sources/links/cite-anchors.ts";
import { entryCite, entryCiteView, ORIGINAL_GONE, type EntryCiteView } from "../sources/shared/cites.ts";
import { commitLibrary, git } from "../../core/git.ts";
import { spaceDir } from "../../core/spaces.ts";
import { HttpError, now } from "../../core/util.ts";
import { type PageMeta, citeStale, checkSlug, wikiDir, pageFile, parsePage, shelvedFile, resolveSlug, aliasesOf, type PageSummary, listPages, savePageEdit } from "./pages/storage.ts";
import { hiddenPrivate } from "../../kernel/identity/visibility/private.ts";
import { audit, can } from "../../kernel/identity/permissions.ts";
import { contentLists } from "../../kernel/modules/content-lists.ts";
import { editableOutline, listSections, sectionsToFollow } from "./outline/sections.ts";
import type { Section } from "./outline/schema.ts";

export { remapPageLines } from "./pages/pull-links.ts";
export { type PageMeta, type Page, APPEND_ONLY, type PageCite, checkSlug, parsePage, serializePage, extractLinks, extractCites, resolveSourceRef, pageBase, writePage, addPageAsks, replacePageAsks, deletePage, resolveSlug, readPage, openPage, pageExists, pageContext, pageAsOf, pagesWrittenAfter, pageVersion, type PageSummary, listPages, syncWiki } from "./pages/storage.ts";

export type NavNode = {
  /** The page this entry opens: a page, or a folder's `index` page. */
  slug?: string;
  title: string;
  /** Set on folders: the path. */
  folder?: string;
  /** 可见目录对应的提纲栏目。 */
  section?: string;
  /** 放在这个目录下面的几类记录，条目仍由各模块按当前用户取。 */
  records?: { folder: string; title?: string }[];
  /** 栏目写了字段或现查的内容，能打开成一页看。 */
  opens?: true;
  /** 里面有字段或者不在目录里列的内容，还没有页面也留着。 */
  keep?: true;
  /** Pages in the folder and below (folder index pages not counted). */
  count?: number;
  /** Of those, pages whose cited originals changed. */
  stale?: number;
  children: NavNode[];
};

export const folderOf = (slug: string) => (slug.includes("/") ? slug.slice(0, slug.lastIndexOf("/")) : "");

/** Top-level folders omem's own roles and code write to by a fixed path: what they are called for a reader. */
export const FOLDER_NAMES: Record<string, string> = { cases: "案例", people: "人物", state: "现状" };
type NavSection = Pick<Section, "id" | "name" | "folder" | "contents" | "fields">;

/** 整类都列的才放进目录，带条件的只在打开这一栏时列。 */
const branch = ({ kind, where }: NonNullable<NavSection["contents"]>[number]) => where ? undefined : contentLists().get(kind)?.tree;

/** 先按可见页面建树。目录提纲决定栏目名和顺序，目录首页仍按原路径打开。无提纲的目录沿用原名和路径顺序。 */
export function buildNav(pages: Pick<PageSummary, "slug" | "title" | "staleSources">[], sections: readonly NavSection[] = [], includeContents = false): NavNode[] {
  const root: NavNode = { title: "", children: [] };
  const folders = new Map<string, NavNode>([["", root]]);
  const folder = (path: string): NavNode => {
    const have = folders.get(path);
    if (have) return have;
    const node: NavNode = { title: Object.hasOwn(FOLDER_NAMES, path) ? FOLDER_NAMES[path] : path.slice(path.lastIndexOf("/") + 1), folder: path, count: 0, stale: 0, children: [] };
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
  // 当前层没有独立栏目时，用第一个子栏目的顺序。重叠的栏目和实时记录各只显示一次。
  const rank = new Map<string, number>(), used = new Set<string>();
  if (includeContents) for (const s of sections) {
    // 还没有页面的栏目也要有位置。前端拿到按人核权的内容后，略去空目录。
    if (s.contents || s.fields) folder(s.folder.replace(/^\/+|\/+$/g, ""));
  }
  for (const [i, s] of sections.entries()) {
    const path = s.folder.replace(/^\/+|\/+$/g, ""), node = folders.get(path);
    if (!path || !node) continue;
    if (!node.section) {
      node.section = s.id;
      node.title = s.name;
      rank.set(path, i);
      if (includeContents && (s.fields || s.contents)) node.opens = true;
      if (includeContents && (s.fields || s.contents?.some(c => !branch(c)))) node.keep = true;
    }
    for (let p = folderOf(path); p; p = folderOf(p)) if (!rank.has(p)) rank.set(p, i);
    for (const c of s.contents ?? []) {
      const at = branch(c);
      if (!at || used.has(at.folder)) continue;
      (node.records ??= []).push(at);
      used.add(at.folder);
    }
  }
  const priority = (node: NavNode) => rank.get(node.folder ?? "") ?? sections.length;
  const order = (n: NavNode) => {
    const pagesFirst = n.children.filter((c) => c.folder === undefined);
    const dirs = n.children.filter((c) => c.folder !== undefined).sort((a, b) =>
      priority(a) - priority(b) || (a.folder! < b.folder! ? -1 : a.folder! > b.folder! ? 1 : 0));
    n.children = [...dirs.filter(d => rank.has(d.folder!)), ...pagesFirst, ...dirs.filter(d => !rank.has(d.folder!))];
    dirs.forEach(order);
  };
  order(root);
  return root.children;
}

export async function wikiNav(app: App, spaceId: string, viewer?: string): Promise<NavNode[]> {
  return buildNav(await listPages(app, spaceId, viewer), listSections(app, spaceId), true);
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
export function organizeNeeds(pages: (Pick<PageSummary, "slug"> & { title?: string })[], sections: Pick<Section, "folder">[] = []) {
  const direct = new Map<string, string[]>();
  const titled = new Set(sections.map(s => s.folder.replace(/^\/+|\/+$/g, "")));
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
    .filter(([f, u]) => !titled.has(f) && !Object.hasOwn(FOLDER_NAMES, f) && !CJK.test(f.slice(f.lastIndexOf("/") + 1)) && u.cjk * 2 > u.n)
    .map(([folder, u]) => ({ folder, count: u.n }))
    .sort((a, b) => (a.folder < b.folder ? -1 : 1));
  return { loose: loose.length >= LOOSE_PAGES ? loose : [], crowded, unnamed };
}

// ------------------------------------------------------------------ moving pages

export { rewriteLinks } from "./pages/links.ts";
export type PageMove = { from: string; to: string };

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
export async function movePages(app: App, spaceId: string, input: PageMove[], opts: {
  actor?: string; userId?: string; message?: string;
  placements?: ReadonlyMap<string, { section: string; revision: string; guide?: boolean }>;
  protectedSlugs?: ReadonlySet<string>;
} = {}) {
  return tx(app.db, async () => {
    const moves = await expandMoves(app, spaceId, input);
    if (!moves.length) throw new HttpError(400, "没有要移动的页面");
    if (moves.length > 300) throw new HttpError(400, `一次最多移动 300 页（这次 ${moves.length} 页），分几次做`);
    const { placements, userId, protectedSlugs } = opts;
    const outline = placements && editableOutline(app, spaceId);
    const map = new Map<string, string>(), tos = new Set<string>();
    const rows = new Map((await all<{ slug: string; hash: string; visibility: string; masked: number }>(app.db,
      `select slug, hash, visibility, exists(select 1 from erasure_items e where e.kind='page' and e.ref=pages.id and e.state in ('rewrite','masked','hidden')) masked
       from pages where space_id = ?`, spaceId)).map(r => [r.slug, r]));
    const live = new Set(rows.keys());
    const hidden = userId ? await hiddenPrivate(app, userId, "page", moves.map(m => spaceId + "/" + m.from)) : new Set();
    for (const m of moves) {
      if (m.from === m.to && !placements) throw new HttpError(400, `${m.from} 已经在这个位置`);
      if (m.from === "index" || m.to === "index") throw new HttpError(400, "index 是空间的首页，不能移动，也不能把别的页面改成 index");
      if (map.has(m.from)) throw new HttpError(400, `${m.from} 出现了两次`);
      if (tos.has(m.to)) throw new HttpError(400, `两个页面要移到同一个位置：${m.to}`);
      if (!rows.has(m.from) || hidden.has(spaceId + "/" + m.from) || !existsSync(pageFile(app, spaceId, m.from)))
        throw new HttpError(404, `页面不存在：${spaceId}/${m.from}`);
      const placement = placements?.get(m.from);
      if (placements && (!placement || placements.size !== moves.length || rows.get(m.from)?.visibility === "private" || rows.get(m.from)?.masked ||
        rows.get(m.from)?.hash !== placement.revision || !outline?.sections.some(s => s.id === placement.section &&
          m.to.startsWith(checkSlug(s.folder) + "/")))) throw pageConflict();
      live.delete(m.from);
      map.set(m.from, m.to);
      tos.add(m.to);
    }
    const aliases = await all<{ alias: string; slug: string }>(app.db, "select alias, slug from page_aliases where space_id=?", spaceId);
    const occupied = new Map(aliases.map(a => [a.alias, a.slug]));
    for (const m of moves) {
      if (live.has(m.to) || (existsSync(pageFile(app, spaceId, m.to)) && !map.has(m.to)) ||
          existsSync(shelvedFile(app, spaceId, m.to)) || (m.from !== m.to && occupied.has(m.to) && (placements || occupied.get(m.to) !== m.from)))
        throw new HttpError(409, `目标已有页面：${m.to}`);
      const parts = m.to.split("/");
      for (let i = 1; i < parts.length; i++) {
        const dir = parts.slice(0, i).join("/");
        if (live.has(dir) || tos.has(dir)) throw new HttpError(409, `${dir} 是一个页面，不能再作为目录放 ${m.to}`);
      }
      if ([...live, ...tos].some((s) => s.startsWith(m.to + "/"))) throw new HttpError(409, `${m.to} 是一个目录，不能作为页面路径`);
    }

    const sections = await sectionsToFollow(app, spaceId, moves, live, input.filter(m => m.from.endsWith("/")).map(m => checkSlug(m.from)), !!placements);
    const changes: Change[] = sections.map(s => ({ ...s, root: dirname(s.file) }));
    const edits: EditedPage[] = [], root = wikiDir(app, spaceId);
    const renamed = new Map(moves.filter(m => m.from !== m.to).map(m => [m.from, m.to]));
    const targets = new Map(renamed);
    // 历史上多份文件可能声明过同一别名。跟随移动前实际能打开的目标，不能按本次移动顺序改派。
    const active = new Map<string, Set<string>>();
    for (const { alias, slug } of aliases) if (!rows.has(alias) && renamed.has(slug)) {
      targets.set(alias, renamed.get(slug)!);
      if (!active.has(slug)) active.set(slug, new Set());
      active.get(slug)!.add(alias);
    }
    const sources = new Map(moves.map(m => [m.from, checkedPage(app, spaceId, m.from, rows.get(m.from)!.hash)]));
    for (const { from, to } of moves) {
      const source = sources.get(from)!, placement = placements?.get(from);
      const meta: PageMeta = { ...source.meta };
      if (placement && meta.visibility === "private") throw pageConflict();
      if (placement?.guide) {
        // 旧导读可能按专题命名。只借栏目确定新位置，不按普通页改它的栏目和类型。
        if (meta.kind !== "index" && (!from.endsWith("/index") || !to.endsWith("/index")))
          throw new HttpError(409, "移动目录导读必须保留原来的导读类型");
      } else if (placement && meta.section !== placement.section) {
        meta.section = placement.section;
      }
      if (placement && !placement.guide && outline?.sections.some(s => s.id === placement.section && s.kind === "case")
          && needsCaseKind(spaceId, from, to, meta.kind)) meta.kind = "case";
      if (from !== to) {
        const owned = active.get(from);
        const prior = aliasesOf(meta).filter(a => owned?.has(a));
        meta.aliases = [...new Set([...prior, ...owned ?? [], from])].filter(a => !tos.has(a) && !live.has(a));
        if (!meta.aliases.length) delete meta.aliases;
      }
      const body = rewriteLinks(source.body, spaceId, { space: spaceId, map: targets, from, to });
      const text = moveText(source, meta, body);
      if (from === to && text === source.before.text) continue;
      if (protectedSlugs?.has(from)) throw new HttpError(409, "页面有待审的整合稿，请先处理提议");
      if (!tos.has(from)) changes.push({ file: source.file, before: source.before, text: null, root });
      changes.push({ file: pageFile(app, spaceId, to), before: sources.get(to)?.before ?? null, text, root });
      edits.push({ space: spaceId, from, to, text, hash: rows.get(from)!.hash });
    }

    type Linker = { id: string; space_id: string; slug: string; hash: string; body: string; visibility: string; masked: number };
    const ids = [...targets.keys()].map(slug => spaceId + "/" + slug);
    const linkers = ids.length ? await all<Linker>(app.db, `select id,space_id,slug,hash,body,visibility,
      exists(select 1 from erasure_items e where e.kind='page' and e.ref=pages.id and e.state in ('rewrite','masked','hidden')) masked from pages
      where id in (select from_id from page_links where to_id in (${ids.map(() => "?").join(",")}))`, ...ids) : [];
    const unchanged: Linker[] = [];
    let linksFixed = 0;
    for (const row of linkers) {
      const { slug, space_id: sp } = row;
      if (sp === spaceId && map.has(slug)) continue;
      const next = rewriteLinks(row.body, sp, { space: spaceId, map: targets, from: slug });
      if (next === row.body) { unchanged.push(row); continue; }
      if (row.visibility === "private" || row.masked || sp === spaceId && protectedSlugs?.has(slug) ||
        sp !== spaceId && (placements || userId && !await can(app, userId, "wiki.write", sp))) {
        // 不改越权页，旧路径由别名承接。交换路径时原址另有其主，不能让旧链指向别人。
        const reused = new Map([...renamed].filter(([from]) => tos.has(from)));
        if (reused.size && rewriteLinks(row.body, sp, { space: spaceId, map: reused, from: slug }) !== row.body)
          throw new HttpError(409, "有无法改写的链接仍指向旧位置，不能复用路径");
        unchanged.push(row);
        continue;
      }
      const page = checkedPage(app, sp, slug, row.hash);
      const text = moveText(page, page.meta, rewriteLinks(page.body, sp, { space: spaceId, map: targets, from: slug }));
      changes.push({ file: page.file, before: page.before, text, root: wikiDir(app, sp) });
      edits.push({ space: sp, from: slug, to: slug, hash: row.hash, text });
      linksFixed++;
    }
    const folders = sections.filter(f => f.from !== f.to);
    const followed = sections.map(f => f.from !== f.to ? `栏目「${f.name}」的目录跟着改成 ${f.to}/` : `更新栏目「${f.name}」的样张路径`).join("，");
    await moveIndex(app, spaceId, edits, unchanged);
    if (outline) editableOutline(app, spaceId, outline.base);
    const verify = installMoves(app, changes, [opts.message ?? `${opts.actor ?? "agent"}: move ${moves.length} pages in ${spaceId}`, followed].filter(Boolean).join("；"));
    const installed = placements && editableOutline(app, spaceId);
    if (sections.length) {
      await audit(app, userId ?? opts.actor ?? "agent", "wiki.outline", spaceId, { sections: sections.map(f => f.id), why: followed });
      await app.emit({ type: "changed", entity: "space", id: spaceId });
    }
    for (const p of edits) await app.emit({ type: "changed", entity: "page", id: p.space + "/" + p.to, spaceId: p.space });
    verify();
    if (installed) editableOutline(app, spaceId, installed.base);
    return { moved: moves, linksFixed, sections: folders.map(({ id, name, from, to }) => ({ id, name, from, to })) };
  });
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
  commitLibrary(app.libraryDir, `user: update ${spaceId}/SPACE.md`, [relative(app.libraryDir, file)]);
}

export function appendLog(app: App, spaceId: string, line: string) {
  const file = join(spaceDir(app, spaceId), "log.md");
  mkdirSync(dirname(file), { recursive: true });
  const prev = existsSync(file) ? readFileSync(file, "utf8") : "# 整理日志\n\n";
  writeFileSync(file, prev + `- ${now().slice(0, 16).replace("T", " ")} ${line}\n`);
}

export { exportWiki, type WikiExportOptions } from "./pages/export.ts";
