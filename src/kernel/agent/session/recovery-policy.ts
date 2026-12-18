import type { App } from "../../../core/app.ts";
import { one } from "../../../core/db.ts";
import { activeUser, findUser } from "../../../core/users.ts";
import { json } from "../../../core/util.ts";
import { disabledRunModule } from "../../runs/handlers.ts";
import { canReadRun } from "../../identity/permissions.ts";
import { cardRunAccount } from "../../identity/run-subjects.ts";
import { moduleEnabled } from "../../modules/switch.ts";
import { modules } from "../../modules/sync.ts";
import type { Thread } from "./threads.ts";

export function recoveryAddress(t: Thread) {
  return { channel: t.channel, spaceId: t.spaceId, threadOwner: t.userId, key: t.key, topic: t.settings.lastTopicId ?? null, group: t.settings.group ?? null };
}
export type RecoveryAddress = ReturnType<typeof recoveryAddress>;
export type ReplyRecord = { threadId: string; messageId: string; at?: string; address?: RecoveryAddress };
function sameAddress(t: Thread, address: RecoveryAddress) {
  const current = recoveryAddress(t);
  return (Object.keys(current) as (keyof RecoveryAddress)[]).every(k => current[k] === address[k]);
}
type StoredRun = { kind: string; input: string; status: string; user_id: string | null; trigger_by: string | null; created_at: string; lane: string | null };
const runFor = (app: App, id: string) => one<StoredRun>(app.db, "select kind,input,status,user_id,trigger_by,created_at,lane from runs where id=?", id);

/** Return the original authenticated person; a historical run or delegated account is not itself a grant. */
export function recoveryActor(app: App, t: Thread, entry: ReplyRecord, runId: string | null, meta: Record<string, unknown>) {
  if (!runId || meta.runId !== runId || !t.key || t.status !== "active") return null;
  const channel = t.channel.split(":")[0];
  if (!moduleEnabled(channel)) return null;
  if (entry.address) {
    if (!sameAddress(t, entry.address)) return null;
  } else if (!entry.at || t.updatedAt > entry.at) {
    // Legacy rows didn't save the route. Do not recover into a thread that changed afterwards.
    return null;
  }
  const row = runFor(app, runId);
  if (!row?.user_id || row.trigger_by !== `user:${row.user_id}`
    || (row.status !== "running" && row.status !== "done") || !activeUser(findUser(app, row.user_id))) return null;
  try {
    if (disabledRunModule(row, id => runFor(app, id), app, { outbound: true })) return null;
    const address = json<{ recoveryAddress?: RecoveryAddress }>(row.input, {}).recoveryAddress;
    if (address && !sameAddress(t, address)) return null;
    for (const m of modules()) if (m.recoveredReplyAllowed?.(app, {
      userId: row.user_id, createdAt: Date.parse(row.created_at), threadSettings: { ...t.settings },
    }) === false) return null;
    // Revalidate the original identity, scope snapshot and thread. Neither a new grant nor a changed
    // workspace should repurpose an old response to a different person or disclose a revoked source.
    if (!canReadRun(app, row.user_id, runId)) return null;
    const account = cardRunAccount(app, runId, t);
    return account?.userId === row.user_id ? row.user_id : null;
  } catch {
    return null;
  }
}

export const recoveredEntry = (value: string) => json<ReplyRecord | null>(value, null);
