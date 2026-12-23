import type { SQLInputValue } from "node:sqlite";
import type { App } from "../../core/app.ts";
import { one, run } from "../../core/db.ts";
import { ERASED } from "../../kernel/base/message-origins.ts";
import { json, now } from "../../core/util.ts";
import { anchorHolder } from "../sources/links/cite-anchors.ts";
import { reindexMemory } from "../memory/store.ts";
import { CARRIERS } from "./cited.ts";
import { standing } from "./evidence.ts";
import { itemsOf, waits } from "./rows.ts";

/** A line of a timeline that rested on other things too. */
const EVIDENCE_GONE = "这条依据已删除";
/** From a chat's cited line on, no more than this is read again for one finding. */
const READ_AGAIN = 300;

/**
 * The moment something is wiped, what rested on other things too (`rewrite`) and needs nobody to write it is settled:
 * its references to what is gone go. A timeline line says its evidence was deleted; an item's current state is emptied,
 * for the next look at the item to say it anew; what is suggested or derived from it lapses, and 整理 reads the evidence
 * that is left again. Memories and pages are written again later (rewrite.ts). Inside the caller's transaction; returns
 * the materials to read again, by space, with the line to read a chat from. `quiet`: another device did the same to its rows, and wrote some again since: they win.
 */
export function settle(app: App, erasureId: string, quiet = false): Map<string, Record<string, number>> {
  const again = new Map<string, Record<string, number>>();
  for (const i of itemsOf(app, erasureId)) {
    if (!waits(i) || i.kind === "page") continue;
    const kind = i.kind as keyof typeof CARRIERS, carrier = CARRIERS[kind], id = kind === "item-event" ? Number(i.ref) : i.ref;
    const row = one<Record<string, SQLInputValue>>(app.db, `select * from ${carrier.table} where id = ?`, id);
    const set = (all: Record<string, SQLInputValue>) => {
      const patch = Object.entries(all).filter(([c]) => !(quiet && c === "updated_at"));
      run(app.db, `update ${carrier.table} set ${patch.map(([c]) => `"${c}" = ?`).join(", ")} where id = ?`, ...patch.map(([, v]) => v), id);
    };
    const refs = Object.fromEntries(carrier.refs.map((c) => [c, json<unknown>(row?.[c] as string | null, null)]).filter(([, v]) => Array.isArray(v)) as [string, string[]][]);
    const left = Object.fromEntries(Object.entries(refs).map(([c, v]) => [c, standing(app, i.space_id ?? "", v)])), stored = Object.fromEntries(Object.entries(left).map(([c, v]) => [c, JSON.stringify(v)]));
    if (row && kind === "memory" && left.source_refs.length) {
      set({ ...stored, updated_at: now() });
      anchorHolder(app, `mem:${id}`);
      continue;
    }
    if (row && kind === "item") set({ ...stored, now: null, updated_at: now() });
    else if (row && kind.startsWith("item-")) set({ ...Object.fromEntries(Object.entries(carrier.blank(row)).map(([c, v]) => [c, v === ERASED ? EVIDENCE_GONE : v])), ...stored });
    else if (row) {
      set(carrier.blank(row));
      if (kind === "memory") reindexMemory(app, String(id));
      if (kind === "finding" || kind === "profile") for (const ref of Object.values(left).flat()) readAgain(app, ref, again);
    }
    run(app.db, "update erasure_items set state = 'erased', updated_at = ? where erasure_id = ? and kind = ? and ref = ?", now(), erasureId, i.kind, i.ref);
  }
  return again;
}

function readAgain(app: App, ref: string, again: Map<string, Record<string, number>>) {
  const m = /^src:([^#\s]+)(?:#L(\d+))?/.exec(ref);
  const s = m && one<{ id: string; space_id: string; kind: string; text: string }>(app.db, "select id, space_id, kind, text from sources where id = ? and deleted_at is null", m[1]);
  if (!s) return;
  const line = Number(m[2] ?? 1);
  if (s.kind === "chat" && s.text.split("\n").length - line > READ_AGAIN) return;
  const space = again.get(s.space_id) ?? again.set(s.space_id, {}).get(s.space_id)!;
  space[s.id] = Math.min(space[s.id] ?? line, line);
}
