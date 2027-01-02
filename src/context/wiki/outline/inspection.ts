import { readersFor } from "../../../kernel/identity/run-subjects.ts";
import { readObjects } from "../../../kernel/modules/context-reads.ts";
import { visibleRefText } from "../../sources/tools/resolve.ts";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import type { selection } from "../../../kernel/modules/context-selection.ts";
import type { z } from "zod";
import { markCarried } from "../../../kernel/base/diagnostics/injection-uses.ts";
import { recordSearchOpen } from "../../search/search-log.ts";
import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { sha256, HttpError } from "../../../core/util.ts";
import { hiddenPrivateFor, spacesWithCapabilityFor } from "../../../kernel/identity/visibility/readers.ts";
import { missingObject, type FieldValue, type ObjectAudience, type ObjectReader } from "../../../kernel/modules/context-objects.ts";
import { anchoredAddress, original, pageAnchors } from "../../sources/links/originals.ts";
import { evidenceText } from "../pages/links.ts";
import { readPage, serializePage, type Page } from "../pages/storage.ts";
import { applies, fieldIssues, fieldsRevision, inspectFields, passages, type FieldState, type Match } from "./fields.ts";
import { listSections, planSection, readOutline, sectionBase } from "./sections.ts";
import { sectionPages } from "./pages.ts";
import type { Section, SectionPatch } from "./schema.ts";

type Scope = ObjectAudience;
type Check = { match: Match; state: FieldState };

async function permitted(scope: Scope, space: string) {
  const { app, readers, spaces } = scope;
  if (!readers.length || spaces && !spaces.includes(space)) return false;
  const allowed = await spacesWithCapabilityFor(app, readers, "wiki.view");
  return !allowed || allowed.includes(space);
}

/** Use exactly the indexed file. No redirect, shelved or stale copy can serve as a new field value. */
async function visible(scope: Scope, space: string, id: string): Promise<Page | undefined> {
  const { app, readers } = scope;
  const row = await one<{ slug: string; kind: string; hash: string }>(app.db,
    `select slug,kind,hash from pages where id=? and space_id=? and visibility <> 'private'
      and not exists (select 1 from erasure_items e where e.kind='page' and e.ref=pages.id and e.state in ('rewrite','masked'))`, id, space);
  if (!row || !applies(space, row.slug, row.kind) || (await hiddenPrivateFor(app, readers, "page", [id])).size) return;
  const page = await readPage(app, space, row.slug).catch(e => {
    if (!(e instanceof HttpError && e.status === 404)) throw e;
  });
  if (!page || page.id !== id || !page.revision || page.meta.visibility === "private" ||
    sha256(serializePage(page.meta, page.body)) !== row.hash) return;
  return page;
}

async function inspect(scope: Scope, page: Page, section: Section): Promise<Check[]> {
  if (!section.fields?.length || section.id !== page.meta.section) return [];
  const { app, readers } = scope;
  const checks: Check[] = [];
  const matches = inspectFields(section.fields, passages(await evidenceText(app, page.body)));
  const cited = matches.some(m => m.parts.some(p => p.cites.length));
  const anchors = cited ? await pageAnchors(app, page.id) : [];
  const canRead = cited ? await spacesWithCapabilityFor(app, readers, "sources.view") : [];
  const allowed = !canRead || canRead.includes(page.spaceId) ? [page.spaceId] : [];
  for (const match of matches) {
    const part = match.parts[0];
    let { state } = match;
    if (match.state === "filled") for (const cite of part.cites) {
      const anchor = anchors.find(a => a.source_id === cite.id && a.line_start === cite.from && a.line_end === cite.to);
      const address = anchor && anchoredAddress(anchor);
      if (!address || !await original({ app, readers }, [...allowed], address)) {
        state = "unproven";
        break;
      }
    }
    checks.push({ match, state });
  }
  return checks;
}

/** Final publication re-reads the active template, after write permission and base revision checks. True when the section asks for fields. */
export async function checkSectionWrite(app: App, space: string, slug: string, kind: string | undefined, sectionId: string,
  body: string, before?: string, writer?: string) {
  const { sections, problems } = readOutline(app, space);
  const problem = problems.find(s => s.id === sectionId);
  if (problem) throw new HttpError(409, `栏目 ${sectionId} 无法使用：${problem.message}`);
  if (!applies(space, slug, kind)) return false;
  const section = sections.find(s => s.id === sectionId);
  if (!section?.fields?.length) return false;
  const { errors } = fieldIssues(section, body, before);
  if (errors.length) throw new HttpError(400, errors.join("\n"));
  const required = section.fields.filter(f => f.check === "evidence");
  if (required.length) {
    const old = before ? inspectFields(required, passages(before)) : [];
    for (const [i, m] of inspectFields(required, passages(body)).entries()) {
      if (m.state !== "filled") continue;
      const part = m.parts[0], was = old[i]?.parts[0];
      const same = was && was.text === part.text && JSON.stringify(was.cites) === JSON.stringify(part.cites);
      if (same) continue;
      const allowed = writer && await spacesWithCapabilityFor(app, [writer], "sources.view");
      for (const c of part.cites) {
        if (!writer || allowed && !allowed.includes(space) || !await original({ app, readers: [writer] }, [space], c))
          throw new HttpError(400, `「${m.rule.heading ?? m.rule.name}」需要本空间可核实的原文行段。请重读依据再提交。`);
      }
    }
  }
  const current = listSections(app, space).find(s => s.id === sectionId);
  if (!current || fieldsRevision(current) !== fieldsRevision(section)) throw new HttpError(409, "保存时栏目已变化，请重新核对写法");
  return true;
}

