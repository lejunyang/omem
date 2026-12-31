import type { App } from "../../../core/app.ts";
import { all, one, setKv } from "../../../core/db.ts";
import { seqEvery } from "../../../core/seq.ts";
import { canReadThread, findThread } from "../../../kernel/agent/session/threads.ts";
import { findSpace } from "../../../core/spaces.ts";
import { HttpError, json, newId, sameJson } from "../../../core/util.ts";
import { lapseAsk } from "../../../kernel/asks/asks.ts";
import { can, requirePerm } from "../../../kernel/identity/permissions.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import type { PmoSettings } from "./schema.ts";

/** Carried by the request, its pending decisions and any work still to be started. */
export type PmoPermit = { spaceId: string; revision: string; conversationId: string };
type Local = { by: string; policy: PmoSettings };
const key = (space: string) => `tracking_pmo_here:${space}`;
const local = async (app: App, space: string) => json<Local | null>((await one<{ value: string }>(app.db,
  "select value from kv where key=?", key(space)))?.value, null);
const choices = (p?: PmoSettings | null) => ({
  mode: p?.mode ?? "off", tickets: !!p?.tickets, conversations: [...new Set(p?.conversations ?? [])].sort(),
});

/** A copied setting or an old revision is not an authorization on this device. */
export async function pmoState(app: App, spaceId: string) {
  const space = await findSpace(app, spaceId);
  const saved = (space?.settings.tracking as { pmo?: PmoSettings } | undefined)?.pmo;
  const policy = choices(saved), revision = saved?.revision;
  const grant = revision && await local(app, spaceId);
  const here = !!grant && sameJson(grant.policy, saved) && await can(app, grant.by, "tracking.manage", spaceId);
  const ready = here && moduleEnabled("tracking") && moduleEnabled("flows");
  return { ...policy, revision, here, ready, enabled: ready && policy.mode === "assist" };
}

export async function grantPmo(app: App, spaceId: string, by: string, before: PmoSettings | null | undefined, next: PmoSettings | null) {
  await requirePerm(app, by, "tracking.manage", spaceId);
  const choice = choices(next);
  if (sameJson(choice, choices(before)) && (choice.mode === "off" || (await pmoState(app, spaceId)).here)) return before;
  const policy = { ...choice, revision: newId("pm") };
  await setKv(app.db, key(spaceId), JSON.stringify(choice.mode === "off" ? null : { by, policy }));
  return policy;
}

/** Invalidate pending cards immediately, even if the space is enabled again later. */
export async function lapsePmoDecisions(app: App, spaceId: string) {
  const cards = await all<{ id: string; context: string }>(app.db,
    "select id,context from asks where status='pending' and context like ?", '%"handler":"request-%');
  for (const card of cards) {
    const c = json<{ pmo?: PmoPermit; handler?: string; pending?: { facts?: { spaceId?: string } } }>(card.context, {});
    if (c.pmo?.spaceId === spaceId || c.handler === "request-accept" && c.pending?.facts?.spaceId === spaceId)
      await lapseAsk(app, card.id, "这个空间的受理设置已变化，原确认失效。需要办理时请在原会话重新提出。");
  }
}

export function includesConversation(policy: { conversations: string[] }, conversationId: string) {
  return !!conversationId && (!policy.conversations.length || policy.conversations.includes(conversationId));
}

export async function requirePmo(app: App, spaceId: string, permit: PmoPermit | undefined, tickets = false) {
  const policy = await pmoState(app, spaceId);
  if (!permit || !policy.enabled || permit.spaceId !== spaceId || permit.revision !== policy.revision ||
      !includesConversation(policy, permit.conversationId))
    throw new HttpError(409, "当前空间、话题或设备未获准受理，或受理设置已变化。原确认失效，已有事项保留。");
  if (tickets && !policy.tickets) throw new HttpError(409, "当前空间只允许本地交付，未开放建外部单据。请改用不建单的流程。");
  return policy;
}

// An accepted item survives deactivation. Only the authorization for actions still to be started is local.
const itemKey = (itemId: string) => `tracking_pmo_item:${itemId}`;
export const bindRequest = (app: App, itemId: string, permit: PmoPermit) => setKv(app.db, itemKey(itemId), JSON.stringify(permit));
export const itemPermit = async (app: App, itemId: string) => json<PmoPermit | undefined>((await one<{ value: string }>(app.db,
  "select value from kv where key=?", itemKey(itemId)))?.value, undefined);

/** For a shared, readable request. Observation can inspect a past permit. It cannot reactivate it. */
export async function visiblePermit(app: App, itemId: string, space: string, readers: readonly string[],
  turn?: { conversation: string; group: boolean }) {
  const permit = await itemPermit(app, itemId);
  if (!permit || permit.spaceId !== space || !readers.length) return;
  const p = await pmoState(app, space);
  if (!p.ready || p.mode === "off" || !includesConversation(p, permit.conversationId) ||
      turn && (!includesConversation(p, turn.conversation) || turn.group && turn.conversation !== permit.conversationId)) return;
  const thread = await findThread(app, permit.conversationId);
  if (!thread || (thread.settings.group ? thread.spaceId !== space :
      !await seqEvery(readers, user => canReadThread(app, user, thread)))) return;
  return permit;
}
