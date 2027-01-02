import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import YAML from "yaml";
import type { App } from "../../../core/app.ts";
import { all, one, run, tx, dbTurn, withinTx } from "../../../core/db.ts";
import { canonicalSourceId } from "../../sources/links/duplicates.ts";
import { APPEND_ONLY } from "../../sources/links/anchor.ts";
import { anchorHolder, dropHolder, refreshAnchors } from "../../sources/links/cite-anchors.ts";
import { entryCite, entryCiteView, type EntryCiteView } from "../../sources/shared/cites.ts";
import { commitLibrary, fileAt, fileDiff, fileHistory } from "../../../core/git.ts";
import { mergedPage, spaceDir } from "../../../core/spaces.ts";
import { HttpError, now, sha256 } from "../../../core/util.ts";
import { cleanAsks } from "../../search/asks.ts";
import { terms } from "../../search/tokenize.ts";
import { textIndex } from "../../search/text-index.ts";
import { forgetPageVectors } from "../../search/vectors/page-vectors.ts";
import { pageOrigin } from "../origin.ts";
import { isWikiKnowledgePage } from "./kind.ts";
import { isHiddenPrivate, privateFilter, seesPrivateIn, writtenPrivate } from "../../../kernel/identity/visibility/private.ts";
import { liveId } from "../../../kernel/peers/live-citations.ts";
import { can, requirePerm } from "../../../kernel/identity/permissions.ts";
import { spacesWithCapabilityFor } from "../../../kernel/identity/visibility/readers.ts";
import { sourceVisible } from "../../../kernel/identity/visibility.ts";
import { excerptText } from "../../shared/addresses/visibility.ts";
import { addressOf } from "../../shared/addresses/address.ts";
import { bindSourceAddress, movedSource, sourceAt } from "../../shared/addresses/source.ts";
import { evidenceText, extractCites, extractLinks, publishedText } from "./links.ts";
import type { OldLinks } from "../planning/old-links.ts";
import { installPage, pageConflict, requireRevision, snapshot } from "./revision.ts";

export type PageMeta = {
  title: string;
  summary?: string;
  /** guide | concept | howto | reference | topic | person | project | index */
  kind?: string;
  order?: number;
  /** 目录提纲里的栏目 id（wiki/outline/）。 */
  section?: string;
  /** 所用栏目模板与小节映射的修订。确认事实另看独立核查。 */
  mappingRevision?: string;
  tags?: string[];
  /** Questions a reader might ask; independent of former paths in aliases. */
  asks?: string[];
  updated?: string;
  /** Paths the page used to have (set when it is moved), so old links still open it. */
  aliases?: string[];
  /** 仅私下 (src/kernel/identity/visibility/private.ts), and whose hand set the range when it does not just follow what the page cites. */
  visibility?: "private";
  visibility_by?: string;
  [key: string]: unknown;
};
export type Page = { id: string; spaceId: string; slug: string; meta: PageMeta; body: string; updatedAt: string; revision?: string };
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
export const citeStale = (grew: boolean) => `(s.deleted_at is not null
  or exists(${ANCHOR_OF} and a.state in ('changed','gone'))
  or (s.hash != c.hash${grew ? "" : ` and s.kind not in (${APPEND_ONLY_SQL})`} and not exists(${ANCHOR_OF})))`;

/**
 * `stale`: changed since the page was written (an original that only grew is `grew` instead). A share
 * entry's citation (sources/shared/cites.ts) has the entry's id as `sourceId` and `entry`: its state for
 * this viewer (`hidden`: shown by id only), `note` why it no longer stands.
 */
export type PageCite = { sourceId: string; uri: string; title: string; lineStart: number | null; lineEnd: number | null; stale: boolean; grew?: boolean; deleted: boolean; entry?: EntryCiteView["state"]; note?: string };

const SLUG = /^[\p{L}\p{N}][\p{L}\p{N}._\-/]*$/u;

/** What a page path may hold, as the tools say it when they turn one down. */
export const SLUG_RULE = "只能用文字、数字和 . _ -，用 / 分目录，不能有空格和 + 这类符号";

/** The path a page is kept under, or null when it cannot be one. */
export function validSlug(slug: string) {
  const clean = slug.replace(/\.md$/, "").replace(/^\/+|\/+$/g, "");
  return SLUG.test(clean) && !clean.split("/").some((p) => p === ".." || p === "." || !p) ? clean : null;
}

export function checkSlug(slug: string) {
  const clean = validSlug(slug);
  if (!clean) throw new HttpError(400, `页面路径不合法：${slug}（${SLUG_RULE}）`);
  return clean;
}

