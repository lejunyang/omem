import { seqEach } from "../../core/seq.ts";
import { readableSourceQuery, restrictedSourceFilter, type Visibility } from "../../kernel/identity/visibility.ts";
import { prepareArchive, finishArchive, movable, moveSource } from "./intake/archive.ts";
import { applyAttentionRules, effectiveLevel, relocateNotes } from "./intake/attention.ts";
import { levelSql } from "./intake/level-sql.ts";
import { goneAnchors, relocateAnchors } from "./links/cite-anchors.ts";
import { wikiDefinitions } from "./catalog/wiki-definitions.ts";
import { definitionBinding, removeDefinition } from "../wiki/records/files.ts";
import { catalogSourceChanged, watchCatalog } from "./catalog.ts";
import { aliasTarget } from "./links/duplicates.ts";
import { forgetDirectLines } from "./intake/direct-lines.ts";
import { forgetVersions, keepVersion } from "./versions.ts";
import type { App } from "../../core/app.ts";
import { all, one, run, tx, withinTx, stmt } from "../../core/db.ts";
import { HttpError, json, newId, now, sameJson, sha256, sliceLines } from "../../core/util.ts";
import { terms } from "../search/tokenize.ts";
import { textIndex, type TextRecord } from "../search/text-index.ts";
import { dropSourceRows, indexSourceRows } from "../search/rows/materials.ts";
import { readProcess } from "../search/read-process.ts";
import { vectorIndex } from "../search/vectors/vectors.ts";
import { sourceDisplaySchema } from "../../kernel/modules/plugins/catalog/formats.ts";
import { chatWindows, chunkSource } from "./chunk.ts";
import { labelPattern } from "../../kernel/identity/capture/labels.ts";
import { materialBlock } from "../../kernel/identity/capture/blocks.ts";
import { classExclusion, closedClassRules } from "../../kernel/modules/context-classes.ts";

export const SOURCE_KINDS = ["doc", "code", "chat", "note", "web", "image", "conversation", "event", "meeting", "activity", "work"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];
export type Source = {
  id: string;
  spaceId: string;
  kind: SourceKind;
  uri: string;
  title: string;
  mime: string | null;
  hash: string;
  meta: Record<string, unknown>;
  capturedAt: string;
  updatedAt: string;
  deletedAt: string | null;
  lines?: number;
  /** focus / reference / ignore (null = normal), and who set it (sources/attention.ts). */
  attention?: string | null;
  attentionBy?: string | null;
  /** The level of the nearest folder above it (catalog node), and the level that counts. */
  nodeLevel?: string | null;
  nodeLevelBy?: string | null;
  level?: { level: string; by: string | null; inherited: boolean };
  /** restricted: only its viewers and the space's managers; lark-access: a Feishu document read in full only by those Feishu lets view it; private: 仅私下 (src/kernel/identity/visibility.ts). */
  visibility?: Visibility;
};
type Row = {
  visibility?: string | null;
  attention?: string | null;
  attention_by?: string | null;
  node_level?: string | null;
  node_level_by?: string | null;
  id: string;
  space_id: string;
  kind: string;
  uri: string;
  title: string;
  mime: string | null;
  hash: string;
  text?: string;
  meta: string;
  captured_at: string;
  updated_at: string;
  deleted_at: string | null;
};
const toSource = (r: Row): Source => ({
  id: r.id,
  spaceId: r.space_id,
  kind: r.kind as SourceKind,
  uri: r.uri,
  title: r.title,
  mime: r.mime,
  hash: r.hash,
  meta: json(r.meta, {}),
  capturedAt: r.captured_at,
  updatedAt: r.updated_at,
  deletedAt: r.deleted_at,
  lines: r.text === undefined ? undefined : r.text.split("\n").length,
  attention: r.attention ?? null,
  attentionBy: r.attention_by ?? null,
  nodeLevel: r.node_level ?? null,
  nodeLevelBy: r.node_level_by ?? null,
  level: effectiveLevel(r),
  visibility: (r.visibility ?? "space") as Visibility,
});
const COLS = "id,space_id,kind,uri,title,mime,hash,meta,captured_at,updated_at,deleted_at,attention,attention_by,node_level,node_level_by,visibility";

export type UpsertInput = {
  /** Automatic collection; explicit imports leave this unset. */
  archive?: boolean;
  /** An account-specific capture has already selected a permitted destination. */
  captureUserId?: string;
  spaceId: string;
  kind: SourceKind;
  uri: string;
  title: string;
  text: string;
  mime?: string | null;
  meta?: Record<string, unknown>;
  /**
   * The stored text this one was made from, when the caller read it anyway (a chat it appended to):
   * spares reading it again for the partial reindex. Used only when its hash is the stored one.
   */
  previousText?: string;
  /**
   * A text that goes on from what a copy has (a chat: what it had, and the new lines): which copy that was, null when
   * there was none. Were it to be written over another one, everything in that would be gone: `WrittenElsewhere` instead.
   */
  goesOn?: string | null;
};
export type UpsertResult = { id: string; status: "created" | "updated" | "unchanged" };

