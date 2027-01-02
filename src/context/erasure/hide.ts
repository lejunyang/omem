import { seqFilter, seqMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { json, now, sha256 } from "../../core/util.ts";
import { personalSpaceId } from "../../core/users.ts";
import { channelErasures, erasureOf, type ChannelErasure } from "../../kernel/channels/erasure-points.ts";
import { addBlocks, chatAddress, materialRef, type BlockKind } from "../../kernel/identity/capture/blocks.ts";
import { reindexMemory } from "../memory/store.ts";
import { isDefinitionPath } from "../metrics/definitions.ts";
import { reindexUses } from "../search/uses/uses.ts";
import { reindexFindings } from "../sources/rows/findings.ts";
import { deleteSourceInTransaction, originKeyOf, reindexSource } from "../sources/store.ts";
import { versionFile } from "../sources/versions.ts";
import { bindDefinition, definitionBinding, definitionSnapshot, readableDefinition, replaceDefinition, unbindDefinition } from "../wiki/records/files.ts";
import { eraseRight } from "./access.ts";
import { coverLines, uncoverLines } from "./chats.ts";
import { CARRIERS, type Cited } from "./cited.ts";
import { goneOf, type Gone } from "./gone.ts";
import { giveBack, type HeldDefinition, type Hold, type Key } from "./held.ts";
import { hidePage, pageTexts, restorePage, type CiteGone } from "./pages.ts";
import { chatBody, Passages, takeStored } from "./passages.ts";
import { relatedRuns, sharesOf, touchable, type Plan } from "./plan.ts";

/** What the web shows in a deleted material's place; a chat keeps its name, which “别再收” is lifted by. */
export const GONE_TITLE = "已删除的材料";
/** What tells a material apart on its platform, and nothing of what it says. */
const IDENTITY = ["via", "chatId", "chatMode", "chatKind", "month", "history", "rolledAt", "documentId", "token", "originKey", "provider", "capturedBy", "perReader", "minuteToken", "wikiNodeToken", "wikiSpaceId", "wikiParentNodeToken"];
const MESSAGE_LINE = /\((?:om|msg)_[\w-]+\)$/;
/** Not `push(...)`: a busy chat has more messages than a call takes arguments. */
const into = (list: string[], more: readonly string[]) => { for (const m of more) list.push(m); };
export const ANSWER_GONE = "这条回答依据的内容已删除";

export type HideItem = { kind: string; ref: string; class: "target" | "only" | "shared" | "trace" | "beyond"; spaceId: string | null; state: "hidden" | "masked" | "rewrite" | "left"; detail?: Record<string, unknown> };
export type Hidden = { items: HideItem[]; passages: Passages; /** Only what nobody else still has: for records that do not say whose they are. */ sole: Passages; pages: boolean };
type Source = { id: string; space_id: string; kind: string; uri: string; title: string; meta: string; text: string };

/** Before anything of the plan is hidden, in the same transaction: none of it is collected again. */
export const block = async (app: App, userId: string, erasureId: string, plan: Plan) => addBlocks(app, userId, erasureId, await blocksFor(app, userId, plan));

/**
 * Everything the plan names is out of sight when this returns, inside the caller's one transaction: the materials, what
 * was written from them alone, and the paragraphs of pages that cite them. What rests on other things too keeps standing,
 * without what it repeats of the deleted text. A material that is not here (another device's deletion) is passed over;
 * what cites it is not. `also`: what is known to be its text besides what is found here.
 */
export async function hide(app: App, userId: string, erasureId: string, plan: Plan, hold: Hold, also: readonly string[] = []): Promise<Hidden> {
  const items: HideItem[] = [], texts: string[] = [...also], shared: string[] = [], files = new Set<string>();

  const whole: string[] = [], released = new Map<ChannelErasure, Set<string>>();
  /** Every message of this copy's lines, or those given, is let go by the channel that keeps them. */
  const letGo = async (s: Source, messages?: Iterable<string>) => { const c = erasureOf(s.uri); if (c) { const to = released.get(c) ?? released.set(c, new Set()).get(c)!; for (const m of messages ?? (await c.lines(app, s.id)).map((l) => l.message)) to.add(m); } };
  for (const [id, lines] of plan.targets) {
    const s = await one<Source>(app.db, "select id, space_id, kind, uri, title, meta, text from sources where id = ? and deleted_at is null", id);
    if (!s) continue;
    for (const f of await storedFiles(app, id)) files.add(f);
    if (lines) {
      const messages = [...plan.resolved.messages.get(id)?.values() ?? []];
      into(texts, await hideAround(app, hold, id, lines));
      const covered = await coverLines(app, hold, id, lines, messages);
      into(texts, covered.own);
      into(shared, covered.said);
      await letGo(s, messages);
      items.push({ kind: "source", ref: id, class: "target", spaceId: s.space_id, state: "masked", detail: { lines: spans(lines) } });
      continue;
    }
    if (s.kind === "chat") {
      await letGo(s);
      // The people in it may have copies of their own: which messages are nobody else's, their rows say.
      for (const line of s.text.split("\n")) (MESSAGE_LINE.test(line) ? shared : texts).push(chatBody(line));
    } else texts.push(s.title, s.text);
    into(texts, await hideAround(app, hold, id, null));
    into(texts, await hideSource(app, hold, s));
    whole.push(id);
    items.push({ kind: "source", ref: id, class: "target", spaceId: s.space_id, state: "hidden" });
  }
  for (const channel of channelErasures()) {
    const messages = await channel.release(app, hold, [...released.get(channel) ?? []], new Set(plan.targets.keys()));
    into(texts, messages.sole);
    into(shared, messages.held);
    for (const f of messages.files) files.add(f);
    const more = await channel.hide(app, hold, { sources: whole, messages: messages.gone });
    into(texts, more.texts);
    for (const f of more.files) files.add(f);
  }
  for (const id of plan.resolved.shared) items.push({ kind: "source", ref: id, class: "beyond", spaceId: null, state: "left" });

  const cited = await touchable(app, userId, plan.cited);
  const memories = new Set(cited.flatMap((c) => (c.kind === "memory" && c.only ? [c.id] : [])));
  const gone: CiteGone = (id, from, to) => {
    const at = plan.targets.get(id);
    if (!at) return at === null;
    if (from === null) return true;
    for (let l = from; l <= (to ?? from); l++) if (at.has(l)) return true;
    return false;
  };
  const pages = cited.filter((c) => c.kind === "page");
  for (const p of pages) texts.push(...await pageTexts(app, p.id, p.only, gone, memories));
  const rows = cited.filter((c) => c.kind !== "page");
  for (const c of rows) texts.push(...(c.only ? await hideRow(app, hold, c) : []));
  const said = [...texts, ...shared], passages = Passages.of(said), sole = shared.length ? Passages.of(texts) : passages;
  const text = goneOf(app, passages, said);
  for (const p of pages) {
    const left = await hidePage(app, hold, erasureId, p.id, p.only, gone, memories, text);
    if (left) items.push({ kind: "page", ref: p.id, class: p.only ? "only" : "shared", spaceId: p.spaceId, state: p.only ? "hidden" : "masked", ...(p.only ? {} : { detail: { left } }) });
  }
  for (const c of rows) if (!c.only) await freeRow(app, hold, c, text);
  for (const c of rows) items.push({ kind: c.kind, ref: c.id, class: c.only ? "only" : "shared", spaceId: c.spaceId, state: c.only ? "hidden" : c.kind === "answer" ? "masked" : "rewrite", ...(c.itemId ? { detail: { item: c.itemId } } : {}) });
  for (const id of await sharesOf(app, cited.flatMap((c) => (c.kind === "answer" ? [c.id] : [])))) items.push({ kind: "share", ref: id, class: "trace", spaceId: null, state: "hidden" });
  for (const id of await relatedRuns(app, plan)) items.push({ kind: "run", ref: id, class: "trace", spaceId: null, state: "hidden", detail: { only: plan.runs.has(id) } });
  for (const f of files) if (!await fileHeld(app, f)) items.push({ kind: "file", ref: f, class: "target", spaceId: null, state: "hidden" });
  return { items, passages, sole, pages: pages.length > 0 };
}

/** What hangs on a material: notes, the passages citations kept, where it was shared to, why it was filed where it is. */
async function hideAround(app: App, hold: Hold, id: string, lines: ReadonlySet<number> | null): Promise<string[]> {
  const texts: string[] = [];
  const hit = (from: number | null, to: number | null) => { if (!lines) return true; if (from === null) return false; for (let l = from; l <= (to ?? from); l++) if (lines.has(l)) return true; return false; };
  for (const n of await all<{ id: number; line_start: number | null; line_end: number | null; note: string; quote: string | null }>(app.db, "select id, line_start, line_end, note, quote from source_notes where source_id = ?", id)) {
    if (!hit(n.line_start, n.line_end)) continue;
    texts.push(n.note, n.quote ?? "");
    await hold.remove("source_notes", "id = ?", n.id);
  }
  const at = now();
  for (const a of await all<{ holder: string; line_start: number; line_end: number }>(app.db, "select holder, line_start, line_end from cite_anchors where source_id = ?", id)) {
    if (!hit(a.line_start, a.line_end)) continue;
    await hold.patch("cite_anchors", [{ holder: a.holder, source_id: id, line_start: a.line_start, line_end: a.line_end }], { quote: "", quote_hash: "", snapshot: null, cur_start: null, cur_end: null, state: lines ? "changed" : "gone", checked_at: at });
    if (a.holder.startsWith("pf:")) await hold.patch("profile_facts", [{ id: a.holder.slice(3) }], (old) => (old.stale_at ? null : { stale_at: at }), ["stale_at"]);
  }
  return texts;
}

async function hideSource(app: App, hold: Hold, s: Source): Promise<string[]> {
  const texts: string[] = [], at = now(), meta = json<Record<string, unknown>>(s.meta, {});
  await hold.patch("sources", [{ id: s.id }], {
    // A chat goes on under its address once it is collected again; anything else would come as a new one, and a file's address has its name.
    ...(s.kind === "chat" ? {} : { title: GONE_TITLE, uri: `erased:${s.id}` }), text: "", hash: sha256(""), attention_reason: "", reading_store_hint: null,
    meta: JSON.stringify(Object.fromEntries(IDENTITY.flatMap((k) => (meta[k] === undefined ? [] : [[k, meta[k]]])))), deleted_at: at, updated_at: at,
  });
  await hideVersions(app, hold, s.id);
  texts.push(...await hideDefinition(app, hold, s.id));
  await deleteSourceInTransaction(app, s.id);
  // A copy merged into this one kept its text.
  const merged = await all<{ id: string; text: string }>(app.db, "select s.id, s.text from source_aliases a join sources s on s.id = a.alias_id where a.source_id = ?", s.id);
  for (const a of merged) {
    texts.push(a.text);
    await hideVersions(app, hold, a.id);
    await hold.patch("sources", [{ id: a.id }], { title: GONE_TITLE, uri: `erased:${a.id}`, text: "", meta: "{}", updated_at: at });
    await hold.patch("source_aliases", [{ alias_id: a.id }], { detail: "{}" });
  }
  await hold.patch("source_entries", await keys(app, "source_entries", "id", "source_id = ? and revoked_at is null", s.id), { revoked_at: at, revoked_by: "erasure", revoke_reason: "原件已删除" });
  await hold.patch("source_routes", [{ source_id: s.id }], { reason: "", pending: 0 });
  await hold.patch("source_moves", await keys(app, "source_moves", "id", "source_id = ?", s.id), { reason: "" });
  await hold.patch("item_materials", await keys(app, "item_materials", "id", "kind = 'source' and ref = ?", s.id), { label: "" });
  for (const table of ["source_reading_pace", "archive_recheck", "work_record_changes"]) await hold.remove(table, "source_id = ?", s.id);
  // How far it was read: collected again some day, it is read from its start.
  await hold.remove("kv", "key = ?", `ingest_to:${s.id}`);
  await hold.remove("kv", "key >= 'ingest_read:' and key < 'ingest_read;' and key like ?", `%:${s.id}`);
  return texts;
}
/**
 * A definition is a file of the library too (wiki/records/files.ts). One edited there and not synced yet goes along when
 * the deletion comes from another device: refused, it would stop every pull. Deleted here, `removeDefinition` has the
 * person look at the edit first.
 */
async function hideDefinition(app: App, hold: Hold, id: string): Promise<string[]> {
  const bound = await definitionBinding(app, id), file = bound && definitionSnapshot(app, id, bound);
  if (!file || !hold.quiet && sha256(file.text) !== bound.hash) return [];
  const { at, hash, index } = bound, { text } = file;
  await hold.keep("definition", id, { at, hash, index, text } satisfies HeldDefinition);
  replaceDefinition(app, id, bound, file, null);
  await unbindDefinition(app, id);
  return [text];
}
/** As it was, an edit not synced yet included. A file that is there by now stays. */
async function restoreDefinition(app: App, id: string, { at, hash, index, text }: HeldDefinition) {
  const s = await one<{ space_id: string; uri: string }>(app.db, "select space_id, uri from sources where id = ?", id);
  if (!s || !isDefinitionPath(s.uri)) return;
  const loc = { space: s.space_id, uri: s.uri };
  if (readableDefinition(app, id, loc) !== null) return;
  replaceDefinition(app, id, loc, null, text);
  await bindDefinition(app, id, { ...loc, hash, index }, at);
}
/** Earlier texts (sources/versions.ts). Each deletion can be undone independently of other copies. */
async function hideVersions(app: App, hold: Hold, id: string) {
  const hashes = await all<{ hash: string }>(app.db, "select distinct hash from source_versions where source_id = ?", id);
  if (!hashes.length) return;
  await hold.remove("source_versions", "source_id = ?", id);
  for (const { hash } of hashes) {
    const shared = !!await one(app.db, "select 1 from source_versions where hash = ? limit 1", hash);
    await hold.file(versionFile(hash), shared);
  }
}
const keys = async (app: App, table: string, key: string, where: string, ...params: string[]): Promise<Key[]> => (await all<{ k: string | number }>(app.db, `select ${key} k from ${table} where ${where}`, ...params)).map((r) => ({ [key]: r.k }));

/** A row written from nothing else says so instead. Returns what it said. */
async function hideRow(app: App, hold: Hold, c: Cited): Promise<string[]> {
  if (c.kind === "answer") {
    const m = await one<{ text: string }>(app.db, "select text from messages where id = ?", c.id);
    await hold.patch("messages", [{ id: c.id }], { text: ANSWER_GONE });
    return m ? [m.text] : [];
  }
  if (c.kind === "page") return [];
  const carrier = CARRIERS[c.kind], id = c.kind === "item-event" ? Number(c.id) : c.id;
  const row = await one<Record<string, string | null>>(app.db, `select ${carrier.text.join(", ")} from ${carrier.table} where id = ?`, id);
  if (!row) return [];
  await hold.patch(carrier.table, [{ id }], carrier.blank, Object.keys(carrier.blank({})));
  await reindex(app, c);
  return Object.values(row).filter((v): v is string => !!v);
}

/** A row that stands on other things too, without what it repeats of the deleted text. */
async function freeRow(app: App, hold: Hold, c: Cited, gone: Gone) {
  if (c.kind === "page") return;
  if (c.kind === "answer") {
    const text = await gone.take((await one<{ text: string }>(app.db, "select text from messages where id = ?", c.id))!.text, c.spaceId);
    if (text !== null) await hold.patch("messages", [{ id: c.id }], { text });
    return;
  }
  const carrier = CARRIERS[c.kind], id = c.kind === "item-event" ? Number(c.id) : c.id, columns = c.kind === "memory" ? [...carrier.text, "asks", "tags"] : carrier.text;
  const row = (await one<Record<string, string | null>>(app.db, `select ${columns.join(", ")} from ${carrier.table} where id = ?`, id))!;
  const patch: Record<string, string> = {};
  for (const k of columns) {
    const was = row[k];
    if (!was) continue;
    // A memory's questions and tags are lists: one that names it goes whole.
    const next = k === "asks" || k === "tags" ? JSON.stringify(await seqFilter(json<string[]>(was, []), async (v) => !await gone.in(v, c.spaceId))) : await takeStored(was, async (t) => await gone.take(t, c.spaceId));
    if (next !== null && next !== was) patch[k] = next;
  }
  if (!Object.keys(patch).length) return;
  await hold.patch(carrier.table, [{ id }], { ...patch, ...("updated_at" in carrier.blank({}) ? { updated_at: now() } : {}) });
  await reindex(app, c);
}

/** What it is found by is of the words as they were: made again from what is left. */
async function reindex(app: App, c: Cited) {
  if (c.kind === "memory") await reindexMemory(app, c.id);
  if (c.kind === "finding") await reindexFindings(app, c.id);
}

/** Every address the deleted materials could come back by. */
async function blocksFor(app: App, userId: string, plan: Plan) {
  const out: { kind: BlockKind; ref: string; spaceId: string; sourceId: string }[] = [];
  const own = personalSpaceId(userId);
  const chats = new Set<string>();
  const sources = await seqMap([...plan.targets.keys()], async (id) => (await one<{ id: string; space_id: string; kind: string; uri: string; meta: string }>(app.db, "select id, space_id, kind, uri, meta from sources where id = ?", id))!);
  const add = async (kind: BlockKind, ref: string, s: { id: string; space_id: string }, spaceId?: string) => {
    out.push({ kind, ref, spaceId: spaceId ?? (await eraseRight(app, userId, s.id) === "manage" ? s.space_id : own), sourceId: s.id });
  };
  for (const s of sources) if (s.kind === "chat" && plan.targets.get(s.id) === null && !/[@/]/.test(s.uri)) { chats.add(s.uri); await add("chat", s.uri, s); }
  for (const s of sources) {
    if (chats.has(chatAddress(s.uri))) continue;
    if (s.kind === "chat") {
      const lines = plan.targets.get(s.id);
      const messages = lines ? plan.resolved.messages.get(s.id)?.values() ?? [] : (await erasureOf(s.uri)?.lines(app, s.id))?.map((l) => l.message) ?? [];
      for (const m of messages) await add("message", m, s);
      if (!lines) await add("material", s.uri, s);
    } else if (/^[a-z][\w+.-]*:/i.test(s.uri)) await add("material", materialRef(originKeyOf({ kind: s.kind, uri: s.uri, meta: json(s.meta, {}) }) ?? s.uri), s);
  }
  // Their part of what others collect too: no longer collected for them.
  for (const id of plan.resolved.shared) {
    const s = (await one<{ id: string; space_id: string; kind: string; uri: string; meta: string }>(app.db, "select id, space_id, kind, uri, meta from sources where id = ?", id))!;
    await add(s.kind === "chat" ? "chat" : "material", s.kind === "chat" ? chatAddress(s.uri) : materialRef(originKeyOf({ kind: s.kind, uri: s.uri, meta: json(s.meta, {}) }) ?? s.uri), s, own);
  }
  return out;
}

const storedFiles = async (app: App, sourceId: string) => (await all<{ name: string }>(app.db, "select distinct name from stored_file_refs where origin = 'sources' and target = ?", sourceId)).map((r) => r.name);
/** Something that stays has the file too: another material, a message someone keeps, what a person sent the assistant. */
export const fileHeld = async (app: App, name: string) => !!await one(app.db, `select 1 from stored_file_refs r left join sources s on s.id = r.target
  where r.name = ? and (r.origin = 'messages' or r.origin = 'lark_messages' or r.origin = 'sources' and s.deleted_at is null) limit 1`, name);

/** Line numbers as ranges, for the record. */
function spans(lines: ReadonlySet<number>): [number, number][] {
  const out: [number, number][] = [];
  for (const n of [...lines].sort((a, b) => a - b)) { const last = out.at(-1); if (last && last[1] === n - 1) last[1] = n; else out.push([n, n]); }
  return out;
}

/** Everything as it was, inside the caller's transaction. Returns the materials that are back. */
export async function unhide(app: App, erasureId: string): Promise<{ sources: string[]; pages: boolean }> {
  const back = await giveBack(app, erasureId);
  for (const [id, lines] of back.lines) await uncoverLines(app, id, lines);
  for (const [id, held] of back.definitions) await restoreDefinition(app, id, held);
  for (const id of back.sources) await reindexSource(app, id);
  await reindexMemory(app, ...back.memories);
  await reindexFindings(app, ...back.findings);
  await reindexUses(app, [...back.uses].map(Number));
  for (const p of back.pages) await restorePage(app, p);
  await run(app.db, "delete from capture_blocks where erasure_id = ?", erasureId);
  return { sources: [...back.sources, ...back.lines.keys()], pages: back.pages.length > 0 };
}