export const wikiDir = (app: App, spaceId: string) => join(spaceDir(app, spaceId), "wiki");
export const pageFile = (app: App, spaceId: string, slug: string) => join(wikiDir(app, spaceId), `${slug}.md`);
export const shelvedFile = (app: App, spaceId: string, slug: string) => join(spaceDir(app, spaceId), "shelved", `${slug}.md`);

export type Stamp = { at: string; by: string; why: string };

export async function readShelved(app: App, user: string, space: string, slug: string) {
  const file = shelvedFile(app, space, slug);
  if (!existsSync(file)) return null;
  const raw = readFileSync(file, "utf8");
  const { meta: { shelved: at, shelvedBy: by, shelvedWhy: why, ...meta }, body } = parsePage(raw);
  if (meta.visibility === "private" && !await seesPrivateIn(app, user, space)) return null;
  return { raw, meta, body, shelved: { at, by, why } as Stamp };
}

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

export { extractCites, extractLinks } from "./links.ts";

/** What a page's text rests on, as references: the sources and memories it cites. */
export const pageRefs = (body: string) => [...extractCites(body).map((c) => `src:${c.ref}`), ...[...body.matchAll(/\bmem:[A-Za-z0-9_-]+/g)].map((m) => m[0])];

/**
 * A citation's original: an id (a merged copy's gives the one kept), a share entry (`entryId` kept: the
 * original's hash and lines, the entry's id for who may read it), or a path in this space, then anywhere.
 */
export async function resolveSourceRef(app: App, spaceId: string, ref: string, localOnly = false): Promise<{ id: string; hash: string; entryId?: string } | null> {
  if (liveId(ref)) return { id: ref, hash: "" };
  const address = addressOf(ref);
  if (ref.startsWith("omem:") && !address) return null;
  const key = address ? await sourceAt(app, address) : ref;
  if (!key) return null;
  const byId = await one<{ id: string; hash: string; space_id: string }>(app.db,
    "select id, hash, space_id from sources where id = ?", await canonicalSourceId(app, key));
  if (byId) {
    if (address && byId.space_id !== address.space && await movedSource(app, address) !== byId.id) return null;
    return { id: byId.id, hash: byId.hash };
  }
  const entry = await entryCite(app, key);
  if (entry) return entry.original && (!address || entry.entry.spaceId === address.space)
    ? { id: entry.original.id, hash: entry.original.hash, entryId: entry.entry.id } : null;
  if (address) return null;
  const local = await one<{ id: string; hash: string }>(app.db, "select id, hash from sources where space_id = ? and uri = ?", spaceId, ref);
  if (local || localOnly) return local ?? null;
  return await one<{ id: string; hash: string }>(app.db, "select id, hash from sources where uri = ? order by updated_at desc", ref) ?? null;
}

/** A link's target as a page id: a page that moved is linked through its new path. */
async function linkTarget(app: App, spaceId: string, to: string) {
  const id = to.includes(":") ? to.replace(":", "/") : `${spaceId}/${to}`;
  if (await one(app.db, "select 1 from pages where id = ?", id)) return id;
  const sp = id.slice(0, id.indexOf("/"));
  const path = id.slice(sp.length + 1);
  const a = await one<{ slug: string }>(app.db, "select slug from page_aliases where space_id = ? and alias = ?", sp, path);
  if (a) return `${sp}/${a.slug}`;
  const moved = sp !== spaceId && await mergedPage(app, sp, path);
  if (!moved) return id;
  return `${moved.space}/${await resolveSlug(app, moved.space, moved.slug) ?? moved.slug}`;
}

export async function indexPageLinks(app: App, id: string, spaceId: string, body: string) {
  await run(app.db, "delete from page_links where from_id = ?", id);
  for (const to of extractLinks(body, { space: spaceId, slug: id.slice(spaceId.length + 1) })) await run(app.db, "insert or ignore into page_links(from_id,to_id) values(?,?)", id, await linkTarget(app, spaceId, to));
}

export async function indexPageText(app: App, id: string, slug: string, meta: PageMeta, body: string) {
  await (await textIndex(app)).put("page", [{ id, spaceId: id.slice(0, id.indexOf("/")), titleTerms: terms(`${meta.title} ${meta.summary ?? ""} ${slug} ${(meta.asks ?? []).join(" ")}`), bodyTerms: terms(excerptText(body)) }]);
}

/** One citation's key: an original cited through two entries, or directly and through an entry, is two. */
export const citeKey = (sourceId: string, entryId: string | null | undefined) => `${sourceId}\n${entryId ?? ""}`;

