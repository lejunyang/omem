import { parentPort, workerData } from "node:worker_threads";
import { openSqliteFile, type Db } from "../../../core/db.ts";
import type { DatabaseTarget } from "../../db/database.ts";
import { databaseSchema } from "../../db/sql-driver/config.ts";
import { openPostgresDb } from "../../db/sql-driver/open.ts";
import { pruneDecisionSends, writeDecisionSends, type DecisionSample } from "./decision-send-store.ts";

export type DecisionSendTarget = { backend: "sqlite"; path: string } | ({ backend: "postgres" } & DatabaseTarget);
export type DecisionSendBatch = { samples: DecisionSample[]; pruneAt?: number };
export type DecisionSendReceipt = { written: boolean; pruned: boolean };

const target = workerData as DecisionSendTarget;
const port = parentPort!;
const LOCK_MS = 150;
let db: Db | undefined;

function open() {
  // It's the already-opened app's actual file; don't run startup migrations from telemetry.
  if (target.backend === "sqlite") return openSqliteFile(target.path, { timeout: LOCK_MS });
  const database = databaseSchema.parse({ backend: "postgres", postgres: {
    ...target.database.postgres, lock_timeout: LOCK_MS, statement_timeout: 1500, connectionTimeoutMillis: 1500, deadlineMillis: 2500,
  } });
  return openPostgresDb(target.home, { database });
}

port.on("message", (batch: DecisionSendBatch | "close") => {
  if (batch === "close") {
    try { db?.close(); } finally { port.close(); }
    return;
  }
  let written = !batch.samples.length, pruned = batch.pruneAt === undefined;
  try {
    db ??= open();
    if (batch.pruneAt !== undefined) pruned = pruneDecisionSends(db, batch.pruneAt);
    if (batch.samples.length) written = writeDecisionSends(db, batch.samples);
  } catch { /* Errors and connection details never cross the worker boundary. */ }
  port.postMessage({ written, pruned } satisfies DecisionSendReceipt);
});
