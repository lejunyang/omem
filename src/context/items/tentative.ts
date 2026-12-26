import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { now } from "../../core/util.ts";
import { setParent } from "./parent.ts";
import { getItem, isClosed, upsertItem } from "./store.ts";

/**
 * A line the assistant put together on its own (items/lines.ts proposeLines): the nightly work-state saw
 * the owner pushing on a few open items and hung them under one line, without asking. It is looked at
 * and ends like any line, shows on the work page with 留下 / 解散 and can be renamed; it stays off what is
 * sent to the owner until it holds something for them to decide, and never asks whether it may end.
 * The owner keeping it (留下, or starting one of its steps) makes it a line like any other.
 *
 * Kept in `kv` (`line_tentative:<id>`), apart from lines.ts and lifecycle.ts, which both read it.
 */
const KEY = (id: string) => `line_tentative:${id}`;

export const isTentative = async (app: App, id: string) => !!await one(app.db, "select 1 from kv where key = ?", KEY(id));
export const markTentative = async (app: App, id: string) =>
  void await run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value = excluded.value", KEY(id), now());
/** True when it was one. */
export const clearTentative = async (app: App, id: string) => (await run(app.db, "delete from kv where key = ?", KEY(id))).changes > 0;

/** The ids among these that are the assistant's own lines. */
export async function tentativeAmong(app: App, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  return new Set((await all<{ key: string }>(app.db, "select key from kv where key in (select 'line_tentative:' || value from json_each(?))", JSON.stringify(ids))).map((r) => r.key.slice("line_tentative:".length)));
}

/**
 * A line the assistant put together that went still (items/lifecycle.ts sweepLines: watched long, nothing
 * moving, something under it still open): it lets go of it without asking. The items under it stand on
 * their own again, nothing of theirs is closed.
 */
export async function releaseLine(app: App, id: string) {
  const line = await getItem(app, id);
  if (line.kind !== "line" || !await isTentative(app, id) || isClosed(line.status)) return false;
  const kids = await all<{ id: string }>(app.db, "select id from items where parent_id = ?", id);
  for (const k of kids) await setParent(app, k.id, null, "agent");
  await upsertItem(app, id, { status: "cancelled", note: `我自己归的这条线很久没有动静，解散了；下面 ${kids.length} 件事项各自留着。要的话在工作页“已结束”里恢复。` }, "agent");
  await clearTentative(app, id);
  return true;
}