/**
 * `keep`: a re-save that is not a re-check (a move, a rewritten link) keeps the original's recorded state
 * of what each citation was when written. A share entry's citation keeps the original's id and hash and
 * the entry's id beside it (`entry_id`; null for an original cited directly).
 */
export async function indexPage(app: App, spaceId: string, slug: string, meta: PageMeta, body: string, mtime: string, keep?: { fromId: string }, createdAt?: string) {
  const id = `${spaceId}/${slug}`;
  const hash = sha256(serializePage(meta, body));
  const existing = await one<{ hash: string }>(app.db, "select hash from pages where id = ?", id);
  if (existing?.hash === hash) return false;
  await withinTx(app.db, async () => {
    const cites = extractCites(body);
    // 改别名或链接时，材料可能已改名。引用和行号都没变就沿用原记录，避免按旧路径重新查找时丢失引用。
    const prior = keep?.fromId === id ? await one<{ body: string }>(app.db, "select body from pages where id = ?", id) : undefined;
    const sameCites = prior && JSON.stringify(extractCites(prior.body)) === JSON.stringify(cites);
    await run(
      app.db,
      `insert into pages(id,space_id,slug,title,summary,kind,body,hash,updated_at,asks,created_at,visibility,visibility_by) values(?,?,?,?,?,?,?,?,?,?,?,?,?)
       on conflict(id) do update set title=excluded.title, summary=excluded.summary, kind=excluded.kind, body=excluded.body, hash=excluded.hash, updated_at=excluded.updated_at, asks=excluded.asks,
         visibility=excluded.visibility, visibility_by=excluded.visibility_by`,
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
      meta.visibility === "private" ? "private" : "space",
      meta.visibility_by ?? null,
    );
    await indexPageText(app, id, slug, meta, body);
    await run(app.db, "delete from page_aliases where space_id = ? and slug = ?", spaceId, slug);
    // 旧稿可能还写着已归另一页的别名。重建索引、改正文都不能把仍然生效的书签抢回来。
    for (const a of aliasesOf(meta)) if (a !== slug) {
      if (await one(app.db, "select 1 from page_aliases where space_id=? and alias=?", spaceId, a)) continue;
      await run(app.db, "insert into page_aliases(space_id,alias,slug) values(?,?,?)", spaceId, a, slug);
    }
    // 新旧别名都生效后再解释本页的链接。
    await indexPageLinks(app, id, spaceId, body);
    if (!sameCites) {
      const was = new Map(keep ? (await all<{ source_id: string; entry_id: string | null; hash: string }>(app.db, "select source_id, entry_id, hash from page_cites where page_id = ?", keep.fromId)).map((r) => [citeKey(r.source_id, r.entry_id), r.hash]) : []);
      await run(app.db, "delete from page_cites where page_id = ?", id);
      for (const c of cites) {
        const s = await resolveSourceRef(app, spaceId, c.ref);
        const address = addressOf(c.ref);
        if (s && address) await bindSourceAddress(app, address, s.entryId ?? s.id);
        if (s) await run(app.db, "insert into page_cites(page_id,source_id,line_start,line_end,hash,entry_id) values(?,?,?,?,?,?)", id, s.id, c.lineStart, c.lineEnd, was.get(citeKey(s.id, s.entryId)) ?? s.hash, s.entryId ?? null);
      }
    }
    // A save that is a re-check (written, edited) counts what it cites as it is now, as page_cites does above.
    if (keep) await anchorHolder(app, `page:${id}`);
    else await refreshAnchors(app, `page:${id}`);
  });
  await app.emit({ type: "changed", entity: "page", id, spaceId });
  return true;
}

/** 移动链接和改别名只更新页面文件和索引，沿用原有的引用核对结果。 */
export async function savePageEdit(app: App, spaceId: string, slug: string, meta: PageMeta, body: string, createdAt?: string,
  stage?: (file: string, contents: string) => Promise<void>) {
  const file = pageFile(app, spaceId, slug), text = serializePage(meta, body);
  if (stage) await stage(file, text);
  else writeFileSync(file, text);
  const mtime = stage ? new Date() : statSync(file).mtime;
  await indexPage(app, spaceId, slug, meta, body.trim() + "\n", mtime.toISOString(), { fromId: `${spaceId}/${slug}` }, createdAt);
}

/** 并成别名后原件仍在，保留它的引用哈希和锚，撤销时沿用。 */
export async function archivePageIndex(app: App, id: string) {
  await (await textIndex(app)).remove("page", [id]);
  await run(app.db, "delete from pages where id = ?", id);
  await forgetPageVectors(app, id);
  await run(app.db, "delete from page_links where from_id = ?", id);
  const sp = id.slice(0, id.indexOf("/"));
  await run(app.db, "delete from page_aliases where space_id = ? and slug = ?", sp, id.slice(sp.length + 1));
}

