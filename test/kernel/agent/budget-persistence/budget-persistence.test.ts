import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fork } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { exec, one, type Db } from "../../../../src/core/db.ts";
import { findPostgres, startPostgres, type PgCluster } from "../../../../scripts/sql-pg-check.ts";
import { inspectDriver } from "../../../../src/kernel/db/sql-driver/dependencies.ts";
import type { AdmissionAuthority, BudgetRoot, ModelTaskPolicy } from "../../../../src/kernel/agent/ai/budget-contract.ts";
import { requiredBudgetKeys } from "../../../../src/kernel/agent/ai/budget-receipts.ts";
import { openTarget, type Command, type Request, type Target } from "./process.ts";
import {
  armModel, armProtection, clear, init, inspect, reconcileModel, reconcileProtection, replaceGrant, reserve, seed, syncProtection,
  type Attempt, type Grant,
} from "./store.ts";

const tools = findPostgres(), installation = process.env.OMEM_SQL_DRIVER_DIR;
const pgReady = !!tools && !!installation && process.getuid?.() !== 0 && inspectDriver(installation).ready;
const pgRequired = process.env.OMEM_A2_REQUIRE_POSTGRES === "1";
if (pgRequired && !pgReady) throw new Error("A2 PostgreSQL 要求实际执行，但缺少临时库工具或已安装的 SQL 驱动。");

const task: ModelTaskPolicy = {
  taskId: "test-task", version: "policy-v1", origins: ["schedule"], priority: "P2", onLightUnavailable: "hold", onCapacityUnavailable: "skip",
};
const windowOne = { id: "window-1", from: 10, until: 40 }, windowTwo = { id: "window-2", from: 40, until: 100 };
const makeRoot = (rootId = "r1", instanceId = "fixture-instance", protect = false): BudgetRoot => ({
  instanceId, rootId, taskId: task.taskId, forUserId: "fixture-member", payerId: "fixture-payer", origin: "schedule", deadline: 90,
  ...(protect ? { protection: { factId: "verified-fact", until: 160, privateTarget: "private-target" } } : {}),
});
const makeGrant = (): Grant => ({
  task, readiness: "ready", sendWindow: "allowed", scope: { status: "allowed", stamp: "scope-v1" },
  model: {
    status: "allowed", grantStamp: "model-v1", policyVersion: task.version, senderId: "fixture-sender",
    payerId: "fixture-payer", accountBucket: "canonical-a",
    windows: { payer: windowOne, account: windowOne, instance: windowOne }, stages: ["decision-request"],
  },
  delivery: {
    notice: { status: "allowed", target: "private-target", stamp: "notice-v1", until: 150 },
    pending: { status: "allowed", target: "fixture-member", stamp: "pending-v1", until: 140 },
  },
});
const attemptFor = (root: BudgetRoot, invocationId = "business-1", attemptId = "physical-1"): Attempt => ({
  instanceId: root.instanceId, request: { rootId: root.rootId, invocationId, attemptId, stage: "decision-request" },
});
function keysFor(root: BudgetRoot, grant: Grant) {
  const authority: AdmissionAuthority = { root, invocationId: "fixture-only", ...grant };
  return requiredBudgetKeys(authority, grant.model!);
}
function setup(db: Db, root: BudgetRoot, grant: Grant, limits = [5, 5, 5, 5], invocation = "business-1") {
  seed(db, root, invocation, grant, keysFor(root, grant).map((key, i) => ({ key, used: 0, limit: limits[i] })));
}
function reserved(result: ReturnType<typeof reserve>): string {
  if (result.state !== "reserved") throw new Error(`expected reservation: ${result.state}`);
  return result.binding;
}
type ChildResult = { ok: boolean; result?: unknown; error?: string };
const EXIT = { timeout: 12000 };
const childPath = fileURLToPath(new URL("./process.ts", import.meta.url));
// New test processes do not inherit paths, app config or credentials through the environment.
const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  ["PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR", "LD_LIBRARY_PATH"].includes(key.toUpperCase()),
));

