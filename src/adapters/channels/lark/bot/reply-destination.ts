import type { App } from "../../../../core/app.ts";
import { all, one } from "../../../../core/db.ts";
import { json } from "../../../../core/util.ts";
import { activeUser, findUser, identityOwner, OWNER } from "../../../../core/users.ts";
import { findThread } from "../../../../kernel/agent/session/threads.ts";
import { addressedTo, requireAnswerer } from "../../../../kernel/asks/recipients.ts";
import { spaceHome } from "../../../../kernel/identity/context-ownership.ts";
import { cardRunAccount } from "../../../../kernel/identity/run-subjects.ts";
import { larkOpenIdOf } from "../identity/open-id.ts";
import { larkOwnerOpenId } from "../messages/lark-send.ts";
import type { BotRef } from "./lark-bots.ts";
import { larkConfig } from "../module/config.ts";

const installationPrincipal = OWNER;

/** A main-bot host notice needs this exact person's current alias; a role or group membership cannot supply it. */
export function boundNoticePerson(app: App, userId: string, configuredOwnerId: string) {
  const installationOwner = userId === installationPrincipal;
  const person = installationOwner ? configuredOwnerId : larkOpenIdOf(app, userId);
  if (!person) return null;
  const mapped = identityOwner(app, "lark", person);
  return mapped === userId || (installationOwner && mapped === null) ? person : null;
}

/** A failed thread send grants no right to disclose its text to the instance owner. */
export function ownerReplyDestination(app: App, threadId: string, meta: Record<string, unknown>, binding?: string) {
  const user = installationPrincipal, owner = larkConfig(app).ownerOpenId;
  const t = findThread(app, threadId);
  if (!owner || owner !== binding || !t || t.parentId || t.settings.separatedFrom || t.status !== "active" || t.userId !== user || t.channel !== "lark"
    || !activeUser(findUser(app, user))) return null;
  const mapped = identityOwner(app, "lark", owner);
  if (mapped && mapped !== user) return null;
  const home = spaceHome(app, t.spaceId);
  if (home?.level !== "personal" || home.userId !== user) return null;
  // A group thread keeps its first speaker as userId. Guests can even run as owner in the original
  // group. Neither grants a new audience. Old turns without a verified sender stay in history.
  // This is a fallback only. Do not scan an unbounded group or assume unchecked earlier turns are safe.
  const turns = all<{ meta: string }>(app.db, "select meta from messages where conversation_id=? and role='user' limit 65", t.id);
  if (turns.length > 64 || turns.some(row => {
    const m = json<Record<string, unknown> | null>(row.meta, null);
    return !m || m.larkSenderId !== owner || (m.userId !== undefined && m.userId !== user)
      || m.asker !== undefined || m.speaker !== undefined || m.quote !== undefined || m.context !== undefined;
  })) return null;

  const runs = new Set<string>();
  let addressed = false;
  if (meta.ask !== undefined) {
    if (typeof meta.ask !== "string") return null;
    try {
      const ask = one<{ context: string | null; run_id: string | null; user_id: string }>(app.db,
        "select context,run_id,user_id from asks where id=? and conversation_id=? and user_id=? and status='pending'", meta.ask, t.id, user);
      if (!ask || !addressedTo(app, ask, user)
        || one(app.db, "select 1 from ask_other_recipients where ask_id=? limit 1", meta.ask)) return null;
      requireAnswerer(app, JSON.parse(ask.context ?? "{}"), user);
      if (ask.run_id) runs.add(ask.run_id);
      addressed = true;
    } catch { return null; }
  }
  if (meta.view !== undefined) {
    if (typeof meta.view !== "string") return null;
    const view = one<{ run_id: string | null }>(app.db,
      "select run_id from ui_views where id=? and conversation_id=? and user_id=?", meta.view, t.id, user);
    if (!view?.run_id) return null;
    runs.add(view.run_id);
  }
  for (const id of [meta.runId, meta.viewRunId]) {
    if (id === undefined) continue;
    if (typeof id !== "string" || !id) return null;
    runs.add(id);
  }
  if (!runs.size) return addressed ? owner : null;
  if (runs.size !== 1) return null;
  const [id] = runs;
  // Legacy null subjects are inferred as owner by some read helpers; do not infer a disclosure.
  const r = one(app.db, `select 1 from runs where id=? and user_id=? and identity_id=? and beneficiary_id=? and
    trigger_by=? and space_id=? and parent_id is null and kind in ('ask','front')`, id, user, user, user, `user:${user}`, t.spaceId);
  return r && cardRunAccount(app, id, t)?.userId === user ? owner : null;
}

/** The saved incoming turn proves which current bot identity originally spoke in this private chat. */
export function samePrivateRecoveryRecipient(app: App, threadId: string, runId: string | null, userId: string, ref: BotRef) {
  const target = userId === installationPrincipal ? larkOwnerOpenId(app, ref) : ref === "main" ? larkOpenIdOf(app, userId) : undefined;
  if (!runId || !target) return false;
  const row = one<{ input: string }>(app.db, "select input from runs where id=?", runId);
  const ids = row && json<{ messageIds?: unknown }>(row.input, {}).messageIds;
  if (!Array.isArray(ids) || !ids.length || ids.length > 64 || !ids.every(id => typeof id === "string")) return false;
  return ids.every(id => {
    const m = one<{ meta: string }>(app.db, "select meta from messages where id=? and conversation_id=? and role='user'", id, threadId);
    return !!m && json<{ larkSenderId?: string }>(m.meta, {}).larkSenderId === target;
  });
}