export async function removeIndex(app: App, id: string) {
  await archivePageIndex(app, id);
  await run(app.db, "delete from page_cites where page_id = ?", id);
  await dropHolder(app, `page:${id}`);
}

/** The current physical file. An old alias is never a blank path for a new page. */
export function pageBase(app: App, space: string, path: string) {
  const slug = checkSlug(path);
  return snapshot(pageFile(app, space, slug), `${space}/${slug}`)?.revision ?? null;
}

type WritePageOptions = {
  actor?: string; message?: string; commit?: boolean; replaceAsks?: boolean; runId?: string | null;
  /** Omitted only for creation. A version is not a permission grant. */
  base?: string | null; userId?: string; readers?: readonly string[]; spaces?: string[] | null; old?: OldLinks;
  /** 在文件现在这一版上改了几处：没动过的链接和页头照原样留着。整页重写时都换成现在的写法。 */
  edited?: boolean;
};

export async function writePage(
  app: App, spaceId: string, slugInput: string, input: { meta: PageMeta; body: string }, opts: WritePageOptions = {},
): Promise<Page> {
  const slug = checkSlug(slugInput), id = `${spaceId}/${slug}`, file = pageFile(app, spaceId, slug);
  return dbTurn(async () => {
    const prior = snapshot(file, id);
    requireRevision(prior, opts.base);
    if (!prior && (existsSync(shelvedFile(app, spaceId, slug)) || await resolveSlug(app, spaceId, slug) ||
      await mergedPage(app, spaceId, slug) || await one(app.db, "select 1 from pages where id=?", id))) throw pageConflict();
    const was = prior && parsePage(prior.text), before: PageMeta = was ? was.meta : { title: input.meta.title };
    let receipt: { at: string; actor: string; origin: string | null } | undefined;
    // Who wrote this version: an agent's run or the owner (a page mirrored from another node is neither).
    let createdAt: string | undefined;
    if (opts.actor !== "peer") {
      const at = now();
      const actor = opts.actor === "user" ? "user" : "agent";
      const origin = actor === "agent" && opts.runId && isWikiKnowledgePage(spaceId, slug, input.meta.kind)
        ? await pageOrigin(app, opts.runId, spaceId, slug) : null;
      // 有来由的知识页用建页时间认出第一笔写入，改写时索引保留原建页时间。
      if (origin) createdAt = at;
      receipt = { at, actor, origin };
    }
    const audience = opts.userId ? { readers: opts.readers ?? [opts.userId], spaces: opts.spaces, old: opts.old } : undefined;
    const recheck = opts.old?.size ? await import("../planning/old-evidence.ts") : undefined;
    const evidence = await evidenceText(app, input.body, audience);
    const body = audience ? await publishedText(app, { space: spaceId, slug }, evidence, audience, opts.edited ? was?.body : undefined) : input.body;
    // Its range too: the person's own choice, else 仅私下 while any of what it cites is.
    const range = before.visibility_by ? { visibility: before.visibility, visibility_by: before.visibility_by }
      : { visibility: await writtenPrivate(app, spaceId, pageRefs(evidence), opts.runId) ? "private" as const : undefined };
    const asks = cleanAsks([...(opts.replaceAsks ? [] : before.asks ?? []), ...(input.meta.asks ?? [])], input.meta.title, 8);
    const aliases = [...new Set([...aliasesOf(before), ...aliasesOf(input.meta)])].filter((a) => a !== slug);
    const meta = { ...(opts.edited ? before : {}), ...input.meta, asks: asks.length || before.asks || (input.meta.asks && !opts.edited) ? asks : undefined, ...(aliases.length ? { aliases } : {}), section: input.meta.section ?? before.section, ...range, updated: now().slice(0, 10) };
    delete meta.mappingRevision;
    const outline = meta.section && opts.actor !== "peer" ? await import("../outline/inspection.ts") : undefined;
    mkdirSync(dirname(file), { recursive: true });
    let written: string | undefined;
    try {
      await tx(app.db, async () => {
        if (opts.userId) {
          await requirePerm(app, opts.userId, "wiki.write", spaceId);
          if (prior && await isHiddenPrivate(app, opts.userId, "page", id)) throw new HttpError(404, "页面不存在或不可编辑");
        }
        // 交稿和实际落盘之间可能撤回了分享，或新增了看不到原件的读者。
        if (recheck && opts.old) {
          const current = prior && opts.userId && opts.runId && audience && await recheck.oldLinks(app, opts.runId, opts.userId,
            { id, spaceId, slug, ...parsePage(prior.text), updatedAt: prior.updatedAt }, audience.readers, opts.spaces ?? null);
          if (!current || [...opts.old].some(([key, link]) => current.get(key)?.id !== link.id || current.get(key)?.href !== link.href))
            throw new HttpError(409, "原页依据的可读范围已变化，请重读页面后再提交");
        }
        if (receipt) await run(app.db, "insert into page_writes(space_id, slug, at, actor, run_id, origin) values(?,?,?,?,?,?)",
          spaceId, slug, receipt.at, receipt.actor, opts.runId ?? null, receipt.origin);
        if (outline && meta.section) {
          const oldBody = was && before.section === meta.section ? await evidenceText(app, was.body) : undefined;
          const stamp = await outline.checkSectionWrite(app, spaceId, slug, meta.kind, meta.section, evidence, oldBody, opts.userId);
          if (stamp) meta.mappingRevision = stamp;
        }
        const saved = installPage(file, id, prior, serializePage(meta, body));
        written = saved.revision;
        // 改别的小节不重新确认旧行段。换了引用会建新锚点，原行段仍要由 confirm_page 明确核对。
        const keep = prior && meta.mappingRevision ? { fromId: id } : undefined;
        await indexPage(app, spaceId, slug, meta, body.trim() + "\n", now(), keep, createdAt);
        requireRevision(snapshot(file, id), written);
      });
    } catch (e) {
      // Roll back only our own installation. A manual edit during indexing belongs to its author.
      const current = written && snapshot(file, id);
      if (current && current.revision === written) {
        if (prior) installPage(file, id, current, prior.text);
        else rmSync(file);
      }
      throw e;
    }
    if (opts.commit !== false) commitLibrary(app.libraryDir, opts.message ?? `${opts.actor ?? "agent"}: update ${spaceId}/${slug}`, [relative(app.libraryDir, file)]);
    return readPage(app, spaceId, slug);
  });
}

