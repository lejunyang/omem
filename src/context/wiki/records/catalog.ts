import { recordText } from "./text.ts";
import type { App } from "../../../core/app.ts";
import { all, dbTurn, one, tx } from "../../../core/db.ts";
import { findSpace } from "../../../core/spaces.ts";
import { HttpError, sha256 } from "../../../core/util.ts";
import { audit, can, requirePerm } from "../../../kernel/identity/permissions.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { listDefinitions, parseDefinition, type Definition } from "../../metrics/definitions.ts";
import { entryLines, filled } from "../../metrics/definition/markdown.ts";
import { visibleRecords } from "../../shared/addresses/records.ts";
import { recordLabel, recordTag } from "../../shared/addresses/record.ts";
import { readableSourceHref, type resolveAddress } from "../../shared/addresses/resolve.ts";
import { getSource, sourceText } from "../../sources/store.ts";
import { workRevision, writeWorkFile } from "../../sources/work.ts";
import { readDefinitionBody, useWikiDefinitions } from "./definitions.ts";
import { acceptsDefinitions } from "../../metrics/accepts.ts";
import { definitionBinding } from "./files.ts";
import { profileDocument } from "./profile.ts";
import { lineDocument } from "./line.ts";

type Kind = "definitions" | "profiles" | "lines";
type Entry = Awaited<ReturnType<typeof listDefinitions>>[number];
export type WikiRecord = {
  slug: string; title: string; kind: Kind; group: string; summary: string; keywords: string[]; updatedAt: string;
  sourceId?: string; table?: string; confirmed?: string | null; pending?: number; layout?: Entry["layout"];
  nameIssues?: Entry["nameIssues"]; status?: string;
};

