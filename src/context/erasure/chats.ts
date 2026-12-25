import type { App } from "../../core/app.ts";
import { one } from "../../core/db.ts";
import { ERASED } from "../../kernel/base/message-origins.ts";
import { json } from "../../core/util.ts";
import { erasureOf } from "../../kernel/channels/erasure-points.ts";
import { maskMessageLines } from "../../kernel/channels/masked-lines.ts";
import { upsertSource, type SourceKind } from "../sources/store.ts";
import type { Hold } from "./held.ts";
import { chatBody } from "./passages.ts";

type Chat = { id: string; space_id: string; uri: string; title: string; mime: string | null; meta: string; text: string };

/**
 * Some lines of a chat: each becomes “这条内容已删除” where it is, with its message's id, and so does what replies to
 * it quote of it. No line moves, so what cites the others stays right. Returns what the lines said: `own` those of no
 * message with an id, which nobody else can have a copy of.
 */
export async function coverLines(app: App, hold: Hold, id: string, lines: ReadonlySet<number>, messages: Iterable<string>): Promise<{ own: string[]; said: string[] }> {
  const s = (await one<Chat>(app.db, "select id, space_id, uri, title, mime, meta, text from sources where id = ?", id))!;
  const was = s.text.split("\n"), next = [...was], gone = new Set(messages);
  maskMessageLines(next, gone, await erasureOf(s.uri)?.replies(app, id, gone) ?? new Map(), ERASED);
  // A line without a message id: another channel's, or one from before they were kept.
  for (const n of lines) if (was[n - 1] !== undefined && next[n - 1] === was[n - 1]) next[n - 1] = ERASED;
  const changed = next.flatMap((l, i): [number, string, string][] => (l === was[i] ? [] : [[i + 1, was[i], l]]));
  await hold.lines(id, changed);
  await upsertSource(app, { spaceId: s.space_id, kind: "chat", uri: s.uri, title: s.title, mime: s.mime, meta: json(s.meta, {}), previousText: s.text, text: next.join("\n") });
  const out = { own: [] as string[], said: [] as string[] };
  for (const [n, l, is] of changed) if (lines.has(n)) (is === ERASED ? out.own : out.said).push(chatBody(l));
  return out;
}

/** Puts lines back, those still covered. */
export async function uncoverLines(app: App, id: string, lines: [number, string, string][]) {
  const s = await one<Chat & { kind: SourceKind; deleted_at: string | null }>(app.db, "select id, space_id, kind, uri, title, mime, meta, text, deleted_at from sources where id = ?", id);
  if (!s || s.deleted_at) return;
  const now = s.text.split("\n");
  for (const [n, was, is] of lines) if (now[n - 1] === is) now[n - 1] = was;
  await upsertSource(app, { spaceId: s.space_id, kind: s.kind, uri: s.uri, title: s.title, mime: s.mime, meta: json(s.meta, {}), previousText: s.text, text: now.join("\n") });
}