/** A section names the fields and where they are written. It cannot create writable fields or approve a value. */
export const pageReader: ObjectReader = {
  async read(scope) {
    const ref = scope.query.where.ref;
    if (!ref?.startsWith("page:") || !ref.includes("/")) return missingObject();
    const id = ref.slice(5), space = id.split("/")[0];
    if (!await permitted(scope, space)) return missingObject();
    const page = await visible(scope, space, id);
    if (!page) return missingObject();
    const section = page.meta.section && listSections(scope.app, space).find(s => s.id === page.meta.section);
    const values: FieldValue[] = [
      { field: "title", value: page.meta.title, state: "recorded", evidence: ref },
      ...(page.meta.asks ?? []).map(value => ({ field: "question", state: "reported" as const, value, evidence: ref })),
    ];
    if (section) for (const { match, state } of await inspect(scope, page, section)) {
      const { rule, value, parts: [part] } = match, field = "field", key = rule.name;
      if (!scope.fields.includes(field) || scope.query.key !== undefined && scope.query.key !== key) continue;
      const evidence = part ? `${ref}#L${part.start}-L${part.end}` : ref, text = String(value ?? "");
      if (state !== "filled" || text.length > 2000) {
        values.push({ field, key, evidence, state: state === "empty" ? "empty" : "unknown" });
        continue;
      }
      values.push({ field, key, value: text, evidence, state: "reported" });
    }
    // A template change invalidates a saved view even when the page itself did not change.
    const revision = sha256(JSON.stringify([id, page.revision, section && fieldsRevision(section)]));
    return { status: "found", records: [{ ref, spaceId: space, revision, updatedAt: page.updatedAt, values }] };
  },
};

/** Bounded dry run. Only structural results and line numbers leave the reader. */
export async function previewSection(scope: Scope, space: string, id: string, patch: SectionPatch, after?: string) {
  if (!await permitted(scope, space)) throw new HttpError(404, "没有这个栏目");
  const { before, next, affected, templateBase } = planSection(scope.app, space, id, patch);
  const selected = new Map([next, ...affected].map(s => [s.id, s]));
  const changes = Object.keys({ ...before, ...next }).filter(k => k !== "id" &&
    JSON.stringify(before?.[k as keyof Section]) !== JSON.stringify(next[k as keyof Section]));
  const rows: { slug: string; title: string; folder?: string; fields: { name: string; state: FieldState; value?: string | number; from?: number; to?: number }[] }[] = [];
  const counts: Record<FieldState, number> = { filled: 0, empty: 0, mistyped: 0, unproven: 0, conflict: 0 };
  const pages = before ? (await sectionPages(scope.app, space, true)).filter(p => p.section && selected.has(p.section) && (!after || p.slug > after))
    .sort((a, b) => a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0) : [];
  let more = false;
  for (const item of pages) {
    const page = await visible(scope, space, `${space}/${item.slug}`);
    const rule = item.section && selected.get(item.section);
    if (!page || !rule || page.meta.section !== rule.id) continue;
    if (rows.length === 30) { more = true; break; }
    const fields = (await inspect(scope, page, rule)).map(({ match, state }) => {
      counts[state]++;
      const { rule, value, parts: [part] } = match;
      return { name: rule.name, state, ...(rule.type !== "text" && value !== undefined && { value }), ...(part && { from: part.start, to: part.end }) };
    });
    rows.push({ slug: page.slug, title: page.meta.title, fields, ...(affected.length && { folder: rule.folder }) });
  }
  return { base: sectionBase(before), changes, ...(templateBase && { templateBase }),
    ...(affected.length && { affected: affected.map(s => ({ id: s.id, folder: s.folder, name: s.name })) }), previous: before?.fields ?? [], fields: next.fields ?? [], counts, rows,
    ...(more && { next: rows.at(-1)!.slug }) };
}

const own = new Set(["title", "question", "field"]);
export async function readPageFields(ctx: ToolContext, id: string, slug: string, pick: z.output<typeof selection>) {
  if (ctx.view) return JSON.stringify(missingObject("unknown-history"));
  const ref = `page:${id}/${slug}`;
  // 栏目的字段按名字点名，读的时候是同一项的几个 key。
  const named = pick.fields?.filter(f => !own.has(f)) ?? [];
  const fields = named.length ? [...new Set([...pick.fields!.filter(f => own.has(f)), "field"])] : pick.fields;
  const [result] = await readObjects({ app: ctx.app, via: { tool: "read_page" }, spaces: [id], readers: readersFor(ctx) },
    [{ ...pick, fields, kind: "pages", where: { ref } }]);
  if (named.length && !pick.fields!.includes("field")) for (const r of result.records) {
    r.values = r.values.filter(v => v.field !== "field" || named.includes(v.key!));
    const absent = named.filter(name => !r.values.some(v => v.key === name));
    r.missing = [...(r.missing ?? []).filter(f => f !== "field"), ...absent];
    if (absent.length) r.partial = result.partial = true;
    if (!r.missing.length) delete r.missing;
  }
  if (!ctx.shadow && result.records.some(r => r.values.some(v => v.value !== undefined))) {
    await recordSearchOpen(ctx.app, ctx.runId, ref);
    await markCarried(ctx.app, ctx.runId, [ref]);
  }
  return visibleRefText(ctx, JSON.stringify(result));
}
