import type { App } from "../../../core/app.ts";
import { one, run } from "../../../core/db.ts";
import { HttpError, json, newId, now, sha256 } from "../../../core/util.ts";
import { flagsFromMeta } from "../../sources/guard.ts";
import { notesOf, notesOn } from "../../sources/intake/attention.ts";
import { sourceVisible } from "../../../kernel/identity/visibility.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { closedClassOf } from "../../../kernel/modules/context-classes.ts";
import type { Item } from "../store.ts";
import { itemAccess } from "../access.ts";

type Version = { id: string; at: string; by: "agent" | "user"; decidedAt: string };
export type DecisionTime = { at?: string; owner?: boolean; validUntil?: string };
type Guard = { base: string; time: DecisionTime; proof: string | null; due: string | null };
export type Deadline = { id: string; item_id: string; due: string | null; summary: string; refs: string; ask_id: string | null };

export async function markDue(app: App, itemId: string, by: Version["by"], decidedAt?: string) {
  const at = now();
  const value: Version = { id: newId("due"), at, by, decidedAt: decidedAt || at };
  await run(app.db, "update items set due_revision=? where id=?", JSON.stringify(value), itemId);
}

async function current(app: App, itemId: string) {
  const row = await one<{ user_id: string; space_id: string; due_at: string | null; due_revision: string | null }>(app.db,
    "select user_id,space_id,due_at,due_revision from items where id=?", itemId);
  if (!row) throw new HttpError(404, "事项已移除");
  const version = json<Version | null>(row.due_revision ?? "", null);
  return { version, user: row.user_id, base: sha256(JSON.stringify([row.user_id, row.space_id, row.due_at, row.due_revision])) };
}

/** Bind to the actual lines. Appending to a chat must not invalidate an older unedited message. */
async function proof(app: App, user: string, refs: readonly string[]) {
  if (!refs.length || !contextActive("sources")) return null;
  const stamps: string[] = [];
  for (const ref of refs) {
    const m = /^src:([\w-]+)#L(\d+)(?:-L?(\d+))?$/.exec(ref);
    if (!m || await sourceVisible(app, user, m[1]) !== true) return null;
    const s = await one<{ text: string; kind: string; uri: string; meta: string; hash: string; space_id: string }>(app.db,
      "select text,kind,uri,meta,hash,space_id from sources where id=? and deleted_at is null", m[1]);
    if (!s || closedClassOf("sources", s)) return null;
    const a = Number(m[2]), b = Number(m[3] ?? m[2]), lines = s.text.split("\n");
    if (a < 1 || b < a || b > lines.length) return null;
    if (flagsFromMeta(s.meta).some(f => f.lineStart <= b && f.lineEnd >= a) ||
        notesOn((await notesOf(app, [m[1]])).get(m[1]), a, b).some(n => ["wrong", "exclude", "outdated"].includes(n.kind))) return null;
    const version = ["chat", "conversation"].includes(s.kind) ? "" : s.hash;
    stamps.push(sha256(JSON.stringify([ref, s.space_id, s.uri, version, lines.slice(a - 1, b)])));
  }
  return sha256(JSON.stringify(stamps.sort()));
}

export async function dueGuard(app: App, id: string, due: string | null, refs: string[], time: DecisionTime = {}) {
  const { base, user } = await current(app, id);
  return JSON.stringify({ base, due, proof: await proof(app, user, refs), time } satisfies Guard);
}

export async function checkDue(app: App, change: Deadline, item: Item, actor: "user" | "agent") {
  const row = await one<Deadline & { due_guard: string | null; at: string; status: string }>(app.db,
    "select id,item_id,due,refs,summary,ask_id,due_guard,at,status from item_changes where id=? and item_id=? and type='deadline'",
    change.id, item.id);
  if (!row || !["noted", "asked"].includes(row.status) || row.due !== change.due || row.refs !== change.refs ||
      row.ask_id !== change.ask_id || !row.due || ["done", "cancelled", "expired", "candidate"].includes(item.status))
    return { why: "事项或改期记录已变化" };
  if (!contextActive("items") || !await itemAccess(app, item.userId, item, "write")) return { why: "当前不能修改这件事项" };
  const { version, base } = await current(app, item.id);
  const guard = json<Guard | null>(row.due_guard ?? "", null);
  if (row.due_guard && !guard || guard && (guard.base !== base || guard.due !== row.due) ||
      !guard && version && row.at <= version.at) return { why: "截止时间已有新的决定" };
  const time = guard?.time;
  if (time?.validUntil && !(Date.parse(time.validUntil) > Date.now())) return { why: "改期依据已过有效期" };
  const live = await proof(app, item.userId, json<string[]>(row.refs, []));
  if (!live || guard && live !== guard.proof) return { why: "改期依据已变或无法核实" };
  if (actor === "agent") {
    if (!version && item.dueAt && time?.at && Date.parse(time.at) < Date.parse(item.createdAt))
      return { why: "这条消息早于事项创建时给出的截止时间" };
    if (version?.by === "user" && !time?.owner) return { why: "截止时间已经手动修改，需要本人重新确认" };
    if (version && !(Date.parse(time?.at ?? "") > Date.parse(version.decidedAt)))
      return { why: "不能确认原话晚于上次改期" };
    if (time?.at && !Number.isFinite(Date.parse(time.at))) return { why: "无法确认原话时间" };
  }
  return { decidedAt: actor === "agent" ? time?.at : undefined };
}

/** Also check before accepting a legacy card, so the controls stay usable if the decision went stale. */
export async function guardDueChoice(app: App, item: Item, changeId: string, askId: string) {
  const change = await one<Deadline>(app.db,
    "select id,item_id,due,refs,summary,ask_id from item_changes where id=? and item_id=? and ask_id=? and type='deadline' and status='asked'",
    changeId, item.id, askId);
  if (!change) return;
  const result = await checkDue(app, change, item, "user");
  if (result.why) throw new HttpError(409, result.why + "，请核对当前截止时间");
}
