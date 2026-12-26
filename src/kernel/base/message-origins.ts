import { sha256 } from "../../core/util.ts";
import type { Thread } from "../agent/session/threads.ts";
import type { App } from "../../core/app.ts";
import { all, one, run, withinTx, iterate } from "../../core/db.ts";

/** A message can have archived copies in several spaces. Look up only the incoming message ids. */
export async function archivedMessageCopies(app: Pick<App, "db">, messageIds: string[]) {
  const copies = new Map<string, { id: string; spaceId: string }[]>();
  if (!messageIds.length) return copies;
  const rows = await all<{ message_id: string; id: string; space_id: string }>(app.db, `
    with ids as (select value from json_each(?))
    select m.message_id, s.id, s.space_id from lark_messages m join sources s on s.id = m.source_id
      where m.message_id in (select value from ids)
    union
    select l.message_id, s.id, s.space_id from lark_message_lines l join sources s on s.id = l.source_id
      where l.message_id in (select value from ids)`, JSON.stringify(messageIds));
  for (const row of rows) {
    const copy = { id: row.id, spaceId: row.space_id }, known = copies.get(row.message_id);
    if (known) known.push(copy);
    else copies.set(row.message_id, [copy]);
  }
  return copies;
}
/** What stands where a message, a line or a passage was deleted on purpose (src/context/erasure/). */
export const ERASED = "这条内容已删除";

/**
 * The condition that leaves out messages nobody keeps any more: every copy that had them was deleted, or their text
 * was. The row is shared by all copies, so whoever reads it by chat or by id, past the copies, asks this; one that
 * never was in a copy (a quoted parent) is read as before. `m`: the table's name in the query.
 */
export const heldMessage = (m: string) => `(${m}.content <> '${ERASED}' and (
  exists (select 1 from lark_message_lines hl join sources hs on hs.id = hl.source_id where hl.message_id = ${m}.message_id and hs.deleted_at is null)
  or exists (select 1 from sources hs where hs.id = ${m}.source_id and hs.deleted_at is null)
  or (${m}.source_id is null and not exists (select 1 from lark_message_lines hl where hl.message_id = ${m}.message_id))))`;

export type HeldMessage = { sender_kind: string; msg_type: string; content: string; create_ms: number };
/** The chat's own record before one message: of its topic, or of the chat when it stands in none. Null when it is not on record. */
export async function heldBefore(app: Pick<App, "db">, messageId: string) {
  const at = await one<{ chat_id: string; thread_id: string | null; create_ms: number }>(app.db, "select chat_id, thread_id, create_ms from lark_messages where message_id = ?", messageId);
  return at && {
    chatId: at.chat_id, inTopic: !!at.thread_id,
    read: (order: "asc" | "desc", limit: number) => all<HeldMessage>(app.db,
      `select sender_kind, msg_type, content, create_ms from lark_messages where chat_id = ?${at.thread_id ? " and thread_id = ?" : ""} and create_ms < ? and message_id <> ? and ${heldMessage("lark_messages")} order by create_ms ${order} limit ?`,
      ...(at.thread_id ? [at.chat_id, at.thread_id] : [at.chat_id]), at.create_ms, messageId, limit),
  };
}

/**
 * After another device's rows came in (peers/pull.ts): messages of a chat not to be collected here, or blocked one by
 * one (identity/capture/blocks.ts), are not taken from them, unless a copy that stands here has them.
 */
export async function dropBlockedMessages(app: Pick<App, "db">) {
  const unheld = `content <> '${ERASED}' and not exists (select 1 from lark_message_lines hl join sources hs on hs.id = hl.source_id where hl.message_id = lark_messages.message_id and hs.deleted_at is null)`;
  await run(app.db, `delete from lark_messages where ${unheld} and source_id in (select b.source_id from capture_blocks b join sources s on s.id = b.source_id where s.deleted_at is not null and b.lifted_at is null)`);
  await run(app.db, `update lark_messages set content = ?, msg_type = 'text', raw_content = null, resources = '{}', mentions = '[]', reactions = '[]', parent_id = null, source_id = null, line = null
    where ${unheld} and message_id in (select ref from capture_blocks where kind = 'message' and lifted_at is null)`, ERASED);
}

export const archivedMessageSpaces = async (app: Pick<App, "db">, messageIds: string[]) =>
  new Map([...await archivedMessageCopies(app, messageIds)].map(([id, copies]) => [id, [...new Set(copies.map(c => c.spaceId))]]));

export type Origins = string[] | null;

/** Null is a material whose origin is unknown, including when it is mixed with known materials. */
export function mergeOrigins(a: Origins, b: Origins): Origins {
  return a && b ? [...new Set([...a, ...b])] : null;
}

function externalIds(meta: Record<string, unknown>): string[] {
  return Array.isArray(meta.externalIds) ? meta.externalIds : typeof meta.externalId === "string" ? [meta.externalId] : [];
}

