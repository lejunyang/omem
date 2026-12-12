import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp } from "../../helpers.ts";
import { all, one, run, tx } from "../../../src/core/db.ts";
import { cleanupIncidents, INCIDENT_LIMIT, incidentQuery, installIncidentHandlers, listIncidents, recordIncident } from "../../../src/kernel/base/diagnostics/incidents.ts";
import { troubleSignature } from "../../../src/kernel/base/diagnostics/incident-text.ts";
let app: ReturnType<typeof testApp>;
beforeEach(() => { app = testApp(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); app.db.close(); });
const failure = { area: "tool" as const, code: "failed", severity: "error" as const, message: "failed request 123456789" };
it("merges cleaned fingerprints within ten minutes and separates areas, codes and windows", () => {
  vi.useFakeTimers();
  const first = recordIncident(app, failure)!;
  vi.advanceTimersByTime(9 * 60_000);
  expect(recordIncident(app, { ...failure, message: "failed request 987654321" })).toMatchObject({ id: first.id, count: 2, firstAt: first.firstAt });
  recordIncident(app, { ...failure, area: "host" });
  recordIncident(app, { ...failure, code: "other" });
  vi.advanceTimersByTime(11 * 60_000);
  expect(recordIncident(app, failure)?.id).not.toBe(first.id);
  expect(listIncidents(app, incidentQuery.parse({ area: "tool", limit: 2 }))).toHaveLength(2);
  expect(listIncidents(app, incidentQuery.parse({ since: new Date().toISOString() }))).toHaveLength(1);
});
it("keeps at most twenty thousand rows and expires rows after thirty days", () => {
  const past = new Date(Date.now() - 31 * 86400_000).toISOString();
  tx(app.db, () => {
    const insert = app.db.prepare("insert into incidents(id,area,code,severity,message,fingerprint,first_at,last_at) values(?,'host','test','warn','test',?,?,?)");
    for (let i = 0; i < INCIDENT_LIMIT; i++) insert.run(String(i), String(i), past, past);
  });
  recordIncident(app, failure);
  expect(one<{ n: number }>(app.db, "select count(*) n from incidents")?.n).toBe(INCIDENT_LIMIT);
  cleanupIncidents(app);
  expect(all(app.db, "select id from incidents")).toHaveLength(1);
});
it("does not throw when recording fails or install handlers in tests", () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  run(app.db, "drop table incidents");
  expect(() => recordIncident(app, failure)).not.toThrow();
  expect(errors).toHaveBeenCalledTimes(1);
  const count = process.listenerCount("uncaughtExceptionMonitor");
  installIncidentHandlers(app);
  expect(process.listenerCount("uncaughtExceptionMonitor")).toBe(count);
});
it("cleans paths, tokens and identifiers in the shared error signature", () => {
  const text = troubleSignature("failed /home/example/file sk-FAKE_TOKEN_MARKER_abcdefgh 123456789 abcdef1234567890");
  expect(text).not.toContain("example");
  expect(text).not.toContain("TOKEN_MARKER");
  expect(text).not.toContain("123456789");
});
it.each(["setImmediate(() => { throw new Error('fixture uncaught'); })", "Promise.reject(new Error('fixture rejection'))"])("records process failures without changing exit: %s", (failure) => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "production" }; delete env.VITEST;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { App } from './src/core/app.ts';
    import { installIncidentHandlers } from './src/kernel/base/diagnostics/incidents.ts';
    const app = App.open(process.env.INCIDENT_TEST_HOME);
    installIncidentHandlers(app);
    ${failure};
  `], { cwd: root, env: { ...env, INCIDENT_TEST_HOME: app.home }, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(1);
  expect(all(app.db, "select area,code,severity from incidents")).toEqual([{
    area: "host", code: failure.startsWith("setImmediate") ? "uncaught" : "unhandled-rejection", severity: failure.startsWith("setImmediate") ? "fatal" : "error",
  }]);
});