/** Append retrieval metadata without certifying the page's existing citations again. */
export async function addPageAsks(app: App, spaceId: string, slug: string, asks: string[], reason?: string) {
  const page = await readPage(app, spaceId, slug);
  const next = await replacePageAsks(app, spaceId, page.slug, [...(page.meta.asks ?? []), ...asks], `agent: add asks ${page.id}${reason ? ` — ${reason}` : ""}`, page.revision);
  return { page: next, changed: JSON.stringify(next.meta.asks ?? []) !== JSON.stringify(page.meta.asks ?? []) };
}

/** Replace retrieval metadata while keeping the page's writing and citation state. */
export async function replacePageAsks(app: App, spaceId: string, slug: string, asks: string[], message?: string, base?: string) {
  return dbTurn(() => replaceCurrentAsks(app, spaceId, slug, asks, message, base));
}

async function replaceCurrentAsks(app: App, spaceId: string, slug: string, asks: string[], message?: string, base?: string) {
  const page = await readPage(app, spaceId, slug);
  if (base && base !== page.revision) throw pageConflict();
  const meta = { ...page.meta, asks: cleanAsks(asks, page.meta.title, 8) };
  if (JSON.stringify(meta.asks) === JSON.stringify(page.meta.asks ?? [])) return page;
  writeFileSync(pageFile(app, spaceId, page.slug), serializePage(meta, page.body));
  await tx(app.db, async () => {
    await run(app.db, "update pages set asks=?, hash=case when hash=? then ? else hash end where id=?",
      JSON.stringify(meta.asks), sha256(serializePage(page.meta, page.body)), sha256(serializePage(meta, page.body)), page.id);
    await indexPageText(app, page.id, page.slug, meta, page.body);
  });
  commitLibrary(app.libraryDir, message ?? `user: 改问法 ${page.id}`, [relative(app.libraryDir, pageFile(app, spaceId, page.slug))]);
  await app.emit({ type: "changed", entity: "page", id: page.id, spaceId });
  return readPage(app, spaceId, page.slug);
}

export async function deletePage(app: App, spaceId: string, slugInput: string, actor = "user") {
  const slug = checkSlug(slugInput);
  const file = pageFile(app, spaceId, slug);
  if (existsSync(file)) rmSync(file);
  await removeIndex(app, `${spaceId}/${slug}`);
  commitLibrary(app.libraryDir, `${actor}: delete ${spaceId}/${slug}`, [relative(app.libraryDir, file)]);
  await app.emit({ type: "changed", entity: "page", id: `${spaceId}/${slug}`, spaceId });
}

