import type { App } from "../../../core/app.ts";
import { all, one, setKv } from "../../../core/db.ts";
import { findSpace } from "../../../core/spaces.ts";
import { HttpError, json, sameJson } from "../../../core/util.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { conversationOfRun } from "../../../kernel/asks/asks.ts";
import { findThread } from "../../../kernel/agent/session/threads.ts";
import { moduleEnabled } from "../../../kernel/modules/switch.ts";
import type { Item } from "../../../context/items/store.ts";
import { includesConversation, pmoState, requirePmo, type PmoPermit } from "../../../context/items/tracking/pmo.ts";
import { extend } from "../../../kernel/modules/extension-points.ts";
import { requesterOf, type Facts } from "./draft.ts";

/** Group turns stay in the named space. A private turn may explicitly target a team it can write. */
export async function origin(app: App, runId?: string | null) {
  if (!runId || !moduleEnabled("tracking") || !moduleEnabled("flows")) return null;
  const run = await one<{ space_id: string | null }>(app.db, "select space_id from runs where id=? and kind='ask'", runId);
  if (!run) return null;
  const conversationId = await conversationOfRun(app, runId);
  const thread = conversationId ? await findThread(app, conversationId) : null;
  if (!thread || !conversationId || thread.settings.group && thread.spaceId !== run.space_id) return null;
  return { conversationId, spaceId: run.space_id, group: !!thread.settings.group };
}

export async function canOfferRequest(app: App, userId: string, runId?: string | null, preview = false) {
  const turn = await origin(app, runId);
  if (!turn) return false;
  const spaces = turn.group || turn.spaceId && (await findSpace(app, turn.spaceId))?.kind !== "personal"
    ? [turn.spaceId] : (await all<{ key: string }>(app.db, "select key from kv where key like ?", "tracking_pmo_here:%"))
      .filter(r => r.key.startsWith("tracking_pmo_here:")).map(r => r.key.slice("tracking_pmo_here:".length));
  for (const id of spaces) {
    if (!id || !await can(app, userId, "items.edit", id)) continue;
    const p = await pmoState(app, id);
    if ((p.enabled || preview && p.ready && p.mode === "observe") && includesConversation(p, turn.conversationId)) return true;
  }
  return false;
}

export async function requestPermit(app: App, runId: string, spaceId: string): Promise<PmoPermit> {
  const turn = await origin(app, runId);
  if (!turn || turn.spaceId !== spaceId && (turn.group || !turn.spaceId || (await findSpace(app, turn.spaceId))?.kind !== "personal")) throw new HttpError(409, "请在目标空间对应的会话里提出需求");
  const { revision } = await pmoState(app, spaceId);
  const permit = { spaceId, conversationId: turn.conversationId, revision: revision ?? "" };
  await requirePmo(app, spaceId, permit);
  return permit;
}

async function verifyOrigin(app: App, permit: PmoPermit | undefined) {
  const thread = permit && await findThread(app, permit.conversationId);
  if (!thread || thread.settings.group && thread.spaceId !== permit.spaceId)
    throw new HttpError(409, "原受理会话已失效或更换空间，请重新核实");
}

export async function requireRequest(app: App, facts: Facts, permit: PmoPermit | undefined, tickets = false) {
  await requirePmo(app, facts.spaceId, permit, tickets);
  await verifyOrigin(app, permit);
  if (!facts.requesterId || !await can(app, facts.requesterId, "items.edit", facts.spaceId) ||
      !await can(app, facts.ownerId, "space.read", facts.spaceId))
    throw new HttpError(403, "提出人或负责人已没有办理这件事的权限，请重新核实");
}

// An accepted item survives deactivation. Only the authorization for actions still to be started is local.
const key = (itemId: string) => `tracking_pmo_item:${itemId}`;
export const bindRequest = (app: App, itemId: string, permit: PmoPermit) => setKv(app.db, key(itemId), JSON.stringify(permit));
export const itemPermit = async (app: App, itemId: string) => json<PmoPermit | undefined>((await one<{ value: string }>(app.db,
  "select value from kv where key=?", key(itemId)))?.value, undefined);

/** An ordinary flow has no request event and keeps its own approvals. Old accepted items without a grant cannot auto-resume. */
export async function requireItemAction(app: App, item: Item, tickets = false, source?: Record<string, unknown>) {
  const requester = await requesterOf(app, item.id), permit = await itemPermit(app, item.id);
  if (!requester && !permit && !source?.pmo) return;
  if (!requester || source && (!source.pmo || !sameJson(source.pmo, permit)))
    throw new HttpError(409, "受理记录与本次操作不一致，请重新核实");
  await requirePmo(app, item.spaceId, permit, tickets);
  await verifyOrigin(app, permit);
  // 已交接的事项由现负责人继续办。使用登录、给提出人回执时分别核实那个人。
  if (!await can(app, item.userId, "space.read", item.spaceId))
    throw new HttpError(403, "负责人已没有办理这件事的权限，请重新核实");
  return permit;
}

extend("flows", "requestReviewScope", async (app, item) => (await requireItemAction(app, item))?.revision ?? null);

export async function itemActionAllowed(app: App, item: Item, tickets = false, source?: Record<string, unknown>) {
  try { await requireItemAction(app, item, tickets, source); return true; }
  catch (e) { if (e instanceof HttpError && (e.status === 409 || e.status === 403)) return false; throw e; }
}
