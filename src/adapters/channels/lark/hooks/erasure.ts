import { seqReduce } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { all, one } from "../../../../core/db.ts";
import { json } from "../../../../core/util.ts";
import { ERASED } from "../../../../kernel/base/message-origins.ts";
import type { ChannelErasure, MessageLine } from "../../../../kernel/channels/erasure-points.ts";
import { extend } from "../../../../kernel/modules/extension-points.ts";

const places = (n: number) => Array.from({ length: n }, () => "?").join(",");
function* parts(list: readonly string[]) { for (let i = 0; i < list.length; i += 400) yield list.slice(i, i + 400); }
const addressOf = async (app: App, sourceId: string) => (await one<{ uri: string }>(app.db, "select uri from sources where id = ?", sourceId))?.uri ?? "";
const chatOf = async (app: App, sourceId: string) => (await addressOf(app, sourceId)).replace(/^lark:|[@/].*$/g, "");

/** One that came from another device says its line on the message alone. */
const lines = (app: App, sourceId: string, from = 1, to = Number.MAX_SAFE_INTEGER) => all<MessageLine>(app.db,
  `select line, message_id message from lark_message_lines where source_id = ? and line between ? and ?
    union select line, message_id from lark_messages where source_id = ? and line between ? and ? order by line`, sourceId, from, to, sourceId, from, to);

async function known(app: App, person: string) {
  const ids = new Set([person]), names = new Set([person]);
  for (const p of await all<Record<"cli_open_id" | "bot_open_id" | "user_id" | "name", string | null>>(app.db,
    "select cli_open_id, bot_open_id, user_id, name from lark_people where cli_open_id = ? or bot_open_id = ? or user_id = ? or name = ? or lower(email) = lower(?)", person, person, person, person, person)) {
    for (const v of [p.cli_open_id, p.bot_open_id, p.user_id]) if (v) ids.add(v);
    if (p.name) names.add(p.name);
  }
  return { ids: [...ids], names: [...names] };
}

/** The messages of a chat meeting a condition, read in the chat's order: a lookup per line of a busy chat would take minutes from a disk. */
const messagesWhere = async (app: App, chat: string, sql: string, ...params: (string | number)[]) =>
  (await all<{ id: string }>(app.db, `select m.message_id id from lark_messages m where m.chat_id = ? and ${sql}`, chat, ...params)).map((m) => m.id);

