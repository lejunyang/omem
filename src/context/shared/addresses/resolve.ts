import type { App } from "../../../core/app.ts";
import { seqEvery } from "../../../core/seq.ts";
import { all, one } from "../../../core/db.ts";
import { mergedPage } from "../../../core/spaces.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { isHiddenPrivate } from "../../../kernel/identity/visibility/private.ts";
import { visibleSourceIds } from "../../../kernel/identity/visibility.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { closedClassOf } from "../../../kernel/modules/context-classes.ts";
import { entryCite, entryCiteOpen } from "../../sources/shared/cites.ts";
import { aliasTargets } from "../../sources/links/cite-anchors.ts";
import { isDefinitionPath } from "../../metrics/definitions.ts";
import { addressOf, hrefFor, sourceRange, type Address } from "./address.ts";
import { evidence, withoutLines } from "./markdown.ts";
import { movedSource, sourceAddress, sourcesAt } from "./source.ts";

type Original = { id: string; space_id: string; kind: string; uri: string; visibility: string; deleted_at: string | null };

/** `id` 是引用该写的编号：经分享来的是入口，不是原件。 */
type Material = { id: string; space: string; original: Original };

/** 链接从来不扩大阅读范围。分享链接保留入口身份，不把原件 id 或所属空间交给接收者。原件一起查，读不到的不在结果里。 */
export async function sourcesForReaders(app: App, refs: readonly string[], readers: readonly string[], spaces?: readonly string[] | null) {
  const found = new Map<string, Material>();
  if (!refs.length || !readers.length || readers.some(r => !r) || !contextActive("sources")) return found;
  const kept = await aliasTargets(app, refs), idOf = (ref: string) => kept.get(ref) ?? ref;
  const rows = new Map((await all<Original>(app.db,
    "select id, space_id, kind, uri, visibility, deleted_at from sources where id in (select value from json_each(?))",
    JSON.stringify(refs.map(idOf)))).map(r => [r.id, r]));
  const open = (row: Original, space: string) => !row.deleted_at && !closedClassOf("sources", row) && (!spaces || spaces.includes(space));
  let originals = [...rows.values()].filter(r => open(r, r.space_id));
  for (const reader of readers) {
    const seen = await visibleSourceIds(app, reader, originals);
    originals = originals.filter(r => seen.has(r.id));
  }
  for (const ref of refs) {
    const original = rows.get(idOf(ref)), entry = original ? null : await entryCite(app, ref);
    if (original && originals.includes(original)) found.set(ref, { id: original.id, space: original.space_id, original });
    if (entry?.original && open(entry.original, entry.entry.spaceId) && await seqEvery(readers, async reader =>
      await can(app, reader, "sources.view", entry.entry.spaceId) && await entryCiteOpen(app, reader, entry) === true))
      found.set(ref, { id: entry.entry.id, space: entry.entry.spaceId, original: entry.original });
  }
  return found;
}
export const sourceForReaders = async (app: App, ref: string, readers: readonly string[], spaces?: readonly string[] | null) =>
  (await sourcesForReaders(app, [ref], readers, spaces)).get(ref) ?? null;

/** 材料和口径的地址按同一批读者一起核，一页几十处引用只查一轮。按去掉行段的地址返回，读不到的不在结果里。 */
export async function evidenceFor(app: App, addresses: readonly Address[], readers: readonly string[], spaces?: readonly string[] | null) {
  const asked = new Map(addresses.filter(a => evidence(a) && (!spaces || spaces.includes(a.space)) &&
    (a.kind === "sources" || contextActive("definitions"))).map(a => [withoutLines(a), a]));
  const refs = await sourcesAt(app, [...asked.values()]), found = new Map<string, Material>();
  const materials = await sourcesForReaders(app, [...new Set(refs.values())], readers, spaces);
  for (const [key, a] of asked) {
    const material = materials.get(refs.get(key) ?? "");
    if (!material) continue;
    const direct = material.id === material.original.id;
    if (material.space !== a.space && (!direct || await movedSource(app, a) !== material.id ||
      !await seqEvery(readers, reader => can(app, reader, "sources.view", a.space)))) continue;
    const def = material.original.kind === "work" && isDefinitionPath(material.original.uri);
    if (!direct || def === (a.kind === "definitions")) found.set(key, material);
  }
  return found;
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
    const range = sourceRange(a.fragment), material = range && (await evidenceFor(app, [a], readers, spaces)).get(withoutLines(a));
    // 历史引用可能已移动到较短的新版。范围在写入时校验，回看时交给原件锚点判断。
    return material ? { type: "source" as const, space: material.space, id: material.id, ...range } : null;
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
