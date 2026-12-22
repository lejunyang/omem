import type { App } from "../../../../core/app.ts";
import { all, one, run, setKv, withinTx } from "../../../../core/db.ts";
import { json } from "../../../../core/util.ts";
import { deleteSourceInTransaction, upsertSource } from "../../../../context/sources/store.ts";
import { invalidateRecalledLines } from "../../../../context/sources/links/recall-lines.ts";
import { withoutOpenIds } from "../identity/open-id.ts";

export const RECALLED = "这条消息已撤回";
const key = (chat: string, id: string) => `lark_recalled:${id}/${chat}`;

/** The message table uses Feishu's message id as key; scope every change to its chat as well. */
export function larkMaterialRecalled(app: App, chat: string, id: string): boolean {
  return !!one(app.db, "select 1 from kv where key = ?", key(chat, id));
}

/** One indexed lookup per batch. A late body cannot create a capture for an unseen recall. */
export function currentLarkMaterials<M extends { message_id: string; chat_id?: string; deleted?: boolean }>(app: App, chat: string, messages: M[]): M[] {
  const scoped = messages.filter(m => !m.chat_id || m.chat_id === chat);
  for (const m of scoped) if (m.deleted) recallLarkMaterial(app, chat, m.message_id);
  if (!scoped.length) return [];
  if (scoped.length === 1) return scoped[0].deleted || larkMaterialRecalled(app, chat, scoped[0].message_id) ? [] : scoped;
  const dead = new Set<string>();
  for (let i = 0; i < scoped.length; i += 16) {
    const keys = scoped.slice(i, i + 16).map(m => key(chat, m.message_id));
    while (keys.length < 16) keys.push("");
    for (const r of all<{ key: string }>(app.db, "select key from kv where key in (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", ...keys)) dead.add(r.key);
  }
  return scoped.filter(m => !m.deleted && !dead.has(key(chat, m.message_id)));
}

/** The resource URLs only carry the message id. When its row is known, its chat must match. */
export function larkResourceRecalled(app: App, id: string): boolean {
  const row = one<{ chat_id: string }>(app.db, "select chat_id from lark_messages where message_id = ?", id);
  if (row) return larkMaterialRecalled(app, row.chat_id, id);
  const prefix = `lark_recalled:${id}/`;
  return !!one(app.db, "select 1 from kv where key >= ? and key < ? limit 1", prefix, prefix + "\uffff");
}

/** A trust-checked event or an explicit deleted flag from a read API, never an absent message.
 * This cannot create a capture or change its audience. Copies without structured rows predate
 * per-reader line mappings, so match their chat address AND the exact suffix of a stored line. */
export function recallLarkMaterial(app: App, chatId: string, messageId: string): void {
  if (!chatId || !messageId || !/^[\w-]+$/.test(chatId) || !/^[\w-]+$/.test(messageId)) return;
  const uri = `lark:${chatId}`;
  const retired: { id: string; spaceId: string }[] = [];
  withinTx(app.db, () => {
    setKv(app.db, key(chatId, messageId), "1", false);
    retired.push(...retireAttachments(app, chatId, messageId));
    scrubConversation(app, chatId, messageId);
    run(app.db, `update lark_messages set content=?, msg_type='text', raw_content=null, resources='{}', mentions='[]', reactions='[]', parent_id=null
      where chat_id=? and message_id=? and (content!=? or msg_type!='text' or raw_content is not null or resources!='{}' or mentions!='[]' or reactions!='[]' or parent_id is not null)`,
      RECALLED, chatId, messageId, RECALLED);
    run(app.db, "delete from lark_doc_links where chat_id=? and message_id=?", chatId, messageId);
    const row = one<{ chat_id: string }>(app.db, "select chat_id from lark_messages where message_id=?", messageId);
    const cache = `lark_res:${messageId}/`;
    if (!row || row.chat_id === chatId) run(app.db, "delete from kv where key>=? and key<?", cache, cache + "\uffff");
    const replies = new Map(all<{ message_id: string; content: string }>(app.db,
      "select message_id, content from lark_messages where chat_id=? and parent_id=?", chatId, messageId).map(r => [r.message_id, r.content]));
    const candidates = all<{ id: string }>(app.db, `select id from sources where kind='chat' and deleted_at is null and
      (uri=? or (uri>=? and uri<?)) and (text like ? escape '!' or (?=1 and text like '% ↩ 回复 %'))`,
      uri, uri + "@", uri + "@\uffff", `%(${messageId.replace(/[!_%]/g, "!$&")})%`, Number(replies.size > 0));
    for (const { id } of candidates) {
      const s = one<{ space_id: string; title: string; uri: string; mime: string | null; text: string; meta: string }>(app.db,
        "select space_id,title,uri,mime,text,meta from sources where id=?", id)!;
      const lines = s.text.split("\n"), changed: number[] = [], withdrawn = new Set<number>();
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i], mid = /\(([\w-]+)\)$/.exec(line)?.[1];
        if (!mid) continue;
        let next: string;
        if (mid === messageId) { next = `${RECALLED} (${mid})`; withdrawn.add(i + 1); }
        else if (replies.has(mid) && line.includes(" ↩ 回复 ")) {
          // The last captured rendering of a reply can belong to another member. Its body is
          // only a delimiter witness; copy the suffix from THIS source, never from another
          // person's structured row. A quoted string can itself contain '」: '.
          const links = /((?: → src:[\w-]+)*) \([\w-]+\)$/.exec(line)?.[1] ?? "";
          const body = withoutOpenIds(replies.get(mid)!).replace(/\r?\n/g, " ⏎ ");
          const suffix = `」: ${body}${links} (${mid})`;
          const cut = line.endsWith(suffix) ? line.length - suffix.length : line.lastIndexOf("」: ");
          const start = line.indexOf(" ↩ 回复 ");
          if (cut < start) continue; // Not a preview made by the formatter.
          next = line.slice(0, start) + ` ↩ 回复「${RECALLED}` + line.slice(cut);
        } else continue;
        if (next !== line) { lines[i] = next; changed.push(i + 1); }
      }
      if (!changed.length) continue;
      // No archive route selection: change this existing copy in place, not the host's default space.
      upsertSource(app, { spaceId: s.space_id, kind: "chat", uri: s.uri, title: s.title, mime: s.mime, meta: json(s.meta, {}), previousText: s.text, text: lines.join("\n") });
      invalidateRecalledLines(app, id, s.space_id, changed, withdrawn);
    }
  });
  for (const s of retired) app.emit({ type: "changed", entity: "source", id: s.id, spaceId: s.spaceId });
}

