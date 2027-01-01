import { existsSync } from "node:fs";
import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { HttpError, json, now, sha256, stableJson } from "../../../core/util.ts";
import { can, requirePerm } from "../../../kernel/identity/permissions.ts";
import { spaceHome } from "../../../kernel/identity/context-ownership.ts";
import { runReadScope } from "../../../kernel/identity/run-subjects.ts";
import { spaceJobUser } from "../../../kernel/identity/space-jobs.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { cleanAsks } from "../../search/asks.ts";
import { keepOwnerSection, OWNER_SECTION, sectionOf } from "../../work/work-state.ts";
import { hrefFrom, type PageBase } from "../../shared/addresses/address.ts";
import { changeHref, markdownLinks, replaceLinks, proseMask } from "../../shared/addresses/markdown.ts";
import { resolveAddress, sourceForReaders } from "../../shared/addresses/resolve.ts";
import { checkPageWrite, isWikiKnowledgePage, mermaidIssues } from "../checks.ts";
import { fieldKinds } from "../outline/field-list.ts";
import { checkSectionWrite } from "../outline/inspection.ts";
import { checkedPage } from "../pages/move-files.ts";
import { aliasesOf, APPEND_ONLY, checkSlug, pageExists, serializePage, shelvedFile, validSlug, type PageMeta } from "../pages/storage.ts";
import { evidenceText, publishedText, rewriteLinks } from "../pages/links.ts";
import { checkAttachments, promotionLinks, promotionReaders } from "./links.ts";

export type CombinedInput = {
  spaceId: string; userId: string; runId: string; keep: string; merge: string;
  title?: string; summary?: string; body: string; reason: string; keepHash: string; mergeHash: string;
};

type Document = Awaited<ReturnType<typeof current>>;
const conflict = () => new HttpError(409, "页面、别名或依据已变化。请重读两篇原文后重新整合");
const invalid = () => new HttpError(422, "合并稿和原页只能引用本空间可核实的公开依据和页面");

export async function mergeAccess(app: App, space: string, user: string) {
  const home = await spaceHome(app, space);
  if (!contextActive("pages") || !home || home.level === "personal" && home.userId !== user)
    throw new HttpError(403, "没有合并这个空间页面的权限");
  await requirePerm(app, user, "wiki.view", space);
  await requirePerm(app, user, "wiki.write", space);
  return home;
}

async function writer(app: App, { spaceId, runId, userId }: CombinedInput) {
  const job = await one<{ kind: string; space_id: string; user_id: string; beneficiary_id: string; identity_id: string; input: string }>(
    app.db, "select kind,space_id,user_id,beneficiary_id,identity_id,input from runs where id=?", runId);
  if (!job || job.space_id !== spaceId || job.kind !== "wiki-organize" || job.user_id !== userId
    || job.beneficiary_id && job.beneficiary_id !== userId || job.identity_id && job.identity_id !== userId
    || !(await runReadScope(app, runId, [spaceId])).length
    || json<{ auto?: boolean }>(job.input, {}).auto && await spaceJobUser(app, spaceId) !== userId)
    throw new HttpError(403, "目录整理运行与提名账号或空间不符");
  return mergeAccess(app, spaceId, userId);
}

/** 同批只读一次别名索引。文件头和索引必须双向一致，否则合并会改派或丢掉仍在使用的地址。 */
export async function mergeAddresses(app: App, space: string) {
  const owners = new Map<string, string>(), counts = new Map<string, number>();
  for (const r of await all<{ alias: string; slug: string }>(app.db,
    "select alias,slug from page_aliases where space_id=?", space)) {
    owners.set(r.alias, r.slug);
    counts.set(r.slug, 1 + (counts.get(r.slug) ?? 0));
  }
  return (slug: string, meta: PageMeta) => {
    const claims = new Set(aliasesOf(meta));
    if (owners.has(slug) || claims.size !== (counts.get(slug) ?? 0)) return false;
    for (const path of [slug, ...claims]) {
      if (validSlug(path) !== path || existsSync(shelvedFile(app, space, path))) return false;
      if (path !== slug && (owners.get(path) !== slug || pageExists(app, space, path))) return false;
    }
    return true;
  };
}

