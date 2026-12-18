// One operation in an independent Node process. Gets only synthetic DB settings and opaque refs.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dbBackend, tx } from "../../../../src/core/db.ts";
import { decisionPilotRegistry, type PilotReadInput, type PilotRevokeInput, type PilotRootInput } from "../../../../src/kernel/agent/ai/pilot-registry.ts";
import { openTarget, type Target } from "../budget-persistence/process.ts";

export type Operation = { op: "register"; input: PilotRootInput } | { op: "read"; input: PilotReadInput } |
  { op: "revoke-approval"; input: PilotRevokeInput };
export type WorkerRequest = { target: Target; entry: string; at: number; control: string; hold?: boolean; operation: Operation };

if (process.send && process.argv[1] === fileURLToPath(import.meta.url)) process.once("message", (request: WorkerRequest) => {
  const { target, entry, at, control, hold, operation } = request;
  const db = openTarget(target);
  const registry = decisionPilotRegistry(db, { id: entry }, () => at);
  const pause = (phase: string, flag: string) => {
    writeFileSync(join(control, phase), "");
    const wait = new Int32Array(new SharedArrayBuffer(4)), until = Date.now() + 10000;
    while (!existsSync(join(control, flag))) {
      if (Date.now() >= until) throw new Error("pilot fixture barrier timed out");
      Atomics.wait(wait, 0, 0, 10);
    }
  };
  try {
    pause("ready", "start");
    writeFileSync(join(control, "started"), "");
    switch (operation.op) {
      case "register": process.send!({ value: registry.register(operation.input) }); break;
      case "read": process.send!({ value: registry.read(operation.input) }); break;
      case "revoke-approval": {
        const apply = () => registry.revoke("approval", operation.input);
        const result = hold ? tx(db, () => {
          const revoked = apply();
          pause("uncommitted", "commit");
          return revoked;
        }, { mode: dbBackend(db) === "postgres" ? "deferred" : "immediate" }) : apply();
        process.send!({ value: result });
      }
    }
  } catch (error) { process.send!({ error: String(error) }); }
  finally { db.close(); process.disconnect?.(); }
});