/** The page's current path: itself, or where it moved to (following old paths); null when no such page. */
export async function resolveSlug(app: App, spaceId: string, slugInput: string): Promise<string | null> {
  let slug = checkSlug(slugInput);
  for (let i = 0; i < 6; i++) {
    if (existsSync(pageFile(app, spaceId, slug))) return slug;
    const a = await one<{ slug: string }>(app.db, "select slug from page_aliases where space_id = ? and alias = ?", spaceId, slug);
    if (!a || a.slug === slug) return null;
    slug = a.slug;
  }
  return null;
}

/** Reads a page; a path the page used to have opens it at its new path (`slug` in the result is the current one). */
export async function readPage(app: App, spaceId: string, slugInput: string): Promise<Page> {
  const asked = checkSlug(slugInput);
  const resolved = await resolveSlug(app, spaceId, asked);
  if (!resolved) {
    const moved = await mergedPage(app, spaceId, asked);
    if (moved) return readPage(app, moved.space, moved.slug);
  }
  const slug = resolved ?? asked;
  const file = pageFile(app, spaceId, slug);
  const current = snapshot(file, `${spaceId}/${slug}`);
  if (!current) throw new HttpError(404, `页面不存在：${spaceId}/${asked}`);
  const { meta, body } = parsePage(current.text);
  return { id: `${spaceId}/${slug}`, spaceId, slug, meta, body, updatedAt: current.updatedAt, revision: current.revision };
}

/** The page as `viewer` opens it by name; one kept from them (仅私下) is as missing as one that never was. */
export async function openPage(app: App, viewer: string, spaceId: string, slug: string): Promise<Page> {
  const page = await readPage(app, spaceId, slug);
  if (await isHiddenPrivate(app, viewer, "page", page.id)) throw new HttpError(404, `页面不存在：${spaceId}/${checkSlug(slug)}`);
  return page;
}

export function pageExists(app: App, spaceId: string, slug: string) {
  return existsSync(pageFile(app, spaceId, slug));
}

export async function pageBacklinks(app: App, ids: string[], viewer?: string) {
  const own = viewer ? await privateFilter(app, viewer, "p") : { sql: "1=1", params: [] };
  const rows = await all<{ to_id: string; id: string; title: string; space_id: string; slug: string }>(
    app.db,
    `select l.to_id, p.id, p.title, p.space_id, p.slug from page_links l join pages p on p.id = l.from_id
     where l.to_id in (${ids.map(() => "?").join(",")}) and ${own.sql} order by p.title`,
    ...ids, ...own.params,
  );
  const allowed = viewer ? await spacesWithCapabilityFor(app, [viewer], "wiki.view") : null;
  return allowed ? rows.filter(r => allowed.includes(r.space_id)) : rows;
}

/**
 * What a page links to and stands on. `history` (the page's versions) is a synchronous `git log` on the
 * library, a second or so on a large one: only the page view asks for it, not the tools that read and
 * write pages all day. A share entry's citation is shown as `viewer` may see the entry (none: by id only),
 * within `scope` when a run's spaces are given.
 */
