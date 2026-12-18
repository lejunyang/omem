import type { App } from "../../../../core/app.ts";
import { all, one } from "../../../../core/db.ts";
import { activeUser, findUser } from "../../../../core/users.ts";
import { json } from "../../../../core/util.ts";
import { stopRequested } from "../../../../kernel/agent/run/runs.ts";
import { runReadScope, runSubjects } from "../../../../kernel/identity/run-subjects.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { sourceVisible } from "../../../../kernel/identity/visibility.ts";
import { moduleEnabled } from "../../../../kernel/modules/switch.ts";
import { getContext, LISTEN_CHANNEL } from "../../../../loops/intake/listen.ts";
import type { AttentionClaim, AttentionKey } from "../../../../loops/mentions/attention-claim.ts";
import { larkOwnerOpenId, openInteractions } from "./lark-send.ts";

/** Exact proof from the captured event and the host's binding of a watch turn to a received message.
 * The lark row is often only a reservation, or points at joint triage / a different watch. Those
 * are intentionally unknown, as are watch kicks without an individually bound input. */
export function larkWatchAttentionClaim(app: App, key: AttentionKey, nowMs: number): AttentionClaim | undefined {
  if (!moduleEnabled("intake") || key.channel !== "lark" || key.beneficiaryId !== hostAccount(app).userId) return;
  const claim = one<{ rule: string; at: string; run_id: string | null }>(app.db,
    "select rule, at, run_id from handled_messages where channel = 'lark' and message_id = ?", key.eventId);
  if (!claim?.run_id || !claim.rule || claim.rule === "direct" || claim.rule.startsWith("read:")) return;
  const { beneficiaryId, eventId, chatId, topicId, occurredAtMs } = key;
  const watch = getContext(app, claim.rule);
  if (!watch?.conversationId || (watch.kind !== "place" && watch.kind !== "item") || watch.status !== "active" ||
      watch.userId !== beneficiaryId || !watch.chats.includes(chatId) || (watch.knobs.reply !== "draft" && watch.knobs.reply !== "auto") ||
      (watch.expiresAt !== null && !(Date.parse(watch.expiresAt) > nowMs)) || !activeUser(findUser(app, beneficiaryId))) return;
  // Recheck the current exact source rather than falling back to a copy in a different user's space.
  const original = one<{ source_id: string; space_id: string; create_ms: number; thread_id: string | null }>(app.db,
    "select s.id source_id, s.space_id, m.create_ms, m.thread_id from lark_messages m join sources s on s.id = m.source_id where m.message_id = ? and m.chat_id = ? and s.deleted_at is null",
    eventId, chatId);
  if (!original || original.thread_id !== topicId || original.create_ms !== occurredAtMs ||
      sourceVisible(app, beneficiaryId, original.source_id) !== true) return;
  const r = one<{ id: string; input: string; status: string; not_before: string | null }>(app.db,
    `select r.id, r.input, r.status, r.not_before from runs r join conversations c on c.id = r.lane
     where r.id = ? and r.kind = 'ask' and r.user_id = ? and r.status in ('queued', 'running', 'done')
       and c.id = ? and c.channel = ? and c.external_id = ? and c.user_id = ? and c.status = 'active'`,
    claim.run_id, beneficiaryId, watch.conversationId, LISTEN_CHANNEL, watch.id, beneficiaryId);
  if (!r || stopRequested(r.id) || !runReadScope(app, r.id, [original.space_id]).length) return;
  const subject = runSubjects(app, r.id);
  if (subject.beneficiaryId !== beneficiaryId || subject.identityId !== beneficiaryId) return;
  const input = json<{ intakeWatch?: unknown; conversationId?: unknown; messageIds?: unknown } | null>(r.input, null);
  if (input?.intakeWatch !== true || input.conversationId !== watch.conversationId || !Array.isArray(input.messageIds)) return;
  // Use the conversation/time index and a bounded slice of this turn. Unusually large or old batches
  // without a verifiable attached line are unknown. Matching a turn or a conversation alone is not enough.
  const joined = new Set(input.messageIds.slice(-100));
  const lines = all<{ id: string; meta: string }>(app.db,
    "select id, meta from messages where conversation_id = ? and created_at >= ? and run_id = ? and role = 'user' order by created_at desc, id desc limit 100",
    watch.conversationId, claim.at, r.id);
  const bound = lines.some(line => {
    if (!joined.has(line.id)) return false;
    const meta = json<{ externalId?: unknown; chatId?: unknown; toOwner?: unknown; lead?: unknown; sourceSpaces?: unknown } | null>(line.meta, null);
    return meta?.externalId === eventId && meta.chatId === chatId && meta.toOwner === true && meta.lead === undefined &&
      Array.isArray(meta.sourceSpaces) && meta.sourceSpaces.includes(original.space_id);
  });
  if (!bound) return;
  const receipt = ephemeralDraftReceipt(app, key, r.id, watch.id, watch.conversationId);
  return { key, runId: r.id, acceptedAtMs: Date.parse(claim.at), pending: r.status !== "done",
    ...(r.not_before ? { notBeforeMs: Date.parse(r.not_before) } : {}), ...(receipt ? { receipt } : {}) };
}

/** Deliberately only the supported receipt with all three sides: scoped watch request, one intended
 * recipient (an ephemeral card uses allowed as that singleton), and the recorded successful
 * transport send. Web-only/old draft rows, ordinary group replies and DM fallbacks don't prove this. */
function ephemeralDraftReceipt(app: App, key: AttentionKey, runId: string, contextId: string, conversationId: string) {
  const owner = larkOwnerOpenId(app, "main");
  if (!owner) return;
  for (const card of openInteractions(app, conversationId)) {
    if (!card.messageId || card.bot !== "main" || card.chatId !== key.chatId || card.runId !== runId ||
        card.purpose !== "ask" || card.payload?.legacyPurpose !== "watch-draft" || card.payload.ephemeral !== 1 ||
        !Array.isArray(card.allowed) || card.allowed.length !== 1 || card.allowed[0] !== owner ||
        card.payload.contextId !== contextId || card.payload.chatId !== key.chatId || card.payload.runId !== runId ||
        typeof card.payload.askId !== "string" || typeof card.payload.caseId !== "string" ||
        (card.payload.target as { replyTo?: unknown } | null)?.replyTo !== key.eventId) continue;
    // Don't use the card ACL alone: it authorizes UI actions, not an actual delivery.
    const ask = one<{ context: string }>(app.db,
      "select context from asks where id = ? and user_id = ? and run_id = ? and conversation_id = ? and status = 'pending'",
      card.payload.askId, key.beneficiaryId, runId, conversationId);
    const ctx = json<{ handler?: unknown; payload?: { caseId?: unknown; contextId?: unknown; chatId?: unknown; runId?: unknown; target?: { replyTo?: unknown } } } | null>(ask?.context, null);
    if (ctx?.handler !== "watch-draft" || ctx.payload?.caseId !== card.payload.caseId || ctx.payload.contextId !== contextId ||
        ctx.payload.runId !== runId || ctx.payload.chatId !== key.chatId || ctx.payload.target?.replyTo !== key.eventId) continue;
    const sent = one<{ at: string }>(app.db,
      "select at from lark_sent where message_id = ? and chat_id = ? and purpose = 'card' and bot = 'main'", card.messageId, key.chatId);
    if (sent) return { key, runId, messageId: card.messageId, sentAtMs: Date.parse(sent.at) };
  }
}
