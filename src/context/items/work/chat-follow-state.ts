import { seqFilter, seqFlatMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { accessibleSpaces, canWrite } from "../../../core/users.ts";
import { now } from "../../../core/util.ts";
import { sourceVisible } from "../../../kernel/identity/visibility.ts";
import { itemContext } from "../../../loops/intake/listen.ts";
import { rootOf } from "../tree.ts";

export function larkChatOfUri(uri: string) {
  return /^lark:(oc_[\w-]+)(?:@\d{4}-\d{2}(?:~\d+)?)?$/.exec(uri)?.[1];
}

type SourceCopy = { id: string; space_id: string; captured_at: string };
/** Prefer the item's own space, then a writable and earlier copy. */
export async function mainMaterialCopy<S extends SourceCopy>(app: App, item: { spaceId: string; userId: string }, copies: S[]) {
  const writable = new Set(await seqFilter(copies.map((c) => c.space_id), (id) => canWrite(app, item.userId, id)));
  return [...copies].sort((a, b) =>
    Number(b.space_id === item.spaceId) - Number(a.space_id === item.spaceId) ||
    Number(writable.has(b.space_id)) - Number(writable.has(a.space_id)) ||
    a.captured_at.localeCompare(b.captured_at) || a.id.localeCompare(b.id))[0];
}

type PlaceRef = { kind: string; ref: string };
/** The same Feishu chat may be a material by transcript, source copy or topic. */
export async function materialChat(app: App, m: PlaceRef, userId?: string): Promise<string | undefined> {
  if (m.kind === "source") {
    const s = await one<{ uri: string; deleted_at: string | null }>(app.db, "select uri,deleted_at from sources where id=? and kind='chat'", m.ref);
    if (s && (!userId || !s.deleted_at && await sourceVisible(app, userId, m.ref) === true)) return larkChatOfUri(s.uri);
  } else if (m.kind === "conversation") {
    const c = await one<{ channel: string; external_id: string | null; user_id: string; space_id: string }>(app.db,
      "select channel,external_id,user_id,space_id from conversations where id=?", m.ref);
    const spaces = userId ? await accessibleSpaces(app, userId) : null;
    if (c?.channel.startsWith("lark") && c.external_id?.startsWith("oc_")
      && (!userId || c.user_id === userId && (!spaces || spaces.includes(c.space_id)))) return c.external_id.split("#")[0];
  }
}

export async function chatMaterials(app: App, itemIds: string[], userId: string) {
  return seqFlatMap(await all<PlaceRef & { item_id: string; added_by: string }>(app.db, `select item_id,kind,ref,added_by from item_materials
    where item_id in (select value from json_each(?)) and kind in ('source','conversation') order by id`, JSON.stringify(itemIds)), async m => {
      const chat = await materialChat(app, m, userId);
      return chat ? [{ ...m, chat }] : [];
    });
}

/**
 * Whether an item follows one of its chats (loops/flows/follow/places.ts): `idle` after batches of 整理 said
 * nothing about it, `removed` when the owner took it out. `empty_batches` counts those batches in a
 * row, `last_batch` is the ingest run counted last. (The table's after_ms, checked_at, clues and
 * evidence columns were for the host's own search for chats and are no longer written.)
 */
export type ChatFollowState = { chat_id: string; state: "active" | "idle" | "removed"; empty_batches: number; last_batch: string | null };

export async function chatFollowStates(app: App, itemId: string) {
  return new Map((await all<ChatFollowState>(app.db, "select chat_id,state,empty_batches,last_batch from item_chat_follow where item_id=?", itemId)).map(state => [state.chat_id, state]));
}

export async function chatFollowChoices(app: App, itemId: string) {
  const ctx = await itemContext(app, await rootOf(app, itemId));
  return { added: new Set(ctx?.added), dropped: new Set(ctx?.dropped) };
}

/**
 * The host's "开始跟进会话「…」" lines on the item's timeline for this chat (loops/flows/follow/places.ts writes
 * one when it links a chat): the chat was taken out of the item, so they go with it. The item's event
 * log keeps both the linking and the removal.
 */
export async function dropFollowLines(app: App, itemId: string, chat: string) {
  await run(app.db, `delete from item_changes where item_id = ? and origin = 'context'
      and (summary like '开始跟进会话「%' or summary like '重新跟进会话「%')
      and exists (select 1 from json_each(item_changes.refs) r join sources s
        on s.id = substr(r.value, 5, case when instr(r.value, '#') > 0 then instr(r.value, '#') - 5 else length(r.value) end)
        where s.uri = ? or s.uri glob ?)`, itemId, `lark:${chat}`, `lark:${chat}@*`);
}

export async function setMaterialChatFollow(app: App, itemId: string, chat: string, state: "active" | "removed") {
  await run(app.db, `insert into item_chat_follow(item_id,chat_id,state,updated_at) values(?,?,?,?)
    on conflict(item_id,chat_id) do update set state=excluded.state,updated_at=excluded.updated_at,
      empty_batches=0,last_batch=null`, itemId, chat, state, now());
  // Turning a place on again starts at the end, even if the next patrol has not removed its old cursor.
  await run(app.db, `delete from item_follow_cursors where item_id=? and exists (
    select 1 from sources s where s.id=item_follow_cursors.source_id and (s.uri=? or s.uri glob ? or
      s.uri glob 'conversation:*' and exists(select 1 from conversations c where c.id=substr(s.uri,14)
        and c.channel like 'lark%' and (c.external_id=? or c.external_id glob ?))))`,
  itemId, `lark:${chat}`, `lark:${chat}@*`, chat, `${chat}#*`);
}
