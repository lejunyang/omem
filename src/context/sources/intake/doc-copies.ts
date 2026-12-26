import { seqFind } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { now } from "../../../core/util.ts";
import { activePeople, copiesOf, digested, revisionOf } from "./chat-copies.ts";
import { privatelyHeld } from "../../../kernel/identity/visibility/private.ts";

/**
 * A document several people here keep a copy of (each in their own space, or one in a team space and
 * one in someone's own) is read once per version, as a group's messages are (sources/chat-copies.ts):
 *
 * - a copy is one of a thing on a platform by its `origin_key` — a Feishu document or knowledge-base page
 *   (`lark:doc:<document id>`), minutes, a meeting, a web page — not a chat (read by message there), and
 *   not one reader's own view of a document (`…#<reader>`, carrying other files as they saw them);
 * - its version is the platform's revision when the copy has one (`meta.revision`), else its text's
 *   hash: copies of one revision differ in their links to the space they are in;
 * - each version is settled once in `source_reads`: the copy that reads it, and the run that read it
 *   once it has. Every other copy skips that version;
 * - the copy is the first in the order (team space, owner, members by when their accounts were made)
 *   that has the version and is digested at all; one no longer digested gives an unread version back.
 *   A copy that already holds the version but read it before the table did not need it again.
 *
 * A new version is read again (by whichever copy is first to have it in that order).
 */

const NOT_ONCE = new Set(["chat", "conversation", "activity", "work", "code"]);

/** The thing a copy is of and its version, when such copies are read once; null otherwise. */
export async function readOnceKey(app: App, sourceId: string): Promise<{ key: string; version: string } | null> {
  const r = await one<{ kind: string; origin_key: string | null; meta: string | null; hash: string; deleted_at: string | null }>(app.db,
    "select kind, origin_key, meta, hash, deleted_at from sources where id = ?", sourceId);
  if (!r?.origin_key || r.deleted_at || NOT_ONCE.has(r.kind) || r.origin_key.startsWith("lark:chat:") || r.origin_key.includes("#")) return null;
  return { key: r.origin_key, version: revisionOf(r.meta) ?? r.hash };
}

export type DocPlan = { key: string; version: string; read: boolean; by?: string };

/**
 * Whether this copy reads its current version. With `claim` (the run that starts reading now) it is
 * recorded as read by that run. Null: not a thing kept in several copies, read it as before.
 * `by`, when it does not read: the run that read the version, or `copy:<id>` that will.
 */
export async function planDocRead(app: App, sourceId: string, claim?: string): Promise<DocPlan | null> {
  const k = await readOnceKey(app, sourceId);
  if (!k) return null;
  const copies = (await copiesOf(app, k.key)).filter((c) => !c.private);
  if (copies.length < 2 || !copies.some((c) => c.id === sourceId)) return null;
  const plan = (read: boolean, by?: string): DocPlan => ({ ...k, read, ...(by ? { by } : {}) });
  const row = await one<{ source_id: string; run_id: string | null }>(app.db, "select source_id, run_id from source_reads where origin_key = ? and version = ?", k.key, k.version);
  if (row?.source_id === sourceId) {
    // Its own again (read once more on purpose, or claimed by the run now starting): read.
    if (claim && row.run_id !== claim) await run(app.db, "update source_reads set run_id = ?, at = ? where origin_key = ? and version = ?", claim, now(), k.key, k.version);
    return plan(true);
  }
  if (row?.run_id) return plan(false, row.run_id);
  if (row && await digested(app, row.source_id) && copies.find((c) => c.id === row.source_id)?.version === k.version) return plan(false, `copy:${row.source_id}`);
  // Not settled (or left to a copy that no longer reads it or has moved on): the first copy in the order
  // that holds this version and is digested reads it.
  const mine = copies.findIndex((c) => c.id === sourceId);
  const higher = await seqFind(copies.slice(0, mine), async (c) => c.version === k.version && await digested(app, c.id));
  const reader = higher?.id ?? sourceId;
  const runId = reader === sourceId ? claim ?? null : null;
  if (row) await run(app.db, "update source_reads set source_id = ?, run_id = ?, at = ? where origin_key = ? and version = ?", reader, runId, now(), k.key, k.version);
  else await run(app.db, "insert into source_reads(origin_key, version, source_id, run_id, at) values(?,?,?,?,?)", k.key, k.version, reader, runId, now());
  return higher ? plan(false, `copy:${higher.id}`) : plan(true);
}

/** Which copy reads this version of a document and the run that read it (null: not yet). */
export async function docReaderOf(app: App, originKey: string, version: string) {
  return await one<{ source_id: string; run_id: string | null; at: string }>(app.db, "select source_id, run_id, at from source_reads where origin_key = ? and version = ?", originKey, version) ?? null;
}

/**
 * The people here who can read this document: whose personal space holds a copy of it, and those a
 * reliable record says can see it (a capture that found it in a space they read, `source_viewers`;
 * Feishu answering “may view” when asked as them, `source_access`). Active people only, owner first.
 */
export async function docPeople(app: App, originKey: string): Promise<string[]> {
  const ids = new Set<string>();
  for (const c of await copiesOf(app, originKey)) if (c.user) ids.add(c.user);
  for (const r of await all<{ user_id: string }>(app.db, "select distinct user_id from source_viewers where source_id in (select id from sources where origin_key = ? and deleted_at is null)", originKey)) ids.add(r.user_id);
  for (const r of await all<{ user_id: string }>(app.db, "select distinct user_id from source_access where allowed = 1 and source_id in (select id from sources where origin_key = ? and deleted_at is null)", originKey)) ids.add(r.user_id);
  return activePeople(app, ids);
}

/** Who a 整理 reading this document reads for, when someone here other than `reader` can read it; null otherwise. */
export async function docReadFor(app: App, sourceId: string, reader: string): Promise<{ key: string; people: string[] } | null> {
  const k = await readOnceKey(app, sourceId);
  if (!k || (await privatelyHeld(app, "source", [sourceId])).size) return null;
  const people = await docPeople(app, k.key);
  return people.some((p) => p !== reader) ? { key: k.key, people } : null;
}
