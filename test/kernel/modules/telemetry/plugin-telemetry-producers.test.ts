import { resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { testApp } from "../../../helpers.ts";
import { all, one, run, dbLater, dbBegun } from "../../../../src/core/db.ts";
import { createRun, runUser, addRunEvent, flushRunText } from "../../../../src/kernel/agent/run/runs.ts";
import { runAcp } from "../../../../src/kernel/agent/acp/run-acp.ts";
import { agentProfileSchema } from "../../../../src/core/config.ts";
import { manifestSchema } from "../../../../src/kernel/modules/plugins/registry.ts";
import { registerProcessHooks } from "../../../../src/kernel/modules/plugins/hooks/process-hooks.ts";
import { telemetryGrant } from "../../../../src/kernel/modules/plugins/telemetry/telemetry-schema.ts";
import { emitTelemetry, flushTelemetry } from "../../../../src/kernel/modules/plugins/telemetry/telemetry.ts";
import { deliverPluginEvents } from "../../../../src/kernel/modules/plugins/hooks/event-delivery.ts";
import { telemetryDomains, type TelemetryEventV1, type TelemetryLevel } from "../../../../packages/plugin-sdk/telemetry.ts";
import { notify } from "../../../../src/kernel/asks/notify.ts";
import { createAsk, answerAsk } from "../../../../src/kernel/asks/asks.ts";
import { audit } from "../../../../src/kernel/identity/permissions.ts";
import { createThread, addMessage } from "../../../../src/kernel/agent/session/threads.ts";
import { noteToolBug, resetToolBugsForTests } from "../../../../src/kernel/base/diagnostics/tool-bugs.ts";
import { reportTrouble } from "../../../../src/kernel/agent/run/run-trouble.ts";
import { markOutOfQuota, noteFailure } from "../../../../src/kernel/agent/backends/capacity.ts";
import { applyVerdicts, startHealth } from "../../../../src/kernel/base/diagnostics/health.ts";
import { traceSearch, searchStage, searchPhases } from "../../../../src/context/search/trace.ts";
import { registerScheduleKind, catchUpSchedules } from "../../../../src/kernel/runs/scheduler.ts";

let app: Awaited<ReturnType<typeof testApp>>;
let undo: (() => void)[];
beforeEach(async () => { app = await testApp(); undo = []; });
afterEach(() => { undo.splice(0).reverse().forEach(f => f()); resetToolBugsForTests(); vi.useRealTimers(); vi.restoreAllMocks(); app.db.close(); });
function subscribe(level: TelemetryLevel = "content") {
  const seen: TelemetryEventV1[] = [];
  const manifest = manifestSchema.parse({ id: "probe", name: "探针", permissions: { telemetry: { events: telemetryDomains, level: "content", content: ["session", "tool-io", "messages"], members: true } } });
  app.config.plugins.telemetry.probe = telemetryGrant.parse({ enabled: true, service: true, spaces: ["personal"], level, content: ["session", "tool-io", "messages"], members: true });
  registerProcessHooks(manifest, undo).telemetry({ id: "export", events: telemetryDomains.map(d => `${d}.*` as const), handle: async (_, events) => { seen.push(...events); } });
  return seen;
}
const profile = () => agentProfileSchema.parse({ id: "fake", transport: "acp", command: process.execPath, args: [resolve("test/fake-acp-agent.ts")], env: { FAKE_MODE: "telemetry" } });
async function drain() { for (let i = 0; i < 8; i++) await deliverPluginEvents(app); await flushTelemetry(app); }
it.each(["metrics", "meta", "content"] as const)("fake ACP producers preserve trace, aggregate and clip %s", async level => {
  const seen = subscribe(level);
  const parent = await createRun(app, { kind: "agent", spaceId: "personal", title: "TITLE_MARKER", userId: "member" });
  const child = await createRun(app, { userId: await runUser(app, parent.id), kind: "agent", spaceId: "personal", title: "TITLE_MARKER", parentId: parent.id });
  await run(app.db, "update runs set status='running',started_at=?,ai=? where id=?", new Date().toISOString(), JSON.stringify({ profile: "fake", model: "demo" }), child.id);
  await app.emit({ type: "run", runId: child.id, status: "running" });
  await runAcp(profile(), { cwd: app.home, app, runId: child.id, prompt: "PROMPT_MARKER", system: "SYSTEM_MARKER" }, e => dbLater(() => addRunEvent(app, child.id, e.type, e)));
  await addRunEvent(app, child.id, "usage", { used: 10, size: 100 });
  await addRunEvent(app, child.id, "usage", { used: 20, size: 100 });
  await addRunEvent(app, child.id, "status", { text: "切换", failover: { from: "fake", to: "fallback", why: "FAILOVER_MARKER", belowFloor: "FLOOR_MARKER", inScope: true } });
  await addRunEvent(app, child.id, "tool", { id: "word-title", title: "TITLE_MARKER", kind: "read", status: "completed" });
  await addRunEvent(app, child.id, "queue", { queued: true, position: 1 });
  await addRunEvent(app, child.id, "queue", { queued: false });
  await flushRunText(app, child.id);
  // A finished summary never needs the event history, even when that history is no longer available.
  await run(app.db, "delete from run_events where run_id=?", child.id);
  await run(app.db, "update runs set status='done',finished_at=? where id=?", new Date().toISOString(), child.id);
  await app.emit({ type: "run", runId: child.id, status: "done" });
  await drain();
  const finished = seen.find(e => e.type === "run.finished")!;
  expect(finished.trace).toEqual({ traceId: parent.id, spanId: child.id, parentId: parent.id });
  expect(finished.actor?.kind).toBe("member");
  expect(finished.data).toMatchObject({ status: "done", tools: 2, usage: { samples: 2, contextUsed: 20, contextSize: 100 } });
  expect(seen.find(e => e.type === "tool.called")?.trace).toEqual({ traceId: parent.id, spanId: expect.stringMatching(new RegExp(`^${child.id}:.*:tele-tool$`)), parentId: child.id });
  expect(seen.some(e => e.type === "usage.recorded")).toBe(true);
  expect(seen.some(e => e.type === "run.failover")).toBe(true);
  const output = JSON.stringify(seen);
  if (level === "metrics") expect(output).not.toMatch(/TITLE_MARKER|PROMPT_MARKER|TEXT_MARKER|THOUGHT_MARKER|ARGUMENT_MARKER|OUTPUT_MARKER|FAILOVER_MARKER|FLOOR_MARKER/);
  expect(seen.find(e => e.type === "run.failover")?.data.belowFloor).toBe(true);
  if (level === "meta") { expect(output).toContain("TITLE_MARKER"); expect(output).not.toMatch(/PROMPT_MARKER|TEXT_MARKER|THOUGHT_MARKER|ARGUMENT_MARKER|OUTPUT_MARKER/); }
  if (level === "content") for (const marker of ["PROMPT_MARKER", "TEXT_MARKER", "THOUGHT_MARKER", "ARGUMENT_MARKER", "OUTPUT_MARKER"]) expect(output).toContain(marker);
});
it("captures notifications, asks, audit and conversation messages at their common entries", async () => {
  const seen = subscribe();
  const thread = await createThread(app, { spaceId: "personal", channel: "web", userId: "member" });
  const r = await createRun(app, { kind: "agent", spaceId: "personal", title: "TITLE_MARKER", userId: "member" });
  await addMessage(app, thread.id, "user", "MESSAGE_MARKER");
  await notify(app, { title: "TITLE_MARKER", body: "BODY_MARKER", runId: r.id, userId: "member" });
  const ask = await createAsk(app, { runId: r.id, question: "TITLE_MARKER", userId: "member", context: { notificationOnly: true } });
  await answerAsk(app, ask.id, { text: "ANSWER_MARKER", by: "member", viaMessage: true });
  await audit(app, "member", "example.change", "TARGET_MARKER", { prompt: "BODY_MARKER" });
  await drain();
  for (const type of ["notify.sent", "ask.opened", "ask.answered", "audit.recorded", "content.message"]) expect(seen.some(e => e.type === type), type).toBe(true);
  expect(seen.find(e => e.type === "content.message")?.actor?.kind).toBe("member");
  expect(JSON.stringify(seen)).not.toMatch(/BODY_MARKER|ANSWER_MARKER/);
});
it("records tool, sandbox, command, backend and run failures, retaining original reporting", async () => {
  const seen = subscribe(); vi.spyOn(console, "error").mockImplementation(() => {});
  const r = await createRun(app, { kind: "agent", spaceId: "personal", title: "故障", userId: "member" });
  await noteToolBug(app, "search", new TypeError("fixture"), r.id);
  await reportTrouble(app, r.id, { area: "sandbox", signature: "FINGERPRINT_MARKER /home/example/secret", line: "Read-only file system" });
  await reportTrouble(app, r.id, { area: "missing-tool", signature: "fixture-command", line: "not found" });
  await noteFailure(app, profile(), "crash", "crashed"); await markOutOfQuota(app, profile(), "quota exhausted");
  await run(app.db, "update runs set status='failed',error='fixture' where id=?", r.id);
  await app.emit({ type: "run", runId: r.id, status: "failed" });
  const rows = await all<{ area: string; user_id: string | null }>(app.db, "select area,user_id from incidents");
  expect(rows.map(r => r.area)).toEqual(["tool", "sandbox", "command", "backend", "backend", "run"]);
  expect(rows.filter(r => ["tool", "sandbox", "command", "run"].includes(r.area)).every(r => r.user_id === "member")).toBe(true);
  await drain();
  expect(JSON.stringify(seen)).not.toContain("FINGERPRINT_MARKER");
  expect(seen.find(e => e.type === "error.sandbox")?.data.fingerprint).toMatch(/^[a-f0-9]{64}$/);
});
it("health windows emit samples and alert transitions once", async () => {
  const seen = subscribe(); vi.useFakeTimers();
  const stop = await startHealth(app); undo.push(stop);
  await vi.advanceTimersByTimeAsync(5 * 60_000);
  await applyVerdicts(app, [{ kind: "loop", bad: true, title: "卡顿", body: "卡顿持续" }], 1);
  await applyVerdicts(app, [{ kind: "loop", bad: true, title: "卡顿", body: "卡顿持续" }], 1);
  await applyVerdicts(app, [{ kind: "loop", bad: false, title: "卡顿", body: "" }], 1);
  await drain();
  expect(seen.filter(e => e.type === "health.alert.opened")).toHaveLength(1);
  expect(seen.filter(e => e.type === "health.alert.closed")).toHaveLength(1);
  expect(seen.some(e => e.type === "health.sample")).toBe(true);
  expect(await one(app.db, "select id from incidents where code='health-loop'")).toBeTruthy();
});
it("records failed search stages, worker phases and synchronous or async scheduled jobs", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await expect(traceSearch(app, "fixture", ["personal"], () => searchStage("lexical", async () => { throw Error("fixture"); }))).rejects.toThrow("fixture");
  await traceSearch(app, "fixture", ["personal"], async () => searchPhases({ vector: { ms: 2, status: "timeout" } }));
  expect(await all(app.db, "select id from incidents where area='search'")).toHaveLength(2);
  app.config.timezone = "UTC";
  for (const kind of ["fixture-sync", "fixture-async"]) {
    registerScheduleKind(kind, kind.endsWith("-sync") ? () => { throw Error(kind); } : async () => { throw Error(kind); });
    await run(app.db, "insert into schedules(id,kind,cron,enabled,last_run_at) values(?,?,?,1,?)", kind, kind, "0 12 * * *", "2026-12-04T12:00:00Z");
  }
  expect(await catchUpSchedules(app, new Date("2026-12-05T12:40:00Z"))).toHaveLength(2);
  await Promise.resolve(); await Promise.resolve();
  expect(await all(app.db, "select id from incidents where area='scheduler'")).toHaveLength(2);
});
it("a subscription paused after six failures records one incident", async () => {
  const manifest = manifestSchema.parse({ id: "broken", name: "故障探针", permissions: { telemetry: { events: ["run"] } } });
  app.config.plugins.telemetry.broken = telemetryGrant.parse({ enabled: true, service: true });
  registerProcessHooks(manifest, undo).telemetry({ id: "export", events: ["run.*"], handle: async () => { throw Error("fixture"); } });
  emitTelemetry(app, "run.started", { fields: { metrics: {} } }); await dbBegun();
  for (let i = 0; i < 6; i++) { await run(app.db, "update plugin_deliveries set due=0"); await deliverPluginEvents(app); }
  expect(await one(app.db, "select count from incidents where code='delivery-paused'")).toEqual({ count: 1 });
});
it("unsubscribed addRunEvent does not query telemetry lineage or construct metadata", async () => {
  const r = await createRun(app, { userId: "owner", kind: "agent", spaceId: "personal", title: "fixture" });
  const prepare = vi.spyOn(app.db, "prepare");
  await addRunEvent(app, r.id, "usage", { used: 1, size: 2 });
  expect(prepare.mock.calls.some(([sql]) => /lineage|select kind,title/.test(sql))).toBe(false);
});
