import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { App } from "../../core/app.ts";
import { all, dbBackend, one } from "../../core/db.ts";
import { databaseTarget } from "../db/database.ts";
import { OWNER } from "../../core/users.ts";
import { canReadRun } from "./permissions.ts";
import { sourceReadable } from "./visibility.ts";

const backfills = new WeakMap<App, Promise<void>>();
async function ensureFileRefs(app: App) {
  const active = backfills.get(app);
  if (active) return active;
  if (!await one(app.db, "select 1 from stored_file_backfill limit 1")) return;
  if (backfills.has(app)) return backfills.get(app);
  const entry = new URL(import.meta.url.endsWith(".ts") ? "../db/file-refs-worker.ts" : "../db/file-refs-worker.js", import.meta.url);
  const job = new Promise<void>((resolve, reject) => {
    const worker = new Worker(entry, { workerData: dbBackend(app.db) === "postgres" ? databaseTarget(app) : join(app.home, "omem.db") });
    worker.once("error", reject);
    worker.once("exit", code => code ? reject(new Error("存储文件归属索引未完成")) : resolve());
  }).finally(() => backfills.delete(app));
  backfills.set(app, job);
  return job;
}

type FileOwner = { kind: "source" | "deleted" | "run" | "user"; id: string };
/** What a stored file hangs on. A copy of a chat that has a message covered has none of what was sent with it. Resolve messages in one query; several messages can refer to the same run. */
async function fileOwners(app: App, name: string, names: string) {
  return all<FileOwner>(app.db, `
    with names as (${names}), refs as (
      select origin,ref,target from stored_file_refs where name in (select name from names)
    ), chats as (
      select ref id from refs where origin='lark_messages'
      union select substr(key,10,instr(key,'/')-10) from kv
        where key glob 'lark_res:*' and value in (select name from names)
    ), source_ids as (
      select target id from refs where origin='sources' or (origin='lark_messages'
        and not exists (select 1 from lark_message_lines c where c.message_id=refs.ref and c.source_id=refs.target and c.redactions is not null))
      union select l.source_id from chats join lark_message_lines l on l.message_id=chats.id where l.redactions is null
      union select m.source_id from chats join lark_messages m on m.message_id=chats.id
        where not exists (select 1 from lark_message_lines c where c.message_id=m.message_id and c.source_id=m.source_id and c.redactions is not null)
    )
    select case when s.deleted_at is null then 'source' else 'deleted' end kind,s.id from source_ids join sources s on s.id=source_ids.id
    union select 'run',target from refs where origin='run_events'
    union select case when m.run_id is null then 'user' else 'run' end, coalesce(m.run_id,c.user_id)
      from refs join messages m on m.id=refs.target join conversations c on c.id=m.conversation_id
      where refs.origin='messages'`, name, name);
}

/** A name may be shared by several originals, uploads or runs containing the same bytes. */
export async function storedFileReadable(app: App, userId: string, name: string) {
  await ensureFileRefs(app);
  // Use the requested name's owners even when the bytes are served from its compressed copy.
  const names = "select ? name union select original from file_variants where file=? and status='done'";
  // Deleted on purpose, waiting to be wiped (src/context/erasure/): nobody opens it, whoever uploaded it included.
  if (await one(app.db, `select 1 from erasure_items where kind='file' and state='hidden' and ref in (${names}) limit 1`, name, name)) return false;
  const owners = await fileOwners(app, name, names);
  // Only deleted materials are left of it: gone with them.
  if (owners.length && owners.every(owner => owner.kind === "deleted")) return false;
  if (userId === OWNER) return true;
  if (await one(app.db, `select 1 from stored_file_uploads where user_id=? and name in (${names}) limit 1`, userId, name, name)) return true;
  // Old clients could submit an attachment by name. A message reference cannot confer access to a restricted original.
  const originals = owners.filter(owner => owner.kind === "source" || owner.kind === "deleted");
  if (originals.length) {
    for (const original of originals) if (original.kind === "source" && await sourceReadable(app, userId, original.id)) return true;
    return false;
  }
  for (const owner of owners) {
    if (owner.kind === "run" && await canReadRun(app, userId, owner.id)) return true;
    if (owner.kind === "user" && owner.id === userId) return true;
  }
  return false;
}