async function current(app: App, space: string, slug: string, hash: string,
  consistent: Awaited<ReturnType<typeof mergeAddresses>>) {
  if (checkSlug(slug) !== slug) throw new HttpError(400, "请使用目录中页面的完整路径");
  const id = space + "/" + slug;
  const row = await one<{ hash: string; created_at: string; kind: string; visibility: string }>(app.db, `select hash,created_at,kind,visibility from pages
    where id=? and space_id=? and slug=? and not exists(select 1 from erasure_items where kind='page' and ref=? and state in ('rewrite','masked','hidden'))`,
    id, space, slug, id);
  if (!row || row.hash !== hash) throw conflict();
  const page = checkedPage(app, space, slug, hash);
  if (row.visibility !== "space" || page.meta.visibility || !fieldKinds.includes(row.kind) || !isWikiKnowledgePage(space, slug, row.kind))
    throw new HttpError(422, "只能合并本空间公开的 Wiki 知识页");
  if (!consistent(slug, page.meta)) throw new HttpError(409, "旧地址归属有冲突。先按用途分别归位，保留两份正文。本批不再提交这两页的整合稿。");
  return { ...page, id, slug, createdAt: row.created_at, kind: row.kind };
}

/** 整段沿用旧稿时按原位置解释旧稿的相对链接，其他链接从保留页算起。 */
function rebase(body: string, base: PageBase, keep: Document, merge: Document) {
  const here = new Set(markdownLinks(keep.body, base).map(l => l.raw));
  const there = new Map(markdownLinks(merge.body, { ...base, slug: merge.slug }).map(l => [l.raw, l.target]));
  return replaceLinks(body, markdownLinks(body, base), link => {
    const a = there.get(link.raw);
    if (here.has(link.raw) || a?.kind !== "wiki" || link.href.startsWith("wiki:") || link.href.startsWith("omem:")) return;
    return changeHref(link, hrefFrom(a, base));
  });
}

async function checkedText(app: App, base: PageBase, text: string, readers: string[], pair: Set<string>, draft: boolean) {
  const links = markdownLinks(text, base);
  const pages = new Map<number, string>();
  for (const l of links) {
    if (l.target?.kind !== "wiki") continue;
    const page = await resolveAddress(app, l.target, readers, [base.space]);
    if (page?.type !== "page" || page.space !== base.space || !await one(app.db,
      "select 1 from pages where space_id=? and slug=? and visibility='space'", page.space, page.slug)) throw invalid();
    if (draft && pair.has(page.slug)) throw new HttpError(422, "整合稿不能链接回合并中的两页或其别名");
    pages.set(l.start, changeHref(l, hrefFrom({ ...l.target, path: page.slug }, base)));
  }
  // 晋升校验同时检查裸编号、图片、编码过的地址和非公开来源。页链已按本空间（也包括个人空间）单独核过。
  await promotionLinks(app, replaceLinks(text, links, l => pages.has(l.start) ? changeHref(l, "checked") : undefined), base, readers);
  await checkAttachments(app, base.space, text);
  const audience = { readers, spaces: [base.space] };
  const evidence = await evidenceText(app, replaceLinks(text, links, l => pages.get(l.start)), audience);
  return publishedText(app, base, evidence, audience);
}

