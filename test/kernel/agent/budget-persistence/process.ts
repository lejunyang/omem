// Single operation per child. No command line connection settings, App, Lark, or provider.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { exec, one, openSqliteFile, sqlDriverDb, type Db } from "../../../../src/core/db.ts";
import { PostgresDriver } from "../../../../src/kernel/db/sql-driver/index.ts";
import type { PostgresOptions } from "../../../../src/kernel/db/sql-driver/config.ts";
import type { ProtectionReceipt, ProtectionRepresentation } from "../../../../src/kernel/agent/ai/budget-contract.ts";
import { armModel, armProtection, reserve, replaceGrant, type Attempt, type Grant } from "./store.ts";

export type Target = { backend: "sqlite"; path: string } | { backend: "postgres"; dir: string; connection: PostgresOptions };
export function openTarget(target: Target): Db {
  if (target.backend === "postgres")
    return sqlDriverDb(new PostgresDriver({ dir: target.dir, connection: { ...target.connection, lock_timeout: 8000 }, deadlineMillis: 12000 }));
  const db = openSqliteFile(target.path, { timeout: 8000 });
  exec(db, "pragma foreign_keys=on; pragma synchronous=full;");
  return db;
}

export type Command = { attempt: Attempt } & (
  | { kind: "reserve" }
  | { kind: "arm"; binding: string }
  | { kind: "change-grant"; grant: Grant }
  | { kind: "arm-protection"; expected: ProtectionReceipt; representation: ProtectionRepresentation }
);
export type Request = {
  target: Target; clockPath: string; control: string; command: Command;
  pause?: "before-commit" | "after-commit" | "rollback";
};

// Imported by the harness for openTarget, and executed natively by fork for IPC commands.
if (process.send && process.argv[1] === fileURLToPath(import.meta.url)) process.once("message", (message: Request) => {
  const { target, clockPath, control, command, pause } = message;
  let db: Db | undefined;
  try {
    db = openTarget(target);
    // Connect before signalling; PostgreSQL uses this connection PID for actual lock-wait assertions.
    const backendPid = target.backend === "postgres" ? one<{ pid: number }>(db, "select pg_backend_pid() as pid")!.pid : undefined;
    writeFileSync(join(control, "ready.tmp"), JSON.stringify({ pid: process.pid, backendPid }));
    renameSync(join(control, "ready.tmp"), join(control, "ready"));
    const clock = () => Number(readFileSync(clockPath, "utf8"));
    const parked = (file: string) => {
      writeFileSync(join(control, file), "");
      const end = Date.now() + 12000, wait = new Int32Array(new SharedArrayBuffer(4));
      while (!existsSync(join(control, "release"))) {
        if (Date.now() >= end) throw new Error("fixture barrier timed out");
        Atomics.wait(wait, 0, 0, 15);
      }
    };
    const held = pause === "before-commit" ? () => parked("held") :
      pause === "rollback" ? () => { throw new Error("fixture rollback before commit"); } : undefined;
    const operation = () => {
      switch (command.kind) {
        case "reserve": return reserve(db!, command.attempt, clock, held);
        case "arm": return armModel(db!, command.attempt, command.binding, clock, held);
        case "change-grant": return replaceGrant(db!, command.attempt, command.grant, held);
        case "arm-protection": return armProtection(db!, command.attempt, command.expected, command.representation, clock, held);
      }
    };
    const result = operation();
    if (pause === "after-commit") parked("committed");
    process.send!({ ok: true, result });
  } catch (error) {
    process.send!({ ok: false, error: String(error) });
  } finally {
    db?.close();
    process.disconnect?.();
  }
});