/**
 * Attachments imported as materials of their own: the ids the message row names (read before its
 * resources are cleared) and copies whose address carries this message. A material another live
 * message still names (the same file name posted twice) stays. Tombstones keep old citations
 * explaining themselves; their saved quotes of the withdrawn file are dropped.
 */
function retireAttachments(app: App, chatId: string, messageId: string) {
  const row = one<{ resources: string }>(app.db, "select resources from lark_messages where chat_id=? and message_id=?", chatId, messageId);
  const ids = new Set(Object.values(json<Record<string, { sourceId?: string }>>(row?.resources, {})).map(r => r?.sourceId).filter((v): v is string => typeof v === "string" && !!v));
  const prefix = `lark:${chatId}/${messageId}/`;
  for (const r of all<{ id: string }>(app.db, "select id from sources where uri>=? and uri<? and deleted_at is null", prefix, prefix + "\uffff")) ids.add(r.id);
  const out: { id: string; spaceId: string }[] = [];
  for (const id of ids) {
    const s = one<{ space_id: string }>(app.db, "select space_id from sources where id=? and deleted_at is null", id);
    if (!s) continue;
    const shared = all<{ chat_id: string; message_id: string; resources: string }>(app.db,
      "select chat_id, message_id, resources from lark_messages where cast(resources as text) like ? escape '!'", `%${id.replace(/[!_%]/g, "!$&")}%`)
      .some(m => !(m.chat_id === chatId && m.message_id === messageId) &&
        Object.values(json<Record<string, { sourceId?: string }>>(m.resources, {})).some(r => r?.sourceId === id));
    if (shared) continue;
    deleteSourceInTransaction(app, id);
    run(app.db, "update cite_anchors set quote='', quote_hash='', snapshot=null where source_id=?", id);
    out.push({ id, spaceId: s.space_id });
  }
  return out;
}

/**
 * The bot's own conversation stored the question as the person sent it (inbox.ts `externalId`).
 * Later turns of that conversation read it back, so it gets the same placeholder as the material.
 */
function scrubConversation(app: App, chatId: string, messageId: string) {
  const rows = all<{ id: string; meta: string }>(app.db, `select id, meta from messages where role='user' and text!=?
    and cast(meta as text) like ? escape '!'
    and conversation_id in (select id from conversations where external_id=? or substr(external_id,1,?)=?)`,
    RECALLED, `%${messageId.replace(/[!_%]/g, "!$&")}%`, chatId, chatId.length + 1, chatId + "#");
  for (const r of rows) if (json<{ externalId?: unknown }>(r.meta, {}).externalId === messageId)
    run(app.db, "update messages set text=? where id=?", RECALLED, r.id);
}
