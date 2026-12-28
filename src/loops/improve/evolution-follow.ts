import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { json, now } from "../../core/util.ts";
import { conversationOfRun } from "../../kernel/asks/asks.ts";

/**
 * 接着改: the owner opened a conversation from one entry of 进化 to keep changing it. The message that
 * opened it carries `meta.evolution` (`{ id, note }`, set by POST /api/ask): the entry, and what the
 * assistant is told about it. What a run of that conversation then changes about the same thing is a
 * new change that says which entry it continues (`follows` in its ask's context); the entry it
 * continues keeps nothing, its followers are found by that field. A proposal still waiting for the
 * owner gives way to the version made there (`resolved_by = 'revised'`).
 */

/** The entry a run's conversation was opened to keep changing; null for every other run. */
export async function followOfRun(app: App, runId: string | null): Promise<string | null> {
  return (await followTopic(app, runId))?.id ?? null;
}

export async function followTopic(app: App, runId: string | null) {
  const conversation = await conversationOfRun(app, runId);
  if (!conversation) return null;
  const row = await one<{ meta: string }>(app.db, `select meta from messages
    where conversation_id=? and role='user' and json_extract(meta,'$.evolution.id') is not null order by created_at desc, id desc limit 1`, conversation);
  const topic = json<{ evolution?: { id: string; version?: string } }>(row?.meta, {}).evolution;
  return topic && { ...topic, conversation };
}

const parts = (entry: string) => { const at = entry.indexOf(":"); return { source: entry.slice(0, at), raw: entry.slice(at + 1) }; };

/** What an entry is about, as the keys a change to it is filed under (`skill:<name>`, `agent:<name>`…): a later change with one of them continues it. */
export async function followKeys(app: App, entry: string): Promise<string[]> {
  const { source, raw } = parts(entry);
  if (source === "change") {
    const key = (await one<{ key: string | null }>(app.db, "select json_extract(context,'$.changeKey') key from asks where id=?", raw))?.key;
    return key ? [key] : [];
  }
  if (source === "proposal") {
    const p = await one<{ target: string; kind: string; body: string }>(app.db, "select target, kind, body from profile_proposals where id=?", raw);
    if (!p) return [];
    // A profile's file is filed as `agent:` or, for a built-in role, `role:`.
    return p.kind === "skill" ? [`skill:${String(json<{ name?: string }>(p.body, {}).name ?? "")}`] : [`agent:${p.target}`, `role:${p.target}`];
  }
  if (source === "replay") {
    const target = (await one<{ target_id: string }>(app.db, "select target_id from replay_effects where id=?", raw))?.target_id;
    return target?.startsWith("skill:") ? [target] : [];
  }
  return [];
}

/** The entry this run's change to `key` continues, if its conversation was opened for that. */
export async function followedFor(app: App, runId: string | null, key: string): Promise<string | null> {
  const entry = await followOfRun(app, runId);
  return entry && (await followKeys(app, entry)).includes(key) ? entry : null;
}

/** A proposal that waited for the owner, once the version they asked for in conversation took effect: closed, not declined (the same text may be proposed again). */
export async function closeRevised(app: App, entry: string) {
  const { source, raw } = parts(entry);
  if (source !== "proposal") return false;
  return (await run(app.db, "update profile_proposals set status='expired', resolved_at=?, resolved_by='revised' where id=? and status='pending'", now(), raw)).changes > 0;
}

/** Every change that continues another entry, oldest first: `id` continues `follows`. */
export async function followLinks(app: App) {
  return all<{ id: string; follows: string; at: string }>(app.db, `select 'change:' || id id, json_extract(context,'$.follows') follows, created_at at from asks
    where user_id='owner' and json_extract(context,'$.handler')='behavior-change' and json_extract(context,'$.follows') is not null order by created_at, id`);
}
