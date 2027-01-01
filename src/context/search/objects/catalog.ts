import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { json, sha256 } from "../../../core/util.ts";
import { classify, closedClassOf } from "../../../kernel/modules/context-classes.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { hiddenPrivateFor, readableSourceIdsFor, spacesWithCapabilityFor } from "../../../kernel/identity/visibility/readers.ts";
import { definitionFields } from "../../metrics/fields.ts";
import { DEF_DIR, isCatalogPath, isDefinitionPath } from "../../metrics/definitions.ts";
import { acceptsDefinitions } from "../../wiki/outline/records.ts";
import { bindingKey } from "../../wiki/records/indexed.ts";
import { flagsFromMeta } from "../../sources/guard.ts";
import { effectiveLevel, notesOf, notesOn, type SourceNote } from "../../sources/intake/attention.ts";

export type Focus = "definitions" | "wiki" | "products";
export type Audience = { app: App; readers: readonly string[]; spaces?: readonly string[] };
export type Location = { id: string; space: string; revision: string; title: string; type: "definition" | "work" | "page" | "case" | "source" };
export type Term = { field: string; text: string; line?: number; conflict?: boolean };
export type Document = { location: Location; keywords: Term[]; path: string; conflict: boolean };
type Source = {
  id: string; space_id: string; kind: string; uri: string; title: string; hash: string; meta: string;
  attention: string | null; attention_by: string | null; node_level: string | null; node_level_by: string | null;
};
type Page = { id: string; slug: string; title: string; hash: string; summary: string; asks: string; kind: string };

export const revision = (id: string, hash: string) => sha256(JSON.stringify([id, hash]));
export function suppressed(row: Pick<Source, "meta">, notes?: SourceNote[]) {
  const flags = flagsFromMeta(row.meta);
  return (start?: number, end = start) =>
    flags.some(f => !start || !end || f.lineStart <= end && f.lineEnd >= start) ||
    notesOn(notes, start, end).some(n => ["exclude", "outdated", "wrong"].includes(n.kind));
}

export async function permitted({ app, readers, spaces }: Audience, cap: "sources.view" | "wiki.view") {
  if (!readers.length || !contextActive("search") || !contextActive(cap === "wiki.view" ? "pages" : "sources")) return [];
  const allowed = await spacesWithCapabilityFor(app, readers, cap);
  const readable = await spacesWithCapabilityFor(app, readers, "search.use");
  const scope = spaces ?? allowed ?? readable ?? (await all<{ id: string }>(app.db, "select id from spaces")).map(s => s.id);
  return [...new Set(scope)].filter(s => (!allowed || allowed.includes(s)) && (!readable || readable.includes(s))).sort();
}

async function workIn({ app, readers }: Audience, space: string, focus?: Focus) {
  // Excluded files are not candidates, even for a literal name.
  let enabled: boolean | undefined;
  const rows = (await all<Source & { body: string; published: number }>(app.db, `select id,space_id,kind,uri,title,hash,meta,
      attention,attention_by,node_level,node_level_by,case when uri like ? then text else '' end as body,
      case when uri like ? and exists (select 1 from kv where key=concat(?,sources.id)) then 1 else 0 end as published
      from sources where space_id=? and kind='work' and deleted_at is null and visibility <> 'private' order by id`,
    `work/${DEF_DIR}/%`, `work/${DEF_DIR}/%`, bindingKey(""), space))
    .filter(r => !closedClassOf("sources", r) && effectiveLevel(r).level !== "ignore" &&
      (!isDefinitionPath(r.uri) || r.published || (enabled ??= acceptsDefinitions(app, space))) &&
      (!focus || isDefinitionPath(r.uri) === (focus === "definitions")));
  if (!rows.length) return [];
  const visible = await readableSourceIdsFor(app, readers, rows.map(r => r.id), space);
  const notes = await notesOf(app, [...visible]);
  const out: Document[] = [];
  const products = new Map<string, number>();
  for (const row of rows) {
    if (!visible.has(row.id)) continue;
    const skip = suppressed(row, notes.get(row.id));
    // A title can have been derived from a blocked line. Do not use it as an alternative route.
    if (skip()) continue;
    const definition = isDefinitionPath(row.uri);
    const meta = json<{ expiresAt?: string; writes?: number; process?: boolean }>(row.meta, {});
    if (meta.expiresAt && Date.parse(meta.expiresAt) <= Date.now() &&
        await (await import("../../sources/products/links.ts")).expired(app, { id: row.id, meta })) continue;
    if (focus === "products") {
      if (meta.process || isCatalogPath(row.uri)) continue;
      products.set(row.id, Number(meta.writes ?? 0));
    }
    const keywords: Term[] = [];
    if (definition) {
      for (const field of definitionFields(row.id, row.uri, row.body, true)) {
        if (typeof field.value !== "string" || !field.value || field.value.length > 1500) continue;
        const line = Number(/#L(\d+)/.exec(field.evidence)?.[1]) || undefined;
        keywords.push({ field: field.field, text: field.value, line, conflict: field.state === "conflict" });
      }
    } else keywords.push({ field: "title", text: row.title });
    const title = keywords.find(k => k.field === "title")?.text ?? row.title;
    out.push({ location: { type: definition ? "definition" : "work", id: row.id, space, title, revision: revision(row.id, row.hash) },
      path: row.uri, keywords, conflict: keywords.some(k => k.conflict) });
  }
  if (products.size) {
    const hints = await (await import("../../sources/products/store.ts")).productTerms(app, space, products);
    for (const doc of out) {
      const hint = hints.get(doc.location.id);
      if (hint) doc.keywords.push({ field: "question", text: hint.question }, { field: "usage", text: hint.scope });
    }
  }
  return out;
}

async function pagesIn({ app, readers }: Audience, space: string): Promise<Document[]> {
  const pages = await all<Page>(app.db, `select id,slug,kind,title,hash,summary,asks from pages p where space_id=?
    and visibility <> 'private' and not exists (select 1 from erasure_items e where e.kind='page'
      and e.ref=p.id and e.state in ('rewrite','masked')) order by id`, space);
  if (!pages.length) return [];
  const hidden = await hiddenPrivateFor(app, readers, "page", pages.map(p => p.id));
  return pages.filter(p => !hidden.has(p.id) && !closedClassOf("pages", p)).map(p => {
    const questions = json<unknown>(p.asks, []);
    return {
      location: { type: classify("pages", p).includes("cases") ? "case" : "page", id: p.id, space, title: p.title, revision: revision(p.id, p.hash) },
      path: p.slug, conflict: false,
      keywords: [{ field: "title", text: p.title }, { field: "about", text: p.summary },
        ...Array.isArray(questions) ? questions.filter(q => typeof q === "string").map(text => ({ field: "question", text })) : []],
    };
  });
}

/** No shared cache or copied bodies. Rebuild using only the current readers' visible metadata. */
export async function catalog(audience: Audience, scope: "all" | "sources" | "pages", focus?: Focus) {
  const docs: Document[] = [];
  if (scope !== "pages" && focus !== "wiki") for (const space of await permitted(audience, "sources.view")) docs.push(...await workIn(audience, space, focus));
  if (scope !== "sources" && (!focus || focus === "wiki")) for (const space of await permitted(audience, "wiki.view")) docs.push(...await pagesIn(audience, space));
  return docs;
}