/** Include both the queued text's origin and any archives found since it was queued. */
export async function watchSourceSpaces(app: Pick<App, "db">, watchSpace: string | null, batch: { meta: Record<string, unknown> }[]) {
  const archived = await archivedMessageSpaces(app, batch.flatMap(({ meta }) => externalIds(meta)));
  const spaces = new Set<string>();
  if (watchSpace) spaces.add(watchSpace);
  for (const { meta } of batch) {
    const ids = externalIds(meta);
    const completeArchive = ids.length > 0 && ids.every(id => archived.has(id));
    if (meta.needsSourceArchive && !completeArchive) return null;
    const queued = meta.sourceSpaces;
    if (Array.isArray(queued) && queued.length && queued.every(id => typeof id === "string" && id)) {
      for (const id of queued) spaces.add(id);
    } else if (!completeArchive) return null;
    for (const id of ids) for (const space of archived.get(id) ?? []) spaces.add(space);
    if (meta.watchMaterialSpaces === null) return null;
    if (Array.isArray(meta.watchMaterialSpaces)) for (const space of meta.watchMaterialSpaces) spaces.add(space);
  }
  return [...spaces];
}

/** The provenance belongs to the exact summary injected into the prompt. Older summaries have none. */
export function summaryOrigins(t: Pick<Thread, "summary" | "settings">): Origins {
  if (!t.summary) return [];
  const saved = t.settings.summaryOrigins;
  return saved && saved.hash === sha256(t.summary) ? saved.spaces : null;
}

/** Record additional prompt material on the original turn's message before handing it to the agent.
 * It stays with the transcript across failed steering claims, retries and resumed sessions. */
export async function recordWatchMaterial(app: App, anchor: string, spaces: Origins) {
  await withinTx(app.db, async () => {
    const row = await one<{ saved: string | null }>(app.db, "select meta -> '$.watchMaterialSpaces' saved from messages where id=?", anchor);
    if (!row) throw new Error("关注运行的消息已不存在");
    const merged = mergeOrigins(row.saved === null ? [] : JSON.parse(row.saved), spaces);
    await run(app.db, "update messages set meta=json_set(meta,'$.watchMaterialSpaces',json(?)) where id=?", JSON.stringify(merged), anchor);
  });
}

/** An explicit message read becomes material for the watch turn that received it. */
export async function recordReadMessages(app: App, runId: string | null | undefined, space: string,
  messages: { meta: Record<string, unknown> }[], summary?: Pick<Thread, "summary" | "settings">) {
  if (!runId || (!messages.length && !summary?.summary)) return;
  const turn = await one<{ anchor: string | null }>(app.db, `select coalesce(r.input ->> '$.messageIds[0]', r.input ->> '$.messageId') anchor
    from runs r join conversations c on c.id=(r.input ->> '$.conversationId')
    where r.id=? and r.kind='ask' and c.channel='listen'`, runId);
  if (!turn?.anchor) return;
  const origins = await watchSourceSpaces(app, space, messages);
  await recordWatchMaterial(app, turn.anchor, summary ? mergeOrigins(origins, summaryOrigins(summary)) : origins);
}

/** A follow-up search can quote earlier batches from session history or its summary. Walk only this
 * conversation's metadata in the read worker, stopping at the first unknown or unauthorized origin. */
export async function watchRunSourceSpaces(app: Pick<App, "db">, runId: string, granted?: readonly string[]) {
  const turn = await one<{ conversation: string; space: string; watchSpace: string | null; linked: number;
    ids: string; steered: string }>(app.db,
    `select c.id conversation, c.space_id space, w.space_id watchSpace,
            (c.parent_id is not null or coalesce(json_array_length(c.settings, '$.links'), 0) > 0) linked,
            coalesce(json_extract(r.input, '$.messageIds'), json_array(json_extract(r.input, '$.messageId'))) ids,
            coalesce(json_extract(r.output, '$.steered'), '[]') steered
       from runs r join conversations c on c.id = json_extract(r.input, '$.conversationId')
       left join listen_contexts w on w.id = c.external_id
      where r.id = ? and r.kind = 'ask' and c.channel = ?`, runId, "listen");
  if (!turn) return undefined;
  // Linked summaries have no message-level provenance.
  if (turn.linked) return null;
  const origins = new Set([turn.space]);
  if (turn.watchSpace) origins.add(turn.watchSpace);
  if (granted && [...origins].some(space => !granted.includes(space))) return null;
  const ids = [...new Set<string>([...JSON.parse(turn.ids), ...JSON.parse(turn.steered)])];
  const last = await one<{ n: number; at: string | null }>(app.db,
    `select count(*) n, max(m.created_at) at from json_each(?) i cross join messages m on m.id=i.value
      where m.conversation_id=? and m.role='user'`,
    JSON.stringify(ids), turn.conversation);
  if (!last?.at || last.n !== ids.length) return null;
  const batch: { meta: Record<string, unknown> }[] = [];
  async function includeBatch() {
    const spaces = await watchSourceSpaces(app, null, batch);
    batch.length = 0;
    if (!spaces || (granted && spaces.some(s => !granted.includes(s)))) return false;
    for (const space of spaces) origins.add(space);
    return true;
  }
  // Meeting actions are transcript entries only. Summaries and cold starts omit commands.
  // An explicit read of such an entry records the material on the turn that received it.
  for await (const row of iterate(app.db, `select meta from messages where conversation_id=? and created_at<=? and role='user'
      and not (run_id is null and meta ->> '$.command' is 1 and meta ->> '$.transcriptOnly' is 1)
      order by created_at desc`, turn.conversation, last.at)) {
    batch.push({ meta: JSON.parse(String(row.meta)) });
    if (batch.length === 200 && !await includeBatch()) return null;
  }
  return await includeBatch() ? [...origins] : null;
}