export async function pageContext(app: App, spaceId: string, slugInput: string, opts: { history?: boolean; viewer?: string; scope?: string[] | null; readers?: readonly string[] } = {}) {
  const slug = await resolveSlug(app, spaceId, slugInput) ?? slugInput;
  const id = `${spaceId}/${slug}`;
  const readers = opts.readers ?? (opts.viewer ? [opts.viewer] : []);
  const allowed = readers.length > 1 ? await spacesWithCapabilityFor(app, readers, "wiki.view") : null;
  const backlinks = (await pageBacklinks(app, [id], opts.viewer)).filter(b =>
    (!allowed || allowed.includes(b.space_id)) && (!opts.scope || opts.scope.includes(b.space_id)));
  const cites = await all<{ source_id: string; entry_id: string | null; space_id: string; uri: string; title: string; kind: string; line_start: number | null; line_end: number | null; hash: string; cur: string; deleted_at: string | null; stale: number }>(
    app.db,
    `select c.source_id, c.entry_id, s.space_id, s.uri, s.title, s.kind, c.line_start, c.line_end, c.hash, s.hash cur, s.deleted_at, case when ${citeStale(true)} then 1 else 0 end stale
     from page_cites c left join sources s on s.id = c.source_id where c.page_id = ? and (s.id is not null or c.source_id like 'fed_%')`,
    id,
  );
  const sources = new Map<string, PageCite>();
  for (const c of cites) {
    // A share entry's citations are listed by the entry, apart from the original's own and other entries'.
    const key = c.entry_id ?? c.source_id;
    const had = sources.get(key);
    // A source is stale for the page when any of its citations is (see citeStale); a chat that only grew is `grew`.
    const grew = !!c.stale && !c.deleted_at && APPEND_ONLY.has(c.kind), stale = !!c.stale && !grew;
    if (had) {
      if (had.entry === undefined || had.entry === "active") had.stale ||= stale;
      continue;
    }
    if (liveId(c.source_id)) sources.set(key, { sourceId: c.source_id, uri: "在线引用", title: "在线引用 · 打开时核对权限", lineStart: c.line_start, lineEnd: c.line_end, stale: false, deleted: false });
    else if (c.entry_id) sources.set(key, await entryCited(app, c.entry_id, opts, { lineStart: c.line_start, lineEnd: c.line_end, stale, grew }));
    else {
      let show = !opts.scope || opts.scope.includes(c.space_id);
      for (const reader of readers) if (show && await sourceVisible(app, reader, c.source_id) !== true) show = false;
      if (show) sources.set(key, { sourceId: c.source_id, uri: c.uri, title: c.title, lineStart: c.line_start, lineEnd: c.line_end, stale, ...(grew ? { grew } : {}), deleted: !!c.deleted_at });
    }
  }
  const hidden = opts.history ? await versionsHiddenUntil(app, id) : 0;
  const missing: string[] = [];
  for (const { to_id: to } of await all<{ to_id: string }>(app.db, "select l.to_id from page_links l left join pages p on p.id=l.to_id where l.from_id=? and p.id is null", id)) {
    const slash = to.indexOf("/"), space = to.slice(0, slash), path = to.slice(slash + 1);
    if (opts.scope && !opts.scope.includes(space) || allowed && !allowed.includes(space) ||
      opts.viewer && !await can(app, opts.viewer, "wiki.view", space)) continue;
    if (!validSlug(to) || !existsSync(shelvedFile(app, space, path)) ||
      opts.viewer && !await readShelved(app, opts.viewer, space, path)) missing.push(to);
  }
  return {
    backlinks: backlinks.map((b) => ({ spaceId: b.space_id, slug: b.slug, title: b.title })),
    sources: [...sources.values()],
    missingLinks: missing,
    history: opts.history ? fileHistory(app.libraryDir, relative(app.libraryDir, pageFile(app, spaceId, slug)).split(sep).join("/"), 30).filter((c) => Date.parse(c.at) > hidden) : [],
  };
}

/**
 * One share entry's citation as the viewer may see it (sources/shared/cites.ts): its title, path and
 * whether its original changed only while it stands and they may read it; revoked or the original
 * deleted, said so; anything else by its id only.
 */
async function entryCited(app: App, entryId: string, who: { viewer?: string; scope?: string[] | null }, at: { lineStart: number | null; lineEnd: number | null; stale: boolean; grew: boolean }): Promise<PageCite> {
  const c = await entryCite(app, entryId);
  const v = c && (!who.scope || who.scope.includes(c.entry.spaceId)) ? await entryCiteView(app, who.viewer, c) : { state: "hidden" as const, title: "", uri: "" };
  const shown = { sourceId: entryId, uri: v.uri, title: v.title, lineStart: at.lineStart, lineEnd: at.lineEnd, entry: v.state, ...(v.note ? { note: v.note } : {}) };
  if (v.state === "active") return { ...shown, stale: at.stale, ...(at.grew ? { grew: true } : {}), deleted: false };
  return { ...shown, stale: v.state === "gone", deleted: v.state === "gone" };
}

/**
 * The moment up to which a page's saved versions are not given out: some of what they say was deleted on purpose since
 * (src/context/erasure/). They stay in the library's Git history, which is cleaned apart.
 */
async function versionsHiddenUntil(app: App, pageId: string): Promise<number> {
  return Date.parse((await one<{ at: string | null }>(app.db, `select max(i.updated_at) at from erasure_items i join erasures e on e.id = i.erasure_id
    where i.kind = 'page' and i.ref = ? and i.state <> 'left' and e.status in ('hidden', 'erased')`, pageId))?.at ?? "") || 0;
}

/** Pages (`space/slug`) first written after `asOf`: a replay does not show them, often they are the very case the question led to. */
export async function pagesWrittenAfter(app: App, asOf: string | undefined, ids: string[]): Promise<Set<string>> {
  if (!asOf || !ids.length) return new Set();
  return new Set((await all<{ id: string }>(app.db, "select id from pages where id in (select value from json_each(?)) and created_at > ?", JSON.stringify(ids), asOf)).map((r) => r.id));
}