/** Feishu's own copies of what is deleted (kernel/channels/erasure-points.ts). */
extend("lark", "channelErasure", {
  channel: "lark",
  lines,
  names: async (app, person) => (await known(app, person)).names,
  async find(app, sourceIds, what) {
    const copies = new Map<string, string[]>(), out: Awaited<ReturnType<ChannelErasure["find"]>> = [];
    for (const s of sourceIds) { const chat = await chatOf(app, s); copies.set(chat, [...(copies.get(chat) ?? []), s]); }
    const who = "person" in what ? await known(app, what.person) : null;
    for (const [chat, ids] of copies) {
      const found = new Set(who
        ? await messagesWhere(app, chat, `(m.sender_id in (${places(who.ids.length)}) or m.sender_name in (${places(who.names.length)}) or ${who.ids.map(() => "m.mentions like ?").join(" or ")})`, ...who.ids, ...who.names, ...who.ids.map((i) => `%"${i}"%`))
        : "ids" in what ? what.ids : "from" in what ? await messagesWhere(app, chat, "m.create_ms between ? and ?", what.from, what.to) : []);
      if (found.size) for (const sourceId of ids) for (const l of await lines(app, sourceId)) if (found.has(l.message)) out.push({ sourceId, ...l });
    }
    return out;
  },
  async sentWith(app, sourceId, messages) {
    const s = (await one<{ space_id: string; uri: string }>(app.db, "select space_id, uri from sources where id = ?", sourceId))!, chat = await chatOf(app, sourceId);
    const out = new Set<string>(), taken = new Set(messages), base = `lark:${chat}`;
    for (const f of await all<{ id: string; uri: string }>(app.db, "select id, uri from sources where space_id = ? and uri >= ? and uri < ? and deleted_at is null", s.space_id, `${base}/`, `${base}0`))
      if (taken.has(f.uri.slice(base.length + 1).split("/")[0])) out.add(f.id);
    // A file another message, one that stays, was sent with too is not taken.
    const sent = new Map<string, boolean>();
    for (const m of await all<{ message_id: string; resources: string }>(app.db, "select message_id, resources from lark_messages where chat_id = ? and resources <> '{}'", chat))
      for (const f of Object.values(json<Record<string, { sourceId?: string }>>(m.resources, {})))
        if (f?.sourceId) sent.set(f.sourceId, (sent.get(f.sourceId) ?? true) && taken.has(m.message_id));
    for (const [file, whole] of sent) {
      if (!whole) out.delete(file);
      else if (await one(app.db, "select 1 from sources where id = ? and space_id = ? and deleted_at is null", file, s.space_id)) out.add(file);
    }
    return [...out];
  },
  replies: async (app, sourceId, messages) => new Map((await all<{ message_id: string; parent_id: string; content: string }>(app.db,
    "select message_id, parent_id, content from lark_messages where chat_id = ? and parent_id is not null", await chatOf(app, sourceId))).filter((r) => messages.has(r.parent_id)).map((r) => [r.message_id, r.content])),
  async release(app, hold, messages, copies) {
    const out: Awaited<ReturnType<ChannelErasure["release"]>> = { sole: [], held: [], files: [], gone: [] };
    for (const ids of parts([...copies])) for (const batch of parts(messages)) await hold.remove("lark_message_lines", `source_id in (${places(ids.length)}) and message_id in (${places(batch.length)})`, ...ids, ...batch);
    for (const ids of parts(messages)) {
      const others = new Map((await all<{ message_id: string; source_id: string; line: number }>(app.db, `select l.message_id, l.source_id, l.line from lark_message_lines l join sources s on s.id = l.source_id
        where s.deleted_at is null and l.message_id in (${places(ids.length)})`, ...ids)).map((r) => [r.message_id, r]));
      for (const m of await all<{ message_id: string; content: string; source_id: string | null; resources: string }>(app.db, `select message_id, content, source_id, resources from lark_messages where message_id in (${places(ids.length)})`, ...ids)) {
        const kept = !!m.source_id && !copies.has(m.source_id) && !!await one(app.db, "select 1 from sources where id = ? and deleted_at is null", m.source_id);
        const other = others.get(m.message_id);
        if (kept || other) {
          out.held.push(m.content);
          if (!kept) await hold.patch("lark_messages", [{ message_id: m.message_id }], { source_id: other!.source_id, line: other!.line });
          continue;
        }
        out.sole.push(m.content);
        out.gone.push(m.message_id);
        for (const r of Object.values(json<Record<string, { file?: string }>>(m.resources, {}))) if (r?.file) out.files.push(r.file);
      }
    }
    await hold.patch("lark_messages", out.gone.map((message_id) => ({ message_id })), { content: ERASED, msg_type: "text", raw_content: null, resources: "{}", mentions: "[]", reactions: "[]", parent_id: null, source_id: null, line: null });
    return out;
  },
  async hide(app, hold, gone) {
    const texts: string[] = [], files: string[] = [];
    for (const ids of parts(gone.sources)) {
      for (const d of await all<{ file_token: string; snapshot: string | null }>(app.db, `select file_token, snapshot from lark_doc_subscriptions where source_id in (${places(ids.length)})`, ...ids)) {
        if (d.snapshot) texts.push(d.snapshot);
        // Without its link the next edit is only announced, not read and kept again.
        await hold.patch("lark_doc_subscriptions", [{ file_token: d.file_token }], { snapshot: null, title: "", link: "", source_id: null });
      }
      // Its place in the knowledge base stays, without its title, unless somebody else has a copy.
      for (const n of await all<{ token: string; title: string }>(app.db, `select token, title from wiki_nodes n where source_id in (${places(ids.length)}) and title <> ''
        and not exists (select 1 from sources o join sources s on s.origin_key = o.origin_key where s.id = n.source_id and o.deleted_at is null)`, ...ids)) {
        texts.push(n.title);
        await hold.patch("wiki_nodes", [{ token: n.token }], { title: "" });
      }
      for (const m of await all<{ meeting_id: string; topic: string }>(app.db, `select meeting_id, topic from lark_meetings where source_id in (${places(ids.length)})`, ...ids)) {
        texts.push(m.topic);
        for (const l of await all<{ text: string }>(app.db, "select text from lark_meeting_lines where meeting_id = ?", m.meeting_id)) texts.push(l.text);
        await hold.remove("lark_meeting_lines", "meeting_id = ?", m.meeting_id);
        await hold.patch("lark_meetings", [{ meeting_id: m.meeting_id }], { topic: "", participants: "[]", plan: null, answers: "{}" });
      }
    }
    for (const ids of parts(gone.messages)) await hold.remove("lark_doc_links", `message_id in (${places(ids.length)})`, ...ids);
    const ids = new Set(gone.messages);
    if (ids.size) for (const r of await all<{ key: string; value: string }>(app.db, "select key, value from kv where key >= 'lark_res:' and key < 'lark_res;'")) {
      if (!ids.has(r.key.slice("lark_res:".length).split("/")[0])) continue;
      files.push(r.value);
      await hold.remove("kv", "key = ?", r.key);
    }
    return { texts, files };
  },
  sentBy: (app, runs) => seqReduce([...parts(runs)], async (n, p) => n + (await one<{ n: number }>(app.db, `select count(*) n from lark_sent where run_id in (${places(p.length)})`, ...p))!.n, 0),
});
