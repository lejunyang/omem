import type { App } from "../../../../core/app.ts";
import { all, one, setKv } from "../../../../core/db.ts";
import { json } from "../../../../core/util.ts";

/**
 * A message is one row for everyone who has it, and copies of its chat may not say the same (docs/v2/context/
 * capture-privacy.md 5.5): what a copy says instead is on its line (`lark_message_lines.redactions`). The row says
 * what came while some copy still does; with none left it says what was made of it.
 */
/** `bare`: it says the same, but the files sent with it are not given in this copy. */
export type Covered = { text?: string; bare?: true };
/** Whether any line was ever covered: asked for every message read, so read once and set with the first one written. */
const any = new WeakMap<App, boolean>(), COVERED = "lark_covered_lines";
const anyCovered = (app: App) => any.get(app) ?? (any.set(app, !!one(app.db, "select 1 from kv where key = ?", COVERED)), any.get(app)!);
/** For writing one. */
export function coveredAs(app: App, text?: string): string {
  if (!anyCovered(app)) setKv(app.db, COVERED, "1");
  any.set(app, true);
  return JSON.stringify(text === undefined ? { bare: true } : { text } satisfies Covered);
}
export const readCovered = (v: string | null | undefined): Covered | null => json<Covered | null>(v ?? null, null);

/** The messages of this copy that are not as they came. */
export function coveredLines(app: App, sourceId: string): Map<string, Covered> {
  if (!anyCovered(app)) return new Map();
  return new Map(all<{ id: string; redactions: string }>(app.db, "select message_id id, redactions from lark_message_lines where source_id = ? and redactions is not null", sourceId).map((r) => [r.id, readCovered(r.redactions)!]));
}
/** A message as the copy in this space has it: null when it is as it came, undefined when it is not there. */
export function lineIn(app: App, spaceId: string, messageId: string): Covered | null | undefined {
  const line = one<{ redactions: string | null }>(app.db, `select l.redactions from lark_message_lines l join sources s on s.id = l.source_id
    where l.message_id = ? and s.space_id = ? and s.deleted_at is null order by case when l.redactions is null then 1 else 0 end limit 1`, messageId, spaceId);
  return line && readCovered(line.redactions);
}
/** What it says there instead, if anything. */
export const saidIn = (app: App, spaceId: string, messageId: string): string | undefined => (anyCovered(app) ? lineIn(app, spaceId, messageId)?.text : undefined);
/** Some copy other than this one has the message as it came. */
export const saidInFull = (app: App, messageId: string, except?: string | null) => !!one(app.db, `select 1 from lark_message_lines l join sources s on s.id = l.source_id
  where l.message_id = ? and l.source_id <> ? and l.redactions is null and s.deleted_at is null`, messageId, except ?? "");

/**
 * Messages read without going through a copy (the talk around one, what is quoted, what a watch starts from), as this
 * person has them: their own copy's words, else a team's. `content` is changed in place.
 */
export function asSaidTo<M extends { message_id: string; content: string }>(app: App, userId: string, messages: M[]): M[] {
  if (!messages.length || !anyCovered(app)) return messages;
  for (const m of messages) {
    const [own] = all<{ redactions: string | null }>(app.db, `select l.redactions from lark_message_lines l join sources s on s.id = l.source_id join spaces p on p.id = s.space_id
      where l.message_id = ? and s.deleted_at is null and (p.kind <> 'personal' or p.owner_id = ?) order by case when p.kind = 'personal' then 0 else 1 end limit 1`, m.message_id, userId);
    m.content = readCovered(own?.redactions)?.text ?? m.content;
  }
  return messages;
}