/**
 * The page as it stood at `asOf`, from the library's Git history: the last commit on its file at or
 * before that time. Null when the page had no committed version then (written later, or no history).
 * Replays and evaluation cases use it so a page rewritten after a question does not hand back the answer.
 */
export async function pageAsOf(app: App, spaceId: string, slug: string, asOf: string): Promise<{ meta: PageMeta; body: string; at: string; hash: string } | null> {
  const rel = relative(app.libraryDir, pageFile(app, spaceId, checkSlug(slug))).split(sep).join("/");
  const at = Date.parse(asOf);
  const from = await versionsHiddenUntil(app, `${spaceId}/${checkSlug(slug)}`);
  const commit = fileHistory(app.libraryDir, rel, 200).find((c) => Date.parse(c.at) <= at && Date.parse(c.at) > from);
  const raw = commit && fileAt(app.libraryDir, commit.hash, rel);
  if (!commit || raw == null) return null;
  return { ...parsePage(raw), at: new Date(commit.at).toISOString(), hash: commit.hash };
}

export async function pageVersion(app: App, spaceId: string, slug: string, hash: string) {
  const rel = relative(app.libraryDir, pageFile(app, spaceId, checkSlug(slug))).split(sep).join("/");
  const from = await versionsHiddenUntil(app, `${spaceId}/${checkSlug(slug)}`);
  const shown = !from || fileHistory(app.libraryDir, rel, 1000).some((c) => c.hash.startsWith(hash) && Date.parse(c.at) > from);
  const raw = shown ? fileAt(app.libraryDir, hash, rel) : null;
  if (raw === null) throw new HttpError(404, "没有这个版本");
  return { ...parsePage(raw), diff: fileDiff(app.libraryDir, hash, rel) };
}

export const aliasesOf = (meta: PageMeta) => (Array.isArray(meta.aliases) ? meta.aliases.filter((a): a is string => typeof a === "string" && /^[\p{L}\p{N}][\p{L}\p{N}._\-/]*$/u.test(a)) : []);

export type PageSummary = { slug: string; title: string; summary: string; kind: string; order: number | null; updatedAt: string; staleSources: number; visibility?: "private" };
/** `viewer`: who the list is given to (仅私下 pages only to their own person); left out by upkeep that shows it to nobody. */
export async function listPages(app: App, spaceId: string, viewer?: string): Promise<PageSummary[]> {
  const own = viewer ? await privateFilter(app, viewer, "p") : { sql: "1=1", params: [] };
  const rows = await all<{ slug: string; title: string; summary: string; kind: string; updated_at: string; stale: number; visibility: string }>(
    app.db,
    `select p.slug, p.title, p.summary, p.kind, p.updated_at, p.visibility,
      (select count(distinct coalesce(c.entry_id, c.source_id)) from page_cites c cross join sources s indexed by sources_cite_state where s.id = c.source_id and c.page_id = p.id and ${citeStale(false)}) stale
     from pages p where p.space_id = ? and ${own.sql} order by p.slug`,
    spaceId, ...own.params,
  );
  return rows.map((r) => ({ slug: r.slug, title: r.title, summary: r.summary, kind: r.kind, order: null, updatedAt: r.updated_at, staleSources: r.stale, ...(r.visibility === "private" ? { visibility: "private" as const } : {}) }));
}

/** Re-read wiki files from disk (hand edits, git pulls) into the index. */
export async function syncWiki(app: App, spaceId: string, importLimit?: { bytes: number; skipped: number }) {
  const dir = wikiDir(app, spaceId);
  if (!existsSync(dir)) return { indexed: 0, removed: 0 };
  const seen = new Set<string>();
  let indexed = 0;
  const visit = async (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, e.name);
      if (e.isDirectory()) await visit(full);
      else if (e.name.endsWith(".md")) {
        const slug = relative(dir, full).split(sep).join("/").replace(/\.md$/, "");
        seen.add(`${spaceId}/${slug}`);
        const stat = statSync(full);
        // Parsing a page, its links and its search terms needs the whole text.
        // A device pull has already installed the file, even when indexing must wait.
        if (importLimit && stat.size > importLimit.bytes) { importLimit.skipped++; continue; }
        const { meta, body } = parsePage(readFileSync(full, "utf8"));
        if (await indexPage(app, spaceId, slug, meta, body, stat.mtime.toISOString())) indexed++;
      }
    }
  };
  await visit(dir);
  let removed = 0;
  for (const r of await all<{ id: string }>(app.db, "select id from pages where space_id = ?", spaceId))
    if (!seen.has(r.id)) {
      await removeIndex(app, r.id);
      removed++;
    }
  return { indexed, removed };
}
