import { seqFilter, seqFlatMap } from "../../core/seq.ts";
import type { App } from "../../core/app.ts";
import { all, one, run } from "../../core/db.ts";
import { isAwaited, lapseAsk } from "./asks.ts";
import { disabledAskModule } from "./handlers.ts";

/**
 * Open asks (agents/asks.ts) that nobody is going to answer any more lapse, so “等你回答” lists only
 * what still waits and the Feishu card stops taking clicks (it turns into a lapsed record):
 *
 * - the owner went on in the same conversation: questions asked there earlier whose asking run has
 *   ended and that no `wait_answer` holds (lapseAfterMessage; a run still waiting decides itself and
 *   can take its question back with `withdraw_ask`);
 * - what it was asked for ended: the delegation it came from was confirmed, discarded or superseded,
 *   or every item it was done for is closed (lapseWorkAsks, lapseItemAsks);
 * - nobody answered for `asks.staleDays` days (0 keeps them).
 *
 * The host's own decision cards (a `handler`: review plans, a delegation's tasks…) are kept open while
 * their work goes on — it would ask again — and only lapse with their work; command approvals and a
 * delegation's task cards settle themselves (OWN_EXPIRY). The host's proposals that nothing waits on
 * (PROPOSAL_ASKS: a 持续跟进 learned from one item, the day's next steps, a card of proposed lines) age out
 * like anybody's question: unanswered means not now, and what they offered stays where it was (the step on
 * its line, the proposal free to be made again). A card with a last moment of its own (`context.expiresAt`)
 * lapses then. The assistant's offers on an item (OFFER_ASKS: a next step, a meeting's outcomes, a deadline
 * coming up) go sooner, after `asks.offerDays` days: by then the matter has moved on, and the next one like it
 * is judged with this one counted as passed over (loops/flows/follow/plans.ts). sweepStaleAsks applies all of it to what is already in the
 * database: at start (the first start after an upgrade clears what piled up) and with each heartbeat.
 */
export const LAPSE_REASON = {
  message: "本人在对话里接着说了别的，没有再等这个回答",
  work: "发起它的交办已经结束",
  item: "它所属的事项已经关闭",
  stale: (days: number) => `${days} 天没有人回答`,
  expired: "到期没有人回答",
};

type Open = { id: string; run_id: string | null; conversation_id: string | null; user_id: string; kind: string; handler: string | null; created_at: string; shown_at: string | null; expires_at: string | null };
const OPEN_COLUMNS = "id, run_id, conversation_id, user_id, kind, json_extract(context, '$.handler') handler, created_at, shown_at, json_extract(context, '$.expiresAt') expires_at";

async function runActive(app: App, runId: string | null) {
  if (!runId) return false;
  const s = (await one<{ status: string }>(app.db, "select status from runs where id = ?", runId))?.status;
  return s === "running" || s === "queued";
}

/** Still waited for right now: an agent inside `wait_answer`, or its run still working. */
const held = async (app: App, a: Open) => isAwaited(a.id) || await runActive(app, a.run_id);

/**
 * The owner wrote in a conversation (after asks.ts took what answers it): the questions asked there
 * earlier that nobody waits for any more lapse. Only the owner's own questions of agents (not the
 * host's decision cards, not approvals, whose cards are in the private chat) and only those shown.
 */
export async function lapseAfterMessage(app: App, conversationId: string, userId: string) {
  let n = 0;
  for (const a of await all<Open>(app.db, `select ${OPEN_COLUMNS} from asks where conversation_id = ? and user_id = ? and status = 'pending' and kind = 'question' and shown_at is not null and json_extract(context, '$.handler') is null`, conversationId, userId)) {
    if (await held(app, a)) continue;
    if (await lapseAsk(app, a.id, LAPSE_REASON.message)) n++;
  }
  return n;
}

/** The first run of the delegation (or branch review) a run belongs to, when it is one. */
async function workRoot(app: App, runId: string): Promise<string | null> {
  const r = await one<{ id: string; kind: string; parent_id: string | null; root: string | null }>(app.db, "select id, kind, parent_id, json_extract(input, '$.continueFrom') root from runs where id = ?", runId);
  if (!r) return null;
  if (r.kind === "code") return r.root ?? r.id;
  // A review of one of its rounds belongs to it too.
  if (r.parent_id) {
    const p = await one<{ id: string; kind: string; root: string | null }>(app.db, "select id, kind, json_extract(input, '$.continueFrom') root from runs where id = ?", r.parent_id);
    if (p?.kind === "code") return p.root ?? p.id;
  }
  return null;
}

