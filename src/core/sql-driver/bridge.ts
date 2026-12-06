import { fileURLToPath } from "node:url";
import { driverRequire, inspectDriver } from "./dependencies.ts";
import { driverError, SqlDriverError } from "./errors.ts";
import type { PostgresOptions } from "./config.ts";
import type { Request, Response, TxState } from "./types.ts";

type Rpc = (request: unknown) => Response & { error?: SqlDriverError };
export class PostgresBridge {
  transaction: TxState = "idle";
  readonly lifecycle = new Int32Array(new SharedArrayBuffer(8));
  private rpc: Rpc;
  constructor(dir: string, options: PostgresOptions, deadlineMillis = 30000, workerEntry = new URL(import.meta.url.endsWith(".ts") ? "./worker.ts" : "./worker.js", import.meta.url)) {
    const check = inspectDriver(dir);
    if (!check.ready) throw new Error(check.message);
    const { startWorkerThread } = driverRequire(dir)("synckit") as { startWorkerThread(path: string, options: { timeout: number; execArgv: string[]; tsRunner: string }): Rpc };
    // startWorkerThread creates a fresh bridge; createSyncFn's path cache would reuse a retired worker.
    this.rpc = startWorkerThread(fileURLToPath(workerEntry), {
      timeout: deadlineMillis, tsRunner: "node", execArgv: ["--import", "data:text/javascript," + encodeURIComponent("globalThis.omemSqlDriverDir=" + JSON.stringify(dir))],
    });
    try {
      const response = this.rpc({ method: "open", dir, options, lifecycle: this.lifecycle.buffer });
      if (response.error) throw driverError(response.error);
      this.transaction = response.transaction;
    } catch (error) { this.retire(); throw driverError(error); }
  }
  call(request: Request): Response {
    if (Atomics.load(this.lifecycle, 0)) throw new SqlDriverError("disconnected");
    const committing = request.method === "execute" && /^\s*commit\b/i.test(request.sql);
    let response: ReturnType<Rpc>;
    try { response = this.rpc(request); }
    catch (error) { this.retire(); throw driverError(error, committing); }
    this.transaction = response.transaction;
    if (response.error) {
      const error = driverError(response.error, committing);
      if (["disconnected", "unknown-result"].includes(error.category) || error.category === "timeout" && !error.sqlState) this.retire();
      throw error;
    }
    return response;
  }
  retire() {
    Atomics.store(this.lifecycle, 0, 1);
    this.transaction = "idle";
  }
  close() {
    try { if (!Atomics.load(this.lifecycle, 0)) this.call({ method: "close" }); }
    finally { this.retire(); Atomics.wait(this.lifecycle, 1, 0, 1000); }
  }
}
