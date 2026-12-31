import { dirname, posix, relative, sep } from "node:path";
import type { App } from "../../../core/app.ts";
import { all, dbRead } from "../../../core/db.ts";
import { getSpace } from "../../../core/spaces.ts";
import { activeUser, findUser } from "../../../core/users.ts";
import { HttpError, sha256 } from "../../../core/util.ts";
import { can, requirePerm } from "../../../kernel/identity/permissions.ts";
import { sourceVisible } from "../../../kernel/identity/visibility.ts";
import { hiddenPrivateFor } from "../../../kernel/identity/visibility/readers.ts";
import { closedClassOf } from "../../../kernel/modules/context-classes.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { isDefinitionPath } from "../../metrics/definitions.ts";
import { suppressed } from "../../search/objects/catalog.ts";
import { encodePath, hrefFor, safeSpace, sourceRange, type Address } from "../../shared/addresses/address.ts";
import { changeHref, markdownLinks, proseMask, type MarkdownLink } from "../../shared/addresses/markdown.ts";
import { notesOf } from "../../sources/intake/attention.ts";
import { hashOf } from "../../sources/links/anchor.ts";
import { expired } from "../../sources/products/links.ts";
import { findSourceByUri, getSource, sourceText, type Source } from "../../sources/store.ts";
import { bundleFiles, checkedFile, exportDestination, portableMaterialPath, publishBundle } from "./export-files.ts";
import { parsePage, serializePage, validSlug, type PageMeta } from "./storage.ts";

export type WikiExportOptions = {
  userId: string;
  recipient?: string;
  includeSpaces?: readonly string[];
  includeSources?: boolean;
  repoRoot?: string;
  dryRun?: boolean;
};

const messages = {
  changed: "原件或行段已经变化",
  unsynced: "页面与索引不符，先同步再导出",
  omitted: "目标未随包导出",
  unavailable: "引用不存在或不能带出",
  malformed: "无法解析的引用",
};
type Reason = keyof typeof messages;
type Issue = { file: string; line: number; reason: Reason; message: string };
type Destination = { path: string; fragment?: string; external?: boolean; material?: boolean };
type InputPage = { id: string; space: string; slug: string; file: string; meta: PageMeta; body: string };
type Citation = {
  source_id: string; line_start: number | null; line_end: number | null; hash: string | null;
  state: string | null; cur_start: number | null; cur_end: number | null; quote_hash: string | null;
};
type Range = { from?: number; to?: number };

const missing = "（引用未随包）";
const protocol = /^(?:omem|wiki|src|mem|conv|msg|item|page|run|req|pf|omem-file):/i;
const slash = (path: string) => path.split(sep).join("/");
const local = (link: MarkdownLink) => !!link.target || protocol.test(link.href) || !/^[a-z][a-z0-9+.-]*:/i.test(link.href) && /\.md(?:#|$)/i.test(link.href);

// 材料里的引用不再向下展开，移除内部链接和标签。保留行号与代码示例。
function cleanText(text: string) {
  const mask = proseMask(text);
  const ranges = markdownLinks(text).filter(local).map(({ start, end }) => ({ start, end }));
  const bare = /!?\[[^\]\n]*\]\((?:omem|wiki|src|mem|conv|msg|item|page|run|req|pf|omem-file):[^\n)]*\)|\bomem:\/\/[^\s<>()\]，。；]+|(?<![\w/])(?:wiki|src|mem|conv|msg|item|page|run|req|pf|omem-file):[^\s<>()\]，。；]+/gi;
  for (const m of mask.matchAll(bare)) ranges.push({ start: m.index!, end: m.index! + m[0].length });
  let output = "", at = 0;
  for (const { start, end } of ranges.sort((a, b) => a.start - b.start || b.end - a.end)) {
    if (start < at) continue;
    output += text.slice(at, start) + missing;
    at = end;
  }
  return output + text.slice(at);
}

// 页头只带阅读所需的字段，不带内部别名、编号、来源。
function publicMeta(meta: PageMeta): PageMeta {
  const words = (v: unknown) => Array.isArray(v) ? v.filter(s => typeof s === "string").map(cleanText) : undefined;
  return { title: cleanText(meta.title), kind: meta.kind, summary: meta.summary && cleanText(meta.summary),
    order: meta.order, updated: meta.updated, tags: words(meta.tags), asks: words(meta.asks), section: meta.section };
}

async function pagesOf(app: App, readers: string[], space: string, prefix: string, issues: Issue[]) {
  const rows = await all<{ id: string; slug: string; kind: string; hash: string }>(app.db,
    `select id,slug,kind,hash from pages p where space_id=? and visibility='space'
      and not exists (select 1 from erasure_items e where e.kind='page' and e.ref=p.id and e.state in ('rewrite','masked'))
      order by slug`, space);
  const hidden = await hiddenPrivateFor(app, readers, "page", rows.map(r => r.id));
  const result: InputPage[] = [];
  for (const r of rows) {
    if (hidden.has(r.id) || closedClassOf("pages", r) || validSlug(r.slug) !== r.slug || r.id !== space + "/" + r.slug) continue;
    const file = prefix + r.slug + ".md";
    const original = checkedFile(app.libraryDir, space + "/wiki/" + r.slug + ".md");
    const current = original && parsePage(original.text);
    if (current?.meta.visibility === "private") continue;
    if (!current || sha256(serializePage(current.meta, current.body)) !== r.hash) {
      issues.push({ file, line: 1, reason: "unsynced", message: messages.unsynced });
      continue;
    }
    result.push({ id: r.id, space, slug: r.slug, file, ...current });
  }
  return result;
}

