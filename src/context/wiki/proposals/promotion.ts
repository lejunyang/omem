import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { HttpError, sha256, stableJson } from "../../../core/util.ts";
import { spaceHome } from "../../../kernel/identity/context-ownership.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { knownKind } from "../../../kernel/modules/plugins/catalog/formats.ts";
import { checkLibraryLanding } from "../../../kernel/proposals/library-target.ts";
import type { Proposal } from "../../../kernel/proposals/types.ts";
import { checkPageContent } from "../checks.ts";
import { checkSlug, extractCites, readPage, resolveSlug, type Page } from "../pages/storage.ts";
import { checkAttachments, checkEvidence, promotionLinks } from "./links.ts";

const text = z.string().trim().min(1);
const meta = z.object({ title: text, summary: z.string().optional(), kind: text.optional(),
  order: z.number().optional(), tags: z.array(text).max(20).optional(), asks: z.array(text).max(8).optional() }).strict();
const body = z.object({ slug: text, meta, body: z.string().refine(s => s.trim().length > 0, "团队版正文不能为空") }).strict();
const excerpt = z.object({ start: z.number().int().min(0), end: z.number().int().positive() }).strict();
export const wikiPromotionSchema = z.object({ source: text.regex(/^page:([^/]+)\/(.+)$/),
  // A team space, or the library (space → library only: personal pages go to a team space first).
  to: z.discriminatedUnion("level", [z.object({ level: z.literal("space"), spaceId: text }).strict(),
    z.object({ level: z.literal("library") }).strict()]),
  content: body.extend({ excerpt, draft: z.boolean().default(false) }).strict(), note: z.string().optional() }).strict();
export const wikiPromotionChange = z.object({ body, sourceSlug: text, sourceVersion: text, targetSpaceId: text, excerpt,
  target: z.object({ slug: text, version: text, meta: z.custom<Page["meta"]>(), body: z.string() }).nullable() }).strict();

/** The agreed body only: reading counts, retrieval metadata and review marks are not content revisions. */
export const wikiBodyVersion = (page: Pick<Page, "body">) => sha256(page.body);

export async function promotionSource(app: App, spaceId: string, slug: string, userId: string) {
  const home = await spaceHome(app, spaceId);
  if (home?.level !== "personal" || home.userId !== userId || !await can(app, userId, "wiki.view", spaceId))
    throw new HttpError(403, "只能提出自己个人空间里的 Wiki 页");
  const page = await readPage(app, spaceId, slug);
  if (page.meta.kind === "person" || page.slug.startsWith("people/"))
    throw new HttpError(422, "画像卡不参与 Wiki 页晋升");
  return page;
}

/** For space → library: a page of a team space the proposer reads. Personal pages go to a team space first. */
export async function spaceSource(app: App, spaceId: string, slug: string, userId: string) {
  if ((await spaceHome(app, spaceId))?.level !== "space" || !await can(app, userId, "wiki.view", spaceId))
    throw new HttpError(403, "全库只接受你能读的团队空间里的 Wiki 页；个人的页请先提到团队空间");
  const page = await readPage(app, spaceId, slug);
  if (page.meta.kind === "person" || page.slug.startsWith("people/"))
    throw new HttpError(422, "画像卡不参与 Wiki 页晋升");
  return page;
}

export async function promotionTarget(app: App, spaceId: string, slug: string) {
  if ((await spaceHome(app, spaceId))?.level !== "space") throw new HttpError(400, "Wiki 晋升的目标须为团队空间");
  return await resolveSlug(app, spaceId, slug) ? await readPage(app, spaceId, slug) : null;
}

export function publishedExcerpt(source: Page, range: { start: number; end: number }) {
  if (range.start >= range.end || range.end > source.body.length) throw new HttpError(400, "公开摘录范围须落在源页正文内");
  const text = source.body.slice(range.start, range.end);
  if (!text.trim()) throw new HttpError(400, "公开摘录不能为空");
  return { ref: `page:${source.id}`, version: wikiBodyVersion(source), text };
}

