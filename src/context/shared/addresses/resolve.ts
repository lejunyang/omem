import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { mergedPage } from "../../../core/spaces.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { isHiddenPrivate } from "../../../kernel/identity/visibility/private.ts";
import { sourceVisible } from "../../../kernel/identity/visibility.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { closedClassOf } from "../../../kernel/modules/context-classes.ts";
import { entryCite, entryCiteOpen } from "../../sources/shared/cites.ts";
import { canonicalSourceId } from "../../sources/links/cite-anchors.ts";
import { isDefinitionPath } from "../../metrics/definitions.ts";
import { addressOf, hrefFor, sourceRange, type Address } from "./address.ts";
import { movedSource, sourceAddress, sourceAt } from "./source.ts";

type Original = { id: string; space_id: string; kind: string; uri: string; visibility: string; deleted_at: string | null };

/** 链接从来不扩大阅读范围。分享链接保留入口身份，不把原件 id 或所属空间交给接收者。 */
export async function sourceForReaders(app: App, ref: string, readers: readonly string[], spaces?: readonly string[] | null) {
  if (!readers.length || !contextActive("sources")) return null;
  const id = await canonicalSourceId(app, ref);
  const original = await one<Original>(app.db, "select id, space_id, kind, uri, visibility, deleted_at from sources where id=?", id);
  const entry = !original ? await entryCite(app, ref) : null;
  const row = original ?? entry?.original;
  if (!row || row.deleted_at || closedClassOf("sources", row)) return null;
  const space = entry?.entry.spaceId ?? row.space_id;
  if (spaces && !spaces.includes(space)) return null;
  for (const reader of readers) {
    if (!reader || !await can(app, reader, "sources.view", space)) return null;
    if ((entry ? await entryCiteOpen(app, reader, entry) : await sourceVisible(app, reader, id)) !== true) return null;
  }
  return { id: entry?.entry.id ?? row.id, space, original: row };
}

/** 只在读者能按地址重新打开时提供复制入口。 */
export async function readableSourceHref(app: App, ref: string, reader: string) {
  const material = await sourceForReaders(app, ref, [reader]);
  if (!material) return;
  const a = await sourceAddress(app, material.id);
  if (a && (a.kind !== "definitions" || contextActive("definitions"))) return hrefFor(a);
}

export async function resolveAddress(app: App, a: Address, readers: readonly string[], spaces?: readonly string[] | null) {
  if (!readers.length || readers.some(r => !r) || !addressOf(hrefFor(a))) return null;
  if (a.kind === "wiki") {
    if (!contextActive("pages")) return null;
    // An absorbed space no longer exists. Match the direct Wiki route: use its
    // recorded destination only while the old space id has not been reused.
    const moved = await mergedPage(app, a.space, a.path);
    const space = moved?.space ?? a.space, path = moved?.slug ?? a.path;
    if (spaces && !spaces.includes(space)) return null;
    for (const reader of readers) if (!await can(app, reader, "wiki.view", space)) return null;
    const { readShelved, resolveSlug } = await import("../../wiki/pages/storage.ts");
    const current = await resolveSlug(app, space, path);
    const slug = current ?? path;
    const id = space + "/" + slug;
    if (current) {
      const page = await one<{ kind: string; slug: string }>(app.db,
        "select kind,slug from pages where id=? and not exists (select 1 from erasure_items e where e.kind='page' and e.ref=pages.id and e.state in ('rewrite','masked','hidden'))", id);
      if (!page || closedClassOf("pages", page)) return null;
      for (const reader of readers) if (await isHiddenPrivate(app, reader, "page", id)) return null;
    } else {
      if (await one(app.db, "select 1 from erasure_items where kind='page' and ref=? and state in ('rewrite','masked','hidden')", id)) return null;
      for (const reader of readers) {
        const kept = await readShelved(app, reader, space, path);
        if (!kept || closedClassOf("pages", { kind: kept.meta.kind ?? "page", slug: path })) return null;
      }
    }
    return { type: "page" as const, space, slug, ...(a.fragment && { fragment: a.fragment }) };
  }
  const space = a.space;
  if (spaces && !spaces.includes(space)) return null;
  if (a.kind === "sources" || a.kind === "definitions") {
    if (!contextActive("sources") || a.kind === "definitions" && !contextActive("definitions")) return null;
    const range = sourceRange(a.fragment);
    if (!range) return null;
    const ref = await sourceAt(app, a);
    if (!ref) return null;
    const material = await sourceForReaders(app, ref, readers, spaces);
    if (!material) return null;
    if (material.space !== space) {
      if (material.id !== material.original.id || await movedSource(app, a) !== material.id) return null;
      for (const reader of readers) if (!await can(app, reader, "sources.view", space)) return null;
    }
    const def = material.original.kind === "work" && isDefinitionPath(material.original.uri);
    if (material.id === material.original.id && def !== (a.kind === "definitions")) return null;
    // 历史引用可能已移动到较短的新版。范围在写入时校验，回看时交给原件锚点判断。
    return { type: "source" as const, space: material.space, id: material.id, ...range };
  }
  if (a.fragment) return null;
  const { visibleRecords } = await import("../../search/objects/records.ts");
  // 改名后可沿用同一份记录的短后缀。只在当前空间可读记录中匹配，冲突不猜。
  const tag = a.path.match(/~[0-9a-f]{12}$/)?.[0];
  const rows = await visibleRecords({ app, readers, spaces: [space] }, a.kind, tag);
  const matches = rows.filter(r => tag ? r.href.endsWith(tag) : r.href.replace(/~[0-9a-f]{12}$/, "") === hrefFor(a));
  if (matches.length !== 1) return null;
  const hit = matches[0];
  if (a.kind === "lines") return { type: "line" as const, space, id: hit.key };
  if (a.path.includes("/") && !a.path.startsWith(hit.type === "chat" ? "群聊/" : "人物/")) return null;
  return { type: "profile" as const, space, subject: hit.key, title: hit.title, facts: hit.facts };
}
