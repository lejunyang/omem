import { dbBackend, exec, inTx, run, stmt, tx, type Db } from "../../../core/db.ts";

export const DECISION_SEND_RETENTION_MS = 10 * 86_400_000;
export const DECISION_SEND_MAX_ROWS = 10_000;
const CLEAN_INTERVAL_MS = 3_600_000;
const lastCleanAttempt = new WeakMap<Db, number>();

export type DecisionSample = { key: string; at: number; detail: string; insert: boolean };

/** Idle services enqueue this on the existing hourly maintenance tick. */
export function pruneDecisionSends(db: Db, at = Date.now()): boolean {
  if (inTx(db)) return false;
  lastCleanAttempt.set(db, at);
  try { run(db, "delete from decision_send_samples where at < ?", at - DECISION_SEND_RETENTION_MS); return true; }
  catch { return false; }
}

/** Only the diagnostics worker calls this in production. Inserts and the hard cutoff commit together;
 * gaps from rolled-back identities shorten the retained window, never extend it. */
export function writeDecisionSends(db: Db, samples: readonly DecisionSample[], at = Date.now()): boolean {
  if (inTx(db)) return false;
  const prior = lastCleanAttempt.get(db);
  if (prior === undefined || at < prior || at - prior >= CLEAN_INTERVAL_MS) pruneDecisionSends(db, at);
  const postgres = dbBackend(db) === "postgres";
  try {
    return tx(db, () => {
      // Only sample writers must serialize their identity allocation and pruning in PostgreSQL.
      // The business database's advisory writer lock is neither taken nor waited on.
      if (postgres) exec(db, "lock table decision_send_samples in share row exclusive mode");
      const insert = stmt(db, "insert into decision_send_samples(sample_key,at,detail) values(?,?,?)");
      const update = stmt(db, "update decision_send_samples set detail=? where sample_key=?");
      let newest = 0;
      for (const sample of samples) {
        if (!sample.insert) {
          // No upsert: a late response cannot restore an expired or dropped send.
          update.run(sample.detail, sample.key);
          continue;
        }
        const id = Number(insert.run(sample.key, sample.at, sample.detail).lastInsertRowid);
        if (!Number.isSafeInteger(id) || id < 1) throw new Error("bad decision sample sequence");
        newest = Math.max(newest, id);
      }
      if (newest > DECISION_SEND_MAX_ROWS) run(db, "delete from decision_send_samples where id <= ?", newest - DECISION_SEND_MAX_ROWS);
      return true;
    }, { mode: postgres ? "deferred" : "immediate" });
  } catch { return false; }
}