/** The record's source page as it is now: personal → team space, or team space → library (the proposer must still read it). */
async function currentSource(app: App, p: Proposal, change: z.infer<typeof wikiPromotionChange>) {
  const personal = p.from.level === "personal" && p.to?.level === "space" && p.to.spaceId === change.targetSpaceId;
  const library = p.from.level === "space" && p.to?.level === "library";
  if (p.from.level === "library" || (!personal && !library)) throw new HttpError(400, "Wiki 只支持个人到团队空间、团队空间到全库的晋升");
  if (library) await checkLibraryLanding(app, change.targetSpaceId);
  if (!await resolveSlug(app, p.from.spaceId, change.sourceSlug)) throw new HttpError(409, "源页已删除，请重新提出晋升");
  if (p.from.level === "personal") return { from: p.from.spaceId, page: await promotionSource(app, p.from.spaceId, change.sourceSlug, p.from.userId) };
  if (!p.origin.userId) throw new HttpError(403, "提到全库的提议要有提议人");
  return { from: p.from.spaceId, page: await spaceSource(app, p.from.spaceId, change.sourceSlug, p.origin.userId) };
}

export async function checkedPromotion(app: App, p: Proposal) {
  const change = wikiPromotionChange.parse(p.change);
  const { from, page: source } = await currentSource(app, p, change);
  if (source.slug !== change.sourceSlug || wikiBodyVersion(source) !== change.sourceVersion)
    throw new HttpError(409, "源页正文或路径已变化，请重新提出晋升");
  const target = await promotionTarget(app, change.targetSpaceId, change.body.slug);
  if (target?.slug !== change.target?.slug || (target && wikiBodyVersion(target) !== change.target?.version))
    throw new HttpError(409, "目标页正文或路径已变化，请重新提出晋升");
  if (stableJson(p.evidence.published) !== stableJson([publishedExcerpt(source, change.excerpt)]))
    throw new HttpError(409, "公开摘录与源页版本不一致，请重新提出晋升");
  const { meta, body } = change.body;
  if (!knownKind(change.targetSpaceId, meta.kind ?? "page")) throw new HttpError(422, "未注册的目标页面类型：" + meta.kind);
  if (meta.kind === "person" || change.body.slug.startsWith("people/")) throw new HttpError(422, "画像卡不参与 Wiki 页晋升");
  const text = `${meta.title}\n${meta.summary ?? ""}\n${body}\n${[...(meta.asks ?? []), ...(meta.tags ?? [])].join("\n")}`;
  await promotionLinks(app, text, from, change.targetSpaceId);
  const decoded = text.replace(/\]\((?:src|mem|msg):[^)]+\)/g, m => decodeURIComponent(m));
  const refs = [...decoded.matchAll(/(?:src|mem|msg):[\w-]+(?:#L\d+(?:-L\d+)?)?/g)].map(m => m[0]);
  refs.push(...extractCites(text).map(c => `src:${c.ref}${c.lineStart === null ? "" : `#L${c.lineStart}-L${c.lineEnd}`}`));
  await checkEvidence(app, change.targetSpaceId, [...p.evidence.refs, ...refs]);
  await checkAttachments(app, change.targetSpaceId, text);
  const checked = await checkPageContent(app, { spaceId: change.targetSpaceId, slug: change.body.slug, kind: meta.kind, title: meta.title,
    body, before: target?.body ?? null, readable: [change.targetSpaceId], restoreLost: false });
  if (checked.errors.length) throw new HttpError(422, checked.errors.map(e => e.text).join("\n"));
  return { change, source, target };
}

/** Resolve destination aliases before freezing the target and confirmed body. */
export async function destinationBody(app: App, from: string, to: string, input: z.infer<typeof body>) {
  const slug = checkSlug(input.slug);
  return { ...input, slug: await resolveSlug(app, to, slug) ?? slug,
    body: (await promotionLinks(app, input.body, from, to)).trim() + "\n" };
}
