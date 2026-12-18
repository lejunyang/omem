import { fork } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { exec, one, type Db } from "../../../../src/core/db.ts";
import {
  decisionPilotRegistry, type PilotApprovalInput, type PilotBindingInput, type PilotReadInput, type PilotRootInput,
} from "../../../../src/kernel/agent/ai/pilot-registry.ts";
import { DECISION_PILOT_SCHEMA } from "../../../../src/kernel/agent/ai/pilot-registry-schema.ts";
import { inspectDriver } from "../../../../src/kernel/db/sql-driver/dependencies.ts";
import { findPostgres, startPostgres, type PgCluster } from "../../../../scripts/sql-pg-check.ts";
import { openTarget, type Target } from "../budget-persistence/process.ts";
import type { Operation, WorkerRequest } from "./worker.ts";

const tools = findPostgres(), installation = process.env.OMEM_SQL_DRIVER_DIR;
const pgReady = !!tools && !!installation && process.getuid?.() !== 0 && inspectDriver(installation).ready;
if (process.env.OMEM_A5_REQUIRE_POSTGRES === "1" && !pgReady) throw new Error("A5 要求实际运行 PostgreSQL，缺少临时库工具或已安装 SQL 驱动");
const worker = fileURLToPath(new URL("./worker.ts", import.meta.url));
const childEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  ["PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR", "LD_LIBRARY_PATH"].includes(key.toUpperCase()),
));
const entry = "scheduled-heartbeat-prefilter", anotherEntry = "declared-future-entry";
const at = 1798000000000; // Realistic millisecond magnitude, to verify bigint vs PostgreSQL integer.
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const binding: PilotBindingInput = {
  instanceId: id(1), bindingId: id(2), connectionKind: "instance-provider-key", connectionRef: id(3), connectionVersion: id(4), routeRef: id(5), routeVersion: id(6),
  issuer: "ark", quotaKind: "project", quotaAccountRef: id(7), accountProofRef: id(8), until: at + 5000,
};
const approval: PilotApprovalInput = {
  instanceId: binding.instanceId, bindingId: binding.bindingId, approvalId: id(9), payerRef: id(10), beneficiaryRef: id(11),
  senderRef: id(12), resourceRef: id(13), scopeGrantRef: id(14), fundingProofRef: id(15), until: at + 4000,
};
const root: PilotRootInput = {
  instanceId: binding.instanceId, bindingId: binding.bindingId, approvalId: approval.approvalId, occurrenceRef: id(16), deadline: at + 3000,
};
type Registry = ReturnType<typeof decisionPilotRegistry>;
const keys = (value: ReturnType<Registry["register"]>): PilotReadInput => {
  if (!("rootId" in value)) throw new Error(`unexpected fixture result: ${value.state}`);
  return { instanceId: value.instanceId, rootId: value.rootId, invocationId: value.invocationId };
};

