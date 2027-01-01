import { lstatSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";
import type { App } from "../../../core/app.ts";
import { all, dbTurn, run, tx } from "../../../core/db.ts";
import { commitLibrary } from "../../../core/git.ts";
import { HttpError, sha256 } from "../../../core/util.ts";
import { audit, requirePerm } from "../../../kernel/identity/permissions.ts";
import { closedClassOf, requireContextOpen } from "../../../kernel/modules/context-classes.ts";
import { hrefFor, hrefFrom, safeSpace, type Address } from "../../shared/addresses/address.ts";
import { changeHref, citationOf, evidence, markdownLinks, replaceLinks, withoutLines } from "../../shared/addresses/markdown.ts";
import { resolveAddress, sourceForReaders } from "../../shared/addresses/resolve.ts";
import { bindSourceAddress, movedSource, sourceAddress } from "../../shared/addresses/source.ts";
import { liveId } from "../../../kernel/peers/live-citations.ts";
import { promotionReaders, teamPage } from "../proposals/links.ts";
import { installPage, pageConflict, requireRevision, snapshot, type Snapshot } from "./revision.ts";
import { checkSlug, indexPageLinks, indexPageText, pageFile, parsePage, resolveSourceRef, serializePage, validSlug, type PageMeta } from "./storage.ts";

type Input = { user: string; space: string; pages?: string[]; movedOnly?: boolean; apply?: string };
type Issue = { slug: string; line: number; reason: "file" | "page" | "source" | "anchor" };
type Binding = { address: Address; id: string };
type Plan = { id: string; slug: string; file: string; prior: Snapshot; text: string; meta: PageMeta; body: string; hash: string };
type Cite = { source_id: string; entry_id: string | null; line_start: number | null; line_end: number | null };
const citeKey = (id: string, start: number | null, end: number | null) => JSON.stringify([id, start, end]);

/** 只换正文里的目标。保留旧引用的身份、核对版本、过期状态及页头原文。 */
async function planLinks(app: App, { space, pages, movedOnly = false }: Input) {
  const root = realpathSync(app.libraryDir);
  const readers = await promotionReaders(app, space);
  const requested = pages?.length ? new Set(pages.map(checkSlug)) : undefined;
  const rows = await all<{ id: string; slug: string; hash: string; kind: string }>(app.db,
    `select id,slug,hash,kind from pages p where space_id=? and visibility='space' and kind<>'log'
      and not exists(select 1 from erasure_items e where e.kind='page' and e.ref=p.id and e.state in ('rewrite','masked','hidden'))
      order by slug`, space);
  const plans: Plan[] = [], issues: Issue[] = [];
  const targets = new Map<string, Awaited<ReturnType<typeof teamPage>>>();
  const originals = new Map<string, Binding | null>(), bind = new Map<string, Binding>();
  const moves = new Map<string, Binding | null | undefined>();
  let pageLinks = 0, cites = 0, scanned = 0;
  for (const row of rows) {
    const { id, slug } = row;
    if (requested && !requested.has(slug) || closedClassOf("pages", row)) continue;
    requested?.delete(slug);
    scanned++;
    const file = pageFile(app, space, slug);
    const prior = validSlug(slug) === slug && lstatSync(file, { throwIfNoEntry: false })?.isFile() && realpathSync(file) === join(root, relative(app.libraryDir, file)) ? snapshot(file, id) : null;
    const page = prior && parsePage(prior.text);
    if (!prior || !page || page.meta.visibility === "private" || !prior.text.endsWith(page.body) ||
      sha256(serializePage(page.meta, page.body)) !== row.hash) {
      issues.push({ slug, line: 1, reason: "file" });
      continue;
    }
    const base = { space, slug };
    const links = markdownLinks(page.body, base).filter(l => evidence(l.target) || !movedOnly && /^(wiki|src):/.test(l.href));
    if (!links.length) continue;
    const held = new Set((await all<Cite>(app.db,
      "select source_id,entry_id,line_start,line_end from page_cites where page_id=?", id))
      .map(c => citeKey(c.entry_id ?? c.source_id, c.line_start, c.line_end)));
    const changes = new Map<number, string>();
    let at = 0, line = 1;
    for (const l of links) {
      line += (page.body.slice(at, l.start).match(/\n/g) ?? []).length;
      at = l.start;
      const target = l.target;
      if (l.href.startsWith("wiki:")) {
        if (!target) { issues.push({ slug, line, reason: "page" }); continue; }
        const key = target.space + "/" + target.path;
        if (!targets.has(key)) targets.set(key, await teamPage(app, { space: target.space, slug: target.path }, readers));
        const to = targets.get(key);
        if (!to) { issues.push({ slug, line, reason: "page" }); continue; }
        changes.set(l.start, changeHref(l, hrefFrom({ ...target, space: to.space, path: to.slug }, base)));
        pageLinks++;
        continue;
      }
      const c = citationOf(l);
      if (c && liveId(c.ref)) continue;
      if (!c) { issues.push({ slug, line, reason: "source" }); continue; }
      let origin: Binding | null | undefined;
      if (target && evidence(target)) {
        const key = withoutLines(target);
        // 没有迁出的地址跳过。确认迁出但无法共同读取的地址要列入核对清单。
        if (!moves.has(key)) {
          const id = await movedSource(app, target);
          if (!id) moves.set(key, undefined);
          else {
            const found = await resolveAddress(app, { ...target, fragment: undefined }, readers);
            const address = found?.type === "source" && found.id === id && await sourceAddress(app, id);
            moves.set(key, address ? { address, id } : null);
          }
        }
        origin = moves.get(key);
        if (origin === undefined) continue;
      } else {
        if (!originals.has(c.ref)) {
          const source = await resolveSourceRef(app, space, c.ref, true);
          const ref = source?.entryId ?? source?.id;
          const allowed = ref && await sourceForReaders(app, ref, readers);
          const address = allowed && allowed.original.visibility === "space" && await sourceAddress(app, allowed.id);
          originals.set(c.ref, allowed && address ? { address, id: allowed.id } : null);
        }
        origin = originals.get(c.ref);
      }
      if (!origin) { issues.push({ slug, line, reason: "source" }); continue; }
      if (!held.has(citeKey(origin.id, c.lineStart, c.lineEnd))) {
        issues.push({ slug, line, reason: "anchor" });
        continue;
      }
      bind.set(hrefFor(origin.address), origin);
      changes.set(l.start, changeHref(l, hrefFor({ ...origin.address, fragment: l.href.split("#")[1] })));
      cites++;
    }
    if (!changes.size) continue;
    const body = replaceLinks(page.body, links, l => changes.get(l.start));
    const text = prior.text.slice(0, prior.text.length - page.body.length) + body;
    const hash = sha256(serializePage(page.meta, body));
    plans.push({ id, slug, file, prior, text, hash, meta: page.meta, body });
  }
  if (requested?.size) throw new HttpError(404, "选中页面已变化或不可处理，请重新预检");
  const revision = sha256(JSON.stringify([space, movedOnly, readers, plans.map(p => [p.id, p.prior.revision, p.hash]), [...bind.values()], issues]));
  const report = { space, scanned, changed: plans.length, pageLinks, cites, issues, revision };
  return { plans, bind, report };
}

/** 数据库和文件一起核对。另一个编辑器已改过的稿子即使在回滚时也不能覆盖。 */
export async function convertPageLinks(app: App, input: Input) {
  const { user, space, apply } = input;
  return dbTurn(async () => {
    requireContextOpen("pages", "转换 Wiki 引用");
    if (!safeSpace(space)) throw new HttpError(400, "空间标识无效");
    await requirePerm(app, user, "wiki.view", space);
    await requirePerm(app, user, "wiki.write", space);
    const { plans, bind, report } = await planLinks(app, input);
    if (apply === undefined) return { ...report, applied: false };
    if (apply !== report.revision) throw new HttpError(409, "预检后页面、阅读范围或引用已经变化，请重新预检");
    if (!plans.length) return { ...report, applied: true };
    const installed: { plan: Plan; current: Snapshot }[] = [];
    try {
      await tx(app.db, async () => {
        await requirePerm(app, user, "wiki.write", space);
        for (const target of bind.values()) await bindSourceAddress(app, target.address, target.id);
        for (const p of plans) {
          const current = installPage(p.file, p.id, p.prior, p.text);
          installed.push({ plan: p, current });
          const result = await run(app.db, "update pages set body=?,hash=? where id=? and space_id=? and hash=?",
            p.body, p.hash, p.id, space, sha256(serializePage(p.meta, parsePage(p.prior.text).body)));
          if (!result.changes) throw pageConflict();
          await indexPageText(app, p.id, p.slug, p.meta, p.body);
          await indexPageLinks(app, p.id, space, p.body);
        }
        await audit(app, user, "wiki.links", space, { revision: apply, pages: plans.map(p => p.slug), cites: report.cites, pageLinks: report.pageLinks });
        for (const { plan: p, current } of installed) requireRevision(snapshot(p.file, p.id), current.revision);
      });
    } catch (error) {
      for (const { plan: p, current } of installed)
        if (snapshot(p.file, p.id)?.revision === current.revision) installPage(p.file, p.id, current, p.prior.text);
      throw error;
    }
    const commit = commitLibrary(app.libraryDir, `wiki: ${space} 转换 ${plans.length} 页的引用`,
      plans.map(p => relative(app.libraryDir, p.file)));
    await app.emit({ type: "changed", entity: "space", id: space });
    return { ...report, applied: true, commit };
  });
}
