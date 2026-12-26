import { seqEach, seqMap } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { all, one, run, tx } from "../../../../core/db.ts";
import { json, now } from "../../../../core/util.ts";
import { sourceLineCount, sourceText, upsertSource } from "../../../../context/sources/store.ts";
import { blockedRefs } from "../../../../kernel/identity/capture/blocks.ts";
import { hostAccount, personalSpaceOwner } from "../../../../kernel/identity/space-jobs.ts";
import { larkOpenIdOf } from "../identity/open-id.ts";
import { larkConfig } from "../module/config.ts";
import { readCovered, saidIn } from "./covered.ts";
import { formatLine, localResources, type LarkMessage, type ResourceRef } from "./lark-messages.ts";

/**
 * A chat source's text put together again from its messages. Until 2026-12-24 new messages could be written over a copy
 * that had been moved to another space, with nothing of what it had (sources/store.ts `goesOn` keeps that from happening):
 * the messages are still there as rows, each said to be on a line that is gone. One message is one line, so a source with
 * more messages than lines has lost some.
 */
export type Short = { id: string; space: string; messages: number; lines: number };
export async function shortChats(app: App, id = ""): Promise<Short[]> {
  const out: Short[] = [], chats = await all<{ id: string; space: string }>(app.db, `select id, space_id "space" from sources where kind = 'chat' and uri like 'lark:oc%' and deleted_at is null and (? = '' or id = ?) order by id`, id, id);
  let since = performance.now();
  for (const c of chats) {
    const messages = (await one<{ n: number }>(app.db, "select count(*) n from lark_message_lines where source_id = ?", c.id))!.n, lines = messages ? await sourceLineCount(app, c.id) : 0;
    if (messages > lines) out.push({ ...c, messages, lines });
    // A library has thousands: the others get their turn.
    if (performance.now() - since > 30) { await new Promise((go) => setImmediate(go)); since = performance.now(); }
  }
  return out;
}

type Row = { message_id: string; chat_id: string; thread_id: string | null; parent_id: string | null; sender_id: string | null; sender_name: string; sender_kind: string; msg_type: string; content: string; create_ms: number; resources: string; redactions: string | null };
const said = (r: Row): LarkMessage => ({ message_id: r.message_id, chat_id: r.chat_id, thread_id: r.thread_id ?? undefined, msg_type: r.msg_type, content: r.content, create_time: String(r.create_ms),
  sender: { id: r.sender_id ?? undefined, name: r.sender_name || undefined, sender_type: r.sender_kind === "app" ? "app" : undefined } } as LarkMessage);

/** In the order they were sent. Null, and nothing is changed, when a line of it is of no message that is kept: there is no saying where that goes. */
export async function rebuildChat(app: App, id: string): Promise<{ lines: number } | null> {
  const s = await one<{ space_id: string; uri: string; title: string; mime: string | null; meta: string }>(app.db, "select space_id, uri, title, mime, meta from sources where id = ? and kind = 'chat' and deleted_at is null", id);
  if (!s) return null;
  const rows = await all<Row>(app.db, "select m.message_id, m.chat_id, m.thread_id, m.parent_id, m.sender_id, m.sender_name, m.sender_kind, m.msg_type, m.content, m.create_ms, m.resources, l.redactions from lark_message_lines l join lark_messages m on m.message_id = l.message_id where l.source_id = ? order by m.create_ms, m.position, l.line, m.message_id", id);
  const have = new Set(rows.map((r) => r.message_id)), text = await sourceText(app, id);
  if (!rows.length || text.split("\n").some((l) => l.trim() && !have.has(/\((om_[\w-]+)\)$/.exec(l)?.[1] ?? ""))) return null;

  const holder = await personalSpaceOwner(app, s.space_id), owner = larkConfig(app).ownerOpenId || undefined;
  const self = holder && holder !== (await hostAccount(app)).userId ? await larkOpenIdOf(app, holder) : owner, local = localResources(app, s.space_id);
  const asHere = (r: Row) => { const c = readCovered(r.redactions); return c ? { ...r, content: c.text ?? r.content, resources: "{}" } : r; };
  const byId = new Map(rows.map((r) => [r.message_id, asHere(r)])), parents = [...new Set(rows.flatMap((r) => r.parent_id ?? []))], gone = await blockedRefs(app, { spaceId: s.space_id }, parents);
  const quoted = async (p: string | null) => {
    const r = !p || gone.has(p) ? undefined : byId.get(p) ?? await one<Pick<Row, "sender_name" | "content">>(app.db, "select sender_name, content from lark_messages where message_id = ?", p);
    return r ? { sender: r.sender_name || "?", text: byId.has(p!) ? r.content : await saidIn(app, s.space_id, p!) ?? r.content } : null;
  };
  const lines = await seqMap([...byId.values()], async (r) => formatLine(said(r), { owner: self, quoted: await quoted(r.parent_id), resources: await local(json<Record<string, ResourceRef>>(r.resources, {})) }));
  // What has been read of it stays read: only what comes after these lines is new.
  const { unreadSince: _, ...meta } = json<Record<string, unknown>>(s.meta, {});
  await tx(app.db, async () => {
    await upsertSource(app, { spaceId: s.space_id, kind: "chat", uri: s.uri, title: s.title, mime: s.mime, text: lines.join("\n"), previousText: text, goesOn: id, meta: { ...meta, appendedFrom: lines.length + 1, rebuiltAt: now() } });
    await seqEach([...byId.keys()], async (m, i) => {
      await run(app.db, "update lark_message_lines set line = ? where source_id = ? and message_id = ?", i + 1, id, m);
      await run(app.db, "update lark_messages set line = ? where source_id = ? and message_id = ?", i + 1, id, m);
    });
  });
  return { lines: lines.length };
}

/** Lists them; `apply` puts them together again, one at a time. */
export async function repairChats(app: App, opts: { id?: string; apply?: boolean }) {
  const found = await shortChats(app, opts.id);
  if (!opts.apply) return { applied: false, found };
  const done: (Short & { now: number | null; ms: number })[] = [];
  for (const c of found) {
    const t = performance.now(), r = await rebuildChat(app, c.id);
    done.push({ ...c, now: r?.lines ?? null, ms: Math.round(performance.now() - t) });
    await new Promise((go) => setImmediate(go));
  }
  return { applied: true, found: done };
}
