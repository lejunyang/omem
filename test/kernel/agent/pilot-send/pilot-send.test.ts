import { linkSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { all, exec, one, openSqliteFile, type Db } from "../../../../src/core/db.ts";
import { setKey } from "../../../../src/kernel/agent/ai/ai-keys.ts";
import { AI_MINUTE, aiRateLimit } from "../../../../src/kernel/agent/ai/ai-rate-limit.ts";
import { decisionPilotRegistry } from "../../../../src/kernel/agent/ai/pilot-registry.ts";
import { DECISION_PILOT_SCHEMA } from "../../../../src/kernel/agent/ai/pilot-registry-schema.ts";
import { createDecisionPilot, DecisionPilotDenied, type PilotHostPacket } from "../../../../src/kernel/agent/ai/pilot-send.ts";
import { DECISION_PILOT_SEND_SCHEMA } from "../../../../src/kernel/agent/ai/pilot-send-schema.ts";
import { decide, decideRegisteredArk, resetDecisionCooldownForTests, setDecisionTransportForTests } from "../../../../src/kernel/asks/decision.ts";
import { stopDecisionSendQueue } from "../../../../src/kernel/base/diagnostics/decision-send-queue.ts";
import { inspectDriver } from "../../../../src/kernel/db/sql-driver/dependencies.ts";
import { findPostgres, startPostgres, type PgCluster } from "../../../../scripts/sql-pg-check.ts";
import { sqliteTestApp } from "../../../helpers.ts";
import { openTarget, type Target } from "../budget-persistence/process.ts";

const tools = findPostgres(), installation = process.env.OMEM_SQL_DRIVER_DIR;
const pgReady = !!tools && !!installation && process.getuid?.() !== 0 && inspectDriver(installation).ready;
if (process.env.OMEM_A6_REQUIRE_POSTGRES === "1" && !pgReady) throw new Error("缺少隔离 PostgreSQL 工具或驱动");
const entry = { id: "scheduled-heartbeat-prefilter" };
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const window = (base: number) => ({ id: "fixture-window", from: base - 1000, until: base + 240_000 });
const q = { type: "yesno" as const, instructions: "fixture-decision-question" };
const decisionOk = () => Response.json({ answers: { q: { type: "noul", noul: .9 } } });
const caps = { instance: 5, account: 5, payer: 5, root: 5 };

for (const backend of ["sqlite", "postgres"] as const) describe.skipIf(backend === "postgres" && !pgReady)(`registered Ark pilot ${backend}`, () => {
  let dir: string, target: Target, db: Db, cluster: PgCluster | undefined, app: ReturnType<typeof sqliteTestApp>;
  const refs = new Map<string, PilotHostPacket>();
  const registry = () => decisionPilotRegistry(db, entry);
  const pilot = (connection = db) => createDecisionPilot(connection, entry, ref => refs.get(ref.invocationId) ?? null);
  const count = () => one<{ n: number }>(db, "select count(*) as n from decision_pilot_claims")!.n;
  const used = () => all<{ used: number }>(db, "select used from decision_pilot_balances").map(row => row.used).sort();
  const debit = () => used().reduce((a, b) => a + b, 0);
  const planId = id(2), approvalId = id(9), instanceId = id(1);
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "a6-"));
    if (backend === "postgres") {
      cluster = await startPostgres(tools!, { settings: ["fsync = on", "synchronous_commit = on", "max_connections = 12"] });
      target = { backend, dir: installation!, connection: cluster.connection };
    } else target = { backend, path: join(dir, "fixture.db") };
    db = openTarget(target);
    if (backend === "sqlite") exec(db, "pragma journal_mode=wal;");
    exec(db, DECISION_PILOT_SCHEMA + DECISION_PILOT_SEND_SCHEMA);
  }, 60000);
  beforeEach(() => {
    exec(db, "delete from decision_pilot_claims; delete from decision_pilot_balances; delete from decision_pilot_roots; delete from decision_pilot_approvals; delete from decision_pilot_bindings;");
    refs.clear(); app = sqliteTestApp();
  });
  afterEach(async () => {
    vi.useRealTimers(); resetDecisionCooldownForTests(); setDecisionTransportForTests(null);
    if (app) { await stopDecisionSendQueue(app); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
  });
  afterAll(() => {
    try { db?.close(); } finally { try { cluster?.stop(); } finally { if (dir) rmSync(dir, { recursive: true, force: true }); } }
  }, 30000);

  function register(occurrence = 16, withApproval = true) {
    const now = Date.now(), r = registry();
    if (withApproval) {
      expect(r.installBinding({ instanceId, bindingId: planId, connectionKind: "instance-provider-key", connectionRef: id(3),
        connectionVersion: id(4), routeRef: id(5), routeVersion: id(6), issuer: "ark", quotaKind: "project", quotaAccountRef: id(7),
        accountProofRef: id(8), until: now + 240_000 })).toBe(true);
      expect(r.installApproval({ instanceId, bindingId: planId, approvalId, payerRef: id(10), beneficiaryRef: id(11), senderRef: id(12),
        resourceRef: id(13), scopeGrantRef: id(14), fundingProofRef: id(15), until: now + 230_000 })).toBe(true);
    }
    const found = r.register({ instanceId, bindingId: planId, approvalId, occurrenceRef: id(occurrence), deadline: now + 200_000 });
    if (!("rootId" in found)) throw new Error(found.state);
    const ref = { instanceId: found.instanceId, rootId: found.rootId, invocationId: found.invocationId };
    const bucket = window(now);
    const p: PilotHostPacket = { evidence: r.read(ref)!, validUntil: now + 170_000, sendWindow: "allowed",
      policyVersion: "fixture-approved-policy", windows: { payer: bucket, account: bucket, instance: bucket },
      provider: { id: "fixture-pilot", name: "", kind: "ark", baseUrl: "https://ark.example.invalid/api/v3", backends: [] },
      model: "ep-fixture-approved", key: "fixture-only-approved-key", material: { text: "fixture-only-approved-content" }, question: q };
    refs.set(ref.invocationId, p);
    return { ref, p };
  }
  function denyAtHost(p: PilotHostPacket, patch: Partial<PilotHostPacket>) {
    refs.set(p.evidence.invocationId, { ...p, ...patch });
  }

  it("uses actual bound route, payload and credential once for concurrent stable calls; committed accounting precedes I/O", async () => {
    const { ref } = register(), control = pilot();
    expect(control.provision(ref, caps)).toBe(true);
    const network = vi.fn(async (url: string, init: RequestInit) => {
      const reader = openTarget(target);
      try {
        expect(one(reader, "select phase from decision_pilot_claims")).toMatchObject({ phase: "may-have-started" });
        expect(all(reader, "select used from decision_pilot_balances")).toEqual(Array(4).fill({ used: 1 }));
      } finally { reader.close(); }
      expect(url).toBe("https://ark.example.invalid/api/v1/systemone");
      expect(init.redirect).toBe("error");
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer fixture-only-approved-key");
      expect(JSON.parse(String(init.body))).toMatchObject({ model: "ep-fixture-approved", state: { text: "fixture-only-approved-content" } });
      return decisionOk();
    });
    setDecisionTransportForTests(network);
    const alternate = openTarget(target);
    try {
      const settled = await Promise.allSettled([decideRegisteredArk(app, control, ref), decideRegisteredArk(app, pilot(alternate), ref)]);
      expect(settled.filter(row => row.status === "fulfilled")).toHaveLength(1);
      expect(settled.filter(row => row.status === "rejected")).toMatchObject([{ reason: expect.any(DecisionPilotDenied) }]);
    } finally { alternate.close(); }
    expect(network).toHaveBeenCalledTimes(1);
    expect(used()).toEqual([1, 1, 1, 1]);
    expect(JSON.stringify(all(db, "select binding from decision_pilot_claims"))).not.toMatch(/fixture-only-approved-(key|content)|fixture-decision-question/);
  });

  it("no scope/payer reuse across callers, no claim with missing buckets or an unproved provider", async () => {
    const { ref, p } = register(), controller = pilot();
    const network = vi.fn(async () => decisionOk());
    setDecisionTransportForTests(network);
    await expect(decideRegisteredArk(app, pilot(app.db), ref)).rejects.toBeInstanceOf(DecisionPilotDenied);
    await expect(decideRegisteredArk(app, controller, ref)).rejects.toBeInstanceOf(DecisionPilotDenied);
    expect(count()).toBe(0);
    expect(controller.provision(ref, caps)).toBe(true);
    denyAtHost(p, { evidence: { ...p.evidence, payerRef: id(99), beneficiaryRef: id(98) } });
    await expect(decideRegisteredArk(app, controller, ref)).rejects.toBeInstanceOf(DecisionPilotDenied);
    denyAtHost(p, { provider: { ...p.provider, kind: "openai" } });
    await expect(decideRegisteredArk(app, controller, ref)).rejects.toBeInstanceOf(DecisionPilotDenied);
    expect(network).not.toHaveBeenCalled();
    expect(debit()).toBe(0);
  });

  it("checks actual database separation instead of treating another handle as another database", async () => {
    const { ref } = register(), controller = pilot();
    const same = openTarget(target);
    try { expect(() => controller.prepare({ db: same }, ref)).toThrow(DecisionPilotDenied); }
    finally { same.close(); }
    if (target.backend === "postgres") {
      await cluster!.psql("create database pilot_application_fixture;", true);
      const separate = openTarget({ ...target, connection: { ...target.connection, database: "pilot_application_fixture" } });
      try { expect(controller.prepare({ db: separate }, ref)).toMatchObject({ url: "https://ark.example.invalid/api/v1/systemone" }); }
      finally { separate.close(); }
    } else {
      const path = join(dir, "fixture-hardlink.db");
      linkSync(target.path, path);
      const alias = openSqliteFile(path);
      try { expect(() => controller.prepare({ db: alias }, ref)).toThrow(DecisionPilotDenied); }
      finally { alias.close(); }
    }
    expect(count()).toBe(0); expect(debit()).toBe(0);
  });

  it.each(["revoke", "stop", "remap-credential", "changed-material", "closed-window"] as const)
  ("rechecks queued authority (%s) without claiming or asking the legacy route", async reason => {
    vi.useFakeTimers();
    const { ref, p: original } = register(), controller = pilot();
    const p = { ...original, provider: { ...original.provider, limits: { rpm: 1 } } };
    refs.set(ref.invocationId, p);
    expect(controller.provision(ref, caps)).toBe(true);
    const account = controller.prepare(app, ref).registeredAccount;
    const queue = aiRateLimit(app, p.provider, p.model, account)!;
    await queue.acquire(10, { signal: new AbortController().signal });
    await vi.advanceTimersByTimeAsync(AI_MINUTE - 5000);
    const network = vi.fn(async () => decisionOk());
    setDecisionTransportForTests(network);
    const pending = expect(decideRegisteredArk(app, controller, ref)).rejects.toBeInstanceOf(DecisionPilotDenied);
    await vi.advanceTimersByTimeAsync(20);
    expect(queue.snapshot(Date.now()).queued).toBe(1);
    expect(count()).toBe(0);
    if (reason === "revoke") expect(registry().revoke("approval", { instanceId, id: approvalId, generation: 1 })).toBe(true);
    else if (reason === "stop") controller.stop();
    else if (reason === "remap-credential") denyAtHost(p, { key: "fixture-unapproved-rotation" });
    else if (reason === "changed-material") denyAtHost(p, { material: "fixture-not-the-approved-packet" });
    else denyAtHost(p, { sendWindow: "blocked" });
    await vi.advanceTimersByTimeAsync(5050);
    await pending;
    expect(network).not.toHaveBeenCalled();
    expect(count()).toBe(0); expect(debit()).toBe(0);
  });

  it("the same provider alias and model cannot consume or replace the legacy minute queue", async () => {
    const { ref, p: original } = register(), controller = pilot();
    const p = { ...original, provider: { ...original.provider, limits: { rpm: 2 } } };
    refs.set(ref.invocationId, p);
    expect(controller.provision(ref, caps)).toBe(true);
    const old = { ...p.provider, limits: { rpm: 1 } };
    const legacyQueue = aiRateLimit(app, old, p.model)!;
    await legacyQueue.acquire(10, { signal: new AbortController().signal });
    const network = vi.fn(async () => decisionOk());
    setDecisionTransportForTests(network);
    await expect(decideRegisteredArk(app, controller, ref)).resolves.toMatchObject({ choice: "yes" });
    expect(legacyQueue.snapshot(Date.now())).toMatchObject({ rpm: 1, requests: 1, queued: 0 });
    expect(network).toHaveBeenCalledTimes(1);
    expect(count()).toBe(1); expect(debit()).toBe(4);
  });

  it("withholds a send when time crosses the approved window at commit and does not release its armed receipt", async () => {
    const { ref, p } = register();
    const controller = createDecisionPilot(db, entry, () => p, () => count() ? p.validUntil : Date.now());
    expect(controller.provision(ref, caps)).toBe(true);
    const network = vi.fn(async () => decisionOk());
    setDecisionTransportForTests(network);
    await expect(decideRegisteredArk(app, controller, ref)).rejects.toBeInstanceOf(DecisionPilotDenied);
    expect(network).not.toHaveBeenCalled();
    expect(count()).toBe(1); expect(debit()).toBe(4);
  });

  it.each(["429", "307", "unknown"] as const)("one send for %s even after caller restart, no internal minute retry/fallback", async outcome => {
    vi.useFakeTimers();
    const { ref, p: original } = register(), controller = pilot();
    refs.set(ref.invocationId, { ...original, provider: { ...original.provider, limits: { rpm: 4 } } });
    expect(controller.provision(ref, caps)).toBe(true);
    const network = vi.fn(async (_url: string, init: RequestInit) => {
      expect(init.redirect).toBe("error");
      if (outcome === "unknown") throw new Error("fixture disconnected after entry");
      if (outcome === "307") return new Response(null, { status: 307, headers: { location: "https://fallback.example.invalid/" } });
      return Response.json({ error: { code: "ModelAccountRpmRateLimitExceeded" } }, { status: 429 });
    });
    setDecisionTransportForTests(network);
    const first = expect(decideRegisteredArk(app, controller, ref)).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(20);
    await first;
    await vi.advanceTimersByTimeAsync(AI_MINUTE + 100);
    const other = openTarget(target);
    try { await expect(decideRegisteredArk(app, pilot(other), ref)).rejects.toBeInstanceOf(DecisionPilotDenied); }
    finally { other.close(); }
    expect(network).toHaveBeenCalledTimes(1);
    expect(count()).toBe(1); expect(debit()).toBe(4);
  });

  it("shares the canonically attested account bucket across roots and follows the existing path when not opting in", async () => {
    vi.useFakeTimers();
    const a = register().ref, b = register(17, false).ref, controller = pilot();
    expect(controller.provision(a, { ...caps, account: 1 })).toBe(true);
    expect(controller.provision(b, { ...caps, account: 1 })).toBe(true);
    const wire = vi.fn(async () => decisionOk());
    setDecisionTransportForTests(wire);
    const results = await Promise.allSettled([decideRegisteredArk(app, controller, a), decideRegisteredArk(app, controller, b)]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(wire).toHaveBeenCalledTimes(1); expect(used()).toEqual([0, 1, 1, 1, 1]);
    controller.stop();
    const legacy = { id: "fixture-legacy", name: "", kind: "openai" as const, baseUrl: "https://legacy.example.invalid/v1", backends: [] };
    setKey(app.home, legacy.id, "fixture-legacy-key");
    app.config.ai.providers = [legacy];
    app.config.ai.decision = { ...app.config.ai.decision, provider: legacy.id, model: "fixture-legacy-model" };
    const old = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe("https://legacy.example.invalid/v1/decisions");
      expect(init.redirect).toBeUndefined();
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer fixture-legacy-key");
      return Response.json({ answers: [{ name: "q", probability: .8 }] });
    });
    setDecisionTransportForTests(old);
    await expect(decide(app, "fixture-legacy-material", q)).resolves.toMatchObject({ choice: "yes" });
    expect(old).toHaveBeenCalledTimes(1); expect(count()).toBe(1); expect(debit()).toBe(4);
  });
});