/**
 * What a source is on its platform, whoever captured it into whichever space (docs/v2/kernel/multi-user.md,
 * “多用户采集与去重”): a Feishu chat, document, meeting, minutes or event by its own id, a web page by
 * its address. Null for what has no such identity (notes, uploads, code).
 */
export function originKeyOf(input: { kind: string; uri: string; meta?: Record<string, unknown> }): string | null {
  // A month put aside: `@2026-11`, or `@2026-11~2` when that month already had one (lark-chat-roll.ts).
  const chat = /^lark:(oc_[\w-]+(?:@\d{4}-\d{2}(?:~\d+)?)?)$/.exec(input.uri);
  if (chat) return `lark:chat:${chat[1]}`;
  if (/^lark:(meeting|minutes):/.test(input.uri)) return input.uri;
  if (input.uri.startsWith("lark:calendar:")) return `lark:event:${input.uri.slice(14)}`;
  // A document carrying other files' content (sheet tables, synced blocks) as its reader saw them:
  // that reader's copy, never handed to someone else as theirs. (Bitables stay links, lark-docs.ts.)
  const reader = input.meta?.perReader ? `#${String(input.meta?.capturedBy ?? "owner")}` : "";
  const doc = input.meta?.documentId;
  if (input.kind === "doc" && typeof doc === "string" && doc) return `lark:doc:${doc}${reader}`;
  if (input.kind === "web" && /^https?:\/\//.test(input.uri)) return `url:${input.uri.replace(/#.*$/, "").replace(/\/+$/, "")}`;
  // Captured from a connected platform by a plugin (agents/tools.ts saveSourceFor): its address there.
  if (typeof input.meta?.originKey === "string" && input.meta.originKey) return input.meta.originKey;
  return null;
}

/** Whose capture it is, when the material says (a document read with someone's own connection). */
const capturer = (input: UpsertInput) => (typeof input.meta?.capturedBy === "string" ? input.meta.capturedBy : undefined);

/** Where it is filed there is a copy already, and the text does not go on from that one (`goesOn`): read it, and write again. */
export class WrittenElsewhere extends Error {
  readonly id: string;
  constructor(id: string) {
    super(`这段内容要写进 ${id}，却不是接着它的正文写的`);
    this.id = id;
  }
}

/**
 * Store the latest version of a source and rebuild its chunks/index. This table has the newest
 * original only (what a document said before is in versions.ts); conversation sources append.
 */
export async function upsertSource(app: App, input: UpsertInput, opts?: { forgetOnTextChange?: boolean; definitionIndex?: boolean }): Promise<UpsertResult> {
  watchCatalog(app);
  const prepared = await prepareArchive(app, input);
  if (prepared) {
    if (prepared.sourceId && (await getSource(app, prepared.sourceId)).spaceId !== prepared.input.spaceId) {
      // What was captured is written at this address there, below: it has to be this source's own.
      await movable(app, prepared.sourceId, prepared.input.spaceId, undefined, true);
      await moveSource(app, prepared.sourceId, prepared.input.spaceId, prepared.reason, prepared.mode, prepared.ruleId);
    }
    input = prepared.input;
  }
  const text = input.text.replace(/\r\n?/g, "\n");
  const hash = sha256(text);
  const existing = await one<{ id: string; kind: string; hash: string; meta: string; title: string; mime: string | null; deleted_at: string | null }>(
    app.db,
    "select id, kind, hash, meta, title, mime, deleted_at from sources where space_id = ? and uri = ?",
    input.spaceId,
    input.uri,
  );
  if (input.goesOn !== undefined && existing && !existing.deleted_at && existing.id !== input.goesOn) throw new WrittenElsewhere(existing.id);
  if (existing?.kind === "work" && !opts?.definitionIndex && await definitionBinding(app, existing.id))
    throw new HttpError(409, "这份口径已由 Wiki 维护，请打开数据口径编辑正文。");
  // Deleted on purpose (kernel/identity/capture/blocks.ts): what collects by itself does not bring it back; someone adding it by hand does.
  const collected = input.archive || input.kind === "chat" || input.kind === "conversation" || !!input.meta?.originKey;
  const blocked = collected && (!existing || !!existing.deleted_at)
    && await materialBlock(app, { spaceId: input.spaceId, userId: input.captureUserId ?? capturer(input) }, { uri: input.uri, originKey: originKeyOf(input) });
  if (blocked) return { id: existing?.id ?? blocked.sourceId, status: "unchanged" };
  // 看过哪些段落（guard.ts）跟着这份材料走，改了哪段再看哪段。
  const { guard, ...was } = json<Record<string, unknown>>(existing?.meta ?? "", {}), meta = { ...input.meta, ...(guard ? { guard } : {}) };
  const parsed = input.meta?.parser || was.parser;
  const sameFormat = !parsed || (!!existing && sameJson(was, input.meta ?? {}) && existing.title === input.title && existing.mime === (input.mime ?? null));
  const sameTitle = input.kind !== "work" || existing?.title === input.title;
  if (existing && existing.hash === hash && !existing.deleted_at && sameFormat && sameTitle) {
    if (prepared) await finishArchive(app, existing.id, prepared);
    return { id: existing.id, status: "unchanged" };
  }
  const id = existing?.id ?? newId("s");
  const at = now();
  // Notes follow their passage when a document changed (chats only grow, their lines stay).
  const before = existing && !existing.deleted_at && !["chat", "conversation", "activity"].includes(input.kind) && await one(app.db, "select 1 from source_notes where source_id = ? and line_start is not null limit 1", id)
    ? await sourceText(app, id)
    : null;
  // A chat that grew (or had a few lines rewritten) keeps the chunks none of whose lines changed.
  const chatBefore = existing && !existing.deleted_at && existing.kind === "chat" && input.kind === "chat" && !parsed
    ? (input.previousText !== undefined && sha256(input.previousText.replace(/\r\n?/g, "\n")) === existing.hash ? input.previousText.replace(/\r\n?/g, "\n") : await sourceText(app, id))
    : null;
  await withinTx(app.db, async () => {
    const patched = chatBefore !== null && await patchChatIndex(app, id, input.spaceId, input.uri, input.title, chatBefore, text);
    if (existing) {
      if (!patched) await clearIndex(app, id);
      if (existing.kind === "doc" && existing.hash !== hash) await forgetDirectLines(app.db, id);
      if (!existing.deleted_at && existing.hash !== hash) {
        // Reprocessing can cover what was visible before. Never write that text to a new history file.
        if (opts?.forgetOnTextChange) await forgetVersions(app, id);
        else await keepVersion(app, existing, at);
      }
      await run(
        app.db,
        "update sources set kind=?, title=?, mime=?, hash=?, text=?, meta=?, updated_at=?, deleted_at=null, origin_key=coalesce(?, origin_key) where id=?",
        input.kind,
        input.title,
        input.mime ?? null,
        hash,
        text,
        JSON.stringify(meta),
        at,
        originKeyOf(input),
        id,
      );
    } else {
      await run(
        app.db,
        "insert into sources(id,space_id,kind,uri,title,mime,hash,text,meta,captured_at,updated_at,origin_key) values(?,?,?,?,?,?,?,?,?,?,?,?)",
        id,
        input.spaceId,
        input.kind,
        input.uri,
        input.title,
        input.mime ?? null,
        hash,
        text,
        JSON.stringify(input.meta ?? {}),
        at,
        at,
        originKeyOf(input),
      );
      // Another month of a chat kept 仅私下, or a file sent in it, is so from the start (context/shared/range.ts), and
      // what its owner's capture settings keep 仅私下 (intake/capture-scope.ts).
      await run(app.db, `update sources set visibility = 'private', visibility_at = ? where id = ? and (? = 'private' or exists (select 1 from sources c
        where c.space_id = ? and c.uri = ? and c.kind = 'chat' and c.visibility = 'private' and c.id <> sources.id))`, at, id, String(input.meta?.captureScope ?? ""), input.spaceId, input.uri.replace(/[@/].*$/, ""));
    }
    if (!patched) await writeIndex(app, id, input.spaceId, input.kind, input.uri, input.title, text, input.meta);
    if (before !== null) await relocateNotes(app, id, before, text);
    if (existing) await relocateAnchors(app, id, text);
  });
  if (!["code", "conversation", "activity", "work"].includes(input.kind)) await applyAttentionRules(app, id, { ...input, text });
  if (prepared) await finishArchive(app, id, prepared);
  else if (!existing &&!["code", "conversation", "activity", "work", "chat"].includes(input.kind)) {
    await run(app.db, "insert or ignore into source_routes(source_id,origin_space,mode,reason,decision_hash) values(?,?,'manual','导入时指定空间',?)", id, input.spaceId, hash);
  }
  await app.emit({ type: "changed", entity: "source", id, spaceId: input.spaceId });
  return { id, status: existing ? "updated" : "created" };
}

/** Chunks, full-text rows, symbols and references for one source, and the rows it is found by when it is (caller holds the transaction). */
async function writeIndex(app: App, id: string, spaceId: string, kind: SourceKind, uri: string, title: string, text: string, meta?: Record<string, unknown>) {
  const display = meta?.parser && meta.display ? sourceDisplaySchema.safeParse(meta.display).data : undefined;
  const { chunks, outline } = chunkSource(kind, uri, title, text, display);
  const insChunk = stmt(app.db, "insert into chunks(source_id,space_id,ord,kind,title,path,line_start,line_end,text) values(?,?,?,?,?,?,?,?,?)");
  const records: TextRecord[] = [];
  await seqEach(chunks, async (c, i) => {
    const r = await insChunk.run(id, spaceId, i, c.kind, c.title, c.path, c.lineStart, c.lineEnd, c.text);
    records.push({ id: String(r.lastInsertRowid), spaceId, titleTerms: terms(`${title} ${c.title} ${c.path} ${uri}`), bodyTerms: terms(c.text) });
  });
  await (await textIndex(app)).put("chunk", records);
  if (outline) {
    const insSym = stmt(app.db, "insert into symbols(source_id,space_id,name,qname,kind,line_start,line_end,signature,exported) values(?,?,?,?,?,?,?,?,?)");
    for (const s of outline.symbols) await insSym.run(id, spaceId, s.name, s.qname, s.kind, s.lineStart, s.lineEnd, s.signature, s.exported ? 1 : 0);
    const insRef = stmt(app.db, "insert into code_refs(source_id,space_id,from_qname,to_name,kind,line,qualifier,bindings) values(?,?,?,?,?,?,?,?)");
    for (const r of outline.refs) await insRef.run(id, spaceId, r.fromQname, r.toName, r.kind, r.line, r.qualifier ?? null, r.bindings ? JSON.stringify(r.bindings) : null);
  }
  await indexSourceRows(app, id, { kind, uri });
}

/**
 * Reindex a chat whose text went from `before` to `text` without clearing it: chat windows (chunk.ts
 * chatWindows) depend only on the line count, so a window whose place and lines are unchanged keeps its
 * row, its vector and its full-text entry; only the others are deleted and written again. The result
 * is the rows writeIndex would write. A big chat grows by a line per message, and clearing it cost a
 * delete of thousands of rows and a full re-embedding each time. False (nothing done) when the stored
 * chunks are not what chunkChat made of `before`, the chat shrank, or nothing would be kept: the
 * caller rebuilds it whole then. Inside the caller's transaction.
 */
async function patchChatIndex(app: App, id: string, spaceId: string, uri: string, title: string, before: string, text: string): Promise<boolean> {
  const old = before.split("\n");
  const lines = text.split("\n");
  if (lines.length < old.length) return false;
  const rows = await all<{ id: number; space_id: string; ord: number; kind: string; title: string; path: string; line_start: number; line_end: number }>(
    app.db, "select id, space_id, ord, kind, title, path, line_start, line_end from chunks where source_id = ? order by ord", id);
  const was = chatWindows(old);
  if (rows.length !== was.length || rows.some((r, i) => r.ord !== i || r.space_id !== spaceId || r.kind !== "message" || r.title !== title || r.path !== "" || r.line_start !== was[i][0] || r.line_end !== was[i][1])) return false;
  // changedUpTo[k]: how many of the first k old lines differ in the new text.
  const changedUpTo = new Int32Array(old.length + 1);
  for (let k = 0; k < old.length; k++) changedUpTo[k + 1] = changedUpTo[k] + (old[k] === lines[k] ? 0 : 1);
  const now = chatWindows(lines);
  const keep = now.map(([a, b], i) => i < rows.length && rows[i].line_start === a && rows[i].line_end === b && b <= old.length && changedUpTo[b] === changedUpTo[a - 1]);
  if (!keep.some(Boolean)) return false;
  const gone = rows.filter((r) => !keep[r.ord]).map((r) => r.id);
  if (gone.length) {
    vectorIndex().forget(gone);
    await (await textIndex(app)).remove("chunk", gone.map(String));
    const del = stmt(app.db, "delete from chunks where id = ?");
    for (const g of gone) await del.run(g);
  }
  const insChunk = stmt(app.db, "insert into chunks(source_id,space_id,ord,kind,title,path,line_start,line_end,text) values(?,?,?,?,?,?,?,?,?)");
  const records: TextRecord[] = [];
  await seqEach(now, async ([a, b], i) => {
    if (keep[i]) return;
    const body = lines.slice(a - 1, b).join("\n");
    const r = await insChunk.run(id, spaceId, i, "message", title, "", a, b, body);
    records.push({ id: String(r.lastInsertRowid), spaceId, titleTerms: terms(`${title} ${title}  ${uri}`), bodyTerms: terms(body) });
  });
  await (await textIndex(app)).put("chunk", records);
  return true;
}

/** Rebuild one stored source's index from its text, inside the caller's transaction (merging libraries). */
export async function reindexSource(app: App, id: string) {
  const s = await one<{ space_id: string; kind: string; uri: string; title: string; text: string; meta: string; deleted_at: string | null }>(app.db, "select space_id, kind, uri, title, text, meta, deleted_at from sources where id = ?", id);
  await clearIndex(app, id);
  if (s && !s.deleted_at) await writeIndex(app, id, s.space_id, s.kind as SourceKind, s.uri, s.title, s.text, json(s.meta, {}));
}

async function clearIndex(app: App, id: string) {
  const rows = await all<{ id: number }>(app.db, "select id from chunks where source_id = ?", id);
  vectorIndex().forget(rows.map((r) => r.id));
  await (await textIndex(app)).remove("chunk", rows.map(r => String(r.id)));
  await run(app.db, "delete from chunks where source_id = ?", id);
  await run(app.db, "delete from symbols where source_id = ?", id);
  await run(app.db, "delete from code_refs where source_id = ?", id);
}

/** Removing an original keeps a small tombstone so old citations explain themselves. */
export async function deleteSource(app: App, id: string) {
  const s = await getSource(app, id);
  await tx(app.db, () => deleteSourceInTransaction(app, id));
  await app.emit({ type: "changed", entity: "source", id, spaceId: s.spaceId });
}

/** The same tombstone inside the caller's transaction; the caller emits the change once it commits. */
export async function deleteSourceInTransaction(app: App, id: string) {
  await removeDefinition(app, id);
  await clearIndex(app, id);
  await dropSourceRows(app, id);
  await run(app.db, "delete from work_products where source_id=?", id);
  await run(app.db, "update sources set text = '', deleted_at = ?, updated_at = ? where id = ?", now(), now(), id);
  await forgetVersions(app, id);
  await forgetDirectLines(app.db, id);
  await goneAnchors(app, id);
}

/** Remove an original and its index without a tombstone (temporary copies nothing cites for long). */
export async function purgeSource(app: App, id: string) {
  await tx(app.db, async () => {
    await removeDefinition(app, id);
    await clearIndex(app, id);
    await dropSourceRows(app, id);
    await run(app.db, "delete from sources where id = ?", id);
    await forgetVersions(app, id);
    await forgetDirectLines(app.db, id);
    await goneAnchors(app, id);
  });
  await catalogSourceChanged(app, id, { gone: true });
}

/**
 * Purge several, in one transaction, until `budgetMs` is spent: how many went (at least one). On a
 * large library with vectors whose pages are not cached, one source's rows take a few hundred ms to
 * delete, so the caller purges thousands a batch at a time and lets the event loop run between.
 */
export async function purgeSources(app: App, ids: string[], budgetMs = Infinity) {
  const start = performance.now();
  let n = 0;
  await tx(app.db, async () => {
    for (const id of ids) {
      await removeDefinition(app, id);
      await clearIndex(app, id);
      await dropSourceRows(app, id);
      await run(app.db, "delete from sources where id = ?", id);
      await forgetVersions(app, id);
      await forgetDirectLines(app.db, id);
      await goneAnchors(app, id);
      n++;
      if (performance.now() - start >= budgetMs) break;
    }
  });
  for (const id of ids.slice(0, n)) await catalogSourceChanged(app, id, { gone: true });
  return n;
}

/** A source by id; an id merged into another source (sources/duplicates.ts) gives that source. */
export async function getSource(app: App, id: string): Promise<Source> {
  const r = await one<Row>(app.db, `select ${COLS} from sources where id = ?`, await aliasTarget(app, id) ?? id);
  if (!r) throw new HttpError(404, `材料不存在：${id}`);
  return toSource(r);
}

export async function findSourceByUri(app: App, spaceId: string, uri: string): Promise<Source | null> {
  const r = await one<Row>(app.db, `select ${COLS} from sources where space_id = ? and uri = ?`, spaceId, uri);
  return r ? toSource(r) : null;
}

type LocalDoc = Pick<Row, "id" | "title" | "updated_at" | "meta">;

/** A doc already in the space, found by its link, its token or its document id.
 * The URL can be under a different host, so it needs a suffix search. Keep it on the compact
 * index, apart from the lookup by moved id, and fetch full metadata only for matching rows. */
export async function findDocumentCopy(app: App, spaceId: string, suffix: string, token: string, includeMoved: boolean): Promise<LocalDoc | undefined> {
  const path = "%" + suffix;
  const rows = await readProcess(app, "documents").request<LocalDoc[]>({
    op: "sql", stage: "document-copy",
    sql: `select id, title, updated_at, meta from sources where id in (
      select d.id from (
        select id, uri, json_extract(meta,'$.token') token, json_extract(meta,'$.documentId') doc_id
          from sources indexed by sources_doc_lookup where space_id=? and kind='doc' and deleted_at is null
        union all
        select id, uri, json_extract(meta,'$.token') token, json_extract(meta,'$.documentId') doc_id
          from sources where id in (select source_id from source_locations where origin_space=?) and kind='doc' and deleted_at is null
      ) d where d.uri like ? or d.uri like ? or d.uri like ? or d.token=? or d.doc_id=?
    ) order by updated_at desc limit 1`,
    params: [spaceId, includeMoved ? spaceId : "", path, path + "?%", path + "#%", token, token],
  }, 30_000);
  return rows[0];
}

export type SourceUriLookup = { uri: string; space?: string };

/** Exact URI first, then shortest matching suffix. Suffixes may scan the library, so resolve
 * the batch in the shared read-only process. The returned IDs correspond to the input order. */
export async function resolveSourceUris(app: App, lookups: SourceUriLookup[]) {
  const keys = lookups.map(q => ({ uri: q.uri.replace(/^\.\//, ""), space: q.space || null }));
  const rows = await readProcess(app).request<{ id: string | null }[]>({ op: "sql", params: [JSON.stringify(keys)],
    sql: `with requested as (select key, json_extract(value,'$.uri') uri, json_extract(value,'$.space') space from json_each(?))
      select coalesce(
        (select s.id from sources s where s.uri=q.uri and (q.space is null or s.space_id=q.space)
          and s.deleted_at is null order by s.updated_at desc limit 1),
        (select s.id from sources s where s.uri like '%/' || q.uri and (q.space is null or s.space_id=q.space)
          and s.deleted_at is null order by length(s.uri) limit 1)
      ) id from requested q order by q.key` });
  return rows.map(row => row.id);
}

export async function sourceText(app: App, id: string): Promise<string> {
  return (await one<{ text: string }>(app.db, "select text from sources where id = ?", id))?.text ?? "";
}

/** Lines `from`–`to` (default: all); `last` takes the last that many lines instead (a chat's latest). */
export async function readSource(app: App, id: string, from?: number, to?: number, last?: number) {
  const source = await getSource(app, id);
  const text = await sourceText(app, source.id);
  const total = text ? text.split("\n").length : 0;
  const start = Math.max(1, last ? total - last + 1 : (from ?? 1));
  const end = Math.min(total, to ?? total);
  return { source: { ...source, lines: total }, lineStart: start, lineEnd: end, text: total ? sliceLines(text, start, end) : "" };
}

export async function listSources(app: App, opts: { browse?: boolean; userId?: string; readers?: readonly string[]; spaceId?: string; spaceIds?: string[] | null; kind?: string; q?: string; workBody?: boolean; limit?: number; offset?: number; includeDeleted?: boolean; updatedSince?: string; level?: string; label?: string }) {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (opts.readers && opts.readers.length > 1) {
    // Use the same intersection for the total and the page, before LIMIT.
    const q = await readableSourceQuery(app, opts.readers, opts.spaceId);
    where.push(`sources.id in (${q.sql})`);
    params.push(...q.params);
  } else if (opts.userId) {
    const filter = await restrictedSourceFilter(app, opts.userId);
    where.push(filter.sql);
    params.push(...filter.params);
  }
  if (opts.spaceId) {
    where.push("space_id = ?");
    params.push(opts.spaceId);
  }
  // Several spaces, or every one (null); never the temporary index of a branch being worked on.
  if (opts.spaceIds !== undefined) {
    where.push("space_id not in (select id from spaces where kind = 'worktree')");
    if (opts.spaceIds) { where.push("space_id in (select value from json_each(?))"); params.push(JSON.stringify(opts.spaceIds)); }
  }
  if (opts.level) {
    where.push(opts.level === "normal" ? `${levelSql("sources")} is null` : `${levelSql("sources")} = ?`);
    if (opts.level !== "normal") params.push(opts.level);
  }
  if (opts.browse && opts.userId) {
    const omit = await wikiDefinitions(app, opts.userId, opts.spaceId, opts.kind);
    if (omit) { where.push(`not (${omit.sql})`); params.push(...omit.params); }
  }
  if (opts.kind) {
    where.push("kind = ?");
    params.push(opts.kind);
  }
  if (opts.label) {
    where.push("meta like ?");
    params.push(labelPattern(opts.label));
  }
  if (opts.updatedSince) {
    where.push("updated_at >= ?");
    params.push(opts.updatedSince);
  }
  if (!opts.includeDeleted) where.push("deleted_at is null");
  // A deliberate work-file lookup also covers process notes excluded from the normal search index.
  // Keep the same visibility predicate for hits and totals and prefer exact title/path hits.
  const workQuery = opts.workBody && opts.kind === "work" && opts.q ? "%" + opts.q.replace(/[!%_]/g, "!$&") + "%" : null;
  if (workQuery) {
    where.push("(lower(title) like lower(?) escape '!' or lower(uri) like lower(?) escape '!' or lower(text) like lower(?) escape '!')");
    params.push(workQuery, workQuery, workQuery);
  } else if (opts.q) {
    where.push("(title like ? or uri like ?)");
    params.push(`%${opts.q}%`, `%${opts.q}%`);
  }
  // Subclasses that are off (data definitions, cases, chats… src/kernel/modules/context-classes.ts) are not listed.
  const closed = classExclusion(closedClassRules("sources"), { kind: "kind", uri: "uri" });
  if (closed) {
    where.push(closed.sql);
    params.push(...closed.params);
  }
  const rank = workQuery ? "case when lower(title) like lower(?) escape '!' or lower(uri) like lower(?) escape '!' then 0 else 1 end, " : "";
  const sql = `select ${COLS}, length(text) - length(replace(text, char(10), '')) + 1 as line_count
    from sources ${where.length ? "where " + where.join(" and ") : ""} order by ${rank}${opts.updatedSince || workQuery ? "updated_at desc, uri" : "uri"} limit ? offset ?`;
  const lim = Math.min(opts.limit ?? 500, 5000);
  const rows = await all<Row & { line_count: number }>(app.db, sql, ...params, ...(workQuery ? [workQuery, workQuery] : []), lim, opts.offset ?? 0);
  const total = (await one<{ n: number }>(app.db, `select count(*) n from sources ${where.length ? "where " + where.join(" and ") : ""}`, ...params))?.n ?? 0;
  return { total, sources: rows.map((r) => ({ ...toSource(r), lines: r.line_count })) };
}

/**
 * Every path of a space at once, for the directory tree of a repository: a tree built from one
 * page is wrong (folder counts, missing folders), and paging a collapsed tree never scrolls.
 * Only what the tree shows, no line counts (those scan every text).
 */
export async function listSourcePaths(app: App, opts: { browse?: boolean; userId?: string; spaceId: string; kind?: string; q?: string }) {
  const where = ["space_id = ?", "deleted_at is null"];
  const params: string[] = [opts.spaceId];
  if (opts.userId) {
    const filter = await restrictedSourceFilter(app, opts.userId);
    where.push(filter.sql);
    params.push(...filter.params);
  }
  if (opts.browse && opts.userId) {
    const omit = await wikiDefinitions(app, opts.userId, opts.spaceId, opts.kind);
    if (omit) { where.push(`not (${omit.sql})`); params.push(...omit.params); }
  }
  if (opts.kind) where.push("kind = ?"), params.push(opts.kind);
  if (opts.q) where.push("(title like ? or uri like ?)"), params.push(`%${opts.q}%`, `%${opts.q}%`);
  return all<{ id: string; kind: string; uri: string; title: string; updatedAt: string }>(
    app.db,
    `select id, kind, uri, title, updated_at as updatedAt from sources where ${where.join(" and ")} order by uri limit 200000`,
    ...params,
  );
}

export async function sourceOutline(app: App, id: string) {
  const symbols = await all<{ name: string; qname: string; kind: string; line_start: number; line_end: number; signature: string; exported: number }>(
    app.db,
    "select name,qname,kind,line_start,line_end,signature,exported from symbols where source_id = ? order by line_start",
    id,
  );
  const sections = await all<{ title: string; path: string; line_start: number; line_end: number; kind: string }>(
    app.db,
    "select title,path,line_start,line_end,kind from chunks where source_id = ? order by ord",
    id,
  );
  return { symbols, sections };
}

/**
 * How far an appended source (a chat) has been handed to the ingest role: the line count when a run
 * last started reading it. Two capture paths see the same message (the bot as it arrives, the
 * owner's poll minutes later) and each asks for the chat to be digested; without this the second
 * run reads the lines the first one already did.
 */
export const ingestedTo = async (app: App, id: string) => Number((await one<{ value: string }>(app.db, "select value from kv where key = ?", `ingest_to:${id}`))?.value ?? 0);
export const sourceLineCount = async (app: App, id: string) => (await one<{ n: number }>(app.db, "select length(text) - length(replace(text, char(10), '')) + 1 n from sources where id = ?", id))?.n ?? 0;
export async function markIngestedTo(app: App, id: string, endGiven?: Awaited<ReturnType<typeof sourceLineCount>>) {
  const end = endGiven === undefined ? await sourceLineCount(app, id) : endGiven;
  await run(app.db, "insert into kv(key, value) values(?, ?) on conflict(key) do update set value = excluded.value", `ingest_to:${id}`, String(end));
}
/**
 * What finished ingest runs read of a source, per person (kv `ingest_read:<user>:<id>`): merged line
 * ranges (a chat from where its new lines began, a document whole) and the version last read. Unlike
 * `ingestedTo`, a failed run, a skipped one (“only searchable”, “ignore”, auto-ingest off) or one still
 * waiting adds nothing: later runs take what 整理 read from its findings and read the rest as it is
 * (loops/flows/follow/findings.ts, items/expiry.ts, sources/chat-brief.ts).
 */
export type IngestReads = { r: [number, number][]; v: string | null };
const ingestReadKey = (userId: string, id: string) => `ingest_read:${userId}:${id}`;
export async function ingestRead(app: App, userId: string, id: string): Promise<IngestReads> {
  const v = (await one<{ value: string }>(app.db, "select value from kv where key = ?", ingestReadKey(userId, id)))?.value;
  try {
    const o = v ? (JSON.parse(v) as IngestReads) : null;
    return { r: (o?.r ?? []).filter((x) => Array.isArray(x) && x.length === 2), v: o?.v ?? null };
  } catch { return { r: [], v: null }; }
}
export async function noteIngestRead(app: App, userId: string, reads: { sourceId: string; from: number; to: number; version: string }[]) {
  for (const x of reads) {
    if (!(x.to >= x.from && x.from >= 1)) continue;
    const merged: [number, number][] = [];
    for (const [a, b] of [...(await ingestRead(app, userId, x.sourceId)).r, [x.from, x.to] as [number, number]].sort((m, n) => m[0] - n[0])) {
      const last = merged.at(-1);
      if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
      else merged.push([a, b]);
    }
    // A chat read in order is one range; gaps are batches that failed. The newest ranges are kept.
    await run(app.db, "insert into kv(key, value) values(?, ?) on conflict(key) do update set value = excluded.value", ingestReadKey(userId, x.sourceId),
      JSON.stringify({ r: merged.slice(-50), v: x.version } satisfies IngestReads));
  }
}
export const ingestReadRanges = async (app: App, id: string, userId: string) => (await ingestRead(app, userId, id)).r;
export async function markIngestRead(app: App, id: string, from: number, to: number, userId: string) {
  await withinTx(app.db, async () => {
    const version = (await one<{ updated_at: string }>(app.db, "select updated_at from sources where id = ?", id))?.updated_at ?? "";
    await noteIngestRead(app, userId, [{ sourceId: id, from, to, version }]);
  });
}
/**
 * Keep the first unread line and its arrival time across appends, even before a poll queues ingest.
 */
export async function appendedRange(app: App, existing: { id: string; meta: Record<string, unknown> } | null | undefined, firstNew: number) {
  const before = existing?.meta.appendedFrom;
  if (existing && typeof before === "number" && before < firstNew && await ingestedTo(app, existing.id) < before)
    return { appendedFrom: before, unreadSince: existing.meta.unreadSince ?? Date.now() };
  return { appendedFrom: firstNew, unreadSince: Date.now() };
}

/** Append lines to a conversation-like source (chat transcripts). */
export async function appendToSource(app: App, input: Omit<UpsertInput, "text"> & { lines: string[] }) {
  try { return await appendTo(app, input); } catch (e) {
    // Filed in another space since: after what it has there.
    if (!(e instanceof WrittenElsewhere)) throw e;
    return appendTo(app, { ...input, spaceId: (await getSource(app, e.id)).spaceId });
  }
}
async function appendTo(app: App, input: Omit<UpsertInput, "text"> & { lines: string[] }) {
  const found = await findSourceByUri(app, input.spaceId, input.uri), existing = found && !found.deletedAt ? found : null;
  const prev = existing ? await sourceText(app, existing.id) : "";
  const text = (prev ? prev + "\n" : "") + input.lines.join("\n");
  // Returned: where these lines begin. Kept in meta: where the lines no ingest run has read begin.
  const appendedFrom = prev ? prev.split("\n").length + 1 : 1;
  const unread = await appendedRange(app, existing, appendedFrom);
  return { ...await upsertSource(app, { ...input, text, previousText: prev, goesOn: existing?.id ?? null, meta: { ...(found?.meta ?? {}), ...(input.meta ?? {}), ...unread } }), appendedFrom };
}