/** A delegation that no longer waits on anyone: confirmed (not just partly), discarded, or taken over by a later one. */
async function workEnded(app: App, rootId: string) {
  return (await all<{ o: string | null }>(app.db, "select output o from runs where kind = 'code' and (id = ? or json_extract(input, '$.continueFrom') = ?)", rootId, rootId)).some((r) => {
    const o = JSON.parse(r.o ?? "{}") as { appliedAt?: unknown; discardedAt?: unknown; supersededBy?: unknown };
    return !!(o.appliedAt || o.discardedAt || o.supersededBy);
  });
}

async function roundIds(app: App, rootId: string) {
  return (await all<{ id: string }>(app.db, "select id from runs where id = ? or (kind = 'code' and json_extract(input, '$.continueFrom') = ?)", rootId, rootId)).map((r) => r.id);
}

/** Every run of a delegation and the reviews of its rounds. */
async function workRunIds(app: App, rootId: string) {
  const rounds = await roundIds(app, rootId);
  const reviews = rounds.length ? (await all<{ id: string }>(app.db, `select id from runs where parent_id in (${rounds.map(() => "?").join(",")})`, ...rounds)).map((r) => r.id) : [];
  return [...new Set([...rounds, ...reviews])];
}

/** The work a host card names in its context (rootId / workId / codeRunId), when it names one. */
async function contextRoot(app: App, askId: string): Promise<string | null> {
  const c = await one<{ w: string | null; r: string | null; c: string | null }>(app.db, "select json_extract(context, '$.workId') w, json_extract(context, '$.rootId') r, json_extract(context, '$.codeRunId') c from asks where id = ?", askId);
  const id = c?.w ?? c?.r ?? c?.c ?? null;
  return id ? await workRoot(app, id) : null;
}

/** Items a run was done for: a material of theirs (the delegation's first run) or named in its input. */
async function itemsOfRun(app: App, runId: string): Promise<{ id: string; status: string }[]> {
  const root = await workRoot(app, runId);
  const runs = [...new Set([runId, ...(root ? [root] : [])])];
  const marks = runs.map(() => "?").join(",");
  return all<{ id: string; status: string }>(app.db, `select distinct i.id, i.status from items i where i.id in (
      select item_id from item_materials where kind = 'run' and ref in (${marks})
      union select json_extract(input, '$.itemId') from runs where id in (${marks}) and json_extract(input, '$.itemId') is not null)`, ...runs, ...runs);
}

const CLOSED = new Set(["done", "cancelled", "expired"]);
/**
 * Host cards that settle themselves: command approvals expire on their own (command-gate.ts), and a
 * delegation's task cards are set aside for the next delegation when it ends (code-loop.ts reconcileWaiting).
 */
const OWN_EXPIRY = ["command-gate", "code-task"];
/** Host cards that only propose: no work waits on them, so they lapse with age like a question nobody answered. */
const PROPOSAL_ASKS = ["situation-teach", "situation-teach-edit", "line-next", "line-propose"];
const OFFER_ASKS = ["item-step", "meeting-outcomes", "item-deadline-check"];
const ownExpiry = (handler: string | null) => !!handler && OWN_EXPIRY.includes(handler);

/** Lapse the open asks of these runs (but not those that settle themselves, OWN_EXPIRY). */
async function lapseRuns(app: App, runIds: string[], reason: string) {
  if (!runIds.length) return 0;
  let n = 0;
  for (const a of await all<Open>(app.db, `select ${OPEN_COLUMNS} from asks where status = 'pending' and run_id in (${runIds.map(() => "?").join(",")})`, ...runIds)) {
    if (ownExpiry(a.handler) || isAwaited(a.id)) continue;
    if (await lapseAsk(app, a.id, reason)) n++;
  }
  return n;
}

/** A delegation ended (confirmed, discarded): whatever its runs still ask lapses. */
export async function lapseWorkAsks(app: App, runId: string) {
  const root = await workRoot(app, runId) ?? runId;
  return lapseRuns(app, await workRunIds(app, root), LAPSE_REASON.work);
}

/**
 * An item closed: what its runs still ask lapses (when no other open item needs them), and its
 * notifications count as read — the owner dealt with it.
 */
