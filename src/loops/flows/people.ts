import { seqFlatMap, seqMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { activeUser, findUser, listUsers, nameForOthers, OWNER, type User } from "../../core/users.ts";
import { HttpError, webLink } from "../../core/util.ts";
import { itemAccess } from "../../context/items/access.ts";
import { getItem, type Item } from "../../context/items/store.ts";
import { roleHolder } from "../../context/items/tracking/roles.ts";

/**
 * Stages a named person does or lets start (docs/v2/loops/flows.md “谁来承担”, docs/v2/context/team-work.md 5.2):
 * `by: { person: <人> }` and `gate: { person: <人> }`. The person is an omem user id, `owner`, a name
 * only one person has, or `item-owner` (whoever the item belongs to, so one template fits every item).
 * Saving a definition checks the named ones are people who can use omem; starting it on an item checks
 * each can read that item. The stage row keeps who holds it now (`item_stages.assignee`), which is
 * what their “等我的”, their cards and the daily card read.
 */
export const ITEM_OWNER = "item-owner";

type StageLike = { id?: string; name?: string; by?: unknown; gate?: unknown };
const ROLE = "role:";
/** A stage may name a role of the team instead (`{ role: qa }`): the same ref, prefixed; who that is now is read when the stage gets there. */
export const roleRefOf = (ref: string) => ref.startsWith(ROLE) ? ref.slice(ROLE.length) : null;
const personIn = (v: unknown) => typeof v !== "object" || v === null ? null
  : "person" in v && typeof v.person === "string" ? v.person : "role" in v && typeof v.role === "string" ? ROLE + v.role : null;
/** Who does this stage, when it names a person. */
export const byPerson = (s: StageLike) => personIn(s.by);
/** Who lets this stage start, when its gate names a person. */
export const gatePerson = (s: StageLike) => personIn(s.gate);
/** The stage asks someone before it starts: `gate: confirm` (the item's owner) or a named person. */
export const asksBeforeStart = (s: StageLike) => s.gate === "confirm" || !!gatePerson(s);
/** A person does it: the item's owner (`by: owner`) or a named one. */
export const humanStage = (s: StageLike) => s.by === "owner" || !!byPerson(s);

/** The omem user a ref names: an id, `owner`, or a name only one person has. */
export async function personOf(app: App, ref: string): Promise<User> {
  const who = ref.trim();
  const byId = await findUser(app, who);
  if (byId) return byId;
  const named = (await listUsers(app)).filter((u) => u.kind === "person" && u.name.trim() === who);
  if (named.length > 1) throw new HttpError(400, `有 ${named.length} 个人都叫「${who}」：改写 omem 用户 id`);
  if (!named.length) throw new HttpError(400, `没有这个人：${who}（写 omem 用户的 id、名字、owner 或 item-owner）`);
  return named[0];
}

/** Someone who can do or confirm a stage now: an active person, not a read-only observer. */
export async function usablePerson(app: App, ref: string): Promise<User> {
  const u = await personOf(app, ref);
  if (!activeUser(u) || u.kind !== "person") throw new HttpError(400, `${u.name} 现在不能用 omem（已停用或还没批准）`);
  if (u.role === "observer") throw new HttpError(400, `${u.name} 是只读的观察者，不能承担或确认流程阶段`);
  return u;
}

const refsOf = (s: StageLike) => [byPerson(s), gatePerson(s)].filter((r): r is string => !!r);

/** At save: every named person (not `item-owner`, which depends on the item) is someone who can use omem now. */
export async function checkFlowPeople(app: App, stages: readonly StageLike[]) {
  for (const s of stages) for (const ref of refsOf(s)) {
    if (ref === ITEM_OWNER || roleRefOf(ref)) continue;
    try { await usablePerson(app, ref); } catch (e) { throw new HttpError(400, `阶段 ${s.id ?? ""}：${(e as Error).message}`); }
  }
}

export type Assignee = { id: string; name: string; waitingOn: string };
/**
 * Who a ref is on this item, if they can take it: an active person who can read the item. `waitingOn`
 * is what the stage row says it waits on: `owner` when that is the item's own owner (their own turn,
 * as `by: owner` reads), else their name. A role nobody holds in the team's settings is the item's owner.
 */
export async function assigneeFor(app: App, ref: string, item: Pick<Item, "id" | "userId" | "spaceId" | "status" | "title">): Promise<Assignee> {
  const role = roleRefOf(ref);
  const u = await usablePerson(app, role ? (await roleHolder(app, item.spaceId, role)).userId ?? item.userId : ref === ITEM_OWNER ? item.userId : ref);
  const name = await displayName(app, u.id);
  if (!await itemAccess(app, u.id, item, "read")) throw new HttpError(400, `${name} 读不到「${item.title}」所在的空间，不能承担或确认它的阶段`);
  return { id: u.id, name, waitingOn: u.id === item.userId ? "owner" : name };
}

/** At start: every person the flow names can take this item's stages. */
export async function checkPeopleForItem(app: App, stages: readonly StageLike[], item: Item) {
  for (const s of stages) for (const ref of refsOf(s)) {
    try { await assigneeFor(app, ref, item); } catch (e) { throw new HttpError(400, `阶段「${s.name ?? s.id ?? ""}」：${(e as Error).message}`); }
  }
}

/** A person as others read the name; the owner by their own name (“本人” would read as the reader). */
export const displayName = (app: App, id: string) => nameForOthers(app, id);

/**
 * A ref as it reads in a stage's description. `you`: the reader is the owner, who reads their own
 * ref as “你” (the definitions page and its confirm card); elsewhere the owner goes by name.
 * `spaceId`: whose team a role is looked up in (the item's space, or the one the flow belongs to).
 */
export function personLabel(app: App, you = false, spaceId?: string) {
  return async (ref: string) => {
    const role = roleRefOf(ref);
    if (role) {
      if (!spaceId) return `角色「${role}」`;
      const { label, userId } = await roleHolder(app, spaceId, role);
      return `${label}（${userId ? await displayName(app, userId) : "还没设人，算事项主人"}）`;
    }
    if (ref === ITEM_OWNER) return "事项主人";
    if (ref === OWNER) return you ? "你" : await displayName(app, OWNER);
    try { return (await personOf(app, ref)).name; } catch { return ref; }
  };
}

/**
 * The role this stage was handed out by has someone else in the settings now: who. The stage stays with
 * whoever has it; a weekly table is read as it was that day, so tomorrow's turn is not a change.
 */
export async function roleMoved(app: App, d: StageLike, s: { assignee: string | null; state: string; since: string }, item: Pick<Item, "userId" | "spaceId">) {
  const role = roleRefOf((s.state === "gated" ? gatePerson(d) : byPerson(d)) ?? "");
  if (!role || !s.assignee) return null;
  const now = (await roleHolder(app, item.spaceId, role, new Date(s.since))).userId ?? item.userId;
  return now === s.assignee ? null : await displayName(app, now);
}

/** Who holds this stage of this item now (the person it waits on), if anyone. */
export async function stageAssignee(app: App, itemId: string, stageId: string) {
  return (await one<{ assignee: string | null }>(app.db, "select assignee from item_stages where item_id=? and stage_id=?", itemId, stageId))?.assignee ?? null;
}

export type PersonStage = {
  itemId: string; itemTitle: string; spaceId: string; itemOwner: string; dueAt: string | null;
  flowName: string; stageId: string; stageName: string;
  /** do: theirs to do; start: theirs to let start; check: theirs to say whether what was reported is done. */
  kind: "do" | "start" | "check";
  state: string; since: string; askId: string | null; link: string;
};

/**
 * The stages that wait on this person now, oldest first: theirs to do, to let start or to check, on any
 * item they may still read (their own or someone else's). For the daily card and their 等我的; one indexed
 * query (`person_stages`), at most `limit` rows.
 */
export async function personStagesFor(app: App, userId: string, limit = 50): Promise<PersonStage[]> {
  const rows = await all<{ itemId: string; title: string; spaceId: string; owner: string | null; dueAt: string | null; status: string; definition: string; stageId: string; state: string; since: string; askId: string | null; control: string }>(app.db,
    `select s.item_id itemId, i.title, i.space_id spaceId, i.user_id owner, i.due_at dueAt, i.status, f.definition,
       s.stage_id stageId, s.state, s.since, s.ask_id askId, s.control
     from item_stages s join item_flows f on f.item_id=s.item_id join items i on i.id=s.item_id
     where s.assignee=? and f.ended_at is null and s.state in ('doing','gated','blocked')
     order by s.since limit ?`, userId, limit);
  return seqFlatMap(rows, async (r) => {
    const target = { userId: r.owner ?? OWNER, spaceId: r.spaceId, status: r.status };
    if (!await itemAccess(app, userId, target, "read")) return [];
    const flow = JSON.parse(r.definition) as { name?: string; stages?: { id: string; name: string }[] };
    const question = (JSON.parse(r.control || "{}") as { question?: string }).question;
    return [{
      itemId: r.itemId, itemTitle: r.title, spaceId: r.spaceId, itemOwner: target.userId, dueAt: r.dueAt,
      flowName: flow.name ?? "", stageId: r.stageId, stageName: flow.stages?.find((s) => s.id === r.stageId)?.name ?? r.stageId,
      kind: r.state === "gated" ? "start" as const : question === "done" ? "check" as const : "do" as const,
      state: r.state, since: r.since, askId: r.askId,
      link: webLink(app, `#/items/${encodeURIComponent(r.itemId)}/flow?stage=${encodeURIComponent(r.stageId)}`),
    }];
  });
}

/**
 * Whether this person holds this stage of a running flow and can still read its item: the stage waits on
 * them now, or (`record`) it is theirs by its definition and not reached yet. What lets them answer the
 * stage's own routes without the right to operate the item's flow; the engine decides what they may do.
 */
export async function holdsStage(app: App, itemId: string, stageId: string, userId: string, record = false) {
  const row = await one<{ assignee: string | null; owner: string | null; spaceId: string; status: string; definition: string }>(app.db,
    `select s.assignee, i.user_id owner, i.space_id spaceId, i.status, f.definition from item_stages s
     join item_flows f on f.item_id=s.item_id join items i on i.id=s.item_id
     where s.item_id=? and s.stage_id=? and f.ended_at is null`, itemId, stageId);
  const target = { userId: row?.owner ?? OWNER, spaceId: row?.spaceId ?? "", status: row?.status ?? "" };
  if (!row || !await itemAccess(app, userId, target, "read")) return false;
  if (row.assignee === userId) return true;
  if (!record) return false;
  const stage = (JSON.parse(row.definition) as { stages?: StageLike[] }).stages?.find((s) => s.id === stageId);
  return !!stage && (await definedPerson(app, itemId, stage))?.id === userId;
}

/** Who the item's running flow waits on now, other than its owner: one row per person, with the stages they hold. */
export async function stageHolders(app: App, itemId: string) {
  const rows = await all<{ assignee: string; stageId: string }>(app.db,
    `select s.assignee, s.stage_id stageId from item_stages s join item_flows f on f.item_id=s.item_id join items i on i.id=s.item_id
     where s.item_id=? and f.ended_at is null and s.assignee is not null and s.assignee<>coalesce(i.user_id,'owner')
       and s.state in ('doing','gated','blocked') order by s.since limit 20`, itemId);
  const by = new Map<string, string[]>();
  for (const r of rows) by.set(r.assignee, [...by.get(r.assignee) ?? [], r.stageId]);
  return seqMap([...by], async ([id, stages]) => ({ id, name: await displayName(app, id), stages }));
}

/** The person this stage was given to, read from its definition: for the stages not reached yet (补录). */
export async function definedPerson(app: App, itemId: string, stage: StageLike) {
  const ref = byPerson(stage);
  if (!ref) return null;
  try { return await assigneeFor(app, ref, await getItem(app, itemId)); } catch { return null; }
}
