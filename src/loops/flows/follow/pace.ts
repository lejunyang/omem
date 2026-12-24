import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { localStamp, now } from "../../../core/util.ts";
import { changeKinds, changeLines, workChanges } from "../../../context/work/changes.ts";
import { parseLineRef, type LineRef } from "../../../context/sources/findings.ts";
import type { Item } from "../../../context/items/store.ts";
import { descendantIds } from "../../../context/items/tree.ts";
import { openIdsOf, writtenBy } from "../../../kernel/identity/chat-readers.ts";
import { nearDeadline } from "./budget.ts";

/**
 * 同一件事短时间内的几次变化合成一次处理：跟进和接手各自隔开 `flows.follow.gapMinutes` 分钟，这期间的新内容、
 * 新下一步攒着，到时候一起看。本人自己说的、点了他名的、临近截止的不等（等回音到了回查时间的在 takeover.ts 里也不等）。
 */
type Handled = { id: string; created_at: string };

/** 这件事上一次跟进或接手。接手可能排在事项的会话里，按输入里的事项找。 */
export const lastHandled = (app: App, itemId: string, kind: "item-follow" | "item-takeover", lanes: string[]) =>
  one<Handled>(app.db, `select id, created_at from runs where lane in (${lanes.map(() => "?").join(",")}) and kind = ? and json_extract(input,'$.itemId') = ?
    order by created_at desc, id desc limit 1`, ...lanes, kind, itemId);

/** 要攒到什么时候；不用等为 null。 */
export function heldUntil(app: App, item: Item, last: Handled | undefined, at: Date) {
  const until = last ? Date.parse(last.created_at) + app.config.flows.follow.gapMinutes * 60_000 : 0;
  return until > at.getTime() && !nearDeadline(app, item.id, at) ? new Date(until) : null;
}

/** 写给人看的一行：上次什么时候处理的，这次攒到什么时候。 */
export function heldWords(app: App, last: Handled, until: Date) {
  const clock = (t: string | Date) => localStamp(t, app.config.timezone).slice(11);
  return `${clock(last.created_at)} 刚处理过，新的变化攒到 ${clock(until)} 一起看`;
}

/** 引用的聊天行里有他自己说的话，或者有人点了他的名。 */
export function aimedAt(app: App, userId: string, refs: (string | LineRef)[]) {
  const theirs = writtenBy(app, userId), ids = openIdsOf(app, userId);
  const named = [`(${theirs.sql})`, ...ids.map(() => "m.mentions like ?")].join(" or ");
  const args = [...theirs.args, ...ids.map((id) => `%"${id}"%`)];
  return refs.some((r) => {
    const ref = typeof r === "string" ? parseLineRef(r) : r;
    return !!ref && !!one(app.db, `select 1 from lark_message_lines l join lark_messages m on m.message_id = l.message_id where l.source_id = ? and l.line between ? and ? and (${named})
      union all select 1 from lark_messages m where m.source_id = ? and m.line between ? and ? and (${named}) limit 1`, ref.sourceId, ref.from, ref.to, ...args, ref.sourceId, ref.from, ref.to, ...args);
  });
}

/** 任务里的一段：上次处理到现在，这件事和下面的事项还变了什么，上次那轮自己记的不算。 */
export function sinceLast(app: App, item: Item, last: { id?: string; created_at: string }, spaces: string[]) {
  const { changes } = workChanges(app, { userId: item.userId, spaces, since: last.created_at, until: now(), limit: 200, newest: true, kinds: changeKinds.work, alone: true,
    items: [item.id, ...descendantIds(app, item.id, spaces, item.userId)] });
  return `## 上次处理以后这件事的变化（${localStamp(last.created_at, app.config.timezone)} 起，宿主已经查全，早的在前；没列的就是没变，不用再逐个查）\n${changeLines(app, changes.filter((c) => !c.runId || c.runId !== last.id), 20)}`;
}