const citeKey = (id: string, range: Range) => [id, range.from ?? "", range.to ?? ""].join("\n");
async function citations(app: App, page: string) {
  // 共享入口只能在线核权，不允许替换成原件带出。
  const rows = await all<Citation>(app.db,
    `select c.source_id,c.line_start,c.line_end,c.hash,a.state,a.cur_start,a.cur_end,a.quote_hash
       from page_cites c left join cite_anchors a on a.holder=? and a.source_id=c.source_id
       and a.line_start=c.line_start and a.line_end=c.line_end where c.page_id=? and c.entry_id is null`,
    "page:" + page, page);
  return new Map(rows.map(r => [citeKey(r.source_id, { from: r.line_start ?? undefined, to: r.line_end ?? r.line_start ?? undefined }), r]));
}

async function available(app: App, readers: string[], spaces: string[], id: string) {
  const source = await getSource(app, id).catch(e => { if (!(e instanceof HttpError && e.status === 404)) throw e; });
  if (!source || source.deletedAt || source.visibility !== "space" || !spaces.includes(source.spaceId) ||
      source.meta.perReader || source.level?.level === "ignore" || closedClassOf("sources", source) ||
      !["doc", "note", "work", "code", "web"].includes(source.kind)) return;
  if (source.kind === "work" && (source.meta.process || await expired(app, source))) return;
  for (const reader of readers) {
    if (!await can(app, reader, "sources.view", source.spaceId) || await sourceVisible(app, reader, source.id) !== true) return;
    if (source.kind === "work" && isDefinitionPath(source.uri) && !await can(app, reader, "metrics.view", source.spaceId)) return;
  }
  if (suppressed({ meta: JSON.stringify(source.meta) }, (await notesOf(app, [source.id])).get(source.id))()) return;
  return source;
}

function checkedRange(c: Citation, original: Source, lines: string[]): Range | null {
  if (c.state && c.state !== "same" && c.state !== "moved") return null;
  if (!c.hash || c.hash !== original.hash && !c.quote_hash) return null;
  const from = c.cur_start ?? c.line_start, to = c.cur_end ?? c.line_end ?? from;
  if (from === null) return c.hash === original.hash ? {} : null;
  if (from < 1 || !to || to < from || to > lines.length) return null;
  if (c.quote_hash && hashOf(lines.slice(from - 1, to).join("\n")) !== c.quote_hash) return null;
  return { from, to };
}

