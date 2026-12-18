import { inTx, run, tx, type Db } from "../../../core/db.ts";

export const DECISION_SEND_RETENTION_MS = 10 * 86_400_000;
export const DECISION_SEND_MAX_ROWS = 10_000;
const CLEAN_INTERVAL_MS = 3_600_000;
const lastCleanAttempt = new WeakMap<Db, number>();

/** Idle services also use this from the existing hourly maintenance tick. */
export function pruneDecisionSends(db: Db, at = Date.now()): boolean {
  // Never let failed diagnostic SQL abort a caller's PostgreSQL transaction.
  if (inTx(db)) return false;
  lastCleanAttempt.set(db, at);
  try { run(db, "delete from decision_send_samples where at < ?", at - DECISION_SEND_RETENTION_MS); return true; }
  catch { return false; }
}

/** Bounded by the last MAX_ROWS sequence values, including after concurrent writes or a restart.
 * The same transaction creates the sample and advances the cutoff. If either fails, neither persists.
 * Gaps (e.g. rolled-back PostgreSQL identities) may shorten the window, never increase it. */
export function recordDecisionSend(db: Db, key: string, detail: string, at = Date.now()): number | undefined {
  if (inTx(db)) return;
  const prior = lastCleanAttempt.get(db);
  if (prior === undefined || at < prior || at - prior >= CLEAN_INTERVAL_MS) pruneDecisionSends(db, at);
  try {
    return tx(db, () => {
      const id = Number(run(db, "insert into decision_send_samples(sample_key,at,detail) values(?,?,?)", key, at, detail).lastInsertRowid);
      if (!Number.isSafeInteger(id) || id < 1) throw new Error("bad decision sample sequence");
      if (id > DECISION_SEND_MAX_ROWS) run(db, "delete from decision_send_samples where id <= ?", id - DECISION_SEND_MAX_ROWS);
      return id;
    });
  } catch { return; }
}

export function updateDecisionSend(db: Db, id: number, key: string, detail: string) {
  if (inTx(db)) return;
  // SQLite can reuse the last rowid after expiration or a cleared table.
  try { run(db, "update decision_send_samples set detail=? where id=? and sample_key=?", detail, id, key); }
  catch { /* A diagnostic failure never retries the model call. */ }
}
