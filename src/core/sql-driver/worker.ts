import { workerData } from "node:worker_threads";
import { driverRequire } from "./dependencies.ts";
import { openPostgres } from "./postgres.ts";
import { driverError } from "./errors.ts";
import type { PostgresOptions } from "./config.ts";
import type { Cursor, Request, Response, Transport } from "./types.ts";

let transport: Transport;
let lifecycle: Int32Array;
const cursors = new Map<number, Cursor>();
let nextCursor = 0;
// synckit bootstraps without application configuration; its first RPC registers this module.
const port = workerData.workerPort;
port.on("message", (message: { cmd?: string }) => { if (message.cmd === "retire") process.exit(0); });
process.on("exit", () => { if (lifecycle) { Atomics.store(lifecycle, 1, 1); Atomics.notify(lifecycle, 1); } });

// The startup import supplies only the driver location; connection secrets arrive in the first RPC.
const loadDriverPackage = driverRequire((globalThis as typeof globalThis & { omemSqlDriverDir: string }).omemSqlDriverDir);
const { runAsWorker } = loadDriverPackage("synckit") as { runAsWorker(fn: (...args: unknown[]) => Promise<unknown>): void };
runAsWorker(async (...args) => {
  const request = args[0] as Request | { method: "open"; dir: string; options: PostgresOptions; lifecycle: SharedArrayBuffer };
  try {
    if (request.method === "open") {
      lifecycle = new Int32Array(request.lifecycle);
      // The main thread retires a timed-out connection out of band; no next RPC can reuse it.
      setInterval(() => { if (Atomics.load(lifecycle, 0)) process.exit(0); }, 10).unref();
      transport = await openPostgres(request.dir, request.options);
      return { transaction: transport.transaction };
    }
    const response: Response = { transaction: transport.transaction };
    switch (request.method) {
      case "execute": response.result = await transport.execute(request.sql, request.values); break;
      case "describe": response.columns = await transport.describe(request.sql); break;
      case "script": await transport.script(request.sql); break;
      case "cursor-open": {
        const cursor = await transport.cursor(request.sql, request.values);
        response.cursor = ++nextCursor; cursors.set(nextCursor, cursor); response.columns = cursor.columns; break;
      }
      case "cursor-read": response.rows = await cursors.get(request.id)!.read(request.count); break;
      case "cursor-close": await cursors.get(request.id)!.close(); cursors.delete(request.id); break;
      case "cancel": await transport.cancel(); break;
      case "close": await transport.close(); setImmediate(() => process.exit(0)); break;
    }
    response.transaction = transport.transaction;
    return response;
  } catch (error) { return { error: { ...driverError(error) }, transaction: transport?.transaction ?? "idle" }; }
});
