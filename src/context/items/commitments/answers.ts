import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { seqMap } from "../../../core/seq.ts";
import { activeUser, findUser } from "../../../core/users.ts";
import { HttpError, json, sha256, truncate } from "../../../core/util.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { closedClassOf } from "../../../kernel/modules/context-classes.ts";
import { readObjects } from "../../../kernel/modules/context-reads.ts";
import { requireItem, itemAccess } from "../access.ts";
import { isClosed, type Item } from "../store.ts";

export type Answer = {
  change: string; member: string; name: string; text: string; saidAt: string; receivedAt: string; revision: string;
};
type Row = {
  id: string; at: string; detail: string; source_key: string; user_id: string;
  answered_at: string; answered_by: string; answer: string; context: string;
};
type Context = { handler?: string; progressItem?: string; together?: boolean; replyAt?: string; replyId?: string };
const gone = () => new HttpError(409, "原答复或事项已变化，请重读进展后再核对承诺");

export async function ownItem(app: App, itemId: string, user: string) {
  const item = await requireItem(app, itemId, user, "write");
  if (!contextActive("items") || closedClassOf("items", item) || item.userId !== user || isClosed(item.status) ||
      item.status === "candidate") throw gone();
  return item;
}

/** The member and time come from the answer, never from a model's interpretation of the words. */
async function answered(app: App, item: Item, row: Row): Promise<Answer | null> {
  const c = json<Context>(row.context, {});
  if (c.handler !== "member-progress" || c.progressItem !== item.id || c.together || row.user_id !== row.answered_by ||
      !row.answer || row.detail !== truncate(row.answer.trim(), 4000)) return null;
  const user = await findUser(app, row.user_id);
  if (!activeUser(user) || user.kind !== "person" || user.role === "observer") return null;
  if (!await itemAccess(app, user.id, item, "read")) {
    const { changeFilter, viewerOf } = await import("../members/member-work.ts");
    if (!await changeFilter(app, await viewerOf(app, user.id))(item.id)) return null;
  }
  const saidAt = c.replyAt || row.answered_at;
  if (!Number.isFinite(Date.parse(saidAt))) return null;
  return { change: row.id, member: user.id, name: user.name, saidAt: new Date(saidAt).toISOString(), receivedAt: row.at, text: row.detail,
    revision: sha256(JSON.stringify([item.id, item.spaceId, item.userId, row.id, row.source_key, user.id,
      c.replyId, saidAt, row.answered_at, row.answer])) };
}

function answerRows(app: App, item: Item, only = "", member = "", offset = 0) {
  return all<Row>(app.db, `select c.id,c.at,c.detail,c.source_key,a.user_id,a.answered_at,a.answered_by,a.answer,a.context
    from item_changes c join asks a on a.id=substr(c.source_key,5)
    where c.item_id=? and c.source_key like 'ask:%' and c.origin='member' and c.type='info' and c.noise=0
      and c.status in ('noted','merged') and a.status='answered' and a.choice is null and a.answered_at is not null
      and (?='' or c.id=?) and (?='' or a.user_id=?) order by c.at desc,c.id desc limit 12 offset ?`, item.id, only, only, member, member, offset);
}

export async function progressAnswers(app: App, item: Item, only?: string) {
  if (!contextActive("items") || closedClassOf("items", item)) return [];
  return (await seqMap(await answerRows(app, item, only), row => answered(app, item, row))).filter((a): a is Answer => !!a);
}

/** A member’s newer reply can arrive before the earlier promise is confirmed. Never use the display limit as negative evidence. */
export async function laterReply(app: App, item: Item, after: { member: string; saidAt: string }) {
  for (let offset = 0; ; offset += 12) {
    const rows = await answerRows(app, item, "", after.member, offset);
    for (const row of rows) {
      const a = await answered(app, item, row);
      if (a && a.saidAt > after.saidAt) return true;
    }
    if (rows.length < 12) return false;
  }
}

export async function basis(app: App, item: Item, change: string) {
  const [answer] = await progressAnswers(app, item, change);
  if (!answer) throw gone();
  return answer;
}

export async function stageOf(app: App, item: Item, member: string, key: string) {
  const [flow] = await readObjects({ app, readers: [item.userId], spaces: [item.spaceId], via: { consumer: "items.commitments" } },
    [{ kind: "flows", where: { ref: "item:" + item.id }, key, fields: ["assignee", "state", "stage", "round"] }]);
  const values = flow.records[0]?.values ?? [];
  const state = values.find(v => v.field === "state" && v.key === key);
  const assignment = values.find(v => v.field === "assignee" && v.key === key && v.value === member);
  if (!assignment || !state || !["doing", "blocked", "gated"].includes(String(state.value))) return null;
  return { key, evidence: assignment.evidence, name: String(values.find(v => v.field === "stage")?.value ?? key) };
}

/** Changing a deadline or closing and reopening a task invalidates its former review schedule. */
export async function itemRevision(app: App, item: Item) {
  const row = await one<{ due_revision: string | null }>(app.db, "select due_revision from items where id=?", item.id);
  return sha256(JSON.stringify([item.userId, item.spaceId, item.dueAt, row?.due_revision]));
}
