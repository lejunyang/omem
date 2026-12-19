import type { App } from "../../../../core/app.ts";
import { all, iterate, one } from "../../../../core/db.ts";
import { isOwner } from "../../../../kernel/identity/permissions.ts";
import { OWNER } from "../../../../core/users.ts";
import { rawModuleSection } from "../../../../kernel/modules/config.ts";
import { extend } from "../../../../kernel/modules/extension-points.ts";
import type {} from "../../../../kernel/channels/stored-semantics.ts";
import { larkMainIds } from "../identity/open-id.ts";
import { DEFAULT_SIGNATURE } from "../module/config.ts";

/**
 * What stored Feishu history means (kernel/channels/stored-semantics.ts): whom the settings name by which open_id,
 * and which of the owner's messages `/ai` and the replies sent as the owner wrote (they end with
 * `commands.signature`). Read from the section as the settings hold it (`rawModuleSection`), each field checked by
 * hand, so the readers of history get the same answer with the module off; a missing or malformed field counts as
 * not set, and a missing or malformed signature as the default one. Messages the bots sent themselves are in
 * `lark_sent`; the readers that leave those out ask that table, not this hook.
 */
const record = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** The text `/ai` and the replies sent as the owner end with, trimmed; empty when the owner set it to nothing. */
function signature(app: Pick<App, "config">): string {
  const value = record(record(rawModuleSection(app, "lark"))?.commands)?.signature;
  return (typeof value === "string" ? value : DEFAULT_SIGNATURE).trim();
}

extend("lark", "storedChannelSemantics", {
  channel: "lark",
  ownerIds(app, userId) {
    const owner = userId === OWNER;
    const bots = record(rawModuleSection(app, "lark"))?.bots;
    const extra = (Array.isArray(bots) ? bots : []).flatMap((entry) => {
      const bot = record(entry);
      const id = bot?.ownerOpenId;
      if (!bot || typeof id !== "string" || !id) return [];
      // Whose assistant the bot is: the user it names, or, naming none, the installation's owner (as its schema reads it).
      return (bot.userId === undefined ? owner : bot.userId === userId) ? [id] : [];
    });
    // The main bot's `ownerOpenId` is the installation's owner's; an extra bot's never stands in for it.
    return { primary: owner ? larkMainIds(app).ownerOpenId : null, extra };
  },
  capturedGroup(app, chatId) {
    const cursor = one<{ kind: string; chat_mode: string }>(app.db, "select kind,chat_mode from lark_cursors where chat_id=?", chatId);
    const mode = cursor?.kind || cursor?.chat_mode;
    if (mode) return mode === "group" || mode === "topic";
  },
  speakersFrom(app, sourceId, from) {
    return all<{ sender_id: string }>(app.db,
      `select distinct m.sender_id from lark_messages m where m.sender_kind in ('user','owner') and m.sender_id is not null
        and m.message_id in (select message_id from lark_message_lines where source_id=? and line>=?
          union select message_id from lark_messages where source_id=? and line>=?)
        and not exists(select 1 from chat_reads c where c.chat_id=m.chat_id and c.message_id=m.message_id and c.source_id<>?)`,
      sourceId, from, sourceId, from, sourceId).map(s => s.sender_id);
  },
  participatedSince(app, chatId, userId, ids, since) {
    if (typeof since !== "number") {
      const { sourceId, from } = since;
      let spoke = false;
      for (const m of iterate<{ sender_id: string; self: number; mentions: string }>(app.db,
        `select m.sender_id, m.mentions, case when m.sender_kind='owner'
          and (case when p.kind='personal' then p.owner_id=? else ?=1 end)
          and not exists(select 1 from identities i where i.channel='lark' and i.external_id=m.sender_id and i.user_id<>?)
          then 1 else 0 end self
         from lark_messages m left join sources s on s.id=m.source_id left join spaces p on p.id=s.space_id
         where m.chat_id=? and m.message_id in (select message_id from lark_message_lines where source_id=? and line>=?
           union select message_id from lark_messages where source_id=? and line>=?)`,
        userId, Number(isOwner(app, userId)), userId, chatId, sourceId, from, sourceId, from)) {
        if (JSON.parse(m.mentions).some((mention: { id: string }) => ids.has(mention.id))) return "mentioned";
        if (m.self || ids.has(m.sender_id)) spoke = true;
      }
      return spoke && "spoke";
    }
    // 个人空间采集的“本人”是该成员，共享空间里是实例本人。
    if (one(app.db, `select 1 from lark_messages m left join sources s on s.id=m.source_id left join spaces p on p.id=s.space_id
      where m.chat_id=? and m.create_ms>? and m.sender_kind='owner'
        and (case when p.kind='personal' then p.owner_id=? else ?=1 end)
        and not exists(select 1 from identities i where i.channel='lark' and i.external_id=m.sender_id and i.user_id<>?) limit 1`,
      chatId, since, userId, Number(isOwner(app, userId)), userId)) return "spoke";
    if (!ids.size) return false;
    for (const id of ids)
      if (one(app.db, "select 1 from lark_messages where sender_id=? and chat_id=? and create_ms>? limit 1", id, chatId, since)) return "spoke";
    for (const m of iterate<{ mentions: string }>(app.db, "select mentions from lark_messages where chat_id=? and create_ms>? and mentions!='[]'", chatId, since))
      if (JSON.parse(m.mentions).some((mention: { id: string }) => ids.has(mention.id))) return "mentioned";
    return false;
  },
  isSyntheticOwnerMessage(app, { text, markAt }) {
    const mark = signature(app);
    if (!mark) return false;
    return markAt === "end" ? text.trimEnd().endsWith(mark) : text.includes(mark);
  },
});