const clean = (s: string) => recordLabel(s).replace(/[\x00-\x1f]/g, " ").replace(/\s+/g, " ").trim();
const label = (s: string) => Array.from(clean(s).replace(/[\\/#?~]/g, "-")).slice(0, 100).join("") || "未命名";
const slug = (kind: Kind, group: string, title: string, tag: string) =>
  ["~" + kind, group, label(title) + tag].filter(Boolean).join("/");

export const definitionTag = (space: string, id: string) => "~" + sha256(JSON.stringify([space, "definitions", id])).slice(0, 12);
function classification(d: Pick<Definition, "table" | "kind">) {
  if (d.table) return "数据表";
  return d.kind.match(/^(?:指标|维度|事件|数据集|看板|接口|埋点|报表|日志)/)?.[0] ?? "其他口径";
}

/** 仅在原地址已通过 resolveAddress 授权后提供站内跳转，正文请求仍独立核权。 */
export async function recordSlug(app: App, user: string, ref: NonNullable<Awaited<ReturnType<typeof resolveAddress>>>) {
  const space = ref.space;
  if (!contextActive("pages") || !await can(app, user, "wiki.view", space)) return;
  if (ref.type === "profile") return slug("profiles", ref.subject.startsWith("chat:") ? "群聊" : "人物", recordText(ref.title), recordTag(space, "profiles", ref.subject));
  if (ref.type === "line") {
    const line = await one<{ title: string }>(app.db, "select title from items where id=? and space_id=? and kind='line'", ref.id, space);
    if (line) return slug("lines", "", recordText(line.title), recordTag(space, "lines", ref.id));
  }
  if (ref.type === "source" && !ref.from && await useWikiDefinitions(app, space, user)) {
    const s = await getSource(app, ref.id);
    if (s.spaceId !== space || s.visibility !== "space" || s.deletedAt) return;
    if (!acceptsDefinitions(app, space) && !await definitionBinding(app, s.id)) return;
    const d = parseDefinition(s.uri, await sourceText(app, ref.id));
    return slug("definitions", classification(d), d.object, definitionTag(space, ref.id));
  }
}

function purpose(text: string) {
  let about = "", use = "";
  for (const row of entryLines(text)) {
    if (row.section !== "about" && row.section !== "usage") continue;
    const value = clean(row.cells?.usage ?? (row.cells ? "" : row.text)).replace(/^[-* ]+|[`*]|\s*…$/g, "");
    if (!filled(value)) continue;
    if (row.section === "about") about ||= value;
    else use ||= value;
    if (about && use) break;
  }
  return [...new Set([about, use])].filter(Boolean).join("　").slice(0, 240);
}

function definitionRow(d: Entry, text: string): WikiRecord {
  const group = classification(d), title = clean(d.object) || d.table?.name || "未命名口径";
  return { kind: "definitions", sourceId: d.id, group, title,
    slug: slug("definitions", group, title, definitionTag(d.spaceId, d.id)),
    summary: d.layout ? purpose(text) : "", keywords: [d.system, d.kind, d.path, ...d.aliases, ...d.layout?.examples ?? []].map(clean),
    table: d.table?.name ?? undefined, nameIssues: d.nameIssues, pending: d.unsettled.length,
    confirmed: d.lastConfirmed, layout: d.layout, updatedAt: d.updatedAt };
}

async function definitions(app: App, space: string, user: string, texts?: Map<string, string>) {
  if (!await useWikiDefinitions(app, space, user)) return [];
  return (await listDefinitions(app, [space], user, texts)).filter(d => !d.restricted && d.spaceId === space);
}

/** Wiki 树和正文使用相同的空间、用户与可见性。业务记录不会进入通用页面索引或跨空间缓存。 */
export async function wikiRecords(app: App, user: string, space: string): Promise<WikiRecord[]> {
  await requirePerm(app, user, "wiki.view", space);
  const sp = await findSpace(app, space);
  if (!contextActive("pages") || !sp || sp.kind === "worktree") return [];
  const ctx = { app, readers: [user], spaces: [space] };
  const rows: WikiRecord[] = [];
  const bodies = new Map<string, string>();
  for (const d of await definitions(app, space, user, bodies)) rows.push(definitionRow(d, bodies.get(d.id)!));
  if (contextActive("people") && contextActive("sources") && await can(app, user, "sources.view", space)) {
    for (const r of await visibleRecords(ctx, "profiles")) {
      if (r.space !== space || r.type === "line") continue;
      const group = r.type === "person" ? "人物" : "群聊";
      const facts = r.facts.map(f => recordText(f.text)).filter(Boolean);
      rows.push({ kind: "profiles", group, title: recordText(r.title), slug: slug("profiles", group, recordText(r.title), recordTag(space, "profiles", r.key)),
        keywords: [...new Set(r.facts.flatMap(f => [f.topic ?? "", f.text]).map(recordText).filter(Boolean))],
        summary: facts.slice(0, 2).join("　").slice(0, 200), updatedAt: r.facts.map(f => f.updatedAt).sort().at(-1) ?? "" });
    }
  }
  if (contextActive("lines") && contextActive("items") && await can(app, user, "items.view", space)) {
    const lines = (await visibleRecords(ctx, "lines")).filter(r => r.space === space);
    const states = new Map((await all<{ id: string; status: string; updated_at: string }>(app.db,
      "select id,status,updated_at from items where space_id=? and kind='line'", space)).map(x => [x.id, x]));
    for (const r of lines) {
      const state = states.get(r.key);
      if (state) rows.push({ kind: "lines", group: "", title: recordText(r.title), slug: slug("lines", "", recordText(r.title), recordTag(space, "lines", r.key)),
        keywords: [], summary: "", status: state.status, updatedAt: state.updated_at });
    }
  }
  return rows.sort((a, b) => a.title.localeCompare(b.title, "zh-CN") || a.slug.localeCompare(b.slug));
}

const missing = () => new HttpError(404, "找不到当前空间内可读的 Wiki 记录");

async function definitionDocument(app: App, user: string, space: string, tag: string) {
  const matches = (await definitions(app, space, user)).filter(d => definitionTag(space, d.id) === tag);
  if (matches.length !== 1) throw missing();
  const d = matches[0], source = await getSource(app, d.id);
  if (source.spaceId !== space || source.id !== d.id || source.visibility !== "space" || source.deletedAt) throw missing();
  const href = await readableSourceHref(app, source.id, user);
  if (!href) throw missing();
  const { body, revision } = await readDefinitionBody(app, source);
  const editable = acceptsDefinitions(app, space) && await can(app, user, "wiki.write", space) && await can(app, user, "sources.edit", space);
  return { ...definitionRow(d, body), id: d.id, createdAt: source.capturedAt, href, body,
    editable, base: editable ? workRevision(source) : undefined, revision: editable ? revision : undefined };
}

export async function wikiDocument(app: App, user: string, space: string, kind: Kind, tag: string) {
  await requirePerm(app, user, "wiki.view", space);
  if (!contextActive("pages") || !/^~[a-f0-9]{12}$/.test(tag)) throw missing();
  if (kind === "definitions") return definitionDocument(app, user, space, tag);
  const doc = kind === "profiles" ? await profileDocument(app, user, space, tag) : await lineDocument(app, user, space, tag);
  if (!doc) throw missing();
  const group = kind === "lines" ? "" : doc.href.includes("/profiles/群聊/") ? "群聊" : "人物";
  return { ...doc, kind, group, slug: slug(kind, group, doc.title, tag), editable: false };
}

export async function editDefinition(app: App, user: string, space: string, tag: string, edit: {
  base: string; revision: string | null; body: string;
}) {
  return dbTurn(() => tx(app.db, async () => {
    await requirePerm(app, user, "wiki.write", space);
    await requirePerm(app, user, "sources.edit", space);
    const source = await definitionDocument(app, user, space, tag);
    if (source.base !== edit.base || source.revision !== edit.revision) throw new HttpError(409, "口径已修改，请重新打开后合并两版。");
    const row = await getSource(app, source.id);
    const r = await writeWorkFile(app, { spaceId: space, path: row.uri, mode: "replace", text: edit.body, base: edit.base, readers: [user] });
    await audit(app, user, "wiki.definition.edit", r.id, { space, revision: r.revision });
    return { id: r.id, revision: r.revision, coverage: r.coverage };
  }));
}