// 审批时即便地址不变，原件被替换也要重看。只追加的聊天不会因新增消息反复作废。
async function evidenceVersion(app: App, space: string, texts: string[], readers: string[]) {
  const refs = new Set<string>();
  for (const text of texts) {
    const plain = await evidenceText(app, text, { readers, spaces: [space] });
    for (const m of plain.matchAll(/\b(?:src|mem):[\w-]+/g)) refs.add(m[0]);
  }
  const versions = [];
  for (const ref of refs) {
    const id = ref.slice(4);
    if (ref.startsWith("mem:")) {
      const row = await one<{ content: string }>(app.db, `select content from memories where id=? and space_id=?
        and visibility='space' and status='active' and user_id is null and agent is null`, id, space);
      if (!row || !contextActive("memory")) throw invalid();
      for (const reader of readers) if (!await can(app, reader, "memories.view", space)) throw invalid();
      versions.push([ref, sha256(row.content)]);
    } else {
      const row = await one<{ kind: string; hash: string }>(app.db,
        "select kind,hash from sources where id=? and space_id=? and visibility='space' and deleted_at is null", id, space);
      if (!row || !await sourceForReaders(app, id, readers, [space])) throw invalid();
      versions.push([ref, APPEND_ONLY.has(row.kind) ? row.kind : row.hash]);
    }
  }
  return sha256(stableJson(versions));
}

/** 审批或回看时按查看者现在能打开的页面和依据判断，不能靠旧提议绕过收回的权限。 */
export async function combinedVisible(app: App, user: string, change: { spaceId: string; keep: string; merge: string; reason: string; combined?: Combined }) {
  const { spaceId: space, keep, merge, reason, combined: c } = change;
  if (!await can(app, user, "wiki.view", space)) return false;
  if (!c) return true;
  try {
    for (const slug of [keep, merge]) {
      const page = await resolveAddress(app, { kind: "wiki", space, path: slug }, [user], [space]);
      if (page?.type !== "page" || !await one(app.db,
        "select 1 from pages where space_id=? and slug=? and visibility='space'", space, page.slug)) return false;
    }
    const fields = [c.title, c.summary, c.body, reason];
    for (const text of fields) if (text) await checkedText(app, { space, slug: keep }, text, [user], new Set(), false);
    await evidenceVersion(app, space, fields, [user]);
    return true;
  } catch (error) {
    if (error instanceof HttpError) return false;
    throw error;
  }
}

export async function checkRestored(app: App, space: string, pages: { slug: string; body: string; meta: PageMeta }[]) {
  const readers = await promotionReaders(app, space);
  for (const p of pages) {
    const base = { space, slug: p.slug };
    const fields = [p.body, p.meta.title, p.meta.summary ?? "", ...p.meta.asks ?? [], ...p.meta.tags ?? []];
    for (const text of fields) if (text) await checkedText(app, base, text, readers, new Set(), false);
    await evidenceVersion(app, space, fields, readers);
  }
}