export async function lapseItemAsks(app: App, itemId: string) {
  const roots = (await all<{ ref: string }>(app.db, "select ref from item_materials where item_id = ? and kind = 'run'", itemId)).map((r) => r.ref);
  const named = (await all<{ id: string }>(app.db, "select id from runs where json_extract(input, '$.itemId') = ?", itemId)).map((r) => r.id);
  const runs = [...new Set(await seqFlatMap([...roots, ...named], async (id) => (await workRoot(app, id) ? await workRunIds(app, (await workRoot(app, id))!) : [id])))];
  const free = await seqFilter(runs, async (id) => (await itemsOfRun(app, id)).every((i) => i.id === itemId || CLOSED.has(i.status)));
  const n = await lapseRuns(app, free, LAPSE_REASON.item);
  await run(app.db, "update notifications set read_at = ? where read_at is null and json_extract(context, '$.entityId') = ?", new Date().toISOString(), itemId);
  return n;
}

/** How many days an unanswered ask stays open (asks.staleDays; 0: no limit). */
export function staleDays(app: App) {
  return app.config.asks?.staleDays ?? DEFAULT_STALE_DAYS;
}
/** A week: past it, a question has been passed over, and whatever needs it asks again. */
export const DEFAULT_STALE_DAYS = 7;
export const DEFAULT_OFFER_DAYS = 3;

/**
 * Everything open that should have lapsed by the rules above, from what is in the database (the owner's
 * later words in the conversation, ended delegations, closed items, age). Returns how many by reason.
 */
export async function sweepStaleAsks(app: App, at = Date.now()) {
  const out = { message: 0, work: 0, item: 0, stale: 0, module: 0 };
  const days = staleDays(app);
  const offerDays = days > 0 ? Math.min(days, app.config.asks?.offerDays ?? DEFAULT_OFFER_DAYS) : 0;
  for (const a of await all<Open>(app.db, `select ${OPEN_COLUMNS} from asks where status = 'pending' order by created_at`)) {
    const off = disabledAskModule(a.handler);
    if (off) {
      if (await lapseAsk(app, a.id, `模块 ${off} 已关闭`, "模块已关闭")) out.module++;
      continue;
    }
    if (a.expires_at && Date.parse(a.expires_at) <= at) {
      if (await lapseAsk(app, a.id, LAPSE_REASON.expired)) out.stale++;
      continue;
    }
    if (ownExpiry(a.handler) || await held(app, a)) continue;
    // 1. The delegation it came from (its run's, or the one its card names) has ended.
    const root = (a.run_id ? await workRoot(app, a.run_id) : null) ?? (a.handler ? await contextRoot(app, a.id) : null);
    if (root && await workEnded(app, root)) {
      if (await lapseAsk(app, a.id, LAPSE_REASON.work)) out.work++;
      continue;
    }
    // 2. Every item it was asked for is closed.
    const items = a.run_id ? await itemsOfRun(app, a.run_id) : [];
    if (items.length && items.every((i) => CLOSED.has(i.status))) {
      if (await lapseAsk(app, a.id, LAPSE_REASON.item)) out.item++;
      continue;
    }
    // The host's cards for work still going on stay: cancelled, they would only be asked again.
    const offer = !!a.handler && OFFER_ASKS.includes(a.handler);
    if (a.handler && !offer && !PROPOSAL_ASKS.includes(a.handler)) continue;
    // 3. The owner said something else in its conversation after it was shown.
    if (!offer && a.conversation_id && a.shown_at && (a.kind === "question" || a.kind === "suggestion") && await ownerSpokeAfter(app, a.conversation_id, a.user_id, a.shown_at)) {
      if (await lapseAsk(app, a.id, LAPSE_REASON.message)) out.message++;
      continue;
    }
    // 4. Left unanswered too long.
    const limit = offer ? offerDays : days;
    if (limit > 0 && a.created_at < new Date(at - limit * 86400_000).toISOString()) {
      if (await lapseAsk(app, a.id, LAPSE_REASON.stale(limit))) out.stale++;
    }
  }
  return out;
}

/** The person wrote in the conversation after `since` themselves (not an answer relayed as a message, not someone else in the group). */
async function ownerSpokeAfter(app: App, conversationId: string, userId: string, since: string) {
  return !!await one(app.db, `select 1 from messages where conversation_id = ? and role = 'user' and created_at > ?
      and json_extract(meta, '$.fromAsk') is null and json_extract(meta, '$.speaker') is null and json_extract(meta, '$.asker') is null
      and coalesce(json_extract(meta, '$.userId'), 'owner') = ? limit 1`, conversationId, since, userId);
}
