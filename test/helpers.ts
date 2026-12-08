import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "../src/core/app.ts";
import { ensurePersonalSpace } from "../src/core/spaces.ts";
import { one } from "../src/core/db.ts";
import { pgMode, recopyTestDatabase, usePostgresHome } from "./postgres-test-db.ts";
/** `describe.skipIf(sqliteOnly("…"))` for tests of what only a SQLite file has; see test/postgres-test-db.ts. */
export { pgMode, sqliteOnly } from "./postgres-test-db.ts";

export function testApp(at?: string) { return openTestApp(at, pgMode ? "postgres" : "sqlite"); }
/** A SQLite app also when the run is on PostgreSQL: for tests that compare the two backends or test the SQLite file itself. */
export function sqliteTestApp(at?: string) { return openTestApp(at, "sqlite"); }

function openTestApp(at: string | undefined, backend: "sqlite" | "postgres") {
  const home = at ?? mkdtempSync(join(tmpdir(), "omem-test-"));
  // OMEM_TEST_DATABASE=postgres: this home gets its own database in the run's shared PostgreSQL cluster.
  const reused = backend === "postgres" ? usePostgresHome(home) : undefined;
  let app = App.open(home);
  if (reused && one<{ r: string }>(app.db, "select omem_test.reset() as r")!.r !== "ok") {
    // A test before changed its structure: copy the template again.
    app.db.close(); recopyTestDatabase(reused); app = App.open(home);
  }
  ensurePersonalSpace(app);
  // Tests exercise notify/items directly, not the ingest first-nudge grace window.
  app.config.notify.firstNudgeDelayMinutes = 0;
  // Delegations in tests start coding at once; test/pre-check.test.ts turns the check before coding on.
  app.config.agents.autoAdvance.preCheck = false;
  // Turns start their agent directly; test/agent-host.test.ts turns hosts on (OMEM_TEST_HOSTED=1 runs any suite through them).
  app.config.agents.restartHold.enabled = process.env.OMEM_TEST_HOSTED === "1";
  return app;
}

/** Character-count vectors for setEmbedderForTests: texts sharing many characters are close. */
export function fakeEmbedder(id = "test:chars") {
  return {
    id,
    async embed(texts: string[]) {
      return texts.map((t) => {
        const v = new Float32Array(256);
        for (const ch of t) v[ch.codePointAt(0)! % 256] += 1;
        let n = 0;
        for (const x of v) n += x * x;
        n = Math.sqrt(n) || 1;
        return v.map((x) => x / n);
      });
    },
  };
}