function citations(text: string) {
  const found = new Map<string, string>();
  for (const link of markdownLinks(text)) {
    if (link.target?.kind === "sources" || link.target?.kind === "definitions" || link.href.startsWith("src:"))
      found.set(link.href, link.raw);
  }
  for (const m of proseMask(text).matchAll(/\b(?:mem|src):[\w-]+(?:#L\d+(?:-L?\d+)?)?/g)) {
    if (!found.has(m[0])) found.set(m[0], `[依据](${m[0]})`);
  }
  return found;
}

/** 手写补充由原件带入。保留页和旧稿都写过时，只去掉完全相同的段落。 */
function keepAdditions(space: string, keep: Document, merge: Document, body: string) {
  const first = sectionOf(keep.body, OWNER_SECTION)?.text;
  const other = sectionOf(merge.body, OWNER_SECTION)?.text;
  if (!other) return keepOwnerSection(keep.body, body);
  const pasted = rewriteLinks(other, space, { space, map: new Map(), from: merge.slug, to: keep.slug });
  const joined = first && first !== pasted ? first + "\n\n" + pasted.split("\n").slice(1).join("\n").trim() : pasted;
  return keepOwnerSection(joined, body);
}

/** 两边独有的行段仍可逐条打开。未在新正文中引用的行段列在预览末尾。 */
function complete(body: string, originals: string[], overflow: string[]) {
  const missing = new Map(originals.flatMap(text => [...citations(text)]));
  for (const ref of citations(body).keys()) missing.delete(ref);
  const parts = [body.trim()];
  if (overflow.length) parts.push("## 相关问法\n\n" + overflow.map(q => "- " + q).join("\n"));
  if (missing.size) parts.push("## 补充依据\n\n" + [...missing.values()].map(raw => "- " + raw).join("\n"));
  return parts.join("\n\n") + "\n";
}

export async function prepareCombined(app: App, input: CombinedInput, prior?: Combined) {
  const { spaceId: space, userId, runId, keepHash, mergeHash } = input;
  const home = await writer(app, input);
  if (input.keep === input.merge || !input.body.trim() || !input.reason.trim()) throw new HttpError(400, "请指定两篇不同的页面，写清合并理由和整合正文");
  const consistent = await mergeAddresses(app, space);
  const keep = await current(app, space, input.keep, keepHash, consistent);
  const merge = await current(app, space, input.merge, mergeHash, consistent);
  if (keep.kind !== merge.kind && keep.kind !== "page" && merge.kind !== "page") throw new HttpError(422, "这两篇页面的类型不兼容");
  const base = { space, slug: keep.slug }, pair = new Set([keep.slug, merge.slug]);
  const readers = [...new Set([userId, ...await promotionReaders(app, space)])];
  const title = input.title?.trim() || keep.meta.title, summary = input.summary?.trim() ?? keep.meta.summary ?? "";
  const asks = cleanAsks([...(keep.meta.asks ?? []), ...(merge.meta.asks ?? [])], title, 16);
  const tags = [...new Set([...(keep.meta.tags ?? []), ...(merge.meta.tags ?? [])])];
  const aliases = [...new Set([...aliasesOf(keep.meta), merge.slug, ...aliasesOf(merge.meta)])];
  const originals: string[] = [];
  for (const page of [keep, merge]) {
    originals.push(await checkedText(app, { space, slug: page.slug }, page.body, readers, pair, false));
  }
  const fields = [title, summary, input.reason, merge.meta.title, ...asks, ...tags];
  for (const field of fields) {
    if (field) await checkedText(app, base, field, readers, pair, false);
  }
  let body = await checkedText(app, base, prior ? prior.body : keepAdditions(space, keep, merge, rebase(input.body, base, keep, merge)), readers, pair, true);
  if (!prior) body = await checkedText(app, base, complete(body, originals, asks.slice(8)), readers, pair, true);
  const version = await evidenceVersion(app, space, [...fields, ...originals, body], readers);
  const plain = await evidenceText(app, body, { readers, spaces: [space] });
  const checked = await checkPageWrite(app, { spaceId: space, slug: keep.slug, kind: keep.kind, title,
    body: plain, before: keep.body, readable: [space], restoreLost: false, writer: { userId, spaces: [space] } });
  const errors = [...checked.errors, ...await mermaidIssues(body)];
  if (errors.length) throw new HttpError(422, errors.map(i => i.text).join("\n"));
  const meta: PageMeta = { ...keep.meta, title, summary, aliases, asks: asks.slice(0, 8), updated: prior?.updated ?? now().slice(0, 10) };
  if (tags.length) meta.tags = tags;
  delete meta.mappingRevision;
  if (meta.section) meta.mappingRevision = await checkSectionWrite(app, space, keep.slug, keep.kind, meta.section, plain,
    await evidenceText(app, keep.body), userId);
  const questions = (await all<{ id: string }>(app.db, "select id from wiki_questions where space_id=? and page=? order by id", space, merge.slug)).map(r => r.id);
  const combined: Combined = { version, title, summary, body, runId, keepHash, mergeHash, updated: meta.updated!, questions,
    keepRaw: sha256(keep.before.text), mergeRaw: sha256(merge.before.text), afterHash: sha256(serializePage(meta, body)) };
  if (prior && stableJson(combined) !== stableJson(prior)) throw conflict();
  return { keep, merge, combined, meta, home };
}

export type Combined = {
  title: string; summary: string; body: string; runId: string; keepHash: string; mergeHash: string; updated: string;
  version: string; questions: string[]; keepRaw: string; mergeRaw: string; afterHash: string;
};
