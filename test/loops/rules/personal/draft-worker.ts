import { parentPort, workerData } from "node:worker_threads";
import { App } from "../../../../src/core/app.ts";
import { dbBackend, one } from "../../../../src/core/db.ts";
import { personalProjectDraft, personalRuleDraft } from "../../../../src/loops/rules/personal/draft-store.ts";

const { home, userId, request, signal, project } = workerData;
const app = App.open(home);
const control = new Int32Array(signal);
try {
  const pid = dbBackend(app.db) === "postgres" ? one<{ pid: number }>(app.db, "select pg_backend_pid() pid")?.pid : null;
  parentPort!.postMessage({ kind: "ready", pid });
  if (Atomics.wait(control, 0, 0, 10_000) === "timed-out") throw new Error("fixture worker did not start");
  Atomics.store(control, 1, 1);
  Atomics.notify(control, 1);
  const result = project
    ? personalProjectDraft(app, { userId, via: "session", restricted: false, sessionHash: project.sessionHash }, project.id, request)
    : personalRuleDraft(app, { userId }, request);
  Atomics.store(control, 1, 2);
  Atomics.notify(control, 1);
  parentPort!.postMessage({ kind: "result", result });
} finally {
  app.db.close();
}
