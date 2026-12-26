import type { App } from "../../../../core/app.ts";
import { all, run, withinTx, dbAfter } from "../../../../core/db.ts";
import { HttpError, json, newId, now, stableJson } from "../../../../core/util.ts";
import { extensions } from "../../../../kernel/modules/extension-points.ts";
import { currentBot } from "../bot-context.ts";
import { getInteraction, recordInteraction, sendLark, updateLarkCard, type Content, type Delivery, type Interaction, type Target } from "../messages/lark-send.ts";

export type DraftPayload = {
  target: Target; content: Content; delivery?: Delivery; situationChat?: string; revision?: string; reviewerId?: string;
};
type Draft = Pick<Interaction, "conversationId" | "runId" | "bot" | "allowed"> & { payload: DraftPayload };

function keyOf(d: Draft) {
  const { situationChat, target, delivery } = d.payload;
  if (!situationChat || !d.conversationId || !target || d.allowed.length !== 1) return null;
  return stableJson([d.conversationId, d.bot, d.allowed[0], situationChat, target.bot || d.bot, target.replyTo || null,
    !!target.inThread, delivery?.onlyTo?.map(p => p.id).sort() ?? []]);
}

// Keep the latest unhandled draft per target, including cards from before revisions existed.
// Only touch local interactions. No network requests at startup, including for old cards.
export async function expireDuplicateDrafts(app: App, conversation?: string) {
  return withinTx(app.db, async () => {
    const latest = new Map<string, string>();
    const route = extensions("situationReply")[0];
    const rows = await all<{ id: string; runId: string | null; conversation: string; bot: string | null; allowed: string; payload: string }>(app.db,
      `select id,run_id runId,conversation_id conversation,bot,allowed,payload from card_interactions
       where status='open' and purpose in ('draft','mention-reply','watch-draft','meeting-answer') and purpose='draft'
         and conversation_id is not null and (?='' or conversation_id=?)
       order by created_at desc,id desc`, conversation ?? "", conversation ?? "");
    for (const r of rows) {
      const payload = json(r.payload, {} as DraftPayload);
      const key = keyOf({ conversationId: r.conversation, bot: r.bot ?? "main", runId: null, allowed: json(r.allowed, []), payload });
      if (!key) continue;
      if (route && payload.situationChat && payload.target.replyTo && await route.obsolete(app, r.conversation, payload.situationChat, payload.target.replyTo, r.runId)) {
        await expire(app, r.id);
        continue;
      }
      if (!latest.has(key)) latest.set(key, r.id);
      else await expire(app, r.id);
    }
    return latest;
  });
}
async function expire(app: App, id: string) {
  return (await run(app.db, "update card_interactions set status='expired',handled_at=?,handled_by='superseded' where id=? and status='open'", now(), id)).changes;
}

// A click and a replacement in the same round must see each other's final state, even
// while waiting for Lark. Unrelated conversations and non-situation drafts don't wait.
const queues = new WeakMap<App, Map<string, Promise<unknown>>>();
export function inDraftOrder<T>(app: App, conversation: string, work: () => Promise<T>) {
  let queue = queues.get(app);
  if (!queue) queues.set(app, queue = new Map());
  const op = (queue.get(conversation) ?? Promise.resolve()).then(() => dbAfter(() => work()), () => dbAfter(() => work()));
  queue.set(conversation, op);
  const done = () => { if (queue.get(conversation) === op) queue.delete(conversation); };
  void op.then(done, done);
  return op;
}

export function openSituationDraft(app: App, input: {
  conversationId: string; runId: string | null; to: string; payload: DraftPayload;
  card: (revision?: string) => Record<string, unknown> | Promise<Record<string, unknown>>;
}) {
  const { conversationId, runId, to, card } = input;
  // The approver's open_id belongs to the main app. The destination bot is independent.
  const d: Draft = { conversationId, runId, allowed: [to], bot: "main", payload: {
    ...input.payload, target: { ...input.payload.target, bot: input.payload.target.bot || currentBot() },
  } };
  return inDraftOrder(app, conversationId, async () => {
    const previous = (await expireDuplicateDrafts(app, conversationId)).get(keyOf(d)!);
    const old = previous ? await getInteraction(app, previous) : null;
    if (old && old.status === "open") {
      const p = old.payload as DraftPayload;
      if (old.messageId && p.reviewerId === d.payload.reviewerId &&
          stableJson([p.content, p.delivery ?? {}]) === stableJson([d.payload.content, d.payload.delivery ?? {}])) return "same";
      // Once a replacement is requested a stale preview must never authorize a send, even
      // if PATCH fails, the worker stops, or a delayed click carries the old button value.
      if (!await expire(app, old.id)) throw new HttpError(409, "草稿已被处理，请核对后再发");
      if (old.messageId) {
        const revision = newId("rev");
        const updated = await updateLarkCard(old.messageId, await card(revision), old.bot).then(() => true, () => false);
        if (updated) {
          const result = await run(app.db, `update card_interactions set run_id=?,payload=?,created_at=?,status='open',handled_at=null,handled_by=null
            where id=? and status='expired' and handled_by='superseded'`, runId, JSON.stringify({ ...d.payload, revision }), now(), old.id);
          if (!result.changes) throw new HttpError(409, "草稿已经失效");
          return "updated";
        }
      }
    }
    const sent = await sendLark({ userId: to, bot: d.bot }, { card: await card() });
    await recordInteraction(app, { ...d, messageId: sent.messageId, chatId: null, purpose: "draft" });
    return old ? "replaced" : "created";
  });
}

// Use the version the person actually saw. The initially posted card (and old clients'
// legacy cards) uses plain send/drop. In-place changes always require a revision.
export async function takeDraft(app: App, inter: Interaction, action: unknown, operator: string) {
  if (inter.bot !== currentBot() || typeof action !== "string") return null;
  if (inter.payload.situationChat && inter.conversationId) await expireDuplicateDrafts(app, inter.conversationId);
  const fresh = await getInteraction(app, inter.id);
  if (!fresh || fresh.status !== "open" || fresh.messageId !== inter.messageId) return null;
  const rev = fresh.payload.revision ? `:${fresh.payload.revision}` : "";
  const choice = action === `send${rev}` ? "send" : action === `drop${rev}` ? "drop" : null;
  if (!choice || (inter.payload.revision ?? "") !== (fresh.payload.revision ?? "")) return null;
  return (await run(app.db, "update card_interactions set status='done',handled_at=?,handled_by=? where id=? and status='open'",
    now(), operator, inter.id)).changes ? choice : null;
}
