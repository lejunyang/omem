import type { App } from "../../core/app.ts";
import { all, one } from "../../core/db.ts";
import { activeUser, findUser } from "../../core/users.ts";
import { json } from "../../core/util.ts";
import type { AttentionClaim, AttentionKey, WatchReservation } from "../../kernel/channels/attention-evidence.ts";
import { consumerActive } from "../../kernel/modules/context-state.ts";
import { stopRequested } from "../../kernel/agent/run/runs.ts";
import { runReadScope, runSubjects } from "../../kernel/identity/run-subjects.ts";
import { getContext, LISTEN_CHANNEL } from "./listen.ts";

/** Validate a transport reservation against the actual watch, run, beneficiary and bound input.
 * Intake never assumes that a valid run resulted in delivery. */
export function boundWatchAttention(app: App, key: AttentionKey, reservation: WatchReservation, nowMs: number): { claim: AttentionClaim; conversationId: string } | undefined {
  if (!consumerActive("intake.watch-attention")) return;
  const { beneficiaryId, eventId, chatId } = key;
  const watch = getContext(app, reservation.contextId);
  if (!watch?.conversationId || (watch.kind !== "place" && watch.kind !== "item") || watch.status !== "active" ||
      watch.userId !== beneficiaryId || !watch.chats.includes(chatId) || (watch.knobs.reply !== "draft" && watch.knobs.reply !== "auto") ||
      (watch.expiresAt !== null && !(Date.parse(watch.expiresAt) > nowMs)) || !activeUser(findUser(app, beneficiaryId))) return;
  const r = one<{ id: string; input: string; status: string; not_before: string | null }>(app.db,
    `select r.id, r.input, r.status, r.not_before from runs r join conversations c on c.id = r.lane
     where r.id = ? and r.kind = 'ask' and r.user_id = ? and r.status in ('queued', 'running', 'done')
       and c.id = ? and c.channel = ? and c.external_id = ? and c.user_id = ? and c.status = 'active'`,
    reservation.runId, beneficiaryId, watch.conversationId, LISTEN_CHANNEL, watch.id, beneficiaryId);
  if (!r || stopRequested(r.id) || !runReadScope(app, r.id, [reservation.spaceId]).length) return;
  const subject = runSubjects(app, r.id);
  if (subject.beneficiaryId !== beneficiaryId || subject.identityId !== beneficiaryId) return;
  const input = json<{ intakeWatch?: unknown; conversationId?: unknown; messageIds?: unknown } | null>(r.input, null);
  if (input?.intakeWatch !== true || input.conversationId !== watch.conversationId || !Array.isArray(input.messageIds)) return;
  // Use the conversation/time index and a bounded slice of this turn. Unusually large or old batches
  // without a verifiable attached line are unknown. Matching a turn or a conversation alone is not enough.
  const joined = new Set(input.messageIds.slice(-100));
  const lines = all<{ id: string; meta: string }>(app.db,
    "select id, meta from messages where conversation_id = ? and created_at >= ? and run_id = ? and role = 'user' order by created_at desc, id desc limit 100",
    watch.conversationId, reservation.acceptedAt, r.id);
  const bound = lines.some(line => {
    if (!joined.has(line.id)) return false;
    const meta = json<{ externalId?: unknown; chatId?: unknown; toOwner?: unknown; lead?: unknown; sourceSpaces?: unknown } | null>(line.meta, null);
    return meta?.externalId === eventId && meta.chatId === chatId && meta.toOwner === true && meta.lead === undefined &&
      Array.isArray(meta.sourceSpaces) && meta.sourceSpaces.includes(reservation.spaceId);
  });
  if (!bound) return;
  return { conversationId: watch.conversationId, claim: {
    key, runId: r.id, acceptedAtMs: Date.parse(reservation.acceptedAt), pending: r.status !== "done",
    ...(r.not_before ? { notBeforeMs: Date.parse(r.not_before) } : {}),
  } };
}