for (const backend of ["sqlite", "postgres"] as const) describe.skipIf(backend === "postgres" && !pgReady)(`A5 ${backend} isolated registry`, () => {
  let dir: string, target: Target, db: Db, registry: Registry, cluster: PgCluster | undefined, current: number;
  const children = new Set<ReturnType<typeof launch>>();
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "a5-"));
    if (backend === "postgres") {
      cluster = await startPostgres(tools!, { settings: ["fsync = on", "synchronous_commit = on", "max_connections = 12"] });
      target = { backend, dir: installation!, connection: cluster.connection };
    } else target = { backend, path: join(dir, "fixture.db") };
    db = openTarget(target);
    if (backend === "sqlite") exec(db, "pragma journal_mode=wal;");
    exec(db, DECISION_PILOT_SCHEMA);
  }, 60000);
  beforeEach(() => {
    exec(db, "delete from decision_pilot_roots; delete from decision_pilot_approvals; delete from decision_pilot_bindings;");
    current = at;
    registry = decisionPilotRegistry(db, { id: entry }, () => current);
  });
  afterEach(async () => {
    for (const child of children) child.kill();
    await Promise.all([...children].map(c => c.done));
    children.clear();
  });
  afterAll(() => {
    try { db?.close(); } finally { try { cluster?.stop(); } finally { if (dir) rmSync(dir, { recursive: true, force: true }); } }
  }, 30000);

  function prepare() {
    expect(registry.installBinding(binding)).toBe(true);
    expect(registry.installApproval(approval)).toBe(true);
  }
  function launch(operation: Operation, hold?: boolean) {
    const control = mkdtempSync(join(dir, "w-"));
    const child = fork(worker, [], { execArgv: [], env: childEnv, stdio: ["ignore", "ignore", "pipe", "ipc"] });
    let settled = false, frame: { value?: unknown; error?: string } | undefined, stderr = "";
    child.stderr!.setEncoding("utf8").on("data", data => { stderr += data; });
    child.on("error", error => { stderr += error.message; });
    child.on("message", (msg: typeof frame) => { frame = msg; });
    const done = new Promise<number | null>(resolve => child.once("close", code => { settled = true; resolve(code); }));
    child.send({ target, entry, at: current, control, hold, operation } satisfies WorkerRequest, error => { if (error) stderr += error.message; });
    const handle = {
      pid: child.pid, done, kill: () => { if (!settled) child.kill("SIGKILL"); },
      release: (flag = "start") => writeFileSync(join(control, flag), ""),
      async wait(phase = "ready") {
        const max = Date.now() + 8000;
        while (!existsSync(join(control, phase))) {
          if (settled || Date.now() >= max) throw new Error(frame?.error ?? stderr);
          await delay(15);
        }
      },
      async result() {
        if (await done !== 0 || !frame || frame.error) throw new Error(frame?.error ?? stderr);
        return frame.value;
      },
    };
    children.add(handle);
    return handle;
  }

  it("is dormant, validates opaque refs and ties one host occurrence to one stable identity", () => {
    expect(registry.register(root)).toEqual({ state: "unknown" });
    expect(() => registry.installBinding({ ...binding, connectionRef: "fixture-raw-token" })).toThrow();
    const payload = { ...binding, token: "fixture-raw-token" };
    expect(() => registry.installBinding(payload)).toThrow();
    expect(() => registry.installBinding({ ...binding, connectionKind: "member-byok" } as unknown as PilotBindingInput)).toThrow();
    prepare();
    expect(registry.installBinding({ ...binding, connectionVersion: id(41) })).toBe(false);
    expect(registry.installApproval({ ...approval, payerRef: id(42) })).toBe(false);
    const first = registry.register(root);
    expect(first.state).toBe("registered");
    expect(registry.register(root)).toEqual({ ...first, state: "existing" });
    expect(registry.register({ ...root, deadline: root.deadline + 1 })).toEqual({ state: "conflict" });
    expect(registry.read(keys(first))).toMatchObject({
      ...keys(first), entry, rootGeneration: 1, bindingGeneration: 1, approvalGeneration: 1,
      connectionKind: binding.connectionKind, connectionRef: binding.connectionRef, connectionVersion: binding.connectionVersion, routeVersion: binding.routeVersion,
      quotaAccountRef: binding.quotaAccountRef, payerRef: approval.payerRef, senderRef: approval.senderRef,
      beneficiaryRef: approval.beneficiaryRef, scopeGrantRef: approval.scopeGrantRef,
    });
    expect(registry.read({ ...keys(first), invocationId: id(43) })).toBeNull();
    expect(registry.read({ ...keys(first), instanceId: id(44) })).toBeNull();
    const foreign = decisionPilotRegistry(db, { id: anotherEntry }, () => current);
    expect(foreign.register(root)).toEqual({ state: "unknown" });
    expect(foreign.read(keys(first))).toBeNull();
    expect(foreign.revoke("approval", { instanceId: approval.instanceId, id: approval.approvalId, generation: 1 })).toBe(false);
    expect(foreign.revoke("root", { instanceId: root.instanceId, id: keys(first).rootId, generation: 1 })).toBe(false);
    const otherApproval = id(45);
    expect(foreign.installApproval({ ...approval, approvalId: otherApproval, fundingProofRef: id(46) })).toBe(true);
    const other = foreign.register({ ...root, approvalId: otherApproval });
    expect(other.state).toBe("registered");
    expect(keys(other).invocationId).not.toBe(keys(first).invocationId);
  });

  it("retries cannot obtain a different payer, binding or root; old generations cannot resurrect after rotation", () => {
    prepare();
    const original = keys(registry.register(root));
    const revoke = { instanceId: binding.instanceId, id: binding.bindingId, generation: 1 };
    expect(registry.revoke("binding", { ...revoke, generation: 3 })).toBe(false);
    expect(registry.read(original)).not.toBeNull();
    expect(registry.revoke("binding", revoke)).toBe(true);
    expect(registry.revoke("binding", revoke)).toBe(false);
    expect(registry.read(original)).toBeNull();
    expect(registry.register(root)).toEqual({ state: "unknown" });
    expect(registry.installBinding(binding)).toBe(false);
    expect(registry.installBinding({ ...binding, bindingId: id(77), accountProofRef: id(78) })).toBe(false);
    const bindingId = id(71), approvalId = id(72), payerRef = id(73);
    expect(registry.installBinding({ ...binding, bindingId, connectionVersion: id(74), routeVersion: id(75), accountProofRef: id(79) })).toBe(true);
    expect(registry.installApproval({ ...approval, bindingId, approvalId, payerRef, fundingProofRef: id(80) })).toBe(true);
    const next = { ...root, bindingId, approvalId };
    expect(registry.register(next)).toEqual({ state: "conflict" });
    const fresh = keys(registry.register({ ...next, occurrenceRef: id(76) }));
    expect(registry.read(fresh)).toMatchObject({ payerRef, connectionVersion: id(74) });
    expect(registry.revoke("root", { instanceId: fresh.instanceId, id: fresh.rootId, generation: 1 })).toBe(true);
    expect(registry.read(fresh)).toBeNull();
    expect(registry.register({ ...next, occurrenceRef: id(76) })).toEqual({ state: "unknown" });
  });

  it("validates actual binding, exclusive version and distinct deadlines", () => {
    prepare();
    const foreign = { ...binding, instanceId: id(91), bindingId: id(92) };
    expect(registry.installBinding(foreign)).toBe(true);
    expect(registry.installApproval({ ...approval, bindingId: foreign.bindingId, approvalId: id(93) })).toBe(false);
    expect(registry.installBinding({ ...binding, bindingId: id(94), connectionVersion: id(95) })).toBe(false);
    expect(registry.installApproval({ ...approval, approvalId: id(96), until: binding.until + 1 })).toBe(false);
    expect(registry.register({ ...root, deadline: approval.until + 1 })).toEqual({ state: "unknown" });
    const enrolled = keys(registry.register(root));
    current = root.deadline;
    expect(registry.read(enrolled)).toBeNull();
    expect(registry.register(root)).toEqual({ state: "unknown" });
  });

  it("two real processes register the same occurrence once and a fresh process reads the same identity", async () => {
    prepare();
    const a = launch({ op: "register", input: root }), b = launch({ op: "register", input: root });
    await Promise.all([a.wait(), b.wait()]);
    expect(a.pid).not.toBe(b.pid);
    a.release(); b.release();
    const replies = await Promise.all([a.result(), b.result()]) as ReturnType<Registry["register"]>[];
    expect(replies.map(row => row.state).sort()).toEqual(["existing", "registered"]);
    expect(keys(replies[0])).toEqual(keys(replies[1]));
    expect(one(db, "select count(*) as n from decision_pilot_roots")).toMatchObject({ n: 1 });
    const restart = launch({ op: "read", input: keys(replies[0]) });
    await restart.wait(); restart.release();
    expect(await restart.result()).toMatchObject({ ...keys(replies[0]), payerRef: approval.payerRef, connectionVersion: binding.connectionVersion });
  });

  it("two bindings competing for one occurrence cannot change the winning payer", async () => {
    prepare();
    const bindingId = id(100), approvalId = id(101), payerRef = id(102);
    expect(registry.installBinding({ ...binding, bindingId, connectionRef: id(103), accountProofRef: id(104) })).toBe(true);
    expect(registry.installApproval({ ...approval, bindingId, approvalId, payerRef, fundingProofRef: id(105) })).toBe(true);
    const bInput = { ...root, bindingId, approvalId };
    const a = launch({ op: "register", input: root }), b = launch({ op: "register", input: bInput });
    await Promise.all([a.wait(), b.wait()]); a.release(); b.release();
    const replies = await Promise.all([a.result(), b.result()]) as ReturnType<Registry["register"]>[];
    expect(replies.map(row => row.state).sort()).toEqual(["conflict", "registered"]);
    const winner = replies.find(row => row.state === "registered")!;
    expect(registry.read(keys(winner))).toMatchObject({ payerRef: replies[0] === winner ? approval.payerRef : payerRef });
    expect(one(db, "select count(*) as n from decision_pilot_roots")).toMatchObject({ n: 1 });
  });

  it("competing approval revocation CAS has one winner; joined readers see current evidence or nothing", async () => {
    prepare();
    const enrolled = keys(registry.register(root));
    const revoke = { op: "revoke-approval", input: { instanceId: root.instanceId, id: approval.approvalId, generation: 1 } } as const;
    const writer = launch(revoke, true);
    await writer.wait(); writer.release();
    await writer.wait("uncommitted");
    expect(registry.read(enrolled)).toMatchObject({ approvalGeneration: 1, payerRef: approval.payerRef });
    const contender = launch(revoke), register = launch({ op: "register", input: { ...root, occurrenceRef: id(89) } });
    await Promise.all([contender.wait(), register.wait()]);
    contender.release(); register.release();
    await register.wait("started");
    writer.release("commit");
    expect(await writer.result()).toBe(true);
    expect(await contender.result()).toBe(false);
    expect(await register.result()).toEqual({ state: "unknown" });
    expect(registry.read(enrolled)).toBeNull();
    expect(registry.register(root)).toEqual({ state: "unknown" });
    expect(registry.installApproval({ ...approval, approvalId: id(95) })).toBe(false);
    const restart = launch({ op: "read", input: enrolled });
    await restart.wait(); restart.release();
    expect(await restart.result()).toBeNull();
  });
});
