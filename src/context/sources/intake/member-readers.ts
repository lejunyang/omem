import type { App } from "../../../core/app.ts";
import { all, dbRead, dbTurn, one, run } from "../../../core/db.ts";
import { activeUser, listUsers } from "../../../core/users.ts";
import { now } from "../../../core/util.ts";
import { hostAccount } from "../../../kernel/identity/space-jobs.ts";
import { listConnections } from "../../../kernel/identity/vault.ts";
import { askFeishuAbout, docLinkOpen } from "../../../kernel/identity/visibility.ts";
import { moveSource } from "./archive.ts";
import { docPeople } from "./doc-copies.ts";

const NIGHTLY_CHECKS = 600;
const RECHECK_MS = 14 * 86400_000;
// The nightly pass and the judgements it queues share one allowance, including unanswered calls.
const asked = new WeakMap<App, Set<string>>();
export function startReaderChecks(app: App) {
  const checks = new Set<string>();
  asked.set(app, checks);
  return checks;
}

type Hold = { reason: string; readersCheckedAt?: string };

/** Null when enough people can open it. Only a completed round starts the fortnight's wait. */
export async function missingReaders(app: App, id: string, meta: Record<string, unknown>, checkedAt?: string): Promise<Hold | null> {
  const need = app.config.archive.memberReaders;
  if (need === 1 || meta.captureScope === "shared") return null;
  const token = meta.documentId as string;
  if (await docLinkOpen(app, token)) return null;
  const key = `lark:doc:${token}`;
  const known = new Set(await dbRead(() => docPeople(app, key)));
  if (known.size >= need) return null;
  const hold = (readersCheckedAt?: string) => ({ reason: `这里只有 ${known.size} 个人打得开，先留在个人空间`, readersCheckedAt });
  const since = new Date(Date.now() - RECHECK_MS).toISOString();
  if (checkedAt && checkedAt > since) return hold(checkedAt);

  const candidates = await dbRead(async () => {
    const host = (await hostAccount(app)).userId;
    const connected = new Set((await listConnections(app)).filter(c => c.provider === "lark" && c.status === "active").map(c => c.userId));
    const denied = new Set((await all<{ user_id: string }>(app.db,
      `select user_id from source_access where allowed = 0 and checked_at > ?
        and source_id in (select id from sources where origin_key = ? and deleted_at is null)`, since, key)).map(a => a.user_id));
    return (await listUsers(app)).filter(u => activeUser(u) && u.kind === "person" && u.id !== host
      && connected.has(u.id) && !known.has(u.id) && !denied.has(u.id));
  });
  const checks = asked.get(app) ?? startReaderChecks(app);
  let incomplete = false, queried = false;
  for (const [i, u] of candidates.entries()) {
    if (known.size + candidates.length - i < need) break;
    const pair = `${key}:${u.id}`;
    if (checks.size >= NIGHTLY_CHECKS) return hold();
    if (checks.has(pair)) {
      incomplete = true;
      continue;
    }
    checks.add(pair);
    queried = true;
    if (await askFeishuAbout(app, u.id, id)) {
      known.add(u.id);
      if (known.size >= need) return null;
    } else if (!await one(app.db, "select 1 from source_access where source_id = ? and user_id = ? and checked_at > ?", id, u.id, since)) {
      // A failed call leaves no fresh answer. Try again on the next pass.
      incomplete = true;
    }
  }
  return hold(queried && !incomplete ? now() : undefined);
}

export async function waitForReaders(app: App, id: string, space: string, hash: string, target: string, hold: Hold, detail: Record<string, unknown>) {
  await dbTurn(async () => {
    await moveSource(app, id, space, hold.reason, "fallback", undefined, hash, { ...detail, readersCheckedAt: hold.readersCheckedAt });
    await run(app.db, "update source_routes set verdict = 'readers', suggested = ? where source_id = ?", JSON.stringify([target]), id);
  });
}
