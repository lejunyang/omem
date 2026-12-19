import type { App } from "../../../../core/app.ts";
import { one } from "../../../../core/db.ts";
import { json } from "../../../../core/util.ts";
import type { AttentionKey } from "../../../../kernel/channels/attention-evidence.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { sourceVisible } from "../../../../kernel/identity/visibility.ts";
import { larkOwnerOpenId, openInteractions } from "./lark-send.ts";

/** Transport evidence only: an accessible original and a reservation from the same capture.
 * Neither proves the watch actually handled this person's event. */
export function larkWatchReservation(app: App, key: AttentionKey) {
  if (key.channel !== "lark" || key.beneficiaryId !== hostAccount(app).userId) return;
  const claim = one<{ rule: string; at: string; run_id: string | null }>(app.db,
    "select rule, at, run_id from handled_messages where channel = 'lark' and message_id = ?", key.eventId);
  if (!claim?.run_id || !claim.rule || claim.rule === "direct" || claim.rule.startsWith("read:")) return;
  const { beneficiaryId, eventId, chatId, topicId, occurredAtMs } = key;
  // Recheck the current exact source rather than falling back to a copy in a different user's space.
  const original = one<{ source_id: string; space_id: string; create_ms: number; thread_id: string | null }>(app.db,
    "select s.id source_id, s.space_id, m.create_ms, m.thread_id from lark_messages m join sources s on s.id = m.source_id where m.message_id = ? and m.chat_id = ? and s.deleted_at is null",
    eventId, chatId);
  if (!original || original.thread_id !== topicId || original.create_ms !== occurredAtMs ||
      sourceVisible(app, beneficiaryId, original.source_id) !== true) return;
  return { contextId: claim.rule, runId: claim.run_id, acceptedAt: claim.at, spaceId: original.space_id };
}

/** Deliberately only the supported receipt with all three sides: scoped watch request, one intended
 * recipient (an ephemeral card uses allowed as that singleton), and the recorded successful
 * transport send. Web-only/old draft rows, ordinary group replies and DM fallbacks don't prove this. */
export function larkEphemeralDraftReceipt(app: App, key: AttentionKey, runId: string, contextId: string, conversationId: string) {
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