for (const backend of ["sqlite", "postgres"] as const) describe.skipIf(backend === "postgres" && !pgReady)(`A2 ${backend} real process transactions`, () => {
  let dir: string, target: Target, clockPath: string, db: Db, cluster: PgCluster | undefined;
  const children = new Set<ReturnType<typeof launch>>();
  let clock = 20;
  function setClock(value: number) {
    clock = value;
    writeFileSync(clockPath + ".next", String(value));
    renameSync(clockPath + ".next", clockPath);
  }
  const now = () => clock;
  const counts = () => inspect(db);
  const used = (key: string) => counts().balances.find(b => b.key === key)?.used;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "a2-")); clockPath = join(dir, "clock");
    if (backend === "postgres") {
      cluster = await startPostgres(tools!, { settings: ["fsync = on", "synchronous_commit = on", "full_page_writes = on", "max_connections = 12"] });
      target = { backend, dir: installation!, connection: cluster.connection };
    } else target = { backend, path: join(dir, "fixture.db") };
    db = openTarget(target);
    if (backend === "sqlite") exec(db, "pragma journal_mode=wal;");
    init(db);
  }, 60000);
  beforeEach(() => { clear(db); setClock(20); });
  afterEach(async () => {
    for (const child of children) { if (!child.ended) child.kill(); }
    await Promise.all([...children].map(child => child.closed));
    children.clear();
  });
  afterAll(() => {
    try { db?.close(); } finally { try { cluster?.stop(); } finally { if (dir) rmSync(dir, { recursive: true, force: true }); } }
  }, 30000);

  function launch(command: Command, pause?: Request["pause"]) {
    const control = mkdtempSync(join(dir, "p-"));
    const child = fork(childPath, [], { execArgv: [], env: environment, stdio: ["ignore", "ignore", "pipe", "ipc"] });
    let ended = false, reported: ChildResult | undefined, failure: Error | undefined, stderr = "";
    child.stderr!.setEncoding("utf8").on("data", data => { stderr += data; });
    child.on("error", error => { failure = error; });
    child.on("message", (message: ChildResult) => { reported = message; });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child.once("close", (code, signal) => {
      ended = true; resolve({ code, signal });
    }));
    child.send({ target, clockPath, control, command, pause } satisfies Request, error => { if (error) failure = error; });
    const handle = {
      get ended() { return ended; },
      closed,
      release: () => writeFileSync(join(control, "release"), ""),
      kill: () => child.kill("SIGKILL"),
      async waitFor(file: string) {
        const end = Date.now() + EXIT.timeout;
        while (!existsSync(join(control, file))) {
          if (failure || ended || Date.now() >= end) throw new Error(`A2 等待 ${file} 失败: ${failure ?? reported?.error ?? stderr}`);
          await delay(10);
        }
      },
      async ready() {
        await handle.waitFor("ready");
        return JSON.parse(readFileSync(join(control, "ready"), "utf8")) as { pid: number; backendPid?: number };
      },
      async response() {
        const { code } = await closed;
        if (failure || code !== 0 || !reported) throw new Error(`A2 子进程没有回执: ${failure ?? stderr}`);
        return reported;
      },
      async result() {
        const reply = await handle.response();
        if (!reply.ok) throw new Error(reply.error);
        return reply.result;
      },
    };
    children.add(handle);
    return handle;
  }

  async function assertWaiting(child: ReturnType<typeof launch>, holder: { pid: number; backendPid?: number }) {
    const identity = await child.ready();
    expect(identity.pid).not.toBe(process.pid);
    expect(identity.pid).not.toBe(holder.pid);
    if (backend === "postgres") {
      const end = Date.now() + 4000;
      for (;;) {
        const waited = one<{ wait_event_type: string; blocked_by_holder: number }>(db,
          "select wait_event_type, ? = any(pg_blocking_pids(pid)) as blocked_by_holder from pg_stat_activity where pid=?", holder.backendPid!, identity.backendPid!);
        if (waited?.wait_event_type === "Lock" && waited.blocked_by_holder === 1) break;
        if (child.ended || Date.now() >= end) throw new Error("PostgreSQL 子进程没有等待被占用的行锁");
        await delay(15);
      }
    } else {
      // SQLite has no shared waiter catalog; while the known writer holds the lock, verify a live
      // second process has entered its operation and cannot complete.
      await delay(120);
      expect(child.ended).toBe(false);
    }
  }

  it("two processes on separate roots compete for the one shared account unit", async () => {
    const left = makeRoot("left"), right = makeRoot("right"), grant = makeGrant();
    setup(db, left, grant, [5, 5, 1, 5]); setup(db, right, grant, [5, 5, 1, 5]);
    const first = launch({ kind: "reserve", attempt: attemptFor(left) }, "before-commit");
    await first.waitFor("held");
    const second = launch({ kind: "reserve", attempt: attemptFor(right) });
    await assertWaiting(second, await first.ready());
    expect(counts().receipts).toEqual([]);
    first.release();
    expect(await first.result()).toMatchObject({ state: "reserved" });
    expect(await second.result()).toMatchObject({ state: "planned", plan: { next: "skip", reason: "capacity" } });
    expect(counts().receipts).toEqual(["reserved"]);
    expect(keysFor(left, grant).map(used)).toEqual([1, 1, 1, 1]);
    expect(keysFor(right, grant).map(used)).toEqual([0, 1, 1, 1]);
  });

  it("missing mandatory account bucket leaves other buckets unchanged, despite a protection intent", async () => {
    const root = makeRoot("protected", undefined, true), grant = makeGrant(), attempt = attemptFor(root);
    seed(db, root, attempt.request.invocationId, grant, keysFor(root, grant)
      .flatMap((key, i) => i === 2 ? [] : [{ key, used: 0, limit: 5 }]));
    const child = launch({ kind: "reserve", attempt });
    expect(await child.result()).toMatchObject({ state: "planned", plan: { next: "hold", reason: "capacity" } });
    expect(counts().balances.map(r => r.used)).toEqual([0, 0, 0]);
    expect(counts().receipts).toEqual([]);
    expect(counts().protection).toMatchObject([{ phase: "pending", intent: { kind: "private-notice" } }]);
  });

  it("rolls back the charge, receipt and protection together on a before-commit failure", async () => {
    const root = makeRoot("rollback", undefined, true), grant = makeGrant(), attempt = attemptFor(root);
    setup(db, root, grant);
    const failed = launch({ kind: "reserve", attempt }, "rollback");
    expect(await failed.response()).toMatchObject({ ok: false, error: expect.stringContaining("fixture rollback") });
    expect(counts()).toMatchObject({ receipts: [], protection: [] });
    expect(keysFor(root, grant).map(used)).toEqual([0, 0, 0, 0]);
    expect(await launch({ kind: "reserve", attempt }).result()).toMatchObject({ state: "reserved" });
  });

  it("only one process commits the same arm; killed after commit with no ack cannot retry after reopen", async () => {
    const root = makeRoot(), grant = makeGrant(), attempt = attemptFor(root);
    setup(db, root, grant);
    const binding = reserved(reserve(db, attempt, now));
    const command = { kind: "arm", attempt, binding } as const;
    const winner = launch(command, "after-commit");
    await winner.waitFor("committed");
    expect(counts().receipts).toEqual(["may-have-started"]);
    expect(await launch(command).result()).toEqual({ phase: null });
    const oldPid = (await winner.ready()).pid;
    winner.kill(); expect((await winner.closed).signal).toBe("SIGKILL");
    const restart = launch({ kind: "reserve", attempt: attemptFor(root, "business-1", "physical-2") });
    expect((await restart.ready()).pid).not.toBe(oldPid);
    expect(await restart.result()).toMatchObject({ state: "invocation-not-retryable" });
    expect(keysFor(root, grant).map(used)).toEqual([1, 1, 1, 1]); // Every bucket still has four spare units.
    expect(counts().receipts).toEqual(["may-have-started"]);
    const alternate: Grant = { ...grant, model: { ...grant.model!, accountBucket: "canonical-b" } };
    setup(db, root, alternate, undefined, "independent-business");
    replaceGrant(db, attempt, alternate);
    expect(await launch({ kind: "reserve", attempt: attemptFor(root, "business-1", "physical-3") }).result())
      .toMatchObject({ state: "invocation-not-retryable" });
    expect(used(keysFor(root, alternate)[2])).toBe(0);
    expect(await launch({ kind: "reserve", attempt: attemptFor(root, "independent-business") }).result()).toMatchObject({ state: "reserved" });
  });

  it("while two processes race to arm, observes only one reserved-to-armed CAS", async () => {
    const root = makeRoot(), grant = makeGrant(), attempt = attemptFor(root);
    setup(db, root, grant);
    const binding = reserved(reserve(db, attempt, now));
    const command = { kind: "arm", attempt, binding } as const;
    const first = launch(command, "before-commit");
    await first.waitFor("held");
    const second = launch(command);
    await assertWaiting(second, await first.ready());
    expect(counts().receipts).toEqual(["reserved"]);
    first.release();
    expect(await first.result()).toEqual({ phase: "may-have-started" });
    expect(await second.result()).toEqual({ phase: null });
  });

  it("checks locked authorization again before arming and persists only the current protection version", async () => {
    const root = makeRoot("changed-grant", undefined, true), grant = makeGrant(), attempt = attemptFor(root);
    setup(db, root, grant);
    const binding = reserved(reserve(db, attempt, now)), stale = counts().protection[0];
    const updated: Grant = {
      ...grant, scope: { status: "allowed", stamp: "scope-v2" }, model: { ...grant.model!, status: "denied" },
      delivery: { notice: { ...grant.delivery!.notice!, status: "denied" }, pending: { ...grant.delivery!.pending!, stamp: "pending-v2" } },
    };
    const writer = launch({ kind: "change-grant", attempt, grant: updated }, "before-commit");
    await writer.waitFor("held");
    const armer = launch({ kind: "arm", attempt, binding });
    await assertWaiting(armer, await writer.ready());
    writer.release(); await writer.result();
    expect(await armer.result()).toEqual({ phase: null });
    expect(counts()).toMatchObject({ receipts: ["reserved"], protection: [{ phase: "pending", intent: {
      obligationKey: stale.intent.obligationKey, kind: "pending", scopeStamp: "scope-v2", deliveryStamp: "pending-v2",
    } }] });
    expect(armProtection(db, attempt, stale, "minimum", now)).toBeNull();
    const current = counts().protection[0];
    replaceGrant(db, attempt, { ...updated, scope: { ...updated.scope, status: "denied" } });
    expect(armProtection(db, attempt, current, "minimum", now)).toBeNull();
    expect(syncProtection(db, attempt, now)).toBeNull();
  });

  it("re-reads the clock after waiting; expiry blocks old send and recredit stays in the original window", async () => {
    const root = makeRoot("cross-window", undefined, true), grant = makeGrant(), attempt = attemptFor(root);
    setup(db, root, grant);
    const binding = reserved(reserve(db, attempt, now));
    const hold = launch({ kind: "change-grant", attempt, grant }, "before-commit");
    await hold.waitFor("held");
    const armer = launch({ kind: "arm", attempt, binding });
    await assertWaiting(armer, await hold.ready());
    setClock(windowOne.until);
    hold.release(); await hold.result();
    expect(await armer.result()).toEqual({ phase: null });
    expect(counts().protection[0].phase).toBe("pending");
    const nextWindow: Grant = { ...grant, model: { ...grant.model!, windows: { payer: windowTwo, account: windowTwo, instance: windowTwo } } };
    setup(db, root, nextWindow, undefined, "business-2");
    replaceGrant(db, attempt, nextWindow);
    expect(reconcileModel(db, attempt, { kind: "release-before-arm", binding, retryable: true })).toEqual({ phase: "released-retryable" });
    expect(keysFor(root, grant).map(used)).toEqual([0, 0, 0, 0]);
    const retry = attemptFor(root, "business-1", "physical-2");
    const newWindow = await launch({ kind: "reserve", attempt: retry }).result() as ReturnType<typeof reserve>;
    const newBinding = reserved(newWindow);
    expect(keysFor(root, nextWindow).map(used)).toEqual([1, 1, 1, 1]);
    expect(keysFor(root, grant).map(used)).toEqual([1, 0, 0, 0]); // Only the same all-time root bucket is shared.
    setClock(root.deadline);
    // The new account window is still open; the distinct root deadline alone prevents arming.
    expect(await launch({ kind: "arm", attempt: retry, binding: newBinding }).result()).toEqual({ phase: null });
    expect(syncProtection(db, attempt, now)).toMatchObject({ intent: { kind: "private-notice" } }); // Different lifetime.
  });

  it("a confirmed failure can retry an approved account but cannot silently switch payer with spare capacity", async () => {
    const root = makeRoot(), grant = makeGrant(), first = attemptFor(root);
    setup(db, root, grant);
    const binding = reserved(reserve(db, first, now));
    expect(armModel(db, first, binding, now)).toEqual({ phase: "may-have-started" });
    expect(reconcileModel(db, first, { kind: "confirmed-retryable-failure", binding })).toEqual({ phase: "failed-retryable" });
    const differentPayer = { ...grant, model: { ...grant.model!, payerId: "other-payer", accountBucket: "account-b" } };
    const differentAccount = { ...grant, model: { ...grant.model!, accountBucket: "account-b" } };
    // Make both alternative payer and account rows real and funded. Neither an absent bucket nor an unknown first
    // result may be the reason for rejection.
    setup(db, { ...makeRoot("other-root"), payerId: "other-payer" }, differentPayer);
    replaceGrant(db, first, differentPayer);
    const retry = attemptFor(root, "business-1", "physical-2");
    expect(await launch({ kind: "reserve", attempt: retry }).result()).toMatchObject({ state: "planned", plan: { next: "deny", reason: "authority" } });
    expect(used(keysFor({ ...root, payerId: "other-payer" }, differentPayer)[1])).toBe(0);
    replaceGrant(db, first, differentAccount);
    expect(await launch({ kind: "reserve", attempt: retry }).result()).toMatchObject({ state: "reserved" });
    expect(keysFor(root, differentAccount).map(used)).toEqual([2, 2, 1, 2]);
    expect(used(keysFor(root, grant)[2])).toBe(1);
  });

  it("protection killed after arm does not repeat or change route; exact not-delivered proof alone enables fallback", async () => {
    const root = makeRoot("protected", undefined, true), grant = makeGrant(), attempt = attemptFor(root);
    setup(db, root, grant);
    const before = syncProtection(db, attempt, now)!;
    const command = { kind: "arm-protection", attempt, expected: before, representation: "minimum" } as const;
    const child = launch(command, "after-commit");
    await child.waitFor("committed");
    child.kill(); expect((await child.closed).signal).toBe("SIGKILL");
    const armed = counts().protection[0];
    expect(armed).toMatchObject({ phase: "may-have-delivered", generation: 1, intent: { kind: "private-notice" } });
    const revoked = { ...grant, delivery: { ...grant.delivery!, notice: { ...grant.delivery!.notice!, status: "denied" as const } } };
    replaceGrant(db, attempt, revoked);
    expect(syncProtection(db, attempt, now)).toEqual(armed);
    expect(await launch({ ...command, representation: "result" }).result()).toBeNull();
    const proof = { actionKey: armed.intent.actionKey, generation: armed.generation };
    expect(reconcileProtection(db, attempt, armed.intent.obligationKey, { ...proof, kind: "completion-unknown" })).toBeNull();
    expect(reconcileProtection(db, attempt, armed.intent.obligationKey, { ...proof, generation: 0, kind: "proved-not-delivered" })).toBeNull();
    expect(reconcileProtection(db, attempt, armed.intent.obligationKey, { ...proof, kind: "proved-not-delivered" })).toMatchObject({ phase: "pending" });
    const pending = syncProtection(db, attempt, now)!;
    expect(pending.intent).toMatchObject({ obligationKey: armed.intent.obligationKey, kind: "pending" });
    expect(await launch({ ...command, expected: pending, representation: "result" }).result()).toMatchObject({ phase: "may-have-delivered", generation: 2 });
    const current = counts().protection[0];
    expect(reconcileProtection(db, attempt, armed.intent.obligationKey, { ...proof, kind: "delivered" })).toBeNull();
    expect(reconcileProtection(db, attempt, current.intent.obligationKey,
      { actionKey: current.intent.actionKey, generation: current.generation, kind: "delivered" })).toMatchObject({ phase: "delivered" });
    expect(await launch({ ...command, expected: pending }).result()).toBeNull();
    expect(counts().protection).toHaveLength(1);
  });

  it.skipIf(backend !== "postgres")("disjoint PostgreSQL roots and buckets can commit while another fixture transaction holds its rows", async () => {
    const grant = makeGrant(), firstRoot = makeRoot(), disjoint = makeRoot("r2", "different-instance");
    setup(db, firstRoot, grant); setup(db, disjoint, grant);
    const locked = launch({ kind: "reserve", attempt: attemptFor(firstRoot) }, "before-commit");
    await locked.waitFor("held");
    const unaffected = launch({ kind: "reserve", attempt: attemptFor(disjoint) });
    expect(await unaffected.result()).toMatchObject({ state: "reserved" });
    expect(locked.ended).toBe(false);
    locked.release(); expect(await locked.result()).toMatchObject({ state: "reserved" });
  });
});
