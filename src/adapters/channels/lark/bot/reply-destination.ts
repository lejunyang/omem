import type { App } from "../../../../core/app.ts";
import { one } from "../../../../core/db.ts";
import { json } from "../../../../core/util.ts";
import { identityOwner, OWNER } from "../../../../core/users.ts";
import { larkOpenIdOf } from "../identity/open-id.ts";
import { larkOwnerOpenId } from "../messages/lark-send.ts";
import type { BotRef } from "./lark-bots.ts";

/** A main-bot host notice needs this exact person's current alias; a role or group membership cannot supply it. */
export function boundNoticePerson(app: App, userId: string, configuredOwnerId: string) {
  const installationOwner = userId === OWNER;
  const person = installationOwner ? configuredOwnerId : larkOpenIdOf(app, userId);
  if (!person) return null;
  const mapped = identityOwner(app, "lark", person);
  return mapped === userId || (installationOwner && mapped === null) ? person : null;
}

/** The saved incoming turn proves which current bot identity originally spoke in this private chat. */
export function samePrivateRecoveryRecipient(app: App, threadId: string, runId: string | null, userId: string, ref: BotRef) {
  const target = userId === OWNER ? larkOwnerOpenId(app, ref) : ref === "main" ? larkOpenIdOf(app, userId) : undefined;
  if (!runId || !target) return false;
  const row = one<{ input: string }>(app.db, "select input from runs where id=?", runId);
  const ids = row && json<{ messageIds?: unknown }>(row.input, {}).messageIds;
  if (!Array.isArray(ids) || !ids.length || ids.length > 64 || !ids.every(id => typeof id === "string")) return false;
  return ids.every(id => {
    const m = one<{ meta: string }>(app.db, "select meta from messages where id=? and conversation_id=? and role='user'", id, threadId);
    return !!m && json<{ larkSenderId?: string }>(m.meta, {}).larkSenderId === target;
  });
}