/** 导出与索引核对过的快照，不直接复制知识库目录。 */
export async function exportWiki(app: App, spaceId: string, outDir: string, opts: WikiExportOptions) {
  const readers = [...new Set([opts.userId, ...(opts.recipient === undefined ? [] : [opts.recipient])])];
  const spaces = [...new Set([spaceId, ...opts.includeSpaces ?? []])];
  const multi = spaces.length > 1, dryRun = !!opts.dryRun;
  const out = exportDestination(outDir, app.libraryDir);
  const bundle = bundleFiles(), pages = new Map<string, InputPage>();
  const materials = new Map<string, string>();
  const issues: Issue[] = [], edges: { file: string; line: number; href: string }[] = [];
  let pageLinks = 0, links = 0;
  const { resolveAddress } = await import("../../shared/addresses/resolve.ts");
  const { sourceAddress } = await import("../../shared/addresses/source.ts");
  await dbRead(async () => {
    if (!contextActive("pages")) throw new HttpError(409, "Wiki 页面已停用");
    for (const reader of readers) if (!activeUser(await findUser(app, reader))) throw new HttpError(403, "导出人或接收者不可用");
    const repos = new Map<string, string>();
    for (const space of spaces) {
      if (!safeSpace(space)) throw new HttpError(400, "空间标识不合法");
      for (const reader of readers) await requirePerm(app, reader, "wiki.view", space);
      const row = await getSpace(app, space);
      const repo = (space === spaceId ? opts.repoRoot : undefined) ?? row.rootPath;
      if (repo) repos.set(space, repo);
      for (const page of await pagesOf(app, readers, space, multi ? space + "/wiki/" : "", issues)) pages.set(page.id, page);
    }

    // 缓存只属于这次导出和这组读者。
    const known = new Map<string, Source | undefined>();
    const resolved = new Map<string, Awaited<ReturnType<typeof resolveAddress>>>();
    const current = async (a: Address) => {
      const plain = { ...a, fragment: undefined }, key = hrefFor(plain);
      if (!resolved.has(key)) resolved.set(key, await resolveAddress(app, plain, readers, spaces));
      return resolved.get(key);
    };
    const originals = new Map<string, { lines: string[]; relative?: string; external?: string }>();
    for (const page of pages.values()) {
      const index = await citations(app, page.id);
      async function destination(link: MarkdownLink): Promise<Reason | Destination> {
        const a = link.target;
        if (a && !spaces.includes(a.space)) return "omitted";
        if (a?.kind === "wiki") {
          let to = pages.get(a.space + "/" + a.path);
          if (!to) {
            const mapped = await current(a);
            if (mapped?.type === "page") to = pages.get(mapped.space + "/" + mapped.slug);
          }
          return to ? { path: to.file, fragment: a.fragment } : "unavailable";
        }
        if (a && (a.kind === "profiles" || a.kind === "lines")) return "omitted";
        if (!contextActive("sources")) return "unavailable";
        let id: string, range: Range | null;
        if (a) {
          const found = await current(a);
          if (found?.type !== "source") return "unavailable";
          id = found.id;
          range = sourceRange(a.fragment);
        } else if (link.href.startsWith("src:")) {
          const [, raw, anchor] = /^src:([^#]+)(?:#(.+))?$/.exec(link.href) ?? [];
          if (!raw) return "malformed";
          let ref: string;
          try { ref = decodeURIComponent(raw); } catch { return "malformed"; }
          range = sourceRange(anchor);
          if (!range) return "malformed";
          // 旧文件名只在本空间精确查找。
          const matched = index.has(citeKey(ref, range)) ? ref : (await findSourceByUri(app, page.space, ref))?.id;
          if (!matched) return "unavailable";
          id = matched;
        } else return /^(?:omem|wiki):/i.test(link.href) || link.href.endsWith(".md") ? "malformed" : "omitted";
        if (!range) return "malformed";
        const cite = index.get(citeKey(id, range));
        if (!cite) return "unavailable";
        if (!known.has(id)) known.set(id, await available(app, readers, spaces, id));
        const source = known.get(id);
        if (!source || source.id !== id) return "unavailable";
        const repoFile = source.kind === "code" || source.kind === "doc" && !source.uri.includes(":");
        if (!opts.includeSources && (!repoFile || !repos.has(source.spaceId))) return "omitted";
        let copy = originals.get(id);
        if (!copy) {
          const text = await sourceText(app, id);
          if (sha256(text) !== source.hash) return "changed";
          copy = { lines: text.split("\n") };
          if (opts.includeSources) {
            const location = await sourceAddress(app, id);
            if (!location || location.space !== source.spaceId || !["sources", "definitions"].includes(location.kind)) return "unavailable";
            const prefix = multi ? location.space : "_evidence";
            copy.relative = prefix + "/" + location.kind + "/" + portableMaterialPath(location.path) + (/\.md$/i.test(location.path) ? "" : ".txt");
          } else {
            const repo = checkedFile(repos.get(source.spaceId)!, source.uri);
            if (!repo || sha256(repo.text.replace(/\r\n?/g, "\n")) !== source.hash) return "changed";
            copy.external = repo.file;
          }
          originals.set(id, copy);
        }
        const at = checkedRange(cite, source, copy.lines);
        if (!at) return "changed";
        const fragment = at.from ? "L" + at.from + (at.to !== at.from ? "-L" + at.to : "") : undefined;
        if (copy.relative && !materials.has(id)) {
          const text = copy.lines.join("\n");
          bundle.add(copy.relative, source.kind === "code" ? text : cleanText(text));
          materials.set(id, copy.relative);
        }
        return { path: copy.relative ?? copy.external!, material: true, external: !!copy.external, fragment };
      }

      const { body } = page;
      let cursor = 0, line = 1, markdown = "";
      for (const l of markdownLinks(body, page).filter(local)) {
        const prefix = body.slice(cursor, l.start);
        markdown += cleanText(prefix);
        line += (prefix.match(/\n/g) ?? []).length;
        const target = await destination(l);
        if (typeof target === "string") {
          issues.push({ file: page.file, line, reason: target, message: messages[target] });
          markdown += missing;
        } else {
          const rel = target.external ? slash(relative(dirname(out + "/" + page.file), target.path)) : posix.relative(posix.dirname(page.file), target.path);
          const href = encodePath(rel.startsWith(".") ? rel : "./" + rel) + (target.fragment ? "#" + encodePath(target.fragment) : "");
          markdown += ((l.syntax === "link" && !l.destination) || cleanText(l.label) !== l.label) ? "[查看](" + href + ")" : changeHref(l, href);
          if (target.material) links++; else pageLinks++;
          if (!target.external) edges.push({ file: page.file, line, href });
        }
        cursor = l.end;
      }
      bundle.add(page.file, serializePage(publicMeta(page.meta), markdown + cleanText(body.slice(cursor))));
    }
    // 只列随包路径和可用的内部跳转，诊断留给发起者。
    bundle.add("omem-export.json", JSON.stringify({ pages: [...pages.values()].map(p => p.file), sources: [...materials.values()], links: edges }, null, 2) + "\n");
  });
  if (!dryRun) publishBundle(out, app.libraryDir, bundle.files);
  return { pages: pages.size, links, pageLinks, sources: materials.size, issues, outDir: out, dryRun };
}
