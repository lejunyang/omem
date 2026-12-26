import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sqliteOnly, testApp } from "../../helpers.ts";
import { createUser, personalSpaceId } from "../../../src/core/users.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { all, dbRead, one, run, tx, stmt } from "../../../src/core/db.ts";
import { cleanupIncidents, INCIDENT_LIMIT, incidentQuery, installIncidentHandlers, listIncidents, recordIncident } from "../../../src/kernel/base/diagnostics/incidents.ts";
import { troubleSignature } from "../../../src/kernel/base/diagnostics/incident-text.ts";
let app: Awaited<ReturnType<typeof testApp>>;
beforeEach(async () => { app = await testApp(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); app.db.close(); });
const failure = { area: "tool" as const, code: "failed", severity: "error" as const, message: "failed request 123456789" };
it("merges cleaned fingerprints within ten minutes and separates areas, codes and windows", async () => {
  vi.useFakeTimers();
  const first = (await recordIncident(app, failure))!;
  await vi.advanceTimersByTimeAsync(9 * 60_000);
  expect(await recordIncident(app, { ...failure, message: "failed request 987654321" })).toMatchObject({ id: first.id, count: 2, firstAt: first.firstAt });
  await recordIncident(app, { ...failure, area: "host" });
  await recordIncident(app, { ...failure, code: "other" });
  await vi.advanceTimersByTimeAsync(11 * 60_000);
  expect((await recordIncident(app, failure))?.id).not.toBe(first.id);
  expect(await listIncidents(app, incidentQuery.parse({ area: "tool", limit: 2 }), "owner")).toHaveLength(2);
  expect(await listIncidents(app, incidentQuery.parse({ since: new Date().toISOString() }), "owner")).toHaveLength(1);
});
it("recorded while only reading, it neither starts the reader over nor waits in its way", async () => {
  const said = vi.spyOn(console, "error").mockImplementation(() => {});
  let times = 0;
  const seen = await dbRead(async () => { times++; return recordIncident(app, failure); });
  expect([times, seen?.count, said.mock.calls]).toEqual([1, 1, []]);
  expect(await one(app.db, "select count(*) n from incidents")).toEqual({ n: 1 });
});
it("同类故障按原运行分别统计，筛选权限后再取最近一条", async () => {
  const userId = (await createUser(app, { id: "reader", name: "小林" })).id;
  const spaceId = personalSpaceId(userId);
  const own = await createRun(app, { userId: "owner", kind: "ask", title: "自用任务", spaceId: "personal", input: { spaces: ["personal"] } });
  const other = await createRun(app, { userId, kind: "ask", title: "个人任务", spaceId });
  const visible = (await recordIncident(app, { ...failure, message: "自用报错", fingerprint: "same", runId: own.id }))!;
  await recordIncident(app, { ...failure, message: "成员报错", fingerprint: "same", runId: other.id });
  await recordIncident(app, { ...failure, message: "空间报错", spaceId });
  await run(app.db, "update incidents set last_at=? where id=?", new Date(Date.now() - 10_000).toISOString(), visible.id);
  app.config.members.ownerSeesPersonal = false;
  expect(await listIncidents(app, { area: "tool", limit: 1 }, "owner")).toMatchObject([{ message: "自用报错", count: 1 }]);
  expect((await listIncidents(app, { area: "tool", limit: 10 }, "reader")).map(r => r.message).sort()).toEqual(["成员报错", "空间报错"].sort());
  app.config.members.ownerSeesPersonal = true;
  expect(await listIncidents(app, { area: "tool", limit: 10 }, "owner")).toHaveLength(3);
});

it("keeps at most twenty thousand rows and expires rows after ninety days", async () => {
  const past = new Date(Date.now() - 91 * 86400_000).toISOString();
  await tx(app.db, async () => {
    const insert = stmt(app.db, "insert into incidents(id,area,code,severity,message,fingerprint,first_at,last_at) values(?,'host','test','warn','test',?,?,?)");
    for (let i = 0; i < INCIDENT_LIMIT; i++) await insert.run(String(i), String(i), past, past);
  });
  await recordIncident(app, failure);
  expect((await one<{ n: number }>(app.db, "select count(*) n from incidents"))?.n).toBe(INCIDENT_LIMIT);
  await run(app.db, "update incidents set last_at=? where id='7'", new Date(Date.now() - 80 * 86400_000).toISOString());
  await cleanupIncidents(app);
  expect(await all(app.db, "select id from incidents")).toHaveLength(2);
});
it("does not throw when recording fails or install handlers in tests", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  await run(app.db, "drop table incidents");
  await expect((() => recordIncident(app, failure))()).resolves.not.toThrow();
  expect(errors).toHaveBeenCalledTimes(1);
  const count = process.listenerCount("uncaughtException");
  installIncidentHandlers(app);
  expect(process.listenerCount("uncaughtException")).toBe(count);
});
it("cleans paths, tokens and identifiers in the shared error signature", () => {
  const text = troubleSignature("failed /home/example/file sk-FAKE_TOKEN_MARKER_abcdefgh 123456789 abcdef1234567890");
  expect(text).not.toContain("example");
  expect(text).not.toContain("TOKEN_MARKER");
  expect(text).not.toContain("123456789");
});
it.each(["setImmediate(() => { throw new Error('fixture uncaught'); })", "Promise.reject(new Error('fixture rejection'))"])("records process failures without changing exit: %s", async (failure) => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "production" }; delete env.VITEST;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { App } from './src/core/app.ts';
    import { installIncidentHandlers } from './src/kernel/base/diagnostics/incidents.ts';
    const app = await App.open(process.env.INCIDENT_TEST_HOME);
    installIncidentHandlers(app);
    ${failure};
  `], { cwd: root, env: { ...env, INCIDENT_TEST_HOME: app.home }, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(1);
  expect(await all(app.db, "select area,code,severity from incidents")).toEqual([{
    area: "host", code: failure.startsWith("setImmediate") ? "uncaught" : "unhandled-rejection", severity: failure.startsWith("setImmediate") ? "fatal" : "error",
  }]);
});
it.skipIf(sqliteOnly("两个连接抢同一把写锁，只有 SQLite 文件会这样"))("a write the database is too busy to take loses that step, not the service", () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "production" }; delete env.VITEST;
  // A second connection holds the write lock while a timer writes; the process has to outlive the error it throws.
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { DatabaseSync } from 'node:sqlite';
    import { join } from 'node:path';
    import { App } from './src/core/app.ts';
    import { run } from './src/core/db.ts';
    import { installIncidentHandlers } from './src/kernel/base/diagnostics/incidents.ts';
    const app = await App.open(process.env.INCIDENT_TEST_HOME);
    installIncidentHandlers(app);
    app.db.exec('pragma busy_timeout = 20');
    const other = new DatabaseSync(join(app.home, 'omem.db'));
    other.exec('begin immediate');
    setTimeout(() => run(app.db, "insert into kv(key,value) values('a','1')"), 0);
    setTimeout(() => { other.exec('rollback'); console.log('still here'); process.exit(0); }, 300);
  `], { cwd: root, env: { ...env, INCIDENT_TEST_HOME: app.home }, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("still here");
  expect(result.stderr).toContain("服务继续");
});
